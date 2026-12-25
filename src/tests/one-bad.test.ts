// Одно событие, которого ядро не берёт, не держит остальных жителей, а место чтения не уходит за непринятое. MAX здесь подставной и ведёт
// себя по своей справке: без номера отдаёт только последнее обновление, с номером — всё, начиная с него. Настоящий MAX так не проверен.
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpFailure } from '../http.ts';
import { NotUnderstood } from '../inbound.ts';
import type { MaxClient } from '../max/client.ts';
import { placeIn } from '../place.ts';
import { pollForever } from '../polling.ts';
import { webhookServer } from '../webhook.ts';

let dir: string;
const log = { warn: () => {} };
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'bot-bad-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const update = (chat: number, mid: string) => ({ message: { recipient: { chat_id: chat }, body: { mid } } });
const midOf = (u: unknown) => (u as ReturnType<typeof update>).message.body.mid;
const place = () => placeIn(dir, 'токен', log);
const refuse = (status: number) => () => { throw new HttpFailure(status, 'ядро'); };

/** Один запуск бота на ms миллисекунд; потом его убивают. bad — что ядро отвечает на события, чьё имя начинается с «bad». */
async function life(events: unknown[], ms: number, taken: string[], bad: (() => void | Promise<void>) | null, healthy = true) {
  const asked: (number | null)[] = [];
  const stop = new AbortController();
  const updates = async (marker: number | null) => {
    asked.push(marker);
    const from = marker ?? Math.max(0, events.length - 1);
    while (events.length <= from && !stop.signal.aborted) await new Promise((go) => setTimeout(go, 100));
    if (stop.signal.aborted) throw new HttpFailure(0, 'MAX');
    return { updates: events.slice(from, from + 100), marker: Math.min(events.length, from + 100) };
  };
  const onUpdate = async (u: unknown) => {
    if (midOf(u).startsWith('bad') && bad) await bad();
    taken.push(midOf(u));
  };
  const work = pollForever({ max: { updates } as unknown as MaxClient, onUpdate, healthy: async () => healthy, log, place: place() }, stop.signal);
  await vi.advanceTimersByTimeAsync(ms);
  const kept = place().read();
  stop.abort();
  await vi.advanceTimersByTimeAsync(100_000);
  await work;
  return { asked, kept };
}

describe('прежнего места чтения нет', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it.each([
    ['первый запуск или папку потеряли', () => {}],
    ['запись повреждена', () => { place().write(5); writeFileSync(join(dir, readdirSync(dir)[0]!), '{"mark'); }],
    ['запись пустая', () => { place().write(5); writeFileSync(join(dir, readdirSync(dir)[0]!), ''); }],
  ])('[7-1] %s: пока событие не принято, место за него не уходит; принято — записано', async (_what, before) => {
    before();
    const taken: string[] = [];
    const notUnderstood = () => { throw new NotUnderstood(); };
    const first = await life([update(1, 'bad')], 200_000, taken, notUnderstood);
    expect([first.kept, taken]).toEqual([null, []]);
    const second = await life([update(1, 'bad')], 5000, taken, null);
    expect([second.asked[0], second.kept, taken]).toEqual([null, 1, ['bad']]);
  });
});

describe('ядро живо, но события не берёт: опрос', () => {
  beforeEach(() => { vi.useFakeTimers(); place().write(0); });
  afterEach(() => void vi.useRealTimers());

  it.each([500, 503, 422])('[7-2] одно событие, ответ %i, других нет: следующее сообщение не ждёт', async (status) => {
    const events: unknown[] = [update(1, 'bad')];
    const taken: string[] = [];
    setTimeout(() => events.push(update(1, 'того же жителя'), update(2, 'соседа')), 15_000);
    const { kept } = await life(events, 16_000, taken, refuse(status));
    expect([taken.sort(), kept]).toEqual([['соседа', 'того же жителя'], 0]);
  });

  it('[7-2] на событии ядро молчит до тайм-аута: остальные всё равно проходят', async () => {
    const events = [update(1, 'bad'), update(1, 'а'), update(2, 'б')];
    const taken: string[] = [];
    await life(events, 70_000, taken, () => new Promise<void>((_, no) => setTimeout(() => no(new HttpFailure(0, 'ядро')), 15_000)));
    expect(taken.sort()).toEqual(['а', 'б']);
  });

  it.each([['одного жителя', () => 1], ['ста жителей', (i: number) => i + 10]])('[7-3] целая пачка таких событий от %s: следующее сообщение у ядра через секунды', async (_whose, chat) => {
    const events = [...Array.from({ length: 100 }, (_, i) => update(chat(i), `bad${i}`)), update(1, 'хорошее')];
    const taken: string[] = [];
    const { kept } = await life(events, 15_000, taken, refuse(500));
    expect([taken, kept]).toEqual([['хорошее'], 0]);
    await life(events, 15_000, taken, null);
    expect(new Set(taken).size).toBe(101);
    expect(place().read()).toBe(101);
  });

  it.each([[401, true], [429, true], [500, false]])('[7-4] ответ %i, ядро здорово — %s: дело не в событии, пачка ждёт у MAX', async (status, healthy) => {
    const events: unknown[] = [update(1, 'bad')];
    const { asked, kept } = await life(events, 300_000, [], refuse(status), healthy);
    expect([new Set(asked), kept]).toEqual([new Set([0]), 0]);
  });

  it('[7-5] пачку читают заново из-за соседа: отложенное не множится', async () => {
    const taken: string[] = [];
    const from = Date.now();
    const busy = [update(1, 'bad'), update(2, 'bad занято')];
    const stop = new AbortController();
    const max = { updates: async (m: number | null) => (m === 0 ? { updates: busy, marker: 2 } : new Promise((_, no) => stop.signal.addEventListener('abort', () => no(new HttpFailure(0, 'MAX'))))) } as unknown as MaxClient;
    const onUpdate = async (u: unknown) => {
      if (Date.now() - from < 400_000) refuse(midOf(u) === 'bad' ? 500 : 429)();
      taken.push(midOf(u));
    };
    const work = pollForever({ max, onUpdate, healthy: async () => true, log, place: place() }, stop.signal);
    await vi.advanceTimersByTimeAsync(460_000);
    // Двадцать чтений одной пачки: лишний раз ядро получит событие, только если оно принято между чтениями, и узнает его по номеру.
    expect([new Set(taken), place().read()]).toEqual([new Set(['bad', 'bad занято']), 2]);
    expect(taken.length).toBeLessThanOrEqual(3);
    stop.abort();
    await work;
  });
});

describe('ядро живо, но события не берёт: вебхук', () => {
  it('[7-6] шестнадцать таких событий разом: места они не занимают, сообщение соседа принято за секунды', async () => {
    const secret = 's'.repeat(32);
    const onUpdate = async (u: unknown) => { if (midOf(u).startsWith('bad')) refuse(500)(); };
    const server = webhookServer(secret, onUpdate, { healthy: async () => true }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const post = async (mid: string) => (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/webhook/max`,
      { method: 'POST', headers: { 'x-max-bot-api-secret': secret }, body: JSON.stringify(update(1, mid)) })).status;
    const from = Date.now();
    const bad = Promise.all(Array.from({ length: 16 }, (_, i) => post(`bad${i}`)));
    await new Promise((go) => setTimeout(go, 100));
    expect(await post('соседа')).toBe(200);
    expect(Date.now() - from).toBeLessThan(8000);
    expect(new Set(await bad)).toEqual(new Set([503]));
    server.close();
  }, 30_000);
});
