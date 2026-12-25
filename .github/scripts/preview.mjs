import { appendFileSync, readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

export const platforms = {
  windows: { runner: 'windows-2025', file: 'Diffs-win-x64.exe' },
  macos: { runner: 'xcode-27', file: 'Diffs-mac-arm64.dmg' },
};

export const aiBranch = /^ai\/issue-([1-9]\d*)$/;

export function delivery(event, selected) {
  // The automated review flow locates one artifact by its fixed name.
  const pr = event.pull_request;
  const direct =
    !event.release &&
    !aiBranch.test(pr?.head.ref ?? '') &&
    selected.length === 1;
  const matrix = selected.map((os) => ({
    os,
    ...platforms[os],
    ...(event.release && os === 'macos' ? { file: 'Diffs-mac-arm64.zip' } : {}),
  }));
  return { matrix, direct };
}

// Keep runner labels, file names and delivery policy out of caller inputs.
export function packagePlan(event, platform) {
  if (platform !== 'both' && !Object.hasOwn(platforms, platform))
    throw Error('지원하지 않는 플랫폼입니다.');
  if (event.release && (event.release.prerelease || platform !== 'both'))
    throw Error('정식 릴리스에는 두 플랫폼이 모두 필요합니다.');
  return delivery(
    event,
    platform === 'both' ? Object.keys(platforms) : [platform],
  );
}

export function targets(labels) {
  const selected = Object.keys(platforms).filter((os) =>
    labels.includes('preview:' + os),
  );
  return selected.length
    ? selected
    : labels.includes('preview')
      ? Object.keys(platforms)
      : [];
}

// This read-only check avoids spending runner time on an unreviewed AI revision.
// Only the common engine validates the signature and authorizes a merge.
export function approvedCandidate(comments, issue, pr) {
  const marker = '<!-- diffs-ai-state:';
  const records = comments.filter(
    (c) => c.user?.login === 'github-actions[bot]' && c.body?.includes(marker),
  );
  if (records.length !== 1 || records[0].body.split(marker).length !== 2)
    return false;
  const encoded = /<!-- diffs-ai-state:([A-Za-z0-9+/=]+) -->/.exec(
    records[0].body,
  )?.[1];
  if (!encoded) return false;
  const { engine } = JSON.parse(Buffer.from(encoded, 'base64').toString());
  if (engine?.version !== 3 || !engine.request || !engine.evidence)
    return false;
  const { request, evidence } = engine;
  return (
    request.repo === pr.base.repo.full_name &&
    request.issue === issue &&
    evidence.pullNumber === pr.number &&
    evidence.head === pr.head.sha &&
    evidence.base === pr.base.sha &&
    evidence.validated === evidence.base + ':' + evidence.head &&
    evidence.reviewed === evidence.validated
  );
}

async function commentsFor(api, id) {
  const comments = [];
  for (let page = 1; ; page++) {
    const batch = await api(`/issues/${id}/comments?per_page=100&page=${page}`);
    comments.push(...batch);
    if (batch.length < 100) return comments;
  }
}

// The engine can publish a repair before recording its independent review.
// Reruns also retain the original event payload, including stale labels.
export async function plan(event, api, { retries = 20, wait = delay } = {}) {
  if (event.release?.published_at && !event.release.prerelease)
    return Object.keys(platforms);
  const pr = event.pull_request;
  if (!pr || pr.draft || pr.head.repo?.full_name !== event.repository.full_name)
    return [];
  const ai = aiBranch.exec(pr.head.ref);
  for (let attempt = 0; ; attempt++) {
    const current = await api('/pulls/' + pr.number);
    if (
      current.state !== 'open' ||
      current.draft ||
      current.head.sha !== pr.head.sha ||
      current.base.sha !== pr.base.sha ||
      current.head.ref !== pr.head.ref ||
      current.base.ref !== pr.base.ref ||
      current.head.repo?.full_name !== event.repository.full_name
    )
      return [];
    const labels = current.labels.map((l) => l.name);
    if (!ai) return targets(labels);
    const id = Number(ai[1]);
    const issue = await api('/issues/' + id);
    if (issue.state !== 'open' || issue.pull_request) return [];
    const names = issue.labels.map((l) => l.name);
    if (names.includes('ai:stop')) return [];
    const selected = targets([...labels, ...names]);
    if (!selected.length) return [];
    if (approvedCandidate(await commentsFor(api, id), id, pr)) return selected;
    if (attempt >= retries) {
      throw Error(
        '현재 커밋의 검증과 독립 리뷰를 확인하지 못했습니다. 리뷰 승인 후 해당 HEAD의 필수 검사 전체를 다시 실행하세요.',
      );
    }
    await wait(30000);
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const api = async (path) => {
    const response = await fetch(
      process.env.GITHUB_API_URL +
        '/repos/' +
        process.env.GITHUB_REPOSITORY +
        path,
      {
        headers: { Authorization: 'Bearer ' + process.env.GH_TOKEN },
        redirect: 'error',
        signal: AbortSignal.timeout(15000),
      },
    );
    if (!response.ok) throw Error('GitHub 조회 실패 ' + response.status);
    return response.json();
  };
  if (process.argv[2] === '--package') {
    const { matrix, direct } = packagePlan(event, process.env.PLATFORM);
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      'matrix=' + JSON.stringify(matrix) + '\ndirect=' + direct + '\n',
    );
  } else {
    const selected = await plan(event, api);
    const platform = selected.length === 2 ? 'both' : (selected[0] ?? '');
    appendFileSync(process.env.GITHUB_OUTPUT, 'platform=' + platform + '\n');
  }
}
