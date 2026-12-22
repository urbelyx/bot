// Общий язык с ядром (договор api, раздел channel). Без полей самого MAX.

export interface ChannelEvent {
  eventId: string;
  channel: 'max';
  kind: 'message' | 'button' | 'started' | 'chat_joined' | 'chat_left';
  chat: { id: string; kind: 'dialog' | 'group'; title?: string };
  sender: { id: string; name: string | null };
  text: string | null;
  button: string | null;
  contact: { phone: string; verified: boolean } | null;
  /** fileId — номер фото, принятого ядром; null — забрать не получилось. */
  attachments: { kind: AttachmentKind; fileId?: string | null }[];
  sentAt: string;
}

export type AttachmentKind = 'image' | 'video' | 'audio' | 'file' | 'sticker' | 'location' | 'other';

export interface Button {
  text: string;
  kind: 'action' | 'contact';
  action: string | null;
}

export interface OutgoingMessage {
  id: string;
  channel: 'max';
  chatId: string;
  text: string;
  buttons: Button[][];
  createdAt: string;
}

export interface SendResult {
  ok: boolean;
  error: string | null;
  retry: boolean;
}
