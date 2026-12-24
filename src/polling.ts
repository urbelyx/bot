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
  place: Place;
  log: Log;
  /** MAX ответил на опрос. */
  answered?: () => void;
}

/** Отложенные события. Только в памяти: место чтения уже ушло дальше, и перезапуск бота их теряет. */
type Postponed = Set<unknown>;

/** Вернуться к отложенному событию позже, никого не задерживая. */
function later(d: Polling, postponed: Postponed, u: unknown, left = RETRIES, pause = RETRY_FIRST_MS): void {
  postponed.add(u);
  if (left === 0) return d.log.warn('опрос MAX: событие так и не принято ядром, обращение жителя надо разобрать вручную');
  setTimeout(() => {
    d.onUpdate(u).then(() => postponed.delete(u), () => later(d, postponed, u, left - 1, pause * RETRY_GROWTH));
  }, pause).unref();
}

async function take(d: Polling, postponed: Postponed, u: unknown, stop: AbortSignal): Promise<void> {
  // Остановка: начатое доводим, остальное из пачки после перезапуска MAX отдаст снова.
  if (stop.aborted) throw new Error('опрос MAX: остановка');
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
    // Ядро занято или недоступно — ждать надо всем. Иначе дело в самом событии: на нём падает ядро или ошибся сам бот.
    if (err instanceof HttpFailure) throw err;
    d.log.warn('опрос MAX: одно событие не обработано, отложено');
    later(d, postponed, u);
  }
}

export async function pollForever(d: Polling, stop: AbortSignal): Promise<void> {
  let marker = d.place.read();
  /** Номер с прошлого запуска MAX может уже не знать; номер, который он сам только что дал, — нет. */
  let old = marker !== null;
  let pause = 1000;
  const postponed: Postponed = new Set();
  while (!stop.aborted) {
    try {
      const page = await d.max.updates(marker, 30, stop);
      d.answered?.();
      // Маркер двигается только после того, как ядро приняло все обновления пачки (или одно неудачное отложено).
      await byKey(page.updates, chatIdOf, LANES, (u) => take(d, postponed, u, stop));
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
      await rest(pause, stop);
      pause = Math.min(pause * 2, 30_000);
    }
  }
  if (postponed.size > 0) d.log.warn(`опрос MAX: остановка, ядром не принято событий: ${postponed.size}, обращения жителей надо разобрать вручную`);
}
