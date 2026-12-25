import assert from 'node:assert/strict';
import test from 'node:test';
import { delivery, targets, plan, packagePlan } from './preview.mjs';

const repo = { full_name: 'han41858/diffs' };
const pr = {
  number: 12,
  state: 'open',
  base: { repo, sha: 'base' },
  head: { repo, ref: 'ai/issue-7', sha: 'head' },
  draft: false,
  labels: [],
};
const event = { repository: repo, pull_request: pr };
function fixture(labels, overrides = {}) {
  const { evidence, ...other } = overrides;
  const engine = {
    version: 3,
    request: { repo: repo.full_name, issue: 7 },
    evidence:
      evidence === null
        ? null
        : {
            pullNumber: 12,
            head: 'head',
            base: 'base',
            validated: 'base:head',
            reviewed: 'base:head',
            ...evidence,
          },
    ...other,
  };
  const encoded = Buffer.from(JSON.stringify({ engine })).toString('base64');
  return async (path) => {
    if (path === '/pulls/12') return pr;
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
  assert.deepEqual(await plan(event, fixture(['preview']), { retries: 0 }), [
    'windows',
    'macos',
  ]);
  const labels = ['preview', 'preview:macos'];
  assert.deepEqual(await plan(event, fixture(labels)), ['macos']);
  for (const change of [
    { evidence: { head: 'other' } },
    { evidence: { reviewed: null } },
    { evidence: { validated: 'old' } },
    { evidence: { pullNumber: 13 } },
    { request: { repo: repo.full_name, issue: 8 } },
    { request: { repo: 'other/repo', issue: 7 } },
    { version: 1 },
    { request: null },
    { evidence: null },
    { evidence: { base: 'old' } },
  ]) {
    await assert.rejects(
      plan(event, fixture(labels, change), { retries: 0 }),
      /독립 리뷰/,
    );
  }
  assert.deepEqual(await plan(event, fixture([...labels, 'ai:stop'])), []);
});

test('일반 PR에서 직접 요청하면 Issue 조회 없이 해당 앱만 빌드한다', async () => {
  const regular = {
    ...pr,
    head: { ...pr.head, ref: 'feature/test' },
    labels: [{ name: 'preview:windows' }],
  };
  const request = { ...event, pull_request: { ...regular, labels: [] } };
  assert.deepEqual(
    await plan(request, async (path) => {
      assert.equal(path, '/pulls/12');
      return regular;
    }),
    ['windows'],
  );
  assert.deepEqual(
    await plan(
      { ...event, pull_request: regular },
      async () => request.pull_request,
    ),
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
    const result = plan(event, paged, { retries: 0 });
    if (duplicate) await assert.rejects(result, /독립 리뷰/);
    else assert.deepEqual(await result, ['windows']);
  }
});

test('봇 댓글 하나에 상태 표식이 두 개면 패키징하지 않는다', async () => {
  const api = fixture(['preview']);
  const duplicate = async (path) => {
    const result = await api(path);
    if (!path.includes('/comments?')) return result;
    const [record] = result;
    return [{ ...record, body: record.body + '\n' + record.body }];
  };
  await assert.rejects(plan(event, duplicate, { retries: 0 }), /독립 리뷰/);
});

test('보완 푸시 뒤 늦게 기록된 리뷰를 기다리고 최신 플랫폼만 고른다', async () => {
  let waits = 0;
  const api = (path) =>
    waits === 2
      ? fixture(['preview:macos'])(path)
      : fixture(['preview'], { evidence: { reviewed: null } })(path);
  const result = await plan(event, api, {
    retries: 2,
    wait(ms) {
      assert.equal(ms, 30000);
      waits++;
    },
  });
  assert.deepEqual(result, ['macos']);
  assert.equal(waits, 2);
});

test('리뷰 대기 중 중단, 라벨 제거, HEAD 또는 기준 변경 시 패키징하지 않는다', async () => {
  for (const next of [
    fixture(['preview', 'ai:stop']),
    fixture([]),
    async () => ({ ...pr, head: { ...pr.head, sha: 'new' } }),
    async () => ({ ...pr, base: { ...pr.base, sha: 'new' } }),
  ]) {
    let api = fixture(['preview'], { evidence: { reviewed: null } });
    assert.deepEqual(
      await plan(event, (path) => api(path), {
        retries: 1,
        wait() {
          api = next;
        },
      }),
      [],
    );
  }
});

test('리뷰 대기가 끝나면 재실행 방법을 오류로 표시한다', async () => {
  let waits = 0;
  await assert.rejects(
    plan(event, fixture(['preview'], { evidence: { reviewed: null } }), {
      wait() {
        waits++;
      },
    }),
    /필수 검사 전체/,
  );
  assert.equal(waits, 20);
});

test('일반 PR 단일 플랫폼은 DMG 또는 EXE를 직접 제공한다', () => {
  const manual = { pull_request: { head: { ref: 'preview/mac' } } };
  for (const [os, file] of [
    ['macos', 'Diffs-mac-arm64.dmg'],
    ['windows', 'Diffs-win-x64.exe'],
  ]) {
    const result = delivery(manual, [os]);
    assert.equal(result.direct, true);
    assert.equal(result.matrix[0].file, file);
    assert.equal(delivery(event, [os]).direct, false);
  }
  assert.equal(delivery(manual, []).direct, false);
  const both = delivery(manual, ['windows', 'macos']);
  assert.equal(both.direct, false);
  assert.deepEqual(
    both.matrix.map((row) => row.file),
    ['Diffs-win-x64.exe', 'Diffs-mac-arm64.dmg'],
  );
  assert.deepEqual(delivery(event, ['windows', 'macos']), both);
});

test('정식 릴리스는 기존 macOS ZIP을 유지한다', () => {
  const release = delivery({ release: { published_at: 'now' } }, [
    'windows',
    'macos',
  ]);
  assert.equal(release.direct, false);
  assert.deepEqual(
    release.matrix.map((row) => row.file),
    ['Diffs-win-x64.exe', 'Diffs-mac-arm64.zip'],
  );
});

test('패키지 대상은 허용된 플랫폼으로만 구성하며 정식 릴리스는 양쪽을 요구한다', () => {
  for (const key of [
    '',
    'linux',
    'constructor',
    'self-hosted',
    'windows,macos',
  ]) {
    assert.throws(() => packagePlan(event, key), /지원하지 않는/);
  }
  const release = { release: { prerelease: false } };
  assert.throws(() => packagePlan(release, 'macos'), /두 플랫폼/);
  assert.deepEqual(
    packagePlan(release, 'both'),
    delivery(release, ['windows', 'macos']),
  );
  for (const os of ['windows', 'macos']) {
    assert.deepEqual(packagePlan(event, os), delivery(event, [os]));
    const manual = packagePlan({}, os);
    assert.equal(manual.direct, true);
    assert.equal(manual.matrix.length, 1);
    assert.equal(manual.matrix[0].os, os);
  }
  assert.deepEqual(
    packagePlan({}, 'both'),
    delivery(event, ['windows', 'macos']),
  );
});
