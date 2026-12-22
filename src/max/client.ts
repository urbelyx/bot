// Запросы к MAX Bot API. Токен — только из окружения.
import { requestJson, type Fetch } from '../http.ts';
import type { Button } from '../types.ts';
import { keyboard } from './markup.ts';

export const UPDATE_TYPES = ['message_created', 'message_callback', 'bot_started', 'bot_added', 'bot_removed'];

export interface MaxClient {
  send(chatId: string, text: string, buttons: Button[][]): Promise<void>;
  answerCallback(callbackId: string): Promise<void>;
  /** Название группового чата или null. */
  chatTitle(chatId: string): Promise<string | null>;
  updates(marker: number | null, timeoutSec: number): Promise<{ updates: unknown[]; marker: number | null }>;
}

export function maxClient(token: string, baseUrl: string, f: Fetch = fetch): MaxClient {
  const call = (path: string, init: RequestInit, timeoutMs = 15_000) =>
    requestJson(f, `MAX ${path.split('?')[0]}`, `${baseUrl}${path}`, {
      ...init, headers: { authorization: token, ...(init.body ? { 'content-type': 'application/json' } : {}) },
    }, timeoutMs);
  return {
    async send(chatId, text, buttons) {
      const attachments = keyboard(buttons);
      await call(`/messages?chat_id=${encodeURIComponent(chatId)}`, {
        method: 'POST', body: JSON.stringify({ text, ...(attachments ? { attachments } : {}) }),
      });
    },
    async answerCallback(callbackId) {
      await call(`/answers?callback_id=${encodeURIComponent(callbackId)}`, {
        method: 'POST', body: JSON.stringify({ notification: 'Принято' }),
      });
    },
    async chatTitle(chatId) {
      const body = (await call(`/chats/${encodeURIComponent(chatId)}`, { method: 'GET' }, 3000)) as { title?: unknown } | null;
      return typeof body?.title === 'string' && body.title.trim() ? body.title.trim().slice(0, 200) : null;
    },
    async updates(marker, timeoutSec) {
      const q = new URLSearchParams({ timeout: String(timeoutSec), limit: '100', types: UPDATE_TYPES.join(',') });
      if (marker !== null) q.set('marker', String(marker));
      const body = (await call(`/updates?${q}`, { method: 'GET' }, (timeoutSec + 10) * 1000)) as { updates?: unknown[]; marker?: number };
      return { updates: body?.updates ?? [], marker: body?.marker ?? marker };
    },
  };
}
