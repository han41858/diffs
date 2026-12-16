import { isUtf8 } from 'node:buffer';
import { appendFileSync, lstatSync, readFileSync } from 'node:fs';
import { extname } from 'node:path';

// The isolated Node image has no package cache. Only add missing final LFs.
const text = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.css',
  '.rs',
  '.md',
  '.json',
  '.html',
]);
for (const path of process.argv.slice(2)) {
  if (!text.has(extname(path).toLowerCase())) continue;
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) continue;
  const bytes = readFileSync(path);
  if (
    bytes.length &&
    bytes.at(-1) !== 10 &&
    !bytes.includes(0) &&
    isUtf8(bytes)
  ) {
    appendFileSync(path, '\n');
  }
}
