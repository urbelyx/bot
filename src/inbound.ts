// Входящее обновление MAX: ответить на нажатие кнопки, передать событие ядру.
import type { CoreClient } from './core/client.ts';
import { adaptUpdate, callbackIdOf, photoUrlsOf } from './max/adapt.ts';
import type { MaxClient } from './max/client.ts';
import { attachPhotos } from './photos.ts';

export interface Log {
  warn(message: string): void;
}

/**
 * Ошибка ядра пробрасывается: при вебхуке MAX повторит доставку, при опросе обновление будет взято снова.
 * Повтор безопасен — ядро узнаёт событие по номеру.
 */
export async function handleUpdate(update: unknown, deps: { max: MaxClient; core: CoreClient; token: string; log: Log }): Promise<void> {
  const callbackId = callbackIdOf(update);
  if (callbackId) await deps.max.answerCallback(callbackId).catch(() => deps.log.warn('MAX: ответ на кнопку не принят'));
  const event = adaptUpdate(update, deps.token);
  if (!event) return;
  await attachPhotos(event, photoUrlsOf(update), deps.max, deps.core, deps.log);
  await deps.core.event(event);
}
