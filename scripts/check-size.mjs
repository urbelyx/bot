// Правило против толстых файлов: не больше 300 строк в файле (docs/code-rules.md).
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const LIMIT = 300;
const SKIP = [/package-lock\.json$/, /\.png$/, /\.jpg$/, /\.webp$/, /\.jar$/, /^dist\//];

const files = execSync('git ls-files', { encoding: 'utf8' }).split('\n').filter(Boolean);
const tooBig = files
  .filter((f) => !SKIP.some((re) => re.test(f)))
  .map((f) => ({ f, lines: readFileSync(f, 'utf8').split('\n').length }))
  .filter(({ lines }) => lines > LIMIT);

if (tooBig.length > 0) {
  console.error(`Файлы больше ${LIMIT} строк:`);
  for (const { f, lines } of tooBig) console.error(`  - ${f}: ${lines}`);
  process.exit(1);
}
console.log(`Размер файлов в порядке (${files.length} файлов, предел ${LIMIT}).`);
