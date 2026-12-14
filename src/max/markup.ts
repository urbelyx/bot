// Кнопки ядра → клавиатура под сообщением MAX.
import type { Button } from '../types.ts';

type MaxButton = { type: 'callback'; text: string; payload: string } | { type: 'request_contact'; text: string };

function toMax(b: Button): MaxButton | null {
  if (b.kind === 'contact') return { type: 'request_contact', text: b.text };
  return b.action ? { type: 'callback', text: b.text, payload: b.action } : null;
}

export function keyboard(rows: Button[][]): unknown[] | undefined {
  const buttons = rows.map((row) => row.map(toMax).filter((b): b is MaxButton => b !== null)).filter((row) => row.length > 0);
  return buttons.length > 0 ? [{ type: 'inline_keyboard', payload: { buttons } }] : undefined;
}
