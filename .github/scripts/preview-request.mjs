import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { targets, delivery } from './preview.mjs';

const labels = (item) => item.labels.map(({ name }) => name);
export const plannerName = '데스크톱 빌드 대상 확인';
export const packageName = '데스크톱 패키지';

async function attemptJobs(api, run) {
  const jobs = [];
  for (let page = 1; ; page++) {
    const batch = await api(
      '/actions/runs/' +
        run.id +
        '/attempts/' +
        run.run_attempt +
        '/jobs?per_page=100&page=' +
        page,
    );
    jobs.push(...batch.jobs);
    if (batch.jobs.length < 100) return jobs;
  }
}

export async function request(event, api, wait = delay) {
  const { full_name: repo, default_branch: base } = event.repository;
  const signal = event.workflow_run;
  const branch = signal?.head_branch ?? 'ai/issue-' + event.issue.number;
  const issue = /^ai\/issue-([1-9]\d*)$/.exec(branch)?.[1];

  // A skipped signal job can still produce a successful workflow run.
  if (
    signal &&
    !(await attemptJobs(api, signal)).some(
      (job) => job.name === '플랫폼 라벨 확인' && job.conclusion === 'success',
    )
  )
    return;

  const pulls = await api(
    '/pulls?' +
      new URLSearchParams({
        state: 'open',
        base,
        head: repo.split('/')[0] + ':' + branch,
      }),
  );
  if (pulls.length !== 1) return;
  const [pr] = pulls;
  if (
    pr.state !== 'open' ||
    pr.draft ||
    pr.base.ref !== base ||
    pr.head.repo?.full_name !== repo ||
    pr.head.ref !== branch ||
    (signal &&
      (signal.head_repository?.full_name !== repo ||
        signal.head_sha !== pr.head.sha ||
        (signal.pull_requests?.length &&
          !signal.pull_requests.some((p) => p.number === pr.number))))
  )
    return;

  const query = new URLSearchParams({
    event: 'pull_request',
    branch,
    head_sha: pr.head.sha,
  });
  // Only wait when a label changed after planning started. Earlier requests
  // are picked up by the live label read in preview.mjs.
  for (let attempt = 0; attempt < 120; attempt++) {
    const { workflow_runs } = await api(
      '/actions/workflows/ci.yml/runs?' + query,
    );
    const run = workflow_runs
      .filter(
        (r) =>
          r.head_repository?.full_name === repo &&
          r.head_sha === pr.head.sha &&
          r.head_branch === branch,
      )
      .sort((a, b) => b.id - a.id)[0];
    // A new run may not have its PR association yet. Never fall back to a
    // previous attempt for the same SHA when the latest run is ambiguous.
    if (
      !run?.pull_requests?.some((p) => p.number === pr.number) ||
      (run.status === 'completed' && run.conclusion !== 'success')
    )
      return;
    const jobs = await attemptJobs(api, run);
    const planner = jobs.find((j) => j.name === plannerName);
    if (!planner || planner.status === 'queued') return;
    const current = await api('/pulls/' + pr.number);
    if (
      current.state !== 'open' ||
      current.draft ||
      current.head.sha !== pr.head.sha ||
      current.head.ref !== branch ||
      current.base.ref !== base ||
      current.head.repo?.full_name !== repo
    )
      return;
    const active = labels(current);

    if (issue) {
      const source = await api('/issues/' + issue);
      if (
        source.state !== 'open' ||
        source.pull_request ||
        labels(source).includes('ai:stop')
      )
        return;
      active.push(...labels(source));
    }
    const selected = targets(active);
    if (!selected.length) return;
    const built = jobs.filter(
      (j) =>
        j.name
          .split(' / ')
          .at(-1)
          .startsWith(packageName + ' (') &&
        ['success', 'in_progress', 'queued'].includes(j.conclusion ?? j.status),
    );
    if (
      selected.length === built.length &&
      selected.every((os) =>
        built.some((j) => j.name.endsWith(packageName + ' (' + os + ')')),
      )
    ) {
      if (run.status !== 'completed') return;
      const { direct, matrix } = delivery({ pull_request: current }, selected);
      const name = direct ? matrix[0].file : 'diffs-desktop-preview';
      const { artifacts } = await api(
        '/actions/runs/' + run.id + '/artifacts?name=' + name,
      );
      if (
        artifacts.some(
          (a) =>
            a.name === name &&
            !a.expired &&
            Date.parse(a.created_at) >= Date.parse(planner.started_at),
        )
      )
        return;
    }
    if (run.status !== 'completed') {
      await wait(30000);
      continue;
    }
    if (planner.conclusion !== 'success')
      throw Error('프리뷰 대상 확인 단계를 점검하세요.');
    return api(
      issue
        ? '/actions/runs/' + run.id + '/rerun'
        : '/actions/jobs/' + planner.id + '/rerun',
      {},
    );
  }
  throw Error(
    '기존 검사가 끝나지 않았습니다. 완료 후 프리뷰 라벨을 다시 붙이세요.',
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  await request(event, async (path, body) => {
    const response = await fetch(
      process.env.GITHUB_API_URL +
        '/repos/' +
        process.env.GITHUB_REPOSITORY +
        path,
      {
        method: body ? 'POST' : 'GET',
        body: JSON.stringify(body),
        headers: {
          Authorization: 'Bearer ' + process.env.GH_TOKEN,
          'Content-Type': 'application/json',
        },
        redirect: 'error',
        signal: AbortSignal.timeout(15000),
      },
    );
    if (!response.ok)
      throw Error('GitHub 프리뷰 요청 처리 실패 ' + response.status);
    if (!body) return response.json();
  });
}
