import { isUtf8 } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import config from '../../prettier.config.mjs';

// The candidate has neither node_modules nor network access. Load the same
// npm distribution as CI outside the candidate, without running install hooks.
async function loadPrettier(dir) {
  const lock = JSON.parse(
    readFileSync(new URL('../../package-lock.json', import.meta.url), 'utf8'),
  ).packages['node_modules/prettier'];
  const archive = readFileSync(
    new URL('../vendor/prettier.tgz', import.meta.url),
  );
  const digest = createHash('sha512').update(archive).digest('base64');
  if ('sha512-' + digest !== lock.integrity)
    throw Error('Prettier 패키지가 package-lock.json과 일치하지 않습니다.');
  execFileSync('tar', ['-xzf', '-', '-C', dir], { input: archive });
  const prettier = await import(
    pathToFileURL(join(dir, 'package/index.mjs')).href
  );
  if (prettier.version !== lock.version) throw Error('Prettier 버전 불일치');
  return prettier;
}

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
let dir;
let prettier;
try {
  for (const path of process.argv.slice(2)) {
    const ext = extname(path).toLowerCase();
    if (!text.has(ext)) continue;
    if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) continue;
    const bytes = readFileSync(path);
    if (!bytes.length || bytes.includes(0) || !isUtf8(bytes)) continue;
    if (
      ext !== '.rs' &&
      /^(src\/|tests\/|\.github\/scripts\/|index\.html$)/.test(path)
    ) {
      if (!prettier) {
        dir = mkdtempSync(join(tmpdir(), 'diffs-prettier-'));
        prettier = await loadPrettier(dir);
      }
      const source = bytes.toString('utf8');
      const formatted = await prettier.format(source, {
        ...config,
        filepath: path,
      });
      if (source !== formatted) writeFileSync(path, formatted);
    } else if (bytes.at(-1) !== 10) {
      appendFileSync(path, '\n');
    }
  }
} finally {
  if (dir) rmSync(dir, { recursive: true, force: true });
}
