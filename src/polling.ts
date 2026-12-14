// Опрос MAX самим ботом (без внешнего адреса). Работает, только если у бота нет подписки на вебхук.
import type { Log } from './inbound.ts';
import type { MaxClient } from './max/client.ts';

export async function pollForever(max: MaxClient, onUpdate: (u: unknown) => Promise<void>, log: Log, stop: AbortSignal): Promise<void> {
  let marker: number | null = null;
  let pause = 1000;
  while (!stop.aborted) {
    try {
      const page = await max.updates(marker, 30);
      // Маркер двигается только после того, как ядро приняло все обновления пачки.
      for (const u of page.updates) await onUpdate(u);
      marker = page.marker;
      pause = 1000;
    } catch (err) {
      log.warn(err instanceof Error ? err.message : 'опрос MAX: ошибка');
      await new Promise((r) => setTimeout(r, pause));
      pause = Math.min(pause * 2, 30_000);
    }
  }
}
