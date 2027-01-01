import { describe, expect, it } from 'vitest';
import { coreClient } from '../core/client.ts';
import { requestJson } from '../http.ts';

describe('ядро без базы', () => {
  const down = async () => new Response(JSON.stringify({ status: 'degraded' }), { status: 503, headers: { 'x-request-id': 'req-12345678' } });

  it('с договора 0.70.0 об этом говорит и код 503: для бота ядро неисправно, как и при прежнем ответе 200', async () => {
    expect(await coreClient('http://core', 'k', down).healthy()).toBe(false);
    expect(await coreClient('http://core', 'k', async () => new Response(JSON.stringify({ status: 'degraded' }))).healthy()).toBe(false);
  });

  it('номер запроса из ответа ядра виден в ошибке, из ответа MAX — нет', async () => {
    await expect(coreClient('http://core', 'k', down).memo()).rejects.toThrow('ядро: памятка: ответ 503 (req-12345678)');
    await expect(requestJson(down, 'MAX /me', 'http://max', {}, 1000)).rejects.toThrow(/^MAX \/me: ответ 503$/);
  });
});
