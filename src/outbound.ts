// Исходящие: забрать из очереди ядра, отправить в MAX, сообщить ядру результат.
import type { CoreClient } from './core/client.ts';
import { HttpFailure } from './http.ts';
import type { Log } from './inbound.ts';
import type { MaxClient } from './max/client.ts';
import { byKey, patiently, rest } from './patience.ts';
import type { OutgoingMessage, SendResult } from './types.ts';

/** Сколько диалогов обслуживаем сразу. Внутри диалога порядок строгий. */
const LANES = 8;
/** Столько добиваемся, чтобы ядро узнало результат. Меньше двух минут, после которых оно выдаёт сообщение снова. */
const RESULT_BUDGET_MS = 75_000;
/** Ядра нет — спрашиваем очередь не реже: вернулось, а житель ждёт ответа об опасности. */
const PAUSE_CAP_MS = 5000;

/**
 * Что уже отправлено в MAX, а ядро об этом ещё не знает: перегрузка или обрыв. Ядро выдаст такое сообщение снова —
 * жителю второй раз не шлём, только сообщаем результат. Мягкую остановку бота список переживает (unreported.ts), внезапную — нет.
 */
export type Unreported = Map<string, SendResult>;

export interface Outbound {
  max: MaxClient;
  core: CoreClient;
  log: Log;
  unreported: Unreported;
  /** Бот не слышит жителей (ear.ts). */
  silent: () => boolean;
}

async function deliver(d: Outbound, m: OutgoingMessage): Promise<SendResult> {
  try {
    await d.max.send(m.chatId, m.text, m.buttons);
    return { ok: true, error: null, retry: false };
  } catch (err) {
    const f = err instanceof HttpFailure ? err : new HttpFailure(0, 'MAX');
    // 401 — дело в токене бота, а не в жителе: токен исправят, и сообщение уйдёт.
    return { ok: false, error: f.message, retry: f.temporary || f.status === 401 };
  }
}

async function handOver(d: Outbound, m: OutgoingMessage): Promise<boolean> {
  const r = d.unreported.get(m.id) ?? (await deliver(d, m));
  if (r.ok) d.unreported.set(m.id, r);
  try {
    await patiently(RESULT_BUDGET_MS, () => d.core.result(m.id, r));
    d.unreported.delete(m.id);
  } catch (err) {
    // Ядро про это сообщение не знает (404) — помнить незачем. Иначе остальных жителей из-за одного результата не держим.
    if (err instanceof HttpFailure && !err.temporary) d.unreported.delete(m.id);
    d.log.warn(err instanceof Error ? err.message : 'результат: ошибка');
  }
  return r.ok;
}

/** Один круг: длинный опрос очереди и отправка. Возвращает, сколько отправлено. */
export async function pumpOnce(d: Outbound, waitSec: number, stop?: AbortSignal): Promise<number> {
  const items = await d.core.outbox(waitSec, d.silent(), stop);
  let sent = 0;
  await byKey(items, (m) => m.chatId, LANES, async (m) => {
    if (await handOver(d, m)) sent++;
  });
  return sent;
}

/** Остановка прерывает только ожидание: выданное ядром отправляется до конца, иначе житель получил бы это дважды или на две минуты позже. */
export async function pumpForever(d: Outbound, stop: AbortSignal): Promise<void> {
  let pause = 1000;
  while (!stop.aborted) {
    try {
      await pumpOnce(d, 25, stop);
      pause = 1000;
    } catch (err) {
      if (stop.aborted) return;
      d.log.warn(err instanceof Error ? err.message : 'очередь: ошибка');
      const asked = err instanceof HttpFailure ? err.retryAfterMs : null;
      await rest(asked ?? pause, stop);
      pause = Math.min(pause * 2, PAUSE_CAP_MS);
    }
  }
}
