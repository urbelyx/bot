// Фото жителя на подменённых MAX и ядре.
import { describe, expect, it } from 'vitest';
import type { CoreClient } from '../core/client.ts';
import { coreClient } from '../core/client.ts';
import { HttpFailure } from '../http.ts';
import { handleUpdate } from '../inbound.ts';
import { maxClient, type MaxClient } from '../max/client.ts';
import { ChatTitles } from '../max/titles.ts';
import { Presses } from '../presses.ts';
import type { ChannelEvent } from '../types.ts';
import * as ex from './examples.ts';

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
const URL1 = 'https://i.example.ru/1.jpg';
const image = (url?: string) => ({ type: 'image', payload: url ? { url } : {} });
const message = (attachments: object[], chat_type = 'dialog') => ({
  update_type: 'message_created', timestamp: 1765700000000,
  message: { sender: { user_id: 2002, name: 'Тест' }, recipient: { chat_id: 1001, chat_type }, body: { mid: 'mid.p', text: 'вот', attachments } },
});

async function run(update: object, download: MaxClient['download'], photo: CoreClient['photo'] = async (_e, i) => `id-${i}`) {
  const events: ChannelEvent[] = [];
  const max = { download, chatTitle: async () => null } as unknown as MaxClient;
  const core = { photo, event: async (e: ChannelEvent) => { events.push(e); } } as unknown as CoreClient;
  await handleUpdate(update, { max, core, titles: new ChatTitles(max), presses: new Presses(max, { warn: () => {} }), token: ex.TOKEN, log: { warn: () => {} } });
  return events;
}

describe('фото жителя', () => {
  it('снимки уходят ядру до события, номера — на своих местах', async () => {
    const [e] = await run(message([image(URL1), { type: 'audio', payload: {} }, image(URL1)]), async () => JPEG);
    expect(e!.attachments).toEqual([{ kind: 'image', fileId: 'id-0' }, { kind: 'audio' }, { kind: 'image', fileId: 'id-2' }]);
  });

  it('не скачалось, не картинка, ядро не приняло — событие уходит без снимка', async () => {
    const none = [{ kind: 'image', fileId: null }];
    const fail = (status: number) => async () => { throw new HttpFailure(status, 'тест'); };
    expect((await run(message([image(URL1)]), fail(0)))[0]!.attachments).toEqual(none);
    expect((await run(message([image(URL1)]), async () => new Uint8Array([1, 2, 3])))[0]!.attachments).toEqual(none);
    expect((await run(message([image(URL1)]), async () => JPEG, fail(415)))[0]!.attachments).toEqual(none);
    expect((await run(message([image()]), async () => JPEG))[0]!.attachments).toEqual(none);
  });

  it('ядро временно недоступно — ошибка наверх, обновление придёт снова', async () => {
    await expect(run(message([image(URL1)]), async () => JPEG, async () => { throw new HttpFailure(503, 'тест'); })).rejects.toThrow();
  });

  it('из домового чата снимки не скачиваются', async () => {
    const [e] = await run(message([image(URL1)], 'chat'), async () => { throw new Error('не должны скачивать'); });
    expect(e!.attachments).toEqual([{ kind: 'image' }]);
  });

  it('скачивание: без токена, только https и не наша сеть, не больше 10 МБ', async () => {
    const calls: RequestInit[] = [];
    let size = 4;
    const f = (async (_u: string, init: RequestInit) => { calls.push(init); return new Response(new Uint8Array(size)); }) as typeof fetch;
    const max = maxClient(ex.TOKEN, 'https://max.test', f);
    expect((await max.download(URL1)).length).toBe(4);
    expect(calls[0]!.headers).toBeUndefined();
    for (const bad of ['http://i.example.ru/1.jpg', 'https://10.0.0.1/1.jpg', 'https://localhost/1.jpg', 'https://server.lan/1.jpg', 'не адрес']) {
      await expect(max.download(bad)).rejects.toThrow();
    }
    expect(calls).toHaveLength(1);
    size = 11 * 1024 * 1024;
    await expect(max.download(URL1)).rejects.toThrow('413');
  });

  it('запрос к ядру: номер события, место и вид снимка', async () => {
    let seen: [string, Record<string, string>] | null = null;
    const f = (async (u: string, init: RequestInit) => { seen = [u, init.headers as Record<string, string>]; return Response.json({ id: 'p1' }, { status: 201 }); }) as typeof fetch;
    expect(await coreClient('http://core.test', 'key', f).photo('message:mid.1', 2, JPEG, 'image/jpeg')).toBe('p1');
    expect(seen![0]).toBe('http://core.test/channel/photos?channel=max&eventId=message%3Amid.1&index=2');
    expect(seen![1]).toMatchObject({ 'content-type': 'image/jpeg', authorization: 'Bearer key' });
  });
});
