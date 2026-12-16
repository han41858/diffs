import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(
  new URL('../.github/scripts/format-candidate.mjs', import.meta.url),
);

test('텍스트에만 마지막 LF를 한 번 추가하고 삭제된 경로와 바이너리를 건너뛴다', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'diffs-format-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const unchanged = {
    'empty.rs': '',
    'done.ts': 'foo\r\n',
    'asset.png': 'abc',
    'nul.md': 'a\0b',
    'invalid.tsx': Buffer.from([0xff, 0xfe]),
  };
  for (const [name, data] of Object.entries(unchanged))
    writeFileSync(join(cwd, name), data);
  const source = '\ufeff한글\r\n끝';
  writeFileSync(join(cwd, 'new file.md'), source);
  const args = [script, 'deleted.rs', 'new file.md', ...Object.keys(unchanged)];
  execFileSync(process.execPath, args, { cwd });
  execFileSync(process.execPath, args, { cwd });
  assert.equal(existsSync(join(cwd, 'deleted.rs')), false);
  assert.equal(readFileSync(join(cwd, 'new file.md'), 'utf8'), source + '\n');
  for (const [name, data] of Object.entries(unchanged))
    assert.deepEqual(readFileSync(join(cwd, name)), Buffer.from(data));
});
