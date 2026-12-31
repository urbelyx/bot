// Жалоба не пропадает молча: живое ядро не берёт событие — бот отдаёт одни слова, а не взяло и их, говорит об этом жителю.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { adaptUpdate } from '../max/adapt.ts';
import * as ex from './examples.ts';
import { MEMO, Stand } from './stand.ts';

let s: Stand;
beforeEach(async () => {
  vi.useFakeTimers({ now: new Date('2026-12-24T03:00:00Z') });
  s = new Stand();
  s.text(1, 'первое');
  s.start();
  await s.seconds(2);
});
afterEach(async () => {
  await s.end();
  vi.useRealTimers();
});
const words = (mid: string) => s.events.filter((e) => e.eventId === `message:${mid}`).map((e) => [e.text, e.attachments]);

describe('событие, которого ядро не берёт', () => {
  it('[5-60] хранилище снимков сломано: слова у ядра через две-три минуты, снимок помечен как не полученный, телефоны житель узнал раньше', async () => {
    s.noPhotos = true;
    s.photo(2, 'пахнет газом');
    await s.seconds(10);
    s.text(3, 'сосед');
    await s.seconds(150);
    expect(words('пахнет газом')).toEqual([['пахнет газом', [{ kind: 'image', fileId: null }]]]);
    expect([s.accepted, s.sent]).toEqual([['первое', 'сосед', 'пахнет газом'], [`2: ${MEMO}`]]);
  });

  it('[5-61] ночью пишет один житель: сравнить не с кем, но слова всё равно доходят', async () => {
    s.noPhotos = true;
    s.photo(2, 'топит');
    await s.seconds(200);
    expect(words('топит')).toHaveLength(1);
  });

  it('[5-62] снимок задержался, но хранилище вернулось — жалоба уходит целиком', async () => {
    s.noPhotos = true;
    s.photo(2, 'трещина');
    await s.seconds(30);
    s.noPhotos = false;
    await s.seconds(60);
    expect(words('трещина')).toEqual([['трещина', [{ kind: 'image', fileId: 'ф' }]]]);
  });

  it('[5-63] не берёт и слова: житель один раз получает памятку, бот не сдаётся, и через полсуток жалоба доходит', async () => {
    s.poison = 'плохое';
    s.text(2, 'плохое');
    s.text(3, 'сосед');
    await s.seconds(600);
    s.text(3, 'ещё сосед');
    await s.seconds(6 * 3600);
    expect(s.sent).toEqual([`2: ${MEMO}`]);
    s.poison = null;
    await s.seconds(6 * 3600);
    expect(s.accepted).toContain('плохое');
  }, 30_000);

  it('[5-64] дата за пределами календаря перевод не ломает', () => {
    expect(adaptUpdate({ ...ex.text('течёт'), timestamp: 1e300 }, ex.TOKEN)?.text).toBe('течёт');
  });
});
