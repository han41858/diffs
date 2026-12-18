import assert from 'node:assert/strict';
import test from 'node:test';
import { plannerName, request } from '../.github/scripts/preview-request.mjs';

function fixture({
  ai = false,
  issue = false,
  labels = ['preview:macos'],
} = {}) {
  const repo = { full_name: 'owner/diffs', default_branch: 'dev' };
  const pr = {
    number: 17,
    head: { ref: ai ? 'ai/issue-7' : 'work', sha: 'head', repo },
    base: { ref: 'dev' },
    state: 'open',
    labels: labels.map((name) => ({ name })),
  };
  const signal = {
    id: 22,
    run_attempt: 1,
    head_branch: pr.head.ref,
    head_sha: pr.head.sha,
    head_repository: repo,
    pull_requests: [{ number: 17 }],
  };
  const event = issue
    ? { repository: repo, issue: { number: 7 } }
    : { repository: repo, workflow_run: signal };
  const run = {
    ...signal,
    id: 30,
    status: 'completed',
    conclusion: 'success',
    run_attempt: 2,
  };
  const runs = [run];
  const jobs = [
    {
      id: 777,
      name: plannerName,
      started_at: new Date().toISOString(),
      conclusion: 'success',
    },
  ];
  const source = {
    state: 'open',
    labels: issue ? [{ name: 'preview:windows' }] : [],
  };
  const writes = [];
  const detection = { name: '플랫폼 라벨 확인', conclusion: 'success' };
  const artifacts = [
    {
      name: 'Diffs-mac-arm64.dmg',
      created_at: new Date().toISOString(),
      expired: false,
    },
  ];
  const api = async (url, body) => {
    if (body) {
      writes.push([url, body]);
      return;
    }
    if (url.startsWith('/pulls?')) return [pr];
    if (url === '/pulls/17') return pr;
    if (url === '/issues/7') return source;
    if (url.startsWith('/actions/workflows/ci.yml/runs?'))
      return { workflow_runs: runs };
    if (url === '/actions/runs/30/attempts/2/jobs?per_page=100&page=1')
      return { jobs };
    if (url === '/actions/runs/22/attempts/1/jobs?per_page=100&page=1')
      return { jobs: [detection] };
    if (url === '/actions/runs/30/artifacts?name=Diffs-mac-arm64.dmg')
      return { artifacts };
    assert.fail(url);
  };
  return {
    pr,
    runs,
    run,
    signal,
    jobs,
    source,
    writes,
    artifacts,
    detection,
    start: (wait = () => assert.fail('unexpected wait')) =>
      request(event, api, wait),
  };
}

test('일반 PR의 늦은 요청은 대상 확인만, AI PR은 전체 CI를 재실행한다', async () => {
  for (const ai of [false, true]) {
    const f = fixture({ ai });
    await f.start();
    assert.deepEqual(f.writes, [
      [ai ? '/actions/runs/30/rerun' : '/actions/jobs/777/rerun', {}],
    ]);
  }
});
test('Issue 플랫폼 요청은 PR 라벨 없이도 AI 전체 검사를 요청한다', async () => {
  const f = fixture({ ai: true, issue: true, labels: [] });
  await f.start();
  assert.deepEqual(f.writes, [['/actions/runs/30/rerun', {}]]);
});
test('라벨 없음, 무관한 라벨, 포크, 초안, 다른 PR과 오래된 실행은 무시한다', async () => {
  for (const alter of [
    (f) => (f.pr.labels = []),
    (f) => (f.detection.conclusion = 'skipped'),
    (f) => (f.pr.labels = [{ name: 'other' }]),
    (f) => (f.pr.head.repo = { full_name: 'other/diffs' }),
    (f) => (f.pr.draft = true),
    (f) => (f.pr.base.ref = 'main'),
    (f) => (f.signal.head_sha = 'old'),
    (f) => (f.run.head_sha = 'old'),
    (f) => (f.run.pull_requests = []),
    (f) => (f.run.conclusion = 'failure'),
    (f) => (f.jobs.length = 0),
  ]) {
    const f = fixture();
    alter(f);
    await f.start();
    assert.deepEqual(f.writes, []);
  }
});
test('같은 플랫폼이 진행 중이거나 이미 성공했으면 재요청하지 않는다', async () => {
  for (const status of ['in_progress', 'success']) {
    const f = fixture();
    f.run.status = status === 'success' ? 'completed' : 'in_progress';
    f.jobs.push({
      name: '데스크톱 앱 패키징 / 데스크톱 패키지 (macos)',
      status,
    });
    await f.start();
    assert.deepEqual(f.writes, []);
  }
});
test('진행 중 양쪽으로 변경한 요청은 완료 후 한 번만 재실행한다', async () => {
  const f = fixture({ labels: ['preview:macos', 'preview:windows'] });
  f.jobs.push({ name: '데스크톱 패키지 (macos)', conclusion: 'success' });
  f.run.status = 'in_progress';
  await f.start(() => {
    f.run.status = 'completed';
  });
  assert.deepEqual(f.writes, [['/actions/jobs/777/rerun', {}]]);
});

test('감지 실행의 연결 목록이 비어도 현재 열린 PR과 CI가 일치하면 처리한다', async () => {
  const f = fixture();
  f.signal.pull_requests = [];
  await f.start();
  assert.deepEqual(f.writes, [['/actions/jobs/777/rerun', {}]]);
});
test('이전 시도의 산출물이나 만료된 파일로 중복 판정하지 않는다', async () => {
  for (const changed of [
    { expired: true },
    { created_at: '2025-01-01T00:00:00Z' },
  ]) {
    const f = fixture();
    f.jobs.push({ name: '데스크톱 패키지 (macos)', conclusion: 'success' });
    Object.assign(f.artifacts[0], changed);
    await f.start();
    assert.deepEqual(f.writes, [['/actions/jobs/777/rerun', {}]]);
  }
});

test('최신 실행의 PR 연결이 늦어져도 이전 성공 실행을 재요청하지 않는다', async () => {
  const f = fixture();
  f.runs.push({ ...f.run, id: 31, pull_requests: [], status: 'queued' });
  await f.start();
  assert.deepEqual(f.writes, []);
});
