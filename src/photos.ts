// Фото жителя: скачать из MAX и передать ядру до события. Сам снимок бот не хранит и не разбирает.
import type { CoreClient } from './core/client.ts';
import { HttpFailure } from './http.ts';
import type { Log } from './inbound.ts';
import type { MaxClient } from './max/client.ts';
import type { ChannelEvent } from './types.ts';

export type ImageType = 'image/jpeg' | 'image/png' | 'image/webp';

/** Вид снимка по первым байтам: заголовку чужого сервера не верим. */
export function imageType(b: Uint8Array): ImageType | null {
  const ascii = (from: number, to: number) => String.fromCharCode(...b.subarray(from, to));
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b[0] === 0x89 && ascii(1, 4) === 'PNG') return 'image/png';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
  return null;
}

async function transfer(e: ChannelEvent, index: number, url: string, max: MaxClient, core: CoreClient, log: Log): Promise<string | null> {
  const data = await max.download(url).catch((err: unknown) => {
    log.warn(err instanceof Error ? err.message : 'MAX: фото не скачано');
    return null;
  });
  const type = data && imageType(data);
  if (!data || !type) return null;
  try {
    return await core.photo(e.eventId, index, data, type);
  } catch (err) {
    // Ядро временно недоступно — обновление придёт снова целиком. Отказ (не картинка, велика) — событие без фото.
    if (!(err instanceof HttpFailure) || err.temporary) throw err;
    log.warn(err.message);
    return null;
  }
}

/** Поставить номера фото в событие. Не получилось — fileId пуст, ядро само скажет жителю. */
export async function attachPhotos(e: ChannelEvent, urls: (string | null)[], max: MaxClient, core: CoreClient, log: Log): Promise<void> {
  if (e.chat.kind !== 'dialog') return;
  await Promise.all(e.attachments.map(async (a, i) => {
    if (a.kind !== 'image') return;
    const url = urls[i];
    a.fileId = url ? await transfer(e, i, url, max, core, log) : null;
  }));
}
