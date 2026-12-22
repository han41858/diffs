import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parse } from 'yaml';

const workflow = (file) =>
  parse(
    readFileSync(
      new URL('../.github/workflows/' + file, import.meta.url),
      'utf8',
    ),
  );
const relay = workflow('ai-merge-signal.yml');
const { settle, signal } = relay.jobs;
const before = 'a'.repeat(40);

test('보호된 dev 갱신에만 반응하고 대조 신호에 PR 입력을 전달하지 않는다', () => {
  assert.deepEqual(relay.on, { push: { branches: ['dev'] } });
  assert.deepEqual(relay.permissions, {});
  assert.equal(
    settle.if.trim(),
    "github.repository == 'han41858/diffs' && github.ref == format('refs/heads/{0}', github.event.repository.default_branch) && github.ref_protected && !github.event.deleted && !github.event.forced",
  );
  assert.deepEqual(settle.permissions, { actions: 'read' });
  assert.deepEqual(settle.steps[0].env, {
    GH_TOKEN: '${{ github.token }}',
    BEFORE: '${{ github.event.before }}',
  });
  assert.equal(signal.needs, 'settle');
  assert.equal(signal.if, undefined);
  assert.deepEqual(signal.permissions, { contents: 'write' });
  for (const job of [settle, signal]) {
    assert.equal(job.environment, undefined);
    assert.ok(job['timeout-minutes'] > 0);
    assert.equal(job.steps.length, 1);
    assert.equal(job.steps[0].uses, undefined);
    assert.ok(job.steps[0]['timeout-minutes'] > 0);
  }
  assert.deepEqual(signal.steps[0].env, { GH_TOKEN: '${{ github.token }}' });
  const event = 'ai-dependencies-changed-v1';
  assert.ok(
    workflow('ai-reconcile.yml').on.repository_dispatch.types.includes(event),
  );
  assert.equal(
    signal.steps[0].run,
    'gh api "repos/$GITHUB_REPOSITORY/dispatches" -f event_type=' + event,
  );
});

// Run the actual wait step against shell stubs with no token or network.
function simulate(active, sha = before) {
  return spawnSync(
    '/bin/bash',
    [
      '-c',
      `
    gh() {
      [[ "$1" == api && "$2" == "repos/han41858/diffs/actions/workflows/ai-development.yml/runs?branch=dev&head_sha=$BEFORE&per_page=100" ]] || return 2
      if [[ "$ACTIVE" == error ]]; then return 1; fi
      if (( ACTIVE > 0 )); then echo 51039159049; fi
    }
    sleep() { echo "wait $1"; ACTIVE=$((ACTIVE-1)); }
    ${settle.steps[0].run}
  `,
    ],
    {
      encoding: 'utf8',
      env: {
        PATH: '/nonexistent',
        BEFORE: sha,
        ACTIVE: String(active),
        GITHUB_REPOSITORY: 'han41858/diffs',
      },
    },
  );
}
const shellTest = process.platform === 'win32' ? test.skip : test;
shellTest('수동 머지와 자동 개발 완료 기록이 늦은 머지를 구분한다', () => {
  const manual = simulate(0);
  assert.equal(manual.status, 0);
  assert.equal(manual.stdout, '');
  const auto = simulate(2);
  assert.equal(auto.status, 0);
  assert.equal(auto.stdout.match(/wait 15/g).length, 2);
  assert.doesNotMatch(auto.stdout, /warning/);
});
shellTest(
  '대기가 길어도 완료된 작업 대조를 요청하고 잘못된 입력이나 API 오류는 숨기지 않는다',
  () => {
    const slow = simulate(30);
    assert.equal(slow.status, 0);
    assert.equal(slow.stdout.match(/wait 15/g).length, 12);
    assert.match(slow.stdout, /::warning::/);
    assert.equal(simulate('error').status, 1);
    assert.equal(simulate(0, 'bad').status, 1);
  },
);
