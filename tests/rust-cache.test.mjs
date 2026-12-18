import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parse } from 'yaml';

const yaml = (file) => parse(readFileSync(file, 'utf8'));
const action = './.github/actions/rust-check-cache';
const [key, registry, build] = yaml(action + '/action.yml').runs.steps;

test('도구 체인, SDK, 아키텍처와 빌드 입력 변경은 Rust 캐시 키를 갱신한다', () => {
  assert.match(key.env.LOCK, /src-tauri\/Cargo\.lock/);
  assert.match(key.env.CONFIG, /src-tauri\/Cargo\.toml/);
  const compute = (overrides = {}) =>
    execFileSync(
      'bash',
      [
        '-c',
        `rustc() { echo "$RUST"; }
         cargo() { echo "$CARGO"; }
         xcodebuild() { echo "$XCODE"; }
         xcrun() { echo "$SDK"; }
         GITHUB_OUTPUT=$(mktemp)
         trap 'rm -f "$GITHUB_OUTPUT"' EXIT
         ${key.run}
         cat "$GITHUB_OUTPUT"`,
      ],
      {
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH,
          RUNNER_OS: 'macOS',
          RUNNER_ARCH: 'ARM64',
          LOCK: 'lock',
          CONFIG: 'config',
          RUST: '1',
          CARGO: '2',
          XCODE: '3',
          SDK: '4',
          ...overrides,
        },
      },
    );
  const baseline = compute();
  assert.match(baseline, /^key=rust-pr-v1-macOS-ARM64-/);
  for (const field of [
    'RUNNER_OS',
    'RUNNER_ARCH',
    'RUST',
    'CARGO',
    'XCODE',
    'SDK',
    'RUSTFLAGS',
    'LOCK',
    'CONFIG',
  ])
    assert.notEqual(compute({ [field]: 'changed' }), baseline, field);
  assert.throws(() => compute({ LOCK: '' }));
});

test('공개 레지스트리와 검사 의존성만 별도 키로 정확히 복원한다', () => {
  for (const cache of [registry, build]) {
    assert.match(cache.uses, /^actions\/cache@[0-9a-f]{40}$/);
    assert.equal(cache['continue-on-error'], true);
    assert.equal(cache.with['restore-keys'], undefined);
    assert.match(cache.with.key, /steps\.key\.outputs\.key/);
  }
  assert.notEqual(registry.with.key, build.with.key);
  assert.deepEqual(registry.with.path.trim().split('\n'), [
    '~/.cargo/registry/index/index.crates.io-*',
    '~/.cargo/registry/cache/index.crates.io-*',
  ]);
  assert.deepEqual(build.with.path.trim().split('\n'), [
    'src-tauri/target/debug/build',
    '!src-tauri/target/debug/build/diffs',
    '!src-tauri/target/debug/build/diffs-*',
  ]);
});

test('같은 저장소의 Rust 검사 PR에서 포맷 성공 후에만 캐시를 사용한다', () => {
  const steps = yaml('.github/workflows/ci.yml').jobs.desktop.steps;
  const index = steps.findIndex((s) => s.uses === action);
  const fmt = steps.findIndex((s) => s.run?.includes('cargo fmt'));
  assert.ok(
    fmt >= 0 &&
      fmt < index &&
      index < steps.findIndex((s) => s.run?.includes('cargo fetch')),
  );
  const step = steps[index];
  assert.equal(step['continue-on-error'], true);
  assert.match(step.if, /github\.event_name == 'pull_request'/);
  assert.match(
    step.if,
    /github\.event\.pull_request\.head\.repo\.full_name == github\.repository/,
  );
  assert.match(step.if, /needs\.scope\.outputs\.rust != 'false'/);
});
