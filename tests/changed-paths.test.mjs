import assert from 'node:assert/strict';
import test from 'node:test';
import { checksFor } from '../.github/scripts/changed-paths.mjs';

const base = 'a'.repeat(40);
const head = 'b'.repeat(40);
const event = { pull_request: { base: { sha: base }, head: { sha: head } } };
const parents = base + ' ' + head;
const full = { ui: true, rust: true };
const docs = { ui: false, rust: false };
const ui = { ui: true, rust: false };
const rust = { ui: false, rust: true };
function scope(names, history = parents) {
  const calls = [];
  const result = checksFor('pull_request', event, (...args) => {
    calls.push(args);
    return args[0] === 'show' ? history : names;
  });
  if (history === parents)
    assert.deepEqual(calls[1], [
      'diff',
      '--name-only',
      '--no-renames',
      '-z',
      'HEAD^1',
      'HEAD',
      '--',
    ]);
  return result;
}

test('확인된 단일 영역에서만 무관한 앱 검사를 생략한다', () => {
  for (const [paths, expected] of [
    [['README.md', 'AGENTS.md', 'docs/ci-release.md'], docs],
    [['src/main.tsx', 'src/style.css', 'tests/browser.mjs'], ui],
    [['tests/folder-filter.mjs', 'tests/precision.mjs', 'tests/copy.mjs'], ui],
    [['tests/unknown.mjs'], full],
    [['src-tauri/src/lib.rs', 'src-tauri/tests/compare.rs'], rust],
    [['src/tree.ts', 'docs/example.md'], full],
    [['src-tauri/src/removed.rs', 'docs/renamed.md'], full],
    [['src/tree.ts', 'src-tauri/src/lib.rs'], full],
    [['.github/scripts/preview.mjs'], full],
    [['.github/workflows/ci.yml'], full],
    [['.github/rulesets/dev.json'], full],
    [['package-lock.json'], full],
    [['src-tauri/Cargo.lock'], full],
    [['tsconfig.json'], full],
    [['src-tauri/build.rs'], full],
    [['other.md'], full],
    [['docs/a.md\nsrc/test.ts'], full],
  ])
    assert.deepEqual(
      scope(paths.join('\0') + '\0'),
      expected,
      paths.join(', '),
    );
});

test('커밋 불일치, 조회 실패, 빈 결과 또는 잘린 경로에서 전체 검사한다', () => {
  assert.deepEqual(scope('README.md\0', head + ' ' + base), full);
  assert.deepEqual(scope(''), full);
  assert.deepEqual(scope('README.md\0src/main'), full);
  assert.deepEqual(checksFor('pull_request', {}), full);
  assert.deepEqual(
    checksFor('pull_request', event, () => {
      throw Error('git');
    }),
    full,
  );
});

test('릴리스와 병합 큐는 경로와 무관하게 전체 검사한다', () => {
  for (const name of ['release', 'merge_group'])
    assert.deepEqual(
      checksFor(name, event, () => 'README.md\0'),
      full,
    );
});
