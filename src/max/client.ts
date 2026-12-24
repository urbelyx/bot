// Запросы к MAX Bot API. Токен — только из окружения.
import { HttpFailure, requestBytes, requestJson, type Fetch } from '../http.ts';
import type { Pace } from '../patience.ts';
import type { Button } from '../types.ts';
import { keyboard } from './markup.ts';

export const UPDATE_TYPES = ['message_created', 'message_callback', 'bot_started', 'bot_added', 'bot_removed'];

/** Больше ядро не примет. */
const PHOTO_MAX_BYTES = 10 * 1024 * 1024;

/** Снимки лежат на серверах MAX: только https и имя сайта, не адрес машины в нашей сети. */
function isPublicHttps(raw: string): boolean {
  if (!URL.canParse(raw)) return false;
  const { protocol, hostname } = new URL(raw);
  return protocol === 'https:' && /\.[a-z][a-z0-9-]+$/i.test(hostname) && !/\.(?:local|lan|internal|home)$/i.test(hostname);
}

export interface MaxClient {
  send(chatId: string, text: string, buttons: Button[][]): Promise<void>;
  answerCallback(callbackId: string, text: string): Promise<void>;
  /** Название группового чата или null. */
  chatTitle(chatId: string): Promise<string | null>;
  updates(marker: number | null, timeoutSec: number, stop?: AbortSignal, limit?: number): Promise<{ updates: unknown[]; marker: number | null }>;
  /** Адреса, на которые MAX присылает события этого бота. */
  subscriptions(): Promise<string[]>;
  subscribe(url: string, secret: string): Promise<void>;
  /** Скачать присланный снимок. Токен бота туда не уходит. */
  download(url: string): Promise<Uint8Array>;
}

/** pace — общий шаг на все запросы к MAX, вместе с опросом: под нагрузкой опрос идёт без пауз и тоже расходует предел. Снимки лежат на другом сервере и сюда не входят. */
export function maxClient(token: string, baseUrl: string, f: Fetch = fetch, pace: Pace | null = null): MaxClient {
  const call = (path: string, init: RequestInit, timeoutMs = 15_000, stop?: AbortSignal) =>
    requestJson(f, `MAX ${path.split('?')[0]}`, `${baseUrl}${path}`, {
      ...init, headers: { authorization: token, ...(init.body ? { 'content-type': 'application/json' } : {}) },
    }, timeoutMs, stop);
  const paced = async (...args: Parameters<typeof call>) => {
    await pace?.turn();
    return call(...args);
  };
  return {
    async send(chatId, text, buttons) {
      const attachments = keyboard(buttons);
      await paced(`/messages?chat_id=${encodeURIComponent(chatId)}`, {
        method: 'POST', body: JSON.stringify({ text, ...(attachments ? { attachments } : {}) }),
      });
    },
    async answerCallback(callbackId, text) {
      await paced(`/answers?callback_id=${encodeURIComponent(callbackId)}`, {
        method: 'POST', body: JSON.stringify({ notification: text }),
      });
    },
    async chatTitle(chatId) {
      const body = (await paced(`/chats/${encodeURIComponent(chatId)}`, { method: 'GET' }, 3000)) as { title?: unknown } | null;
      return typeof body?.title === 'string' && body.title.trim() ? body.title.trim().slice(0, 200) : null;
    },
    async updates(marker, timeoutSec, stop, limit = 100) {
      const q = new URLSearchParams({ timeout: String(timeoutSec), limit: String(limit), types: UPDATE_TYPES.join(',') });
      if (marker !== null) q.set('marker', String(marker));
      const body = (await paced(`/updates?${q}`, { method: 'GET' }, (timeoutSec + 10) * 1000, stop)) as { updates?: unknown[]; marker?: number };
      return { updates: body?.updates ?? [], marker: body?.marker ?? marker };
    },
    async subscriptions() {
      const body = (await paced('/subscriptions', { method: 'GET' })) as { subscriptions?: { url?: unknown }[] } | null;
      return (body?.subscriptions ?? []).flatMap((x) => (typeof x.url === 'string' ? [x.url] : []));
    },
    async subscribe(url, secret) {
      const body = (await paced('/subscriptions', { method: 'POST', body: JSON.stringify({ url, secret, update_types: UPDATE_TYPES }) })) as { success?: unknown } | null;
      if (body?.success === false) throw new HttpFailure(400, 'MAX подписка');
    },
    async download(url) {
      if (!isPublicHttps(url)) throw new HttpFailure(400, 'MAX фото');
      return requestBytes(f, 'MAX фото', url, PHOTO_MAX_BYTES, 15_000);
    },
  };
}
