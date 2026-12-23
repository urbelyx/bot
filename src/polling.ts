// Опрос MAX самим ботом (без внешнего адреса). Работает, только если у бота нет подписки на вебхук.
import { HttpFailure } from './http.ts';
import type { Log } from './inbound.ts';
import { chatIdOf } from './max/adapt.ts';
import type { MaxClient } from './max/client.ts';
import { byKey, patiently } from './patience.ts';

/** Сколько жителей обслуживаем сразу. События одного чата — строго по порядку. */
const LANES = 8;
/** Столько ждём перегруженное ядро на одном событии, прежде чем взять у MAX всю пачку заново. */
const EVENT_BUDGET_MS = 90_000;
/** После стольких ошибок 500 подряд при живом ядре событие откладываем: дело в нём самом. */
const STUCK_AFTER = 4;
/** Отложенное пробуем снова так же, как это делает MAX при вебхуке: через минуту и дальше в 2,5 раза реже, 10 раз. */
const RETRIES = 10;
const RETRY_FIRST_MS = 60_000;
const RETRY_GROWTH = 2.5;

class Stuck extends Error {}

export interface Polling {
  max: MaxClient;
  onUpdate: (u: unknown) => Promise<void>;
  /** Живы ли ядро и его база: иначе ошибка общая, и ждать надо всем. */
  healthy: () => Promise<boolean>;
  log: Log;
}

/** Вернуться к отложенному событию позже, никого не задерживая. */
function later(d: Polling, u: unknown, left = RETRIES, pause = RETRY_FIRST_MS): void {
  if (left === 0) return d.log.warn('опрос MAX: событие так и не принято ядром, обращение жителя надо разобрать вручную');
  setTimeout(() => {
    d.onUpdate(u).catch(() => later(d, u, left - 1, pause * RETRY_GROWTH));
  }, pause).unref();
}

async function take(d: Polling, u: unknown): Promise<void> {
  let broken = 0;
  try {
    await patiently(EVENT_BUDGET_MS, async () => {
      try {
        await d.onUpdate(u);
      } catch (err) {
        if (err instanceof HttpFailure && err.status === 500 && ++broken >= STUCK_AFTER && (await d.healthy())) throw new Stuck();
        throw err;
      }
    });
  } catch (err) {
    if (!(err instanceof Stuck)) throw err;
    d.log.warn('опрос MAX: ядро не справилось с одним событием, отложено');
    later(d, u);
  }
}

export async function pollForever(d: Polling, stop: AbortSignal): Promise<void> {
  let marker: number | null = null;
  let pause = 1000;
  while (!stop.aborted) {
    try {
      const page = await d.max.updates(marker, 30);
      // Маркер двигается только после того, как ядро приняло все обновления пачки (или одно неудачное отложено).
      await byKey(page.updates, chatIdOf, LANES, (u) => take(d, u));
      marker = page.marker;
      pause = 1000;
    } catch (err) {
      d.log.warn(err instanceof Error ? err.message : 'опрос MAX: ошибка');
      await new Promise((r) => setTimeout(r, pause));
      pause = Math.min(pause * 2, 30_000);
    }
  }
}
