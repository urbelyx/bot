// Запуск бота: приём (вебхук или опрос MAX) и отправка ответов из очереди ядра.
import { once } from 'node:events';
import { readConfig } from './config.ts';
import { coreClient } from './core/client.ts';
import { Ear, whenPolling, whenWebhook } from './ear.ts';
import { handleUpdate, type Log } from './inbound.ts';
import { maxClient } from './max/client.ts';
import { ChatTitles } from './max/titles.ts';
import { pumpForever } from './outbound.ts';
import { Pace } from './patience.ts';
import { placeIn } from './place.ts';
import { pollForever } from './polling.ts';
import { webhookServer } from './webhook.ts';

const log: Log = { warn: (m) => process.stderr.write(`${new Date().toISOString()} ${m}\n`) };
const cfg = readConfig();
const max = maxClient(cfg.maxToken, cfg.maxApi, fetch, new Pace(cfg.maxPerSecond));
const core = coreClient(cfg.coreUrl, cfg.coreKey);
const titles = new ChatTitles(max);
const onUpdate = (u: unknown) => handleUpdate(u, { max, core, titles, token: cfg.maxToken, log });
const stop = new AbortController();
/** Столько при остановке доводим начатое; нового не берём. Docker через 10 секунд убивает. */
const FINISH_MS = 8000;

const work: Promise<unknown>[] = [];
let ear: Ear;
if (cfg.mode === 'webhook') {
  const { check, mine } = whenWebhook({ max, url: cfg.webhookUrl!, secret: cfg.webhookSecret!, log });
  ear = new Ear(check, log);
  const server = webhookServer(cfg.webhookSecret!, onUpdate, mine).listen(cfg.port);
  work.push(once(server, 'close'));
  stop.signal.addEventListener('abort', () => server.close());
  log.warn(`бот: вебхук на порту ${cfg.port}`);
} else {
  let answeredAt = Date.now();
  ear = new Ear(whenPolling(max, () => answeredAt), log);
  const place = placeIn(cfg.stateDir!, cfg.maxToken, log);
  work.push(pollForever({ max, onUpdate, healthy: core.healthy, log, place, answered: () => { answeredAt = Date.now(); } }, stop.signal));
  log.warn('бот: опрос MAX');
}
work.push(ear.listen(stop.signal), pumpForever({ max, core, log, unreported: new Map(), silent: () => ear.silent }, stop.signal));

for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.once(sig, () => {
    stop.abort();
    setTimeout(() => process.exit(0), FINISH_MS).unref();
    void Promise.allSettled(work).then(() => process.exit(0));
  });
}
