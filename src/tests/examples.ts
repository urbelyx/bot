// Выдуманные обновления MAX в том виде, в каком их присылает MAX. Номера и имена ненастоящие.
import { createHmac } from 'node:crypto';

export const TOKEN = 'test-token-not-real';
const recipient = { chat_id: 1001, chat_type: 'dialog' };
const sender = { user_id: 2002, name: 'Тест Житель', is_bot: false };

export const text = (t: string, mid = 'mid.1') => ({
  update_type: 'message_created', timestamp: 1765700000000, message: { sender, recipient, body: { mid, text: t } },
});

export const groupText = { ...text('течёт крыша'), message: { sender, recipient: { chat_id: -3003, chat_type: 'chat' }, body: { mid: 'mid.g', text: 'течёт крыша' } } };

const membership = { timestamp: 1765700000000, chat_id: -3003, user: sender, is_channel: false };
export const added = { update_type: 'bot_added', ...membership };
export const removed = { update_type: 'bot_removed', ...membership };

export function contact(signed: boolean) {
  const vcf_info = 'BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Тест\r\nTEL;TYPE=cell:+7 900 000-00-00\r\nEND:VCARD';
  const hash = signed ? createHmac('sha256', TOKEN).update(vcf_info).digest('hex') : 'ab'.repeat(32);
  return { update_type: 'message_created', timestamp: 1765700000000, message: { sender, recipient, body: { mid: 'mid.c', attachments: [{ type: 'contact', payload: { vcf_info, hash } }] } } };
}

export const photo = { update_type: 'message_created', timestamp: 1765700000000, message: { sender, recipient, body: { mid: 'mid.p', attachments: [{ type: 'image', payload: {} }] } } };

export const callback = {
  update_type: 'message_callback', timestamp: 1765700000000,
  callback: { callback_id: 'cb.1', payload: 'hz:yes', user: sender }, message: { recipient, body: { mid: 'mid.0' } },
};

export const started = { update_type: 'bot_started', timestamp: 1765700000000, chat_id: 1001, user: sender };
export const fromBot = { ...text('эхо'), message: { sender: { ...sender, is_bot: true }, recipient, body: { mid: 'mid.b', text: 'эхо' } } };
