import assert from 'node:assert/strict';

export const url = process.env.TEST_URL || 'http://localhost:5173';

export const globButton = (page, label) =>
  page.getByRole('button', { name: label, exact: true });
export const globEditor = (page, label) =>
  page.getByRole('textbox', { name: `${label} 패턴`, exact: true });

export const waitForFilter = (page) =>
  page.locator('.folder .list[aria-busy="false"]').waitFor();

export async function setGlob(page, label, value) {
  await globButton(page, label).click();
  await globEditor(page, label).fill(value);
  await page.keyboard.press('Escape');
  await waitForFilter(page);
}

export async function assertGlob(page, label, value) {
  await globButton(page, label).click();
  assert.equal(await globEditor(page, label).inputValue(), value);
  await page.keyboard.press('Escape');
}

export const statusIcon = (owner) => owner.locator('svg.status-icon');
export const rowStatus = (row) => row.locator('.comparison-status');

export async function assertStatusIcon(owner) {
  const icon = statusIcon(owner);
  assert.equal(await icon.count(), 1);
  assert.equal(await icon.getAttribute('aria-hidden'), 'true');
  assert.equal(await icon.getAttribute('focusable'), 'false');
  assert.deepEqual(
    await icon.evaluate((el) => {
      const { width, height } = el.getBoundingClientRect();
      const { color, stroke, strokeWidth } = getComputedStyle(el);
      return [width, height, stroke === color, strokeWidth];
    }),
    [16, 16, true, '1.5px'],
  );
}

export async function assertRowStatus(row, name) {
  const mark = rowStatus(row);
  assert.equal(await mark.getAttribute('role'), 'img');
  const label = await mark.getAttribute('aria-label');
  if (typeof name === 'string') assert.equal(label, name);
  else assert.match(label, name);
  assert.equal(await mark.getAttribute('title'), label);
  await assertStatusIcon(mark);
}
