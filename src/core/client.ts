// Запросы к ядру по договору (раздел channel). Ключ бота — только из окружения.
import { requestJson, type Fetch } from '../http.ts';
import type { ChannelEvent, OutgoingMessage, SendResult } from '../types.ts';

export interface CoreClient {
  event(e: ChannelEvent): Promise<void>;
  outbox(waitSec: number): Promise<OutgoingMessage[]>;
  result(id: string, r: SendResult): Promise<void>;
}

export function coreClient(baseUrl: string, key: string, f: Fetch = fetch): CoreClient {
  const call = (where: string, path: string, init: RequestInit, timeoutMs = 15_000) =>
    requestJson(f, where, `${baseUrl}${path}`, {
      ...init, headers: { authorization: `Bearer ${key}`, ...(init.body ? { 'content-type': 'application/json' } : {}) },
    }, timeoutMs);
  return {
    async event(e) {
      await call('ядро: событие', '/channel/events', { method: 'POST', body: JSON.stringify(e) });
    },
    async outbox(waitSec) {
      const body = (await call('ядро: очередь', `/channel/outbox?wait=${waitSec}&limit=20`, { method: 'GET' }, (waitSec + 15) * 1000)) as {
        items: OutgoingMessage[];
      };
      return body.items;
    },
    async result(id, r) {
      await call('ядро: результат', `/channel/outbox/${encodeURIComponent(id)}/result`, { method: 'POST', body: JSON.stringify(r) });
    },
  };
}
