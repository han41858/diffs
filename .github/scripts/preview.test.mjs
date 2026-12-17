import assert from 'node:assert/strict';
import test from 'node:test';
import { targets, plan } from './preview.mjs';

const repo = { full_name: 'han41858/diffs' };
const pr = {
  number: 12,
  base: { repo, sha: 'base' },
  head: { repo, ref: 'ai/issue-7', sha: 'head' },
  draft: false,
  labels: [],
};
const event = { repository: repo, pull_request: pr };
function fixture(labels, overrides = {}) {
  const engine = {
    repo: repo.full_name,
    issue: 7,
    pullNumber: 12,
    head: 'head',
    base: 'base',
    validated: 'base:head',
    reviewed: 'base:head',
    ...overrides,
  };
  const encoded = Buffer.from(JSON.stringify({ engine })).toString('base64');
  return async (path) => {
    if (path === '/issues/7')
      return { state: 'open', labels: labels.map((name) => ({ name })) };
    assert.equal(path, '/issues/7/comments?per_page=100&page=1');
    return [
      {
        user: { login: 'github-actions[bot]' },
        body: '<!-- diffs-ai-state:' + encoded + ' -->',
      },
    ];
  };
}

test('라벨 없는 PR과 초안, 포크, 병합 큐는 빌드하지 않는다', async () => {
  assert.deepEqual(await plan(event, fixture([])), []);
  assert.deepEqual(
    await plan({ ...event, pull_request: { ...pr, draft: true } }),
    [],
  );
  assert.deepEqual(
    await plan({
      ...event,
      pull_request: { ...pr, head: { repo: { full_name: 'another/repo' } } },
    }),
    [],
  );
  assert.deepEqual(await plan({ merge_group: {} }), []);
});
test('플랫폼 라벨은 공통 요청을 좁히고 정식 릴리스는 두 앱을 생성한다', async () => {
  assert.deepEqual(targets(['preview']), ['windows', 'macos']);
  assert.deepEqual(targets(['preview:macos']), ['macos']);
  assert.deepEqual(targets(['preview', 'preview:windows']), ['windows']);
  assert.deepEqual(targets(['preview:windows', 'preview:macos']), [
    'windows',
    'macos',
  ]);
  assert.deepEqual(
    await plan({ release: { published_at: 'today', prerelease: false } }),
    ['windows', 'macos'],
  );
  assert.deepEqual(
    await plan({ release: { published_at: 'today', prerelease: true } }),
    [],
  );
});
test('AI 이슈의 독립 리뷰와 검증은 정확한 후보에만 적용한다', async () => {
  const labels = ['preview', 'preview:macos'];
  assert.deepEqual(await plan(event, fixture(labels)), ['macos']);
  for (const change of [
    { head: 'other' },
    { reviewed: null },
    { validated: 'old' },
    { pullNumber: 13 },
    { issue: 8 },
  ]) {
    assert.deepEqual(await plan(event, fixture(labels, change)), []);
  }
  assert.deepEqual(await plan(event, fixture([...labels, 'ai:stop'])), []);
});

test('일반 PR에서 직접 요청하면 Issue 조회 없이 해당 앱만 빌드한다', async () => {
  const regular = {
    ...pr,
    head: { ...pr.head, ref: 'feature/test' },
    labels: [{ name: 'preview:windows' }],
  };
  assert.deepEqual(await plan({ ...event, pull_request: regular }), [
    'windows',
  ]);
  assert.deepEqual(
    await plan({ ...event, pull_request: { ...regular, labels: [] } }),
    [],
  );
});

test('두 번째 페이지의 리뷰 기록도 확인하고 중복은 거부한다', async () => {
  const api = fixture(['preview:windows']);
  const read = async (path) => api(path.replace('page=2', 'page=1'));
  for (const duplicate of [false, true]) {
    const paged = async (path) => {
      if (!path.endsWith('&page=1')) return read(path);
      return [...Array(99).fill({}), duplicate ? (await read(path))[0] : {}];
    };
    assert.deepEqual(await plan(event, paged), duplicate ? [] : ['windows']);
  }
});
