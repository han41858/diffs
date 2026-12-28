import assert from 'node:assert/strict';
import {
  waitForFilter,
  setGlob,
  assertGlob,
  statusIcon,
  rowStatus,
  assertStatusIcon,
  assertRowStatus,
} from './browser-helpers.mjs';
import { assertFolderReloadBlocked } from './shortcuts.mjs';

export async function testFilterPublication(
  page,
  respond,
  file,
  dir,
  platform,
) {
  const list = page.locator('.folder .list');
  const row = (path) => list.locator(`[data-row-path="${path}"]`);
  const status = page.getByRole('button', { name: /^상태:/ });
  const menu = page.getByRole('menu', { name: '상태', exact: true });
  const selectStatus = async (name, keyboard = false) => {
    await status.click();
    const item = menu.getByRole('menuitemradio', { name });
    if (keyboard) await item.press('Enter');
    else await item.click();
  };
  await selectStatus(/전체/);
  await waitForFilter(page);
  await setGlob(page, 'Include', '');
  await setGlob(page, 'Exclude', '');
  const refresh = page.getByRole('button', { name: '새로 고침' });
  const search = page.getByRole('searchbox', { name: /상대 경로 검색/ });
  const find = async (value) => {
    await search.fill(value);
    await waitForFilter(page);
  };
  const searchRows = [
    dir('한글'),
    file('한글/Name.ts'),
    file('한글/other.md'),
    dir('other'),
    file('other/Name.ts', 'same'),
    file('other/excluded.ts'),
  ];
  await refresh.click();
  await respond(searchRows);
  await row('other').locator('[data-folder-toggle]').first().click();
  await row('other/Name.ts').locator('button.left').click();
  const reads = () =>
    page.evaluate(() =>
      window.folderRefreshMock.commands.filter((cmd) =>
        /compar|scan|read|precision/.test(cmd),
      ),
    );
  const beforeSearch = await reads();
  await find('NAME');
  assert.equal(await row('한글/Name.ts').count(), 1);
  assert.equal(await row('other/Name.ts').count(), 1);
  assert.equal(await row('한글/other.md').count(), 0);
  await find('한글\\name.TS'.normalize('NFD'));
  assert.equal(await row('한글/Name.ts').count(), 1);
  assert.equal(await row('other').count(), 0);
  assert.equal(
    await page.getByRole('button', { name: '오른쪽으로 복사' }).isEnabled(),
    false,
  );
  await find('missing');
  await list.getByText('표시할 파일이 없습니다.').waitFor();
  await search.press('Escape');
  await waitForFilter(page);
  assert.equal(await row('한글/Name.ts').count(), 0);
  assert.equal(await row('other/Name.ts').locator('[data-picked]').count(), 1);
  assert.deepEqual(await reads(), beforeSearch);
  await setGlob(page, 'Include', '**/*.ts\n**/*.md');
  await setGlob(page, 'Exclude', 'other/excluded.ts\n**/*.md');
  await selectStatus(/동일/);
  await waitForFilter(page);
  await find('other');
  assert.equal(await row('other/Name.ts').count(), 1);
  await selectStatus(/전체/);
  await waitForFilter(page);
  assert.equal(await row('other/excluded.ts').count(), 0);
  assert.equal(await row('한글/other.md').count(), 0);
  await refresh.click();
  await respond([...searchRows, file('other/new.ts')]);
  await row('other/new.ts').waitFor();
  await find('');
  await setGlob(page, 'Include', '');
  await setGlob(page, 'Exclude', '');
  const rows = [
    dir('gallery'),
    dir('opened'),
    file('opened/first.ts', 'same'),
    file('opened/second.ts'),
    file('old-same.ts', 'same'),
    file('old-change.ts'),
    ...Array.from({ length: 2400 }, (_, index) =>
      file(`gallery/item-${index}.ts`, index % 2 ? 'same' : 'changed'),
    ),
  ];
  await refresh.click();
  await respond(rows);
  await row('opened').locator('[data-folder-toggle]').first().click();
  await row('old-same.ts').locator('button.left').click();
  const copy = page.getByRole('button', { name: '오른쪽으로 복사' });
  assert.equal(await copy.isEnabled(), true);
  const scanCount = () =>
    page.evaluate(() => window.folderRefreshMock.calls.length);
  const scans = await scanCount();
  const scope = page.getByRole('button', { name: '폴더 탐색 범위' });
  await scope.click();
  const dialog = page.getByRole('dialog', { name: '폴더 탐색 범위' });
  const pathsField = dialog.getByLabel('탐색 제외 경로');
  await pathsField.fill('**/dist');
  await dialog.getByRole('button', { name: '범위 적용 및 다시 탐색' }).click();
  assert.equal(
    await pathsField.evaluate((field) => field.validity.valid),
    false,
  );
  await dialog.getByRole('button', { name: '취소' }).click();
  await scope.click();
  assert.equal(await pathsField.inputValue(), '');
  assert.equal(
    await pathsField.evaluate((field) => field.validity.valid),
    true,
  );
  await dialog.getByRole('button', { name: '범위 적용 및 다시 탐색' }).click();
  assert.equal(await scanCount(), scans);
  const commands = () =>
    page.evaluate(() => window.folderRefreshMock.commands.slice());
  const beforeToggles = await commands();
  const paths = () =>
    list
      .locator('[data-row-path]')
      .evaluateAll((elements) => elements.map((el) => el.dataset.rowPath));
  const closedPaths = await paths();
  assert.equal(closedPaths.length, 6);
  const galleryChildren = rows
    .map(({ path }) => path)
    .filter((path) => path.startsWith('gallery/'))
    .sort((a, b) => a.localeCompare(b));
  const expandedPaths = closedPaths.flatMap((path) =>
    path === 'gallery' ? [path, ...galleryChildren] : [path],
  );
  await find('GALLERY\\item-2399.ts');
  await row('gallery/item-2399.ts').waitFor();
  await find('');
  assert.deepEqual(await paths(), closedPaths);
  const gallery = row('gallery');
  for (const keyboard of [false, true]) {
    const toggle = gallery.locator('[data-folder-toggle]').first();
    if (keyboard) await gallery.press('ArrowRight');
    else await toggle.click();
    const mounted = await paths();
    assert.ok(mounted.length > 1 && mounted.length < 100);
    assert.deepEqual(mounted, expandedPaths.slice(0, mounted.length));
    assert.equal(
      await gallery.locator('../..').getAttribute('aria-setsize'),
      String(expandedPaths.length),
    );
    assert.equal(await gallery.getAttribute('aria-expanded'), 'true');
    assert.equal(await list.getAttribute('aria-busy'), 'false');
    if (keyboard) await gallery.press('ArrowLeft');
    else await toggle.click();
    assert.deepEqual(await paths(), closedPaths);
    assert.equal(await gallery.getAttribute('aria-expanded'), 'false');
    assert.equal(await list.getAttribute('aria-busy'), 'false');
    assert.equal(await row('old-same.ts').locator('[data-picked]').count(), 1);
  }
  assert.deepEqual(await commands(), beforeToggles);

  await gallery.press('ArrowRight');
  assert.equal(await row(galleryChildren.at(-1)).count(), 0);
  const selectAll = platform === 'MacIntel' ? 'Meta+a' : 'Control+a';
  await gallery.locator('button.left').press(selectAll);
  assert.equal(
    await page.locator('.folder-capacity').getByRole('status').textContent(),
    `선택 ${expandedPaths.length}개 · 7.04 KiB`,
  );
  await gallery.press('ArrowLeft');
  await page.getByRole('button', { name: '복사 선택 해제' }).click();
  await row('old-same.ts').locator('button.left').click();

  await page.evaluate(() => {
    const request = window.requestAnimationFrame.bind(window);
    const cancel = window.cancelAnimationFrame.bind(window);
    const held = new Map();
    const control = { paused: true };
    window.requestAnimationFrame = (callback) => {
      const id = request((time) => {
        if (control.paused) held.set(id, callback);
        else callback(time);
      });
      return id;
    };
    window.cancelAnimationFrame = (id) => {
      held.delete(id);
      cancel(id);
    };
    control.waitForPaint = () =>
      new Promise((resolve) => request(() => request(resolve)));
    control.release = () => {
      control.paused = false;
      for (const callback of held.values()) request(callback);
      held.clear();
    };
    control.restore = () => {
      control.release();
      window.requestAnimationFrame = request;
      window.cancelAnimationFrame = cancel;
      delete window.filterFrames;
    };
    window.filterFrames = control;
  });
  try {
    await selectStatus(/동일/, true);
    await page.evaluate(() => window.filterFrames.waitForPaint());
    assert.equal(await menu.count(), 0);
    assert.match(await status.innerText(), /동일/);
    assert.equal(await status.getAttribute('aria-expanded'), 'false');
    assert.equal(
      await status.evaluate((button) => button === document.activeElement),
      true,
    );
    assert.equal(await list.getAttribute('aria-busy'), 'true');
    assert.equal(await row('old-change.ts').isVisible(), true);
    assert.equal(await copy.isDisabled(), true);
    await assertFolderReloadBlocked(page, platform === 'MacIntel');
    assert.deepEqual(await commands(), beforeToggles);
    await row('old-change.ts').locator('button.left').press(selectAll);
    assert.equal(await list.locator('[data-picked]').count(), 1);
    await row('opened').press('ArrowLeft');
    assert.equal(await row('opened/first.ts').count(), 0);
    assert.equal(await list.getAttribute('aria-busy'), 'true');
    await page.evaluate(() => window.filterFrames.release());
    await waitForFilter(page);
    assert.equal(await row('old-change.ts').count(), 0);
    assert.equal(await row('old-same.ts').locator('[data-picked]').count(), 1);
    assert.equal(await row('gallery').getAttribute('aria-expanded'), 'false');
    assert.equal(await row('opened').getAttribute('aria-expanded'), 'false');
    assert.equal(await row('opened/first.ts').count(), 0);
    await row('opened').press('Enter');
    assert.equal(await row('opened/first.ts').isVisible(), true);
    assert.equal(await scanCount(), scans);

    await page.evaluate(() => (window.filterFrames.paused = true));
    await selectStatus(/전체/);
    await selectStatus(/내용 다름/);
    assert.match(await status.innerText(), /내용 다름/);
    await refresh.click();
    await respond([
      ...rows.filter(({ path }) => path !== 'old-change.ts'),
      file('new-change.ts'),
      dir('new-folder'),
      file('new-folder/child.ts'),
    ]);
    assert.equal(await row('new-change.ts').count(), 0);
    assert.equal(await row('old-same.ts').isVisible(), true);
    await page.evaluate(() => window.filterFrames.release());
    await waitForFilter(page);
    assert.equal(await row('old-same.ts').count(), 0);
    assert.equal(await row('old-change.ts').count(), 0);
    assert.equal(await row('new-change.ts').isVisible(), true);
    assert.equal(
      await row('new-folder').getAttribute('aria-expanded'),
      'false',
    );
    assert.equal(await row('gallery').getAttribute('aria-expanded'), 'false');
    assert.equal(await row('opened/second.ts').isVisible(), true);
    assert.equal(await scanCount(), scans + 1);

    await selectStatus(/전체/);
    await waitForFilter(page);
    assert.equal(await row('opened/first.ts').isVisible(), true);
    assert.equal(await row('gallery').getAttribute('aria-expanded'), 'false');
  } finally {
    await page.evaluate(() => window.filterFrames.restore());
  }
}

export async function testStructureFilter(page, respond, file, dir, roots) {
  const list = page.locator('.folder .list');
  const row = (path) => list.locator(`[data-row-path="${path}"]`);
  const paths = async () =>
    (
      await list
        .locator('[data-row-path]')
        .evaluateAll((rows) => rows.map((row) => row.dataset.rowPath))
    ).sort();
  const status = page.getByRole('button', { name: /^상태:/ });
  const refresh = page.getByRole('button', { name: '새로 고침' });
  const toggle = (path) => row(path).locator('[data-folder-toggle]').first();
  const choose = async (name) => {
    await status.click();
    await page.getByRole('menuitemradio', { name }).click();
    await waitForFilter(page);
  };
  const structure = /구성 다름/;
  const rows = [
    dir('both'),
    file('both/only.ts', 'left'),
    file('both/changed.ts'),
    dir('content'),
    file('content/changed.ts'),
    dir('same'),
    file('same/file.ts', 'same'),
    dir('structure'),
    dir('structure/sub'),
    { ...dir('structure/sub/empty'), right_dir: false, status: 'left' },
    { ...dir('structure/moved'), left_dir: false, status: 'right' },
    file('structure/moved/old.ts', 'right'),
    file('structure/old.ts', 'left'),
    file('structure/renamed.ts', 'right'),
    file('standalone.ts', 'left'),
    { ...dir('standalone-empty'), right_dir: false, status: 'left' },
    { ...dir('standalone-folder'), left_dir: false, status: 'right' },
    file('standalone-folder/child.ts', 'right'),
    dir('collision'),
    ...['conflict', 'collision/type'].map((path) => ({
      ...file(path, 'left'),
      right_dir: true,
      status: 'error',
      error: '파일과 폴더의 경로가 겹칩니다.',
    })),
    dir('uncertain'),
    {
      ...file('uncertain/unreadable.ts', 'left'),
      status: 'error',
      metadata_incomplete: [false, true],
      error: '읽을 수 없습니다.',
    },
  ];
  await refresh.click();
  await respond(rows);
  await choose(/전체/);
  const shapes = new Map();
  await status.click();
  for (const name of ['동일', '내용 다름', '구성 다름', '오류']) {
    const item = page.getByRole('menuitemradio', { name });
    shapes.set(name, await statusIcon(item).innerHTML());
  }
  await page.keyboard.press('Escape');
  const assertGlyph = async (path, label, glyph = label) => {
    await assertRowStatus(row(path), label);
    assert.equal(
      await statusIcon(rowStatus(row(path))).innerHTML(),
      shapes.get(glyph),
    );
  };
  await assertGlyph('same', '동일');
  await assertGlyph('structure', '구성 다름');
  await assertGlyph('content', '내용 다름');
  await assertGlyph('both', '구성 및 내용 다름', '구성 다름');
  await assertGlyph('collision', '오류');
  await assertGlyph('uncertain', '오류');
  await choose(structure);
  assert.deepEqual(await paths(), ['both', 'collision', 'structure']);
  await assertGlyph('both', '구성 및 내용 다름', '구성 다름');
  assert.equal(await row('both').getAttribute('aria-expanded'), 'false');
  await toggle('collision').click();
  await toggle('structure').click();
  await assertGlyph('structure/sub', '구성 다름');
  assert.equal(
    await row('structure/sub').getAttribute('aria-expanded'),
    'false',
  );
  await toggle('structure/sub').click();
  assert.equal(
    await row('structure/moved').getAttribute('aria-expanded'),
    'false',
  );
  await toggle('structure/moved').click();
  await toggle('both').click();
  const expanded = [
    'both',
    'both/only.ts',
    'collision',
    'collision/type',
    'structure',
    'structure/moved',
    'structure/moved/old.ts',
    'structure/old.ts',
    'structure/renamed.ts',
    'structure/sub',
    'structure/sub/empty',
  ];
  assert.deepEqual(await paths(), expanded);
  await assertGlyph('collision/type', '파일과 폴더의 경로가 겹칩니다.', '오류');
  await choose(/내용 다름/);
  assert.deepEqual(await paths(), ['both', 'both/changed.ts', 'content']);
  await assertGlyph('both', '구성 및 내용 다름', '구성 다름');
  await choose(/오류/);
  assert.deepEqual(await paths(), [
    'collision',
    'collision/type',
    'conflict',
    'uncertain',
  ]);
  await assertGlyph('conflict', '파일과 폴더의 경로가 겹칩니다.', '오류');
  await toggle('uncertain').click();
  await assertGlyph('uncertain/unreadable.ts', '읽을 수 없습니다.', '오류');
  await choose(/동일/);
  assert.deepEqual(await paths(), ['same']);
  await choose(structure);
  const swap = page.getByRole('button', { name: '좌우 바꾸기' });
  await swap.click();
  assert.deepEqual(await paths(), expanded);
  await assertRowStatus(row('both/only.ts'), '오른쪽에만');
  await swap.click();
  await setGlob(page, 'Include', 'both');
  assert.deepEqual(await paths(), []);
  await setGlob(page, 'Include', '[abc');
  await list
    .getByRole('alert')
    .filter({ hasText: '잘못된 glob 패턴' })
    .waitFor();
  assert.deepEqual(await paths(), []);
  const withBlankLines = 'both/**\n \n';
  await setGlob(page, 'Include', withBlankLines);
  assert.deepEqual(await paths(), ['both', 'both/only.ts']);
  await setGlob(page, 'Exclude', '**/only.ts');
  assert.deepEqual(await paths(), []);
  await setGlob(page, 'Exclude', '');
  await row('both').locator('button.left').click();
  await page.getByRole('button', { name: '오른쪽으로 복사' }).click();
  const dialog = page.getByRole('dialog', { name: '파일·폴더 복사 확인' });
  await dialog.waitFor();
  assert.deepEqual(
    await page.evaluate(() => window.folderRefreshMock.plans.at(-1).paths),
    ['both', 'both/only.ts'],
  );
  await dialog.getByRole('button', { name: '취소', exact: true }).click();
  await refresh.click();
  await respond(
    rows.map((entry) =>
      entry.path === 'both/only.ts' ? file(entry.path, 'same') : entry,
    ),
  );
  assert.deepEqual(await paths(), []);
  await page.reload();
  await page.getByText('최근 비교', { exact: true }).click();
  await page
    .getByRole('button', { name: `폴더: ${roots[0]} ↔ ${roots[1]}` })
    .click();
  await respond(rows);
  assert.equal(await status.innerText(), '구성 다름');
  await assertStatusIcon(status);
  assert.deepEqual(await paths(), ['both']);
  assert.equal(await row('both').getAttribute('aria-expanded'), 'false');
  await assertGlob(page, 'Include', withBlankLines);
  await status.click();
  const item = page.getByRole('menuitemradio', { name: structure });
  assert.equal(await item.getAttribute('aria-checked'), 'true');
  assert.equal(
    await item.evaluate((el) => el === document.activeElement),
    true,
  );
  await page.keyboard.press('Escape');
}

export async function testModifiedFilters(page, respond, dir, roots) {
  const list = page.locator('.folder .list');
  const row = (path) => list.locator(`[data-row-path="${path}"]`);
  const paths = async () =>
    (
      await list
        .locator('[data-row-path]')
        .evaluateAll((rows) => rows.map((row) => row.dataset.rowPath))
    ).sort();
  const status = page.getByRole('button', { name: /^상태:/ });
  const comparison = page.getByLabel('폴더 비교 방식');
  const refresh = page.getByRole('button', { name: '새로 고침', exact: true });
  const swap = page.getByRole('button', { name: '좌우 바꾸기' });
  const choose = async (name) => {
    await status.click();
    await page.getByRole('menuitemradio', { name, exact: true }).click();
    await waitForFilter(page);
  };
  const stamp = 1_700_000_000_000;
  const pair = (path, left, right, status = 'same') => ({
    path,
    status,
    left: { size: 3, modified: left },
    right: { size: 3, modified: right },
  });
  const sameLeft = 'same-left.ts';
  const pendingRight = 'pending-right.ts';
  const changedEqual = 'changed-equal.ts';
  const leftNewer = '왼쪽이 최신';
  const rightNewer = '오른쪽이 최신';
  const different = '수정 일시 다름';
  const assertDifferences = () =>
    page
      .locator('.folder-status')
      .getByRole('status')
      .filter({ hasText: /비교 완료 · 차이 2개/ })
      .waitFor();

  await setGlob(page, 'Include', '');
  await setGlob(page, 'Exclude', '');
  await comparison.selectOption('quick');
  await refresh.click();
  // One millisecond suffices even when the displayed times look identical.
  await respond([
    pair(sameLeft, stamp + 1, stamp),
    pair(pendingRight, stamp, stamp + 1, 'pending'),
    pair(changedEqual, stamp, stamp, 'changed'),
    pair('missing.ts', undefined, stamp),
    {
      ...pair('incomplete.ts', stamp + 1, stamp),
      metadata_incomplete: [true, false],
    },
    { ...pair('only-left.ts', stamp, stamp, 'left'), right: undefined },
    pair('ignored.md', stamp + 1, stamp),
    {
      ...dir('folder'),
      left_dir_modified: stamp + 1,
      right_dir_modified: stamp,
    },
  ]);
  await choose(different);
  const timeMatches = ['ignored.md', pendingRight, sameLeft];
  assert.deepEqual(await paths(), timeMatches);
  await assertRowStatus(row(sameLeft), '동일');
  await comparison.selectOption('manual');
  assert.deepEqual(await paths(), timeMatches);
  await comparison.selectOption('automatic');
  await assertDifferences();
  assert.deepEqual(await paths(), timeMatches);
  await assertRowStatus(row(pendingRight), '동일');
  await choose('내용 다름');
  assert.deepEqual(await paths(), [changedEqual]);
  await assertDifferences();

  await choose(leftNewer);
  assert.deepEqual(await paths(), ['ignored.md', sameLeft]);
  await setGlob(page, 'Include', '*.ts');
  await swap.click();
  assert.equal(await status.innerText(), rightNewer);
  assert.deepEqual(await paths(), [sameLeft]);
  // Choosing display-left while swapped must match input-right.
  await choose(leftNewer);
  assert.deepEqual(await paths(), [pendingRight]);
  await setGlob(page, 'Exclude', pendingRight);
  assert.deepEqual(await paths(), []);
  await setGlob(page, 'Exclude', '');
  assert.deepEqual(await paths(), [pendingRight]);

  await refresh.click();
  // Refresh responses are in the requested (swapped) order.
  const refreshed = [
    pair(sameLeft, stamp + 1, stamp),
    pair(pendingRight, stamp, stamp),
    {
      ...pair('error.ts', stamp + 1, stamp, 'error'),
      error: '읽을 수 없습니다.',
    },
  ];
  await respond(refreshed);
  assert.deepEqual(await paths(), [sameLeft]);
  await assertRowStatus(row(sameLeft), '동일');
  await choose(different);
  await swap.click();
  assert.equal(await status.innerText(), different);
  assert.deepEqual(await paths(), [sameLeft]);
  await swap.click();
  await choose(leftNewer);
  assert.deepEqual(await paths(), [sameLeft]);

  await page.reload();
  await page.getByText('최근 비교', { exact: true }).click();
  await page
    .getByRole('button', { name: `폴더: ${roots[0]} ↔ ${roots[1]}` })
    .click();
  await respond(
    refreshed.map(({ left, right, ...entry }) => ({
      ...entry,
      left: right,
      right: left,
    })),
  );
  assert.equal(await status.innerText(), rightNewer);
  assert.deepEqual(await paths(), [sameLeft]);
  await assertGlob(page, 'Include', '*.ts');
}

export async function testFolderSorting(
  page,
  respond,
  refreshWithShortcut,
  platform,
) {
  const list = page.locator('.folder .list');
  const heading = list.locator('.heading');
  const visibleRows = list.locator('[data-row-path]');
  const row = (path) => list.locator(`[data-row-path="${path}"]`);
  const refresh = page.getByRole('button', { name: '새로 고침', exact: true });
  const swap = page.getByRole('button', { name: '좌우 바꾸기' });
  const status = page.getByRole('button', { name: /^상태:/ });
  const check = list.getByRole('button', { name: '왼쪽 전송 선택: a.ts' });
  const sortButton = (side, label) =>
    heading
      .locator(side === '왼쪽' ? '.left' : '.right')
      .getByRole('button')
      .filter({ hasText: label });
  const paths = () =>
    visibleRows.evaluateAll((buttons) => buttons.map((b) => b.dataset.rowPath));
  const focused = (locator) =>
    locator.evaluate((element) => element === document.activeElement);
  const names = (letters) => Array.from(letters, (letter) => `${letter}.ts`);
  const folder = (path) => ({
    path,
    status: 'same',
    left_dir: true,
    right_dir: true,
  });
  // All times render as the same second; sorting must use the raw timestamps.
  const info = ([size, ms]) => ({ size, modified: 1700000000000 + ms });
  function file(path, left, right) {
    return {
      path,
      left: left ? info(left) : null,
      right: right ? info(right) : null,
      status: left && right ? 'changed' : left ? 'left' : 'right',
    };
  }
  const rows = [
    file('d.ts', null, [10, 100]),
    file('b.ts', [1024, 300], [10, 500]),
    folder('zulu'),
    file('zulu/q.ts', [2, 300], [2, 300]),
    file('c.ts', [1025, 400], null),
    folder('alpha'),
    file('alpha/z.ts', [1023, 100], [10, 500]),
    file('alpha/a.ts', [24.5 * 1024 ** 2, 500], [1, 100]),
    file('a.ts', [24.5 * 1024 ** 2, 500], [2, 350]),
    file('e.ts', [0, 100], [0, 100]),
  ];
  const alpha = ['alpha', 'alpha/a.ts', 'alpha/z.ts'];
  const alphaReversed = ['alpha', 'alpha/z.ts', 'alpha/a.ts'];
  const zulu = ['zulu', 'zulu/q.ts'];

  // Reuse the refresh mock after the previous scenario has emptied the list.
  await swap.click();
  await setGlob(page, 'Include', '');
  await setGlob(page, 'Exclude', '');
  await status.click();
  await page.getByRole('menuitemradio', { name: /전체/ }).click();
  await refresh.click();
  await respond(rows);
  assert.deepEqual(await paths(), ['alpha', 'zulu', ...names('abcde')]);
  const indicators = heading.getByRole('button').filter({ hasText: /[↑↓]/ });
  assert.equal(await indicators.count(), 0);
  await row('alpha').locator('[data-folder-toggle]').first().click();
  await row('zulu').locator('[data-folder-toggle]').first().click();
  for (const [path, size] of [
    ['e.ts', '0 B'],
    ['alpha/z.ts', '1,023 B'],
    ['b.ts', '1 KiB'],
    ['c.ts', '1 KiB'],
    ['a.ts', '24.5 MiB'],
  ]) {
    await row(path).locator('.left').getByText(size, { exact: true }).waitFor();
  }
  assert.equal(await row('d.ts').locator('.left').textContent(), '');
  await check.click();

  const cases = [
    ['왼쪽', '이름', 'abced', 'ecbad', alpha, alphaReversed, true],
    ['왼쪽', '크기', 'ebcad', 'acbed', alphaReversed, alpha],
    ['왼쪽', '수정 일시', 'ebcad', 'acbed', alphaReversed, alpha],
    ['오른쪽', '이름', 'abdec', 'edbac', alpha, alphaReversed, true],
    ['오른쪽', '크기', 'eabdc', 'bdaec', alpha, alphaReversed],
    ['오른쪽', '수정 일시', 'deabc', 'badec', alpha, alphaReversed],
  ];
  for (const [index, testCase] of cases.entries()) {
    const [side, label, asc, desc, ascAlpha, descAlpha, reverseFolders] =
      testCase;
    const button = sortButton(side, label);
    if (index === 0) await button.focus();
    if (index === 1) await page.keyboard.press('Tab');
    for (const descending of [false, true]) {
      if (index < 2) {
        assert.equal(await focused(button), true);
        await page.keyboard.press(descending ? 'Space' : 'Enter');
      } else {
        await button.click();
      }
      const arrow = descending ? '↓' : '↑';
      const direction = descending ? '내림차순' : '오름차순';
      const accessibleLabel = `${side} ${label} 정렬, ${direction}`;
      assert.deepEqual(await indicators.allTextContents(), [label + arrow]);
      assert.equal(await button.getAttribute('aria-label'), accessibleLabel);
      assert.equal(
        await heading.getByRole('status').textContent(),
        accessibleLabel,
      );
      const folders =
        label === '크기'
          ? descending
            ? [...descAlpha, ...zulu]
            : [...zulu, ...ascAlpha]
          : descending
            ? reverseFolders
              ? [...zulu, ...descAlpha]
              : [...descAlpha, ...zulu]
            : [...ascAlpha, ...zulu];
      assert.deepEqual(await paths(), [
        ...folders,
        ...names(descending ? desc : asc),
      ]);
    }
  }
  assert.equal(await row('a.ts').getAttribute('data-current'), 'true');
  assert.equal(await check.getAttribute('aria-pressed'), 'true');
  assert.deepEqual(
    await visibleRows.evaluateAll((buttons) =>
      buttons.map((button) => [
        button.dataset.rowPath,
        ...['left', 'right'].map(
          (side) =>
            button.querySelector(`.${side} .entry > span`)?.textContent ?? null,
        ),
      ]),
    ),
    [...alphaReversed, ...zulu, ...names('badec')].map((path) => {
      const entry = rows.find((entry) => entry.path === path);
      const name = path.split('/').at(-1);
      return [
        path,
        entry.left || entry.left_dir ? name : null,
        entry.right || entry.right_dir ? name : null,
      ];
    }),
  );

  await setGlob(page, 'Include', '**/*.ts');
  await status.click();
  await page.getByRole('menuitemradio', { name: /차이만/ }).click();
  await waitForFilter(page);
  await row('zulu').locator('[data-folder-toggle]').first().click();
  await rowStatus(row('a.ts')).click();
  await sortButton('왼쪽', '크기').click();
  assert.deepEqual(await paths(), [
    'zulu',
    ...alphaReversed,
    ...names('ebcad'),
  ]);
  await row('a.ts').focus();
  await refreshWithShortcut();
  await respond([
    ...rows.map((entry) =>
      entry.path === 'a.ts' ? file('a.ts', [1, 500], [2, 350]) : entry,
    ),
    file('hidden.md', [1, 100], [1, 100]),
    { ...file('same.ts', [1, 100], [1, 100]), status: 'same' },
  ]);
  assert.deepEqual(await paths(), [
    'zulu',
    ...alphaReversed,
    ...names('eabcd'),
  ]);
  assert.equal(await focused(row('a.ts')), true);
  assert.equal(await row('a.ts').getAttribute('data-current'), 'true');
  assert.equal(await check.getAttribute('aria-pressed'), 'true');
  assert.equal(await row('alpha').getAttribute('aria-expanded'), 'true');
  assert.equal(await row('zulu').getAttribute('aria-expanded'), 'false');
  assert.equal(
    await heading.getByRole('status').textContent(),
    '왼쪽 크기 정렬, 오름차순',
  );
  await status.filter({ hasText: '차이만' }).waitFor();
  await assertGlob(page, 'Include', '**/*.ts');

  await swap.click();
  assert.deepEqual(await paths(), ['zulu', ...alpha, ...names('eabdc')]);
  assert.deepEqual(await indicators.allTextContents(), ['크기↑']);
  const pick = async (path, shift = false) =>
    row(path)
      .locator('button.right')
      .click({ modifiers: shift ? ['Shift'] : [] });
  const selected = () =>
    list
      .locator('.right[data-picked]')
      .evaluateAll((cells) =>
        cells.map((c) => c.closest('[data-row-path]').dataset.rowPath),
      );
  await pick('alpha/z.ts');
  await row('alpha').locator('[data-folder-toggle]').first().click();
  await pick('e.ts', true);
  assert.deepEqual(await selected(), ['e.ts']);
  await pick('c.ts', true);
  assert.deepEqual(await selected(), names('eabc'));
  await row('alpha').locator('[data-folder-toggle]').first().click();
  await pick('alpha/z.ts', true);
  assert.deepEqual(await selected(), ['alpha/z.ts', 'e.ts']);
  const selectAll = platform === 'MacIntel' ? 'Meta+a' : 'Control+a';
  await row('d.ts').locator('button.left').press(selectAll);
  assert.deepEqual(await selected(), ['zulu', ...alpha, ...names('eabc')]);
  assert.equal(await row('zulu').getAttribute('aria-expanded'), 'false');

  await setGlob(page, 'Include', '');
  await status.click();
  await page.getByRole('menuitemradio', { name: /전체/ }).click();
  await waitForFilter(page);
  const stamp = await page.evaluate(() =>
    new Date(2024, 0, 2, 3, 4, 5).getTime(),
  );
  const dated = (path, left, right) => ({
    ...folder(path),
    left_dir_modified: left === undefined ? undefined : stamp + left,
    right_dir_modified: right === undefined ? undefined : stamp + right,
  });
  const time = (path, side) =>
    row(path).locator(`.${side} [id$="-modified"]`).allTextContents();
  await refresh.click();
  await respond([
    dated('alpha', 500, 2000),
    dated('bravo', 500),
    dated('zulu', 100, 1000),
    {
      ...dated('collision', 400),
      right_dir: false,
      right: { size: 1, modified: stamp + 3000 },
      status: 'error',
    },
    { ...dated('solo', undefined, 900), left_dir: false, status: 'right' },
    file('e.ts', [0, 100], [0, 100]),
  ]);
  await assertRowStatus(row('alpha'), '동일');
  assert.deepEqual(await time('alpha', 'left'), ['2024-01-02 03:04:05']);
  assert.deepEqual(await time('alpha', 'right'), ['2024-01-02 03:04:07']);
  assert.deepEqual(await time('collision', 'left'), ['2024-01-02 03:04:05']);
  assert.deepEqual(await time('collision', 'right'), ['2024-01-02 03:04:08']);
  assert.deepEqual(await time('bravo', 'right'), []);
  assert.deepEqual(await time('solo', 'left'), []);
  const modified = sortButton('왼쪽', '수정 일시');
  await modified.click();
  assert.deepEqual(await paths(), [
    'zulu',
    'collision',
    'alpha',
    'bravo',
    'solo',
    'e.ts',
  ]);
  await modified.click();
  assert.deepEqual(await paths(), [
    'alpha',
    'bravo',
    'collision',
    'zulu',
    'solo',
    'e.ts',
  ]);
  await swap.click();
  assert.deepEqual(await paths(), [
    'collision',
    'alpha',
    'zulu',
    'solo',
    'bravo',
    'e.ts',
  ]);
  assert.deepEqual(await time('alpha', 'left'), ['2024-01-02 03:04:07']);
  assert.deepEqual(await time('solo', 'right'), []);
  await refreshWithShortcut();
  await respond([dated('alpha', 1000), dated('zulu', 4000)]);
  assert.deepEqual(await paths(), ['zulu', 'alpha']);
  assert.deepEqual(await time('zulu', 'left'), ['2024-01-02 03:04:09']);
  assert.deepEqual(await indicators.allTextContents(), ['수정 일시↓']);
  await swap.click();
  await sortButton('왼쪽', '크기').click();
}
