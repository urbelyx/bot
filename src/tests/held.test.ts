// Вебхук после долгого отказа ядра: бот отдаёт непринятое сам, не дожидаясь, пока MAX принесёт его снова.
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Held } from '../held.ts';
import { HttpFailure } from '../http.ts';
import { adaptUpdate } from '../max/adapt.ts';
import { webhookServer } from '../webhook.ts';
import * as ex from './examples.ts';

const adapt = (u: unknown) => adaptUpdate(u, ex.TOKEN);
const midOf = (u: unknown) => adapt(u)!.eventId.split(':')[1]!;
const says = (chat: number, mid: string) => {
  const u = ex.text(mid, mid);
  return { ...u, message: { ...u.message, recipient: { ...u.message.recipient, chat_id: chat } } };
};

/** Ядро: лежит, живо или живо, но спотыкается на одном событии. */
class Core {
  up = false;
  poison = '';
  readonly tried: string[] = [];
  readonly accepted: string[] = [];
  /** Что пришло без снимков и о чём сказано жителю. */
  readonly plain: string[] = [];
  readonly unsaved: string[] = [];
  onUpdate = async (u: unknown, plain?: boolean) => {
    this.tried.push(midOf(u));
    if (plain) this.plain.push(midOf(u));
    if (!this.up) throw new HttpFailure(0, 'ядро');
    if (midOf(u) === this.poison) throw new HttpFailure(500, 'ядро');
    this.accepted.push(midOf(u));
  };
  healthy = async () => this.up;
}

const stop = { now: new AbortController() };
beforeEach(() => {
  vi.useFakeTimers();
  stop.now = new AbortController();
});
afterEach(() => vi.useRealTimers());
const seconds = (n: number) => vi.advanceTimersByTimeAsync(n * 1000);
const start = () => {
  const core = new Core();
  const held = new Held({ adapt, onUpdate: core.onUpdate, unsaved: (u) => void core.unsaved.push(midOf(u)), healthy: () => core.healthy() });
  const work = held.deliver(stop.now.signal);
  return { core, held, end: async () => { stop.now.abort(); await seconds(1); await work; } };
};

describe('непринятое через вебхук', () => {
  it('[5-44] ядро вернулось через час — всё у него за несколько секунд, слова одного жителя по порядку; пока его нет, событиями не долбим', async () => {
    const { core, held, end } = start();
    for (const u of [says(1, 'а1'), says(2, 'б1'), says(1, 'а2'), says(1, 'а1')]) held.missed(u);
    await seconds(3600);
    expect(core.tried).toEqual([]);
    core.up = true;
    await seconds(6);
    expect([...core.accepted].sort()).toEqual(['а1', 'а2', 'б1']);
    expect(core.accepted.filter((m) => m.startsWith('а'))).toEqual(['а1', 'а2']);
    await seconds(600);
    expect(core.tried).toHaveLength(3);
    await end();
  });

  it('[5-45] MAX принёс раньше — второй раз не отдаём; на одном событии ядро спотыкается — три попытки подряд, потом с паузами и одни слова', async () => {
    const { core, held, end } = start();
    for (const u of [says(1, 'принёс-MAX'), says(2, 'плохое'), says(3, 'хорошее')]) held.missed(u);
    held.passed(says(1, 'принёс-MAX'));
    core.poison = 'плохое';
    core.up = true;
    await seconds(600);
    expect(core.accepted).toEqual(['хорошее']);
    expect(core.tried.filter((m) => m === 'плохое')).toHaveLength(6);
    expect([core.plain, core.unsaved]).toEqual([['плохое', 'плохое', 'плохое'], ['плохое']]);
    await seconds(20 * 86_400);
    core.poison = '';
    await seconds(6 * 3600);
    expect(core.accepted).toEqual(['хорошее', 'плохое']);
    expect(core.unsaved).toHaveLength(1);
    await end();
  });

  it('[5-46] связь пропала посреди круга: остальные не пробуем по одному и ничего не забываем', async () => {
    const { core, held, end } = start();
    for (let i = 0; i < 100; i += 1) held.missed(says(i + 1, `м${i}`));
    core.healthy = async () => true;
    await seconds(1);
    expect([0 < core.tried.length, core.tried.length <= 8]).toEqual([true, true]);
    core.up = true;
    await seconds(3);
    expect(new Set(core.accepted).size).toBe(100);
    await end();
  });
});

describe('дорога от MAX', () => {
  it('[5-47] MAX получил 503, и непринятое осталось у бота; следующий раз принято — бот его больше не держит', async () => {
    const core = new Core();
    const seen: string[] = [];
    const held = { missed: (u: unknown) => void seen.push(`держим ${midOf(u)}`), passed: (u: unknown) => void seen.push(`отпустили ${midOf(u)}`) };
    const server = webhookServer('s'.repeat(32), core.onUpdate, { held, down: () => true }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const post = async () => (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/webhook/max`,
      { method: 'POST', headers: { 'x-max-bot-api-secret': 's'.repeat(32) }, body: JSON.stringify(says(1, 'газ')) })).status;
    expect(await post()).toBe(503);
    core.up = true;
    expect(await post()).toBe(200);
    expect(seen).toEqual(['держим газ', 'отпустили газ']);
    server.close();
  });
});
