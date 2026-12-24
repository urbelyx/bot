// Приём вебхука MAX. Подлинность — по секрету в заголовке X-Max-Bot-Api-Secret (задаётся при подписке).
import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { Gate, patiently } from './patience.ts';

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

/**
 * POST /webhook/max: 200 — событие передано ядру; 503 — ядро недоступно (MAX повторит); 401 — чужой.
 * GET /health — бот жив. mine — это событие бот послал себе сам, чтобы проверить дорогу (ear.ts).
 */
export function webhookServer(secret: string, onUpdate: (u: unknown) => Promise<void>, mine: (body: unknown) => boolean = () => false): Server {
  const gate = new Gate(LANES);
  const server = createServer((req, res) => {
    // Бот останавливается: ответили и закрыли соединение, иначе остановка ждала бы, пока его закроет MAX.
    const reply = (code: number) => res.writeHead(code, server.listening ? {} : { connection: 'close' }).end();
    if (req.method === 'GET' && req.url === '/health') return reply(200);
    if (req.method !== 'POST' || req.url !== '/webhook/max') return reply(404);
    const header = req.headers['x-max-bot-api-secret'];
    if (!sameSecret(Array.isArray(header) ? header[0] : header, secret)) return reply(401);
    readBody(req)
      .then(async (body) => {
        if (mine(body)) return reply(200);
        const until = Date.now() + ANSWER_BUDGET_MS;
        await gate.run(async () => {
          // Простояли в очереди дольше, чем ждёт MAX: он уже считает событие непринятым и пришлёт его снова.
          if (Date.now() > until) throw new Error('не успели');
          return patiently(until - Date.now(), () => onUpdate(body));
        });
        reply(200);
      })
      .catch(() => reply(503));
  });
  return server;
}
