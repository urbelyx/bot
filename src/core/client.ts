// Запросы к ядру по договору (раздел channel). Ключ бота — только из окружения.
import { requestJson, type Fetch } from '../http.ts';
import type { ImageType } from '../photos.ts';
import type { ChannelEvent, OutgoingMessage, SendResult } from '../types.ts';

export interface CoreClient {
  event(e: ChannelEvent): Promise<void>;
  /** Передать фото до события; возвращает его номер. Повтор той же отправки — тот же номер. */
  photo(eventId: string, index: number, data: Uint8Array, type: ImageType): Promise<string>;
  /** silent — бот не слышит жителей: ядро покажет это диспетчеру. */
  outbox(waitSec: number, silent: boolean, stop?: AbortSignal): Promise<OutgoingMessage[]>;
  result(id: string, r: SendResult): Promise<void>;
  /** Памятка жителю на случай, когда не отвечает само ядро. */
  memo(): Promise<string | null>;
  /** Ядро и его база живы. */
  healthy(): Promise<boolean>;
}

export function coreClient(baseUrl: string, key: string, f: Fetch = fetch): CoreClient {
  const call = (where: string, path: string, init: RequestInit, timeoutMs = 15_000, stop?: AbortSignal) =>
    requestJson(f, where, `${baseUrl}${path}`, {
      ...init, headers: { authorization: `Bearer ${key}`, ...(init.body ? { 'content-type': 'application/json' } : {}), ...(init.headers as object) },
    }, timeoutMs, stop);
  return {
    async event(e) {
      await call('ядро: событие', '/channel/events', { method: 'POST', body: JSON.stringify(e) });
    },
    async photo(eventId, index, data, type) {
      const q = new URLSearchParams({ channel: 'max', eventId, index: String(index) });
      const body = await call('ядро: фото', `/channel/photos?${q}`, { method: 'POST', body: data as BodyInit, headers: { 'content-type': type } }, 30_000);
      return (body as { id: string }).id;
    },
    async outbox(waitSec, silent, stop) {
      const body = (await call('ядро: очередь', `/channel/outbox?wait=${waitSec}&limit=20${silent ? '&silent=true' : ''}`, { method: 'GET' }, (waitSec + 15) * 1000, stop)) as {
        items: OutgoingMessage[];
      };
      return body.items;
    },
    async result(id, r) {
      await call('ядро: результат', `/channel/outbox/${encodeURIComponent(id)}/result`, { method: 'POST', body: JSON.stringify(r) });
    },
    async memo() {
      const body = (await call('ядро: памятка', '/channel/memo', { method: 'GET' })) as { text?: unknown } | null;
      return typeof body?.text === 'string' && body.text.trim() ? body.text : null;
    },
    // Базы нет, а ядро живо: с договора 0.70.0 /health отвечает 503, раньше отвечал 200. Поэтому верим и коду, и полю status.
    healthy: () => call('ядро: здоровье', '/health', { method: 'GET' }, 5000).then((b) => (b as { status?: unknown } | null)?.status === 'ok', () => false),
  };
}
