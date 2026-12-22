// Бот целиком на подменённых MAX и ядре: что уходит в ядро, что уходит жителю.
import { describe, expect, it } from 'vitest';
import type { CoreClient } from '../core/client.ts';
import { HttpFailure } from '../http.ts';
import { handleUpdate } from '../inbound.ts';
import type { MaxClient } from '../max/client.ts';
import { pumpOnce } from '../outbound.ts';
import type { ChannelEvent, OutgoingMessage, SendResult } from '../types.ts';
import { webhookServer } from '../webhook.ts';
import * as ex from './examples.ts';

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);

function fakes(failSend?: number) {
  const events: ChannelEvent[] = [];
  const results: [string, SendResult][] = [];
  const sent: string[] = [];
  const answered: string[] = [];
  const queue: OutgoingMessage[] = [
    { id: 'o1', channel: 'max', chatId: '1001', text: 'Первое', buttons: [], createdAt: '2026-12-14T00:00:00Z' },
    { id: 'o2', channel: 'max', chatId: '1001', text: 'Второе', buttons: [], createdAt: '2026-12-14T00:00:01Z' },
  ];
  const max: MaxClient = {
    async send(_chat, text) {
      if (failSend) throw new HttpFailure(failSend, 'MAX /messages');
      sent.push(text);
    },
    async answerCallback(id) { answered.push(id); },
    async download() { return JPEG; },
    async updates() { return { updates: [], marker: null }; },
  };
  const core: CoreClient = {
    async event(e) { events.push(e); },
    async photo(eventId, index) { return `${eventId}#${index}`; },
    async outbox() { return queue.splice(0); },
    async result(id, r) { results.push([id, r]); },
  };
  return { max, core, events, results, sent, answered };
}
const log = { warn: () => {} };

describe('бот', () => {
  it('кнопка: ответ MAX на нажатие и событие ядру', async () => {
    const f = fakes();
    await handleUpdate(ex.callback, { ...f, token: ex.TOKEN, log });
    expect(f.answered).toEqual(['cb.1']);
    expect(f.events[0]).toMatchObject({ kind: 'button', button: 'hz:yes' });
  });

  it('очередь: отправка по порядку и результат ядру', async () => {
    const f = fakes();
    expect(await pumpOnce(f, 0)).toBe(2);
    expect(f.sent).toEqual(['Первое', 'Второе']);
    expect(f.results.map(([id, r]) => [id, r.ok])).toEqual([['o1', true], ['o2', true]]);
  });

  it('MAX занят — повтор; бот заблокирован жителем — без повтора', async () => {
    const busy = fakes(429);
    await pumpOnce(busy, 0);
    expect(busy.results[0]![1]).toMatchObject({ ok: false, retry: true });
    const blocked = fakes(403);
    await pumpOnce(blocked, 0);
    expect(blocked.results[0]![1]).toMatchObject({ ok: false, retry: false, error: 'MAX /messages: ответ 403' });
  });

  it('вебхук: без секрета — 401; с секретом — событие ядру; ядро недоступно — 503', async () => {
    const secret = 's'.repeat(32);
    let fail = false;
    const got: unknown[] = [];
    const server = webhookServer(secret, async (u) => {
      if (fail) throw new Error('ядро');
      got.push(u);
    }).listen(0);
    const port = (server.address() as { port: number }).port;
    const post = (s?: string) => fetch(`http://127.0.0.1:${port}/webhook/max`, {
      method: 'POST', body: JSON.stringify(ex.text('тест')), headers: s ? { 'x-max-bot-api-secret': s } : {},
    });
    expect((await post()).status).toBe(401);
    expect((await post(secret)).status).toBe(200);
    fail = true;
    expect((await post(secret)).status).toBe(503);
    server.close();
    expect(got).toHaveLength(1);
  });
});
