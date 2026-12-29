import {
  plannerName,
  packageName,
} from '../.github/scripts/preview-request.mjs';
import { platforms } from '../.github/scripts/preview.mjs';
import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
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
assert.deepEqual(workflow.on, {
  pull_request: {
    types: ['opened', 'synchronize', 'reopened', 'ready_for_review'],
  },
  release: { types: ['published'] },
  merge_group: null,
});
assert.equal(workflow.concurrency['cancel-in-progress'], true);
const expected = [];
for (const [id, job] of Object.entries(workflow.jobs)) {
  if (id === 'package') continue; // workflow_call has no runner or timeout.
  assert.ok(job['timeout-minutes'] > 0, id);
  if (['preview_plan', 'package', 'publish'].includes(id)) continue;
  if (id === 'scope' || id === 'windows') continue;
  assert.equal(job.needs, 'scope');
  assert.equal(job.if, '${{ !cancelled() }}', id);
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

const { scope } = workflow.jobs;
assert.equal(
  scope.steps.find((step) => step.id === 'plan')?.run,
  'node .github/scripts/ci-scope.mjs',
);
const wait = scope.steps.at(-1);
assert.equal(wait.if, "steps.plan.outputs.draft == 'true'");
assert.equal(wait.run, 'sleep 120');
assert.ok(
  workflow.concurrency.group.includes('github.event.pull_request.number'),
);

const policy = JSON.parse(read('.github/ai-development.json'));
assert.equal(policy.repository, 'han41858/diffs');
assert.equal(policy.base, 'dev');
assert.match(
  policy.image,
  /^ghcr\.io\/han41858\/diffs\/format@sha256:[a-f0-9]{64}$/,
);
assert.equal(
  policy.format.command,
  'node .github/scripts/format-candidate.mjs --rustfmt "$@"',
);
assert.equal(policy.ci.workflow, 'ci.yml');
assert.equal(policy.sequential, true);
assert.ok(
  !Object.hasOwn(policy, 'closeParent'),
  'v3는 상위 종료 설정을 무시합니다.',
);
assert.deepEqual(policy.preview, { artifact: 'diffs-desktop-preview' });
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
const scenarios = [
  'copy.mjs',
  'drop-pairs.mjs',
  'folder.mjs',
  'folder-filter.mjs',
  'folder-path.mjs',
  'folder-refresh.mjs',
  'folder-rows.mjs',
  'image.mjs',
  'precision.mjs',
  'shortcuts.mjs',
  'text.mjs',
];
assert.deepEqual(
  policy.edits.extraFiles,
  scenarios.map((file) => 'tests/' + file),
);
assert.equal(policy.limits.turns, 20);
assert.equal(policy.limits.requests, 55);
assert.equal(policy.limits.reviewTurns, 10);
assert.deepEqual(
  policy.checks.map((check) => check.name),
  ['syntax', 'unit', 'browser'],
);
const browserCheck = policy.checks.at(-1);
assert.equal(browserCheck.command, 'sh .github/scripts/check-browser.sh');
assert.equal(browserCheck.timeoutSeconds, 900);
const browserScript = read('.github/scripts/check-browser.sh');
assert.match(browserScript, /cmp -s "\$file" "\/opt\/diffs\/\$file"/);
assert.match(browserScript, /npm run build[\s\S]*npm run test:browser/);
assert.doesNotMatch(browserScript, /npm (ci|install)\b/);
const checker = read('.github/check-image/Dockerfile');
assert.match(checker, /^FROM format AS browser$/m);
assert.match(checker, /npm ci --ignore-scripts/);
assert.match(checker, /CHROMIUM=\/usr\/bin\/chromium/);
// New suites must either run offline or explicitly document an npm dependency.
const installedOnly = new Set([
  'tests/format-candidate.test.mjs', // Prettier CLI
  'tests/manual-preview.test.mjs', // yaml
  'tests/rust-cache.test.mjs', // yaml
]);
const suites = globSync(['tests/*.test.mjs', '.github/scripts/*.test.mjs'], {
  cwd: new URL('../', import.meta.url),
}).map((path) => path.replaceAll('\\', '/'));
const unit = policy.checks.find((check) => check.name === 'unit');
const [runtime, flag, ...offline] = unit.command.trim().split(/\s+/);
assert.deepEqual([runtime, flag], ['node', '--test']);
assert.deepEqual(
  [...offline, ...installedOnly].sort(),
  suites.sort(),
  '모든 단위 테스트를 게시 전 unit 검사 또는 설치 의존성 예외에 한 번씩 지정하세요.',
);
assert.deepEqual(policy.edits.existingOnly, ['tests/']);
assert.deepEqual(policy.edits.patterns, {
  'tests/': scenarios,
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
assert.equal(scope.steps[0].with['fetch-depth'], 2);
assert.equal(scope.outputs.ui, '${{ steps.plan.outputs.ui }}');
assert.equal(scope.outputs.rust, '${{ steps.plan.outputs.rust }}');
const runUi =
  "needs.scope.result != 'success' || needs.scope.outputs.ui != 'false'";
const runRust =
  "needs.scope.result != 'success' || needs.scope.outputs.rust != 'false'";
const skipRust =
  "needs.scope.result == 'success' && needs.scope.outputs.rust == 'false'";
const steps = workflow.jobs.ui.steps;
const installIndex = steps.findIndex((step) => step.run === 'npm ci');
assert.ok(installIndex >= 0);
const prettier = steps[installIndex + 1];
const diagnosis = steps[installIndex + 2];
const rustSteps = workflow.jobs.desktop.steps;
const rustfmt = rustSteps.find(
  (step) => step.run === 'cargo fmt --all --check',
);
for (const [list, gate, commands] of [
  [steps, diagnosis, ['npm run build', 'npm run test:browser']],
  [rustSteps, rustfmt, ['cargo fetch', 'cargo test', 'cargo check']],
]) {
  assert.ok(gate);
  for (const command of commands) {
    const index = list.findIndex((step) => step.run?.includes(command));
    assert.ok(index > list.indexOf(gate), command);
    assert.equal(list[index].if, list === steps ? runUi : runRust);
  }
}
for (const [step, command] of [
  [prettier, 'npm run format:check'],
  [rustfmt, 'cargo fmt --all --check'],
]) {
  assert.equal(step.run, command);
  assert.equal(step.if, step === rustfmt ? runRust : undefined);
  assert.ok(!step['continue-on-error']);
}
assert.equal(prettier.id, 'prettier');
assert.equal(diagnosis.if, "failure() && steps.prettier.outcome == 'failure'");
assert.match(diagnosis.run, /npm run format\s+git diff/);
const {
  desktop,
  preview_plan: planner,
  // This job delegates to a workflow with its own package and publish jobs.
  package: caller,
} = workflow.jobs;
assert.equal(platforms.macos.runner, 'xcode-27');
assert.equal(
  desktop['runs-on'],
  '${{ ' + skipRust + " && 'ubuntu-24.04' || 'xcode-27' }}",
);
assert.equal(rustSteps[0].if, skipRust);
assert.equal(rustSteps[0]['working-directory'], '.');
assert.equal(rustSteps.find((s) => s.run?.includes('xcodebuild'))?.if, runRust);
assert.equal(
  desktop.env.DEVELOPER_DIR,
  '/Applications/Xcode_27.2.app/Contents/Developer',
);
const reusable = parse(read('.github/workflows/desktop-package.yml'));
const { prepare, package: pack, publish } = reusable.jobs;
assert.deepEqual(reusable.permissions, { contents: 'read' });
assert.deepEqual(Object.keys(reusable.on), ['workflow_call']);
assert.deepEqual(Object.keys(reusable.on.workflow_call.inputs), ['platform']);
assert.equal(reusable.on.workflow_call.inputs.platform.required, true);
assert.equal(reusable.on.workflow_call.inputs.platform.type, 'string');
assert.equal(caller.uses, './.github/workflows/desktop-package.yml');
assert.equal(caller.needs, 'preview_plan');
assert.equal(caller.if, "needs.preview_plan.outputs.platform != ''");
assert.deepEqual(caller.with, {
  platform: '${{ needs.preview_plan.outputs.platform }}',
});
assert.equal(planner.outputs.platform, '${{ steps.plan.outputs.platform }}');
assert.equal(prepare.steps.at(-1).env.PLATFORM, '${{ inputs.platform }}');
assert.match(prepare.steps.at(-1).run, /preview\.mjs --package/);
assert.equal(pack.strategy['fail-fast'], false);
assert.equal(
  pack.strategy.matrix.include,
  '${{ fromJSON(needs.prepare.outputs.matrix) }}',
);
const { windows } = workflow.jobs;
assert.equal(windows['runs-on'], platforms.windows.runner);
assert.equal(windows.needs, 'scope');
assert.equal(windows.if, '${{ !cancelled() && (' + runRust + ') }}');
assert.ok(!windows['continue-on-error']);
for (const command of [
  'cargo test --locked --no-default-features',
  'cargo check --locked',
]) {
  const step = windows.steps.find((step) => step.run === command);
  assert.ok(step, `Windows 검사 누락: ${command}`);
  assert.equal(step['working-directory'], 'src-tauri');
  assert.equal(step.if, undefined);
  assert.ok(!step['continue-on-error']);
}
assert.ok(docs.includes(windows.name));
assert.deepEqual(planner.needs, ['ui', 'desktop', 'windows']);
assert.ok(
  planner.if.startsWith(
    "!cancelled() && needs.ui.result == 'success' && needs.desktop.result == 'success' && " +
      "(needs.windows.result == 'success' || needs.windows.result == 'skipped') && ((",
  ),
);
assert.match(planner.if, /!github.event.pull_request.draft/);
assert.match(
  planner.if,
  /github.event.pull_request.head.repo.full_name == github.repository/,
);
assert.equal(pack.needs, 'prepare');
assert.equal(pack.if, "needs.prepare.outputs.matrix != ''");
assert.deepEqual(publish.needs, ['prepare', 'package']);
for (const job of [prepare, pack, publish]) {
  assert.ok(job['timeout-minutes'] > 0);
  assert.equal(
    job['continue-on-error'],
    "${{ github.event_name == 'pull_request' }}",
  );
}
const checkout = pack.steps.find((step) =>
  step.uses?.startsWith('actions/checkout@'),
);
assert.equal(
  checkout.with.ref,
  '${{ github.event.pull_request.head.sha || github.sha }}',
);
assert.equal(checkout.with['persist-credentials'], false);
const cache = pack.steps.find((step) =>
  step.uses?.startsWith('actions/cache@'),
);
assert.equal(cache.if, "github.event_name == 'pull_request'");
assert.ok(
  cache.with.key.includes('matrix.os') &&
    cache.with.key.includes('github.event.pull_request.head.sha'),
);
const builds = pack.steps.filter(
  (step) => step['working-directory'] === checkout.with.path,
);
assert.equal(builds.length, 2);
assert.equal(builds[0].env.DEVELOPER_DIR, desktop.env.DEVELOPER_DIR);
assert.ok(builds[0].run.includes(platforms.macos.file));
assert.match(
  builds[0].run,
  /!= release[\s\S]+codesign --force --sign -[\s\S]+codesign --verify --deep --strict[\s\S]+ditto -c -k --keepParent/,
);
const restore = pack.steps.find((step) => step.run?.includes('ditto -x -k'));
assert.equal(restore.if, "matrix.os == 'macos'");
assert.match(builds[0].run, /codesign --verify[\s\S]+hdiutil create/);
assert.ok(restore.run.includes(platforms.macos.file));
assert.match(
  restore.run,
  /hdiutil attach -readonly -nobrowse[\s\S]+hdiutil detach/,
);
assert.equal(prepare.outputs.direct, '${{ steps.plan.outputs.direct }}');
const directUpload = pack.steps.at(-2);
assert.equal(directUpload.if, "needs.prepare.outputs.direct == 'true'");
assert.match(directUpload.uses, /^actions\/upload-artifact@[a-f0-9]{40}$/);
assert.equal(directUpload.with.archive, false);
assert.equal(directUpload.with.path, 'packages/${{ matrix.file }}');
assert.equal(directUpload.with.name, '${{ matrix.file }}');
assert.equal(directUpload.with['retention-days'], 7);
assert.equal(directUpload.with['if-no-files-found'], 'error');
assert.equal(publish.if, "needs.prepare.outputs.direct == 'false'");
assert.equal(pack.steps.at(-1).if, publish.if);
assert.equal(
  pack.steps.at(-1).with.name,
  'package-${{ github.run_attempt }}-${{ matrix.os }}',
);
assert.equal(
  publish.steps[0].with.pattern,
  'package-${{ github.run_attempt }}-*',
);
assert.equal(
  publish.steps[1].env.MATRIX,
  '${{ needs.prepare.outputs.matrix }}',
);
assert.ok(publish.steps[1].run.includes('test -s "packages/$file"'));
assert.match(restore.run, /-verify_arch arm64/);
assert.match(
  restore.run,
  /ditto -x -k[\s\S]+!= release[\s\S]+_CodeSignature\/CodeResources[\s\S]+codesign --verify --deep --strict/,
);
assert.ok(pack.steps.indexOf(restore) > pack.steps.indexOf(builds[0]));
assert.ok(
  pack.steps.indexOf(restore) <
    pack.steps.findIndex((step) =>
      step.uses?.startsWith('actions/upload-artifact@'),
    ),
);
assert.match(builds[1].run, /tauri -- build --ci --no-bundle/);
assert.match(builds[1].run, /diffs.exe/);
assert.ok(builds[1].run.includes(platforms.windows.file));
const upload = publish.steps.at(-1);
assert.ok(upload.with.name.includes(policy.preview.artifact));
assert.equal(upload.with['retention-days'], 7);
assert.equal(upload.with['if-no-files-found'], 'error');
assert.ok(docs.includes(policy.preview.artifact));
assert.ok(docs.includes('Diffs.app'));
const signal = parse(read('.github/workflows/preview-signal.yml'));
const labelFlow = parse(read('.github/workflows/preview-labels.yml'));
assert.deepEqual(signal.on, { pull_request: { types: ['labeled'] } });
assert.deepEqual(signal.permissions, {});
assert.equal(signal.jobs.signal.name, '플랫폼 라벨 확인');
assert.match(labelFlow.jobs.hold.steps[0].run, /labels.*=preview/);
assert.equal(labelFlow.jobs.hold.permissions.issues, 'write');
assert.equal(labelFlow.jobs.request.permissions.issues, 'read');
assert.equal(labelFlow.jobs.request.needs, 'hold');
assert.deepEqual(labelFlow.on, {
  issues: { types: ['labeled'] },
  workflow_run: { workflows: [signal.name], types: ['completed'] },
});
assert.equal(planner.name, plannerName);
assert.equal(pack.name, packageName + ' (${{ matrix.os }})');
for (const name of [signal.name, plannerName, packageName]) {
  assert.ok(docs.includes(name));
}
const request = labelFlow.jobs.request;
assert.match(
  request.if,
  /workflow_run.head_repository.full_name == github.repository/,
);
assert.match(request.if, /workflow_run.event == 'pull_request'/);
assert.match(request.if, /github.event.repository.default_branch/);
assert.equal(request.steps[0].with.ref, '${{ github.sha }}');
assert.equal(request.steps[0].with['persist-credentials'], false);
assert.equal(request.steps[1].run, 'node .github/scripts/preview-request.mjs');
assert.ok(request['timeout-minutes'] > 0);
const guide = read('docs/ai-development.md');
const pins = new Set();
const stages = {
  'ai-development.yml': {
    develop: 'v3-issue',
    complete: 'v3-merge',
    followup: 'v3-followup',
  },
  'ai-reconcile.yml': { reconcile: 'v3-reconcile' },
  'ai-compatibility.yml': { compatibility: 'check' },
};
for (const file of [
  'ai-development.yml',
  'ai-reconcile.yml',
  'ai-compatibility.yml',
]) {
  const caller = parse(read('.github/workflows/' + file));
  assert.ok(guide.includes('| `' + file + '` | ' + caller.name + ' |'));
  assert.deepEqual(
    Object.keys(caller.jobs).sort(),
    Object.keys(stages[file]).sort(),
  );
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
      assert.deepEqual(caller.permissions, {});
      assert.deepEqual(caller.concurrency, {
        group: 'ai-issue-${{ github.event.issue.number || inputs.issue }}',
        queue: 'max',
      });
      assert.deepEqual(job.outputs, {
        ready: '${{ steps.develop.outputs.ready }}',
      });
      const inputs = caller.on.workflow_dispatch.inputs;
      assert.equal(inputs.resume.default, false);
      assert.equal(inputs.confirm_sequence, undefined);
      for (const key of [
        'development_note',
        'review_head',
        'manual_ci_attempt',
        'checkpoint',
        'manual_development_attempt',
        'abandon_reservation',
      ]) {
        assert.equal(inputs[key].type, 'string', key);
        assert.ok(!inputs[key].required, key);
      }
    }
    if (id === 'followup') {
      assert.equal(job.needs, 'complete');
      assert.equal(job.concurrency, undefined);
      assert.equal(
        job.if,
        "!cancelled() && (needs.complete.result == 'success' || needs.complete.result == 'failure')",
      );
    }
    if (id === 'complete') {
      assert.equal(job.needs, 'develop');
      assert.equal(job.if, "needs.develop.outputs.ready == 'true'");
      assert.equal(
        job.concurrency.group,
        'ai-merge-${{ github.event.repository.default_branch }}',
      );
      assert.equal(job.concurrency.queue, 'max');
    }
    if (id === 'reconcile') {
      assert.equal(caller.concurrency, undefined);
      assert.deepEqual(job.concurrency, {
        group: 'ai-reconcile',
        'cancel-in-progress': false,
      });
      assert.deepEqual(caller.on.issues, {
        types: ['closed', 'reopened', 'edited', 'unlabeled'],
      });
      assert.equal(caller.on.schedule, undefined);
      assert.equal(caller.on.pull_request_target, undefined);
      assert.deepEqual(caller.on.push, { branches: [policy.base] });
      assert.ok('workflow_dispatch' in caller.on);
      assert.ok(workflow.name && docs.includes('`' + workflow.name + '`'));
      assert.deepEqual(caller.on.workflow_run, {
        workflows: [
          workflow.name,
          parse(read('.github/workflows/ai-development.yml')).name,
        ],
        types: ['completed'],
      });
      // This privileged job may only use the event as a wake-up signal.
      assert.equal(
        job.if.replace(/\s+/g, ' ').trim(),
        "github.ref == format('refs/heads/{0}', github.event.repository.default_branch) && " +
          'github.ref_protected && ' +
          "(github.event_name != 'issues' || github.event.action != 'unlabeled' || github.event.label.name == 'ai:stop') && " +
          "(github.event_name != 'push' || github.event.deleted == false) && " +
          "(github.event_name != 'workflow_run' || " +
          '(github.event.workflow_run.head_repository.full_name == github.repository && ' +
          "((github.event.workflow_run.event == 'pull_request' && " +
          "startsWith(github.event.workflow_run.head_branch, 'ai/issue-')) || " +
          '(github.event.workflow_run.head_branch == github.event.repository.default_branch && ' +
          "(github.event.workflow_run.conclusion == 'success' || " +
          "github.event.workflow_run.conclusion == 'failure')))))",
      );
      assert.deepEqual(caller.permissions, {});
      assert.deepEqual(job.permissions, {
        actions: 'write',
        issues: 'write',
        'pull-requests': 'read',
        contents: 'read',
        deployments: 'read',
      });
      assert.deepEqual(job.steps, [action]);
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
    assert.deepEqual(action.with, { stage: stages[file][id] });
    const expectedEnv = { GH_TOKEN: '${{ github.token }}' };
    if (id !== 'compatibility') {
      expectedEnv.AI_STATE_KEY = '${{ secrets.AI_STATE_KEY }}';
    }
    if (file === 'ai-development.yml') {
      assert.deepEqual(job.permissions, {
        contents: 'read',
        issues: 'write',
        'pull-requests': 'read',
        actions: 'read',
        deployments: 'read',
      });
      expectedEnv.AI_GITHUB_TOKEN = '${{ secrets.AI_GITHUB_TOKEN }}';
    }
    if (id === 'develop' || id === 'followup') {
      Object.assign(expectedEnv, {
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
