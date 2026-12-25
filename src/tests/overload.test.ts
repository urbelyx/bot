// Перегрузка: ядро отвечает 429 или пропадает. Ничего не теряется, жителю не пишем дважды, порядок в чате сохраняется.
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { coreClient, type CoreClient } from '../core/client.ts';
import { HttpFailure, requestJson } from '../http.ts';
import { handleUpdate } from '../inbound.ts';
import type { MaxClient } from '../max/client.ts';
import { ChatTitles } from '../max/titles.ts';
import { pumpOnce, type Outbound } from '../outbound.ts';
import { byKey, Gate, Pace, patiently } from '../patience.ts';
import { placeIn } from '../place.ts';
import { pollForever } from '../polling.ts';
import { Presses } from '../presses.ts';
import type { OutgoingMessage } from '../types.ts';
import * as ex from './examples.ts';

const busy = (sec: number | null = null) => new HttpFailure(429, 'ядро', sec === null ? null : sec * 1000);
const message = (id: string, chatId: string): OutgoingMessage => ({ id, channel: 'max', chatId, text: id, buttons: [], createdAt: '2026-12-14T00:00:00Z' });

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

function outbound(batches: OutgoingMessage[][], result: (id: string) => Promise<void>) {
  const sent: string[] = [];
  const d: Outbound = {
    max: { send: async (_c: string, text: string) => void sent.push(text) } as unknown as MaxClient,
    core: { outbox: async () => batches.shift() ?? [], result } as unknown as CoreClient,
    log: { warn: () => {} }, unreported: new Map(), silent: () => false,
  };
  return { d, sent };
}

describe('ожидание при перегрузке', () => {
  it('ждём столько, сколько просит ядро, и повторяем', async () => {
    let calls = 0;
    const started = Date.now();
    const p = patiently(75_000, async () => {
      if (++calls === 1) throw busy(40);
      return Date.now() - started;
    });
    await vi.runAllTimersAsync();
    expect(await p).toBe(40_000);
  });

  it('времени не хватит или отказ окончательный — ошибка сразу, без ожидания', async () => {
    await expect(patiently(20_000, async () => { throw busy(40); })).rejects.toThrow('429');
    await expect(patiently(20_000, async () => { throw new HttpFailure(404, 'ядро'); })).rejects.toThrow('404');
  });

  it('Retry-After берётся из ответа', async () => {
    const f = (async () => new Response('', { status: 429, headers: { 'retry-after': '7' } })) as typeof fetch;
    await expect(requestJson(f, 'ядро', 'http://core/x', {}, 1000)).rejects.toMatchObject({ status: 429, retryAfterMs: 7000 });
  });

  it('ворота пускают не больше заданного, шаг ровный', async () => {
    const gate = new Gate(2);
    let now = 0;
    let peak = 0;
    const jobs = Array.from({ length: 6 }, () => gate.run(async () => {
      peak = Math.max(peak, ++now);
      await new Promise((r) => setTimeout(r, 10));
      now--;
    }));
    await vi.runAllTimersAsync();
    await Promise.all(jobs);
    expect(peak).toBe(2);
    const pace = new Pace(10);
    const at: number[] = [];
    const from = Date.now();
    const turns = Promise.all([1, 2, 3].map(() => pace.turn().then(() => at.push(Date.now() - from))));
    await vi.runAllTimersAsync();
    await turns;
    expect(at).toEqual([0, 100, 200]);
  });

  it('один ключ — по порядку, чужая ошибка соседям не мешает', async () => {
    const seen: string[] = [];
    await expect(byKey(['a1', 'b1', 'a2', 'c1'], (x) => x[0]!, 8, async (x) => {
      if (x === 'b1') throw new Error('b1');
      seen.push(x);
    })).rejects.toThrow('b1');
    expect(seen.filter((x) => x[0] === 'a')).toEqual(['a1', 'a2']);
    expect(seen).toContain('c1');
  });
});

describe('очередь под перегрузкой', () => {
  it('результат не принят — остальные письма пачки всё равно уходят, результат доходит после паузы', async () => {
    let refused = true;
    const reported: string[] = [];
    const { d, sent } = outbound([[message('o1', '1'), message('o2', '2')]], async (id) => {
      if (id === 'o1' && refused) { refused = false; throw busy(30); }
      reported.push(id);
    });
    const p = pumpOnce(d, 0);
    await vi.runAllTimersAsync();
    expect(await p).toBe(2);
    expect(sent.sort()).toEqual(['o1', 'o2']);
    expect(reported).toEqual(['o2', 'o1']);
  });

  it('ядро выдало снова то, что житель уже получил, — второй раз не пишем, результат сообщаем', async () => {
    let down = true;
    const reported: string[] = [];
    const { d, sent } = outbound([[message('o1', '1')], [message('o1', '1')]], async (id) => {
      if (down) throw new HttpFailure(503, 'ядро');
      reported.push(id);
    });
    const first = pumpOnce(d, 0);
    await vi.runAllTimersAsync();
    await first;
    down = false;
    await pumpOnce(d, 0);
    expect(sent).toEqual(['o1']);
    expect(reported).toEqual(['o1']);
    expect(d.unreported.size).toBe(0);
  });
});

/** Опрос одной пачки: потом MAX молчит, и через quietSec опрос останавливается. */
async function poll(updates: unknown[], onUpdate: (mid: string) => void, healthy = true, warned: string[] = [], quietSec = 0) {
  const stop = new AbortController();
  const markers: (number | null)[] = [];
  const max = { updates: async (m: number | null) => {
    markers.push(m);
    const first = markers.length === 1;
    if (!first) await new Promise((go) => setTimeout(go, quietSec * 1000)).then(() => stop.abort());
    return { updates: first ? updates : [], marker: 3 };
  } } as unknown as MaxClient;
  const handle = async (u: unknown) => onUpdate((u as ReturnType<typeof update>).message.body.mid);
  await Promise.all([pollForever({ max, onUpdate: handle, healthy: async () => healthy, log: { warn: (m) => void warned.push(m) }, place: { read: () => null, write: () => {} } }, stop.signal), vi.advanceTimersByTimeAsync(300_000)]);
  return markers;
}
const update = (chat: number, mid: string) => ({ message: { recipient: { chat_id: chat }, body: { mid } } });

describe('опрос под перегрузкой', () => {
  it('ядро занято на одном событии — ждём и повторяем только его, маркер двигается после всей пачки', async () => {
    const seen: string[] = [];
    let refused = true;
    const markers = await poll([update(1, 'a'), update(2, 'b'), update(1, 'c')], (mid) => {
      if (mid === 'a' && refused) { refused = false; throw busy(5); }
      seen.push(mid);
    });
    expect(seen).toEqual(['b', 'a', 'c']);
    expect(markers).toEqual([null, 3]);
  });

  it('ядро живо, но на одном событии падает — остальные жители не ждут, к событию бот вернётся', async () => {
    const seen: string[] = [];
    let broken = 5;
    const markers = await poll([update(1, 'bad'), update(2, 'ok')], (mid) => {
      if (mid === 'bad' && broken-- > 0) throw new HttpFailure(500, 'ядро');
      seen.push(mid);
    }, true, [], 200);
    expect(seen).toEqual(['ok', 'bad']);
    expect(markers).toEqual([null, 3]);
  });

  it('на одном обновлении ошибается сам бот — опрос не встаёт для всех жителей', async () => {
    const seen: string[] = [];
    const warned: string[] = [];
    const markers = await poll([update(1, 'a'), update(2, 'b')], (mid) => {
      if (mid === 'a') throw new TypeError('неожиданный вид обновления');
      seen.push(mid);
    }, true, warned);
    expect([seen, markers]).toEqual([['b'], [null, 3]]);
    expect(warned.join()).toContain('отложено');
  });

  it('бот останавливают, а отложенное событие ядро так и не приняло — это видно в журнале', async () => {
    const warned: string[] = [];
    await poll([update(1, 'bad')], () => { throw new HttpFailure(500, 'ядро'); }, true, warned);
    expect(warned.at(-1)).toContain('не принято событий: 1');
  });

  it('[5-H1] ядро отвечает, а базы у него нет — для бота оно неисправно: иначе он отложил бы сообщения всех жителей в память и потерял при перезапуске', async () => {
    const answers = [{ status: 'ok' }, { status: 'degraded' }, null];
    const core = coreClient('http://core', 'k', async () => new Response(JSON.stringify(answers.shift())));
    expect([await core.healthy(), await core.healthy(), await core.healthy()]).toEqual([true, false, false]);
  });

  it('база ядра лежит — событие не откладывается, отметка у MAX не двигается', async () => {
    const markers = await poll([update(1, 'a')], () => { throw new HttpFailure(500, 'ядро'); }, false);
    expect(markers[1]).toBeNull();
  });
});

/** Настоящие клиент ядра, разбор и файл отметки; ненастоящие только сеть и MAX. Первые downMs у ядра нет базы: событие — 500, /health — 200. */
function throughOutage(dir: string, downMs: number) {
  const stop = new AbortController();
  const [asked, taken, warned, written] = [[] as (number | null)[], [] as string[], [] as string[], [] as number[]];
  const from = Date.now();
  const down = () => Date.now() - from < downMs;
  const net = (async (url: string, init: RequestInit) => {
    if (url.endsWith('/health')) return new Response(JSON.stringify({ status: down() ? 'degraded' : 'ok' }));
    if (down()) return new Response('', { status: 500 });
    taken.push((JSON.parse(init.body as string) as { text: string }).text);
    return new Response('');
  }) as typeof fetch;
  const max = { updates: async (marker: number | null) => {
    asked.push(marker);
    if (marker === 8) stop.abort();
    return marker === 8 ? { updates: [], marker: 8 } : { updates: [ex.text('пахнет газом')], marker: 8 };
  } } as unknown as MaxClient;
  const log = { warn: (m: string) => void warned.push(m) };
  const core = coreClient('http://core', 'k', net);
  const file = placeIn(dir, ex.TOKEN, log);
  const place = { read: () => 7, write: (m: number) => { written.push(taken.length); file.write(m); } };
  const deps = { max, core, titles: new ChatTitles(max), presses: new Presses(max, log), token: ex.TOKEN, log };
  const work = pollForever({ max, onUpdate: (u) => handleUpdate(u, deps), healthy: core.healthy, log, place }, stop.signal);
  return { stop, work, asked, taken, warned, written };
}

describe('у ядра пропала база, а само оно отвечает', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'bot-degraded-')); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('[5-H1] событие не принято — бот просит у MAX то же место и в файл ничего не пишет', async () => {
    const run = throughOutage(dir, Infinity);
    await vi.advanceTimersByTimeAsync(300_000);
    run.stop.abort();
    await vi.runAllTimersAsync();
    await run.work;
    expect(run.asked.length).toBeGreaterThan(1);
    expect(new Set(run.asked)).toEqual(new Set([7]));
    expect(readdirSync(dir)).toEqual([]);
    expect(run.warned.join()).not.toContain('отложено');
  });

  it('[5-H1] база вернулась — слова у ядра в ту же минуту, отметка двигается только после этого', async () => {
    const run = throughOutage(dir, 120_000);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(run.taken).toEqual([]);
    await vi.advanceTimersByTimeAsync(30_000);
    await run.work;
    expect([run.taken, run.written, run.asked.at(-1)]).toEqual([['пахнет газом'], [1], 8]);
    expect(placeIn(dir, ex.TOKEN, { warn: () => {} }).read()).toBe(8);
  });
});
