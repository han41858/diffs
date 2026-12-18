import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isAiDraft } from '../.github/scripts/ci-scope.mjs';

const repo = { full_name: 'han41858/diffs' };

function event(action, draft, ref = 'ai/issue-52', source = repo) {
  return {
    action,
    repository: repo,
    pull_request: { draft, head: { repo: source, ref } },
  };
}

test('AI Draft만 대기하고 Ready 전환과 후속 변경은 즉시 검사한다', () => {
  const events = [
    event('opened', true),
    event('synchronize', true),
    event('reopened', true),
    event('ready_for_review', false),
    event('synchronize', false),
    event('reopened', false),
  ];
  const modes = () => events.map((e) => isAiDraft('pull_request', e));
  const expected = [true, true, true, false, false, false];
  assert.deepEqual(modes(), expected);
  // A workflow rerun uses its original event, even after a Ready transition.
  assert.deepEqual(modes(), expected);
});

test('포크, 일반 Draft, 불완전한 이벤트, 병합 큐와 Release는 대기하지 않는다', () => {
  for (const input of [
    event('opened', true, 'ai/issue-52', { full_name: 'other/diffs' }),
    event('opened', true, 'ai/issue-52', null),
    event('opened', true, 'ai/issue-52-extra'),
    event('opened', true, 'ai/issue-0'),
    event('opened', true, 'feature'),
    event('opened', false),
    event('ready_for_review', true),
    {},
  ]) {
    assert.equal(isAiDraft('pull_request', input), false);
  }
  for (const name of ['merge_group', 'release']) {
    assert.equal(isAiDraft(name, event('opened', true)), false);
  }
});
