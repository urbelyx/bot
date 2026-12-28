import { describe, expect, it } from 'vitest';
import { adaptUpdate, callbackIdOf } from '../max/adapt.ts';
import { keyboard } from '../max/markup.ts';
import * as ex from './examples.ts';

const a = (u: unknown) => adaptUpdate(u, ex.TOKEN);

describe('перевод обновлений MAX', () => {
  it('текст в личном диалоге', () => {
    expect(a(ex.text('течёт батарея'))).toEqual({
      eventId: 'message:mid.1', channel: 'max', kind: 'message', chat: { id: '1001', kind: 'dialog' },
      sender: { id: '2002', name: 'Тест Житель' }, text: 'течёт батарея', button: null, contact: null, attachments: [],
      sentAt: '2025-12-14T08:13:20.000Z',
    });
  });

  it('домовой чат помечается как group', () => {
    expect(a(ex.groupText)?.chat).toEqual({ id: '-3003', kind: 'group' });
  });

  it('контакт кнопкой: подпись MAX сверяется', () => {
    expect(a(ex.contact(true))?.contact).toEqual({ phone: '+79000000000', verified: true });
    expect(a(ex.contact(false))?.contact).toEqual({ phone: '+79000000000', verified: false });
  });

  it('кнопка, начало диалога, фото', () => {
    expect(a(ex.callback)).toMatchObject({ kind: 'button', button: 'hz:yes', eventId: 'button:cb.1' });
    expect(callbackIdOf({ ...ex.callback, timestamp: Date.now() })).toBe('cb.1');
    expect(callbackIdOf({ ...ex.callback, timestamp: Date.now() - 61_000 })).toBeNull(); // часиков у кнопки давно нет
    expect(a(ex.started)).toMatchObject({ kind: 'started', chat: { id: '1001', kind: 'dialog' } });
    expect(a({ ...(ex.started as object), payload: 'login_12345678' })).toMatchObject({ kind: 'started', text: '/start login_12345678' });
    expect(a(ex.photo)).toMatchObject({ text: null, attachments: [{ kind: 'image' }] });
  });

  it('бота добавили в групповой чат и убрали', () => {
    expect(a(ex.added)).toMatchObject({ kind: 'chat_joined', chat: { id: '-3003', kind: 'group' } });
    expect(a(ex.removed)).toMatchObject({ kind: 'chat_left', chat: { id: '-3003', kind: 'group' } });
  });

  it('сообщения ботов, правки и пустое — не передаются', () => {
    expect(a(ex.fromBot)).toBeNull();
    expect(a({ update_type: 'message_edited' })).toBeNull();
    expect(a(ex.text('   '))).toBeNull();
  });
});

describe('кнопки ядра → клавиатура MAX', () => {
  it('действие и «Поделиться номером»', () => {
    const k = keyboard([[{ text: 'Отправить', kind: 'action', action: 'send' }], [{ text: 'Поделиться номером', kind: 'contact', action: null }]]);
    expect(k).toEqual([{ type: 'inline_keyboard', payload: { buttons: [
      [{ type: 'callback', text: 'Отправить', payload: 'send' }], [{ type: 'request_contact', text: 'Поделиться номером' }],
    ] } }]);
    expect(keyboard([])).toBeUndefined();
  });
});
