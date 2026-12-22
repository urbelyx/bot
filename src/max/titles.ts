// Названия групповых чатов: в сообщении MAX их нет, спрашиваем отдельно и помним. Неудачу тоже помним —
// иначе на каждое сообщение чата без названия бот ждал бы MAX (так вставала старая система).
import type { MaxClient } from './client.ts';

const KEEP_MS = 24 * 3_600_000;
const RETRY_MS = 3_600_000;

export class ChatTitles {
  private known = new Map<string, { title: string | null; until: number }>();
  private readonly max: Pick<MaxClient, 'chatTitle'>;
  constructor(max: Pick<MaxClient, 'chatTitle'>) {
    this.max = max;
  }

  /** Узнать название; дольше 3 секунд не ждём. */
  async load(chatId: string): Promise<string | undefined> {
    const prev = this.known.get(chatId);
    if (prev && prev.until > Date.now()) return prev.title ?? undefined;
    // Сразу помечаем, чтобы соседние сообщения не спрашивали то же самое.
    this.known.set(chatId, { title: prev?.title ?? null, until: Date.now() + RETRY_MS });
    const title = await this.max.chatTitle(chatId).catch(() => null);
    if (title) this.known.set(chatId, { title, until: Date.now() + KEEP_MS });
    return title ?? prev?.title ?? undefined;
  }

  /** Известное название без ожидания; незнакомое узнаётся в фоне — уйдёт со следующим сообщением. */
  peek(chatId: string): string | undefined {
    void this.load(chatId);
    return this.known.get(chatId)?.title ?? undefined;
  }
}
