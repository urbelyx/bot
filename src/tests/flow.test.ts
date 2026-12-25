// Бот целиком на подменённых MAX и ядре: что уходит в ядро, что уходит жителю.
import { describe, expect, it } from 'vitest';
import type { CoreClient } from '../core/client.ts';
import { HttpFailure } from '../http.ts';
import { handleUpdate, NotUnderstood } from '../inbound.ts';
import type { MaxClient } from '../max/client.ts';
import { ChatTitles } from '../max/titles.ts';
import { pumpOnce } from '../outbound.ts';
import { Presses } from '../presses.ts';
import type { ChannelEvent, OutgoingMessage, SendResult } from '../types.ts';
import { webhookServer } from '../webhook.ts';
import * as ex from './examples.ts';

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);

function fakes(failSend?: number, noTitle = false, coreStatus = 0) {
  const asked: string[] = [];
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
    async answerCallback(id, text) { answered.push(`${id}: ${text}`); },
    async chatTitle(id) { asked.push(id); if (noTitle) throw new HttpFailure(404, 'MAX /chats'); return 'Соседи, Выдуманная 15'; },
    async download() { return JPEG; },
    async updates() { return { updates: [], marker: null }; },
    async subscriptions() { return []; },
    async subscribe() {},
  };
  const core: CoreClient = {
    async event(e) { if (coreStatus) throw new HttpFailure(coreStatus, 'ядро: событие'); events.push(e); },
    async photo(eventId, index) { return `${eventId}#${index}`; },
    async outbox() { return queue.splice(0); },
    async result(id, r) { results.push([id, r]); },
    async healthy() { return true; },
    async memo() { return null; },
  };
  return { max, core, log, presses: new Presses(max, log), unreported: new Map<string, SendResult>(), silent: () => false, titles: new ChatTitles(max), events, results, sent, answered, asked };
}
const log = { warn: () => {} };

describe('бот', () => {
  it('кнопка: ответ MAX на нажатие и событие ядру', async () => {
    const f = fakes();
    await handleUpdate({ ...ex.callback, timestamp: Date.now() }, { ...f, token: ex.TOKEN, log });
    expect(f.answered).toEqual(['cb.1: Получено']);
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

describe('бот: групповые чаты и отказ ядра', () => {
  it('групповой чат: бота добавили — ядру с названием; дальше название из памяти, без запроса на каждое сообщение', async () => {
    const f = fakes();
    await handleUpdate(ex.added, { ...f, token: ex.TOKEN, log });
    for (let i = 0; i < 3; i++) await handleUpdate(ex.groupText, { ...f, token: ex.TOKEN, log });
    expect(f.events.map((e) => [e.kind, e.chat])).toEqual(['chat_joined', 'message', 'message', 'message']
      .map((k) => [k, { id: '-3003', kind: 'group', title: 'Соседи, Выдуманная 15' }]));
    expect(f.asked).toHaveLength(1);
    const none = fakes(undefined, true);
    for (let i = 0; i < 3; i++) await handleUpdate(ex.groupText, { ...none, token: ex.TOKEN, log });
    expect(none.events[2]!.chat).toEqual({ id: '-3003', kind: 'group' });
    expect(none.asked).toHaveLength(1);
  });

  it('ядро не поняло событие (400) — слова жителя не выброшены: это ошибка для повтора, но не общая; ядро недоступно — общая', async () => {
    const warned: string[] = [];
    await expect(handleUpdate(ex.text('тест'), { ...fakes(undefined, false, 400), token: ex.TOKEN, log: { warn: (m) => warned.push(m) } })).rejects.toThrow(NotUnderstood);
    expect(warned).toEqual(['ядро не поняло событие (message): не выброшено, принесём снова']);
    await expect(handleUpdate(ex.text('тест'), { ...fakes(undefined, false, 503), token: ex.TOKEN, log })).rejects.toThrow('503');
  });
});
