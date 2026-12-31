// Вебхук: непринятое MAX принесёт снова, но паузы у него растут: минута, 2,5, шесть, потом часы (справка MAX). После долгого отказа ядра
// слова о газе ждали бы ещё полчаса и дольше. Поэтому такие события бот держит у себя и отдаёт сам, как только ядро ответит.
// Это ускорение, а не сохранность: перезапустили бота — принесёт MAX; дошло дважды — ядро узнаёт повтор по номеру события.
import { HttpFailure } from './http.ts';
import { byKey, rest } from './patience.ts';
import { Turns, type Stubborn } from './stubborn.ts';
import type { ChannelEvent } from './types.ts';

/** Больше не держим: остальное принесёт MAX. */
const AT_MOST = 1000;
/** Меньше, чем у вебхука: новые сообщения не должны ждать, пока ядро догоняет старые. */
const LANES = 4;
const LOOK_MS = 1000;
const DOWN_MS = 5000;
/** Ядро живо, а событие не берёт: столько попыток подряд, потом с паузами (stubborn.ts). */
const TRIES = 3;

export interface HeldDeps extends Stubborn {
  /** Что это за событие; null — ядру оно не нужно. */
  adapt: (update: unknown) => ChannelEvent | null;
  healthy: () => Promise<boolean>;
}

interface Item {
  update: unknown;
  chat: string;
  left: number;
  turns: Turns;
}

export class Held {
  private readonly items = new Map<string, Item>();
  private readonly d: HeldDeps;
  constructor(d: HeldDeps) {
    this.d = d;
  }

  /** Ядро не приняло: MAX об этом знает и принесёт снова, но позже нас. */
  missed(update: unknown): void {
    const e = this.known(update);
    if (e && !this.items.has(e.eventId) && this.items.size < AT_MOST) this.items.set(e.eventId, { update, chat: e.chat.id, left: TRIES, turns: new Turns() });
  }

  /** Ядро приняло: MAX успел раньше нас. */
  passed(update: unknown): void {
    if (this.items.size === 0) return;
    const e = this.known(update);
    if (e) this.items.delete(e.eventId);
  }

  async deliver(stop: AbortSignal): Promise<void> {
    while (!stop.aborted) {
      const due = [...this.items].filter(([, i]) => i.turns.due <= Date.now());
      const ready = due.length > 0 && (await this.d.healthy());
      if (ready) await this.round(due, stop);
      await rest(due.length > 0 && !ready ? DOWN_MS : LOOK_MS, stop);
    }
  }

  /** Все по одному разу; связь пропала — остальные ждут следующего круга. */
  private async round(due: [string, Item][], stop: AbortSignal): Promise<void> {
    let lost = false;
    await byKey(due, ([, i]) => i.chat, LANES, async ([id, i]) => {
      if (lost || stop.aborted || !this.items.has(id)) return;
      const plain = i.turns.plain;
      try {
        await this.d.onUpdate(i.update, plain);
        this.items.delete(id);
      } catch (err) {
        if (err instanceof HttpFailure && (err.status === 0 || err.status === 429)) lost = true;
        else {
          if (plain) i.turns.tell(i.update, this.d);
          if (--i.left <= 0 && !i.turns.later()) this.items.delete(id);
        }
      }
    });
  }

  private known(update: unknown): ChannelEvent | null {
    try {
      return this.d.adapt(update);
    } catch {
      return null;
    }
  }
}
