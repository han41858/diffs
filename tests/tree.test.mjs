import assert from 'node:assert/strict';
import test from 'node:test';
import { buildTree, filterTree, visibleRows } from '../src/tree.ts';

const rows = [
  { path: 'a.txt', status: 'same' },
  { path: 'src/sub/file.ts', status: 'changed' },
  { path: 'src', left_dir: true, right_dir: true, status: 'same' },
  { path: 'src/sub', left_dir: true, right_dir: true, status: 'same' },
  { path: 'empty', right_dir: true, status: 'right' },
];

test('폴더 우선 정렬, 빈 폴더와 중첩 차이 집계', () => {
  const tree = buildTree(rows);
  assert.deepEqual(
    tree.map((r) => [r.path, r.status]),
    [
      ['empty', 'right'],
      ['src', 'changed'],
      ['a.txt', 'same'],
    ],
  );
  assert.equal(tree[0].children.length, 0);
  assert.equal(visibleRows(tree, () => false).length, 3);
  assert.equal(visibleRows(tree, (n) => n.path === 'src').length, 4);
  assert.equal(rows[2].status, 'same');
});

test('필터가 일치한 파일과 상위 경로만 유지한다', () => {
  const tree = buildTree(rows);
  const filtered = filterTree(tree, (r) => r.path.endsWith('.ts'));
  assert.deepEqual(
    visibleRows(filtered, () => true).map((r) => [r.name, r.depth]),
    [
      ['src', 0],
      ['sub', 1],
      ['file.ts', 2],
    ],
  );
  assert.equal(visibleRows(tree, () => true).length, 5);
});

test('하위 읽기 오류를 상위 폴더의 차이보다 우선한다', () => {
  const tree = buildTree([
    ...rows,
    { path: 'src/sub/error', status: 'error', error: '읽기 실패' },
  ]);
  assert.equal(tree[1].status, 'error');
  assert.equal(tree[1].children[0].status, 'error');
});
