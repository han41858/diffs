import { readFileSync, writeFileSync } from 'node:fs';

// The isolated Node image has no package cache. Preserve whitespace inside literals.
for (const path of process.argv.slice(2)) {
  const content = readFileSync(path, 'utf8');
  if (content && !content.endsWith('\n')) writeFileSync(path, content + '\n');
}
