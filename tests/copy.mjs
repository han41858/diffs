import assert from 'node:assert/strict';
import { setGlob } from './browser-helpers.mjs';
import { dispatchFolderKey } from './shortcuts.mjs';

async function testSyncQueue(browser, url) {
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  try {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'platform', { value: 'Win32' });
      window.isTauri = true;
      const roots = ['C:\\left', 'C:\\right'];
      const left = {
        path: 'left-only',
        status: 'left',
        left: { size: 1, modified: 10 },
      };
      const right = {
        path: 'right-only',
        status: 'right',
        right: { size: 1, modified: 10 },
      };
      const copied = { ...left, status: 'same', right: left.left };
      const mock = (window.syncQueueMock = { calls: [], online: false });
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
            case 'plugin:event|unlisten':
            case 'show_transfer_taskbar':
            case 'cancel_comparison':
              return;
            case 'choose_source':
            case 'plugin:dialog|open':
              return roots.shift();
            case 'directory':
              return true;
            case 'file_type_icon':
              return new ArrayBuffer(0);
            case 'double_click_interval_ms':
              return 500;
            case 'available_space':
              return 4096;
            case 'start_comparison':
              return { id: 'initial', rows: [left, right] };
            case 'sync_trash_available':
              return true;
            case 'prepare_transfer_review': {
              const { paths, sync, mirrorTrash } = args;
              mock.calls.push(['prepare', paths, sync, mirrorTrash]);
              return {
                id: paths[0],
                available: 4096,
                files: paths.map((path) => ({
                  path,
                  target: path,
                  size: 1,
                  exists: false,
                })),
              };
            }
            case 'approve_transfer_review':
              mock.calls.push(['approve', args.id, args.overwrite]);
              return;
            case 'cancel_transfer_review':
              return;
            case 'activate_transfer_review':
              mock.calls.push(['activate', args.id]);
              if (args.id === 'right-only') throw Error('연결 끊김');
              return { id: 7, required: 1, available: 4096 };
            case 'execute_copy':
              mock.calls.push(['execute', args.id, args.overwrite]);
              return [{ path: 'left-only', status: 'copied' }];
            case 'refresh_transfer':
              return new Promise((resolve) => {
                mock.patch = () =>
                  resolve({ rows: [copied], removed: [], errors: [] });
              });
            case 'recover_transfer_comparison':
              mock.calls.push(['recover']);
              if (!mock.online) throw Error('연결 끊김');
              return { id: 'new', rows: [copied, right] };
            default:
              throw Error(command);
          }
        },
      };
    });
    await page.goto(url);
    await page
      .getByRole('combobox', { name: '폴더 비교 방식' })
      .selectOption('quick');
    const button = (name) => page.getByRole('button', { name, exact: true });
    for (const side of ['왼쪽', '오른쪽']) {
      await button(`${side} 비교 항목 선택`).click();
    }
    const preview = page.getByRole('dialog', { name: '폴더 동기화 미리보기' });
    const mode = preview.getByRole('combobox', { name: '동기화 방향' });
    const approve = preview.getByRole('button', { name: '계획 승인 및 실행' });
    const deleteCandidates = preview.getByRole('checkbox', {
      name: '미러 삭제 후보 포함',
    });
    await button('동기화 미리보기').click();
    await mode.selectOption('mirror-left');
    assert.equal(await deleteCandidates.isChecked(), false);
    await deleteCandidates.check();
    const deleteApproval = preview.getByRole('checkbox', {
      name: /휴지통으로 이동하는 데 동의/,
    });
    await deleteApproval.waitFor();
    assert.equal(await deleteApproval.isChecked(), false);
    assert.equal(await approve.isDisabled(), true);
    await deleteApproval.check();
    assert.equal(await approve.isEnabled(), true);
    await page.keyboard.press('Escape');
    assert.deepEqual(await page.evaluate(() => window.syncQueueMock.calls), []);

    await button('동기화 미리보기').click();
    await mode.selectOption('two-way');
    await approve.click();
    await page.waitForFunction(() => window.syncQueueMock.patch);
    assert.deepEqual(await page.evaluate(() => window.syncQueueMock.calls), [
      ['prepare', ['left-only'], true, false],
      ['approve', 'left-only', []],
      ['prepare', ['right-only'], true, false],
      ['approve', 'right-only', []],
      ['activate', 'left-only'],
      ['execute', 7, []],
    ]);
    await page.evaluate(() => window.syncQueueMock.patch());
    await button('목록 다시 확인').click();
    await page.getByRole('alert').filter({ hasText: '연결 끊김' }).waitFor();
    await page.evaluate(() => {
      window.syncQueueMock.online = true;
    });
    await button('목록 다시 확인').click();
    await button('목록 다시 확인').waitFor({ state: 'hidden' });
    const queue = page.getByText('전송 대기 1건 · 대기열 중지됨', {
      exact: true,
    });
    await queue.click();
    await page.getByText('남은 상대 경로', { exact: true }).click();
    await page
      .getByRole('list', { name: '전송 대기 순서' })
      .getByText('right-only', { exact: true })
      .waitFor();
    await page
      .getByRole('status')
      .filter({ hasText: /^1개 복사 완료$/ })
      .waitFor();
    assert.deepEqual(
      await page.evaluate(() => window.syncQueueMock.calls.slice(-3)),
      [['activate', 'right-only'], ['recover'], ['recover']],
    );
  } finally {
    await page.close();
  }
}

export async function testCopy(browser, url) {
  await testSyncQueue(browser, url);
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  try {
    await page.addInitScript(() => {
      const roots = ['/left', '/right', '/other-left', '/other-right'];
      const info = { size: 1024, modified: 1700000000000 };
      const mock = { calls: [], actions: [], scans: 0, taskbar: [] };
      Object.defineProperty(navigator, 'platform', {
        get: () => mock.platform ?? 'Win32',
      });
      window.copyMock = mock;
      window.ClipboardItem = class {
        constructor(data) {
          this.data = data;
        }
      };
      Object.defineProperty(navigator, 'clipboard', {
        value: {
          async write(items) {
            if (mock.clipboardFailure) throw Error('클립보드 권한 없음');
            mock.clipboard = await (await items[0].data['text/plain']).text();
          },
        },
      });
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
            case 'plugin:event|unlisten':
              return;
            case 'choose_source':
            case 'plugin:dialog|open':
              return roots.shift();
            case 'directory':
              return true;
            case 'double_click_interval_ms':
              return 1200;
            case 'available_space': {
              const next = mock.nextSpace;
              if (next?.path === args.path) {
                delete mock.nextSpace;
                if (next.defer)
                  return new Promise((resolve) => {
                    mock.resolveSpace = resolve;
                  });
                if (next.fail) throw Error('볼륨을 조회할 수 없습니다.');
                return next.bytes;
              }
              return args.path === '/left' ? 4096 : 8192;
            }
            case 'start_comparison':
              mock.scans++;
              return {
                id: String(mock.scans),
                rows: [
                  {
                    path: 'src',
                    left_dir: true,
                    right_dir: true,
                    status: 'same',
                  },
                  {
                    path: 'src/a',
                    left: info,
                    right: mock.scans > 1 ? info : null,
                    status: mock.scans > 1 ? 'same' : 'left',
                  },
                  { path: 'src/b', left: info, right: info, status: 'changed' },
                  { path: 'src/c', left: info, right: info, status: 'changed' },
                  ...Array.from({ length: 32 }, (_, i) => ({
                    path: `src/0-${i}`,
                    left: info,
                    right: info,
                    status: 'changed',
                  })),
                  {
                    path: 'src/hidden',
                    left: info,
                    right: info,
                    status: 'same',
                  },
                  {
                    path: 'other',
                    left_dir: true,
                    right_dir: true,
                    status: 'same',
                  },
                  { path: 'other/nested', left: info, status: 'left' },
                ],
              };
            case 'cancel_comparison':
              return;
            case 'entry_action':
              (mock.entryActions ??= []).push(args);
              if (args.action === 'open') throw Error('지원하지 않는 형식');
              return args.action === 'path'
                ? `${args.roots[args.side]}/${args.path}`
                : '';
            case 'rename_entry':
              (mock.renames ??= []).push(args);
              if (args.newName === 'occupied') throw Error('이미 있는 이름');
              return {
                path: 'renamed',
                patch: {
                  rows: [
                    { path: 'other', left_dir: true, status: 'left' },
                    { path: 'renamed', right_dir: true, status: 'right' },
                  ],
                  removed: [],
                  errors: [],
                },
              };
            case 'refresh_transfer':
              if (mock.defer)
                return new Promise((resolve) => {
                  mock.resolvePatch = resolve;
                });
              if (mock.deleted)
                return {
                  rows: [],
                  removed: ['src/a'],
                  errors: [['src/c', '읽기 오류']],
                };
              return {
                rows: [
                  { path: 'src/a', left: info, right: info, status: 'same' },
                ],
                removed: [],
                errors: [],
              };
            case 'read_text':
              return {
                value: args.root === '/left' ? 'left' : 'right',
                parent: args.root,
                revision: `${args.root}/${args.key}`,
              };
            case 'prepare_copy':
              mock.calls.push(args);
              return {
                id: 7,
                files: args.paths.map((path) => ({
                  path,
                  target: path === 'src/b' ? 'src/B' : path,
                  size: mock.progressSize ?? 1024,
                  ...(mock.defer || (mock.deleted && path === 'src/a')
                    ? { changed: true, error: '외부에서 수정됨' }
                    : mock.deleted && path === 'src/c'
                      ? { error: '사전 오류' }
                      : {}),
                  exists: path !== 'src/a',
                })),
              };
            case 'execute_copy':
              mock.executions = (mock.executions ?? 0) + 1;
              mock.overwrite = args.overwrite;
              mock.controlEpoch = 0;
              mock.sendProgress = (event) => args.progress.onmessage(event);
              mock.startProgress = () =>
                mock.sendProgress({
                  index: 1,
                  bytes: 1024,
                  committed: 0,
                  path: 'src/a',
                });
              if (mock.executions > 1 && mock.progressSize === undefined)
                mock.startProgress();
              delete mock.progressSize;
              return new Promise((resolve) => {
                mock.finish = resolve;
              });
            case 'show_transfer_taskbar':
              mock.taskbar.push(args);
              if (mock.failTaskbar) {
                mock.failTaskbar = false;
                throw Error('작업표시줄 표시 실패');
              }
              return;
            case 'transfer_control': {
              mock.actions.push(args.action);
              const epoch = ++mock.controlEpoch;
              if (args.action === 'cancel')
                return new Promise((resolve) => {
                  mock.ackCancel = () => resolve(epoch);
                });
              return epoch;
            }
            default:
              throw Error(command);
          }
        },
      };
    });
    await page.goto(url);
    const button = (name) => page.getByRole('button', { name, exact: true });
    for (const side of ['왼쪽', '오른쪽']) {
      await button(side + ' 비교 항목 선택').click();
    }
    const row = (path) => page.locator('[data-row-path="' + path + '"]');
    const list = page.locator('.list');
    const footer = page.locator('.folder-capacity');
    const viewport = page.viewportSize();
    const narrow = { width: 360, height: 500 };
    async function assertIdleFooter() {
      const box = await footer.boundingBox();
      assert.ok(box.height <= 40);
      const summary = page.locator('.folder-status');
      await summary.getByText(/비교 완료 · 차이 \d+개/).waitFor();
      const statusBox = await summary.boundingBox();
      assert.ok(Math.abs(box.y + box.height - statusBox.y) <= 1);
      assert.ok(
        Math.abs(statusBox.y + statusBox.height - page.viewportSize().height) <=
          1,
      );
      assert.equal(
        await page
          .locator('.transfer-slot')
          .evaluate((slot) => slot.offsetHeight),
        0,
      );
    }
    await footer.getByText('여유 공간: 4 KiB').waitFor();
    await assertIdleFooter();
    await page.setViewportSize(narrow);
    await assertIdleFooter();
    await page.setViewportSize(viewport);
    const cell = (side, path) =>
      list.getByRole('button', {
        name: `${side} 전송 선택: ${path}`,
        exact: true,
      });
    const picked = async (locator) =>
      (await locator.getAttribute('aria-pressed')) === 'true';
    const name = (file) =>
      row(`src/${file}`).locator('.right').getByText(file, { exact: true });
    const focusPath = () =>
      page.evaluate(
        () =>
          document.activeElement?.closest('[data-row-path]')?.dataset.rowPath,
      );
    const scroll = () =>
      list.evaluate((element) => [element.scrollLeft, element.scrollTop]);
    const sizes = (path) =>
      row(path).locator('[id$="-size"]').allTextContents();
    await row('src').click();
    assert.deepEqual(await sizes('src'), ['36 KiB', '35 KiB']);
    assert.deepEqual(await sizes('other'), ['1 KiB', '0 B']);
    assert.equal(await list.getByRole('checkbox').count(), 0);
    assert.equal(await cell('오른쪽', 'src/a').count(), 0);
    const menu = page.getByRole('menu', { name: /항목 작업/ });
    const item = (name) => menu.getByRole('menuitem', { name, exact: true });
    await row('src/a').locator('.right').click({ button: 'right' });
    assert.equal(await menu.count(), 0);
    await row('src/a').locator('.right').click();
    await name('b').click();
    assert.equal(await focusPath(), 'src/b');
    const rightB = cell('오른쪽', 'src/b');
    assert.equal(await row('src/b').getAttribute('aria-label'), 'src/b');
    assert.match(
      await rightB.evaluate((button) =>
        button
          .getAttribute('aria-describedby')
          .split(' ')
          .map((id) => document.getElementById(id).textContent)
          .join(' '),
      ),
      /^1 KiB 2023-11-\d{2} \d{2}:\d{2}:\d{2}$/,
    );
    assert.equal(await picked(rightB), true);
    await rightB.press('Space');
    assert.equal(await page.locator('.copy-bar:visible').count(), 0);
    await rightB.click();
    await cell('오른쪽', 'src/c').click({ modifiers: ['Control'] });
    assert.equal(await picked(rightB), true);
    assert.equal(await picked(cell('오른쪽', 'src/c')), true);
    await rightB.click({ button: 'right' });
    await menu.waitFor();
    assert.equal(await picked(rightB), true);
    assert.equal(await picked(cell('오른쪽', 'src/c')), true);
    assert.equal(await item('이름 변경').count(), 0);
    assert.equal(await item('경로 복사').count(), 0);
    await page.keyboard.press('ArrowDown');
    assert.equal(
      await item('왼쪽으로 이동').evaluate(
        (el) => el === document.activeElement,
      ),
      true,
    );
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('Escape');
    await menu.waitFor({ state: 'hidden' });
    assert.equal(
      await rightB.evaluate((el) => el === document.activeElement),
      true,
    );
    await rightB.press('Shift+F10');
    await menu.waitFor();
    await page.locator('header').click({ position: { x: 2, y: 2 } });
    await menu.waitFor({ state: 'hidden' });
    assert.equal(
      await rightB.evaluate((el) => el === document.activeElement),
      true,
    );
    const left = button('왼쪽으로 복사');
    await page.getByRole('button', { name: /^상태:/ }).click();
    await page.getByRole('menuitemradio', { name: /차이만/ }).click();
    const waitForFilter = () =>
      list.and(page.locator('[aria-busy="false"]')).waitFor();
    await waitForFilter();
    assert.equal(await row('other').getAttribute('aria-expanded'), 'false');
    await list.evaluate((element) => {
      window.copyMock.pickChanges = 0;
      new MutationObserver((records) => {
        window.copyMock.pickChanges += records.length;
      }).observe(element, {
        subtree: true,
        attributes: true,
        attributeFilter: ['data-picked'],
      });
    });
    for (const file of ['b', 'c']) {
      const path = `src/${file}`;
      const trigger = cell('오른쪽', path);
      await trigger.scrollIntoViewIfNeeded();
      await trigger.focus();
      const before = await scroll();
      assert.ok(before[1] > 0);
      if (file === 'b') {
        // Simulate a WebView recognizing a slow double-click under a 1.2s setting.
        await name(file).click();
        await new Promise((resolve) => setTimeout(resolve, 650));
        assert.equal(await list.locator('[data-picked]').count(), 2);
        await page.mouse.down({ clickCount: 2 });
        await page.mouse.up({ clickCount: 2 });
      } else await trigger.press('Enter');
      await list.waitFor({ state: 'hidden' });
      await page.getByText('1 / 1', { exact: true }).waitFor();
      if (file === 'b') await button('뒤로 가기').click();
      else await page.keyboard.press('Escape');
      await list.waitFor();
      assert.equal(await focusPath(), path);
      assert.deepEqual(await scroll(), before);
      assert.equal(await row('src').getAttribute('aria-expanded'), 'true');
      assert.equal(await row('other').getAttribute('aria-expanded'), 'false');
      assert.equal(await row('src/hidden').count(), 0);
      assert.equal(await picked(trigger), true);
      assert.equal(await picked(cell('오른쪽', 'src/b')), true);
      assert.equal(await page.evaluate(() => window.copyMock.pickChanges), 0);
    }
    await page.getByRole('button', { name: /^상태:/ }).click();
    await page.getByRole('menuitemradio', { name: /전체/ }).click();
    await left.waitFor();
    await button('좌우 바꾸기').click();
    const right = button('오른쪽으로 복사');
    const dialog = page.getByRole('dialog');
    const summary = dialog.locator('footer > span');
    const number = summary.locator('.copy-size-number');
    const overwrite = dialog.getByRole('checkbox', { name: 'src/b 덮어쓰기' });
    const space = (text) => summary.getByText(text, { exact: true });
    const nextSpace = (options) =>
      page.evaluate((value) => (window.copyMock.nextSpace = value), options);
    const sizeColor = async (red = false) => {
      const [value, surrounding] = await number.evaluate((element) => [
        getComputedStyle(element).color,
        getComputedStyle(element.parentElement).color,
      ]);
      assert.equal(value, red ? 'rgb(173, 57, 42)' : surrounding);
    };
    const footerColors = () =>
      dialog
        .locator('footer > span > span, footer > button')
        .evaluateAll((elements) =>
          elements.map((element) => getComputedStyle(element).color),
        );
    const bulk = (name) => dialog.getByRole('button', { name, exact: true });

    await nextSpace({ path: '/left', defer: true });
    await cell('왼쪽', 'src/b').click({ button: 'right' });
    await item('오른쪽으로 복사').waitFor();
    await page.keyboard.press('Enter');
    await dialog.getByText('복사할 파일 없음').waitFor();
    await dialog
      .getByText('파일을 오른쪽 경로로 복사합니다.', { exact: true })
      .waitFor();
    assert.equal(await dialog.locator('.copy-paths[open]').count(), 0);
    await dialog.getByText('경로 및 선택 범위').click();
    assert.deepEqual(
      await dialog
        .locator('.copy-paths bdi')
        .allTextContents()
        .then((values) => values.slice(0, 2)),
      ['/right', '/left'],
    );
    await space('대상 여유 공간 확인 중…').waitFor();
    await page.waitForFunction(() => window.copyMock.resolveSpace);
    assert.equal(await button('복사').isDisabled(), true);
    assert.deepEqual(await page.evaluate(() => window.copyMock.calls[0]), {
      from: '/right',
      to: '/left',
      paths: ['src/b', 'src/c'],
    });
    await overwrite.check();
    await dialog
      .getByText('복사할 파일 1개 · 1 KiB', { exact: true })
      .waitFor();
    await sizeColor();
    assert.equal(await button('복사').isEnabled(), true);
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    await button('좌우 바꾸기').click();
    for (const file of ['a', 'b', 'c'])
      await cell('왼쪽', `src/${file}`).click({ modifiers: ['Control'] });
    assert.equal(await picked(cell('오른쪽', 'src/b')), false);
    assert.equal(await page.locator('.left[data-picked]').count(), 3);
    await page.getByText('3개 선택', { exact: true }).waitFor();
    await nextSpace({ path: '/right', bytes: 2048 });
    await right.click();
    await dialog.getByText('src/B', { exact: true }).waitFor();
    await space('대상 여유 공간: 2 KiB').waitFor();
    await dialog
      .getByText('복사할 파일 1개 · 1 KiB', { exact: true })
      .waitFor();
    assert.equal(await overwrite.isChecked(), false);
    await sizeColor();
    await page.evaluate(async () => {
      window.copyMock.resolveSpace(0);
      await new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      );
    });
    assert.equal(await space('대상 여유 공간: 2 KiB').count(), 1);
    await sizeColor();

    await overwrite.check();
    await dialog
      .getByText('복사할 파일 2개 · 2 KiB', { exact: true })
      .waitFor();
    await sizeColor();
    const unchangedColors = await footerColors();
    await bulk('모두 덮어쓰기').click();
    await dialog
      .getByText('복사할 파일 3개 · 3 KiB', { exact: true })
      .waitFor();
    await sizeColor(true);
    assert.equal(await number.textContent(), '3');
    assert.deepEqual(await footerColors(), unchangedColors);
    assert.equal(
      await summary.textContent(),
      '복사할 파일 3개 · 3 KiB · 대상 여유 공간: 2 KiB',
    );
    assert.equal(await dialog.locator('footer svg, [role="alert"]').count(), 0);
    assert.equal(await dialog.getByText(/부족|초과/).count(), 0);
    assert.equal(await button('복사').isEnabled(), true);
    await bulk('모두 건너뛰기').click();
    await dialog
      .getByText('복사할 파일 1개 · 1 KiB', { exact: true })
      .waitFor();
    await sizeColor();
    await overwrite.check();
    await button('취소').click();
    assert.equal(
      await page.evaluate(() => window.copyMock.overwrite),
      undefined,
    );
    // One byte short even though both displayed values round to 2 KiB.
    await nextSpace({ path: '/right', bytes: 2047 });
    await right.click();
    await space('대상 여유 공간: 2 KiB').waitFor();
    assert.equal(await overwrite.isChecked(), false);
    await overwrite.check();
    await dialog.getByText('복사할 파일 2개 · 2 KiB').waitFor();
    await sizeColor(true);
    await overwrite.uncheck();
    await sizeColor();
    await overwrite.check();
    await sizeColor(true);
    await list.evaluate((element) => {
      element.scrollTop = 100;
    });
    const beforeTransfer = await scroll();
    const listHeight = () => list.evaluate((element) => element.clientHeight);
    const idleHeight = await listHeight();
    await button('복사').click();
    await dialog.waitFor({ state: 'hidden' });
    const progress = page.getByRole('region', { name: '파일 전송 진행' });
    const transferStatus = progress.getByRole('status');
    const track = progress.getByRole('progressbar', { name: '전송 진행률' });
    const toggle = progress.getByRole('button', { name: /^(일시중지|계속)$/ });
    const cancel = progress.getByRole('button', { name: '취소', exact: true });
    const amount = progress.locator('.transfer-amount');
    const estimate = progress.locator('.transfer-estimate');
    const waitEstimate = (label) =>
      estimate.getByText(label, { exact: true }).waitFor();
    const noEstimate = () => estimate.waitFor({ state: 'hidden' });
    const taskbarCount = () =>
      page.evaluate(() => window.copyMock.taskbar.length);
    const waitTaskbar = (status, percent) =>
      page.waitForFunction(
        ([status, percent]) => {
          const last = window.copyMock.taskbar.at(-1)?.display;
          return last?.status === status && (last.percent ?? null) === percent;
        },
        [status, percent ?? null],
      );
    async function transferLayout() {
      const boxes = await Promise.all(
        [track, toggle, cancel, amount].map((element) => element.boundingBox()),
      );
      for (const box of boxes) {
        assert.ok(box && box.width > 0 && box.x >= 0);
        assert.ok(box.x + box.width <= page.viewportSize().width + 1);
      }
      const [, pauseBox, cancelBox, amountBox] = boxes;
      assert.ok(pauseBox.x + pauseBox.width <= cancelBox.x);
      for (const control of [pauseBox, cancelBox]) {
        assert.ok(
          amountBox.x + amountBox.width <= control.x + 1 ||
            amountBox.y + amountBox.height <= control.y + 1,
          'Transfer amount must not overlap the controls',
        );
      }
      assert.equal(
        await page
          .locator(
            '.folder-tools, .transfer, .transfer-info, .transfer-amount, .transfer > footer, .transfer > footer > button',
          )
          .evaluateAll((elements) =>
            elements.every(
              (element) =>
                element.scrollWidth <= element.clientWidth &&
                element.scrollLeft === 0,
            ),
          ),
        true,
      );
      return boxes;
    }
    async function assertTransferLayout(before) {
      const after = await transferLayout();
      for (const [i, box] of after.entries()) {
        assert.ok(Math.abs(box.x - before[i].x) <= 1);
        assert.ok(Math.abs(box.width - before[i].width) <= 1);
      }
    }
    await transferStatus.filter({ hasText: '준비 중…' }).waitFor();
    await waitTaskbar('indeterminate');
    const widePrepared = await transferLayout();
    assert.equal(await button('일시중지').isDisabled(), true);
    assert.equal(await button('취소').isDisabled(), true);
    await page.evaluate(() => {
      window.copyMock.failTaskbar = true;
      window.copyMock.startProgress();
    });
    await progress.getByText(/1 \/ 2번째 파일 · src\/a/).waitFor();
    await progress.getByText(/1 KiB \/ 2 KiB.*50%/).waitFor();
    await waitTaskbar('normal', 50);
    const firstPercentCalls = await taskbarCount();
    await assertTransferLayout(widePrepared);
    assert.deepEqual(await scroll(), beforeTransfer);
    const runningHeight = await listHeight();
    assert.ok(runningHeight < idleHeight && idleHeight - runningHeight < 72);
    assert.equal(await focusPath(), 'src/c');
    assert.equal(await right.isDisabled(), false);
    assert.equal(await button('오른쪽으로 이동').isDisabled(), false);
    assert.equal(await button('뒤로 가기').isDisabled(), true);
    assert.equal(await button('좌우 바꾸기').isDisabled(), true);
    assert.equal(await button('새로 고침').isDisabled(), true);
    const pathControls = await page
      .locator('.folder-path input')
      .evaluateAll((controls) => controls.map((control) => control.disabled));
    assert.deepEqual(pathControls, [true, true]);
    await page.keyboard.press('Escape');
    await page.keyboard.press('F5');
    await progress.waitFor();
    assert.equal(await page.evaluate(() => window.copyMock.scans), 1);
    assert.equal(await page.evaluate(() => window.copyMock.executions), 1);

    await page.setViewportSize(narrow);
    const narrowRunning = await transferLayout();
    const longPath = `src/${'long-segment-'.repeat(20)}a.ts`;
    await page.evaluate((path) => {
      window.copyMock.sendProgress({
        index: 2,
        bytes: 1024,
        committed: 1024,
        path,
      });
    }, longPath);
    const currentFile = progress.locator('.transfer-file');
    await currentFile.getByText(longPath, { exact: true }).waitFor();
    await progress.getByText(/2 \/ 2번째 파일/).waitFor();
    assert.equal(await taskbarCount(), firstPercentCalls);
    await assertTransferLayout(narrowRunning);
    assert.equal(await currentFile.getAttribute('title'), longPath);
    assert.equal(
      await currentFile.evaluate((element) => {
        return (
          element.scrollWidth > element.clientWidth &&
          getComputedStyle(element).textOverflow === 'ellipsis'
        );
      }),
      true,
    );
    await footer.getByText('여유 공간: 4 KiB').waitFor();
    await footer.getByText('여유 공간: 8 KiB').waitFor();
    await footer.getByText('선택 3개 · 3 KiB').waitFor();
    const [listBox, footerBox, progressBox, pauseBox, cancelBox] =
      await Promise.all(
        [list, footer, progress, button('일시중지'), button('취소')].map(
          (element) => element.boundingBox(),
        ),
      );
    assert.ok(listBox.height > 0);
    assert.ok(listBox.y + listBox.height <= footerBox.y + 1);
    assert.ok(footerBox.y + footerBox.height <= progressBox.y + 1);
    for (const box of [pauseBox, cancelBox]) {
      assert.ok(box.x >= 0 && box.x + box.width <= narrow.width);
      assert.ok(box.y + box.height <= narrow.height);
    }
    await button('일시중지').click();
    await transferStatus.filter({ hasText: '일시중지됨' }).waitFor();
    await waitTaskbar('paused', 50);
    await page.keyboard.press('Shift+Tab');
    assert.equal(
      await currentFile.evaluate(
        (element) =>
          element === document.activeElement &&
          getComputedStyle(element).whiteSpace === 'normal',
      ),
      true,
    );
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
    await button('일시중지').waitFor();
    await waitTaskbar('normal', 50);
    await page.setViewportSize(viewport);
    await list.evaluate((element) => {
      element.scrollTop = 0;
    });
    await list.hover();
    await page.mouse.wheel(0, 120);
    await page.waitForFunction(
      () => document.querySelector('.list').scrollTop > 0,
    );
    assert.deepEqual(await page.evaluate(() => window.copyMock.actions), [
      'pause',
      'resume',
    ]);
    assert.deepEqual(await page.evaluate(() => window.copyMock.overwrite), [
      'src/b',
    ]);
    await page.evaluate(() =>
      window.copyMock.sendProgress({
        index: 2,
        bytes: 1024,
        committed: 1024,
        path: 'src/b',
      }),
    );
    await progress.getByText(/2 \/ 2번째 파일 · src\/b/).waitFor();
    await assertTransferLayout(widePrepared);
    const scrolled = await scroll();
    await page.evaluate(() =>
      window.copyMock.finish([
        {
          path: 'src/a',
          status: 'copied',
          policy: '생성 일시 설정 미지원',
          notes: ['특수 권한 제외'],
        },
        { path: 'src/b', status: 'failed', changed: true, error: '대상 변경' },
        { path: 'src/c', status: 'skipped' },
      ]),
    );
    await progress.waitFor({ state: 'hidden' });
    await waitTaskbar('error', 50);
    await row('src/a').locator('.right .entry').waitFor();
    const resultHeight = await listHeight();
    assert.ok(resultHeight > runningHeight && resultHeight < idleHeight);
    assert.deepEqual(await scroll(), scrolled);
    assert.equal(
      await page.evaluate(
        () =>
          document.activeElement?.closest('[data-row-path]')?.dataset.rowPath,
      ),
      'src/c',
    );
    assert.equal(await page.locator('.left[data-picked]').count(), 3);
    const results = page.getByRole('dialog', { name: '복사 결과 상세' });
    const details = button('상세 보기');
    await details.click();
    await results.waitFor();
    assert.equal(await results.getByText('생성 일시 설정 미지원').count(), 1);
    assert.equal(
      await results
        .locator('li')
        .filter({ hasText: '생성 일시 설정 미지원' })
        .count(),
      0,
    );
    await results
      .locator('li')
      .filter({ hasText: 'src/a' })
      .getByText('특수 권한 제외')
      .waitFor();
    for (const text of [
      '성공',
      '실패',
      '파일 변경 감지',
      '생성 일시 설정 미지원',
      '대상 변경',
      '건너뜀',
    ])
      assert.ok((await results.textContent()).includes(text));
    await button('상세 닫기').click();
    await button('복사 결과 닫기').click();
    await waitTaskbar('none');
    await button('복사 선택 해제').click();
    const leftA = cell('왼쪽', 'src/a');
    await row('src/a').focus();
    await page.keyboard.press('Tab');
    assert.equal(
      await leftA.evaluate((input) => input === document.activeElement),
      true,
    );
    for (const checked of [true, false, true]) {
      await page.keyboard.press('Space');
      assert.equal(await picked(leftA), checked);
    }
    for (const [result, label, red] of [
      [{ bytes: 0 }, '대상 여유 공간: 0 B', true],
      [{ fail: true }, '여유 공간 확인 불가', false],
    ]) {
      await nextSpace({ path: '/right', ...result });
      await leftA.press('ContextMenu');
      await item('오른쪽으로 이동').click();
      await space(label).waitFor();
      assert.deepEqual(
        await page.evaluate(() => window.copyMock.calls.at(-1)),
        {
          from: '/left',
          to: '/right',
          paths: ['src/a'],
          moving: true,
        },
      );
      await dialog.getByText('이동할 파일 1개 · 1 KiB').waitFor();
      await dialog
        .getByText('파일을 오른쪽 경로로 옮깁니다.', { exact: true })
        .waitFor();
      await sizeColor(red);
      assert.equal(await button('이동').isEnabled(), true);
      await button('취소').click();
    }
    const gib = 1024 ** 3;
    const total = 10 * gib;
    await page.evaluate((bytes) => {
      window.copyMock.progressSize = bytes;
    }, total);
    await right.click();
    await dialog.getByText('복사할 파일 1개 · 10 GiB').waitFor();
    assert.equal(await dialog.locator('.copy-overwrite-hint').count(), 0);
    assert.equal(await dialog.getByRole('columnheader').count(), 1);
    await button('복사').click();
    await transferStatus.filter({ hasText: '준비 중…' }).waitFor();
    assert.equal(await track.evaluate((element) => element.value), 0);
    const wideLayout = await transferLayout();
    // The transfer slot's 50em threshold is 600 CSS px at its 12px font size.
    await page.setViewportSize({ ...viewport, width: 599 });
    const belowBreakpoint = await transferLayout();
    assert.ok(
      belowBreakpoint[1].y >= belowBreakpoint[0].y + belowBreakpoint[0].height,
    );
    const wideEdge = { ...viewport, width: 601 };
    await page.setViewportSize(wideEdge);
    const wideEdgeLayout = await transferLayout();
    assert.ok(
      wideEdgeLayout[1].y < wideEdgeLayout[0].y + wideEdgeLayout[0].height,
    );
    await page.setViewportSize(narrow);
    const narrowLayout = await transferLayout();
    assert.ok(wideLayout[1].y < wideLayout[0].y + wideLayout[0].height);
    assert.ok(narrowLayout[1].y >= narrowLayout[0].y + narrowLayout[0].height);

    const samples = [
      [999, '999 B', 0],
      [1536, '1.5 KiB', 0],
      [1536 * 1024, '1.5 MiB', 0],
      [960 * 1024 ** 2, '960 MiB', 9],
      [gib, '1 GiB', 10],
      [total, '10 GiB', 99],
      [total, '10 GiB', 100, total],
    ];
    async function reportProgress(
      [bytes, amount, percent, committed = 0],
      writeSample,
      failed = false,
    ) {
      await page.evaluate((event) => window.copyMock.sendProgress(event), {
        index: 1,
        path: 'src/a',
        bytes,
        committed,
        copied: bytes,
        renamed: 0,
        failed,
        write_sample: writeSample,
      });
      await progress
        .getByText(`${amount} / 10 GiB · ${percent}%`, { exact: true })
        .waitFor();
      assert.equal(await track.evaluate((element) => element.value), percent);
      await waitTaskbar('normal', percent);
      await transferStatus
        .filter({ hasText: bytes === total ? '확인 중…' : '전송 중…' })
        .waitFor();
    }
    const mib = 1024 ** 2;
    for (const [size, layout, epoch] of [
      [wideEdge, wideEdgeLayout, 0],
      [viewport, wideLayout, 0],
      [narrow, narrowLayout, 2],
    ]) {
      await page.setViewportSize(size);
      // A breakpoint can change row height. Wait for ResizeObserver and the
      // virtual list to apply the scaled offset before sampling scroll position.
      await page.waitForFunction(() => {
        const rows = document.querySelector('.list .virtual-rows');
        const item = rows?.querySelector('[aria-setsize]');
        const row = item?.querySelector('.row-controls');
        return (
          rows &&
          row &&
          Math.abs(
            rows.getBoundingClientRect().height -
              Number(item.getAttribute('aria-setsize')) *
                row.getBoundingClientRect().height,
          ) < 1
        );
      });
      const height = await listHeight();
      const focus = await focusPath();
      // Resizing can also clamp horizontal scroll or restore focus on a later
      // frame. Sample the settled viewport before sending any progress event.
      const position = await list.evaluate(async (el) => {
        let previous;
        let stable = 0;
        for (let frame = 0; frame < 120; frame++) {
          await new Promise(requestAnimationFrame);
          const current = [el.scrollLeft, el.scrollTop];
          if (previous?.every((value, i) => value === current[i])) {
            if (++stable === 3) return current;
          } else stable = 0;
          previous = current;
        }
        throw new Error('창 크기 변경 후 목록 스크롤이 안정되지 않았습니다.');
      });
      const timed = (sample, ms, generation = epoch, failed = false) =>
        reportProgress(sample, { elapsed_ms: ms, epoch: generation }, failed);
      await timed([mib, '1 MiB', 0], 1000);
      await noEstimate();
      await timed([2 * mib, '2 MiB', 0], 2000);
      await waitEstimate('1 MiB/s · 약 3시간');
      await assertTransferLayout(layout);
      await timed([4 * gib + 2 * mib, '4 GiB', 40], 3000);
      await waitEstimate('1.4 GiB/s · 약 5초');
      await assertTransferLayout(layout);
      assert.equal(await listHeight(), height);
      assert.equal(await focusPath(), focus);
      assert.deepEqual(await scroll(), position);
      // A rollback starts the sampler over, even when timed events continue.
      await timed([3 * mib, '3 MiB', 0], 4000);
      await noEstimate();
      if (size === wideEdge) {
        await timed([4 * mib, '4 MiB', 0], 5000);
        await waitEstimate('1 MiB/s · 약 3시간');
        // A full sample interval with no writes invalidates both estimates.
        // Recovery must use the new rate without smoothing in the stale one.
        await timed([4 * mib, '4 MiB', 0], 6000);
        await noEstimate();
        await timed([5 * mib, '5 MiB', 0], 6999);
        await noEstimate();
        await timed([6 * mib, '6 MiB', 0], 7000);
        await waitEstimate('2 MiB/s · 약 2시간');
        await reportProgress([6 * mib, '6 MiB', 0], undefined, true);
        await noEstimate();
        await timed([7 * mib, '7 MiB', 0], 8000, epoch, true);
        await timed([8 * mib, '8 MiB', 0], 9000, epoch, true);
        await waitEstimate('1 MiB/s');
      }
      for (const sample of samples) {
        await reportProgress(sample);
        await noEstimate();
        await assertTransferLayout(layout);
      }
      if (size === wideEdge) continue;
      await timed(samples[4], 8000);
      await timed([gib + 16 * mib, '1.02 GiB', 10], 9000);
      await waitEstimate('16 MiB/s · 약 10분');
      await toggle.click();
      await transferStatus.filter({ hasText: '일시중지됨' }).waitFor();
      await noEstimate();
      await assertTransferLayout(layout);
      await toggle.click();
      await transferStatus.filter({ hasText: '전송 중…' }).waitFor();
      await timed([gib + 32 * mib, '1.03 GiB', 10], 10000);
      await timed([gib + 48 * mib, '1.05 GiB', 10], 11000);
      await noEstimate();
      await timed([gib + 64 * mib, '1.06 GiB', 10], 100000, epoch + 2);
      await noEstimate();
      await timed([gib + 80 * mib, '1.08 GiB', 10], 101000, epoch + 2);
      await waitEstimate('16 MiB/s · 약 10분');
      await assertTransferLayout(layout);
    }
    await cancel.click();
    await transferStatus.filter({ hasText: '취소 중…' }).waitFor();
    await noEstimate();
    await assertTransferLayout(narrowLayout);
    assert.equal(await cancel.isDisabled(), true);
    await cancel.dispatchEvent('click');
    await page.waitForFunction(() => window.copyMock.ackCancel);
    await page.evaluate(() => window.copyMock.ackCancel());
    await page.setViewportSize(viewport);
    await assertTransferLayout(wideLayout);
    assert.equal(await cancel.isDisabled(), true);
    await cancel.dispatchEvent('click');
    assert.deepEqual(await page.evaluate(() => window.copyMock.actions), [
      'pause',
      'resume',
      'pause',
      'resume',
      'pause',
      'resume',
      'cancel',
    ]);
    await page.evaluate(() =>
      window.copyMock.finish([{ path: 'src/a', status: 'cancelled' }]),
    );
    await progress.waitFor({ state: 'hidden' });
    await waitTaskbar('none');
    await page
      .locator('.transfer-notice')
      .getByRole('status')
      .filter({ hasText: /취소 1개/ })
      .waitFor();
    await details.click();
    await results.getByText('취소', { exact: true }).waitFor();
    await button('상세 닫기').click();
    assert.equal(await page.evaluate(() => window.copyMock.scans), 1);
    // A vanished source changes the selection without creating a new plan.
    await cell('왼쪽', 'src/b').click({ modifiers: ['Control'] });
    await cell('왼쪽', 'src/c').click({ modifiers: ['Control'] });
    const plans = await page.evaluate(() => {
      window.copyMock.deleted = true;
      return window.copyMock.calls.length;
    });
    await nextSpace({ path: '/right', bytes: 1024 });
    await right.click();
    await dialog.getByText(/파일 변경 감지/).waitFor();
    await dialog.getByText('사전 오류', { exact: true }).waitFor();
    await row('src/a').waitFor({ state: 'detached' });
    assert.equal(await button('복사').isDisabled(), true);
    await space('대상 여유 공간: 1 KiB').waitFor();
    await bulk('모두 덮어쓰기').click();
    await dialog
      .getByText('복사할 파일 1개 · 1 KiB', { exact: true })
      .waitFor();
    await sizeColor();
    await button('취소').click();
    await page
      .locator('.transfer-notice')
      .getByRole('status')
      .filter({ hasText: /^파일 변경 감지 · 전송을 시작하지 않았습니다$/ })
      .waitFor();
    assert.equal(
      await page.evaluate(() => window.copyMock.calls.length),
      plans + 1,
    );
    assert.equal(await page.evaluate(() => window.copyMock.executions), 2);
    await details.click();
    assert.equal(await results.getByRole('listitem').count(), 1);
    await results.getByText('src/a', { exact: true }).waitFor();
    await button('상세 닫기').click();
    assert.equal(await row('src/c').getAttribute('title'), '읽기 오류');
    await row('src/c').locator('.left').click({ button: 'right' });
    assert.equal(await menu.count(), 0);
    assert.equal(await picked(cell('왼쪽', 'src/b')), true);
    await page.evaluate(() => {
      window.copyMock.defer = true;
    });
    await right.click();
    await page.waitForFunction(() => window.copyMock.resolvePatch);
    await button('취소').click();
    // A cancelled confirmation does not release an in-flight patch lock.
    assert.equal(await button('뒤로 가기').isDisabled(), true);
    await page.evaluate(() => {
      window.copyMock.resolvePatch({ rows: [], removed: [], errors: [] });
    });
    await button('뒤로 가기').click();
    for (const side of ['왼쪽', '오른쪽']) {
      await button(side + ' 비교 항목 선택').click();
    }
    await row('src').click();
    await row('src/a').waitFor();
    assert.equal(
      await page
        .locator('[data-picked], .copy-bar:visible, .copy-results')
        .count(),
      0,
    );
    assert.equal(await page.evaluate(() => window.copyMock.scans), 2);

    // Keep execution and the patch independently delayed. Selection changes
    // and another confirmation click cannot change an approved ticket.
    await page.evaluate(() => {
      const mock = window.copyMock;
      const ipc = window.__TAURI_INTERNALS__;
      const original = ipc.invoke;
      mock.defer = false;
      mock.deleted = false;
      mock.queueCalls = [];
      let ticket = 0;
      const sizes = new Map();
      ipc.invoke = async function (command, args) {
        switch (command) {
          case 'recover_transfer_comparison':
            mock.queueCalls.push(['recover', args]);
            return new Promise((resolve, reject) => {
              mock.recoveryScan = { resolve, reject };
            });
          case 'prepare_transfer_review': {
            mock.queueReview = args;
            const id = 'ticket-' + ++ticket;
            const recovered = args.baseline === 'recovered';
            const files = args.paths.map((path) => ({
              path,
              target: recovered && path === 'src/a' ? 'src/A' : path,
              size: recovered && path === 'src/c' ? 2048 : 1024,
              exists: !mock.recoveryScenario || recovered || path === 'src/b',
            }));
            sizes.set(
              id,
              files.reduce((total, file) => total + file.size, 0),
            );
            return { id, status: 'ready', available: 8192, files };
          }
          case 'approve_transfer_review':
            mock.queueCalls.push(['approve', args.id, args.overwrite]);
            return;
          case 'cancel_transfer_review':
            mock.queueCalls.push(['remove', args.id]);
            return;
          case 'activate_transfer_review':
            mock.queueCalls.push(['activate', args.id]);
            if (args.id === 'ticket-2') throw Error('대상 변경 감지');
            return {
              id: mock.recoveryScenario
                ? 90 + Number(args.id.split('-')[1])
                : 90,
              required: sizes.get(args.id),
              available: 8192,
            };
          case 'execute_copy':
            mock.queueCalls.push(['execute', args.id, args.overwrite]);
            mock.sendQueueProgress = (bytes, committed = 0, elapsed_ms) =>
              args.progress.onmessage({
                index: 1,
                path: args.id === 7 ? 'src/a' : 'src/b',
                bytes,
                committed,
                copied: bytes,
                renamed: 0,
                failed: false,
                write_sample:
                  elapsed_ms === undefined
                    ? undefined
                    : { elapsed_ms, epoch: 0 },
              });
            if (args.id === 7) mock.oldQueueProgress = mock.sendQueueProgress;
            return new Promise((resolve) => {
              mock.finishQueue = resolve;
            });
          case 'refresh_transfer':
            mock.queueCalls.push(['patch', args.id]);
            if (args.id !== 7) return { rows: [], removed: [], errors: [] };
            return new Promise((resolve, reject) => {
              mock.finishQueuePatch = resolve;
              mock.rejectQueuePatch = reject;
            });
          default:
            return original.call(this, command, args);
        }
      };
      mock.restoreQueueInvoke = () => {
        ipc.invoke = original;
      };
    });
    await cell('왼쪽', 'src/a').click();
    await button('오른쪽으로 복사').click();
    await dialog.getByRole('button', { name: '복사', exact: true }).click();
    await page.waitForFunction(() => window.copyMock.finishQueue);
    await page.evaluate(() => {
      window.copyMock.sendQueueProgress(128, 0, 1000);
      window.copyMock.sendQueueProgress(256, 0, 2000);
    });
    await waitTaskbar('normal', 25);
    await waitEstimate('128 B/s · 약 6초');
    const queueProgressCalls = await taskbarCount();
    await cell('오른쪽', 'src/b').press('Shift+F10');
    for (const name of [
      '이름 변경',
      '휴지통으로 이동',
      '기본 프로그램으로 열기',
    ]) {
      assert.equal(await item(name).isDisabled(), true);
    }
    await item('탐색기에서 보기').click();
    await page
      .getByRole('status')
      .filter({ hasText: '요청을 운영체제에 전달' })
      .waitFor();
    await cell('오른쪽', 'src/b').press('Shift+F10');
    await item('경로 복사').click();
    await page.waitForFunction(
      () => window.copyMock.clipboard === '/other-right/src/b',
    );
    await cell('오른쪽', 'src/b').press('Shift+F10');
    await item('왼쪽으로 이동').click();
    await dialog.getByRole('checkbox', { name: 'src/b 덮어쓰기' }).check();
    await dialog
      .getByRole('button', { name: '대기 등록' })
      .evaluate((element) => {
        element.click();
        element.click();
      });
    await page.getByText('전송 대기 1건', { exact: true }).waitFor();
    await cell('왼쪽', 'src/c').click();
    const review = await page.evaluate(() => window.copyMock.queueReview);
    assert.deepEqual(review, {
      baseline: '2',
      from: '/other-right',
      to: '/other-left',
      paths: ['src/b'],
      moving: true,
    });
    // Both toolbar and shortcut feed the same queue. Neither may start
    // while the first job owns the patch.
    const confirmWaiting = async () => {
      await dialog.getByRole('checkbox', { name: 'src/c 덮어쓰기' }).check();
      await dialog.getByRole('button', { name: '대기 등록' }).click();
    };
    await button('오른쪽으로 복사').click();
    await confirmWaiting();
    assert.equal(
      await dispatchFolderKey(page, {
        ctrlKey: true,
        shiftKey: true,
        key: 'R',
      }),
      false,
    );
    await confirmWaiting();
    await page.getByText('전송 대기 3건', { exact: true }).click();
    await button('3. 오른쪽으로 이동 위로').click();
    await button('2. 오른쪽으로 이동 제거').click();
    await button('2. 오른쪽으로 복사 제거').waitFor();
    assert.equal(await taskbarCount(), queueProgressCalls);
    await page.evaluate(() =>
      window.copyMock.finishQueue([{ path: 'src/a', status: 'failed' }]),
    );
    await page.waitForFunction(() => window.copyMock.finishQueuePatch);
    await waitTaskbar('error', 25);
    await noEstimate();
    assert.deepEqual(await page.evaluate(() => window.copyMock.queueCalls), [
      ['execute', 7, []],
      ['approve', 'ticket-1', ['src/b']],
      ['approve', 'ticket-2', ['src/c']],
      ['approve', 'ticket-3', ['src/c']],
      ['remove', 'ticket-3'],
      ['patch', 7],
    ]);
    await page.evaluate(() =>
      window.copyMock.finishQueuePatch({ rows: [], removed: [], errors: [] }),
    );
    await button('대기열 계속').waitFor();
    await waitTaskbar('error', 25);
    assert.deepEqual(
      await page.evaluate(() => window.copyMock.queueCalls.at(-1)),
      ['patch', 7],
    );
    await button('대기열 계속').click();
    await page.waitForFunction(() =>
      window.copyMock.queueCalls.some(
        ([command, id]) => command === 'execute' && id === 90,
      ),
    );
    assert.deepEqual(
      await page.evaluate(() => window.copyMock.queueCalls.slice(-2)),
      [
        ['activate', 'ticket-1'],
        ['execute', 90, ['src/b']],
      ],
    );
    await waitTaskbar('indeterminate');
    await page.evaluate(() => window.copyMock.sendQueueProgress(512, 0, 1000));
    await waitTaskbar('normal', 50);
    await noEstimate();
    await page.evaluate(() => window.copyMock.sendQueueProgress(768, 0, 2000));
    await waitEstimate('256 B/s · 약 1초');
    const nextJobCalls = await taskbarCount();
    await page.evaluate(() => window.copyMock.oldQueueProgress(1024, 0, 3000));
    await progress.getByText(/src\/b/).waitFor();
    await waitEstimate('256 B/s · 약 1초');
    assert.equal(await taskbarCount(), nextJobCalls);
    // An approved overwrite can publish all bytes before removing its source.
    await page.evaluate(() => window.copyMock.sendQueueProgress(1024, 1024));
    await progress.getByText('1 KiB / 1 KiB · 99%', { exact: true }).waitFor();
    await waitTaskbar('normal', 99);
    await noEstimate();
    await page.evaluate(() =>
      window.copyMock.finishQueue([{ path: 'src/b', status: 'cancelled' }]),
    );
    await page.waitForFunction(() =>
      window.copyMock.queueCalls.some(
        ([command, id]) => command === 'patch' && id === 90,
      ),
    );
    await button('대기열 계속').waitFor();
    assert.deepEqual(
      await page.evaluate(() => window.copyMock.queueCalls.at(-1)),
      ['patch', 90],
    );
    await waitTaskbar('paused');
    assert.equal(await button('뒤로 가기').isDisabled(), true);
    await button('대기열 계속').click();
    const stoppedQueue = page.locator('.transfer-queue');
    await stoppedQueue
      .getByText('대상 변경 감지')
      .waitFor({ state: 'attached' });
    await waitTaskbar('paused');
    if (!(await stoppedQueue.evaluate((el) => el.open)))
      await stoppedQueue.locator('summary').click();
    await button('1. 오른쪽으로 복사 재확인').click();
    const conflict = dialog.getByRole('checkbox', { name: 'src/c 덮어쓰기' });
    assert.equal(await conflict.isChecked(), false);
    assert.equal(
      await dialog.getByRole('button', { name: '재확인' }).isDisabled(),
      true,
    );
    await button('취소').click();
    await button('전체 대기 작업 제거').click();
    await waitTaskbar('none');
    await page.waitForFunction(
      () => !document.querySelector('button[aria-label="뒤로 가기"]').disabled,
    );
    assert.deepEqual(
      await page.evaluate(() =>
        window.copyMock.queueCalls.filter(([op]) => op === 'activate'),
      ),
      [
        ['activate', 'ticket-1'],
        ['activate', 'ticket-2'],
      ],
    );
    const queueCalls = () => page.evaluate(() => window.copyMock.queueCalls);
    await page.evaluate(() => {
      const mock = window.copyMock;
      mock.queueCalls = [];
      mock.recoveryScenario = true;
      delete mock.finishQueuePatch;
    });
    await cell('왼쪽', 'src/a').click();
    await button('오른쪽으로 복사').click();
    await dialog.getByRole('button', { name: '복사', exact: true }).click();
    await progress.waitFor();
    await cell('오른쪽', 'src/b').click();
    await button('왼쪽으로 이동').click();
    await dialog.getByRole('checkbox', { name: 'src/b 덮어쓰기' }).check();
    await dialog.getByRole('button', { name: '대기 등록' }).click();
    for (const path of ['src/c', 'src/a']) {
      await cell('왼쪽', path).click();
      await button('오른쪽으로 복사').click();
      await dialog.getByRole('button', { name: '대기 등록' }).click();
    }
    const queue = page.locator('details.transfer-queue');
    await queue.locator('summary').click();
    await page.evaluate(() =>
      window.copyMock.finishQueue([{ path: 'src/a', status: 'copied' }]),
    );
    await page.waitForFunction(() => window.copyMock.finishQueuePatch);
    const recover = button('목록 다시 확인');
    assert.equal(await recover.count(), 0);
    await page.evaluate(() =>
      window.copyMock.rejectQueuePatch(Error('패치 연결 끊김')),
    );
    await recover.waitFor();
    const comparisonMode = page.getByRole('combobox', {
      name: '폴더 비교 방식',
    });
    assert.equal(await comparisonMode.isDisabled(), true);
    const stopped = await queueCalls();
    const oldTickets = stopped
      .filter(([op]) => op === 'approve')
      .map(([, id]) => id);
    assert.deepEqual(
      stopped.filter(([op]) => op === 'remove').map(([, id]) => id),
      oldTickets,
    );
    assert.deepEqual(
      stopped.filter(([op]) => op === 'execute'),
      [['execute', 7, []]],
    );
    assert.equal(await button('대기열 계속').isDisabled(), true);
    assert.equal(await button('1. 왼쪽으로 이동 재확인').isDisabled(), true);
    for (const name of [
      '뒤로 가기',
      '좌우 바꾸기',
      '이름 변경',
      '휴지통으로 이동',
    ]) {
      assert.equal(await button(name).isDisabled(), true);
    }
    for (let attempt = 1; attempt <= 3; attempt++) {
      await recover.evaluate((element) => {
        element.click();
        element.click();
      });
      await page.waitForFunction(
        (count) =>
          window.copyMock.queueCalls.filter(([op]) => op === 'recover')
            .length === count,
        attempt,
      );
      assert.equal(await button('전체 대기 작업 제거').isDisabled(), true);
      assert.equal(await row('src/b').count(), 1);
      if (attempt < 3) {
        await page.evaluate(() =>
          window.copyMock.recoveryScan.reject(
            Error('공유에 연결하지 못했습니다.'),
          ),
        );
        await recover.getAttribute('aria-disabled').then(async () => {
          await page
            .getByRole('alert')
            .filter({ hasText: '공유에 연결하지 못했습니다.' })
            .waitFor();
        });
        await page
          .getByRole('alert')
          .filter({ hasText: '패치 연결 끊김' })
          .waitFor();
      }
    }
    const scan = (await queueCalls()).filter(([op]) => op === 'recover');
    assert.deepEqual(
      scan.map(([, args]) => args),
      Array.from({ length: 3 }, () => ({
        baseline: '2',
        left: '/other-left',
        right: '/other-right',
      })),
    );
    await page.evaluate(() => {
      const mock = window.copyMock;
      const info = { size: 1024, modified: 1700000000000 };
      mock.recoveryScan.resolve({
        id: 'recovered',
        rows: [
          { path: 'src', left_dir: true, right_dir: true, status: 'same' },
          ...['a', 'b', 'c'].map((name) => ({
            path: `src/${name}`,
            status: 'changed',
            left: { ...info, size: name === 'c' ? 2048 : 1024 },
            right: info,
          })),
          { path: 'other', left_dir: true, right_dir: true, status: 'same' },
          { path: 'other/nested', left: info, status: 'left' },
        ],
      });
      mock.oldQueueProgress(1024);
    });
    await recover.waitFor({ state: 'detached' });
    assert.equal(await comparisonMode.isDisabled(), true);
    await button('3. 오른쪽으로 복사 재확인').click();
    await dialog
      .getByRole('alert')
      .filter({ hasText: '대상 경로가 달라졌습니다' })
      .waitFor();
    await button('취소').click();
    await button('3. 오른쪽으로 복사 제거').click();
    for (const [label, path] of [
      ['1. 왼쪽으로 이동 재확인', 'src/b'],
      ['2. 오른쪽으로 복사 재확인', 'src/c'],
    ]) {
      await button(label).click();
      assert.deepEqual(await page.evaluate(() => window.copyMock.queueReview), {
        baseline: 'recovered',
        from: path === 'src/b' ? '/other-right' : '/other-left',
        to: path === 'src/b' ? '/other-left' : '/other-right',
        paths: [path],
        ...(path === 'src/b' ? { moving: true } : {}),
      });
      const overwrite = dialog.getByRole('checkbox', {
        name: `${path} 덮어쓰기`,
      });
      await overwrite.waitFor();
      assert.equal(await overwrite.isChecked(), false);
      assert.equal(
        await dialog.getByRole('button', { name: '재확인' }).isDisabled(),
        true,
      );
      await overwrite.check();
      if (path === 'src/c') await dialog.getByText(/2 KiB/).waitFor();
      await dialog.getByRole('button', { name: '재확인' }).click();
    }
    assert.equal(
      (await queueCalls()).filter(([op]) => op === 'execute').length,
      1,
    );
    await button('대기열 계속').click();
    await progress.waitFor();
    await page.evaluate(() =>
      window.copyMock.finishQueue([{ path: 'src/b', status: 'moved' }]),
    );
    await page.waitForFunction(
      () =>
        window.copyMock.queueCalls.filter(([op]) => op === 'execute').length ===
        3,
    );
    await page.evaluate(() =>
      window.copyMock.finishQueue([{ path: 'src/c', status: 'copied' }]),
    );
    await page.waitForFunction(
      () => !document.querySelector('button[aria-label="뒤로 가기"]').disabled,
    );
    assert.equal(await comparisonMode.isEnabled(), true);
    assert.equal(await comparisonMode.inputValue(), 'automatic');
    const callsAfterRecovery = await queueCalls();
    assert.deepEqual(
      callsAfterRecovery
        .filter(([op]) => op === 'execute')
        .map(([, , overwrite]) => overwrite),
      [[], ['src/b'], ['src/c']],
    );
    assert.deepEqual(
      callsAfterRecovery
        .filter(([op]) => op === 'activate')
        .map(([, id]) => id),
      callsAfterRecovery
        .filter(([op]) => op === 'approve')
        .slice(-2)
        .map(([, id]) => id),
    );
    await page.evaluate(() => window.copyMock.restoreQueueInvoke());
    await button('복사 선택 해제').click();
    await page.evaluate(() => {
      const mock = window.copyMock;
      mock.defer = false;
      mock.deleted = false;
      const ipc = window.__TAURI_INTERNALS__;
      const invoke = ipc.invoke.bind(ipc);
      ipc.invoke = async (command, args) => {
        if (command === 'prepare_trash') {
          mock.trash = args;
          return {
            id: 88,
            items: args.paths.map((path) => ({
              path,
              directory: path === 'src',
            })),
          };
        }
        if (command === 'cancel_trash') {
          mock.cancelTrash = args.id;
          return;
        }
        if (command === 'execute_trash') {
          mock.trashId = args.id;
          return [
            { path: 'src/a', status: 'trashed', message: '' },
            { path: 'src/b', status: 'failed', message: '권한 없음' },
            { path: 'src', status: 'skipped', message: '남은 항목' },
          ];
        }
        if (command === 'refresh_transfer' && args.id === 88) {
          mock.trashPatch = args;
          return { rows: [], removed: ['src/a'], errors: [] };
        }
        const answer = await invoke(command, args);
        if (command === 'prepare_copy') {
          for (const item of answer.files) {
            if (item.path === 'src' || item.path === 'other') {
              item.directory = true;
              item.size = 0;
            }
          }
        }
        return answer;
      };
    });
    const folder = cell('왼쪽', 'src');
    const glyph = folder.locator('[data-folder-toggle]');
    await glyph.click();
    assert.equal(await row('src').getAttribute('aria-expanded'), 'false');
    assert.equal(await picked(folder), false);
    await folder.getByText('src', { exact: true }).click();
    assert.equal(await picked(folder), true);
    assert.equal(await row('src').getAttribute('aria-expanded'), 'false');
    await folder.getByText('src', { exact: true }).dblclick();
    assert.equal(await row('src').getAttribute('aria-expanded'), 'true');
    assert.equal(await picked(folder), true);
    await button('Exclude').click();
    await page
      .getByRole('textbox', { name: 'Exclude 패턴' })
      .fill('src/hidden\nsrc/0-*\nsrc/c');
    await page.keyboard.press('Escape');
    await waitForFilter();
    await cell('왼쪽', 'src/b').click({ modifiers: ['Shift'] });
    assert.equal(await picked(folder), true);
    assert.equal(await picked(cell('왼쪽', 'src/a')), true);
    await cell('왼쪽', 'src/b').click({ modifiers: ['Control'] });
    assert.equal(await picked(cell('왼쪽', 'src/b')), false);
    await folder.press('ArrowLeft');
    assert.equal(await row('src').getAttribute('aria-expanded'), 'false');
    await folder.press('Control+r');
    await dialog.getByText('복사할 파일 1개 · 폴더 1개 · 1 KiB').waitFor();
    await dialog
      .getByText('선택한 항목을 오른쪽 경로로 복사합니다.', { exact: true })
      .waitFor();
    assert.deepEqual(await page.evaluate(() => window.copyMock.calls.at(-1)), {
      from: '/other-left',
      to: '/other-right',
      paths: ['src', 'src/a', 'src/b'],
    });
    assert.equal(await dialog.getByRole('checkbox').count(), 1);
    await overwrite.check();
    await dialog.getByText('복사할 파일 2개 · 폴더 1개 · 2 KiB').waitFor();
    await button('취소').click();

    await folder.press('Control+Shift+r');
    await dialog
      .getByText('선택한 항목을 오른쪽 경로로 옮깁니다.', { exact: true })
      .waitFor();
    await dialog.getByText('현재 필터에 해당하는 항목만 포함합니다.').waitFor();
    assert.equal(await dialog.locator('.copy-paths[open]').count(), 0);
    assert.equal(await overwrite.isChecked(), false);
    assert.deepEqual(await page.evaluate(() => window.copyMock.calls.at(-1)), {
      from: '/other-left',
      to: '/other-right',
      paths: ['src', 'src/a', 'src/b'],
      moving: true,
    });
    await button('취소').click();

    await folder.press('Shift+F10');
    await item('휴지통으로 이동').click();
    const modal = page.getByRole('dialog', { name: '휴지통 이동 확인' });
    await modal.getByText('파일 2개 · 폴더 1개').waitFor();
    await modal.getByText(/현재 필터/).waitFor();
    await modal.getByText(/왼쪽 ·/).waitFor();
    assert.deepEqual(await page.evaluate(() => window.copyMock.trash), {
      from: '/other-left',
      other: '/other-right',
      paths: ['src', 'src/a', 'src/b'],
    });
    await page.keyboard.press('Escape');
    await modal.waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => window.copyMock.cancelTrash), 88);
    assert.equal(await page.evaluate(() => window.copyMock.trashId), undefined);
    await folder.press('Delete');
    await modal.getByRole('button', { name: '휴지통으로 이동' }).click();
    const outcome = page.getByRole('dialog', { name: '휴지통 이동 결과' });
    await outcome.getByText('이동 완료 1개 · 건너뜀 1개 · 실패 1개').waitFor();
    await outcome.getByText(/권한 없음/).waitFor();
    await outcome.getByRole('button', { name: '닫기' }).click();
    await page.waitForFunction(() => window.copyMock.trashPatch);
    assert.equal(await page.evaluate(() => window.copyMock.trashId), 88);

    // The right side of 'other' is physically empty despite its left child.
    await button('Include').click();
    await page.getByRole('textbox', { name: 'Include 패턴' }).fill('other');
    await page.keyboard.press('Escape');
    await cell('오른쪽', 'other').click();
    await left.click();
    await dialog.getByText('복사할 파일 0개 · 폴더 1개 · 0 B').waitFor();
    await dialog
      .getByText('선택한 항목을 왼쪽 경로로 복사합니다.', { exact: true })
      .waitFor();
    assert.equal(await dialog.getByRole('checkbox').count(), 0);
    assert.deepEqual(await page.evaluate(() => window.copyMock.calls.at(-1)), {
      from: '/other-right',
      to: '/other-left',
      paths: ['other'],
    });
    assert.equal(await button('복사').isEnabled(), true);
    await button('취소').click();
    const rename = button('이름 변경');
    assert.equal(await rename.isEnabled(), true);
    await left.click();
    await button('복사').click();
    await progress.waitFor();
    await waitTaskbar('indeterminate');
    await page.evaluate(() =>
      window.copyMock.sendProgress({
        index: 1,
        path: 'other',
        bytes: 0,
        committed: 0,
      }),
    );
    await progress.getByText(/번째 항목 · other/).waitFor();
    await noEstimate();
    assert.equal(await track.getAttribute('value'), null);
    await waitTaskbar('indeterminate');
    assert.equal(await rename.isDisabled(), true);
    await cell('오른쪽', 'other').press('Shift+F10');
    await menu.waitFor();
    assert.equal(await item('왼쪽으로 복사').isEnabled(), true);
    assert.equal(await item('왼쪽으로 이동').isEnabled(), true);
    assert.equal(await item('이름 변경').isDisabled(), true);
    assert.equal(await item('휴지통으로 이동').isDisabled(), true);
    await item('이름 변경').press('Enter');
    assert.equal(await menu.isVisible(), true);
    assert.equal(await page.getByRole('dialog').count(), 0);
    await page.keyboard.press('Escape');
    await page.evaluate(() =>
      window.copyMock.finish([{ path: 'other', status: 'copied' }]),
    );
    await progress.waitFor({ state: 'hidden' });
    await waitTaskbar('none');

    const supportedCalls = await taskbarCount();
    try {
      await page.evaluate(() => {
        window.copyMock.platform = 'Linux x86_64';
      });
      await left.click();
      await button('복사').click();
      await progress.waitFor();
      await page.evaluate(() =>
        window.copyMock.finish([{ path: 'other', status: 'copied' }]),
      );
      await progress.waitFor({ state: 'hidden' });
      assert.equal(await taskbarCount(), supportedCalls);
    } finally {
      await page.evaluate(() => {
        delete window.copyMock.platform;
      });
    }
    assert.equal(
      await page.evaluate(() => {
        const calls = window.copyMock.taskbar;
        return calls.every(
          ({ revision }, i) => i === 0 || revision > calls[i - 1].revision,
        );
      }),
      true,
    );

    await button('Include').click();
    await page.getByRole('textbox', { name: 'Include 패턴' }).fill('');
    await page.keyboard.press('Escape');
    const srcRight = cell('오른쪽', 'src').getByText('src', { exact: true });
    await srcRight.click({ modifiers: ['Control'] });
    assert.equal(await rename.isDisabled(), true);
    await srcRight.click({ modifiers: ['Control'] });
    await cell('오른쪽', 'other').press('Shift+F10');
    await menu.waitFor();
    assert.equal(await item('기본 프로그램으로 열기').count(), 0);
    await item('이름 변경').click();
    const renameDialog = page.getByRole('dialog', { name: '이름 변경' });
    const newName = renameDialog.getByRole('textbox', { name: '새 이름' });
    assert.equal(await newName.inputValue(), 'other');
    await newName.press('Escape');
    await renameDialog.waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => window.copyMock.renames), undefined);

    await cell('오른쪽', 'other').press('F2');
    await newName.fill('occupied');
    await newName.press('Enter');
    await renameDialog.getByRole('alert').getByText('이미 있는 이름').waitFor();
    await newName.fill('renamed');
    await renameDialog.getByRole('button', { name: '확인' }).click();
    await renameDialog.waitFor({ state: 'hidden' });
    const renamed = cell('오른쪽', 'renamed');
    await renamed.waitFor();
    assert.equal(await picked(renamed), true);
    assert.equal(await focusPath(), 'renamed');
    assert.equal(await cell('오른쪽', 'other').count(), 0);
    assert.equal(await cell('왼쪽', 'other').count(), 1);
    assert.deepEqual(await sizes('other'), ['1 KiB']);
    assert.deepEqual(await sizes('renamed'), ['0 B']);
    assert.deepEqual(
      await page.evaluate(() => window.copyMock.renames.at(-1)),
      {
        baseline: 'recovered',
        roots: ['/other-left', '/other-right'],
        side: 1,
        path: 'other',
        newName: 'renamed',
        deferPrecision: true,
      },
    );
    await button('복사 선택 해제').click();
    assert.equal(
      await page
        .locator('.folder-actions')
        .getByRole('button', {
          name: '이름 변경',
          exact: true,
          includeHidden: true,
        })
        .isDisabled(),
      true,
    );
    assert.equal(await rename.count(), 0);
    await row('src').press('ArrowRight');
    const file = cell('왼쪽', 'src/b');
    await renamed.click();
    await file.click({ button: 'right' });
    assert.equal(await picked(renamed), false);
    assert.equal(await picked(file), true);
    await item('기본 프로그램으로 열기').click();
    await page
      .getByRole('alert')
      .filter({ hasText: '지원하지 않는 형식' })
      .waitFor();
    await renamed.press('Shift+F10');
    await item('탐색기에서 보기').click();
    await page
      .getByRole('status')
      .filter({ hasText: '요청을 운영체제에 전달' })
      .waitFor();
    await renamed.press('Shift+F10');
    const status = page.locator('.folder-status');
    const listTop = (await list.boundingBox()).y;
    const beforeNotice = await scroll();
    await item('경로 복사').click();
    await status
      .getByRole('status')
      .filter({ hasText: '경로를 복사했습니다.' })
      .waitFor();
    const capacity = await page.locator('.folder-capacity').boundingBox();
    const notice = await status.boundingBox();
    assert.ok(notice.y >= capacity.y + capacity.height - 1);
    assert.equal((await list.boundingBox()).y, listTop);
    assert.deepEqual(await scroll(), beforeNotice);
    assert.equal(await focusPath(), 'renamed');
    assert.equal(
      await page.evaluate(() => window.copyMock.clipboard),
      '/other-right/renamed',
    );
    assert.deepEqual(await page.evaluate(() => window.copyMock.entryActions), [
      ...['reveal', 'path'].map((action) => ({
        baseline: '2',
        roots: ['/other-left', '/other-right'],
        side: 1,
        path: 'src/b',
        action,
      })),
      {
        baseline: 'recovered',
        roots: ['/other-left', '/other-right'],
        side: 0,
        path: 'src/b',
        action: 'open',
      },
      {
        baseline: 'recovered',
        roots: ['/other-left', '/other-right'],
        side: 1,
        path: 'renamed',
        action: 'reveal',
      },
      {
        baseline: 'recovered',
        roots: ['/other-left', '/other-right'],
        side: 1,
        path: 'renamed',
        action: 'path',
      },
    ]);
    await page.evaluate(() => {
      window.copyMock.clipboardFailure = true;
    });
    await renamed.press('Shift+F10');
    await item('경로 복사').click();
    await status
      .getByRole('alert')
      .filter({ hasText: '클립보드 권한 없음' })
      .waitFor();
    assert.equal((await list.boundingBox()).y, listTop);
    assert.equal(await focusPath(), 'renamed');
    // Include the third file again after the filtered trash scenario.
    await setGlob(page, 'Exclude', 'src/hidden\nsrc/0-*');
    await cell('왼쪽', 'src/a').click();
    for (const path of ['src/b', 'src/c']) {
      await cell('왼쪽', path).click({ modifiers: ['Control'] });
    }
    await button('오른쪽으로 이동').click();
    await bulk('모두 덮어쓰기').click();
    await dialog.getByRole('button', { name: '이동', exact: true }).click();
    await progress.waitFor();
    const mixedProgress = (event) =>
      page.evaluate((event) => window.copyMock.sendProgress(event), {
        renamed: 1024,
        failed: false,
        ...event,
      });
    await mixedProgress({
      index: 1,
      path: 'src/a',
      bytes: 1024,
      committed: 1024,
      copied: 0,
    });
    await progress.getByText(/1 \/ 3번째 파일 · src\/a/).waitFor();
    await waitTaskbar('normal', 33);
    await noEstimate();
    for (const copied of [256, 512]) {
      await mixedProgress({
        index: 2,
        path: 'src/b',
        bytes: 1024 + copied,
        committed: 1024,
        copied,
        write_sample: { elapsed_ms: copied === 256 ? 1000 : 2000, epoch: 0 },
      });
    }
    await waitEstimate('256 B/s');
    await mixedProgress({
      index: 2,
      path: 'src/b',
      bytes: 2048,
      committed: 1024,
      copied: 1024,
    });
    await waitTaskbar('normal', 66);
    await noEstimate();
    for (const partial of [256, 512]) {
      await mixedProgress({
        index: 3,
        path: 'src/c',
        bytes: 2048 + partial,
        committed: 2048,
        copied: 1024 + partial,
        write_sample: { elapsed_ms: partial === 256 ? 3000 : 4000, epoch: 0 },
      });
    }
    await waitEstimate('256 B/s · 약 2초');
    await mixedProgress({
      index: 3,
      path: 'src/c',
      bytes: 3072,
      committed: 3072,
      copied: 2048,
    });
    await progress.getByText('3 KiB / 3 KiB · 99%', { exact: true }).waitFor();
    await waitTaskbar('normal', 99);
    await noEstimate();
    await page.evaluate(() =>
      window.copyMock.finish(
        ['src/a', 'src/b', 'src/c'].map((path) => ({ path, status: 'moved' })),
      ),
    );
    await progress.waitFor({ state: 'hidden' });
    await waitTaskbar('none');
    console.log('Synthetic Tauri transfer, rename and context menu passed');
  } finally {
    await page.close();
  }
}
