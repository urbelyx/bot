// Бот настоящим процессом: отправил ответ жителю, ядро пропало, бота остановили. После запуска житель второй раз ответа не получает.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { stateFile } from '../state.ts';
import { keptIn } from '../unreported.ts';

const MAIN = fileURLToPath(new URL('../main.ts', import.meta.url));
const TOKEN = 'токен';
let dir: string;
const ends: (() => void)[] = [];
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'bot-stop-')); });
afterEach(() => { for (const end of ends.splice(0)) end(); rmSync(dir, { recursive: true, force: true }); });

it('ядро пропало раньше, чем узнало об отправке: результат доходит до него после запуска, а житель получает ответ один раз', async () => {
  const sent: string[] = [];
  const reported: string[] = [];
  let coreUp = true;
  const json = (res: ServerResponse, body: object, code = 200) => void res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  const server = createServer((req, res) => {
    const path = req.url!.split('?')[0]!;
    if (path === '/messages') { sent.push(path); coreUp = false; return json(res, {}); }
    if (path === '/subscriptions') return json(res, { subscriptions: [] });
    if (path === '/updates') return undefined; // ждёт новых сообщений
    if (!coreUp) return json(res, {}, 503);
    if (path === '/health') return json(res, { status: 'ok' });
    if (path === '/channel/outbox/m1/result') { reported.push(path); return void res.writeHead(204).end(); }
    if (path === '/channel/outbox' && !reported.length) return json(res, { items: [{ id: 'm1', channel: 'max', chatId: '1', text: 'Ответ', buttons: [], createdAt: '2026-12-31T00:00:00Z' }] });
    return path === '/channel/outbox' ? undefined : json(res, {});
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  ends.push(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const bot = () => {
    const p = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', MAIN], {
      env: { PATH: process.env.PATH, MAX_BOT_TOKEN: 'TOKEN', MAX_API_URL: base, CORE_URL: base, CORE_KEY: 'k', BOT_MODE: 'polling', BOT_STATE_DIR: dir },
    });
    ends.push(() => p.kill('SIGKILL'));
    return p;
  };
  const first = bot();
  while (!sent.length) await sleep(20);
  await sleep(200);
  const from = Date.now();
  first.kill('SIGTERM');
  expect((await once(first, 'exit'))[0]).toBe(0);
  expect(Date.now() - from).toBeLessThan(10_000);
  coreUp = true;
  const second = bot();
  while (!reported.length) await sleep(20);
  second.kill('SIGTERM');
  await once(second, 'exit');
  expect([sent.length, reported.length]).toEqual([1, 1]);
}, 30_000);

it('записи нет или она испорчена: бот работает, об испорченной сказано в журнале', () => {
  const warned: string[] = [];
  const kept = keptIn(stateFile(dir, 'sent', TOKEN), { warn: (m) => void warned.push(m) });
  expect(kept.read().size).toBe(0);
  kept.write(new Map([['m1', { ok: true, error: null, retry: false }]]));
  expect([...kept.read().keys()]).toEqual(['m1']);
  expect(warned).toEqual([]);
  keptIn({ read: () => { throw new Error('испорчена'); }, write: () => writeFileSync(join(dir, 'нет', 'x'), '') }, { warn: (m) => void warned.push(m) }).read();
  expect(warned).toHaveLength(1);
  expect(keptIn(null, { warn: () => undefined }).read().size).toBe(0);
});
