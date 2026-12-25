// Ядро не отвечает: житель не получает ложного «Принято», узнаёт об отказе и телефоны, а сообщения доходят все, когда ядро вернулось.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { adaptUpdate } from '../max/adapt.ts';
import { BUILT_IN, Outage } from '../outage.ts';
import { placeIn } from '../place.ts';
import { NOT_SAVED } from '../presses.ts';
import * as ex from './examples.ts';
import { MEMO, Stand } from './stand.ts';

let s: Stand;
beforeEach(async () => {
  vi.useFakeTimers({ now: new Date('2026-12-24T03:00:00Z') });
  s = new Stand();
  s.text(1, 'первое');
  s.start();
  await s.seconds(2);
  expect(s.accepted).toEqual(['первое']);
});
afterEach(async () => {
  await s.end();
  vi.useRealTimers();
});
const press = (id: string) => ({ ...ex.callback, callback: { ...ex.callback.callback, callback_id: id } });

describe('памятка при недоступном ядре', () => {
  it.each(['down', 'hangs', 'full'] as const)('[5-30] отказ «%s»: житель получает памятку один раз, после возврата ядра сообщение доходит', async (state) => {
    s.state = state;
    await s.seconds(60);
    s.text(2, 'ночное');
    await s.seconds(state === 'full' ? 50 : 20);
    expect(s.sent).toEqual([`2: ${MEMO}`]);
    s.text(2, 'ещё одно');
    await s.seconds(600);
    expect(s.sent).toHaveLength(1);
    expect(s.accepted).toEqual(['первое']);
    s.state = 'ok';
    await s.seconds(60);
    expect(s.accepted).toEqual(['первое', 'ночное', 'ещё одно']);
    s.text(3, 'утреннее');
    await s.seconds(40);
    expect(s.sent).toHaveLength(1);
    expect(s.warned.join('\n')).toContain('памятку получили: 1');
  });

  it('[5-31] короткая заминка — без памятки', async () => {
    s.state = 'down';
    s.text(2, 'а');
    await s.seconds(20);
    s.state = 'ok';
    await s.seconds(30);
    expect(s.sent).toEqual([]);
    expect(s.accepted).toContain('а');
  });

});

describe('долгий отказ ядра', () => {
  it('[5-32] отказ идёт давно: каждый новый написавший узнаёт об этом за несколько секунд, место чтения не двигается', async () => {
    s.state = 'hangs';
    for (let i = 0; i < 150; i++) s.text(100 + i, `ранний ${i}`);
    await s.seconds(180);
    expect(s.sent).toHaveLength(150);
    const marker = s.asked.at(-1)!.marker;
    s.text(900, 'новый');
    await s.seconds(25);
    expect(s.sent.at(-1)).toBe(`900: ${MEMO}`);
    expect(s.asked.at(-1)).toEqual({ marker, limit: 1000 });
    s.state = 'ok';
    await s.seconds(60);
    expect(new Set(s.accepted).size).toBe(152);
    expect(s.asked.at(-1)!.limit).toBe(100);
  });

  it('[5-33] отказ идёт сутки: одному жителю — не чаще раза в час и только в ответ на новое сообщение', async () => {
    s.state = 'down';
    s.text(2, 'а');
    await s.seconds(3 * 3600);
    expect(s.sent).toHaveLength(1);
    s.text(2, 'б');
    await s.seconds(3 * 3600);
    expect(s.sent).toHaveLength(2);
    s.state = 'ok';
    await s.seconds(60);
    expect(s.accepted).toEqual(['первое', 'а', 'б']);
  });

  it('[5-34] домовой чат памятку не получает', async () => {
    s.state = 'down';
    s.says(ex.groupText);
    await s.seconds(120);
    expect(s.sent).toEqual([]);
  });
});

describe('перезапуск бота, пока ядра нет', () => {
  it('[5-35] сообщения не пропадают, памятка второй раз не уходит, её текст бот помнит', async () => {
    s.state = 'down';
    s.text(2, 'до перезапуска');
    await s.seconds(45);
    expect(s.sent).toEqual([`2: ${MEMO}`]);
    await s.restart();
    s.text(3, 'после перезапуска');
    await s.seconds(120);
    expect(s.sent).toEqual([`2: ${MEMO}`, `3: ${MEMO}`]);
    await s.restart();
    s.state = 'ok';
    await s.seconds(60);
    expect(s.accepted).toEqual(['первое', 'до перезапуска', 'после перезапуска']);
    expect(s.sent).toHaveLength(2);
  });

  it('[5-36] ядро памятки не знает (прежняя версия) или бот ещё ни разу его не видел — текст с 112 и 104 есть у самого бота', async () => {
    const fresh = new Stand();
    fresh.state = 'down';
    fresh.text(2, 'а');
    fresh.start();
    await fresh.seconds(60);
    expect(fresh.sent).toEqual([`2: ${BUILT_IN}`]);
    expect(BUILT_IN).toMatch(/112, газ 104/);
    await fresh.end();
  });
});

describe('MAX не принимает памятку', () => {
  it('[5-37] MAX занят — повтор; житель заблокировал бота — больше не пишем', async () => {
    s.state = 'down';
    s.refuse = 429;
    s.text(2, 'а');
    await s.seconds(60);
    s.refuse = null;
    await s.seconds(5);
    expect(s.sent).toEqual([`2: ${MEMO}`]);
    s.refuse = 403;
    s.text(3, 'б');
    await s.seconds(60);
    s.refuse = null;
    await s.seconds(60);
    expect(s.sent).toHaveLength(1);
  });
});

describe('ответ на нажатие кнопки', () => {
  it('[5-38] «Получено» — только после записи в ядре; не записано за пять секунд — честный ответ, один на нажатие', async () => {
    s.says(press('к1'));
    await s.seconds(1);
    expect(s.toasts).toEqual(['к1: Получено']);
    s.state = 'down';
    s.says(press('к2'));
    await s.seconds(4);
    expect(s.toasts).toHaveLength(1);
    await s.seconds(300);
    s.state = 'ok';
    await s.seconds(60);
    expect(s.toasts).toEqual(['к1: Получено', `к2: ${NOT_SAVED}`]);
    expect(s.accepted).toEqual(['первое', 'к1', 'к2']);
  });
});

describe('что бот откладывает, а что держит', () => {
  it('[5-39] ядро живо, но не записывает (кончилось место у базы): место чтения стоит на первом непринятом, перезапуск не теряет', async () => {
    s.state = 'full';
    s.text(2, 'а');
    s.text(3, 'б');
    await s.seconds(600);
    expect(placeIn(s.dir, ex.TOKEN, { warn: () => {} }).read()).toBe(1);
    await s.restart();
    s.state = 'ok';
    await s.seconds(60);
    expect([...s.accepted].sort()).toEqual(['а', 'б', 'первое']);
  });

  it('[5-40] ядро падает на одном событии: оно отложено, и опрос идёт дальше, даже если других пока нет', async () => {
    s.poison = 'плохое';
    s.text(2, 'плохое');
    await s.seconds(10);
    expect(s.warned.join('\n')).toContain('отложено');
    s.text(3, 'хорошее');
    await s.seconds(1);
    expect(s.accepted).toEqual(['первое', 'хорошее']);
    s.text(4, 'следующее');
    await s.seconds(1);
    expect(s.accepted).toEqual(['первое', 'хорошее', 'следующее']);
    s.poison = null;
    await s.seconds(120);
    expect(s.accepted.at(-1)).toBe('плохое');
  });

  it('[5-41] бот новее ядра, и оно не понимает событий: ничего не выброшено, после обновления ядра всё доходит', async () => {
    s.state = 'old';
    s.text(2, 'а');
    s.says(press('к1'));
    await s.seconds(30);
    expect(s.accepted).toEqual(['первое']);
    s.state = 'ok';
    await s.seconds(200);
    expect([...s.accepted].sort()).toEqual(['а', 'к1', 'первое']);
  });
});

describe('вебхук при недоступном ядре', () => {
  it('[5-42] MAX получил 503 и ещё не принёс сообщение снова — памятка уходит и без него', async () => {
    const outage = new Outage({ max: s.max, core: s.core, token: ex.TOKEN, log: { warn: () => {} }, file: null });
    const stop = new AbortController();
    const watch = outage.watch(stop.signal);
    s.state = 'down';
    const u = ex.text('пахнет газом');
    outage.arrived(u);
    await expect(outage.watched(s.core).event(adaptUpdate(u, ex.TOKEN)!)).rejects.toThrow();
    await s.seconds(40);
    expect(s.sent).toEqual([`1001: ${BUILT_IN}`]);
    stop.abort();
    await Promise.all([watch, s.seconds(2)]);
  });
});
