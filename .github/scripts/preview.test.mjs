import assert from 'node:assert/strict';
import test from 'node:test';
import { packagePlan } from './preview.mjs';
const manual = (platform) => packagePlan('workflow_dispatch', {}, platform);
const release = (platform, prerelease = false) =>
  packagePlan(
    'release',
    { action: 'published', release: { prerelease } },
    platform,
  );
test('수동 프리뷰는 지정한 플랫폼의 원본 또는 두 플랫폼 ZIP을 제공한다', () => {
  const windows = {
    os: 'windows',
    runner: 'windows-2025',
    file: 'Diffs-win-x64.exe',
  };
  const macos = {
    os: 'macos',
    runner: 'xcode-27',
    file: 'Diffs-mac-arm64.dmg',
  };
  for (const item of [windows, macos])
    assert.deepEqual(manual(item.os), { direct: true, matrix: [item] });
  assert.deepEqual(manual('both'), { direct: false, matrix: [windows, macos] });
  for (const key of ['', 'linux', 'constructor', '__proto__'])
    assert.throws(() => manual(key), /지원하지 않는/);
});
test('정식 릴리스는 두 플랫폼을 함께 빌드하고 macOS ZIP을 제공한다', () => {
  const result = release('both');
  assert.equal(result.direct, false);
  assert.deepEqual(
    result.matrix.map((item) => item.file),
    ['Diffs-win-x64.exe', 'Diffs-mac-arm64.zip'],
  );
  assert.throws(() => release('windows'));
  assert.throws(() => release('both', true));
});
test('PR 라벨이나 게시되지 않은 릴리스로 패키징할 수 없다', () => {
  for (const name of ['pull_request', 'issues', 'merge_group', 'release'])
    assert.throws(() =>
      packagePlan(
        name,
        { action: 'labeled', pull_request: { labels: [{ name: 'preview' }] } },
        'both',
      ),
    );
});
