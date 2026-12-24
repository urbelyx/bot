// Настройки только из окружения. В репозитории — ни токенов, ни адресов серверов.

export interface Config {
  maxToken: string;
  maxApi: string;
  coreUrl: string;
  coreKey: string;
  /** webhook — MAX присылает обновления на наш адрес; polling — бот сам спрашивает MAX (проверки без внешнего адреса). */
  mode: 'webhook' | 'polling';
  port: number;
  webhookSecret: string | null;
  /** Внешний адрес вебхука. Подписку на него бот держит сам: MAX снимает её, если 8 часов не получал ответа. */
  webhookUrl: string | null;
  /**
   * Папка, которая переживает перезапуск. При опросе обязательна: в ней место чтения MAX. При вебхуке недоставленное помнит сам MAX,
   * здесь только памятка и отметки, кому она ушла.
   */
  stateDir: string | null;
  /** Сколько раз в секунду бот пишет в MAX (сообщения и ответы на кнопки), не больше. */
  maxPerSecond: number;
}

function need(env: NodeJS.ProcessEnv, name: string): string {
  const v = env[name]?.trim();
  if (!v) throw new Error(`Не задано ${name}`);
  return v;
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const mode = (env.BOT_MODE ?? 'webhook') as Config['mode'];
  if (mode !== 'webhook' && mode !== 'polling') throw new Error('BOT_MODE: webhook или polling');
  const secret = env.MAX_WEBHOOK_SECRET?.trim() || null;
  if (mode === 'webhook' && !/^[A-Za-z0-9_-]{32,256}$/.test(secret ?? '')) {
    throw new Error('MAX_WEBHOOK_SECRET: 32–256 латинских букв, цифр, _ или -');
  }
  const hook = env.MAX_WEBHOOK_URL?.trim() ?? '';
  if (mode === 'webhook' && !URL.canParse(hook)) throw new Error('MAX_WEBHOOK_URL: внешний адрес бота, https://…/webhook/max');
  const perSecond = Number(env.MAX_SENDS_PER_SECOND ?? 25);
  if (!(perSecond > 0)) throw new Error('MAX_SENDS_PER_SECOND: число больше нуля');
  return {
    maxToken: need(env, 'MAX_BOT_TOKEN'),
    maxApi: (env.MAX_API_URL ?? 'https://platform-api2.max.ru').replace(/\/$/, ''),
    coreUrl: need(env, 'CORE_URL').replace(/\/$/, ''),
    coreKey: need(env, 'CORE_KEY'),
    mode,
    port: Number(env.PORT ?? 3200),
    webhookSecret: secret,
    webhookUrl: mode === 'webhook' ? new URL(hook).href : null,
    stateDir: mode === 'polling' ? need(env, 'BOT_STATE_DIR') : env.BOT_STATE_DIR?.trim() || null,
    maxPerSecond: perSecond,
  };
}
