// Терпение при перегрузке: сколько ждать, сколько запросов вести сразу, как часто писать в MAX.
import { HttpFailure } from './http.ts';

const sleep = (ms: number) => new Promise<void>((go) => setTimeout(go, ms));

/** Пауза, которую прерывает остановка бота. */
export const rest = (ms: number, stop: AbortSignal) => new Promise<void>((go) => {
  const done = () => {
    clearTimeout(timer);
    stop.removeEventListener('abort', done);
    go();
  };
  const timer = setTimeout(done, ms);
  stop.addEventListener('abort', done);
});

const FIRST_PAUSE_MS = 500;
const PAUSE_CAP_MS = 15_000;

/**
 * Повторять при временной ошибке, пока не выйдет время. Ядро или MAX назвали паузу (Retry-After) — ждём её, иначе каждый раз
 * вдвое дольше. Не хватает времени дождаться или ждать уже незачем (hopeless) — сразу последняя ошибка: решает тот, кто звал.
 */
export async function patiently<T>(budgetMs: number, work: () => Promise<T>, hopeless: () => boolean = () => false): Promise<T> {
  const until = Date.now() + budgetMs;
  for (let pause = FIRST_PAUSE_MS; ; pause = Math.min(pause * 2, PAUSE_CAP_MS)) {
    try {
      return await work();
    } catch (err) {
      if (!(err instanceof HttpFailure) || !err.temporary) throw err;
      const wait = err.retryAfterMs ?? pause;
      if (Date.now() + wait > until || hopeless()) throw err;
      await sleep(wait);
    }
  }
}

/** Не больше width дел сразу; остальные ждут своей очереди по порядку. */
export class Gate {
  private free: number;
  private readonly queue: (() => void)[] = [];
  constructor(width: number) {
    this.free = width;
  }

  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.free > 0) this.free--;
    else await new Promise<void>((go) => this.queue.push(go));
    try {
      return await work();
    } finally {
      const next = this.queue.shift();
      if (next) next();
      else this.free++;
    }
  }
}

/** Ровный шаг: не чаще perSecond раз в секунду, без залпов. */
export class Pace {
  private next = 0;
  private readonly stepMs: number;
  constructor(perSecond: number) {
    this.stepMs = 1000 / perSecond;
  }

  async turn(): Promise<void> {
    const now = Date.now();
    const at = Math.max(now, this.next);
    this.next = at + this.stepMs;
    if (at > now) await sleep(at - now);
  }
}

/** Дела с одним ключом — строго по порядку, с разными — одновременно, но не больше width сразу. Первая ошибка — после всех. */
export async function byKey<T>(items: T[], keyOf: (item: T) => string, width: number, work: (item: T) => Promise<void>): Promise<void> {
  const lanes = new Map<string, T[]>();
  for (const item of items) lanes.set(keyOf(item), [...(lanes.get(keyOf(item)) ?? []), item]);
  const gate = new Gate(width);
  const done = await Promise.allSettled([...lanes.values()].map((lane) => gate.run(async () => {
    for (const item of lane) await work(item);
  })));
  const failed = done.find((d) => d.status === 'rejected');
  if (failed) throw failed.reason;
}
