// Слышит ли бот жителей. Он может работать и быть на связи с ядром, а сообщения до него не доходят: MAX сам отписывает бота, который
// 8 часов не отвечал на вебхук; при любой подписке ничего не отдаёт опросом; бывают недоступны и сам MAX, и наш внешний адрес.
// Бот проверяет это раз в минуту, подписку возвращает сам, об остальном говорит ядру: диспетчер должен знать, что жителей не слышно.
import { randomUUID } from 'node:crypto';
import type { Fetch } from './http.ts';
import type { Log } from './inbound.ts';
import type { MaxClient } from './max/client.ts';
import { rest } from './patience.ts';

const CHECK_MS = 60_000;
/** Короткую заминку MAX или сети за глухоту не считаем. */
const SILENT_AFTER_MS = 5 * 60_000;
const ECHO_TIMEOUT_MS = 15_000;
const ECHO = 'bot_echo';

/** Что мешает слышать жителей; null — ничего. */
export type Check = () => Promise<string | null>;

export class Ear {
  private okAt = Date.now();
  private said: string | null | undefined;
  private readonly check: Check;
  private readonly log: Log;
  constructor(check: Check, log: Log) {
    this.check = check;
    this.log = log;
  }

  /** Жителей не слышно уже несколько минут. */
  get silent(): boolean {
    return Date.now() - this.okAt > SILENT_AFTER_MS;
  }

  async listen(stop: AbortSignal): Promise<void> {
    while (!stop.aborted) {
      const why = await this.check().catch((e: unknown) => (e instanceof Error ? e.message : 'проверка не удалась'));
      if (stop.aborted) return;
      if (why === null) this.okAt = Date.now();
      // Не слышно с самого запуска: так могло быть и до него, ждать ещё пять минут незачем.
      else if (this.said === undefined) this.okAt = 0;
      // Одно и то же раз в минуту не пишем: журнал нужен и для другого.
      if (why !== this.said) this.log.warn(why === null ? 'жителей слышно' : `жителей не слышно: ${why}`);
      this.said = why;
      await rest(CHECK_MS, stop);
    }
  }
}

/** Опрос: MAX отвечает, и никакой подписки у бота нет. answeredAt — когда MAX последний раз ответил на сам опрос. */
export const whenPolling = (max: MaxClient, answeredAt: () => number): Check => async () => {
  if ((await max.subscriptions()).length > 0) return 'в MAX есть подписка на вебхук, а при ней опросом события не отдаются';
  return Date.now() - answeredAt() > SILENT_AFTER_MS ? 'MAX не отвечает на опрос' : null;
};

export interface Hook {
  max: MaxClient;
  /** Внешний адрес вебхука: на него MAX присылает события. */
  url: string;
  secret: string;
  log: Log;
  fetch?: Fetch;
}

/**
 * Вебхук: подписка на месте, и по внешнему адресу отвечает именно этот бот. Второе он проверяет, посылая событие самому себе той же
 * дорогой, что и MAX: имя сайта, сертификат, роутер, секрет. mine — для сервера вебхука: «это моё же событие».
 */
export function whenWebhook(d: Hook): { check: Check; mine: (body: unknown) => boolean } {
  let waiting: string | null = null;
  let heardAt = 0;

  function mine(body: unknown): boolean {
    const { update_type: type, echo } = (body ?? {}) as { update_type?: unknown; echo?: unknown };
    if (type !== ECHO) heardAt = Date.now();
    else if (echo === waiting) waiting = null;
    return type === ECHO;
  }

  async function subscribed(): Promise<string | null> {
    const urls = await d.max.subscriptions();
    if (urls.some((u) => URL.canParse(u) && new URL(u).href === d.url)) return null;
    // Свою подписку рядом с чужой не ставим: жителям отвечали бы две системы сразу. Чужую снимает человек.
    if (urls.length > 0) return 'MAX присылает события этого бота на другой адрес';
    await d.max.subscribe(d.url, d.secret);
    d.log.warn('подписки в MAX не было, подписались. Если бот уже работал, часть сообщений жителей могла пропасть');
    return null;
  }

  async function reachable(): Promise<string | null> {
    waiting = randomUUID();
    const res = await (d.fetch ?? fetch)(d.url, {
      method: 'POST', headers: { 'x-max-bot-api-secret': d.secret, 'content-type': 'application/json' },
      body: JSON.stringify({ update_type: ECHO, echo: waiting }), redirect: 'manual', signal: AbortSignal.timeout(ECHO_TIMEOUT_MS),
    }).catch(() => null);
    await res?.body?.cancel();
    if (res?.status !== 200) return `наш внешний адрес ${res ? `отвечает ${res.status}` : 'недоступен'}`;
    return waiting === null ? null : 'по нашему внешнему адресу отвечает другая программа';
  }

  // MAX только что сам прислал событие — значит, адрес в порядке. Подписку смотрим всё равно: её могли снять сразу после этого.
  const check = async () => (await subscribed()) ?? (Date.now() - heardAt < CHECK_MS ? null : await reachable());
  return { check, mine };
}
