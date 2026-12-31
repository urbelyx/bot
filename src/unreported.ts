// Что житель уже получил, а ядро об этом ещё не знает (outbound.ts), — на время перезапуска бота. Без записи ядро, не дождавшись результата,
// выдало бы то же сообщение новому запуску, и житель получил бы его второй раз. На диске только номера сообщений ядра.
import type { Log } from './inbound.ts';
import type { Unreported } from './outbound.ts';
import type { StateFile } from './state.ts';

export interface Kept {
  read(): Unreported;
  /** Бот останавливается. */
  write(list: Unreported): void;
}

export function keptIn(file: StateFile | null, log: Log): Kept {
  return {
    read() {
      try {
        const { ids } = (file?.read() ?? {}) as { ids?: unknown };
        const known = Array.isArray(ids) ? ids.filter((id) => typeof id === 'string') : [];
        return new Map(known.map((id) => [id, { ok: true, error: null, retry: false }]));
      } catch {
        log.warn('отправленное: запись не прочитана, житель может получить ответ второй раз');
        return new Map();
      }
    },
    write(list) {
      try {
        file?.write({ ids: [...list.keys()] });
      } catch {
        log.warn('отправленное: запись не сохранена, житель может получить ответ второй раз');
      }
    },
  };
}
