// Небольшие записи на диске, которые переживают перезапуск бота: место чтения MAX и кому уже ушла памятка.
import { createHash } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface StateFile {
  /** null — записи ещё нет. Не читается — ошибка. */
  read(): unknown;
  write(value: unknown): void;
}

/** Файл свой у каждого бота MAX: при другом токене прежняя запись не подходит. */
export function stateFile(dir: string, kind: string, token: string): StateFile {
  const file = join(dir, `${kind}-${createHash('sha256').update(token).digest('hex').slice(0, 12)}.json`);
  return {
    read() {
      try {
        return JSON.parse(readFileSync(file, 'utf8'));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw err;
      }
    },
    write(value) {
      // flush: после выключения питания файл не должен оказаться пустым.
      writeFileSync(`${file}.tmp`, JSON.stringify(value), { flush: true });
      renameSync(`${file}.tmp`, file);
    },
  };
}
