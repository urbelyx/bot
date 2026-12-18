// Приём вебхука MAX. Подлинность — по секрету в заголовке X-Max-Bot-Api-Secret (задаётся при подписке).
import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';

const MAX_BODY = 1_000_000;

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
 * GET /health — бот жив.
 */
export function webhookServer(secret: string, onUpdate: (u: unknown) => Promise<void>): Server {
  return createServer((req, res) => {
    const reply = (code: number) => res.writeHead(code).end();
    if (req.method === 'GET' && req.url === '/health') return reply(200);
    if (req.method !== 'POST' || req.url !== '/webhook/max') return reply(404);
    const header = req.headers['x-max-bot-api-secret'];
    if (!sameSecret(Array.isArray(header) ? header[0] : header, secret)) return reply(401);
    readBody(req)
      .then(async (body) => {
        await onUpdate(body);
        reply(200);
      })
      .catch(() => reply(503));
  });
}
