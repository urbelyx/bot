// Ответ на нажатие кнопки. «Получено» житель видит, только когда ядро записало нажатие: до этого оно может и не дойти.
import type { Log } from './inbound.ts';
import type { MaxClient } from './max/client.ts';

/** Дольше житель на часики у кнопки не смотрит. */
const WAIT_MS = 5000;
/** Столько нажатий помним, чтобы на повтор той же доставки не ответить второй раз. */
const REMEMBER = 10_000;
export const SAVED = 'Получено';
export const NOT_SAVED = 'Пока не сохранено, повторим сами. Если срочно, звоните 112';

export class Presses {
  /** Номер нажатия → часы ожидания; null — ответили. */
  private readonly presses = new Map<string, NodeJS.Timeout | null>();
  private readonly max: Pick<MaxClient, 'answerCallback'>;
  private readonly log: Log;
  constructor(max: Pick<MaxClient, 'answerCallback'>, log: Log) {
    this.max = max;
    this.log = log;
  }

  /** Нажатие дошло до бота. MAX может принести его ещё не раз, житель нажимал один. */
  seen(id: string): void {
    if (this.presses.has(id)) return;
    this.presses.set(id, setTimeout(() => this.answer(id, NOT_SAVED), WAIT_MS).unref());
    for (const old of this.presses.keys()) {
      if (this.presses.size <= REMEMBER) break;
      this.presses.delete(old);
    }
  }

  /** Ядро записало нажатие. */
  saved(id: string): void {
    if (this.presses.get(id)) this.answer(id, SAVED);
  }

  /** Никто не ждёт, пока MAX примет ответ: на пике это лишняя задержка для жителей. */
  private answer(id: string, text: string): void {
    clearTimeout(this.presses.get(id) ?? undefined);
    this.presses.set(id, null);
    void this.max.answerCallback(id, text).catch(() => this.log.warn('MAX: ответ на кнопку не принят'));
  }
}
