// Одно событие, которого ядро не берёт, не должно держать остальных жителей. Здесь решается, в нём ли дело: ядро живо, а на этом событии
// отказывает раз за разом. Приняло ли ядро за это время что-то ещё, не важно: ночью пишет один житель, и соседа для сравнения нет.
import { HttpFailure } from './http.ts';

/** Столько отказов подряд при живом ядре, и дело в самом событии. */
const STUCK_AFTER = 4;
/** Столько событий подряд ядро не взяло и ни одного не приняло: следующим хватает одной попытки, иначе целая пачка таких стояла бы минутами. */
const ROW = 3;
/** Больше не помним: самые давние забываются, и попытки им считаются заново. */
const AT_MOST = 10_000;

/** Ядро живо, а этого события не берёт: принести его снова, но позже остальных. */
export class Stuck extends Error {
  constructor() {
    super('ядро живо, но этого события не берёт');
  }
}

/** Ключ не подошёл или ядро занято: дело не в событии, так ответили бы на любое. */
const forAnyone = (status: number) => status === 401 || status === 403 || status === 429;

export class Suspects {
  private readonly times = new Map<string, number>();
  private row = 0;
  private readonly healthy: () => Promise<boolean>;
  /** healthy — живы ли ядро и его база: иначе ошибка общая, и ждать надо всем. */
  constructor(healthy: () => Promise<boolean>) {
    this.healthy = healthy;
  }

  /** Передать событие ядру. Дело в нём самом — ошибка Stuck, остальные ошибки как есть. */
  async pass(update: unknown, work: () => Promise<void>): Promise<void> {
    const key = JSON.stringify(update);
    try {
      await work();
    } catch (err) {
      if (err instanceof HttpFailure && (await this.guilty(key, err.status))) throw new Stuck();
      throw err;
    }
    this.times.delete(key);
    this.row = 0;
  }

  private async guilty(key: string, status: number): Promise<boolean> {
    if (forAnyone(status)) return false;
    const times = (this.times.get(key) ?? 0) + 1;
    this.times.set(key, times);
    if (this.times.size > AT_MOST) this.times.delete(this.times.keys().next().value!);
    if (times < (this.row >= ROW ? 1 : STUCK_AFTER) || !(await this.healthy())) return false;
    // В первый раз: это же событие, принесённое снова, ряд не удлиняет.
    if (times <= STUCK_AFTER) this.row += 1;
    return true;
  }
}
