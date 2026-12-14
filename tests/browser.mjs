import { chromium } from 'playwright-core';
import { mkdtemp, writeFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM || '/usr/bin/chromium',
});
const dir = await mkdtemp(join(tmpdir(), 'diffs-'));
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', (e) => {
    console.error(e);
    errors.push(e);
  });
  await page.goto(process.env.TEST_URL || 'http://localhost:5173');
  for (const side of ['a', 'b']) {
    await mkdir(join(dir, side, 'dist'), { recursive: true });
    await writeFile(join(dir, side, 'dist/out.ts'), side);
    await writeFile(join(dir, side, side), 'only');
    await writeFile(join(dir, side, 'binary'), Buffer.from([0, 42]));
    await writeFile(
      join(dir, side, 'config.ts'),
      '한글\n\n  timeout: ' +
        (side === 'a' ? '30' : '60') +
        '\n동일\n동일\n동일\n끝 ' +
        side,
    );
  }
  async function choose(index, path, folder = true) {
    const event = page.waitForEvent('filechooser');
    await page
      .locator('.zone')
      .nth(index)
      .getByRole('button', { name: folder ? /폴더/ : /파일/ })
      .click();
    await (await event).setFiles(join(dir, path));
  }
  await choose(0, 'a');
  await choose(1, 'b/binary', false);
  await page.getByText(/파일끼리/).waitFor();
  await choose(1, 'b');
  await page.locator('button.same').dblclick();
  await page.getByText(/바이너리/).waitFor();
  assert.equal(await page.locator('button.row').count(), 5);
  await page.locator('select').selectOption('diff');
  await page.getByPlaceholder(/Include/).fill('[');
  await page.getByText(/잘못된 glob/).waitFor();
  await page.getByPlaceholder(/Include/).fill('**/*.ts');
  await page.getByPlaceholder(/Exclude/).fill('**/dist/**');
  const row = page.locator('button.row');
  assert.equal(await row.count(), 1);
  await row.click();
  await row.press('Enter');
  await page.getByText('1 / 2', { exact: true }).waitFor();
  await page.locator('.char-insert').first().waitFor();
  await page.getByText(/다음/).click();
  await page.getByText('2 / 2', { exact: true }).waitFor();
  await page.getByText(/이전/).click();
  await page.getByText('1 / 2', { exact: true }).waitFor();
  await page.getByText('폴더 목록').click();
  assert.equal(await row.getAttribute('aria-pressed'), 'true');
  await page.getByText('새 비교').click();
  await choose(0, 'a/config.ts', false);
  await choose(1, 'b/config.ts', false);
  await page.getByText('1 / 2', { exact: true }).waitFor();
  assert.deepEqual(errors, []);
  console.log('Folder and text comparison smoke test passed');
} finally {
  await browser.close();
  await rm(dir, { recursive: true, force: true });
}
