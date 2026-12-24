// Место чтения при опросе: номер следующего обновления MAX, которое ядро ещё не видело. По справке MAX запрос без этого номера
// отдаёт только последнее обновление, поэтому без записи на диск перезапуск бота терял бы сообщения жителей, пришедшие за это время.
import type { Log } from './inbound.ts';
import { stateFile } from './state.ts';

export interface Place {
  read(): number | null;
  write(marker: number): void;
}

export function placeIn(dir: string, token: string, log: Log): Place {
  const file = stateFile(dir, 'max', token);
  return {
    read() {
      try {
        const { marker } = (file.read() ?? {}) as { marker?: unknown };
        return Number.isSafeInteger(marker) ? (marker as number) : null;
      } catch {
        log.warn('опрос MAX: место чтения не прочитано, начинаем с последнего обновления');
        return null;
      }
    },
    write(marker) {
      try {
        // Прежний номер после сбоя не страшен: ядро узнаёт повторы.
        file.write({ marker });
      } catch {
        log.warn('опрос MAX: место чтения не записано, после перезапуска часть сообщений может пропасть');
      }
    },
  };
}
