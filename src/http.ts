// Запрос с тайм-аутом. Текст ответа в ошибку не попадает (там могут быть данные жителя).
export class HttpFailure extends Error {
  readonly status: number;
  /** Сколько просили подождать (Retry-After), если просили. */
  readonly retryAfterMs: number | null;
  /** id — номер запроса у ответившего: по нему та же ошибка находится в журнале ядра. */
  constructor(status: number, where: string, retryAfterMs: number | null = null, id: string | null = null) {
    super(`${where}: ответ ${status}${id ? ` (${id})` : ''}`);
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
  /** Временная ошибка: стоит повторить позже. */
  get temporary(): boolean {
    return this.status === 0 || this.status === 429 || this.status >= 500;
  }
}

export type Fetch = typeof fetch;

/** Retry-After в секундах; дата или мусор — как будто не просили. */
function askedToWait(res: Response): number | null {
  const sec = Number(res.headers.get('retry-after') ?? NaN);
  return Number.isFinite(sec) && sec >= 0 ? sec * 1000 : null;
}

/** Номер запроса из ответа ядра; чужое и непохожее на номер в журнал не пишем. */
function requestIdOf(res: Response): string | null {
  const id = res.headers.get('x-request-id') ?? '';
  return /^[A-Za-z0-9-]{8,64}$/.test(id) ? id : null;
}

/** Скачать файл, не больше max байт: длину считаем сами, заголовку не верим. */
export async function requestBytes(f: Fetch, where: string, url: string, max: number, timeoutMs: number): Promise<Uint8Array> {
  try {
    const res = await f(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok || !res.body) throw new HttpFailure(res.status, where);
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.length;
      if (size > max) throw new HttpFailure(413, where);
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  } catch (err) {
    throw err instanceof HttpFailure ? err : new HttpFailure(0, where);
  }
}

/**
 * stop прерывает только ожидание ответа: начавшийся ответ дочитываем, в нём уже выданные нам сообщения.
 * Не AbortSignal.any: с сигналом, который живёт столько же, сколько бот, Node держит в памяти каждый запрос.
 */
export async function requestJson(f: Fetch, where: string, url: string, init: RequestInit, timeoutMs: number, stop?: AbortSignal): Promise<unknown> {
  const cut = new AbortController();
  const abort = () => cut.abort();
  const late = setTimeout(abort, timeoutMs);
  stop?.addEventListener('abort', abort);
  try {
    const res = await f(url, { ...init, signal: cut.signal }).catch(() => { throw new HttpFailure(0, where); });
    stop?.removeEventListener('abort', abort);
    if (!res.ok) throw new HttpFailure(res.status, where, askedToWait(res), where.startsWith('ядро') ? requestIdOf(res) : null);
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  } finally {
    stop?.removeEventListener('abort', abort);
    clearTimeout(late);
  }
}
