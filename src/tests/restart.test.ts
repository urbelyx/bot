// Перезапуск бота посреди работы: сообщения жителей не пропадают, начатое доводится до конца, ответ не уходит дважды.
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readConfig } from '../config.ts';
import type { CoreClient } from '../core/client.ts';
import { HttpFailure } from '../http.ts';
import type { MaxClient } from '../max/client.ts';
import { pumpForever } from '../outbound.ts';
import { placeIn } from '../place.ts';
import { pollForever } from '../polling.ts';
import type { OutgoingMessage } from '../types.ts';
import { webhookServer } from '../webhook.ts';

let dir: string;
const warned: string[] = [];
const log = { warn: (m: string) => void warned.push(m) };
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'bot-place-')); warned.length = 0; });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const stopped = (stop: AbortSignal) => new Promise<never>((_, no) => stop.addEventListener('abort', () => no(new HttpFailure(0, 'MAX'))));
const update = (chat: number, mid: string) => ({ message: { recipient: { chat_id: chat }, body: { mid } } });
const midOf = (u: unknown) => (u as ReturnType<typeof update>).message.body.mid;

/** MAX по справке: без номера отдаёт только последнее обновление, с номером — всё, начиная с него. По две штуки. */
function fakeMax(events: unknown[]) {
  const asked: (number | null)[] = [];
  const updates = async (marker: number | null, _sec: number, stop: AbortSignal) => {
    asked.push(marker);
    const from = marker ?? Math.max(0, events.length - 1);
    const page = events.slice(from, from + 2);
    return page.length ? { updates: page, marker: from + page.length } : stopped(stop);
  };
  return { asked, max: { updates } as unknown as MaxClient };
}

/** Один запуск бота: читает MAX, пока onUpdate не попросит остановиться. */
async function life(max: MaxClient, onUpdate: (mid: string, stop: () => void) => Promise<void> | void) {
  const stop = new AbortController();
  await pollForever({ max, onUpdate: async (u) => onUpdate(midOf(u), () => stop.abort()), healthy: async () => true, log, place: placeIn(dir, 'токен', log) }, stop.signal);
}

describe('перезапуск при опросе MAX', () => {
  it('бот читает с того места, где остановился: всё, что пришло за время простоя, доходит по одному разу', async () => {
    const events = [update(1, 'a'), update(2, 'b')];
    const { asked, max } = fakeMax(events);
    placeIn(dir, 'токен', log).write(0);
    const seen: string[] = [];
    await life(max, (mid, stop) => { seen.push(mid); if (mid === 'b') stop(); });
    events.push(update(1, 'c'), update(2, 'd'), update(3, 'e'));
    await life(max, (mid, stop) => { seen.push(mid); if (mid === 'e') stop(); });
    expect(seen).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(asked).toEqual([0, 2, 4]);
  });

  it('остановка посреди пачки: начатое доводится, неначатое MAX отдаст снова', async () => {
    const { asked, max } = fakeMax([update(1, 'a'), update(1, 'b')]);
    placeIn(dir, 'токен', log).write(0);
    const done: string[] = [];
    await life(max, async (mid, stop) => { stop(); await new Promise((go) => setTimeout(go, 30)); done.push(mid); });
    expect(done).toEqual(['a']);
    await life(max, (mid, stop) => { done.push(mid); if (mid === 'b') stop(); });
    expect(done).toEqual(['a', 'a', 'b']); // повтор «a» ядро узнаёт по номеру события
    expect(asked).toEqual([0, 0]);
  });
});

describe('перезапуск, пока ядро не принимает одно событие', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  /** MAX отдаёт пачку «bad, a», потом «b, c»; bad ядро не принимает, пока broken() — да. Бот живёт ms миллисекунд и пропадает без предупреждения. */
  async function lives(ms: number, broken: () => boolean, taken: string[], events: unknown[]) {
    const { asked, max } = fakeMax(events);
    const stop = new AbortController();
    const onUpdate = async (u: unknown) => {
      if (midOf(u) === 'bad' && broken()) throw new HttpFailure(500, 'ядро');
      taken.push(midOf(u));
    };
    const work = pollForever({ max, onUpdate, healthy: async () => true, log, place: placeIn(dir, 'токен', log) }, stop.signal);
    await vi.advanceTimersByTimeAsync(ms);
    const kept = placeIn(dir, 'токен', log).read();
    stop.abort();
    vi.clearAllTimers();
    await work;
    return { asked, kept };
  }
  const events = [update(1, 'bad'), update(2, 'a'), update(3, 'b'), update(4, 'c')];

  it('[6-1] событие отложено, остальные приняты, бота убили — после запуска MAX отдаёт отложенное снова, и оно доходит', async () => {
    placeIn(dir, 'токен', log).write(0);
    const taken: string[] = [];
    const first = await lives(30_000, () => true, taken, events);
    expect(taken).toEqual(['a', 'b', 'c']);
    expect([first.asked, first.kept]).toEqual([[0, 2, 4], 0]);
    const second = await lives(30_000, () => false, taken, events);
    expect(taken.filter((mid) => mid === 'bad')).toHaveLength(1);
    expect([second.asked, second.kept]).toEqual([[0, 2, 4], 4]);
  });

  it('[6-2] отложенное дошло без перезапуска — место чтения догоняет, лишнего после запуска MAX не отдаёт', async () => {
    placeIn(dir, 'токен', log).write(0);
    const taken: string[] = [];
    const from = Date.now();
    const { kept } = await lives(90_000, () => Date.now() - from < 45_000, taken, events);
    expect([taken, kept]).toEqual([['a', 'b', 'c', 'bad'], 4]);
  });

  it('[6-3] ядро не берёт событие: и через шесть дней бот его не бросает; через месяц место чтения отпускаем, в журнале сказано, что слов больше нет', async () => {
    placeIn(dir, 'токен', log).write(0);
    expect((await lives(6 * 86_400_000, () => true, [], events)).kept).toBe(0);
    expect(warned.join()).not.toContain('не сохранены');
    const { kept } = await lives(31 * 86_400_000, () => true, [], events);
    expect(kept).toBe(4);
    expect(warned.join()).toContain('слова не сохранены нигде');
  });
});

describe('место чтения MAX', () => {
  it('у каждого бота MAX своё место; испорченный файл и недоступная папка не останавливают бота, но видны в журнале', () => {
    placeIn(dir, 'первый', log).write(41);
    expect(placeIn(dir, 'первый', log).read()).toBe(41);
    expect(placeIn(dir, 'второй', log).read()).toBeNull();
    expect(readdirSync(dir).join()).not.toContain('первый');
    expect(warned).toEqual([]);
    writeFileSync(join(dir, readdirSync(dir)[0]!), '{');
    expect(placeIn(dir, 'первый', log).read()).toBeNull();
    placeIn(join(dir, 'нет такой'), 'первый', log).write(1);
    expect(warned).toHaveLength(2);
  });

  it('MAX не узнал место с прошлого запуска: бот не глохнет, а начинает с последнего обновления', async () => {
    placeIn(dir, 'токен', log).write(7);
    const { asked, max } = fakeMax([update(1, 'a'), update(2, 'b')]);
    const read = max.updates;
    max.updates = async (marker, sec, stop) => {
      if (marker === 7) throw new HttpFailure(400, 'MAX');
      return read(marker, sec, stop);
    };
    const seen: string[] = [];
    await life(max, (mid, stop) => { seen.push(mid); stop(); });
    expect([seen, asked]).toEqual([['b'], [null]]);
    expect(placeIn(dir, 'токен', log).read()).toBe(2);
  });

  it('без папки для места чтения опрос не запускается', () => {
    const env = { MAX_BOT_TOKEN: 't', CORE_URL: 'http://core', CORE_KEY: 'k', BOT_MODE: 'polling' };
    expect(() => readConfig(env)).toThrow('BOT_STATE_DIR');
    expect(readConfig({ ...env, BOT_STATE_DIR: dir }).stateDir).toBe(dir);
  });
});

describe('остановка при отправке и вебхуке', () => {
  it('ожидание очереди прерывается сразу, а выданные сообщения уходят и подтверждаются ядру', async () => {
    const stop = new AbortController();
    const items = ['o1', 'o2', 'o3'].map((id): OutgoingMessage => ({ id, channel: 'max', chatId: '1', text: id, buttons: [], createdAt: '2026-12-24T00:00:00Z' }));
    const sent: string[] = [];
    const reported: string[] = [];
    let polls = 0;
    const core = { outbox: async (_w: number, _silent: boolean, s: AbortSignal) => (++polls === 1 ? items : stopped(s)), result: async (id: string) => void reported.push(id) } as unknown as CoreClient;
    const max = { send: async (_c: string, text: string) => { if (text === 'o1') stop.abort(); sent.push(text); } } as unknown as MaxClient;
    await pumpForever({ max, core, log, unreported: new Map(), silent: () => false }, stop.signal);
    expect([sent, reported, polls]).toEqual([['o1', 'o2', 'o3'], ['o1', 'o2', 'o3'], 1]);
    const waiting = new AbortController();
    const idle = pumpForever({ max, core, log, unreported: new Map(), silent: () => false }, waiting.signal);
    waiting.abort();
    await idle;
    expect(warned).toEqual([]);
  });

  it('вебхук: принятое событие доводится до ответа 200, потом сервер закрывается, не дожидаясь MAX', async () => {
    const secret = 's'.repeat(32);
    let begun = () => {};
    let finish = () => {};
    const started = new Promise<void>((go) => { begun = go; });
    const server = webhookServer(secret, () => { begun(); return new Promise<void>((go) => { finish = go; }); }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/webhook/max`;
    const send = () => fetch(url, { method: 'POST', headers: { 'x-max-bot-api-secret': secret }, body: '{}' });
    const first = send();
    await started;
    const closed = once(server, 'close');
    server.close();
    await expect(send()).rejects.toThrow();
    finish();
    const res = await first;
    expect([res.status, res.headers.get('connection')]).toEqual([200, 'close']);
    await closed;
  });
});

describe('вебхук, когда ядра нет давно', () => {
  it('[5-43] ядра нет давно: MAX не ждёт двадцать секунд, а о сообщении известно, даже когда его очередь ещё не подошла', async () => {
    const secret = 's'.repeat(32);
    const arrived: unknown[] = [];
    let tries = 0;
    const server = webhookServer(secret, async () => { tries += 1; throw new HttpFailure(0, 'ядро'); }, { arrived: (u) => void arrived.push(u), down: () => true }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/webhook/max`;
    const from = Date.now();
    const got = await Promise.all(Array.from({ length: 20 }, () => fetch(url, { method: 'POST', headers: { 'x-max-bot-api-secret': secret }, body: '{}' })));
    expect(new Set(got.map((r) => r.status))).toEqual(new Set([503]));
    expect([arrived.length, tries]).toEqual([20, 20]);
    expect(Date.now() - from).toBeLessThan(5000);
    server.close();
  });
});
