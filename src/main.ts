// Запуск бота: приём (вебхук или опрос MAX) и отправка ответов из очереди ядра.
import { once } from 'node:events';
import { readConfig } from './config.ts';
import { coreClient } from './core/client.ts';
import { Ear, whenPolling, whenWebhook } from './ear.ts';
import { Held } from './held.ts';
import { handleUpdate, type Log } from './inbound.ts';
import { adaptUpdate, callbackIdOf } from './max/adapt.ts';
import { maxClient } from './max/client.ts';
import { ChatTitles } from './max/titles.ts';
import { Outage } from './outage.ts';
import { pumpForever } from './outbound.ts';
import { Pace } from './patience.ts';
import { placeIn } from './place.ts';
import { pollForever } from './polling.ts';
import { Presses } from './presses.ts';
import { stateFile } from './state.ts';
import { keptIn } from './unreported.ts';
import { webhookServer } from './webhook.ts';

const log: Log = { warn: (m) => process.stderr.write(`${new Date().toISOString()} ${m}\n`) };
const cfg = readConfig();
const max = maxClient(cfg.maxToken, cfg.maxApi, fetch, new Pace(cfg.maxPerSecond));
const rawCore = coreClient(cfg.coreUrl, cfg.coreKey);
const outage = new Outage({ max, core: rawCore, token: cfg.maxToken, log, file: cfg.stateDir ? stateFile(cfg.stateDir, 'memo', cfg.maxToken) : null });
const core = outage.watched(rawCore);
const presses = new Presses(max, log);
const titles = new ChatTitles(max);
const onUpdate = (u: unknown, plain?: boolean) => handleUpdate(u, { max, core, titles, presses, token: cfg.maxToken, log }, plain);
const unsaved = (u: unknown) => outage.unsaved(u);
/** Дошло до бота. Дальше обновление может долго ждать очереди, а житель — нет. */
const arrived = (u: unknown) => {
  const press = callbackIdOf(u);
  if (press) presses.seen(press);
  outage.arrived(u);
};
const down = () => outage.long;
const kept = keptIn(cfg.stateDir ? stateFile(cfg.stateDir, 'sent', cfg.maxToken) : null, log);
const unreported = kept.read();
const stop = new AbortController();
/** Столько при остановке доводим начатое; нового не берём. Docker через 10 секунд убивает. */
const FINISH_MS = 8000;

const work: Promise<unknown>[] = [];
let ear: Ear;
if (cfg.mode === 'webhook') {
  const { check, mine } = whenWebhook({ max, url: cfg.webhookUrl!, secret: cfg.webhookSecret!, log });
  ear = new Ear(check, log);
  const held = new Held({ adapt: (u) => adaptUpdate(u, cfg.maxToken), onUpdate, unsaved, healthy: core.healthy });
  const server = webhookServer(cfg.webhookSecret!, onUpdate, { mine, arrived, held, down, healthy: core.healthy }).listen(cfg.port);
  work.push(once(server, 'close'), held.deliver(stop.signal));
  stop.signal.addEventListener('abort', () => server.close());
  log.warn(`бот: вебхук на порту ${cfg.port}`);
  if (!cfg.stateDir) log.warn('BOT_STATE_DIR не задана: после перезапуска при неработающем ядре житель может получить памятку второй раз');
} else {
  let answeredAt = Date.now();
  ear = new Ear(whenPolling(max, () => answeredAt), log);
  const place = placeIn(cfg.stateDir!, cfg.maxToken, log);
  work.push(pollForever({ max, onUpdate, unsaved, healthy: core.healthy, log, place, answered: () => { answeredAt = Date.now(); }, arrived, down }, stop.signal));
  log.warn('бот: опрос MAX');
}
work.push(ear.listen(stop.signal), outage.learn(stop.signal), outage.watch(stop.signal), pumpForever({ max, core, log, unreported, silent: () => ear.silent }, stop.signal));

for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.once(sig, () => {
    stop.abort();
    const exit = () => {
      kept.write(unreported);
      process.exit(0);
    };
    setTimeout(exit, FINISH_MS).unref();
    void Promise.allSettled(work).then(exit);
  });
}
