// Опрос MAX самим ботом (без внешнего адреса). Работает, только если у бота нет подписки на вебхук.
import { HttpFailure } from './http.ts';
import type { Log } from './inbound.ts';
import { chatIdOf } from './max/adapt.ts';
import type { MaxClient } from './max/client.ts';
import { byKey, patiently, rest } from './patience.ts';
import type { Place } from './place.ts';

/** Сколько жителей обслуживаем сразу. События одного чата — строго по порядку. */
const LANES = 8;
/** Столько ждём перегруженное ядро на одном событии, прежде чем взять у MAX всю пачку заново. */
const EVENT_BUDGET_MS = 90_000;
/** После стольких ошибок 500 при живом ядре событие откладываем: дело в нём самом. */
const STUCK_AFTER = 4;
/** Отложенное пробуем снова так же, как это делает MAX при вебхуке: через минуту и дальше в 2,5 раза реже, 10 раз. */
const RETRIES = 10;
const RETRY_FIRST_MS = 60_000;
const RETRY_GROWTH = 2.5;
/** Ядра нет уже долго: столько ошибок 500 подряд или один обрыв связи — и остальные события пачки не пробуем, иначе новых сообщений бот не увидит полчаса. */
const ENOUGH = 3;
/** Пока ядра нет, спрашиваем MAX чаще и берём больше: тем, кто написал сейчас, нужна памятка с телефонами. */
const OUTAGE_PAUSE_MS = 5000;
const OUTAGE_LIMIT = 1000;

class Stuck extends Error {}

export interface Polling {
  max: MaxClient;
  onUpdate: (u: unknown) => Promise<void>;
  /** Живы ли ядро и его база: иначе ошибка общая, и ждать надо всем. */
  healthy: () => Promise<boolean>;
  place: Place;
  log: Log;
  /** MAX ответил на опрос. */
  answered?: () => void;
  /** Обновление дошло до бота, хотя его очередь ещё не подошла. */
  arrived?: (u: unknown) => void;
  /** Ядра нет уже долго. */
  down?: () => boolean;
}

class Poller {
  /** Отложенные события. Только в памяти: место чтения уже ушло дальше, и перезапуск бота их теряет. */
  readonly postponed = new Set<unknown>();
  /** Сколько событий ядро приняло и сколько неудач было с последнего принятого. */
  private accepted = 0;
  private failures = 0;
  /** Событие, на котором ядро падает: сколько раз и сколько чужих к первому разу было принято. */
  private readonly suspects = new Map<string, { times: number; accepted: number }>();
  private readonly d: Polling;
  private readonly stop: AbortSignal;
  constructor(d: Polling, stop: AbortSignal) {
    this.d = d;
    this.stop = stop;
  }

  down = () => this.d.down?.() ?? false;

  /** Маркер двигается, только если это закончилось без ошибки: каждое событие ядро приняло или одно неудачное отложено. */
  async page(updates: unknown[]): Promise<void> {
    this.failures = 0;
    for (const u of updates) this.d.arrived?.(u);
    await byKey(updates, chatIdOf, LANES, (u) => this.take(u));
  }

  private async take(u: unknown): Promise<void> {
    // Остановка: начатое доводим, остальное из пачки после перезапуска MAX отдаст снова.
    if (this.stop.aborted) throw new Error('опрос MAX: остановка');
    if (this.down() && this.failures >= ENOUGH) throw new HttpFailure(0, 'ядро: событие');
    try {
      await patiently(EVENT_BUDGET_MS, () => this.once(u), this.down);
    } catch (err) {
      // Ядро занято или недоступно — ждать надо всем. Иначе дело в самом событии: на нём падает ядро, оно его не понимает или ошибся сам бот.
      if (err instanceof HttpFailure) throw err;
      this.d.log.warn('опрос MAX: одно событие не обработано, отложено');
      this.later(u);
    }
  }

  private async once(u: unknown): Promise<void> {
    try {
      await this.d.onUpdate(u);
      this.accepted += 1;
      this.failures = 0;
      this.suspects.delete(JSON.stringify(u));
    } catch (err) {
      const own = err instanceof HttpFailure && err.status === 500;
      this.failures += own ? 1 : ENOUGH;
      if (own && (await this.guilty(u))) throw new Stuck();
      throw err;
    }
  }

  /**
   * Виновато само событие: ядро живо, другие события за это время приняло, а на этом падает раз за разом. Если не принято ничего,
   * дело не в нём (например, у базы кончилось место): отложить такое в память — значит потерять при перезапуске бота.
   */
  private async guilty(u: unknown): Promise<boolean> {
    const key = JSON.stringify(u);
    const s = this.suspects.get(key) ?? { times: 0, accepted: this.accepted };
    s.times += 1;
    this.suspects.set(key, s);
    if (s.times < STUCK_AFTER || this.accepted === s.accepted || !(await this.d.healthy())) return false;
    this.suspects.delete(key);
    return true;
  }

  /** Вернуться к отложенному событию позже, никого не задерживая. */
  private later(u: unknown, left = RETRIES, pause = RETRY_FIRST_MS): void {
    this.postponed.add(u);
    if (left === 0) return this.d.log.warn('опрос MAX: событие так и не принято ядром, обращение жителя надо разобрать вручную');
    setTimeout(() => {
      this.d.onUpdate(u).then(() => this.postponed.delete(u), () => this.later(u, left - 1, pause * RETRY_GROWTH));
    }, pause).unref();
  }
}

export async function pollForever(d: Polling, stop: AbortSignal): Promise<void> {
  const poller = new Poller(d, stop);
  let marker = d.place.read();
  /** Номер с прошлого запуска MAX может уже не знать; номер, который он сам только что дал, — нет. */
  let old = marker !== null;
  let pause = 1000;
  while (!stop.aborted) {
    try {
      const page = await d.max.updates(marker, 30, stop, poller.down() ? OUTAGE_LIMIT : undefined);
      d.answered?.();
      await poller.page(page.updates);
      if (page.marker !== null && page.marker !== marker) d.place.write(page.marker);
      marker = page.marker;
      old = false;
      pause = 1000;
    } catch (err) {
      if (stop.aborted) break;
      d.log.warn(err instanceof Error ? err.message : 'опрос MAX: ошибка');
      if (old && err instanceof HttpFailure && err.status === 400) {
        d.log.warn('опрос MAX: прежнее место чтения не принято, начинаем с последнего обновления');
        marker = null;
        old = false;
      }
      await rest(poller.down() ? OUTAGE_PAUSE_MS : pause, stop);
      pause = Math.min(pause * 2, 30_000);
    }
  }
  if (poller.postponed.size > 0) d.log.warn(`опрос MAX: остановка, ядром не принято событий: ${poller.postponed.size}, обращения жителей надо разобрать вручную`);
}
