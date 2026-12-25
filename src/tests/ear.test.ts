// Бот жив и на связи с ядром, а сообщения жителей до него не доходят: он сам возвращает подписку MAX или говорит ядру, что не слышит.
import { once } from 'node:events';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readConfig } from '../config.ts';
import { coreClient, type CoreClient } from '../core/client.ts';
import { Ear, whenPolling, whenWebhook, type Check } from '../ear.ts';
import { HttpFailure, type Fetch } from '../http.ts';
import { maxClient, type MaxClient } from '../max/client.ts';
import { pumpOnce } from '../outbound.ts';
import type { SendResult } from '../types.ts';
import { webhookServer } from '../webhook.ts';
import * as ex from './examples.ts';

const SECRET = 's'.repeat(32);
const OURS = 'https://bot.example.ru/webhook/max';
const warned: string[] = [];
const log = { warn: (m: string) => void warned.push(m) };
const servers: Server[] = [];
afterEach(() => {
  vi.useRealTimers();
  warned.length = 0;
  for (const s of servers.splice(0)) s.close();
});

/** MAX, который помнит подписки этого бота. */
const fakeMax = (urls: string[]) => ({
  subscriptions: async () => [...urls],
  subscribe: async (url: string) => void urls.push(url),
}) as unknown as MaxClient;
const answers = (status: number) => (async () => new Response(null, { status })) as Fetch;
const nobody = (async () => { throw new TypeError('fetch failed'); }) as Fetch;

describe('вебхук: слышит ли бот жителей', () => {
  it('MAX отписал бота — подписка возвращается сама; своё проверочное событие бот узнаёт и ядру не передаёт', async () => {
    const got: unknown[] = [];
    let mine: (body: unknown) => boolean = () => false;
    const server = webhookServer(SECRET, async (u) => void got.push(u), { mine: (b) => mine(b) }).listen(0, '127.0.0.1');
    servers.push(server);
    await once(server, 'listening');
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/webhook/max`;
    const urls: string[] = [];
    const hook = whenWebhook({ max: fakeMax(urls), url, secret: SECRET, log });
    mine = hook.mine;
    expect([await hook.check(), await hook.check()]).toEqual([null, null]);
    expect(urls).toEqual([url]);
    expect(warned).toEqual([expect.stringContaining('подписки в MAX не было')]);
    expect(got).toEqual([]);
  });

  it('у бота есть подписка на чужой адрес — её не трогаем и свою рядом не ставим: жителям отвечали бы две системы', async () => {
    const urls = ['https://old.example.ru/hook'];
    const hook = whenWebhook({ max: fakeMax(urls), url: OURS, secret: SECRET, log, fetch: answers(200) });
    expect(await hook.check()).toContain('на другой адрес');
    expect(urls).toEqual(['https://old.example.ru/hook']);
  });

  it.each([
    ['адрес недоступен', nobody, 'недоступен'],
    ['роутер или сервер сайта отвечает ошибкой', answers(502), 'отвечает 502'],
    ['отвечает, но другая программа', answers(200), 'другая программа'],
  ])('подписка есть, а %s', async (_, road, why) => {
    const hook = whenWebhook({ max: fakeMax([OURS]), url: OURS, secret: SECRET, log, fetch: road });
    expect(await hook.check()).toContain(why);
  });

  it('MAX только что сам прислал событие — жителей слышно, даже если проверка изнутри не проходит', async () => {
    const hook = whenWebhook({ max: fakeMax([OURS]), url: OURS, secret: SECRET, log, fetch: nobody });
    expect(hook.mine(ex.text('тест'))).toBe(false);
    expect(await hook.check()).toBeNull();
  });

  it('подписку сняли сразу после события — возвращается при ближайшей же проверке, тишины не ждём', async () => {
    const urls: string[] = [];
    const hook = whenWebhook({ max: fakeMax(urls), url: OURS, secret: SECRET, log, fetch: nobody });
    hook.mine(ex.text('тест'));
    await hook.check();
    expect(urls).toEqual([OURS]);
  });
});

describe('опрос: слышит ли бот жителей', () => {
  it('подписка на вебхук оставляет опрос без событий; MAX молчит на сам опрос — тоже не слышно', async () => {
    let answeredAt = Date.now();
    expect(await whenPolling(fakeMax([]), () => answeredAt)()).toBeNull();
    expect(await whenPolling(fakeMax([OURS]), () => answeredAt)()).toContain('есть подписка на вебхук');
    answeredAt -= 6 * 60_000;
    expect(await whenPolling(fakeMax([]), () => answeredAt)()).toBe('MAX не отвечает на опрос');
  });
});

describe('что об этом узнаёт ядро', () => {
  function ear(check: Check) {
    vi.useFakeTimers();
    const stop = new AbortController();
    const e = new Ear(check, log);
    const done = e.listen(stop.signal);
    return { e, stop: async () => { stop.abort(); await done; } };
  }

  it('короткая заминка — молчим, больше пяти минут — говорим; одно и то же в журнал раз в минуту не пишется', async () => {
    let broken = false;
    const { e, stop } = ear(async () => { if (broken) throw new HttpFailure(503, 'MAX /subscriptions'); return null; });
    await vi.advanceTimersByTimeAsync(60_000);
    broken = true;
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(e.silent).toBe(false);
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(e.silent).toBe(true);
    broken = false;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(e.silent).toBe(false);
    expect(warned).toEqual(['жителей слышно', 'жителей не слышно: MAX /subscriptions: ответ 503', 'жителей слышно']);
    await stop();
  });

  it('не слышно с самого запуска — говорим сразу: так могло быть и до перезапуска', async () => {
    const { e, stop } = ear(async () => 'причина');
    await vi.advanceTimersByTimeAsync(0);
    expect(e.silent).toBe(true);
    await stop();
  });

  it('бот передаёт это ядру вместе с запросом очереди', async () => {
    const asked: string[] = [];
    const f = (async (url: string) => { asked.push(new URL(url).search); return Response.json({ items: [] }); }) as unknown as Fetch;
    const d = { max: fakeMax([]), core: coreClient('http://core', 'k', f), log, unreported: new Map<string, SendResult>() };
    await pumpOnce({ ...d, silent: () => false }, 25);
    await pumpOnce({ ...d, silent: () => true }, 25);
    expect(asked).toEqual(['?wait=25&limit=20', '?wait=25&limit=20&silent=true']);
  });
});

describe('запросы к MAX о подписке и настройки', () => {
  it('список и новая подписка — по справке MAX; отказ «success: false» виден', async () => {
    const asked: [string, string, unknown][] = [];
    let ok = true;
    const f = (async (url: string, init: RequestInit) => {
      asked.push([init.method!, new URL(url).pathname, init.body ? JSON.parse(init.body as string) : null]);
      return Response.json(init.method === 'GET' ? { subscriptions: [{ url: OURS, time: 1, update_types: null }] } : { success: ok });
    }) as unknown as Fetch;
    const max = maxClient('t', 'http://max', f);
    expect(await max.subscriptions()).toEqual([OURS]);
    await max.subscribe(OURS, SECRET);
    expect(asked).toEqual([
      ['GET', '/subscriptions', null],
      ['POST', '/subscriptions', { url: OURS, secret: SECRET, update_types: expect.arrayContaining(['message_created', 'message_callback']) as unknown }],
    ]);
    ok = false;
    await expect(max.subscribe(OURS, SECRET)).rejects.toThrow('MAX подписка');
  });

  it('токен бота не подошёл — сообщение жителю не списывается: токен исправят, и оно уйдёт', async () => {
    const results: SendResult[] = [];
    const max = { send: async () => { throw new HttpFailure(401, 'MAX /messages'); } } as unknown as MaxClient;
    const item = { id: 'o1', channel: 'max', chatId: '1', text: 'Заявка принята', buttons: [], createdAt: '2026-12-24T00:00:00Z' };
    const core = { outbox: async () => [item], result: async (_: string, r: SendResult) => void results.push(r) } as unknown as CoreClient;
    await pumpOnce({ max, core, log, unreported: new Map(), silent: () => false }, 0);
    expect(results).toEqual([{ ok: false, error: 'MAX /messages: ответ 401', retry: true }]);
  });

  it('без внешнего адреса вебхук не запускается', () => {
    const env = { MAX_BOT_TOKEN: 't', CORE_URL: 'http://core', CORE_KEY: 'k', BOT_MODE: 'webhook', MAX_WEBHOOK_SECRET: SECRET };
    expect(() => readConfig(env)).toThrow('MAX_WEBHOOK_URL');
    expect(readConfig({ ...env, MAX_WEBHOOK_URL: OURS }).webhookUrl).toBe(OURS);
  });
});
