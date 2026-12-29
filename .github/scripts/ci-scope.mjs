import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { checksFor } from './changed-paths.mjs';
const aiBranch = /^ai\/issue-([1-9]\d*)$/;

export function isAiDraft(eventName, event) {
  const pr = event.pull_request;
  return (
    eventName === 'pull_request' &&
    ['opened', 'synchronize', 'reopened'].includes(event.action) &&
    pr?.draft === true &&
    !!event.repository?.full_name &&
    pr.head?.repo?.full_name === event.repository.full_name &&
    aiBranch.test(pr.head.ref)
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const draft = isAiDraft(process.env.GITHUB_EVENT_NAME, event);
  const { ui, rust } = checksFor(process.env.GITHUB_EVENT_NAME, event);
  console.log('앱 검사 대상', { ui, rust });
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    `draft=${draft}\nui=${ui}\nrust=${rust}\n`,
  );
}
