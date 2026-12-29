import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const platforms = {
  windows: { runner: 'windows-2025', file: 'Diffs-win-x64.exe' },
  macos: { runner: 'xcode-27', file: 'Diffs-mac-arm64.dmg' },
};

function delivery(event, selected) {
  const direct = !event.release && selected.length === 1;
  const matrix = selected.map((os) => ({
    os,
    ...platforms[os],
    ...(event.release && os === 'macos' ? { file: 'Diffs-mac-arm64.zip' } : {}),
  }));
  return { matrix, direct };
}

// Keep runner labels, file names and delivery policy out of caller inputs.
export function packagePlan(eventName, event, platform) {
  const manual = eventName === 'workflow_dispatch';
  const release =
    eventName === 'release' && event.action === 'published' && event.release;
  if (!manual && !release)
    throw Error('수동 프리뷰와 정식 릴리스만 지원합니다.');

  if (platform !== 'both' && !Object.hasOwn(platforms, platform))
    throw Error('지원하지 않는 플랫폼입니다.');
  if (event.release && (event.release.prerelease || platform !== 'both'))
    throw Error('정식 릴리스에는 두 플랫폼이 모두 필요합니다.');
  return delivery(
    event,
    platform === 'both' ? Object.keys(platforms) : [platform],
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const { matrix, direct } = packagePlan(
    process.env.GITHUB_EVENT_NAME,
    event,
    process.env.PLATFORM,
  );
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    'matrix=' + JSON.stringify(matrix) + '\ndirect=' + direct + '\n',
  );
}
