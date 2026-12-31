// Входящее обновление MAX: передать событие ядру и ответить на нажатие кнопки.
import type { CoreClient } from './core/client.ts';
import { HttpFailure } from './http.ts';
import { adaptUpdate, callbackIdOf, photoUrlsOf } from './max/adapt.ts';
import type { MaxClient } from './max/client.ts';
import type { ChatTitles } from './max/titles.ts';
import { attachPhotos } from './photos.ts';
import type { Presses } from './presses.ts';

export interface Log {
  warn(message: string): void;
}

/** Ядро живо, но такого события не понимает: оно старше бота. Дело в этом событии, остальных жителей оно не держит. */
export class NotUnderstood extends Error {}

/**
 * Без ошибки — ядро записало событие. Любая ошибка — не записало, и его надо принести снова: при вебхуке это сделает MAX,
 * при опросе — сам бот. Повтор безопасен, ядро узнаёт событие по номеру. Выбрасывать нельзя ничего: это слова жителя.
 * plain — событие не берут раз за разом: снимки не передаём, чтобы из-за них не пропали слова. Снимок без слов ядро попросит прислать ещё раз.
 */
export async function handleUpdate(update: unknown, deps: { max: MaxClient; core: CoreClient; titles: ChatTitles; presses: Presses; token: string; log: Log }, plain = false): Promise<void> {
  const callbackId = callbackIdOf(update);
  if (callbackId) deps.presses.seen(callbackId);
  const event = adaptUpdate(update, deps.token);
  if (event) {
    if (event.chat.kind === 'group' && event.kind !== 'chat_left') {
      const title = event.kind === 'chat_joined' ? await deps.titles.load(event.chat.id) : deps.titles.peek(event.chat.id);
      if (title) event.chat.title = title;
    }
    await attachPhotos(event, plain ? [] : photoUrlsOf(update), deps.max, deps.core, deps.log);
    await deps.core.event(event).catch((e: unknown) => {
      if (!(e instanceof HttpFailure && e.status === 400)) throw e;
      deps.log.warn(`ядро не поняло событие (${event.kind}): не выброшено, принесём снова`);
      throw new NotUnderstood();
    });
  }
  if (callbackId) deps.presses.saved(callbackId);
}
