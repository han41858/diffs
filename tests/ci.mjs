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
  assert.ok(config.rules.some((rule) => rule.type === 'deletion'));
}
for (const type of ['non_fast_forward', 'pull_request']) {
  assert.ok(
    main.rules.some((rule) => rule.type === type),
    type,
  );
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
  checks.required_status_checks.sort(byName),
  expected.sort(byName),
);
console.log(
  '필수 검사와 룰셋 일치',
  expected.map((check) => check.context),
);
