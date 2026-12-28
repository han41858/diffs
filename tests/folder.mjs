import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import {
  url,
  globButton,
  globEditor,
  waitForFilter,
  setGlob,
  statusIcon,
  rowStatus,
  assertStatusIcon,
  assertRowStatus,
} from './browser-helpers.mjs';
import { testNativeDropPairs } from './drop-pairs.mjs';
import { testComparisonSessions } from './folder-path.mjs';
import { testFileDrops } from './text.mjs';
import { assertDifferenceKey, dispatchFolderKey } from './shortcuts.mjs';
import { testImages } from './image.mjs';
import { loadTreeModule } from './folder-rows.mjs';

function syncRows() {
  const info = (size, modified) => ({ size, modified });
  const old = info(2, 1000);
  const recent = info(3, 2000);
  return [
    { path: 'left-only', status: 'left', left: old },
    { path: 'right-only', status: 'right', right: recent },
    { path: 'left-newer', status: 'changed', left: recent, right: old },
    { path: 'right-newer', status: 'changed', left: old, right: recent },
    { path: 'same-time', status: 'changed', left: old, right: info(3, 1000) },
    { path: 'pending', status: 'pending', left: old, right: info(2, 2000) },
    { path: 'empty', status: 'left', left_dir: true },
    { path: 'retained', status: 'right', right_dir: true },
    { path: 'retained/excluded', status: 'right', right: old },
    { path: 'collision', status: 'error', left_dir: true, right: old },
    { path: 'collision/child', status: 'left', left: old },
  ];
}

async function testSyncPlan() {
  const { buildSyncPlan } = await loadTreeModule('sync-plan');
  const rows = syncRows();
  rows.push({ path: 'stale', status: 'left', left: rows[0].left });
  const input = {
    rows,
    swapped: false,
    matchesPath: (path) => path !== 'retained/excluded',
    partial: false,
    scanLimited: false,
    omitted: [],
    failedPaths: new Set(['stale']),
  };
  const plan = (mode, changes = {}, requested = false, trashAvailable = true) =>
    buildSyncPlan({ ...input, ...changes }, mode, {
      requested,
      trashAvailable,
    });
  const entry = (result, path) =>
    result.entries.find((row) => row.path === path);
  const right = plan('update-right');
  assert.deepEqual(right.totals.create, { count: 2, bytes: 2 });
  assert.deepEqual(right.totals.overwrite, { count: 1, bytes: 3 });
  assert.equal(entry(right, 'empty').folder, true);
  assert.equal(entry(right, 'empty').bytes, 0);
  assert.equal(entry(right, 'right-newer').action, 'skip');
  const left = plan('update-left');
  assert.equal(entry(left, 'right-only').target, 'left');
  assert.equal(entry(left, 'right-newer').action, 'overwrite');
  const both = plan('two-way');
  assert.deepEqual(both.totals.overwrite, { count: 2, bytes: 6 });
  for (const path of [
    'same-time',
    'pending',
    'collision',
    'collision/child',
    'stale',
  ]) {
    assert.equal(entry(both, path).action, 'conflict', path);
  }
  const swapped = plan('update-right', { swapped: true });
  assert.equal(entry(swapped, 'right-newer').target, 'right');
  assert.equal(entry(swapped, 'left-newer').action, 'skip');
  assert.equal(plan('mirror-left').totals.delete.count, 0);
  const mirror = plan('mirror-left', {}, true);
  assert.equal(entry(mirror, 'right-newer').from, 'left');
  assert.equal(entry(mirror, 'right-newer').action, 'overwrite');
  assert.equal(entry(mirror, 'right-only').action, 'delete');
  assert.equal(entry(mirror, 'retained/excluded').action, 'skip');
  assert.equal(entry(mirror, 'retained').action, 'skip');
  const unfiltered = plan('mirror-left', { matchesPath: () => true }, true);
  assert.deepEqual(unfiltered.totals.delete, { count: 3, bytes: 5 });
  assert.equal(plan('mirror-left', {}, true, false).totals.delete.count, 0);
  const limited = plan(
    'mirror-left',
    { scanLimited: true, omitted: ['cache'] },
    true,
  );
  assert.equal(limited.totals.delete.count, 0);
  assert.equal(entry(limited, 'cache').action, 'skip');
  const partial = plan('two-way', { partial: true });
  for (const action of ['create', 'overwrite', 'delete']) {
    assert.equal(partial.totals[action].count, 0);
  }
}

async function testSyncPreview(browser) {
  const page = await browser.newPage();
  try {
    await page.addInitScript((rows) => {
      Object.defineProperty(navigator, 'platform', { value: 'Win32' });
      window.isTauri = true;
      window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
      const picked = ['C:\\left', 'C:\\right'];
      const mock = (window.syncMock = {
        requests: [],
        unexpected: [],
        available: true,
      });
      let next = 0;
      window.__TAURI_INTERNALS__ = {
        metadata: {
          currentWindow: { label: 'main' },
          currentWebview: { label: 'main' },
        },
        transformCallback() {
          return ++next;
        },
        unregisterCallback() {},
        async invoke(command, args) {
          switch (command) {
            case 'plugin:event|listen':
              return args.handler;
            case 'show_transfer_taskbar':
            case 'plugin:event|unlisten':
              return;
            case 'choose_source':
              return picked.shift();
            case 'directory':
              return true;
            case 'start_comparison':
              return { id: 'sync', rows };
            case 'cancel_comparison':
              return;
            case 'available_space':
              return 4096;
            case 'file_type_icon':
              return new ArrayBuffer(0);
            case 'double_click_interval_ms':
              return 500;
            case 'sync_trash_available':
              mock.requests.push(args);
              return mock.available;
            default:
              mock.unexpected.push(command);
              throw Error(`예상하지 않은 요청: ${command}`);
          }
        },
      };
    }, syncRows());
    await page.goto(url);
    await page
      .getByRole('combobox', { name: '폴더 비교 방식' })
      .selectOption('quick');
    const button = (name) => page.getByRole('button', { name, exact: true });
    await button('왼쪽 비교 항목 선택').click();
    await button('오른쪽 비교 항목 선택').click();
    await page.locator('[data-row-path="empty"]').waitFor();
    await setGlob(page, 'Exclude', '**/excluded');
    const preview = button('동기화 미리보기');
    const dialog = page.getByRole('dialog', { name: '폴더 동기화 미리보기' });
    const mode = dialog.getByRole('combobox', { name: '동기화 방향' });
    const deletion = dialog.getByRole('checkbox', {
      name: '미러 삭제 후보 포함',
    });
    const row = (path) =>
      dialog.getByRole('row').filter({
        has: page.getByText(path, { exact: true }),
      });
    const contents = (path) => row(path).textContent();
    await preview.click();
    assert.match(await contents('empty'), /생성.*폴더.*왼쪽 → 오른쪽.*0 B/);
    assert.match(
      await contents('same-time'),
      /충돌.*수정 일시는 같지만 내용 다름/,
    );
    await mode.selectOption('mirror-left');
    assert.equal(await deletion.isChecked(), false);
    assert.match(await contents('right-only'), /건너뜀/);
    await deletion.check();
    await row('right-only').getByText('삭제 후보', { exact: true }).waitFor();
    assert.match(await contents('retained'), /건너뜀.*유지할 하위 항목/);
    assert.deepEqual(await page.evaluate(() => window.syncMock.requests), [
      {
        roots: ['C:\\left', 'C:\\right'],
        target: 1,
        paths: [['right-only', false]],
      },
    ]);
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    assert.ok(await preview.evaluate((el) => el === document.activeElement));
    const search = page.getByRole('searchbox', { name: /상대 경로 검색/ });
    await search.fill('EMPTY');
    await waitForFilter(page);
    await preview.click();
    assert.match(await contents('empty'), /생성/);
    assert.match(await contents('right-only'), /건너뜀.*경로 범위 밖/);
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    await search.fill('');
    await waitForFilter(page);
    await button('좌우 바꾸기').click();
    await preview.click();
    assert.match(await contents('right-newer'), /덮어쓰기.*왼쪽 → 오른쪽/);
    assert.match(await contents('left-newer'), /건너뜀/);
    await page.evaluate(() => {
      window.syncMock.available = false;
    });
    await mode.selectOption('mirror-left');
    assert.equal(await deletion.isChecked(), false);
    await deletion.click();
    await dialog.getByText(/로컬 휴지통 지원을 확인할 수 없습니다/).waitFor();
    assert.equal(await deletion.isDisabled(), true);
    assert.equal(await deletion.isChecked(), false);
    assert.match(await contents('left-only'), /건너뜀/);
    await dialog.getByRole('button', { name: '닫기', exact: true }).click();
    assert.deepEqual(await page.evaluate(() => window.syncMock.unexpected), []);
  } finally {
    await page.close();
  }
}

async function testDifferenceNavigation(browser, png) {
  const page = await browser.newPage({ viewport: { width: 980, height: 520 } });
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error));
  try {
    await page.addInitScript(
      (image) => {
        Object.defineProperty(navigator, 'platform', { value: 'MacIntel' });
        const roots = ['/left', '/right', '/left.txt', '/right.txt'];
        const file = (name, status, modified, other = modified - 1) => ({
          path: `group/${name}`,
          status,
          left: { size: 3, modified },
          right: { size: 3, modified: other },
        });
        const rows = [
          { path: 'group', status: 'same', left_dir: true, right_dir: true },
          file('match-note.txt', 'changed', 10),
          file('match-image.png', 'changed', 999),
          file('match-older.txt', 'changed', 10, 20),
          file('other.txt', 'changed', 8),
          file('match-pending.txt', 'pending', 500),
          { ...file('match-error.txt', 'error', 510), error: '합성 읽기 오류' },
          {
            path: 'group/only.txt',
            status: 'left',
            left: { size: 3, modified: 9 },
          },
          ...Array.from({ length: 80 }, (_, i) =>
            file(`match-same-${i}.txt`, 'same', 100 + i),
          ),
        ];
        window.isTauri = true;
        window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
        window.__TAURI_INTERNALS__ = {
          metadata: {
            currentWindow: { label: 'main' },
            currentWebview: { label: 'main' },
          },
          transformCallback: () => 0,
          unregisterCallback() {},
          async invoke(command, args) {
            switch (command) {
              case 'plugin:event|listen':
                return 0;
              case 'choose_source':
              case 'plugin:dialog|open':
                return roots.shift();
              case 'directory':
                return !args.path.endsWith('.txt');
              case 'available_space':
                return 4096;
              case 'file_type_icon':
                return new ArrayBuffer(0);
              case 'start_comparison':
                return { id: '1', rows };
              case 'read_text':
                if (args.key === 'group/only.txt' && args.root === '/right')
                  throw Error('없는 쪽을 읽었습니다.');
                return { value: args.root, parent: '/sample', revision: '1' };
              case 'read_image':
                return Uint8Array.from(image).buffer;
              case 'plugin:event|unlisten':
              case 'show_transfer_taskbar':
              case 'cancel_comparison':
                return;
              default:
                throw Error(`예상하지 않은 요청: ${command}`);
            }
          },
        };
      },
      [...png],
    );
    await page.goto(url);
    await page
      .getByRole('combobox', { name: '폴더 비교 방식' })
      .selectOption('manual');
    async function pickPair() {
      for (const side of ['왼쪽', '오른쪽'])
        await page
          .getByRole('button', { name: `${side} 비교 항목 선택` })
          .click();
    }
    await pickPair();

    const list = page.locator('.list');
    const nav = page.getByRole('group', { name: '차이 파일 탐색' });
    const previous = nav.getByRole('button', { name: '이전 차이 파일' });
    const next = nav.getByRole('button', { name: '다음 차이 파일' });
    const photo = 'group/match-image.png';
    const note = 'group/match-note.txt';
    const row = (path) => list.locator(`[data-row-path="${path}"]`);
    const search = page.getByRole('searchbox');
    const position = () => list.evaluate((el) => [el.scrollTop, el.scrollLeft]);
    const focusedPath = () =>
      page.evaluate(
        () =>
          document.activeElement.closest('[data-row-path]')?.dataset.rowPath,
      );
    const text = page.getByText('Text Compare', { exact: true });
    const image = page.getByRole('region', { name: '이미지 비교' });
    async function status(name) {
      await page.getByRole('button', { name: /^상태:/ }).click();
      await page.getByRole('menuitemradio', { name, exact: true }).click();
    }

    await status('왼쪽이 최신');
    await search.fill('match');
    await waitForFilter(page);
    await nav.getByText('차이 파일 2개', { exact: true }).waitFor();
    await assertDifferenceKey(page, 'next', false);
    const sort = page.getByRole('button', { name: /^왼쪽 수정 일시 정렬/ });
    await sort.click();
    await sort.click();
    await row('group').press('ArrowLeft');
    assert.equal(await row(photo).count(), 0);
    await assertDifferenceKey(page, 'next', false, { isComposing: true });
    await assertDifferenceKey(page, 'next', true, { repeat: true });
    assert.equal(await focusedPath(), 'group');
    await assertDifferenceKey(page, 'next', false, { altKey: false });
    await assertDifferenceKey(page, 'next', true);
    await nav.getByText('차이 파일 1 / 2 · 첫 차이 파일').waitFor();
    assert.equal(await focusedPath(), photo);
    assert.equal(await previous.isDisabled(), true);
    assert.equal(await row(note).count(), 0);
    await next.click();
    await nav.getByText('차이 파일 2 / 2 · 마지막 차이 파일').waitFor();
    assert.equal(await focusedPath(), note);
    assert.equal(await next.isDisabled(), true);
    const before = await position();
    assert.ok(before[0] > 0);

    await page.keyboard.press('Enter');
    const editor = page.locator(
      '.monaco-diff-editor .editor.modified .view-lines',
    );
    await editor.click();
    await page.keyboard.insertText('합성 편집');
    const dirty = page.getByRole('status', { name: '오른쪽 저장 상태' });
    await dirty.getByText('미저장').waitFor();
    await assertDifferenceKey(page, 'previous', true);
    const dialog = page.getByRole('dialog', {
      name: '저장하지 않은 변경이 있습니다',
    });
    await dialog.waitFor();
    await assertDifferenceKey(page, 'previous', false);
    await dialog.getByRole('button', { name: '취소' }).click();
    await dirty.getByText('미저장').waitFor();
    assert.equal(await image.count(), 0);
    await previous.click();
    await dialog.getByRole('button', { name: '변경 폐기' }).click();
    await image.waitFor();
    await assertDifferenceKey(page, 'next', true);
    await text.waitFor();
    await dirty.getByText('저장됨').waitFor();
    await page.keyboard.press('Escape');
    await list.waitFor();
    assert.equal(await focusedPath(), note);
    assert.deepEqual(await position(), before);

    await page.keyboard.press('Enter');
    await text.waitFor();
    await previous.click();
    await image.waitFor();
    await page.keyboard.press('Escape');
    await list.waitFor();
    assert.equal(await focusedPath(), photo);
    assert.ok((await position())[0] < before[0]);

    await status('전체');
    for (const excluded of ['match-pending', 'match-error']) {
      await search.fill(excluded);
      await waitForFilter(page);
      await row(`group/${excluded}.txt`).waitFor();
      await nav.getByText('차이 파일 없음', { exact: true }).waitFor();
      assert.equal(await previous.isDisabled(), true);
      assert.equal(await next.isDisabled(), true);
    }
    await search.fill('only.txt');
    await waitForFilter(page);
    await next.click();
    assert.equal(await focusedPath(), 'group/only.txt');
    await page.keyboard.press('Enter');
    await text.waitFor();
    await dirty.getByText('파일 없음').waitFor();
    assert.equal(
      await page.getByRole('button', { name: '오른쪽 저장' }).isDisabled(),
      true,
    );

    const back = page.getByRole('button', { name: '뒤로 가기', exact: true });
    await back.click();
    await back.click();
    await pickPair();
    await text.waitFor();
    assert.equal(await nav.count(), 0);
    await back.focus();
    await assertDifferenceKey(page, 'next', false);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
}

export async function testFolder(browser, dir) {
  await testSyncPlan();
  await testSyncPreview(browser);
  const page = await browser.newPage();
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', (e) => {
    console.error(e);
    errors.push(e);
  });
  await page.goto(url);
  for (const side of ['a', 'b']) {
    await mkdir(join(dir, side, 'dist', 'nested'), { recursive: true });
    const out = join(dir, side, 'dist/nested/out.ts');
    await writeFile(
      out,
      side === 'a'
        ? 'const base = 1;\n'
        : 'const base = 1;\nconst added = 2;\n',
    );
    const modified = side === 'a' ? 1700000000 : 1710000000;
    await utimes(out, modified, modified);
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
  await mkdir(join(dir, 'a', 'only'));
  await writeFile(join(dir, 'a', 'only', 'extra.txt'), 'only');
  async function image(type, width, height, pixel) {
    const url = await page.evaluate(
      ({ type, width, height, pixel }) => {
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const context = canvas.getContext('2d');
        context.fillStyle = '#3f7dff';
        context.fillRect(0, 0, width, height);
        if (pixel) {
          const { x, y, rgba } = pixel;
          const sample = new ImageData(new Uint8ClampedArray(rgba), 1, 1);
          context.putImageData(sample, x, y);
        }
        return canvas.toDataURL(type);
      },
      { type, width, height, pixel },
    );
    assert.ok(url.startsWith(`data:${type};base64,`));
    return Buffer.from(url.split(',')[1], 'base64');
  }
  const png = await image('image/png', 2, 3);
  await mkdir(join(dir, 'a/images/left'), { recursive: true });
  await mkdir(join(dir, 'b/images/right'), { recursive: true });
  await writeFile(join(dir, 'a/images/left/shared.PNG'), png);
  await writeFile(join(dir, 'b/images/right/shared.PNG'), png);
  await writeFile(
    join(dir, 'b/images/photo.JpEg'),
    await image('image/jpeg', 4, 5),
  );
  await writeFile(
    join(dir, 'a/images/pair.WeBp'),
    await image('image/webp', 2, 3),
  );
  await writeFile(
    join(dir, 'b/images/pair.WeBp'),
    await image('image/webp', 3, 2),
  );
  const wide = await image('image/png', 960, 240);
  const x = 701;
  const y = 103;
  const clear = { x: 7, y: 9, rgba: [0, 0, 0, 0] };
  const alphaBase = await image('image/png', 960, 240, clear);
  for (const [name, a, b] of [
    ['same.png', alphaBase, alphaBase],
    [
      'pixel.png',
      wide,
      await image('image/png', 960, 240, { x, y, rgba: [255, 0, 0, 255] }),
    ],
    [
      'alpha.png',
      alphaBase,
      await image('image/png', 960, 240, {
        ...clear,
        rgba: [63, 125, 255, 128],
      }),
    ],
    ['size.png', wide, await image('image/png', 480, 360)],
    [
      'large.png',
      await image('image/png', 5000, 64),
      await image('image/png', 5000, 64, {
        x: 2501,
        y: 32,
        rgba: [255, 0, 0, 255],
      }),
    ],
  ]) {
    await writeFile(join(dir, 'a/images', name), a);
    await writeFile(join(dir, 'b/images', name), b);
  }
  await writeFile(join(dir, 'a/images/broken.png'), png.subarray(0, 33));
  const huge = Buffer.from(png);
  huge.writeUInt32BE(8193, 16);
  await writeFile(join(dir, 'a/images/huge.png'), huge);
  for (let i = 0; i < 30; i++) {
    await writeFile(join(dir, `a/images/filler-${i}.txt`), 'only');
  }
  const zone = (index) => page.locator('.zone').nth(index);
  const trigger = (index) => zone(index).locator('.zone-trigger');
  const prompt = '파일 또는 폴더를 끌어놓거나 클릭하세요';
  const recent = page.locator('details.recent');
  const summary = recent.locator('summary');
  const back = page.getByRole('button', { name: '뒤로 가기', exact: true });
  const swap = page.getByRole('button', { name: '좌우 바꾸기', exact: true });
  async function assertPaths(leftPath, rightPath) {
    assert.deepEqual(await page.locator('.paths strong').allTextContents(), [
      leftPath,
      rightPath,
    ]);
  }
  async function assertTextLanguages(left, right) {
    for (const [side, language] of [
      ['original', left],
      ['modified', right],
    ]) {
      const pane = `.monaco-diff-editor .editor.${side}`;
      const mode = `[data-mode-id="${language}"]`;
      await page
        .locator(`${pane}${mode}, ${pane} ${mode}`)
        .first()
        .waitFor({ state: 'attached' });
      const lines = page.locator(`${pane} .view-line`);
      await lines.first().waitFor();
      const tokens = lines.locator('span[class^="mtk"]:not(.mtk1)');
      if (language === 'plaintext') assert.equal(await tokens.count(), 0);
      else await tokens.first().waitFor({ state: 'attached' });
    }
  }
  async function assertTextDirection(added) {
    const insert = page.locator('.editor .line-insert');
    const remove = page.locator('.editor .line-delete');
    await (added ? insert : remove).first().waitFor({ state: 'attached' });
    assert.equal(await (added ? remove : insert).count(), 0);
  }
  async function returnHome(keyboard = false) {
    if (keyboard) await page.keyboard.press('Escape');
    else await back.click();
    await trigger(0).waitFor();
    assert.equal(await page.locator('.zone.chosen').count(), 0);
    assert.equal(await back.count(), 0);
  }
  async function choose(index, path, folder = true, keyboard = false) {
    if (keyboard) await trigger(index).press('Enter');
    else await trigger(index).click({ position: { x: 8, y: 8 } });
    const option = zone(index).getByRole('button', {
      name: folder ? /^폴더 / : /^파일 /,
    });
    const event = page.waitForEvent('filechooser');
    if (keyboard) {
      await page.keyboard.press('Tab');
      if (folder) await page.keyboard.press('Tab');
      assert.ok(await option.evaluate((el) => el === document.activeElement));
      await page.keyboard.press('Space');
    } else {
      await option.click();
    }
    await (await event).setFiles(join(dir, path));
  }

  assert.equal(await page.getByText(prompt, { exact: true }).count(), 2);
  assert.equal(await recent.getAttribute('open'), null);
  const firstZone = await zone(0).boundingBox();
  const secondZone = await zone(1).boundingBox();
  assert.equal(firstZone.y, secondZone.y);
  assert.equal(firstZone.height, secondZone.height);
  assert.ok(Math.abs(firstZone.width - secondZone.width) < 1);
  assert.equal(secondZone.x - firstZone.x - firstZone.width, 1);

  const header = page.locator('header');
  const modeSelector = header.getByRole('combobox', { name: '폴더 비교 방식' });
  assert.equal(await modeSelector.inputValue(), 'automatic');
  assert.deepEqual(await modeSelector.getByRole('option').allTextContents(), [
    '빠른 비교',
    '자동 정밀 비교',
    '수동 정밀 비교',
  ]);
  assert.equal(
    await header.evaluate((el) => {
      const copy = el.cloneNode(true);
      copy.querySelector('select').remove();
      return copy.textContent.trim();
    }),
    'Diffs',
  );
  assert.equal(await header.locator('img, svg').count(), 0);
  assert.equal(await back.count(), 0);
  await trigger(0).click();
  await header.click();
  assert.equal(await trigger(0).getAttribute('aria-expanded'), 'false');
  for (const i of [0, 1]) {
    await trigger(i).press('Enter');
    const option = zone(i).getByRole('button', { name: '파일 선택' });
    await page.keyboard.press('Tab');
    assert.ok(await option.evaluate((el) => el === document.activeElement));
    await page.keyboard.press('Escape');
    assert.equal(await option.count(), 0);
    assert.equal(await trigger(i).getAttribute('aria-expanded'), 'false');
    assert.ok(await trigger(i).evaluate((el) => el === document.activeElement));
  }
  await choose(0, 'a', true, true);
  await zone(0).getByText('a', { exact: true }).waitFor();
  await trigger(0).press('Escape');
  assert.equal(await zone(0).getByText('a', { exact: true }).count(), 1);
  assert.equal(await zone(1).getByText(prompt, { exact: true }).count(), 1);
  assert.ok(await trigger(0).evaluate((el) => el === document.activeElement));
  assert.equal(await back.count(), 0);
  await drop(1, 'binary', 'b/binary');
  await page.getByText(/파일끼리/).waitFor();
  assert.equal(await zone(0).getByText('a', { exact: true }).count(), 1);
  assert.equal(await zone(1).getByText('binary', { exact: true }).count(), 1);
  await choose(1, 'b', true, true);
  const dist = page.locator('button[title="dist"]');
  const nested = page.locator('button[title="dist/nested"]');
  const leaf = page.locator('button[title="dist/nested/out.ts"]');
  await dist.waitFor();
  assert.equal(await dist.locator('[id$="-modified"]').count(), 0);
  assert.equal(
    await page.getByRole('button', { name: /^모두 (펼치기|접기)$/ }).count(),
    0,
  );
  assert.equal(
    await page
      .locator('.folder-capacity')
      .getByText('여유 공간 확인 불가', { exact: true })
      .count(),
    2,
  );
  assert.equal(await dist.getAttribute('aria-expanded'), 'false');
  assert.equal(await nested.count(), 0);
  assert.equal(
    await page.locator('button[title="only"] .right').innerText(),
    '',
  );
  await dist.locator('.right').click();
  assert.equal(await nested.locator('.left .entry').innerText(), 'nested');
  assert.equal(await leaf.count(), 0);
  await nested.press('ArrowRight');
  assert.equal(await leaf.locator('.right .entry').innerText(), 'out.ts');
  const nestedText = page.getByText('1 / 1', { exact: true });
  for (const keyboard of [false, true]) {
    if (keyboard) await leaf.press('Enter');
    else await leaf.dblclick();
    await nestedText.waitFor();
    await assertTextLanguages('typescript', 'typescript');
    assert.equal(
      await page.getByRole('group', { name: '변경 블록 반영' }).count(),
      0,
    );
    assert.equal(
      await page.getByRole('group', { name: '선택 줄 반영' }).count(),
      0,
    );
    assert.equal(
      await page.getByRole('group', { name: '문자 범위 반영' }).count(),
      0,
    );
    if (keyboard) await page.keyboard.press('Escape');
    else await back.click();
    await leaf.waitFor();
    assert.equal(await nested.getAttribute('aria-expanded'), 'true');
    assert.equal(await leaf.getAttribute('aria-pressed'), 'true');
  }
  const cells = leaf.locator(':scope > div');
  const metadata = await cells.allTextContents();
  await swap.click();
  await assertPaths('b', 'a');
  assert.deepEqual(await cells.allTextContents(), [metadata[1], metadata[0]]);
  assert.equal(await leaf.getAttribute('aria-pressed'), 'true');
  await leaf.press('Enter');
  await assertTextDirection(false);
  await assertPaths('b/dist/nested/out.ts', 'a/dist/nested/out.ts');
  await swap.click();
  await assertTextDirection(true);
  await assertPaths('a/dist/nested/out.ts', 'b/dist/nested/out.ts');
  await back.click();
  await leaf.waitFor();
  await assertPaths('a', 'b');
  assert.deepEqual(await cells.allTextContents(), metadata);
  assert.equal(await leaf.getAttribute('aria-pressed'), 'true');
  const status = page.getByRole('button', { name: /^상태:/ });
  const statusMenu = page.getByRole('menu', { name: '상태', exact: true });
  const statusItem = (name) =>
    statusMenu.getByRole('menuitemradio', { name, exact: true });
  const focused = (locator) =>
    locator.evaluate((el) => el === document.activeElement);
  async function assertStatus(label) {
    assert.equal(await status.innerText(), label);
    assert.equal(await status.getAttribute('aria-label'), `상태: ${label}`);
    assert.equal(await status.getAttribute('aria-expanded'), 'false');
    await assertStatusIcon(status);
    const { width, height } = await status.boundingBox();
    assert.deepEqual([width, height], [152, 28]);
  }

  async function chooseStatus(label) {
    await status.click();
    const item = statusItem(label);
    const shape = await statusIcon(item).innerHTML();
    await item.click();
    await assertStatus(label);
    assert.equal(await statusIcon(status).innerHTML(), shape);
    await waitForFilter(page);
  }

  await assertStatus('전체');
  await status.press('Enter');
  assert.equal(await status.getAttribute('aria-expanded'), 'true');
  assert.equal(await statusItem('전체').getAttribute('aria-checked'), 'true');
  assert.ok(await focused(statusItem('전체')));
  await page.keyboard.press('ArrowUp');
  assert.ok(await focused(statusItem('오류')));
  await page.keyboard.press('ArrowDown');
  assert.ok(await focused(statusItem('전체')));
  await page.keyboard.press('ArrowDown');
  assert.ok(await focused(statusItem('차이만')));
  assert.equal(
    await statusItem('차이만').getAttribute('aria-checked'),
    'false',
  );
  await page.keyboard.press('ArrowDown');
  assert.ok(await focused(statusItem('구성 다름')));
  await page.keyboard.press('ArrowDown');
  assert.ok(await focused(statusItem('내용 다름')));
  await page.keyboard.press('Escape');
  assert.equal(await statusMenu.count(), 0);
  await assertStatus('전체');
  assert.ok(await focused(status));
  assert.equal(await back.count(), 1);
  assert.equal(await page.locator('button[title="binary"]').count(), 1);

  const folderRecent = recent.getByRole('button', { name: '폴더: a ↔ b' });
  await returnHome(true);
  await summary.click();
  await folderRecent.click();
  await leaf.waitFor();
  assert.equal(await leaf.getAttribute('aria-pressed'), 'true');
  assert.equal(
    await page.locator('button[title="images"]').getAttribute('aria-expanded'),
    'false',
  );
  await nested.press('ArrowLeft');
  assert.equal(await leaf.count(), 0);
  await nested.locator('.left [data-folder-toggle]').click();
  assert.equal(await leaf.count(), 1);
  await nested.press('ArrowLeft');
  assert.equal(await leaf.count(), 0);
  await dist.press('ArrowLeft');
  assert.equal(await nested.count(), 0);
  await dist.press('Enter');
  assert.equal(await nested.getAttribute('aria-expanded'), 'false');
  await setGlob(page, 'Include', '**/out.ts');
  assert.equal(await nested.getAttribute('aria-expanded'), 'false');
  assert.equal(await leaf.count(), 0);
  await nested.press('ArrowRight');
  await leaf.waitFor();
  await nested.press('ArrowLeft');
  await setGlob(page, 'Include', '\n \n');
  assert.equal(await nested.getAttribute('aria-expanded'), 'false');
  assert.equal(await leaf.count(), 0);
  assert.equal(await page.locator('button[title="binary"]').count(), 1);
  await dist.click();
  await page.locator('button[title="binary"]').dblclick();
  const binaryView = page.getByRole('region', { name: '바이너리 Hex 비교' });
  await binaryView.getByText('전체 바이트 동일').waitFor();
  assert.deepEqual(
    (await binaryView.locator('.hex-bytes').allTextContents()).map((s) =>
      s.trim(),
    ),
    ['002A', '002A'],
  );
  await back.click();
  await dist.waitFor();
  assert.equal(await page.locator('button.row').count(), 7);
  const include = globEditor(page, 'Include');
  const statusBox = await status.boundingBox();
  for (const label of ['Include', 'Exclude']) {
    const box = await globButton(page, label).boundingBox();
    assert.equal(box.y, statusBox.y);
    assert.equal(box.height, statusBox.height);
  }

  const rowPath = (path) => page.locator(`button[title="${path}"]`);
  const labels = [
    '전체',
    '차이만',
    '구성 다름',
    '내용 다름',
    '왼쪽에만',
    '오른쪽에만',
    '왼쪽이 최신',
    '오른쪽이 최신',
    '수정 일시 다름',
    '동일',
    '오류',
  ];
  const viewport = page.viewportSize();
  const expectAligned = (actual, expected) =>
    assert.ok(Math.abs(actual - expected) < 1, `${actual} != ${expected}`);
  const middleY = (box) => box.y + box.height / 2;
  const boxOf = async (locator) => {
    const box = await locator.boundingBox();
    assert.ok(box);
    return box;
  };
  const background = (locator) =>
    locator.evaluate((el) => getComputedStyle(el).backgroundColor);
  for (const width of [viewport.width, 360]) {
    await page.setViewportSize({ ...viewport, width });
    let lightLayout;
    for (const colorScheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme });
      await status.click();
      await page.mouse.move(0, 0);
      const buttonBackground = await background(status);
      for (const label of ['Include', 'Exclude']) {
        assert.equal(
          buttonBackground,
          await background(globButton(page, label)),
        );
      }
      assert.equal(
        await background(statusMenu),
        await background(page.locator('.folder-tools')),
      );
      const button = await boxOf(status);
      const triggerIcon = await boxOf(statusIcon(status));
      const menu = await boxOf(statusMenu);
      expectAligned(button.width, 152);
      expectAligned(button.height, 28);
      expectAligned(middleY(triggerIcon), middleY(button));
      assert.ok(menu.x >= 0 && menu.x + menu.width <= width);
      assert.ok(menu.y >= 0 && menu.y + menu.height <= viewport.height);
      const shapes = new Map();
      const layout = [button, triggerIcon, menu];
      for (const label of labels) {
        const item = statusItem(label);
        await assertStatusIcon(item);
        const itemBox = await boxOf(item);
        const icon = await boxOf(statusIcon(item));
        expectAligned(icon.x - itemBox.x, triggerIcon.x - button.x);
        expectAligned(middleY(icon), middleY(itemBox));
        shapes.set(label, await statusIcon(item).innerHTML());
        layout.push(itemBox, icon);
      }
      assert.equal(new Set(shapes.values()).size, labels.length);
      assert.equal(await statusIcon(status).innerHTML(), shapes.get('전체'));
      await page.keyboard.press('Escape');
      for (const [path, name, color, cellBackground] of [
        ['config.ts', '내용 다름', 'rgb(152, 73, 7)', 'rgb(255, 243, 230)'],
        ['binary', '동일', 'rgb(100, 107, 118)', 'rgba(0, 0, 0, 0)'],
      ]) {
        const row = rowPath(path);
        await assertRowStatus(row, name);
        const mark = rowStatus(row);
        assert.equal(
          await row.getAttribute('aria-describedby'),
          await mark.getAttribute('id'),
        );
        assert.equal(await statusIcon(mark).innerHTML(), shapes.get(name));
        const icon = await boxOf(statusIcon(mark));
        const rowBox = await boxOf(row);
        const left = await boxOf(row.locator(':scope > .left'));
        const right = await boxOf(row.locator(':scope > .right'));
        expectAligned(right.x - (left.x + left.width), 48);
        expectAligned(
          icon.x + icon.width / 2,
          (left.x + left.width + right.x) / 2,
        );
        expectAligned(middleY(icon), middleY(rowBox));
        assert.equal(
          await mark.evaluate((el) => getComputedStyle(el).color),
          color,
        );
        assert.equal(await background(mark), cellBackground);
        layout.push(rowBox, icon);
      }
      if (colorScheme === 'light') lightLayout = layout;
      else assert.deepEqual(layout, lightLayout);
    }
  }
  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize(viewport);

  for (const [label, shown, hidden] of [
    ['구성 다름', 'images', 'a'],
    ['내용 다름', 'config.ts', 'binary'],
    ['왼쪽에만', 'a', 'b'],
    ['오른쪽에만', 'b', 'a'],
    ['동일', 'binary', 'config.ts'],
  ]) {
    await chooseStatus(label);
    assert.equal(await rowPath(shown).count(), 1);
    assert.equal(await rowPath(hidden).count(), 0);
  }
  await chooseStatus('오류');
  assert.equal(await page.locator('button.row').count(), 0);
  await chooseStatus('전체');
  await status.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  assert.ok(await focused(statusItem('차이만')));
  await page.keyboard.press('Enter');
  await assertStatus('차이만');
  assert.ok(await focused(status));
  await waitForFilter(page);
  assert.equal(await rowPath('config.ts').count(), 1);
  assert.equal(await rowPath('a').count(), 1);
  assert.equal(await rowPath('b').count(), 1);
  assert.equal(await rowPath('binary').count(), 0);
  await globButton(page, 'Include').press('Enter');
  assert.ok(await focused(include));
  await include.fill('**/*.ts\n[');
  await page.getByText(/잘못된 glob/).waitFor();
  await include.fill('**/*.ts\n\na\nb\nimages/**/shared.PNG');
  await waitForFilter(page);
  assert.ok(await focused(include));
  assert.equal(await leaf.count(), 0);
  await page.keyboard.press('Escape');
  assert.equal(await include.count(), 0);
  assert.ok(await focused(globButton(page, 'Include')));
  assert.equal(await back.count(), 1);
  await rowPath('images').press('ArrowRight');
  await rowPath('images/left').press('ArrowRight');
  await rowPath('images/right').press('ArrowRight');
  for (const path of [
    'a',
    'b',
    'images/left/shared.PNG',
    'images/right/shared.PNG',
  ]) {
    assert.equal(await rowPath(path).count(), 1);
  }

  await setGlob(page, 'Exclude', '**/dist/**\nb');
  assert.equal(await leaf.count(), 0);
  assert.equal(await rowPath('b').count(), 0);
  await chooseStatus('왼쪽에만');
  assert.equal(await rowPath('a').count(), 1);
  assert.equal(await rowPath('images/left/shared.PNG').count(), 1);
  assert.equal(await rowPath('images/right/shared.PNG').count(), 0);
  assert.equal(await rowPath('config.ts').count(), 0);
  await chooseStatus('오른쪽에만');
  assert.equal(await rowPath('images/right/shared.PNG').count(), 1);
  assert.equal(await rowPath('images/left/shared.PNG').count(), 0);
  assert.equal(await rowPath('b').count(), 0);
  await setGlob(page, 'Exclude', '**/dist/**');
  assert.equal(await rowPath('b').count(), 1);
  await chooseStatus('차이만');
  await setGlob(page, 'Include', '**/*.ts');
  const row = page.locator('button.row');
  assert.equal(await row.count(), 1);
  await row.locator('.left').click({ button: 'right' });
  await row.press('Shift+F10');
  assert.equal(await page.getByRole('menu', { name: /항목 작업/ }).count(), 0);
  for (const event of [
    { key: 'a', ctrlKey: true },
    { key: 'a', metaKey: true },
    { key: 'r', ctrlKey: true },
    { key: 'r', metaKey: true },
    { key: '®', code: 'KeyR', metaKey: true, altKey: true },
    { key: 'F5' },
    { key: 'F2' },
    { key: 'Delete' },
  ]) {
    assert.equal(await dispatchFolderKey(page, event), true);
  }
  assert.equal(
    await page
      .getByRole('button', { name: /이름 변경|휴지통으로 이동/ })
      .count(),
    0,
  );
  await row.click();
  await row.press('Enter');
  await page.getByText('1 / 2', { exact: true }).waitFor();
  await page
    .locator('.editor.modified .diffs-inline-inserted')
    .filter({ hasText: /^6$/ })
    .waitFor();
  await page.getByRole('button', { name: '↓ 다음', exact: true }).click();
  await page.getByText('2 / 2', { exact: true }).waitFor();
  await page.getByRole('button', { name: '↑ 이전', exact: true }).click();
  await page.getByText('1 / 2', { exact: true }).waitFor();
  await back.click();
  assert.equal(await row.getAttribute('aria-pressed'), 'true');

  async function drop(index, name, path, ...additional) {
    const files = await Promise.all(
      [[name, path], ...additional].map(async ([name, path]) => ({
        name,
        bytes: [...(await readFile(join(dir, path)))],
      })),
    );
    const dataTransfer = await page.evaluateHandle((files) => {
      const data = new DataTransfer();
      for (const { name, bytes } of files) {
        data.items.add(new File([new Uint8Array(bytes)], name));
      }
      return data;
    }, files);
    try {
      async function dispatch(type) {
        await zone(index).evaluate(
          (el, { type, dataTransfer }) => {
            const { right, top } = el.getBoundingClientRect();
            const clientX = right - 8;
            const clientY = top + 8;
            const target = document.elementFromPoint(clientX, clientY);
            if (!target || target.closest('.zone') !== el) {
              throw new Error('영역 모서리의 드롭 대상이 올바르지 않습니다.');
            }
            target.dispatchEvent(
              new DragEvent(type, {
                bubbles: true,
                cancelable: true,
                clientX,
                clientY,
                dataTransfer,
              }),
            );
          },
          { type, dataTransfer },
        );
      }
      await dispatch('dragover');
      await page.locator('.zone.hover').waitFor();
      assert.equal(
        await zone(1 - index).evaluate((el) => el.matches('.hover')),
        false,
      );
      await dispatch('dragleave');
      await page.locator('.zone.hover').waitFor({ state: 'detached' });
      await dispatch('dragover');
      await dispatch('drop');
      await page.locator('.zone.hover').waitFor({ state: 'detached' });
    } finally {
      await dataTransfer.dispose();
    }
  }

  await testImages({
    dir,
    drop,
    alphaBase,
    prompt,
    assertTextDirection,
    zone,
    page,
    include,
    back,
    swap,
    x,
    y,
    clear,
    assertPaths,
    returnHome,
    recent,
    summary,
    chooseStatus,
    focused,
    assertStatus,
    folderRecent,
    choose,
  });
  await testFileDrops({
    drop,
    page,
    dir,
    swap,
    assertPaths,
    assertTextLanguages,
    returnHome,
    choose,
  });
  assert.deepEqual(errors, []);
  console.log('Folder, text, and image comparison smoke test passed');
  await testDifferenceNavigation(browser, png);
  await testComparisonSessions(browser);
  await testNativeDropPairs(browser, {
    '/sample/z.png': [...png],
    '/sample/a.png': [
      ...(await image('image/png', 2, 3, {
        x: 0,
        y: 0,
        rgba: [255, 0, 0, 255],
      })),
    ],
  });
}
