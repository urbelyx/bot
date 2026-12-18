// Запрос с тайм-аутом. Текст ответа в ошибку не попадает (там могут быть данные жителя).
export class HttpFailure extends Error {
  readonly status: number;
  constructor(status: number, where: string) {
    super(`${where}: ответ ${status}`);
    this.status = status;
  }
  /** Временная ошибка: стоит повторить позже. */
  get temporary(): boolean {
    return this.status === 0 || this.status === 429 || this.status >= 500;
  }
}

export type Fetch = typeof fetch;

export async function requestJson(f: Fetch, where: string, url: string, init: RequestInit, timeoutMs: number): Promise<unknown> {
  let res: Response;
  try {
    res = await f(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    throw new HttpFailure(0, where);
  }
  if (!res.ok) throw new HttpFailure(res.status, where);
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}
