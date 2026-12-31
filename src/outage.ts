// Ядро не отвечает: бот сам говорит об этом жителю и даёт телефоны экстренных служб. Обращение при этом не теряется — его помнит MAX
// и принесёт, когда ядро заработает. Текст памятки пишет ядро, бот держит его у себя заранее; здесь только «кому» и «когда».
import { createHash } from 'node:crypto';
import type { CoreClient } from './core/client.ts';
import { HttpFailure } from './http.ts';
import type { Log } from './inbound.ts';
import { adaptUpdate } from './max/adapt.ts';
import type { MaxClient } from './max/client.ts';
import { rest } from './patience.ts';
import type { StateFile } from './state.ts';

/** Перезапуск ядра и короткую заминку за отказ не считаем. */
const LONG_MS = 30_000;
/** Сообщение только что пришло: может быть, ядро сейчас ответит. */
const FRESH_MS = 3000;
/** Одному жителю памятка уходит не чаще. */
const AGAIN_MS = 60 * 60_000;
/** Дольше MAX непринятое уже не приносит. */
const FORGET_MS = 24 * 60 * 60_000;
/** Столько памяток за один проход: между проходами запоминаем, кому они ушли. */
const AT_ONCE = 20;
const TEXT_AGAIN_MS = 10 * 60_000;
/** Очередь отдаётся, а отказов по событиям столько времени нет: прошлый отказ кончился, просто никто не писал. */
const CALM_MS = 2 * 60_000;

/** На случай, когда ядро не отвечает с самого первого запуска бота. */
export const BUILT_IN = `Программа сейчас не отвечает, ваше сообщение пока никто не прочитал.
Если пахнет газом, что-то горит, искрит или кто-то застрял, не ждите: 112, газ 104.

Когда программа заработает, мы ответим здесь.`;

/** Ядра нет или оно ничего не может: нет связи, не пускает ключ, не отвечает база. Занято (429) или не понял событие (400) — живо. */
const isDown = (err: HttpFailure) => err.status === 0 || err.status === 401 || err.status === 403 || err.status >= 500;

export interface OutageDeps {
  max: Pick<MaxClient, 'send'>;
  core: Pick<CoreClient, 'memo'>;
  token: string;
  log: Log;
  /** null — памяти на диске нет: после перезапуска бота житель может получить памятку второй раз. */
  file: StateFile | null;
}

export class Outage {
  /** С какого времени не принимаются события и не отдаётся очередь; null — всё хорошо. */
  private events: number | null = null;
  private outbox: number | null = null;
  private refusedAt = 0;
  /** Чьи сообщения ядро ещё не записало: с какого времени и когда написано последнее из них. */
  private readonly waiting = new Map<string, { since: number; at: number }>();
  /** Кому памятка ушла: когда и какое сообщение было последним. Вместо номера чата — отпечаток. */
  private readonly told = new Map<string, [number, number]>();
  private text = BUILT_IN;
  private sent = 0;
  private readonly d: OutageDeps;
  constructor(d: OutageDeps) {
    this.d = d;
    try {
      const saved = (d.file?.read() ?? {}) as { text?: unknown; told?: [string, [number, number]][] };
      if (typeof saved.text === 'string' && saved.text) this.text = saved.text;
      this.told = new Map(saved.told ?? []);
    } catch {
      d.log.warn('памятка: запись не прочитана, начинаем заново');
    }
  }

  /** Ядра нет уже долго: каждое событие по отдельности ждать незачем. */
  get long(): boolean {
    const since = Math.min(this.events ?? Infinity, this.outbox ?? Infinity);
    return Date.now() - since >= LONG_MS;
  }

  /** Обновление дошло до бота. Памятка — только в личном разговоре. */
  arrived(update: unknown): void {
    try {
      const e = adaptUpdate(update, this.d.token);
      if (e?.chat.kind !== 'dialog') return;
      const w = this.waiting.get(e.chat.id) ?? { since: Date.now(), at: 0 };
      this.waiting.set(e.chat.id, { since: w.since, at: Math.max(w.at, Date.parse(e.sentAt)) });
    } catch {
      // Непонятное обновление разберёт и запишет в журнал тот, кто его обрабатывает.
    }
  }

  /** Ядро живо, но этих слов так и не взяло: их никто не прочитал. Житель узнаёт об этом той же памяткой и не чаще, чем при отказе. */
  unsaved(update: unknown): void {
    const e = adaptUpdate(update, this.d.token);
    const at = e ? Date.parse(e.sentAt) : 0;
    if (e?.chat.kind !== 'dialog' || !this.untold(this.print(e.chat.id), at, Date.now())) return;
    this.d.log.warn('ядро живо, но не приняло и слова без снимков: жителю уходит памятка с телефонами');
    void this.send(e.chat.id, at, Date.now()).then(() => this.save());
  }

  /** Ядро, за ответами которого следит бот. */
  watched(core: CoreClient): CoreClient {
    const event = <A extends unknown[], T>(call: (...a: A) => Promise<T>) => async (...a: A): Promise<T> => {
      const from = Date.now();
      return call(...a).then((r) => { this.recovered(); return r; }, (err: unknown) => {
        if (!(err instanceof HttpFailure)) throw err;
        if (!isDown(err)) this.recovered();
        else {
          this.events ??= from;
          this.refusedAt = Date.now();
        }
        throw err;
      });
    };
    const accept = event(core.event);
    return {
      ...core,
      photo: event(core.photo),
      event: async (e) => {
        await accept(e);
        this.waiting.delete(e.chat.id);
      },
      // Очередь отдаётся, а события не записываются (кончилось место на диске базы) — для жителя это тот же отказ.
      outbox: (...a) => core.outbox(...a).then((r) => {
        this.outbox = null;
        if (Date.now() - this.refusedAt > CALM_MS) this.recovered();
        return r;
      }, (err: unknown) => {
        if (err instanceof HttpFailure) this.outbox = isDown(err) ? this.outbox ?? Date.now() : null;
        throw err;
      }),
    };
  }

  private recovered(): void {
    this.events = null;
    this.outbox = null;
    if (this.sent > 0) this.d.log.warn(`ядро снова отвечает; памятку получили: ${this.sent}`);
    this.sent = 0;
  }

  /** Раз в секунду смотреть, кому пора написать. */
  async watch(stop: AbortSignal): Promise<void> {
    while (!stop.aborted) {
      await this.tell();
      await rest(1000, stop);
    }
  }

  /** Держать у себя свежий текст памятки: когда он понадобится, спросить будет не у кого. */
  async learn(stop: AbortSignal): Promise<void> {
    while (!stop.aborted) {
      const text = await this.d.core.memo().catch(() => null);
      if (text && text !== this.text) {
        this.text = text;
        this.save();
      }
      await rest(text ? AGAIN_MS : TEXT_AGAIN_MS, stop);
    }
  }

  private async tell(): Promise<void> {
    const now = Date.now();
    for (const [chat, w] of this.waiting) if (now - w.since > FORGET_MS) this.waiting.delete(chat);
    if (!this.long) return;
    const due = [...this.waiting].filter(([chat, w]) => now - w.since >= FRESH_MS && this.untold(this.print(chat), w.at, now)).slice(0, AT_ONCE);
    if (due.length === 0) return;
    if (this.sent === 0) this.d.log.warn('ядро не отвечает, жителям уходит памятка с телефонами');
    await Promise.all(due.map(([chat, w]) => this.send(chat, w.at, now)));
    this.save();
  }

  /** Памятка нужна один раз на сообщение: пока ядра нет, одно и то же MAX приносит снова и снова. */
  private untold(key: string, at: number, now: number): boolean {
    const last = this.told.get(key);
    return !last || (now - last[0] >= AGAIN_MS && at > last[1]);
  }

  private async send(chat: string, at: number, now: number): Promise<void> {
    const key = this.print(chat);
    const before = this.told.get(key);
    this.told.set(key, [now, at]);
    try {
      await this.d.max.send(chat, this.text, []);
      this.sent += 1;
    } catch (err) {
      // MAX занят или нет связи — попробуем ещё; житель заблокировал бота — больше не пишем.
      if (!(err instanceof HttpFailure) || (!err.temporary && err.status !== 401)) return;
      if (before) this.told.set(key, before);
      else this.told.delete(key);
    }
  }

  private print = (chat: string) => createHash('sha256').update(`${this.d.token}:${chat}`).digest('hex').slice(0, 16);

  private save(): void {
    const now = Date.now();
    for (const [key, [at]] of this.told) if (now - at > FORGET_MS) this.told.delete(key);
    try {
      this.d.file?.write({ text: this.text, told: [...this.told] });
    } catch {
      this.d.log.warn('памятка: запись не сохранена, после перезапуска житель может получить её второй раз');
    }
  }
}
