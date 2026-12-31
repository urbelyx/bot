// Событие, которого живое ядро не берёт. Молча его не бросаем: сначала ждём, потом отдаём одни слова, без снимков, чтобы их прочитал
// диспетчер. Не взяло и их — житель получает памятку с телефонами, а бот пробует дальше.

/** Паузы, как у MAX при вебхуке: минута и дальше в 2,5 раза реже, но не реже раза в шесть часов: починили ядро — слова дойдут в тот же день. */
const FIRST_MS = 60_000;
const GROWTH = 2.5;
const LONGEST_MS = 6 * 60 * 60_000;
/** Ядро помнит принятое 90 дней. Месяц спустя повтор уже никому не поможет, а о непринятом житель знает с первого часа. */
const KEEP_MS = 30 * 24 * 60 * 60_000;

/** Что делать с событием, кроме обычной попытки. */
export interface Stubborn {
  /** plain — только слова, без снимков. */
  onUpdate: (update: unknown, plain?: boolean) => Promise<void>;
  /** Слова так и не записаны: сказать об этом жителю. */
  unsaved?: (update: unknown) => void;
}

export class Turns {
  /** Раньше этого времени не пробуем. */
  due = 0;
  private pause = FIRST_MS;
  private told = false;
  private readonly since = Date.now();

  /** Первая пауза прошла впустую: дальше отдаём одни слова. */
  get plain(): boolean {
    return this.pause > FIRST_MS;
  }

  /** Одни слова тоже не приняты. Житель узнаёт об этом один раз. */
  tell(update: unknown, d: Stubborn): void {
    if (!this.told) d.unsaved?.(update);
    this.told = true;
  }

  /** Отложить до следующей попытки. false — месяц вышел, больше не пробуем. */
  later(): boolean {
    this.due = Date.now() + this.pause;
    this.pause = Math.min(this.pause * GROWTH, LONGEST_MS);
    return Date.now() - this.since < KEEP_MS;
  }
}
