import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  copyFileSync,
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

test('의존성 설치 없이 지정한 후보만 CI와 같은 형식으로 교정한다', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'diffs-offline-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const dir of ['src', 'tests', '.github/scripts', '.github/vendor'])
    mkdirSync(join(cwd, dir), { recursive: true });
  for (const file of [
    '.github/scripts/format-candidate.mjs',
    '.github/vendor/prettier.tgz',
    'package-lock.json',
    'prettier.config.mjs',
  ])
    copyFileSync(new URL('../' + file, import.meta.url), join(cwd, file));
  const files = {
    'src/sample.ts': 'export const name="diffs"',
    'src/view.tsx': 'const view=<div className="zone"/>',
    'src/style.css': '.zone{display:flex}',
    'tests/browser.mjs':
      'async function drop() {\n    try {\n      await zones.nth(1 - index).and(highlighted).waitFor();\n    } finally {}\n}',
  };
  const paths = Object.keys(files);
  for (const [file, data] of Object.entries(files))
    writeFileSync(join(cwd, file), data);
  const other = join(cwd, 'src/other.ts');
  writeFileSync(other, 'const x=1');
  const run = () =>
    execFileSync(
      process.execPath,
      ['.github/scripts/format-candidate.mjs', ...paths],
      { cwd, stdio: 'pipe' },
    );
  run();
  const read = () => paths.map((file) => readFileSync(join(cwd, file), 'utf8'));
  const formatted = read();
  assert.equal(formatted[0], "export const name = 'diffs';\n");
  assert.match(
    formatted[3],
    /await zones\n +\.nth\(1 - index\)\n +\.and\(highlighted\)\n +\.waitFor\(\);/,
  );
  const cli = fileURLToPath(
    new URL('../node_modules/prettier/bin/prettier.cjs', import.meta.url),
  );
  execFileSync(process.execPath, [cli, '--check', ...paths], { cwd });
  run();
  assert.deepEqual(read(), formatted);
  assert.equal(readFileSync(other, 'utf8'), 'const x=1');
  assert.equal(existsSync(join(cwd, 'node_modules')), false);
  writeFileSync(join(cwd, '.github/vendor/prettier.tgz'), 'corrupt');
  assert.throws(run, /package-lock.json과 일치하지 않습니다/);
});
