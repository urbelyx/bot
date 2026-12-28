// Приём вебхука MAX. Подлинность — по секрету в заголовке X-Max-Bot-Api-Secret (задаётся при подписке).
import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { Gate, patiently } from './patience.ts';
import { Suspects } from './suspects.ts';

const MAX_BODY = 1_000_000;
/** Сколько событий передаём ядру сразу: залп MAX не должен занять ядро целиком и помешать сотрудникам. */
const LANES = 8;
/** MAX ждёт ответа 30 секунд. Не успели — честно 503, и MAX пришлёт событие снова. */
const ANSWER_BUDGET_MS = 20_000;

function sameSecret(given: string | undefined, expected: string): boolean {
  const a = Buffer.from(given ?? '');
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new Error('слишком большое тело');
    chunks.push(chunk as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export interface WebhookExtras {
  /** Это событие бот послал себе сам, чтобы проверить дорогу (ear.ts). */
  mine?: (body: unknown) => boolean;
  /** Обновление дошло до бота, хотя его очередь ещё не подошла. */
  arrived?: (u: unknown) => void;
  /** Ядро не приняло обновление или приняло его: первое бот принесёт ему сам, раньше MAX (held.ts). */
  held?: { missed: (u: unknown) => void; passed: (u: unknown) => void };
  /** Ядра нет уже долго: держать MAX двадцать секунд незачем, он пришлёт событие снова. */
  down?: () => boolean;
  /** Живы ли ядро и его база: тогда событие, на котором ядро раз за разом отказывает, места остальным не занимает. */
  healthy?: () => Promise<boolean>;
}

/**
 * POST /webhook/max: 200 — событие записано в ядре; 503 — не записано (MAX повторит); 401 — чужой.
 * GET /health — бот жив.
 */
export function webhookServer(secret: string, onUpdate: (u: unknown) => Promise<void>, { mine, arrived, held, down, healthy }: WebhookExtras = {}): Server {
  const gate = new Gate(LANES);
  const suspects = new Suspects(healthy ?? (async () => false));
  const server = createServer((req, res) => {
    // Бот останавливается: ответили и закрыли соединение, иначе остановка ждала бы, пока его закроет MAX.
    const reply = (code: number) => res.writeHead(code, server.listening ? {} : { connection: 'close' }).end();
    if (req.method === 'GET' && req.url === '/health') return reply(200);
    if (req.method !== 'POST' || req.url !== '/webhook/max') return reply(404);
    const header = req.headers['x-max-bot-api-secret'];
    if (!sameSecret(Array.isArray(header) ? header[0] : header, secret)) return reply(401);
    readBody(req)
      .then(async (body) => {
        if (mine?.(body)) return reply(200);
        arrived?.(body);
        const until = Date.now() + ANSWER_BUDGET_MS;
        await gate.run(async () => {
          // Простояли в очереди дольше, чем ждёт MAX: он уже считает событие непринятым и пришлёт его снова.
          if (Date.now() > until) throw new Error('не успели');
          return patiently(until - Date.now(), () => suspects.pass(body, () => onUpdate(body)), down);
        }).catch((err: unknown) => {
          held?.missed(body);
          throw err;
        });
        held?.passed(body);
        reply(200);
      })
      .catch(() => reply(503));
  });
  return server;
}
