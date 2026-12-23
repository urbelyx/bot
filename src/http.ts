// Запрос с тайм-аутом. Текст ответа в ошибку не попадает (там могут быть данные жителя).
export class HttpFailure extends Error {
  readonly status: number;
  /** Сколько просили подождать (Retry-After), если просили. */
  readonly retryAfterMs: number | null;
  constructor(status: number, where: string, retryAfterMs: number | null = null) {
    super(`${where}: ответ ${status}`);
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

export async function requestJson(f: Fetch, where: string, url: string, init: RequestInit, timeoutMs: number): Promise<unknown> {
  let res: Response;
  try {
    res = await f(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    throw new HttpFailure(0, where);
  }
  if (!res.ok) throw new HttpFailure(res.status, where, askedToWait(res));
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}
