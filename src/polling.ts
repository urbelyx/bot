// Опрос MAX самим ботом (без внешнего адреса). Работает, только если у бота нет подписки на вебхук.
import { HttpFailure } from './http.ts';
import type { Log } from './inbound.ts';
import { chatIdOf } from './max/adapt.ts';
import type { MaxClient } from './max/client.ts';
import { byKey, patiently, rest } from './patience.ts';
import type { Place } from './place.ts';
import { Turns, type Stubborn } from './stubborn.ts';
import { Stuck, Suspects } from './suspects.ts';

/** Сколько жителей обслуживаем сразу. События одного чата — строго по порядку. */
const LANES = 8;
/** Столько ждём перегруженное ядро на одном событии, прежде чем взять у MAX всю пачку заново. */
const EVENT_BUDGET_MS = 90_000;
/** Пока ядро не приняло ничего другого, дело может быть и не в событии (например, у базы кончилось место): пробуем на каждом круге и попыток не считаем. */
const ROUND_MS = 15_000;
/** Ничего другого не принято, а кругов прошло столько: может быть, встали одни снимки. Отдаём слова без них. */
const PLAIN_ROUNDS = 8;
/** Отложенные идут ядру не больше чем по стольку сразу: новые сообщения их не ждут. */
const ROUND_LANES = 4;
/** Больше не откладываем: держим у MAX саму пачку. */
const POSTPONED_AT_MOST = 1000;
/** Ядра нет уже долго: столько ошибок 500 подряд или один обрыв связи — и остальные события пачки не пробуем, иначе новых сообщений бот не увидит полчаса. */
const ENOUGH = 3;
/** Пока ядра нет, спрашиваем MAX чаще и берём больше: тем, кто написал сейчас, нужна памятка с телефонами. */
const OUTAGE_PAUSE_MS = 5000;
const OUTAGE_LIMIT = 1000;

export interface Polling extends Stubborn {
  max: MaxClient;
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

/** Отложенное событие. */
interface Postponed {
  update: unknown;
  /** Место чтения, с которого MAX его отдал. */
  from: number | null;
  /** Сколько событий ядро приняло к последней неудаче с этим. Потом приняло ещё, а это снова нет — дело в нём (own). */
  seen: number;
  own: boolean;
  rounds: number;
  turns: Turns;
}

class Poller {
  /**
   * Сами события только в памяти, но записанное место чтения дальше первого из них не уходит: после перезапуска бот попросит их
   * у MAX снова, а принятое ядро узнает по номеру.
   */
  private readonly postponed = new Map<string, Postponed>();
  /** Откуда прочитана нынешняя пачка, откуда читать следующую и что записано. */
  private from: number | null;
  private next: number | null = null;
  private written: number | null;
  /** Сколько событий ядро приняло и сколько неудач было с последнего принятого. */
  private accepted = 0;
  private failures = 0;
  private readonly suspects: Suspects;
  private readonly d: Polling;
  private readonly stop: AbortSignal;
  constructor(d: Polling, stop: AbortSignal) {
    this.d = d;
    this.stop = stop;
    this.suspects = new Suspects(d.healthy);
    this.from = this.written = d.place.read();
  }

  get marker(): number | null { return this.from; }
  get waiting(): number { return this.postponed.size; }

  down = () => this.d.down?.() ?? false;

  /** Маркер двигается, только если это закончилось без ошибки: каждое событие ядро приняло или одно неудачное отложено. */
  async page({ updates, marker }: { updates: unknown[]; marker: number | null }): Promise<void> {
    this.failures = 0;
    for (const u of updates) this.d.arrived?.(u);
    await byKey(updates, chatIdOf, LANES, (u) => this.take(u));
    this.from = this.next = marker;
    this.keep();
  }

  /** Прежнее место MAX не принял: читаем с последнего обновления. */
  restart(): void {
    this.from = null;
  }

  /** Записать место чтения: самое раннее из мест отложенных. Прежнего места не было (null) — не записываем ничего, пока ядро не примет и это событие. */
  private keep(): void {
    const held = [...this.postponed.values()].map((p) => p.from);
    if (held.includes(null)) return;
    const place = held.length > 0 ? Math.min(...(held as number[])) : this.next;
    if (place === null || place === this.written) return;
    this.d.place.write(place);
    this.written = place;
  }

  private async take(u: unknown): Promise<void> {
    // Остановка: начатое доводим, остальное из пачки после перезапуска MAX отдаст снова.
    if (this.stop.aborted) throw new Error('опрос MAX: остановка');
    // Пачку прочитали второй раз из-за соседа, а это уже отложено.
    if (this.postponed.has(JSON.stringify(u))) return;
    if (this.down() && this.failures >= ENOUGH) throw new HttpFailure(0, 'ядро: событие');
    try {
      await patiently(EVENT_BUDGET_MS, () => this.once(u), this.down);
    } catch (err) {
      // Ядро занято или недоступно — ждать надо всем. Иначе дело в самом событии: ядро живо, но его не берёт, не понимает, или ошибся сам бот.
      if (err instanceof HttpFailure || this.postponed.size >= POSTPONED_AT_MOST) throw err;
      this.d.log.warn('опрос MAX: одно событие не обработано, отложено');
      this.postponed.set(JSON.stringify(u), { update: u, from: this.from, seen: this.accepted, own: false, rounds: 0, turns: new Turns() });
    }
  }

  private async once(u: unknown): Promise<void> {
    try {
      await this.suspects.pass(u, () => this.d.onUpdate(u));
      this.taken();
    } catch (err) {
      // Ядро живо и отказывает только этому событию: на остальные из пачки оно ответит.
      if (err instanceof Stuck) this.failures = 0;
      else this.failures += err instanceof HttpFailure && err.status === 500 ? 1 : ENOUGH;
      throw err;
    }
  }

  private taken(): void {
    this.accepted += 1;
    this.failures = 0;
  }

  /** Возвращаться к отложенным, никого не задерживая. Внутри чата — в том порядке, в каком писал житель. */
  async again(): Promise<void> {
    while (!this.stop.aborted) {
      await rest(ROUND_MS, this.stop);
      const due = [...this.postponed].filter(([, p]) => p.turns.due <= Date.now());
      if (due.length > 0 && (await this.d.healthy())) await byKey(due, ([, p]) => chatIdOf(p.update), ROUND_LANES, ([key, p]) => this.retry(key, p));
    }
  }

  private async retry(key: string, p: Postponed): Promise<void> {
    if (this.stop.aborted) return;
    const plain = p.turns.plain || p.rounds >= PLAIN_ROUNDS;
    try {
      await this.d.onUpdate(p.update, plain);
      this.taken();
    } catch {
      p.rounds += 1;
      if (plain) p.turns.tell(p.update, this.d);
      p.own ||= this.accepted !== p.seen;
      p.seen = this.accepted;
      if (!p.own || p.turns.later()) return;
      this.d.log.warn('опрос MAX: ядро месяц не принимает событие, больше не пробуем; житель предупреждён, слова не сохранены нигде');
    }
    this.postponed.delete(key);
    this.keep();
  }
}

export async function pollForever(d: Polling, stop: AbortSignal): Promise<void> {
  const poller = new Poller(d, stop);
  const again = poller.again();
  /** Номер с прошлого запуска MAX может уже не знать; номер, который он сам только что дал, — нет. */
  let old = poller.marker !== null;
  let pause = 1000;
  while (!stop.aborted) {
    try {
      const page = await d.max.updates(poller.marker, 30, stop, poller.down() ? OUTAGE_LIMIT : undefined);
      d.answered?.();
      await poller.page(page);
      old = false;
      pause = 1000;
    } catch (err) {
      if (stop.aborted) break;
      d.log.warn(err instanceof Error ? err.message : 'опрос MAX: ошибка');
      if (old && err instanceof HttpFailure && err.status === 400) {
        d.log.warn('опрос MAX: прежнее место чтения не принято, начинаем с последнего обновления');
        poller.restart();
        old = false;
      }
      await rest(poller.down() ? OUTAGE_PAUSE_MS : pause, stop);
      pause = Math.min(pause * 2, 30_000);
    }
  }
  await again;
  if (poller.waiting > 0) d.log.warn(`опрос MAX: остановка, ядром не принято событий: ${poller.waiting}; после запуска бот попросит их у MAX снова`);
}
