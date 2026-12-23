// Запуск бота: приём (вебхук или опрос MAX) и отправка ответов из очереди ядра.
import { readConfig } from './config.ts';
import { coreClient } from './core/client.ts';
import { handleUpdate, type Log } from './inbound.ts';
import { maxClient } from './max/client.ts';
import { ChatTitles } from './max/titles.ts';
import { pumpForever } from './outbound.ts';
import { Pace } from './patience.ts';
import { pollForever } from './polling.ts';
import { webhookServer } from './webhook.ts';

const log: Log = { warn: (m) => process.stderr.write(`${new Date().toISOString()} ${m}\n`) };
const cfg = readConfig();
const max = maxClient(cfg.maxToken, cfg.maxApi, fetch, new Pace(cfg.maxPerSecond));
const core = coreClient(cfg.coreUrl, cfg.coreKey);
const titles = new ChatTitles(max);
const onUpdate = (u: unknown) => handleUpdate(u, { max, core, titles, token: cfg.maxToken, log });
const stop = new AbortController();
// Длинный опрос не ждём: недоставленное ядро выдаст снова, повтор события ядро узнает.
for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => {
    stop.abort();
    setTimeout(() => process.exit(0), 500).unref();
  });
}

void pumpForever({ max, core, log, unreported: new Map() }, stop.signal);
if (cfg.mode === 'webhook') {
  const server = webhookServer(cfg.webhookSecret!, onUpdate).listen(cfg.port);
  stop.signal.addEventListener('abort', () => server.close());
  log.warn(`бот: вебхук на порту ${cfg.port}`);
} else {
  void pollForever({ max, onUpdate, healthy: core.healthy, log }, stop.signal);
  log.warn('бот: опрос MAX');
}
