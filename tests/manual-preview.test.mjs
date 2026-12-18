import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parse } from 'yaml';

const read = (file) =>
  readFileSync(new URL('../' + file, import.meta.url), 'utf8');
const workflow = parse(read('.github/workflows/preview.yml'));

test('수동 프리뷰는 명시한 플랫폼만 읽기 권한으로 공통 패키징에 전달한다', () => {
  assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch']);
  const { platform } = workflow.on.workflow_dispatch.inputs;
  assert.equal(platform.required, true);
  assert.equal(platform.type, 'choice');
  assert.deepEqual(platform.options, ['windows', 'macos', 'both']);
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  assert.deepEqual(workflow.jobs, {
    desktop: {
      uses: './.github/workflows/desktop-package.yml',
      with: { platform: '${{ inputs.platform }}' },
    },
  });
  assert.equal(workflow.concurrency['cancel-in-progress'], true);
  assert.match(workflow.concurrency.group, /github\.ref.*inputs\.platform/);
  assert.ok(read('docs/ci-release.md').includes(workflow.name));
});

test('수동 프리뷰는 브랜치의 실행 SHA를 기록하고 해당 커밋을 패키징한다', () => {
  const { prepare, package: build } = parse(
    read(workflow.jobs.desktop.uses),
  ).jobs;
  const plan = prepare.steps.find((step) => step.id === 'plan');
  assert.equal(plan.env.PLATFORM, '${{ inputs.platform }}');
  assert.match(plan.run, /GITHUB_REF_TYPE.*branch/);
  assert.match(plan.run, /GITHUB_SHA.*GITHUB_STEP_SUMMARY/);
  const checkout = build.steps.find((step) =>
    step.uses?.startsWith('actions/checkout@'),
  );
  assert.equal(
    checkout.with.ref,
    '${{ github.event.pull_request.head.sha || github.sha }}',
  );
});
