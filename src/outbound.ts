// Исходящие: забрать из очереди ядра, отправить в MAX, сообщить ядру результат.
import type { CoreClient } from './core/client.ts';
import { HttpFailure } from './http.ts';
import type { Log } from './inbound.ts';
import type { MaxClient } from './max/client.ts';
import type { OutgoingMessage, SendResult } from './types.ts';

async function deliver(max: MaxClient, m: OutgoingMessage): Promise<SendResult> {
  try {
    await max.send(m.chatId, m.text, m.buttons);
    return { ok: true, error: null, retry: false };
  } catch (err) {
    const f = err instanceof HttpFailure ? err : new HttpFailure(0, 'MAX');
    return { ok: false, error: f.message, retry: f.temporary };
  }
}

/** Один круг: длинный опрос очереди и отправка по порядку. Возвращает, сколько отправлено. */
export async function pumpOnce(deps: { max: MaxClient; core: CoreClient }, waitSec: number): Promise<number> {
  const items = await deps.core.outbox(waitSec);
  let sent = 0;
  for (const m of items) {
    const r = await deliver(deps.max, m);
    await deps.core.result(m.id, r);
    if (r.ok) sent++;
  }
  return sent;
}

export async function pumpForever(deps: { max: MaxClient; core: CoreClient; log: Log }, stop: AbortSignal): Promise<void> {
  let pause = 1000;
  while (!stop.aborted) {
    try {
      await pumpOnce(deps, 25);
      pause = 1000;
    } catch (err) {
      deps.log.warn(err instanceof Error ? err.message : 'очередь: ошибка');
      await new Promise((r) => setTimeout(r, pause));
      pause = Math.min(pause * 2, 30_000);
    }
  }
}
