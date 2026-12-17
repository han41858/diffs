import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const platforms = {
  windows: { runner: 'windows-2025', file: 'Diffs-Windows-x64.exe' },
  macos: { runner: 'xcode-27', file: 'Diffs-macOS-Apple-Silicon.zip' },
};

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
  const records = comments.filter(
    (c) =>
      c.user?.login === 'github-actions[bot]' &&
      c.body?.includes('<!-- diffs-ai-state:'),
  );
  if (records.length !== 1) return false;
  const encoded = /<!-- diffs-ai-state:([A-Za-z0-9+/=]+) -->/.exec(
    records[0].body,
  )?.[1];
  if (!encoded) return false;
  const { engine: s } = JSON.parse(Buffer.from(encoded, 'base64').toString());
  return (
    s?.repo === pr.base.repo.full_name &&
    s.issue === issue &&
    s.pullNumber === pr.number &&
    s.head === pr.head.sha &&
    s.base === pr.base.sha &&
    s.validated === s.base + ':' + s.head &&
    s.reviewed === s.validated
  );
}

export async function plan(event, api) {
  if (event.release?.published_at && !event.release.prerelease)
    return Object.keys(platforms);
  const pr = event.pull_request;
  if (!pr || pr.draft || pr.head.repo?.full_name !== event.repository.full_name)
    return [];
  const labels = pr.labels.map((l) => l.name);
  const ai = /^ai\/issue-([1-9]\d*)$/.exec(pr.head.ref);
  if (ai) {
    const id = Number(ai[1]);
    const issue = await api('/issues/' + id);
    if (issue.state !== 'open' || issue.pull_request) return [];
    const names = issue.labels.map((l) => l.name);
    if (names.includes('ai:stop')) return [];
    labels.push(...names);
    if (targets(labels).length) {
      const comments = [];
      for (let page = 1; ; page++) {
        const batch = await api(
          `/issues/${id}/comments?per_page=100&page=${page}`,
        );
        comments.push(...batch);
        if (batch.length < 100) break;
      }
      if (!approvedCandidate(comments, id, pr)) return [];
    }
  }
  return targets(labels);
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
      },
    );
    if (!response.ok) throw Error('GitHub 조회 실패 ' + response.status);
    return response.json();
  };
  const selected = await plan(event, api);
  const matrix = selected.map((os) => ({ os, ...platforms[os] }));
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    'matrix=' + JSON.stringify(matrix) + '\n',
  );
}
