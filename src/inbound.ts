// Входящее обновление MAX: ответить на нажатие кнопки, передать событие ядру.
import type { CoreClient } from './core/client.ts';
import { HttpFailure } from './http.ts';
import { adaptUpdate, callbackIdOf, photoUrlsOf } from './max/adapt.ts';
import type { MaxClient } from './max/client.ts';
import type { ChatTitles } from './max/titles.ts';
import { attachPhotos } from './photos.ts';

export interface Log {
  warn(message: string): void;
}

/**
 * Ошибка ядра пробрасывается: при вебхуке MAX повторит доставку, при опросе обновление будет взято снова.
 * Повтор безопасен — ядро узнаёт событие по номеру. Событие, которое ядро не поняло (400), пропускается:
 * повторять его бесполезно, а очередь за ним встала бы для всех жителей.
 */
export async function handleUpdate(update: unknown, deps: { max: MaxClient; core: CoreClient; titles: ChatTitles; token: string; log: Log }): Promise<void> {
  const callbackId = callbackIdOf(update);
  // Ядро не ждёт, пока MAX примет ответ на кнопку: на пике это лишняя задержка для жителя.
  if (callbackId) void deps.max.answerCallback(callbackId).catch(() => deps.log.warn('MAX: ответ на кнопку не принят'));
  const event = adaptUpdate(update, deps.token);
  if (!event) return;
  if (event.chat.kind === 'group' && event.kind !== 'chat_left') {
    const title = event.kind === 'chat_joined' ? await deps.titles.load(event.chat.id) : deps.titles.peek(event.chat.id);
    if (title) event.chat.title = title;
  }
  await attachPhotos(event, photoUrlsOf(update), deps.max, deps.core, deps.log);
  try {
    await deps.core.event(event);
  } catch (e) {
    if (!(e instanceof HttpFailure && e.status === 400)) throw e;
    deps.log.warn(`ядро не приняло событие (${event.kind}) — пропущено`);
  }
}
