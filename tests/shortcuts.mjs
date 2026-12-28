import assert from 'node:assert/strict';
import {
  globButton,
  globEditor,
  waitForFilter,
  setGlob,
} from './browser-helpers.mjs';

export async function testVisibleSelectAll(page, list, platform) {
  const mac = platform === 'MacIntel';
  const modifier = mac ? 'Meta' : 'Control';
  const selectAll = `${modifier}+a`;
  const row = (path) => list.locator(`[data-row-path="${path}"]`);
  const cell = (path, side) => row(path).locator(`button.${side}`);
  const capacity = page.locator('.folder-capacity').getByRole('status');
  const clear = page.getByRole('button', { name: '복사 선택 해제' });

  await row('src').focus();
  const primary = mac ? { metaKey: true } : { ctrlKey: true };
  assert.equal(await dispatchFolderKey(page, { ...primary, key: 'a' }), true);
  await page.keyboard.press(selectAll);
  assert.equal(await capacity.textContent(), '선택 0개 · 0 B');
  await row('src').locator('[data-folder-toggle]').first().click();
  await row('docs').locator('[data-folder-toggle]').first().click();
  await cell('docs/guide.md', 'left').click();
  await cell('src/n.md', 'left').click({ modifiers: [modifier] });
  await setGlob(page, 'Include', 'src/**/*.ts\n**/*.md\nsrc/empty');

  await globButton(page, 'Exclude').click();
  const editor = globEditor(page, 'Exclude');
  const exclude = '**/n.md\n**/tmp/**';
  await editor.fill(exclude);
  assert.equal(
    await editor.evaluate((element, mac) => {
      element.setSelectionRange(0, 0);
      return element.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'a',
          bubbles: true,
          cancelable: true,
          metaKey: mac,
          ctrlKey: !mac,
        }),
      );
    }, mac),
    true,
  );
  // The real text-editing shortcut follows Chromium's host, not navigator.platform.
  await page.keyboard.press('ControlOrMeta+a');
  assert.deepEqual(
    await editor.evaluate((element) => [
      element.selectionStart,
      element.selectionEnd,
    ]),
    [0, exclude.length],
  );
  assert.equal(await capacity.textContent(), '선택 2개 · 6 B');
  await page.keyboard.press('Escape');
  await waitForFilter(page);
  await row('docs').locator('[data-folder-toggle]').first().click();
  assert.equal(await row('docs/guide.md').count(), 0);
  assert.equal(await row('src/n.md').count(), 0);
  assert.equal(await row('src/unreadable.ts').count(), 1);

  const right = cell('src/delete.ts', 'right');
  const commonPaths = [
    'src',
    'docs',
    'src/empty',
    'src/delete.ts',
    'src/m.ts',
    ...Array.from({ length: 40 }, (_, i) => `src/filler-${i}.ts`),
  ];
  const leftPaths = [...commonPaths, 'src/z.ts'];
  const rightPaths = [...commonPaths, 'src/only-right.ts'];
  async function assertPicked(side, paths) {
    const picked = await list
      .locator('[data-picked]')
      .evaluateAll((cells) =>
        cells.map((cell) => [
          cell.className,
          cell.closest('[data-row-path]').dataset.rowPath,
          getComputedStyle(cell).backgroundColor,
        ]),
      );
    const color = side === 'left' ? 'rgb(220, 234, 255)' : 'rgb(255, 233, 212)';
    assert.deepEqual(new Set(picked.map(([side]) => side)), new Set([side]));
    assert.deepEqual(new Set(picked.map(([, path]) => path)), new Set(paths));
    assert.deepEqual(
      new Set(picked.map(([, , background]) => background)),
      new Set([color]),
    );
    assert.equal(picked.length, paths.length);
  }
  const position = () =>
    list.evaluate((element) => [element.scrollTop, element.scrollLeft]);
  await right.focus();
  await list.evaluate((element) => element.scrollTo(20, 48));
  const before = await position();
  assert.ok(before[0] > 0);
  assert.equal(
    await row('src/filler-39.ts').evaluate(
      (element) =>
        element.getBoundingClientRect().top >=
        element.closest('.list').getBoundingClientRect().bottom,
    ),
    true,
  );
  assert.equal(
    await dispatchFolderKey(page, { ...primary, key: 'a', repeat: true }),
    false,
  );
  assert.equal(await capacity.textContent(), '선택 2개 · 6 B');
  await page.keyboard.press(selectAll);
  await assertPicked('left', leftPaths);
  assert.equal(await capacity.textContent(), '선택 46개 · 132 B');
  assert.equal(await row('docs').getAttribute('aria-expanded'), 'false');
  assert.equal(await row('docs/guide.md').count(), 0);
  await page.getByRole('button', { name: '오른쪽으로 복사' }).waitFor();
  assert.deepEqual(await position(), before);
  assert.equal(
    await right.evaluate((el) => el === document.activeElement),
    true,
  );

  const button = (name) => page.getByRole('button', { name, exact: true });
  const dialog = page.locator('dialog[open]');
  const targetPaths = [...leftPaths, 'docs/guide.md'].sort();
  for (const [action, bytes] of [
    ['복사', 134],
    ['이동', 126],
  ]) {
    await button(`오른쪽으로 ${action}`).click();
    await dialog
      .getByText(`${action}할 파일 42개 · 폴더 3개 · ${bytes} B`, {
        exact: true,
      })
      .waitFor();
    await dialog.getByText('현재 필터에 해당하는 항목만 포함합니다.').waitFor();
    const plan = await page.evaluate(() =>
      window.folderRefreshMock.plans.at(-1),
    );
    assert.deepEqual(plan.paths.slice().sort(), targetPaths);
    assert.equal(Boolean(plan.moving), action === '이동');
    await dialog.getByText('docs/guide.md', { exact: true }).waitFor();
    const overwrite = dialog.getByRole('checkbox', {
      name: 'src/m.ts 덮어쓰기',
    });
    assert.equal(await overwrite.isChecked(), false);
    assert.equal(await dispatchFolderKey(page, { ...primary, key: 'a' }), true);
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
  }
  await button('휴지통으로 이동').click();
  await dialog.getByText('파일 44개 · 폴더 3개', { exact: true }).waitFor();
  assert.deepEqual(
    (await dialog.locator('li bdi').allTextContents()).sort(),
    targetPaths,
  );
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await capacity.textContent(), '선택 46개 · 132 B');

  await clear.click();
  assert.equal(await capacity.textContent(), '선택 0개 · 0 B');
  await right.focus();
  await page.keyboard.press(selectAll);
  await assertPicked('right', rightPaths);
  assert.equal(await capacity.textContent(), '선택 46개 · 140 B');
  await button('왼쪽으로 이동').waitFor();

  await clear.click();
  await setGlob(page, 'Include', '');
  await setGlob(page, 'Exclude', '');
  await row('docs').locator('[data-folder-toggle]').first().click();
}

export function dispatchFolderKey(page, init) {
  return page.evaluate(
    (init) =>
      document.activeElement.dispatchEvent(
        new KeyboardEvent('keydown', {
          bubbles: true,
          cancelable: true,
          ...init,
        }),
      ),
    init,
  );
}

export async function assertDifferenceKey(
  page,
  direction,
  handled,
  extra = {},
) {
  const mac = await page.evaluate(() => navigator.platform.startsWith('Mac'));
  assert.equal(
    await dispatchFolderKey(page, {
      key: direction === 'previous' ? 'PageUp' : 'PageDown',
      metaKey: mac,
      ctrlKey: !mac,
      altKey: true,
      ...extra,
    }),
    !handled,
  );
}

export async function assertFolderReloadBlocked(page, mac) {
  const primary = mac ? { metaKey: true } : { ctrlKey: true };
  for (const event of [
    { ...primary, key: 'r' },
    { ...primary, key: 'R', shiftKey: true },
    { key: 'F5' },
    mac
      ? { ...primary, key: '®', code: 'KeyR', altKey: true }
      : { ...primary, key: 'F5' },
  ]) {
    assert.equal(await dispatchFolderKey(page, event), false);
  }
}

export async function testFolderCommandKeys(page, list, roots, platform) {
  const mac = platform === 'MacIntel';
  const modifier = mac ? 'Meta' : 'Control';
  const primary = mac ? { metaKey: true } : { ctrlKey: true };
  const button = (name) => page.getByRole('button', { name, exact: true });
  const cell = (path, side) =>
    list.locator(`[data-row-path="${path}"] button.${side}`);
  const left = cell('src/m.ts', 'left');
  const right = cell('src/m.ts', 'right');
  const plans = () => page.evaluate(() => window.folderRefreshMock.plans);
  const scanCount = () =>
    page.evaluate(() => window.folderRefreshMock.calls.length);
  const initialScans = await scanCount();
  const initialTrashPlans = await page.evaluate(
    () =>
      window.folderRefreshMock.commands.filter((cmd) => cmd === 'prepare_trash')
        .length,
  );
  const refreshLabel = mac ? '⌘⌥R' : 'F5';
  const trashLabel = mac ? '⌘⌫' : 'Delete';
  assert.equal(
    await button('새로 고침').getAttribute('title'),
    `새로 고침 (${refreshLabel})`,
  );
  await left.focus();
  const oldPlans = (await plans()).length;
  assert.equal(await dispatchFolderKey(page, { ...primary, key: 'r' }), false);
  assert.equal((await plans()).length, oldPlans);
  assert.equal(await scanCount(), initialScans);

  await left.click();
  for (const event of [
    { ...primary, key: 'l' },
    { ...primary, key: 'L', shiftKey: true },
    { ctrlKey: true, metaKey: true, key: 'r' },
    { ...primary, key: 'r', isComposing: true },
    { ...primary, key: 'r', repeat: true },
    mac ? { key: 'F5' } : { ...primary, key: 'F5' },
  ]) {
    await dispatchFolderKey(page, event);
  }
  assert.equal((await plans()).length, oldPlans);
  assert.equal(await scanCount(), initialScans);
  assert.equal(await left.getAttribute('aria-pressed'), 'true');

  await page.getByRole('textbox', { name: '왼쪽 경로 입력' }).focus();
  await assertFolderReloadBlocked(page, mac);
  assert.equal(await dispatchFolderKey(page, { key: 'F2' }), true);
  await globButton(page, 'Include').click();
  assert.equal(await dispatchFolderKey(page, { key: 'F2' }), true);
  await page.keyboard.press('Escape');
  await left.press('Shift+F10');
  const menu = page.getByRole('menu', { name: /항목 작업/ });
  for (const [name, keys] of [
    ['오른쪽으로 복사', mac ? '⌘R' : 'Ctrl+R'],
    ['오른쪽으로 이동', mac ? '⌘⇧R' : 'Ctrl+Shift+R'],
    ['이름 변경', 'F2'],
    ['휴지통으로 이동', trashLabel],
  ]) {
    const item = menu.getByRole('menuitem', { name, exact: true });
    assert.equal(await item.textContent(), `${name} · ${keys}`);
    assert.equal(await button(name).getAttribute('title'), `${name} (${keys})`);
  }
  await assertFolderReloadBlocked(page, mac);
  assert.equal((await plans()).length, oldPlans);
  await page.keyboard.press('Escape');

  const dialog = page.locator('dialog[open]');
  async function transfer(key, from, paths, moving) {
    const count = (await plans()).length;
    assert.equal(
      await dispatchFolderKey(page, { ...primary, key, shiftKey: moving }),
      false,
    );
    await dialog
      .getByRole('heading', { name: moving ? /이동 확인/ : /복사 확인/ })
      .waitFor();
    const subject = paths.includes('docs') ? '선택한 항목을' : '파일을';
    const destination = key === 'r' ? '오른쪽' : '왼쪽';
    const verb = moving ? '옮깁니다.' : '복사합니다.';
    await dialog
      .getByText(`${subject} ${destination} 경로로 ${verb}`, { exact: true })
      .waitFor();
    const details = dialog.locator('.copy-paths');
    assert.equal(await details.getAttribute('open'), null);
    await details.getByText('경로 및 선택 범위').click();
    assert.deepEqual(
      (await details.locator('bdi').allTextContents()).slice(0, 2),
      [roots[from], roots[1 - from]],
    );
    await assertFolderReloadBlocked(page, mac);
    await dispatchFolderKey(page, {
      ...primary,
      key,
      shiftKey: moving,
      repeat: true,
    });
    assert.equal(await dispatchFolderKey(page, { key: 'F2' }), true);
    const current = await plans();
    assert.equal(current.length, count + 1);
    const plan = current.at(-1);
    assert.equal(plan.from, roots[from]);
    assert.equal(plan.to, roots[1 - from]);
    assert.deepEqual(plan.paths.slice().sort(), paths.slice().sort());
    assert.equal(Boolean(plan.moving), moving);
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
  }

  await transfer('r', 0, ['src/m.ts'], false);
  await cell('docs', 'left').click({ modifiers: [modifier] });
  assert.equal(await button('이름 변경').isDisabled(), true);
  assert.equal(await button('이름 변경').getAttribute('title'), '이름 변경');
  assert.equal(await dispatchFolderKey(page, { key: 'F2' }), true);
  const paths = ['src/m.ts', 'docs', 'docs/guide.md'];
  await transfer('r', 0, paths, true);
  const swap = button('좌우 바꾸기');
  await swap.click();
  await transfer('l', 0, paths, false);
  await transfer('l', 0, paths, true);
  await swap.click();
  await right.click();
  await transfer('l', 1, ['src/m.ts'], false);
  await transfer('l', 1, ['src/m.ts'], true);

  await page.keyboard.press('F2');
  await page
    .getByRole('dialog', { name: '이름 변경' })
    .getByRole('textbox')
    .waitFor();
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  const wrongDelete = mac
    ? { metaKey: true, key: 'Delete' }
    : { ctrlKey: true, key: 'Delete' };
  assert.equal(await dispatchFolderKey(page, wrongDelete), true);
  await page.keyboard.press(mac ? 'Meta+Backspace' : 'Delete');
  await dialog.getByText('파일 1개 · 폴더 0개', { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  const commands = await page.evaluate(() => window.folderRefreshMock.commands);
  assert.equal(
    commands.filter((command) => command === 'prepare_trash').length,
    initialTrashPlans + 1,
  );
  assert.ok(commands.includes('cancel_trash'));
  for (const command of ['execute_copy', 'rename_entry', 'execute_trash']) {
    assert.ok(!commands.includes(command));
  }
  assert.equal(await scanCount(), initialScans);
  await button('복사 선택 해제').click();
  await page.evaluate(() => {
    window.folderRefreshMock.plans.length = 0;
  });
}
