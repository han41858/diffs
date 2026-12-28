import assert from 'node:assert/strict';
import {
  url,
  globButton,
  globEditor,
  waitForFilter,
  setGlob,
  assertGlob,
  rowStatus,
  assertRowStatus,
} from './browser-helpers.mjs';
import {
  testVisibleSelectAll,
  dispatchFolderKey,
  assertFolderReloadBlocked,
  testFolderCommandKeys,
} from './shortcuts.mjs';
import {
  testFilterPublication,
  testModifiedFilters,
  testStructureFilter,
  testFolderSorting,
} from './folder-filter.mjs';

export async function testFolderRefresh(browser) {
  const roots = ['/sample/left', '/sample/right'];
  const nextRoots = ['/next/left', '/next/right'];
  const info = { size: 3, modified: 1700000000000 };
  const file = (path, status = 'changed') => ({
    path,
    status,
    left: status === 'right' ? undefined : info,
    right:
      status === 'left'
        ? undefined
        : path === 'src/m.ts'
          ? { ...info, size: 11 }
          : info,
  });
  const dir = (path) => ({
    path,
    status: 'same',
    left_dir: true,
    right_dir: true,
  });
  const unchanged = [
    dir('src'),
    dir('docs'),
    dir('dist'),
    dir('tmp'),
    file('docs/guide.md'),
    file('dist/build.ts'),
    file('tmp/cache.md'),
    file('src/ignore.txt'),
    file('src/n.md'),
    ...Array.from({ length: 40 }, (_, i) => file(`src/filler-${i}.ts`)),
  ];
  const initial = [
    ...unchanged,
    file('src/delete.ts'),
    { ...file('src/unreadable.ts', 'error'), error: '읽을 수 없습니다.' },
    file('src/m.ts', 'same'),
    file('src/z.ts', 'left'),
  ];
  const added = [...unchanged, file('src/a.ts'), file('src/zz.md')];
  const selectAllRows = [
    ...initial,
    dir('src/empty'),
    file('src/only-right.ts', 'right'),
  ];
  for (const platform of ['MacIntel', 'Win32']) {
    const refreshKey =
      platform === 'MacIntel'
        ? { key: '®', code: 'KeyR', metaKey: true, altKey: true }
        : { key: 'F5' };
    const page = await browser.newPage();
    if (platform === 'MacIntel')
      await page.setViewportSize({ width: 760, height: 500 });
    try {
      page.setDefaultTimeout(12000);
      await page.addInitScript(
        ({ platform, roots, nextRoots }) => {
          Object.defineProperty(navigator, 'platform', { value: platform });
          const mock = {
            calls: [],
            scopeRequests: [],
            pending: null,
            plans: [],
            executions: [],
            delayedSpace: [],
            cancelled: [],
            commands: [],
          };
          window.folderRefreshMock = mock;
          mock.paths = [...roots, ...nextRoots];
          const directories = new Set(['src', 'docs', 'src/empty']);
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
              mock.commands.push(command);
              switch (command) {
                case 'plugin:event|listen':
                  return 0;
                case 'plugin:event|unlisten':
                  return;
                case 'choose_source':
                case 'plugin:dialog|open':
                  return mock.paths.shift();
                case 'directory':
                  return mock.shareRoots?.includes(args.path)
                    ? { folder: true }
                    : true;
                case 'available_space': {
                  const gib = 1024 ** 3;
                  const nextIndex = nextRoots.indexOf(args.path);
                  if (nextIndex !== -1) return (4 + nextIndex) * gib;
                  if (mock.delaySpace) {
                    return new Promise((resolve) => {
                      mock.delayedSpace.push(resolve);
                    });
                  }
                  if (mock.calls.length === 1) return gib;
                  const left = args.path === roots[0];
                  if (mock.executions.length)
                    return left ? 0 : (2 + mock.executions.length) * gib;
                  if (left) throw Error('볼륨을 조회할 수 없습니다.');
                  return Math.round(5.36 * gib);
                }
                case 'start_comparison': {
                  mock.calls.push([args.left, args.right]);
                  mock.scopeRequests.push({
                    refresh: args.refresh === true,
                    exclusions: args.scanExclusions ?? null,
                  });
                  const id = String(mock.calls.length);
                  const startedAt = performance.now();
                  return new Promise((resolve, reject) => {
                    mock.pending = {
                      startedAt,
                      resolve: (rows, omitted) =>
                        resolve({ id, rows, omitted }),
                      reject,
                      report: (phase) =>
                        args.progress?.onmessage({ id, ...phase }),
                    };
                  });
                }
                case 'resolve_comparison':
                  (mock.reads ??= []).push(args.path);
                  return {
                    id: args.id,
                    row: { path: args.path, status: 'same' },
                  };
                case 'recover_transfer_comparison':
                  mock.recoveries ??= [];
                  mock.recoveries.push(args);
                  return new Promise((resolve) => {
                    mock.pending = {
                      resolve: (rows) => resolve({ id: 'recovered', rows }),
                    };
                  });
                case 'cancel_comparison':
                  mock.cancelled.push(args.id);
                  return;
                case 'refresh_transfer':
                  mock.patches ??= [];
                  mock.patches.push(args);
                  return new Promise((resolve, reject) => {
                    mock.pending = {
                      resolve: (rows) =>
                        resolve({ rows, removed: [], errors: [] }),
                      reject,
                    };
                  });
                case 'double_click_interval_ms':
                  return 500;
                case 'prepare_trash':
                  return {
                    id: 77,
                    items: args.paths.map((path) => ({
                      path,
                      directory: directories.has(path),
                    })),
                  };
                case 'cancel_trash':
                  return;
                case 'prepare_copy':
                  mock.plans.push(args);
                  return {
                    id: mock.plans.length,
                    files: args.paths.map((path) => {
                      if (directories.has(path)) {
                        return {
                          path,
                          target: path,
                          size: 0,
                          exists: true,
                          directory: true,
                        };
                      }
                      const choice = {
                        path,
                        target: path,
                        size: 3,
                        exists: path === 'src/m.ts',
                      };
                      if (args.moving || mock.executions.length) {
                        choice.exists = [
                          'src/m.ts',
                          'src/filler-0.ts',
                        ].includes(path);
                        return choice;
                      }
                      if (path === 'src/m.ts') choice.target = 'src/M.ts';
                      if (path === 'src/a.ts') {
                        choice.exists = true;
                        choice.size = 7;
                      }
                      if (path === 'src/z.ts') choice.size = 11;
                      if (path === 'src/filler-0.ts') {
                        choice.exists = true;
                        choice.size = 0;
                        choice.error = '비교 이후 파일이 변경되었습니다.';
                      }
                      return choice;
                    }),
                  };
                case 'execute_copy':
                  mock.executions.push({
                    id: args.id,
                    overwrite: args.overwrite,
                  });
                  const plan = mock.plans[args.id - 1];
                  if (mock.loseExecutionResponse)
                    throw Error('전송 결과 연결 끊김');
                  if (!plan.moving) {
                    args.progress.onmessage({
                      index: 1,
                      path: plan.paths[0],
                      bytes: 3,
                      committed: 0,
                    });
                    return new Promise((resolve) => {
                      mock.finishCopy = () =>
                        resolve(
                          plan.paths.map((path) => ({
                            path,
                            status: 'copied',
                          })),
                        );
                    });
                  }
                  return [
                    { path: 'src/z.ts', status: 'moved' },
                    { path: 'src/filler-0.ts', status: 'skipped' },
                    {
                      path: 'src/m.ts',
                      status: 'failed',
                      error: '원본 제거 실패. 양쪽에 파일이 남았습니다.',
                    },
                    { path: 'src/filler-1.ts', status: 'cancelled' },
                  ];
                default:
                  throw Error(`예상하지 않은 Tauri 명령: ${command}`);
              }
            },
          };
        },
        { platform, roots, nextRoots },
      );
      await page.goto(url);
      async function chooseFolders() {
        for (const side of ['왼쪽', '오른쪽']) {
          await page
            .getByRole('button', { name: `${side} 비교 항목 선택` })
            .click();
        }
      }
      await chooseFolders();
      const list = page.locator('.folder .list');
      const footer = page.locator('.folder-capacity');
      const selectedCapacity = footer.getByRole('status');
      const unavailable = '여유 공간 확인 불가';
      async function assertSpace(left, right) {
        for (const [index, value] of [left, right].entries()) {
          await footer
            .locator('div')
            .nth(index)
            .getByText(value, { exact: true })
            .waitFor();
        }
      }
      const row = (path) => list.locator(`[data-row-path="${path}"]`);
      const focusPath = () =>
        page.evaluate(
          () =>
            document.activeElement?.closest('[data-row-path]')?.dataset.rowPath,
        );
      const refresh = page.getByRole('button', {
        name: '새로 고침',
        exact: true,
      });
      const progress = page.getByRole('progressbar', {
        name: '폴더 비교 진행률',
      });
      const toolbar = page.getByRole('region', { name: '폴더 비교 도구' });
      const bounds = () =>
        Promise.all([toolbar.boundingBox(), list.boundingBox()]);
      async function toolbarLayout() {
        assert.equal(
          await toolbar.evaluate(
            (element) =>
              element.scrollWidth <= element.clientWidth &&
              element.scrollLeft === 0,
          ),
          true,
        );
        const [tools, rows] = await bounds();
        assert.ok(tools && rows && rows.height > 0);
        // The footer may change the list height, not its starting position.
        return [tools, rows.x, rows.y, rows.width];
      }
      const calls = () => page.evaluate(() => window.folderRefreshMock.calls);
      async function assertRefreshing(before) {
        await page.waitForFunction(() => window.folderRefreshMock.pending);
        await refresh.and(page.locator('[aria-disabled="true"]')).waitFor();
        assert.equal(await progress.count(), 0);
        if (before) assert.deepEqual(await bounds(), before);
      }
      async function shortcut() {
        assert.equal(await dispatchFolderKey(page, refreshKey), false);
      }
      async function settleScan(result, omitted) {
        await page.waitForFunction(() => window.folderRefreshMock.pending);
        await page.evaluate(
          ({ result, omitted }) => {
            const mock = window.folderRefreshMock;
            const { resolve, reject } = mock.pending;
            mock.pending = null;
            if (typeof result === 'string') reject(result);
            else resolve(result, omitted);
          },
          { result, omitted },
        );
      }
      async function respond(result, omitted) {
        await settleScan(result, omitted);
        await refresh.and(page.locator('[aria-disabled="false"]')).waitFor();
      }

      await progress.waitFor();
      assert.equal(await list.count(), 0);
      assert.equal(await page.locator('.paths').isVisible(), true);
      const initialStatus = page.locator('.initial-folder-status');
      assert.equal(await initialStatus.getByRole('status').count(), 1);
      const initialBox = await initialStatus.boundingBox();
      assert.ok(initialBox);
      assert.ok(
        Math.abs(
          initialBox.y + initialBox.height - page.viewportSize().height,
        ) < 1,
      );
      const statusText = (text) =>
        initialStatus.getByRole('status').filter({ hasText: text });
      const cancelScan = initialStatus.getByRole('button', {
        name: '폴더 비교 취소',
      });
      const retryScan = initialStatus.getByRole('button', {
        name: '폴더 비교 다시 시작',
      });
      const report = (phase) =>
        page.evaluate(
          (phase) => window.folderRefreshMock.pending.report(phase),
          phase,
        );
      await statusText(/^폴더 탐색 중 · 발견한 파일 0개$/).waitFor();
      assert.equal(await progress.getAttribute('value'), null);
      await cancelScan.click();
      await statusText('폴더 비교를 취소했습니다.').waitFor();
      await retryScan.click();
      await page.evaluate(() => {
        const mock = window.folderRefreshMock;
        mock.stale = mock.pending;
        mock.stale.report({ phase: 'started' });
      });
      await page.waitForFunction(() => {
        const mock = window.folderRefreshMock;
        return mock.calls.length === 2 && mock.cancelled.includes('1');
      });
      await report({ phase: 'scanning', left: 0, right: 0 });
      assert.equal(await list.count(), 0);
      const entry = (side, path, directory = false) => ({
        side,
        path,
        directory,
      });
      await report({
        phase: 'scanning',
        left: 1,
        right: 0,
        entries: [entry('left', 'src/m.ts'), entry('left', 'empty', true)],
      });
      await statusText(/^폴더 탐색 중 · 발견한 파일 1개$/).waitFor();
      await assertRowStatus(row('empty'), '파일 정보 확인 대기');
      assert.equal(await row('src').getAttribute('aria-expanded'), 'false');
      assert.equal(
        await cancelScan.evaluate((el) => el === document.activeElement),
        true,
      );
      const initialFilter = page.getByRole('button', { name: /^상태:/ });
      async function filterStatus(name) {
        await initialFilter.click();
        await page.getByRole('menuitemradio', { name }).click();
        await waitForFilter(page);
      }
      await filterStatus(/차이만/);
      await row('src').locator('.left [data-folder-toggle]').click();
      const early = row('src/m.ts');
      await assertRowStatus(early, '파일 정보 확인 대기');
      assert.equal(await early.locator('.row-metadata').count(), 0);
      await early.locator('button.left').focus();
      const primary =
        platform === 'MacIntel' ? { metaKey: true } : { ctrlKey: true };
      for (const key of [
        { ...primary, key: 'r' },
        { ...primary, key: 'R', shiftKey: true },
        { key: 'F2' },
        platform === 'MacIntel'
          ? { ...primary, key: 'Backspace' }
          : { key: 'Delete' },
      ]) {
        await dispatchFolderKey(page, key);
      }
      // Empty selections hide the toolbar. Check its native disabled state
      // without waiting for hidden controls in the accessibility tree.
      const actions = page.locator('.folder-actions');
      assert.equal(await actions.isVisible(), false);
      const mutations = actions.locator('.copy-action, :scope > button');
      assert.equal(await mutations.count(), 4);
      assert.equal(await actions.locator('button:enabled').count(), 0);
      await early.locator('button.left').click({ button: 'right' });
      assert.equal(await page.getByRole('menu').count(), 0);
      assert.equal(await page.locator('dialog[open]').count(), 0);
      await report({
        phase: 'scanning',
        left: 12,
        right: 8,
        entries: [
          entry('left', 'src', true),
          entry('right', 'src/m.ts'),
          entry('left', 'overlap'),
          entry('right', 'overlap', true),
        ],
      });
      await statusText(/^폴더 탐색 중 · 발견한 파일 20개$/).waitFor();
      assert.equal(await early.count(), 1);
      assert.equal(await early.locator('.right .entry').textContent(), 'm.ts');
      assert.equal(await early.locator('.row-metadata').count(), 0);
      await assertRowStatus(early, '파일 정보 확인 대기');
      const overlap = row('overlap');
      await assertRowStatus(overlap, '파일 정보 확인 대기');
      assert.equal(await overlap.count(), 1);
      assert.equal(await overlap.locator('.entry').count(), 2);
      await row('src').locator('.left [data-folder-toggle]').click();
      await filterStatus(/전체/);
      assert.equal(await progress.getAttribute('value'), null);
      await report({
        phase: 'metadata',
        completed: 0,
        total: initial.length + 3,
      });
      await statusText(/^파일 정보 비교 · 0 \//).waitFor();
      await assertRowStatus(overlap, '파일 정보 확인 대기');
      assert.equal(await progress.getAttribute('value'), '0');
      await page.evaluate((rows) => {
        const { stale } = window.folderRefreshMock;
        stale.report({
          phase: 'metadata',
          completed: 1,
          total: 1,
          rows: [{ ...rows[0], path: 'stale' }],
        });
        stale.resolve(rows);
      }, initial);
      const received = [
        ...initial.filter(({ path }) => path !== 'src/unreadable.ts'),
        { path: 'empty', left_dir: true, status: 'left' },
        {
          path: 'overlap',
          left: info,
          right_dir: true,
          status: 'error',
          error: '파일과 폴더의 경로가 겹칩니다.',
        },
      ];
      const metadataTotal = received.length + 2;
      await report({
        phase: 'metadata',
        completed: received.length,
        total: metadataTotal,
        rows: received,
      });
      await statusText(
        `파일 정보 비교 · ${received.length} / ${metadataTotal}`,
      ).waitFor();
      await assertRowStatus(overlap, '파일과 폴더의 경로가 겹칩니다.');
      assert.equal(await overlap.count(), 1);
      await assertRowStatus(row('empty'), '왼쪽에만');
      assert.equal(await row('stale').count(), 0);
      await assertRowStatus(row('src'), '구성 및 내용 다름');
      assert.equal(
        await row('src').locator('abbr[title="폴더 크기 집계 대기"]').count(),
        2,
      );
      await filterStatus(/구성 다름/);
      assert.equal(await row('src').getAttribute('aria-expanded'), 'false');
      assert.equal(await row('docs').count(), 0);
      await row('src').locator('.left [data-folder-toggle]').click();
      await row('src/z.ts').waitFor();
      assert.equal(await row('src/unreadable.ts').count(), 0);
      assert.equal(await row('src/filler-0.ts').count(), 0);
      await initialFilter.click();
      await page.getByRole('menuitemradio', { name: /전체/ }).click();
      await waitForFilter(page);
      await row('src/filler-0.ts').waitFor();
      await setGlob(page, 'Include', '**/*.ts');
      assert.equal(await row('src/n.md').count(), 0);
      const sample = row('src/filler-20.ts').locator('button.left');
      await sample.evaluate((el) => {
        el.scrollIntoView({ block: 'center' });
        el.focus({ preventScroll: true });
      });
      assert.ok(await list.evaluate((el) => el.scrollTop > 0));
      await sample.click();
      assert.equal(await list.locator('[data-picked]').count(), 0);
      await sample.click({ button: 'right' });
      await sample.press('Shift+F10');
      assert.equal(await page.getByRole('menu').count(), 0);
      assert.equal(await focusPath(), 'src/filler-20.ts');
      const sampleY = (await sample.boundingBox()).y;
      await refresh.and(page.locator('[aria-disabled="true"]')).waitFor();
      assert.deepEqual(
        await page.evaluate(() => window.folderRefreshMock.plans),
        [],
      );
      await report({
        phase: 'metadata',
        completed: metadataTotal,
        total: metadataTotal,
        rows: [
          file('src/a.ts'),
          initial.find(({ path }) => path === 'src/unreadable.ts'),
        ],
      });
      await statusText(/100%$/).waitFor();
      await row('src/a.ts').waitFor({ state: 'attached' });
      await assertRowStatus(row('src'), '오류');
      assert.ok(Math.abs((await sample.boundingBox()).y - sampleY) < 1);
      assert.equal(await focusPath(), 'src/filler-20.ts');
      assert.equal(await row('src/n.md').count(), 0);
      await setGlob(page, 'Include', '**/*.missing');
      assert.equal(await list.getByText('표시할 파일이 없습니다.').count(), 0);
      await cancelScan.evaluate((button) => {
        const { report } = window.folderRefreshMock.pending;
        const late = {
          phase: 'metadata',
          completed: 1,
          total: 1,
          rows: [{ path: 'queued.missing', left_dir: true, status: 'left' }],
        };
        report(late);
        button.click();
        report(late);
      });
      await statusText('폴더 비교를 취소했습니다.').waitFor();
      await page.evaluate(
        () => new Promise((resolve) => requestAnimationFrame(resolve)),
      );
      assert.equal(await list.count(), 0);
      await page.getByRole('button', { name: '뒤로 가기' }).click();
      await page.waitForFunction(() =>
        window.folderRefreshMock.cancelled.includes('2'),
      );
      await settleScan(initial);
      await page.locator('.zones').waitFor();
      assert.equal(await list.count(), 0);

      await chooseFolders();
      const initialError = '최초 비교용 폴더를 읽을 수 없습니다.';
      await page.waitForFunction(() => window.folderRefreshMock.pending);
      await report({
        phase: 'metadata',
        completed: 1,
        total: initial.length,
        rows: initial.slice(0, 1),
      });
      await row('src').waitFor();
      await settleScan(initialError);
      await initialStatus
        .getByRole('alert')
        .filter({ hasText: initialError })
        .waitFor();
      assert.equal(await progress.count(), 0);
      assert.equal(await list.count(), 0);
      await retryScan.click();
      await page.waitForFunction(() => window.folderRefreshMock.pending);
      await report({ phase: 'metadata', completed: 0, total: 0 });
      await statusText(/^파일 정보 비교 · 0 \/ 0$/).waitFor();
      assert.equal(await progress.count(), 0);
      await respond([]);
      const emptyStatus = page.locator('.folder-status');
      await emptyStatus
        .getByRole('status')
        .filter({ hasText: '두 폴더에 비교할 항목이 없습니다.' })
        .waitFor();
      assert.equal(await emptyStatus.getByText(/비교 완료/).count(), 0);

      await page.reload();
      await chooseFolders();
      await page.waitForFunction(() => window.folderRefreshMock.pending);
      await report({
        phase: 'metadata',
        completed: 1,
        total: initial.length,
        rows: initial.slice(0, 1),
      });
      const folderCell = row('src').locator('button.left');
      await folderCell.focus();
      await respond(selectAllRows);
      assert.equal(await focusPath(), 'src');
      assert.equal(await row('src').locator('abbr').count(), 0);
      assert.equal(await row('src').count(), 1);
      assert.equal(
        await toolbar.locator('.folder-count').textContent(),
        `4 / ${selectAllRows.length}개`,
      );
      await assertSpace('여유 공간: 1 GiB', '여유 공간: 1 GiB');
      assert.equal(await progress.count(), 0);
      await testVisibleSelectAll(page, list, platform);
      await testFolderCommandKeys(page, list, roots, platform);
      const target = row('src/m.ts');
      await rowStatus(target).click();
      const rowIndex = () =>
        target.evaluate((element) =>
          Array.from(
            element.closest('.list').querySelectorAll('[data-row-path]'),
          ).indexOf(element),
        );
      const oldIndex = await rowIndex();
      const beforeShortcut = await bounds();
      await shortcut();
      await assertRefreshing(beforeShortcut);
      await assertRowStatus(target, '동일');
      assert.equal(await row('src/delete.ts').count(), 1);
      assert.equal(await row('src/a.ts').count(), 0);
      assert.equal(await focusPath(), 'src/m.ts');
      await assertFolderReloadBlocked(page, platform === 'MacIntel');
      assert.equal(await dispatchFolderKey(page, { key: 'F2' }), true);
      assert.equal(await page.locator('dialog[open]').count(), 0);
      assert.deepEqual(await calls(), [roots, roots]);
      await respond([...added, file('src/m.ts'), file('src/z.ts', 'left')]);
      await assertSpace(unavailable, '여유 공간: 5.36 GiB');
      assert.notEqual(await rowIndex(), oldIndex);
      await assertRowStatus(target, '내용 다름');
      assert.equal(await target.getAttribute('data-current'), 'true');
      assert.equal(await row('src/delete.ts').count(), 0);
      assert.equal(await row('src/a.ts').count(), 1);
      assert.equal(await focusPath(), 'src/m.ts');
      const modifier = platform === 'MacIntel' ? 'Meta' : 'Control';
      const leftCell = (path) => row(path).locator('button.left');
      const selectedPaths = () =>
        list
          .locator('[data-picked]')
          .evaluateAll((cells) =>
            cells.map(
              (cell) => cell.closest('[data-row-path]').dataset.rowPath,
            ),
          );
      await leftCell('src/m.ts').click();
      await leftCell('src/z.ts').click({ modifiers: [modifier] });
      assert.deepEqual(await selectedPaths(), ['src/m.ts', 'src/z.ts']);
      await leftCell('src/z.ts').click({ modifiers: [modifier] });
      assert.deepEqual(await selectedPaths(), ['src/m.ts']);
      await leftCell('src/z.ts').click({
        modifiers: [modifier === 'Meta' ? 'Control' : 'Meta'],
      });
      assert.deepEqual(await selectedPaths(), ['src/z.ts']);
      await leftCell('src/m.ts').click({ modifiers: ['Shift'] });
      assert.deepEqual(await selectedPaths(), [
        'src/m.ts',
        'src/n.md',
        'src/z.ts',
      ]);
      await leftCell('src/n.md').click();
      await page.waitForFunction(
        () => document.querySelectorAll('[data-picked]').length === 1,
      );
      assert.deepEqual(await selectedPaths(), ['src/n.md']);
      await setGlob(page, 'Exclude', '**/*.md');
      await leftCell('src/z.ts').click({ modifiers: ['Shift'] });
      assert.deepEqual(await selectedPaths(), ['src/z.ts']);
      await leftCell('src/m.ts').click({ modifiers: ['Shift'] });
      assert.deepEqual(await selectedPaths(), ['src/m.ts', 'src/z.ts']);
      await target.locator('button.right').click({ modifiers: ['Shift'] });
      assert.equal(await selectedCapacity.textContent(), '선택 1개 · 11 B');
      await page.getByRole('button', { name: '복사 선택 해제' }).click();
      await setGlob(page, 'Exclude', '');
      if (platform === 'MacIntel') {
        await setGlob(page, 'Include', '**/*.ts');
        const transfer = toolbar.locator('.copy-bar:visible');
        const transferButton = (name) =>
          transfer.getByRole('button', { name, exact: true });
        const clearSelection = transferButton('복사 선택 해제');
        assert.equal(
          await page.locator('.copy-bar:visible, .copy-hint').count(),
          0,
        );
        const wideBounds = await bounds();
        assert.equal(
          await toolbar.locator('.folder-filters + .folder-actions').count(),
          1,
        );
        async function assertTransferTools(destination, count) {
          const selectionCount = transfer.getByText(`${count}개 선택`, {
            exact: true,
          });
          await selectionCount.waitFor();
          assert.equal(
            await selectionCount.evaluate(
              (element) => !element.closest('button'),
            ),
            true,
          );
          assert.equal(await clearSelection.innerText(), '선택 취소');
          const right = destination === '오른쪽';
          const colors = right
            ? ['rgb(32, 87, 190)', 'rgb(237, 244, 255)']
            : ['rgb(152, 73, 7)', 'rgb(255, 243, 230)'];
          for (const action of ['복사', '이동']) {
            const name = `${destination}으로 ${action}`;
            const button = transferButton(name);
            const text = right ? `${action} →` : `← ${action}`;
            await button.waitFor();
            assert.equal(await button.innerText(), text);
            const keys = `⌘${action === '이동' ? '⇧' : ''}${right ? 'R' : 'L'}`;
            assert.equal(
              await button.getAttribute('title'),
              `${name} (${keys})`,
            );
            assert.deepEqual(
              await button.evaluate((element) => {
                const { color, backgroundColor } = getComputedStyle(element);
                return [color, backgroundColor];
              }),
              colors,
            );
          }
        }
        const moveRight = transferButton('오른쪽으로 이동');
        const moveLeft = transferButton('왼쪽으로 이동');
        const copyRight = transferButton('오른쪽으로 복사');
        const selectLeft = (path) =>
          list
            .getByRole('button', { name: `왼쪽 전송 선택: ${path}` })
            .click({ modifiers: ['Meta'] });
        const copy = page.getByRole('dialog', { name: '파일 복사 확인' });
        const copyButton = copy.getByRole('button', {
          name: '복사',
          exact: true,
        });
        const cancelCopy = copy.getByRole('button', {
          name: '취소',
          exact: true,
        });
        const m = copy.getByRole('checkbox', { name: 'src/m.ts 덮어쓰기' });
        const a = copy.getByRole('checkbox', { name: 'src/a.ts 덮어쓰기' });
        const moveNotice = '이동에 성공한 파일은 출발 폴더에서 제거됩니다.';
        const overwriteAll = (dialog) =>
          dialog.getByRole('button', { name: '모두 덮어쓰기', exact: true });
        const skipAll = (dialog) =>
          dialog.getByRole('button', { name: '모두 건너뛰기', exact: true });
        const executions = () =>
          page.evaluate(() => window.folderRefreshMock.executions);
        async function assertTransferPaths(dialog) {
          const details = dialog.locator('.copy-paths');
          assert.equal(await details.getAttribute('open'), null);
          assert.equal(await details.locator('p').first().isVisible(), false);
          await details.getByText('경로 및 선택 범위').click();
          await details.getByText(/^선택 [0-9]+개/).waitFor();
          for (const [index, label, glyph] of [
            [0, '출발 폴더', 'folder-output'],
            [1, '대상 폴더', 'folder-input'],
          ]) {
            const path = dialog.locator('.copy-paths p').filter({
              hasText: label,
            });
            assert.equal(await path.locator('bdi').textContent(), roots[index]);
            await path
              .locator(`svg.lucide-${glyph}[aria-hidden="true"]`)
              .waitFor();
          }
        }

        await selectLeft('src/m.ts');
        assert.deepEqual(await bounds(), wideBounds);
        const regularViewport = page.viewportSize();
        await page.setViewportSize({ ...regularViewport, width: 1280 });
        await toolbarLayout();
        const buttonLayout = await toolbar
          .locator(
            '.folder-filters > div > button, .folder-actions > button, .copy-bar > button, .folder-summary > button',
          )
          .evaluateAll((buttons) =>
            buttons.map((button) => {
              const { y, height } = button.getBoundingClientRect();
              const { padding, columnGap, fontSize } = getComputedStyle(button);
              return {
                center: y + height / 2,
                height,
                padding,
                columnGap,
                fontSize,
              };
            }),
          );
        assert.equal(buttonLayout.length, 10);
        for (const button of buttonLayout) {
          const { center, height, padding, columnGap, fontSize } = button;
          assert.ok(Math.abs(center - buttonLayout[0].center) < 1);
          assert.ok(Math.abs(height - 28) < 1);
          assert.deepEqual(
            [padding, columnGap, fontSize],
            ['3px 6px', '4px', '13px'],
          );
        }
        await page.setViewportSize(regularViewport);
        await selectLeft('src/a.ts');
        assert.deepEqual(await bounds(), wideBounds);
        assert.equal(await selectedCapacity.textContent(), '선택 2개 · 6 B');
        await setGlob(page, 'Exclude', '**/a.ts');
        assert.equal(await row('src/a.ts').count(), 0);
        assert.equal(await selectedCapacity.textContent(), '선택 2개 · 6 B');
        await row('src').locator('[data-folder-toggle]').first().click();
        assert.equal(await row('src/m.ts').count(), 0);
        assert.equal(await selectedCapacity.textContent(), '선택 2개 · 6 B');
        await row('src').locator('[data-folder-toggle]').first().click();
        await setGlob(page, 'Exclude', '');
        await copyRight.click();
        await copy.getByText('복사할 파일 없음', { exact: true }).waitFor();
        await assertTransferPaths(copy);
        assert.equal(await copyButton.isDisabled(), true);
        assert.equal(await copy.getByRole('checkbox').count(), 2);
        assert.equal(await m.isChecked(), false);
        assert.equal(await a.isChecked(), false);
        assert.equal(
          await copy.getByText('덮어쓰기', { exact: true }).count(),
          1,
        );
        assert.equal(
          await copy.getByText('건너뛰기', { exact: true }).count(),
          0,
        );
        assert.equal(await copy.getByText(moveNotice).count(), 0);
        assert.deepEqual(
          await copy
            .getByRole('row')
            .filter({
              has: page.getByRole('checkbox', {
                name: 'src/m.ts 덮어쓰기',
                exact: true,
              }),
            })
            .locator('bdi')
            .allTextContents(),
          ['src/m.ts', 'src/M.ts'],
        );

        await cancelCopy.focus();
        await page.keyboard.press('Shift+Tab');
        assert.equal(
          await a.evaluate((input) => input === document.activeElement),
          true,
        );
        await page.keyboard.press('Space');
        await copy.getByText('복사할 파일 1개 · 7 B').waitFor();
        assert.equal(await copyButton.isEnabled(), true);
        assert.equal(await a.isChecked(), true);
        assert.equal(await m.isChecked(), false);
        await overwriteAll(copy).click();
        await copy.getByText('복사할 파일 2개 · 10 B').waitFor();
        assert.equal(await m.isChecked(), true);
        assert.equal(await a.isChecked(), true);
        await skipAll(copy).click();
        await copy.getByText('복사할 파일 없음', { exact: true }).waitFor();
        assert.equal(await copyButton.isDisabled(), true);
        assert.equal(await m.isChecked(), false);
        assert.equal(await a.isChecked(), false);
        assert.deepEqual(await executions(), []);
        await page.keyboard.press('Escape');
        await copy.waitFor({ state: 'hidden' });

        await selectLeft('src/z.ts');
        await selectLeft('src/filler-0.ts');
        await copyRight.click();
        await copy.getByText('복사할 파일 1개 · 11 B').waitFor();
        assert.equal(await copyButton.isEnabled(), true);
        assert.equal(await copy.getByRole('checkbox').count(), 2);
        assert.equal(await a.isChecked(), false);
        await copy
          .getByRole('row')
          .filter({ hasText: 'src/z.ts' })
          .getByText('새 파일')
          .waitFor();
        await copy
          .getByRole('row')
          .filter({ hasText: 'src/filler-0.ts' })
          .getByRole('alert')
          .filter({ hasText: '비교 이후 파일이 변경되었습니다.' })
          .waitFor();
        assert.equal(
          await m.evaluate((input) => input.closest('td').cellIndex),
          0,
        );
        await copy.getByText('src/m.ts', { exact: true }).click();
        await copy.getByText('복사할 파일 2개 · 14 B').waitFor();
        assert.equal(await m.isChecked(), true);
        await copy.getByText('src/M.ts', { exact: true }).click();
        await copy.getByText('복사할 파일 1개 · 11 B').waitFor();
        assert.equal(await m.isChecked(), false);
        await overwriteAll(copy).click();
        await copy.getByText('복사할 파일 3개 · 21 B').waitFor();
        assert.equal(
          await copy.getByRole('checkbox', { checked: true }).count(),
          2,
        );
        assert.equal(await m.isChecked(), true);
        assert.equal(await a.isChecked(), true);
        await skipAll(copy).click();
        await copy.getByText('복사할 파일 1개 · 11 B').waitFor();
        assert.equal(await m.isChecked(), false);
        assert.equal(await a.isChecked(), false);
        assert.equal(await copyButton.isEnabled(), true);
        assert.deepEqual(await executions(), []);
        await cancelCopy.click();
        await copy.waitFor({ state: 'hidden' });
        await clearSelection.click();
        assert.equal(await transfer.count(), 0);
        assert.equal(await list.locator('[data-picked]').count(), 0);
        assert.equal(await selectedCapacity.textContent(), '선택 0개 · 0 B');

        await selectLeft('src/z.ts');
        await selectLeft('src/filler-0.ts');
        await selectLeft('src/m.ts');
        await selectLeft('src/filler-1.ts');
        await rowStatus(target).click();
        const swap = page.getByRole('button', { name: '좌우 바꾸기' });
        const dialog = page.getByRole('dialog', { name: '파일 이동 확인' });
        const approve = dialog.getByRole('button', {
          name: '이동',
          exact: true,
        });
        await assertTransferTools('오른쪽', 4);
        await moveRight.click();
        assert.equal(await dialog.getByText(moveNotice).count(), 0);
        await dialog.getByText('이동할 파일 2개 · 6 B').waitFor();
        assert.deepEqual(await bounds(), wideBounds);
        assert.equal(await approve.isEnabled(), true);
        await assertTransferPaths(dialog);
        await overwriteAll(dialog).click();
        await dialog.getByText('이동할 파일 4개 · 12 B').waitFor();
        await skipAll(dialog).click();
        await dialog.getByText('이동할 파일 2개 · 6 B').waitFor();
        await dialog.getByRole('button', { name: '취소' }).click();
        await dialog.waitFor({ state: 'hidden' });
        assert.deepEqual(await calls(), [roots, roots]);
        assert.deepEqual(await executions(), []);

        await swap.click();
        await assertSpace('여유 공간: 5.36 GiB', unavailable);
        assert.equal(await selectedCapacity.textContent(), '선택 4개 · 12 B');
        await assertTransferTools('왼쪽', 4);
        assert.equal(await moveRight.count(), 0);
        await list.evaluate((element) => {
          element.scrollTop = element.scrollHeight;
        });
        const listState = () =>
          list.evaluate((element) => ({
            width: element.clientWidth,
            fromEnd:
              element.scrollHeight - element.clientHeight - element.scrollTop,
            left: element.scrollLeft,
          }));
        const before = await listState();
        assert.ok(Math.abs(before.fromEnd) <= 1);
        const idleHeight = await list.evaluate(
          (element) => element.clientHeight,
        );
        async function assertListEnd() {
          await page.waitForFunction(() => {
            const list = document.querySelector('.folder .list');
            return (
              Math.abs(
                list.scrollHeight - list.clientHeight - list.scrollTop,
              ) <= 1
            );
          });
          const { width, left } = await listState();
          assert.deepEqual(
            { width, left },
            { width: before.width, left: before.left },
          );
        }
        await moveLeft.click();
        await dialog
          .getByRole('checkbox', { name: 'src/m.ts 덮어쓰기' })
          .check();
        await dialog.getByText('이동할 파일 3개 · 9 B').waitFor();
        await approve.click();
        await assertRefreshing();
        await assertRowStatus(row('src/z.ts'), '오른쪽에만');
        assert.deepEqual(await calls(), [roots, roots]);
        assert.deepEqual(
          await page.evaluate(() => window.folderRefreshMock.patches),
          [{ id: 4, left: roots[0], right: roots[1], deferPrecision: true }],
        );
        assert.deepEqual(
          await page.evaluate(() => window.folderRefreshMock.plans.at(-1)),
          {
            from: roots[0],
            to: roots[1],
            paths: [
              'src/z.ts',
              'src/filler-0.ts',
              'src/m.ts',
              'src/filler-1.ts',
            ],
            moving: true,
          },
        );
        assert.deepEqual(
          await page.evaluate(() => window.folderRefreshMock.executions),
          [{ id: 4, overwrite: ['src/m.ts'] }],
        );
        const notice = page.locator('.transfer-notice');
        const mixed = notice.getByRole('status').filter({
          hasText: /^이동 결과 · 성공 1개 · 건너뜀 1개 · 실패 1개 · 취소 1개$/,
        });
        await mixed.waitFor();
        await assertSpace('여유 공간: 3 GiB', '여유 공간: 0 B');
        await assertListEnd();
        assert.equal(await focusPath(), 'src/m.ts');
        const viewport = page.viewportSize();
        await page.setViewportSize({ width: 360, height: viewport.height });
        const listBox = await list.boundingBox();
        const footerBox = await footer.boundingBox();
        const noticeBox = await notice.boundingBox();
        const toolbarBox = await toolbar.boundingBox();
        assert.ok(listBox && footerBox && noticeBox && toolbarBox);
        assert.ok(listBox.height > 0);
        assert.ok(listBox.y >= toolbarBox.y + toolbarBox.height - 1);
        assert.ok(footerBox.y >= listBox.y + listBox.height - 1);
        assert.ok(noticeBox.y >= footerBox.y + footerBox.height - 1);
        assert.ok(noticeBox.y + noticeBox.height <= viewport.height);
        assert.equal(
          await list.evaluate((element) => {
            element.scrollTop = element.scrollHeight;
            const last = element.lastElementChild.getBoundingClientRect();
            return last.bottom <= element.getBoundingClientRect().bottom + 1;
          }),
          true,
        );
        await page.setViewportSize(viewport);

        const parentStamp = await page.evaluate(() =>
          new Date(2024, 0, 2, 3, 4, 5).getTime(),
        );
        const parentTimes = () =>
          row('src').locator('[id$="-modified"]').allTextContents();
        const movedParent = {
          ...dir('src'),
          left_dir_modified: parentStamp,
          right_dir_modified: parentStamp + 1000,
        };
        await respond([
          movedParent,
          file('src/m.ts'),
          file('src/z.ts', 'right'),
        ]);
        await assertRowStatus(row('src/z.ts'), '왼쪽에만');
        assert.deepEqual(await parentTimes(), [
          '2024-01-02 03:04:06',
          '2024-01-02 03:04:05',
        ]);
        assert.equal(await row('src').getAttribute('aria-expanded'), 'true');
        assert.equal(await focusPath(), 'src/m.ts');
        await assertListEnd();
        await page.mouse.move(0, 0);
        await new Promise((resolve) => setTimeout(resolve, 5200));
        assert.equal(await mixed.isVisible(), true);

        const detailButton = notice.getByRole('button', { name: '상세 보기' });
        const closeResult = notice.getByRole('button', {
          name: '이동 결과 닫기',
        });
        await closeResult.focus();
        await page.keyboard.press('Shift+Tab');
        const isFocused = (locator) =>
          locator.evaluate((element) => element === document.activeElement);
        assert.equal(await isFocused(detailButton), true);
        await page.keyboard.press('Enter');
        const result = page.getByRole('dialog', { name: '이동 결과 상세' });
        for (const text of [
          '성공 src/z.ts',
          '실패 src/m.ts',
          '건너뜀 src/filler-0.ts',
          '취소 src/filler-1.ts',
        ]) {
          await result
            .getByRole('listitem')
            .filter({ hasText: text })
            .waitFor();
        }
        await result
          .getByRole('listitem')
          .filter({ hasText: '실패 src/m.ts' })
          .getByText('원본 제거 실패. 양쪽에 파일이 남았습니다.')
          .waitFor();
        await page.keyboard.press('Escape');
        await result.waitFor({ state: 'hidden' });
        assert.equal(await isFocused(detailButton), true);
        await page.keyboard.press('Tab');
        assert.equal(await isFocused(closeResult), true);
        await page.keyboard.press('Enter');
        await mixed.waitFor({ state: 'hidden' });
        assert.equal(await focusPath(), 'src/m.ts');
        await assertListEnd();

        const beforeTransfer = await toolbarLayout();
        await page.getByRole('button', { name: '왼쪽으로 복사' }).click();
        await overwriteAll(copy).click();
        assert.deepEqual(await toolbarLayout(), beforeTransfer);
        await copy.getByText('복사할 파일 3개 · 9 B').waitFor();
        assert.equal((await executions()).length, 1);
        await copyButton.click();
        await copy.waitFor({ state: 'hidden' });
        const progress = page.getByRole('region', { name: '파일 전송 진행' });
        await progress.getByText(/1 \/ 3번째 파일/).waitFor();
        await progress.getByText(/3 B \/ 9 B.*33%/).waitFor();
        assert.deepEqual(await toolbarLayout(), beforeTransfer);
        await assertListEnd();
        assert.equal(await focusPath(), 'src/m.ts');
        await page.evaluate(() => window.folderRefreshMock.finishCopy());
        await progress.waitFor({ state: 'hidden' });
        await assertRefreshing();
        assert.deepEqual((await executions()).at(-1).overwrite.sort(), [
          'src/filler-0.ts',
          'src/m.ts',
        ]);
        assert.deepEqual(
          await page.evaluate(() =>
            window.folderRefreshMock.plans.at(-1).paths.slice().sort(),
          ),
          ['src/filler-0.ts', 'src/filler-1.ts', 'src/m.ts'],
        );
        const success = notice.getByRole('status').filter({
          hasText: /^3개 복사 완료$/,
        });
        await success.waitFor();
        assert.deepEqual(await toolbarLayout(), beforeTransfer);
        assert.equal(await focusPath(), 'src/m.ts');
        await assertListEnd();
        await respond([
          { ...movedParent, right_dir_modified: parentStamp + 2000 },
          file('src/m.ts', 'same'),
        ]);
        assert.deepEqual(await parentTimes(), [
          '2024-01-02 03:04:07',
          '2024-01-02 03:04:05',
        ]);
        assert.deepEqual(await calls(), [roots, roots]);
        await page.mouse.move(0, 0);
        await success.waitFor({ state: 'hidden' });
        assert.equal(await focusPath(), 'src/m.ts');
        await assertListEnd();
        assert.equal(
          await list.evaluate((element) => element.clientHeight),
          idleHeight,
        );
        await assertGlob(page, 'Include', '**/*.ts');

        await page.setViewportSize({ width: 360, height: 640 });
        if (await clearSelection.count()) await clearSelection.click();
        const narrowLayout = toolbarLayout;
        const narrowBounds = await narrowLayout();
        const excludeButton = globButton(page, 'Exclude');
        await excludeButton.press('Tab');
        const syncPreview = toolbar.getByRole('button', {
          name: '동기화 미리보기',
        });
        assert.equal(await isFocused(syncPreview), true);
        await syncPreview.press('Tab');
        const pathSearch = toolbar.getByRole('searchbox');
        assert.equal(await isFocused(pathSearch), true);
        await pathSearch.press('Tab');
        assert.equal(await isFocused(refresh), true);
        const hitTest = (locator) =>
          locator.evaluate((element) => {
            const { x, y, width, height } = element.getBoundingClientRect();
            return element.contains(
              document.elementFromPoint(x + width / 2, y + height / 2),
            );
          });
        for (const label of ['Include', 'Exclude']) {
          const trigger = globButton(page, label);
          await trigger.click();
          const editor = globEditor(page, label);
          assert.equal(await hitTest(editor), true);
          assert.equal(await isFocused(editor), true);
          assert.deepEqual(await narrowLayout(), narrowBounds);
          await editor.press('Escape');
          assert.equal(await isFocused(trigger), true);
        }
        const statusButton = toolbar.getByRole('button', { name: /^상태:/ });
        await statusButton.press('ArrowDown');
        const currentStatus = page.getByRole('menuitemradio', {
          checked: true,
        });
        assert.equal(await hitTest(currentStatus), true);
        assert.deepEqual(await narrowLayout(), narrowBounds);
        await currentStatus.press('Escape');
        assert.equal(await isFocused(statusButton), true);

        await swap.click();
        await row('src').locator('button.right').click();
        await assertTransferTools('왼쪽', 1);
        assert.deepEqual(await narrowLayout(), narrowBounds);
        await list
          .getByRole('button', { name: '오른쪽 전송 선택: src/m.ts' })
          .click({ modifiers: ['Meta'] });
        await assertTransferTools('왼쪽', 2);
        assert.deepEqual(await narrowLayout(), narrowBounds);
        await clearSelection.click();
        assert.deepEqual(await narrowLayout(), narrowBounds);
        await list
          .getByRole('button', { name: '오른쪽 전송 선택: src/m.ts' })
          .click();
        await swap.click();
        await assertTransferTools('오른쪽', 1);
        assert.deepEqual(await narrowLayout(), narrowBounds);
        await excludeButton.focus();
        for (const button of [
          copyRight,
          moveRight,
          clearSelection,
          toolbar.getByRole('button', { name: '이름 변경', exact: true }),
          toolbar.getByRole('button', { name: '휴지통으로 이동', exact: true }),
          syncPreview,
          pathSearch,
          refresh,
        ]) {
          await page.keyboard.press('Tab');
          assert.equal(await isFocused(button), true);
          assert.equal(await hitTest(button), true);
        }
        await copyRight.click();
        await copy.waitFor();
        assert.deepEqual(await narrowLayout(), narrowBounds);
        await cancelCopy.click();
        await copy.waitFor({ state: 'hidden' });
        await clearSelection.click();
        assert.equal(await transfer.count(), 0);
        assert.deepEqual(await narrowLayout(), narrowBounds);
        await setGlob(page, 'Include', '');
        const bulkRows = Array.from({ length: 1200 }, (_, index) =>
          file(`item-${String(index).padStart(4, '0')}.ts`),
        );
        await refresh.click();
        await respond(bulkRows);
        assert.deepEqual(await narrowLayout(), narrowBounds);
        // Refresh restores the previous scroll offset; reveal the first virtual row.
        await list.evaluate((element) => {
          element.scrollTop = 0;
        });
        const firstBulkCell = row('item-0000.ts').locator('button.left');
        await firstBulkCell.waitFor();
        await firstBulkCell.click();
        await page.keyboard.press('Meta+a');
        await assertTransferTools('오른쪽', bulkRows.length);
        assert.deepEqual(await narrowLayout(), narrowBounds);
        await clearSelection.click();
        assert.deepEqual(await narrowLayout(), narrowBounds);
        continue;
      }

      const include = '**/*.ts\n**/*.md';
      const exclude = '**/dist/**\n**/tmp/**';
      await setGlob(page, 'Include', include);
      await setGlob(page, 'Exclude', exclude);
      await page.getByRole('button', { name: /^상태:/ }).click();
      await page.getByRole('menuitemradio', { name: /차이만/ }).click();
      await waitForFilter(page);
      await row('docs').locator('[data-folder-toggle]').first().click();
      await rowStatus(target).click();
      await page.getByRole('button', { name: '좌우 바꾸기' }).click();
      const scrollTop = await list.evaluate((element) => {
        element.scrollTop = 160;
        return element.scrollTop;
      });
      assert.ok(scrollTop > 0);
      const reversed = [roots[1], roots[0]];
      const swappedRows = [...added, file('src/z.ts', 'right')];
      const beforeClick = await bounds();
      await refresh.click();
      await assertRefreshing(beforeClick);
      assert.deepEqual(await calls(), [roots, roots, reversed]);
      await respond([...swappedRows, file('src/m.ts')]);
      assert.equal(
        await list.evaluate((element) => element.scrollTop),
        scrollTop,
      );
      assert.equal(await target.getAttribute('data-current'), 'true');
      assert.equal(await row('src').getAttribute('aria-expanded'), 'true');
      assert.equal(await row('docs').getAttribute('aria-expanded'), 'false');
      assert.equal(await row('docs/guide.md').count(), 0);
      await assertRowStatus(row('src/z.ts'), '오른쪽에만');
      for (const path of ['dist/build.ts', 'tmp/cache.md', 'src/ignore.txt']) {
        assert.equal(await row(path).count(), 0);
      }
      await assertGlob(page, 'Include', include);
      await assertGlob(page, 'Exclude', exclude);
      await page.getByRole('button', { name: /^상태:.*차이만/ }).waitFor();

      await target.focus();
      const beforeKeyRefresh = await bounds();
      await shortcut();
      await assertRefreshing(beforeKeyRefresh);
      await respond([...swappedRows, file('src/m.ts', 'same')]);
      assert.equal(await target.count(), 0);
      assert.equal(await focusPath(), 'src/n.md');

      const [toolbarBeforeError, listBeforeError] = await bounds();
      const scrollBeforeError = await list.evaluate((el) => el.scrollTop);
      await shortcut();
      await assertRefreshing();
      await respond('폴더를 읽을 수 없습니다.');
      const error = page
        .locator('.folder-status')
        .getByRole('alert')
        .filter({ hasText: '읽을 수 없습니다' });
      await error.waitFor();
      const [toolbarWithError, listWithError] = await bounds();
      const footerWithError = await footer.boundingBox();
      const errorBox = await error.boundingBox();
      assert.deepEqual(toolbarWithError, toolbarBeforeError);
      assert.equal(listWithError.y, listBeforeError.y);
      assert.ok(errorBox.y >= footerWithError.y + footerWithError.height - 1);
      assert.equal(
        await list.evaluate((el) => el.scrollTop),
        scrollBeforeError,
      );
      assert.equal(await row('src/n.md').count(), 1);
      assert.equal(await focusPath(), 'src/n.md');

      const beforeRetry = await bounds();
      await shortcut();
      await assertRefreshing(beforeRetry);
      assert.equal(await error.isVisible(), true);
      await respond([]);
      await list.getByText('표시할 파일이 없습니다.').waitFor();
      assert.equal(
        await refresh.evaluate((button) => button === document.activeElement),
        true,
      );
      assert.equal(await error.count(), 0);
      assert.deepEqual(await calls(), [
        roots,
        roots,
        reversed,
        reversed,
        reversed,
        reversed,
      ]);
      await testFolderSorting(page, respond, shortcut, platform);
      await testFilterPublication(page, respond, file, dir, platform);

      // Hold both old volume responses until a different comparison is visible.
      await page.evaluate(() => {
        window.folderRefreshMock.delaySpace = true;
      });
      await refresh.click();
      await respond([]);
      await page.waitForFunction(
        () => window.folderRefreshMock.delayedSpace.length === 2,
      );
      await page.getByRole('button', { name: '뒤로 가기' }).click();
      await chooseFolders();
      await respond([]);
      await assertSpace('여유 공간: 4 GiB', '여유 공간: 5 GiB');
      await page.evaluate(async () => {
        for (const resolve of window.folderRefreshMock.delayedSpace) resolve(0);
        await new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        );
      });
      await assertSpace('여유 공간: 4 GiB', '여유 공간: 5 GiB');
      await page.evaluate(() => (window.folderRefreshMock.delaySpace = false));
      await testStructureFilter(page, respond, file, dir, nextRoots);
      await testModifiedFilters(page, respond, dir, nextRoots);

      if (platform === 'Win32') {
        await page.reload();
        const scopeRoots = ['/scope/left', '/scope/right'];
        await page.evaluate((paths) => {
          window.folderRefreshMock.paths = paths;
        }, scopeRoots);
        await chooseFolders();
        const visibleRows = [dir('app'), dir('app/kept')];
        const fullRows = [
          ...visibleRows,
          dir('app/cache'),
          file('app/cache/only.ts', 'left'),
        ];
        const omitted = ['app/cache'];
        await respond(fullRows);
        await page.getByLabel('폴더 비교 방식').selectOption('automatic');

        const scope = page.getByRole('button', { name: '폴더 탐색 범위' });
        const dialog = page.getByRole('dialog', { name: '폴더 탐색 범위' });
        const field = dialog.getByLabel('탐색 제외 경로');
        const folderStatus = page.locator('.folder-status');
        const status = (text) =>
          folderStatus.getByRole('status').filter({ hasText: text });
        const limited = page
          .getByRole('status')
          .filter({ hasText: /^탐색 범위 제한 · 읽기 전용 · 생략 경로 1개/ });
        const assertRequest = async (exclusions) => {
          await page.waitForFunction(() => window.folderRefreshMock.pending);
          assert.deepEqual(
            await page.evaluate(() =>
              window.folderRefreshMock.scopeRequests.at(-1),
            ),
            { refresh: true, exclusions },
          );
          assert.deepEqual((await calls()).at(-1), scopeRoots);
        };
        const changeScope = async (next, previous) => {
          await scope.click();
          assert.equal(await field.inputValue(), previous);
          await field.fill(next);
          await dialog
            .getByRole('button', { name: '범위 적용 및 다시 탐색' })
            .click();
        };
        const app = row('app');
        await app.locator('.left [data-folder-toggle]').click();
        await row('app/cache').waitFor();
        await changeScope('app/cache', '');
        await assertRequest(omitted);
        await row('app/cache').waitFor();
        await respond(visibleRows, omitted);
        await limited.waitFor();
        await status(/^탐색 범위 내 비교 완료 · 차이 0개/).waitFor();
        await assertRowStatus(app, '하위 탐색 일부 생략');
        assert.equal(await app.getAttribute('aria-expanded'), 'true');
        await row('app/cache').waitFor({ state: 'detached' });
        assert.equal(
          await app.locator('abbr[title="폴더 크기 확인 불가"]').count(),
          2,
        );

        await app.locator('button.left').click();
        for (const name of [
          '오른쪽으로 복사',
          '오른쪽으로 이동',
          '이름 변경',
          '휴지통으로 이동',
        ]) {
          const action = toolbar.getByRole('button', { name, exact: true });
          await action.waitFor();
          assert.equal(await action.isDisabled(), true, name);
        }
        const scanCount = (await calls()).length;
        await filterStatus('구성 다름');
        await list.getByText('표시할 파일이 없습니다.').waitFor();
        await filterStatus('전체');
        await assertRowStatus(app, '하위 탐색 일부 생략');
        assert.equal((await calls()).length, scanCount);

        const failure = '변경한 범위를 읽을 수 없습니다.';
        await changeScope('app/kept', 'app/cache');
        await assertRequest(['app/kept']);
        await respond(failure);
        await folderStatus
          .getByRole('alert')
          .filter({ hasText: failure })
          .waitFor();
        await limited.waitFor();
        await assertRowStatus(app, '하위 탐색 일부 생략');

        await changeScope('app/kept', 'app/cache');
        await assertRequest(['app/kept']);
        const cancelledId = String((await calls()).length);
        await report({ phase: 'metadata', completed: 1, total: 3 });
        await status('새로 고침 중 · 1 / 3').waitFor();
        await page.evaluate(() => {
          const mock = window.folderRefreshMock;
          mock.stale = mock.pending;
          mock.pending = null;
        });
        await page.getByRole('button', { name: '새로 고침 취소' }).click();
        await page.waitForFunction(
          (id) => window.folderRefreshMock.cancelled.includes(id),
          cancelledId,
        );
        await limited.waitFor();
        await refresh.click();
        // The native refresh inherits the last committed scope.
        await assertRequest(null);
        await report({ phase: 'metadata', completed: 1, total: 2 });
        await status('새로 고침 중 · 1 / 2').waitFor();
        await page.evaluate(
          async (staleRows) => {
            const { stale } = window.folderRefreshMock;
            stale.report({
              phase: 'metadata',
              completed: 99,
              total: 99,
              rows: staleRows,
            });
            stale.resolve(staleRows, ['app/kept', 'stale-cache']);
            await new Promise((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(resolve)),
            );
          },
          [file('stale.ts', 'left')],
        );
        assert.equal(await status('새로 고침 중 · 99 / 99').count(), 0);
        assert.equal(await status('새로 고침 중 · 1 / 2').count(), 1);
        assert.equal(await row('stale.ts').count(), 0);
        await respond(visibleRows, omitted);
        await limited.waitFor();
        await assertRowStatus(app, '하위 탐색 일부 생략');

        await changeScope('', 'app/cache');
        await assertRequest([]);
        await respond(fullRows);
        await limited.waitFor({ state: 'detached' });
        await row('app/cache').waitFor();
        await assertRowStatus(app, '구성 다름');
        assert.equal(await app.locator('abbr').count(), 0);
        await row('app/cache').locator('.left [data-folder-toggle]').click();
        await row('app/cache/only.ts').locator('button.left').click();
        const copy = toolbar.getByRole('button', { name: '오른쪽으로 복사' });
        await copy.waitFor();
        assert.equal(await copy.isEnabled(), true);
      }

      // Replay the same synthetic channel responses, not a live SMB mount.
      for (const share of platform === 'Win32' ? [false, true] : []) {
        await page.reload();
        await page.evaluate((share) => {
          const mock = window.folderRefreshMock;
          mock.shareRoots = [
            String.raw`\\server\share\left`,
            String.raw`\\server\share\right`,
          ];
          mock.paths = share ? mock.shareRoots.slice() : ['/left', '/right'];
        }, share);
        await chooseFolders();
        await page.waitForFunction(() => window.folderRefreshMock.pending);
        const batchSize = 128;
        const children = Array.from({ length: 1024 }, (_, index) =>
          file(`src/m${String(index).padStart(4, '0')}.ts`, 'left'),
        );
        const scanLeft = (files) =>
          files.map(({ path }) => entry('left', path));
        await report({
          phase: 'scanning',
          left: batchSize,
          right: 0,
          entries: scanLeft(children.slice(0, batchSize)),
        });
        await row('src').waitFor();
        const firstRowMs = await page.evaluate(
          () => performance.now() - window.folderRefreshMock.pending.startedAt,
        );
        await statusText(/폴더 탐색 중/).waitFor();
        await filterStatus(/차이만/);
        await row('src').locator('.left [data-folder-toggle]').click();
        assert.ok(
          (await list.locator('[role="listitem"]').count()) < batchSize,
        );
        await assertRowStatus(row('src'), '파일 정보 확인 대기');
        const targetPath = children[48].path;
        const targetCell = row(targetPath).locator('button.left');
        await row(children[0].path).locator('button.left').focus();
        for (let i = 0; i < 48; i++) await page.keyboard.press('ArrowDown');
        assert.equal(await focusPath(), targetPath);
        assert.ok(await list.evaluate((el) => el.scrollTop > 0));
        await targetCell.click();
        assert.equal(await list.locator('[data-picked]').count(), 0);
        const y = (await targetCell.boundingBox()).y;
        const first = file('src/a-scan.ts', 'left');
        await report({
          phase: 'scanning',
          left: batchSize + 1,
          right: 1,
          entries: [...scanLeft([first]), entry('right', targetPath)],
        });
        await row(targetPath).locator('.right .entry').waitFor();
        assert.equal(await row(targetPath).count(), 1);
        await assertRowStatus(row(targetPath), '파일 정보 확인 대기');
        assert.ok(Math.abs((await targetCell.boundingBox()).y - y) < 1);

        for (
          let offset = batchSize;
          offset < children.length;
          offset += batchSize
        ) {
          const end = offset + batchSize;
          await report({
            phase: 'scanning',
            left: end + 1,
            right: 1,
            entries: scanLeft(children.slice(offset, end)),
          });
        }
        const discoveries = children.length + 2;
        await statusText(
          `폴더 탐색 중 · 발견한 파일 ${discoveries}개`,
        ).waitFor();
        console.log(
          `Synthetic ${share ? 'UNC' : 'local'}: first row observed ${firstRowMs.toFixed(1)} ms, reported files ${discoveries}`,
        );

        const second = file('src/a-metadata.ts', 'right');
        const confirmed = file(targetPath);
        const rest = children.filter(({ path }) => path !== targetPath);
        const final = [
          dir('src'),
          first,
          second,
          confirmed,
          ...rest,
          file('src/a-final.ts', 'left'),
        ];
        await report({
          phase: 'metadata',
          completed: 2,
          total: final.length,
          rows: [second, confirmed],
        });
        await statusText(`파일 정보 비교 · 2 / ${final.length}`).waitFor();
        await assertRowStatus(row(targetPath), '내용 다름');
        assert.ok(Math.abs((await targetCell.boundingBox()).y - y) < 1);
        await respond(final);
        assert.equal(await row(targetPath).count(), 1);
        assert.equal(await focusPath(), targetPath);
        assert.ok(Math.abs((await targetCell.boundingBox()).y - y) < 1);
        await page
          .getByRole('status')
          .filter({ hasText: `차이 ${final.length - 1}개` })
          .waitFor();

        await refresh.click();
        await page.waitForFunction(() => window.folderRefreshMock.pending);
        await report({
          phase: 'scanning',
          left: 1,
          right: 0,
          entries: [entry('left', 'refresh-only.ts')],
        });
        if (!share) {
          // Local refresh keeps the previous list without a pinned scan channel.
          await refresh.and(page.locator('[aria-disabled="true"]')).waitFor();
          assert.equal(await row('refresh-only.ts').count(), 0);
          await assertRowStatus(row(targetPath), '내용 다름');
          await respond(final);
          await assertRowStatus(row(targetPath), '내용 다름');
          await list.evaluate((el) => (el.scrollTop = 0));
          assert.equal(await row('src').getAttribute('aria-expanded'), 'true');
          continue;
        }
        await page
          .getByRole('status')
          .filter({ hasText: '새로 고침 중 · 발견한 파일 1개' })
          .waitFor();
        assert.equal(await row('refresh-only.ts').count(), 0);
        await assertRowStatus(row(targetPath), '내용 다름');
        await page.getByRole('button', { name: '새로 고침 취소' }).click();
        await settleScan([]);
        await assertRowStatus(row(targetPath), '내용 다름');
        // The parent lies outside the mounted window while its child has focus.
        await list.evaluate((el) => (el.scrollTop = 0));
        assert.equal(await row('src').getAttribute('aria-expanded'), 'true');

        await filterStatus('전체');
        // The comparison survived the cancelled scan. Lose the result of a move
        // and return an empty patch: that is not evidence that it is safe to retry.
        await page.evaluate(
          () => (window.folderRefreshMock.loseExecutionResponse = true),
        );
        await row(first.path).locator('button.left').click();
        await page.getByRole('button', { name: '오른쪽으로 이동' }).click();
        await page
          .getByRole('dialog')
          .getByRole('button', { name: '이동', exact: true })
          .click();
        await respond([]);
        const recover = page.getByRole('button', { name: '목록 다시 확인' });
        await recover.click();
        await page.waitForFunction(
          () => window.folderRefreshMock.recoveries?.length === 1,
        );
        const back = page.getByRole('button', { name: '뒤로 가기' });
        assert.equal(await back.isDisabled(), true);
        assert.equal(await row(first.path).count(), 1);
        await respond(final);
        await recover.waitFor({ state: 'detached' });
        await assertRowStatus(row(first.path), '왼쪽에만');
        assert.equal(await focusPath(), first.path);
        assert.deepEqual(
          await page.evaluate(() => {
            const mock = window.folderRefreshMock;
            return { recoveries: mock.recoveries, executions: mock.executions };
          }),
          {
            recoveries: [
              {
                baseline: '1',
                left: String.raw`\\server\share\left`,
                right: String.raw`\\server\share\right`,
              },
            ],
            executions: [{ id: 1, overwrite: [] }],
          },
        );

        await setGlob(page, 'Include', 'src/**');
        await setGlob(page, 'Exclude', '**/hidden.ts');
        await refresh.click();
        await respond([
          ...final,
          file('src/probe.ts', 'pending'),
          file('src/hidden.ts', 'pending'),
          file('outside.ts', 'pending'),
        ]);
        await page
          .locator('.precision-progress')
          .getByRole('status')
          .filter({ hasText: /범위 처리 완료 · 1 \/ 1 · 범위 밖 미판정 2개/ })
          .waitFor();
        assert.deepEqual(
          await page.evaluate(() => window.folderRefreshMock.reads),
          ['src/probe.ts'],
        );
        assert.equal(await row('src').getAttribute('aria-expanded'), 'true');
      }
    } finally {
      await page.close();
    }
  }
  console.log('Synthetic Tauri folder refresh test passed');
}
