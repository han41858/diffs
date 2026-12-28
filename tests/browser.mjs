import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { testCopy } from './copy.mjs';
import { testNativeDrops } from './native-drop.mjs';
import { url } from './browser-helpers.mjs';
import { testRecentStorage, testFolderPathChanges } from './folder-path.mjs';
import { testFolderRefresh } from './folder-refresh.mjs';
import {
  testFolderRowIdentity,
  testFileTypeIcons,
  testProjectionWork,
  testComparisonRowWork,
} from './folder-rows.mjs';
import { testProgressiveComparison, testVerdictWork } from './precision.mjs';
import { testFolder } from './folder.mjs';

// Report only the test location, never fixture content or user paths.
if (process.env.GITHUB_ACTIONS === 'true') {
  process.on('uncaughtExceptionMonitor', (error) => {
    const location = error.stack?.match(/\/tests\/([\w-]+\.mjs):(\d+):\d+/);
    if (location) {
      const [, file, line] = location;
      console.error(
        `::error file=tests/${file},line=${line}::브라우저 비교 검증 실패 (${file}:${line})`,
      );
    }
  });
}

await testProjectionWork();
await testVerdictWork();

const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM || '/usr/bin/chromium',
});
const dir = await mkdtemp(join(tmpdir(), 'diffs-'));
try {
  await testNativeDrops(browser);
  await testCopy(browser, url);
  await testRecentStorage(browser);
  await testFolderPathChanges(browser);
  await testFolderRefresh(browser);
  await testFolderRowIdentity(browser);
  await testComparisonRowWork(browser);
  await testProgressiveComparison(browser);
  await testFileTypeIcons(browser);
  await testFolder(browser, dir);
} finally {
  await browser.close();
  await rm(dir, { recursive: true, force: true });
}
