import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';

const read = (path) =>
  readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const workflow = parse(read('.github/workflows/ci.yml'));
const docs = read('docs/ci-release.md');
const ruleset = (branch) =>
  JSON.parse(read('.github/rulesets/' + branch + '.json'));
const main = ruleset('main');
const dev = ruleset('dev');

for (const [branch, config] of Object.entries({ main, dev })) {
  assert.equal(config.target, 'branch');
  assert.equal(config.enforcement, 'active');
  assert.deepEqual(config.conditions.ref_name, {
    include: ['refs/heads/' + branch],
    exclude: [],
  });
  for (const type of ['deletion', 'non_fast_forward', 'pull_request']) {
    assert.ok(
      config.rules.some((rule) => rule.type === type),
      branch + ' ' + type,
    );
  }
}
const checks = main.rules.find(
  (rule) => rule.type === 'required_status_checks',
).parameters;
assert.equal(checks.strict_required_status_checks_policy, true);
assert.deepEqual(workflow.on, { pull_request: null, merge_group: null });
assert.equal(workflow.concurrency['cancel-in-progress'], true);
const expected = [];
for (const [id, job] of Object.entries(workflow.jobs)) {
  assert.ok(job['timeout-minutes'] > 0, id);
  assert.equal(job.if, undefined, id);
  assert.ok(docs.includes('| `' + id + '` | ' + job.name + ' |'), job.name);
  expected.push({ context: job.name, integration_id: 15368 });
}
const byName = (a, b) => a.context.localeCompare(b.context);
assert.ok(expected.length > 0);
assert.equal(
  new Set(expected.map((check) => check.context)).size,
  expected.length,
);
assert.deepEqual(
  [...checks.required_status_checks].sort(byName),
  expected.sort(byName),
);
console.log(
  '필수 검사와 룰셋 일치',
  expected.map((check) => check.context),
);

const policy = JSON.parse(read('.github/ai-development.json'));
assert.equal(policy.repository, 'han41858/diffs');
assert.equal(policy.base, 'dev');
assert.equal(policy.ci.workflow, 'ci.yml');
assert.deepEqual(policy.preview, { artifact: 'diffs-macos-preview' });
assert.deepEqual(policy.dependencies, {
  body: true,
  githubCompletion: true,
  previousBases: ['main'],
});
assert.deepEqual(policy.edits.extensions, [
  '.ts',
  '.tsx',
  '.css',
  '.rs',
  '.md',
]);
assert.deepEqual(policy.edits.extraFiles, ['tests/browser.mjs']);
assert.deepEqual(policy.edits.existingOnly, ['tests/']);
assert.deepEqual(policy.edits.patterns, {
  'tests/': ['browser.mjs'],
  'src-tauri/tests/': ['*.rs'],
});
assert.equal(policy.edits.excludeHidden, true);
assert.equal(policy.edits.strictNames, true);
assert.ok(policy.edits.excludePatterns.includes('*.config.*'));
assert.deepEqual(policy.reviewReadOnly, ['tests/tree.test.mjs']);
for (const path of [...policy.reviewReadOnly, ...policy.edits.extraFiles]) {
  assert.ok(read(path).length > 0, path);
}
for (const path of [
  'tests/ci.mjs',
  'tests/format-candidate.test.mjs',
  ...policy.reviewReadOnly,
]) {
  assert.ok(policy.protect.includes(path), path);
}
assert.deepEqual(
  [...policy.ci.jobs].sort(),
  expected.map(({ context }) => context).sort(),
);
assert.deepEqual(
  dev.rules.find((r) => r.type === 'required_status_checks')?.parameters,
  checks,
);
assert.ok(
  dev.rules
    .find((r) => r.type === 'pull_request')
    ?.parameters.allowed_merge_methods.includes('squash'),
);
assert.deepEqual(dev.bypass_actors, []);
const steps = workflow.jobs.ui.steps;
// A formatting failure must leave build, test and preview results available.
const prettier = steps.at(-2);
const diagnosis = steps.at(-1);
const rustfmt = workflow.jobs.desktop.steps.at(-1);
for (const [step, command] of [
  [prettier, 'npm run format:check'],
  [rustfmt, 'cargo fmt --all --check'],
]) {
  assert.equal(step.run, command);
  assert.equal(step.if, undefined);
  assert.ok(!step['continue-on-error']);
}
assert.equal(prettier.id, 'prettier');
assert.equal(diagnosis.if, "failure() && steps.prettier.outcome == 'failure'");
assert.match(diagnosis.run, /npm run format\s+git diff/);
const desktop = workflow.jobs.desktop;
assert.equal(desktop['runs-on'], 'macos-15');
assert.ok(
  !steps.some((step) => step.uses?.startsWith('actions/upload-artifact@')),
);
const upload = desktop.steps.find((step) =>
  step.uses?.startsWith('actions/upload-artifact@'),
);
assert.equal(upload.with.name, policy.preview.artifact);
const checkout = desktop.steps.find(
  (step) => step.with?.ref === '${{ github.event.pull_request.head.sha }}',
);
assert.equal(checkout.with['persist-credentials'], false);
assert.equal(upload.with.path, checkout.with.path + '/Diffs-macOS-arm64.zip');
assert.equal(upload.if, checkout.if);
assert.equal(upload.with['retention-days'], 7);
const build = desktop.steps.find(
  (step) => step['working-directory'] === checkout.with.path,
);
assert.equal(build.if, checkout.if);
assert.match(build.run, /tauri -- build --ci --bundles app/);
assert.match(build.run, /ditto -c -k --keepParent/);
assert.match(build.run, /ditto -x -k/);
assert.ok(desktop.steps.indexOf(build) < desktop.steps.indexOf(upload));
assert.equal(upload.with['if-no-files-found'], 'error');
assert.ok(docs.includes(policy.preview.artifact));
assert.ok(docs.includes('Diffs.app'));
assert.equal(
  upload.if,
  [
    "github.event_name == 'pull_request'",
    'github.event.pull_request.head.repo.full_name == github.repository',
    "(startsWith(github.head_ref, 'ai/issue-') || startsWith(github.head_ref, 'preview/'))",
  ].join(' && '),
);

const guide = read('docs/ai-development.md');
const pins = new Set();
for (const file of [
  'ai-development.yml',
  'ai-reconcile.yml',
  'ai-compatibility.yml',
]) {
  const caller = parse(read('.github/workflows/' + file));
  assert.ok(guide.includes('| `' + file + '` | ' + caller.name + ' |'));
  for (const [id, job] of Object.entries(caller.jobs)) {
    assert.ok(guide.includes(job.name));
    assert.ok(job['timeout-minutes'] > 0);
    const action = job.steps.find((step) =>
      step.uses?.startsWith('han41858/ai-dev-workflows@'),
    );
    const pin = action.uses.split('@')[1];
    assert.match(pin, /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
    pins.add(pin);
    if (id === 'develop') {
      const inputs = caller.on.workflow_dispatch.inputs;
      assert.equal(inputs.resume.default, false);
      for (const key of [
        'development_note',
        'review_head',
        'manual_ci_attempt',
        'confirm_sequence',
      ]) {
        assert.equal(inputs[key].type, 'string', key);
        assert.ok(!inputs[key].required, key);
      }
    }
    if (id === 'complete') {
      assert.equal(
        job.concurrency.group,
        'ai-merge-${{ github.event.repository.default_branch }}',
      );
      assert.equal(job.concurrency['cancel-in-progress'], false);
    }
    if (id === 'reconcile') {
      assert.deepEqual(caller.on.schedule, [{ cron: '17,47 * * * *' }]);
      assert.ok('workflow_dispatch' in caller.on);
      assert.equal(job.permissions.actions, 'write');
    }
    if (id === 'compatibility') {
      assert.equal(job.environment, undefined);
      assert.deepEqual(caller.permissions, {
        contents: 'read',
        issues: 'read',
      });
    } else {
      assert.equal(job.environment, 'ai-development');
      assert.equal(job.permissions.contents, 'read');
    }
    assert.equal(action.with.stage, id === 'compatibility' ? 'check' : id);
    const expectedEnv = { GH_TOKEN: '${{ github.token }}' };
    if (id !== 'compatibility') {
      expectedEnv.AI_STATE_KEY = '${{ secrets.AI_STATE_KEY }}';
    }
    if (id === 'develop' || id === 'complete') {
      Object.assign(expectedEnv, {
        AI_GITHUB_TOKEN: '${{ secrets.AI_GITHUB_TOKEN }}',
        AI_CODEX_MODEL: '${{ vars.AI_CODEX_MODEL }}',
        AI_CLAUDE_MODEL: '${{ vars.AI_CLAUDE_MODEL }}',
        OPENAI_API_KEY: '${{ secrets.OPENAI_API_KEY }}',
        ANTHROPIC_API_KEY: '${{ secrets.ANTHROPIC_API_KEY }}',
      });
    }
    assert.deepEqual(action.env, expectedEnv, id);
    assert.equal(caller.env, undefined);
    assert.equal(job.env, undefined);
  }
}
assert.equal(pins.size, 1);
assert.ok(guide.includes([...pins][0]));
assert.ok(guide.includes(policy.preview.artifact));
