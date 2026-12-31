// Бот целиком при опросе MAX, на подменённых часах, MAX и ядре. Ядро можно уронить, повесить или оставить без места на диске.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import type { CoreClient } from '../core/client.ts';
import { HttpFailure } from '../http.ts';
import { handleUpdate } from '../inbound.ts';
import { callbackIdOf } from '../max/adapt.ts';
import type { MaxClient } from '../max/client.ts';
import { ChatTitles } from '../max/titles.ts';
import { Outage } from '../outage.ts';
import { pumpForever } from '../outbound.ts';
import { placeIn } from '../place.ts';
import { pollForever } from '../polling.ts';
import { Presses } from '../presses.ts';
import { stateFile } from '../state.ts';
import type { ChannelEvent } from '../types.ts';
import * as ex from './examples.ts';

/** ok; down — нет связи; hangs — молчит до тайм-аута; full — всё живо, но база не записывает; old — не понимает событий и памятки. */
export type CoreState = 'ok' | 'down' | 'hangs' | 'full' | 'old';
export const MEMO = 'Памятка ядра: 112';

const wait = (ms: number) => new Promise<void>((go) => setTimeout(go, ms));

export class Stand {
  state: CoreState = 'ok';
  /** Событие, на котором ядро падает. */
  poison: string | null = null;
  /** Хранилище снимков у ядра сломано, остальное работает. */
  noPhotos = false;
  /** Почему MAX не принимает сообщение для жителя. */
  refuse: number | null = null;
  readonly accepted: string[] = [];
  readonly events: ChannelEvent[] = [];
  /** Что получил житель: чат и текст. */
  readonly sent: string[] = [];
  readonly toasts: string[] = [];
  readonly warned: string[] = [];
  readonly asked: { marker: number | null; limit: number }[] = [];
  readonly dir = mkdtempSync(join(tmpdir(), 'bot-stand-'));
  private readonly backlog: unknown[] = [];
  private stopping = new AbortController();
  private work: Promise<unknown> = Promise.resolve();

  /** Житель написал или нажал кнопку: MAX хранит это, пока бот не заберёт. */
  says(update: object): void {
    this.backlog.push({ ...update, timestamp: Date.now() });
  }

  text = (chat: number, mid: string) => {
    const u = ex.text(mid, mid);
    this.says({ ...u, message: { ...u.message, recipient: { ...u.message.recipient, chat_id: chat } } });
  };

  /** Слова и снимок к ним. */
  photo = (chat: number, mid: string) => {
    const u = ex.text(mid, mid);
    const image = { type: 'image', payload: { url: 'https://i.example/1.jpg' } };
    this.says({ ...u, message: { ...u.message, recipient: { ...u.message.recipient, chat_id: chat }, body: { ...u.message.body, attachments: [image] } } });
  };

  private async answer<T>(value: T, writes: boolean): Promise<T> {
    if (this.state === 'down') throw new HttpFailure(0, 'ядро');
    if (this.state === 'hangs') await wait(15_000).then(() => { throw new HttpFailure(0, 'ядро'); });
    if (this.state === 'full' && writes) throw new HttpFailure(500, 'ядро');
    return value;
  }

  readonly core: CoreClient = {
    event: async (e: ChannelEvent) => {
      await this.answer(null, true);
      if (this.state === 'old') throw new HttpFailure(400, 'ядро');
      if (this.poison && e.eventId.endsWith(this.poison)) throw new HttpFailure(500, 'ядро');
      this.accepted.push(e.eventId.split(':')[1]!);
      this.events.push(e);
    },
    photo: async () => {
      if (this.noPhotos) throw new HttpFailure(500, 'ядро');
      return this.answer('ф', true);
    },
    outbox: async (_sec, _silent, stop) => {
      await this.answer(null, false);
      await Promise.race([wait(25_000), new Promise((_, no) => stop!.addEventListener('abort', () => no(new HttpFailure(0, 'ядро'))))]);
      return this.answer([], false);
    },
    result: async () => {},
    memo: async () => {
      if (this.state === 'old') throw new HttpFailure(404, 'ядро');
      return this.answer(MEMO, false);
    },
    healthy: async () => this.state !== 'down' && this.state !== 'hangs',
  };

  /** По справке MAX: с номером — всё, начиная с него, без номера — только последнее. Нечего отдать — ждёт. */
  readonly max = {
    updates: async (marker: number | null, sec: number, stop: AbortSignal, limit = 100) => {
      this.asked.push({ marker, limit });
      const from = marker ?? Math.max(0, this.backlog.length - 1);
      for (const until = Date.now() + sec * 1000; this.backlog.length <= from && Date.now() < until && !stop.aborted;) await wait(100);
      const updates = this.backlog.slice(from, from + limit);
      return { updates, marker: from + updates.length };
    },
    answerCallback: async (id: string, text: string) => void this.toasts.push(`${id}: ${text}`),
    send: async (chat: string, text: string) => {
      if (this.refuse) throw new HttpFailure(this.refuse, 'MAX');
      this.sent.push(`${chat}: ${text}`);
    },
    chatTitle: async () => null,
    download: async () => new Uint8Array([0xff, 0xd8, 0xff, 0xe0]),
  } as unknown as MaxClient;

  start(): void {
    const stop = this.stopping = new AbortController();
    const log = { warn: (m: string) => void this.warned.push(m) };
    const outage = new Outage({ max: this.max, core: this.core, token: ex.TOKEN, log, file: stateFile(this.dir, 'memo', ex.TOKEN) });
    const core = outage.watched(this.core);
    const presses = new Presses(this.max, log);
    const deps = { max: this.max, core, titles: new ChatTitles(this.max), presses, token: ex.TOKEN, log };
    const arrived = (u: unknown) => {
      const press = callbackIdOf(u);
      if (press) presses.seen(press);
      outage.arrived(u);
    };
    this.work = Promise.all([
      pollForever({
        max: this.max, onUpdate: (u, plain) => handleUpdate(u, deps, plain), unsaved: (u) => outage.unsaved(u), healthy: core.healthy, log, place: placeIn(this.dir, ex.TOKEN, log), arrived, down: () => outage.long,
      }, stop.signal),
      pumpForever({ max: this.max, core, log, unreported: new Map(), silent: () => false }, stop.signal),
      outage.learn(stop.signal), outage.watch(stop.signal),
    ]);
  }

  /** Перезапуск: память бота пропадает, папка остаётся. */
  async restart(): Promise<void> {
    await this.stop();
    this.start();
  }

  async stop(): Promise<void> {
    this.stopping.abort();
    await Promise.all([this.work, vi.advanceTimersByTimeAsync(60_000)]);
  }

  async end(): Promise<void> {
    await this.stop();
    rmSync(this.dir, { recursive: true, force: true });
  }

  seconds = (n: number) => vi.advanceTimersByTimeAsync(n * 1000);
}
