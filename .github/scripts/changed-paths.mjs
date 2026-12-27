import { execFileSync } from 'node:child_process';

const full = { ui: true, rust: true };

function kind(path) {
  if (/^(?:README|AGENTS|docs\/[\w-]+)\.md$/.test(path)) return 'docs';
  if (
    /^src\/(?:[\w-]+\/)*[\w.-]+\.(?:tsx?|css)$/.test(path) ||
    /^tests\/(?:browser|browser-helpers|copy|drop-pairs|folder|folder-filter|folder-path|folder-refresh|folder-rows|image|precision|shortcuts|text)\.mjs$/.test(
      path,
    )
  )
    return 'ui';
  if (/^src-tauri\/(?:src|tests)\/(?:[\w-]+\/)*[\w-]+\.rs$/.test(path))
    return 'rust';
  return 'unknown';
}

function git(...args) {
  // An oversized diff throws instead of returning a partial path list.
  return execFileSync('git', args, {
    encoding: 'utf8',
    maxBuffer: 1024 * 1024,
    timeout: 15000,
  });
}

export function checksFor(eventName, event, run = git) {
  if (eventName !== 'pull_request') return full;
  const pr = event.pull_request;
  const parents = [pr?.base?.sha, pr?.head?.sha];
  if (!parents.every((sha) => /^[0-9a-f]{40}$/.test(sha))) return full;
  try {
    // Compare exactly the tree being checked. No rename detection means that
    // moving a file between scopes always includes both its old and new path.
    if (run('show', '-s', '--format=%P', 'HEAD').trim() !== parents.join(' '))
      return full;
    const names = run(
      'diff',
      '--name-only',
      '--no-renames',
      '-z',
      'HEAD^1',
      'HEAD',
      '--',
    );
    if (!names.endsWith('\0')) return full;
    const kinds = new Set(names.slice(0, -1).split('\0').map(kind));
    if (kinds.size !== 1 || kinds.has('unknown')) return full;
    return { ui: kinds.has('ui'), rust: kinds.has('rust') };
  } catch {
    console.warn('변경 경로를 확인할 수 없어 전체 검사를 실행합니다.');
    return full;
  }
}
