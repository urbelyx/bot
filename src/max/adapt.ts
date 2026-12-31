// Перевод обновления MAX в событие ядра. Только перевод: никаких решений о жителе.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { AttachmentKind, ChannelEvent } from '../types.ts';

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {});
const str = (v: unknown): string | null => (v === null || v === undefined || v === '' ? null : String(v));

const KINDS: Record<string, AttachmentKind> = {
  image: 'image', video: 'video', audio: 'audio', file: 'file', sticker: 'sticker', location: 'location',
};

/** Контакт, присланный кнопкой: MAX подписывает карточку ключом бота — подпись сверяется. */
export function contactOf(attachments: Obj[], token: string): { phone: string; verified: boolean } | null {
  const card = attachments.find((a) => a.type === 'contact' && obj(a.payload).vcf_info);
  if (!card) return null;
  const payload = obj(card.payload);
  const info = String(payload.vcf_info).replaceAll('\\r\\n', '\r\n');
  const phone = info.match(/^TEL[^:]*:(.+)$/im)?.[1]?.replace(/[^+\d]/g, '') ?? '';
  if (phone.length < 5) return null;
  const expected = createHmac('sha256', token).update(info).digest();
  const given = Buffer.from(String(payload.hash ?? ''), 'hex');
  const verified = given.length === expected.length && timingSafeEqual(given, expected);
  return { phone: phone.slice(0, 32), verified };
}

function chatKind(recipient: Obj): 'dialog' | 'group' {
  return recipient.chat_type === 'dialog' ? 'dialog' : 'group';
}

/** Время за пределами календаря перевод не ломает: слова важнее. */
const sentAt = (ts: unknown) => new Date(typeof ts === 'number' && Math.abs(ts) <= 8.64e15 ? ts : Date.now()).toISOString();
const fallbackId = (u: Obj) => createHash('sha256').update(JSON.stringify(u)).digest('hex').slice(0, 32);

function base(u: Obj, kind: ChannelEvent['kind'], chatId: unknown, chat: 'dialog' | 'group', user: Obj, id: unknown): ChannelEvent | null {
  const userId = str(user.user_id);
  const chatIdText = str(chatId);
  if (!userId || !chatIdText || user.is_bot === true) return null;
  return {
    eventId: `${kind}:${str(id) ?? fallbackId(u)}`.slice(0, 128), channel: 'max', kind,
    chat: { id: chatIdText, kind: chat }, sender: { id: userId, name: str(user.name)?.slice(0, 200) ?? null },
    text: null, button: null, contact: null, attachments: [], sentAt: sentAt(u.timestamp),
  };
}

const filesOf = (attachments: Obj[]) => attachments.filter((a) => a.type !== 'contact' && a.type !== 'inline_keyboard').slice(0, 10);

function fromMessage(u: Obj, token: string): ChannelEvent | null {
  const message = obj(u.message);
  const body = obj(message.body);
  const recipient = obj(message.recipient);
  const e = base(u, 'message', recipient.chat_id, chatKind(recipient), obj(message.sender), body.mid);
  if (!e) return null;
  const attachments = Array.isArray(body.attachments) ? body.attachments.map(obj) : [];
  const contact = contactOf(attachments, token);
  e.text = typeof body.text === 'string' && body.text.trim() ? body.text.slice(0, 4000) : null;
  e.contact = contact;
  e.attachments = filesOf(attachments).map((a) => ({ kind: KINDS[String(a.type)] ?? 'other' }));
  return e.text || e.contact || e.attachments.length > 0 ? e : null;
}

function fromCallback(u: Obj): ChannelEvent | null {
  const callback = obj(u.callback);
  const recipient = obj(obj(u.message).recipient);
  const e = base(u, 'button', recipient.chat_id, chatKind(recipient), obj(callback.user), callback.callback_id);
  if (!e) return null;
  e.button = str(callback.payload)?.slice(0, 64) ?? null;
  return e.button ? e : null;
}

/** «Начать» по ссылке с параметром (вход сотрудника, привязка MAX): параметр уходит ядру текстом `/start <параметр>`. */
function fromStarted(u: Obj): ChannelEvent | null {
  const e = base(u, 'started', u.chat_id, 'dialog', obj(u.user), `${str(u.chat_id)}:${str(u.timestamp)}`);
  const payload = str(u.payload)?.slice(0, 64);
  if (e && payload) e.text = `/start ${payload}`;
  return e;
}

/** Адреса снимков по порядку вложений события; null — не снимок или адреса нет. */
export function photoUrlsOf(update: unknown): (string | null)[] {
  const body = obj(obj(obj(update).message).body);
  const attachments = Array.isArray(body.attachments) ? body.attachments.map(obj) : [];
  return filesOf(attachments).map((a) => (a.type === 'image' ? str(obj(a.payload).url) : null));
}

/** Бота добавили в групповой чат или убрали: ядро показывает чат администратору для привязки к дому. */
const fromMembership = (u: Obj, kind: 'chat_joined' | 'chat_left') => base(u, kind, u.chat_id, 'group', obj(u.user), `${str(u.chat_id)}:${str(u.timestamp)}`);

/** Событие ядра или null, если обновление ядру не нужно (правка, новый участник и т. п.). */
export function adaptUpdate(update: unknown, token: string): ChannelEvent | null {
  const u = obj(update);
  switch (u.update_type) {
    case 'message_created':
      return fromMessage(u, token);
    case 'message_callback':
      return fromCallback(u);
    case 'bot_started':
      return fromStarted(u);
    case 'bot_added':
      return fromMembership(u, 'chat_joined');
    case 'bot_removed':
      return fromMembership(u, 'chat_left');
    default:
      return null;
  }
}

/** Дольше на часики у кнопки никто не смотрит. Старое нажатие бот получает после перезапуска, и отвечать на него — только занимать MAX. */
const PRESS_FRESH_MS = 60_000;

/** Номер нажатия кнопки — MAX ждёт ответа на него, иначе у жителя крутится часики. null — это не нажатие или ответа уже не ждут. */
export function callbackIdOf(update: unknown): string | null {
  const u = obj(update);
  if (u.update_type !== 'message_callback') return null;
  return typeof u.timestamp === 'number' && Date.now() - u.timestamp > PRESS_FRESH_MS ? null : str(obj(u.callback).callback_id);
}

/** Чат обновления: события одного чата идут ядру по порядку. */
export function chatIdOf(update: unknown): string {
  const u = obj(update);
  return str(obj(obj(u.message).recipient).chat_id) ?? str(u.chat_id) ?? '';
}
