// Место чтения при опросе: номер следующего обновления MAX, которое ядро ещё не видело. По справке MAX запрос без этого номера
// отдаёт только последнее обновление, поэтому без записи на диск перезапуск бота терял бы сообщения жителей, пришедшие за это время.
import { createHash } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Log } from './inbound.ts';

export interface Place {
  read(): number | null;
  write(marker: number): void;
}

/** Номер свой у каждого бота MAX: при другом токене прежний не подходит. */
export function placeIn(dir: string, token: string, log: Log): Place {
  const file = join(dir, `max-${createHash('sha256').update(token).digest('hex').slice(0, 12)}.json`);
  return {
    read() {
      try {
        const { marker } = JSON.parse(readFileSync(file, 'utf8')) as { marker?: unknown };
        return Number.isSafeInteger(marker) ? (marker as number) : null;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') log.warn('опрос MAX: место чтения не прочитано, начинаем с последнего обновления');
        return null;
      }
    },
    write(marker) {
      try {
        // flush: после выключения питания файл не должен оказаться пустым; прежний номер не страшен — ядро узнаёт повторы.
        writeFileSync(`${file}.tmp`, JSON.stringify({ marker }), { flush: true });
        renameSync(`${file}.tmp`, file);
      } catch {
        log.warn('опрос MAX: место чтения не записано, после перезапуска часть сообщений может пропасть');
      }
    },
  };
}
