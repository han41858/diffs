import assert from 'node:assert/strict';
import { url, setGlob, assertGlob } from './browser-helpers.mjs';

export async function testRecentStorage(browser) {
  const key = 'diffs.recent-comparisons';
  const validEntry = {
    pair: [
      { path: '/stored/left', folder: true },
      { path: '/stored/right', folder: true },
    ],
    settings: {
      mode: 'all',
      include: '**/*.ts',
      exclude: '**/dist/**',
      lastFile: '',
    },
  };
  const invalidPatterns = {
    ...validEntry,
    settings: { ...validEntry.settings, exclude: ['**/tmp/**', 42] },
  };
  const legacy = JSON.stringify([validEntry]);
  for (const stored of [
    legacy,
    '{',
    JSON.stringify([validEntry, { version: 2 }]),
    JSON.stringify([invalidPatterns]),
  ]) {
    const page = await browser.newPage();
    try {
      page.setDefaultTimeout(12000);
      await page.addInitScript(
        ({ key, stored }) => {
          if (localStorage.getItem(key) === null) {
            localStorage.setItem(key, stored);
          }
          const paths = ['/sample/left', '/sample/right'];
          Object.defineProperty(navigator, 'platform', { value: 'MacIntel' });
          window.isTauri = true;
          window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
            unregisterListener() {},
          };
          window.__TAURI_INTERNALS__ = {
            metadata: {
              currentWindow: { label: 'main' },
              currentWebview: { label: 'main' },
            },
            transformCallback: () => 0,
            unregisterCallback() {},
            async invoke(command) {
              switch (command) {
                case 'plugin:event|listen':
                  return 0;
                case 'plugin:event|unlisten':
                  return;
                case 'choose_source':
                case 'plugin:dialog|open':
                  return paths.shift();
                case 'directory':
                  return true;
                case 'start_comparison':
                  return { id: 'empty', rows: [] };
                case 'cancel_comparison':
                  return;
                default:
                  throw new Error(`예상하지 않은 Tauri 명령: ${command}`);
              }
            },
          };
        },
        { key, stored },
      );
      await page.goto(url);
      const recent = page.locator('details.recent');
      const summary = recent.locator('summary');
      const warning = recent.getByRole('alert');
      await summary.click();
      if (stored === legacy) {
        const comparison = recent.getByRole('button', {
          name: '폴더: /stored/left ↔ /stored/right',
        });
        await comparison.click();
        await assertGlob(page, 'Include', '**/*.ts');
        await assertGlob(page, 'Exclude', '**/dist/**');
        const mode = page.getByRole('combobox', { name: '폴더 비교 방식' });
        assert.equal(await mode.inputValue(), 'automatic');
        await mode.selectOption('manual');
        const include = '**/*.ts\n**/*.md';
        const exclude = '**/dist/**\n**/tmp/**';
        await setGlob(page, 'Include', include);
        await setGlob(page, 'Exclude', exclude);
        await page.waitForFunction(
          ({ key, include, exclude }) => {
            const [{ settings }] = JSON.parse(localStorage.getItem(key));
            return (
              settings.comparison === 'manual' &&
              JSON.stringify(settings.include) === JSON.stringify(include) &&
              JSON.stringify(settings.exclude) === JSON.stringify(exclude)
            );
          },
          { key, include: include.split('\n'), exclude: exclude.split('\n') },
        );
        await page.reload();
        await summary.click();
        await comparison.click();
        await assertGlob(page, 'Include', include);
        await assertGlob(page, 'Exclude', exclude);
        assert.equal(await mode.inputValue(), 'manual');
        continue;
      }
      await warning.filter({ hasText: '이번 실행에서만' }).waitFor();
      for (const side of ['왼쪽', '오른쪽']) {
        await page
          .getByRole('button', { name: `${side} 비교 항목 선택` })
          .click();
      }
      await page.getByRole('button', { name: '뒤로 가기' }).click();
      await summary.click();
      await recent
        .getByRole('button', { name: '폴더: /sample/left ↔ /sample/right' })
        .waitFor();
      assert.equal(
        await page.evaluate((key) => localStorage.getItem(key), key),
        stored,
      );
      await warning.filter({ hasText: '이번 실행에서만' }).waitFor();
    } finally {
      await page.close();
    }
  }
}

export async function testComparisonSessions(browser) {
  const page = await browser.newPage();
  const key = 'diffs.comparison-sessions';
  const recentKey = 'diffs.recent-comparisons';
  try {
    page.setDefaultTimeout(12000);
    await page.addInitScript(
      ({ key, recentKey }) => {
        const choices = ['/sample/left', '/sample/right'];
        const mock = (window.sessionMock = { checks: [], starts: [] });
        if (localStorage.getItem(recentKey) === null) {
          localStorage.setItem(
            recentKey,
            JSON.stringify([
              {
                pair: choices.map((path) => ({ path, folder: true })),
                settings: {
                  mode: 'all',
                  include: '*.ts',
                  exclude: '',
                  lastFile: '',
                },
              },
            ]),
          );
        }
        const setItem = Storage.prototype.setItem;
        Storage.prototype.setItem = function (name, value) {
          if (name === key && mock.failStorage) throw Error('Quota exceeded');
          return setItem.call(this, name, value);
        };
        Object.defineProperty(navigator, 'platform', { value: 'MacIntel' });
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
              case 'cancel_comparison':
                return;
              case 'choose_source':
                return choices.shift();
              case 'directory':
                if (args.session) mock.checks.push(args.path);
                if (args.path === mock.missing) throw Error('Folder missing');
                if (args.path === mock.share) return { folder: true };
                return true;
              case 'available_space':
                return 4096;
              case 'file_type_icon':
                return new ArrayBuffer(0);
              case 'read_text':
                return {
                  value: 'sample text',
                  parent: args.root,
                  revision: 'r1',
                };
              case 'start_comparison': {
                mock.starts.push(args);
                if (args.session && mock.failScan) throw Error('재탐색 실패');
                const info = { size: 3, modified: 1 };
                return {
                  id: `comparison-${mock.starts.length}`,
                  rows: [
                    {
                      path: args.session ? 'fresh.ts' : 'old.ts',
                      left: info,
                      status: 'left',
                    },
                    {
                      path: 'both.ts',
                      left: info,
                      right: info,
                      status: 'changed',
                    },
                  ],
                  omitted: args.scanExclusions ?? [],
                };
              }
              default:
                throw Error(`예상하지 않은 Tauri 명령: ${command}`);
            }
          },
        };
      },
      { key, recentKey },
    );
    const stored = (storageKey = key) =>
      page.evaluate((name) => localStorage.getItem(name), storageKey);
    const button = (name) => page.getByRole('button', { name, exact: true });
    const dialog = page.getByRole('dialog', { name: '비교 세션' });
    const action = (name) => dialog.getByRole('button', { name, exact: true });
    const input = dialog.getByRole('textbox', { name: '세션 이름' });
    const saved = dialog.getByRole('combobox', { name: '저장된 세션' });
    const warning = dialog.getByRole('alert');
    const mode = page.getByRole('combobox', { name: '폴더 비교 방식' });
    const row = (path) => page.locator(`[data-row-path="${path}"]`);
    const scope = page.getByRole('dialog', { name: '폴더 탐색 범위' });
    const setScope = async (text) => {
      await button('폴더 탐색 범위').click();
      await scope.getByRole('textbox', { name: '탐색 제외 경로' }).fill(text);
      await scope
        .getByRole('button', { name: '범위 적용 및 다시 탐색' })
        .click();
      await button('비교 세션').and(page.locator('button:enabled')).waitFor();
    };
    const setStatus = async (current, next) => {
      await button(`상태: ${current}`).click();
      await page
        .getByRole('menuitemradio', { name: next, exact: true })
        .click();
    };
    await page.goto(url);
    await button('비교 세션').click();
    await saved
      .getByRole('option', { name: '저장된 세션 없음' })
      .waitFor({ state: 'attached' });
    const legacy = await stored(recentKey);
    assert.equal(JSON.parse(legacy)[0].settings.include, '*.ts');
    await action('닫기').click();
    assert.equal(await stored(recentKey), legacy);
    for (const side of ['왼쪽', '오른쪽'])
      await button(`${side} 비교 항목 선택`).click();
    await row('old.ts').waitFor();
    await mode.selectOption('manual');
    await setGlob(page, 'Include', '**/*.ts');
    await setGlob(page, 'Exclude', '**/dist/**');
    await setStatus('전체', '왼쪽에만');
    await button('좌우 바꾸기').click();
    await button('오른쪽 크기 정렬').click();
    await setScope('node_modules');

    await button('비교 세션').click();
    await input.fill('반복 비교');
    await page.evaluate(() => {
      window.sessionMock.share = '/sample/left';
    });
    await action('새 세션 저장').click();
    await warning
      .filter({ hasText: '로컬 폴더로 확인할 수 없습니다' })
      .waitFor();
    assert.equal(await stored(), null);
    await page.evaluate(() => {
      window.sessionMock.share = undefined;
    });
    await action('새 세션 저장').click();
    await saved
      .getByRole('option', { name: '반복 비교' })
      .waitFor({ state: 'attached' });
    const original = await stored();
    assert.deepEqual(JSON.parse(original), {
      version: 1,
      items: [
        {
          name: '반복 비교',
          paths: ['/sample/left', '/sample/right'],
          settings: {
            mode: 'left',
            comparison: 'manual',
            include: ['**/*.ts'],
            exclude: ['**/dist/**'],
            lastFile: '',
          },
          swapped: true,
          sort: { side: 'right', column: 'size', descending: false },
          scope: ['node_modules'],
        },
      ],
    });
    await action('새 세션 저장').click();
    await warning.filter({ hasText: '같은 이름' }).waitFor();
    assert.equal(await stored(), original);
    await input.fill('이름 변경한 비교');
    await page.evaluate(() => {
      window.sessionMock.failStorage = true;
    });
    await action('이름 변경').click();
    await warning.filter({ hasText: '저장할 수 없습니다' }).waitFor();
    assert.equal(await stored(), original);
    assert.equal(await saved.inputValue(), '반복 비교');
    await page.evaluate(() => {
      window.sessionMock.failStorage = false;
    });
    await action('이름 변경').click();
    await saved
      .getByRole('option', { name: '이름 변경한 비교' })
      .waitFor({ state: 'attached' });

    await page.reload();
    await button('비교 세션').click();
    await saved.selectOption('이름 변경한 비교');
    await page.evaluate(() => {
      window.sessionMock.missing = '/sample/right';
    });
    await action('불러오기').click();
    await warning.filter({ hasText: '오른쪽 경로' }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.sessionMock.starts), []);
    await page.evaluate(() => {
      window.sessionMock.missing = undefined;
    });
    await action('불러오기').click();
    await row('fresh.ts').waitFor();
    assert.deepEqual(await nativeFolderPaths(page), [
      '/sample/right',
      '/sample/left',
    ]);
    await button('상태: 오른쪽에만').waitFor();
    await button('오른쪽 크기 정렬, 오름차순').waitFor();
    assert.equal(await mode.inputValue(), 'manual');
    await assertGlob(page, 'Include', '**/*.ts');
    await assertGlob(page, 'Exclude', '**/dist/**');
    await page
      .getByText(/탐색 범위 제한 · 읽기 전용 · 생략 경로 1개/)
      .waitFor();
    assert.deepEqual(await page.evaluate(() => window.sessionMock.starts), [
      {
        left: '/sample/left',
        right: '/sample/right',
        scanExclusions: ['node_modules'],
        session: true,
      },
    ]);
    assert.deepEqual(await page.evaluate(() => window.sessionMock.checks), [
      '/sample/left',
      '/sample/right',
      '/sample/left',
      '/sample/right',
    ]);

    await setScope('');
    await setStatus('오른쪽에만', '전체');
    await row('both.ts').locator('[data-source="left"]').first().press('Enter');
    await page
      .locator('.editor.modified .view-lines .view-line')
      .first()
      .click();
    await page.keyboard.type('draft');
    const dirty = page
      .getByRole('status', { name: '오른쪽 저장 상태' })
      .getByText('미저장');
    await dirty.waitFor();
    await button('비교 세션').click();
    await saved.selectOption('이름 변경한 비교');
    const discard = page.getByRole('dialog', {
      name: '저장하지 않은 변경이 있습니다',
    });
    await action('불러오기').click();
    await discard.getByRole('button', { name: '취소' }).click();
    await page.evaluate(() => {
      window.sessionMock.failScan = true;
    });
    await action('불러오기').click();
    await discard.getByRole('button', { name: '변경 폐기' }).click();
    await warning.filter({ hasText: '재탐색 실패' }).waitFor();
    await action('닫기').click();
    await dirty.waitFor();

    await button('비교 세션').click();
    await saved.selectOption('이름 변경한 비교');
    await action('삭제').click();
    await action('삭제 확인').click();
    await saved
      .getByRole('option', { name: '저장된 세션 없음' })
      .waitFor({ state: 'attached' });
    assert.deepEqual(JSON.parse(await stored()).items, []);
    await action('닫기').click();
    await dirty.waitFor();

    const corrupt = [
      '{',
      JSON.stringify({ version: 2, items: [] }),
      original.replace('node_modules', '../invalid'),
    ];
    for (const raw of corrupt) {
      await page.evaluate(({ key, raw }) => localStorage.setItem(key, raw), {
        key,
        raw,
      });
      await button('비교 세션').click();
      await warning
        .filter({ hasText: '기존 저장값은 변경하지 않았습니다' })
        .waitFor();
      assert.equal(await action('새 세션 저장').isDisabled(), true);
      assert.equal(await stored(), raw);
      await action('닫기').click();
    }
  } finally {
    await page.close();
  }
}

export function nativeFolderPaths(page) {
  return page
    .locator('.folder-path input')
    .evaluateAll((inputs) => inputs.map((input) => input.value));
}

export async function assertNarrowFolderPathRow(page) {
  const controls = await page.locator('.folder-path > *').all();
  assert.equal(controls.length, 4);
  const boxes = await Promise.all(
    controls.map((control) => control.boundingBox()),
  );
  assert.ok(boxes[0]);
  const center = boxes[0].y + boxes[0].height / 2;
  const { width } = page.viewportSize();
  for (const box of boxes) {
    assert.ok(box && box.x >= 0 && box.x + box.width <= width);
    assert.ok(Math.abs(box.y + box.height / 2 - center) <= 1);
  }
}

export async function testFolderPathChanges(browser) {
  const page = await browser.newPage();
  try {
    page.setDefaultTimeout(12000);
    await page
      .context()
      .grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.addInitScript(() => {
      const choices = ['/demo/a', '/demo/b'];
      const info = { size: 4, modified: 1 };
      const pending = {
        path: 'item.ts',
        left: info,
        right: info,
        status: 'pending',
      };
      const base = [
        { path: 'src', left_dir: true, status: 'left' },
        { path: 'src/nested.ts', left: info, status: 'left' },
      ];
      const mock = (window.folderPathMock = { requests: [], cancelled: [] });
      Object.defineProperty(navigator, 'platform', { value: 'MacIntel' });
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
              return choices.shift();
            case 'directory':
              return true;
            case 'available_space':
              return 4096;
            case 'read_text':
              return { value: 'test', parent: args.root, revision: args.key };
            case 'start_comparison':
              return { id: 'old', rows: [pending, ...base] };
            case 'resolve_comparison':
              return new Promise((resolve) => {
                mock.deliverOld = () =>
                  resolve({ id: args.id, row: { ...pending, status: 'same' } });
              });
            case 'cancel_comparison':
              mock.cancelled.push(args.id);
              return;
            case 'replace_comparison': {
              mock.requests.push(args);
              const target = args.replaceLeft ? args.left : args.right;
              if (target === '/invalid') throw Error('폴더 경로가 없습니다.');
              if (target === '/unreadable')
                throw Error('폴더를 읽을 수 없습니다.');
              if (target === '/cancelled') throw Error('탐색을 취소했습니다.');
              if (target === '/demo/new') {
                await new Promise((resolve) => {
                  mock.finishScan = resolve;
                });
              }
              return {
                id: `new-${mock.requests.length}`,
                rows: [
                  { path: 'item.ts', left: info, status: 'left' },
                  ...base,
                ],
              };
            }
            default:
              throw Error(`예상하지 않은 Tauri 명령: ${command}`);
          }
        },
      };
    });
    await page.goto(url);
    const button = (name) => page.getByRole('button', { name, exact: true });
    const input = (side) =>
      page.getByRole('textbox', { name: `${side} 경로 입력` });
    const alert = page.locator('.folder-status').getByRole('alert');
    const pathArea = page.locator('.folder-path');
    const left = input('왼쪽');
    const right = input('오른쪽');
    const selection = page.getByRole('button', { name: '복사 선택 해제' });
    for (const side of ['왼쪽', '오른쪽']) {
      await button(`${side} 비교 항목 선택`).click();
    }
    await page.waitForFunction(() => Boolean(window.folderPathMock.deliverOld));
    assert.deepEqual(await nativeFolderPaths(page), ['/demo/a', '/demo/b']);
    assert.equal(await page.locator('.paths strong').count(), 0);
    for (const name of [/폴더 선택/, /경로 적용/, /상위 폴더/]) {
      assert.equal(await page.getByRole('button', { name }).count(), 0);
    }
    assert.deepEqual(await pathArea.locator('span').allTextContents(), [
      '왼쪽',
      '오른쪽',
    ]);
    const cell = button('왼쪽 전송 선택: item.ts');
    await cell.click();
    await cell.press('Enter');
    await page.locator('.folder').waitFor({ state: 'hidden' });
    await button('뒤로 가기').click();
    await selection.waitFor();
    await page.getByRole('button', { name: /^상태:/ }).click();
    await page.getByRole('menuitemradio', { name: /차이만/ }).click();
    await setGlob(page, 'Include', '**/*.ts');
    await setGlob(page, 'Exclude', '**/skip.ts');
    await button('왼쪽 크기 정렬').click();
    await button('왼쪽 크기 정렬, 오름차순').click();
    const nested = page.locator('[data-row-path="src/nested.ts"]');
    const src = page.locator('[data-row-path="src"]');
    assert.equal(await src.getAttribute('aria-expanded'), 'false');
    assert.equal(await nested.count(), 0);

    const list = page.locator('.folder .list');
    const listTop = (await list.boundingBox()).y;
    await left.press('Enter');
    await left.fill('/draft');
    await left.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
    assert.equal(await left.inputValue(), '/draft');
    await left.press('Escape');
    assert.deepEqual(await nativeFolderPaths(page), ['/demo/a', '/demo/b']);
    assert.deepEqual(
      await page.evaluate(() => window.folderPathMock.requests),
      [],
    );
    assert.equal(await alert.count(), 0);
    for (const [path, message] of [
      ['/invalid', '경로가 없습니다'],
      ['/unreadable', '읽을 수 없습니다'],
      ['/cancelled', '탐색을 취소했습니다'],
    ]) {
      await right.fill(path);
      await right.press('Enter');
      const pathError = alert.filter({ hasText: message });
      await pathError.waitFor();
      const capacity = await page.locator('.folder-capacity').boundingBox();
      const errorBox = await pathError.boundingBox();
      assert.ok(errorBox.y >= capacity.y + capacity.height - 1);
      assert.equal((await list.boundingBox()).y, listTop);
      assert.deepEqual(await nativeFolderPaths(page), ['/demo/a', '/demo/b']);
      assert.equal(await selection.isVisible(), true);
      assert.equal(await nested.count(), 0);
    }
    assert.deepEqual(
      await page.evaluate(() => window.folderPathMock.cancelled),
      [],
    );

    await left.fill('/discard-on-swap');
    await button('좌우 바꾸기').click();
    assert.deepEqual(await nativeFolderPaths(page), ['/demo/b', '/demo/a']);
    await page.evaluate(() => navigator.clipboard.writeText('/demo/new'));
    await left.focus();
    await left.selectText();
    await page.keyboard.press('ControlOrMeta+V');
    assert.equal(await left.inputValue(), '/demo/new');
    await left.press('Enter');
    await page.waitForFunction(() => Boolean(window.folderPathMock.finishScan));
    assert.equal(await left.isDisabled(), true);
    assert.equal(await right.isDisabled(), true);
    assert.equal(await button('좌우 바꾸기').isDisabled(), true);
    assert.equal(await button('왼쪽으로 복사').isDisabled(), true);
    assert.deepEqual(await nativeFolderPaths(page), ['/demo/b', '/demo/a']);
    await page.evaluate(() => window.folderPathMock.finishScan());
    await pathArea.locator('input[value="/demo/new"]:enabled').waitFor();
    assert.deepEqual(await nativeFolderPaths(page), ['/demo/new', '/demo/a']);
    assert.deepEqual(
      await page.evaluate(() => window.folderPathMock.requests.at(-1)),
      { left: '/demo/a', right: '/demo/new', replaceLeft: false },
    );
    await page.waitForFunction(() =>
      window.folderPathMock.cancelled.includes('old'),
    );
    await page.evaluate(() => window.folderPathMock.deliverOld());
    // The late verdict must not be published by the old queue's batch timer.
    await page.waitForTimeout(120);
    await button('오른쪽 전송 선택: item.ts').waitFor();
    assert.equal(await selection.count(), 0);
    assert.equal(await src.getAttribute('aria-expanded'), 'false');
    await src.locator('[data-folder-toggle]').first().click();
    await nested.waitFor();
    await button('왼쪽 크기 정렬, 내림차순').waitFor();
    await page.getByRole('button', { name: /상태:.*차이만/ }).waitFor();
    await assertGlob(page, 'Include', '**/*.ts');
    await assertGlob(page, 'Exclude', '**/skip.ts');
    await page.waitForFunction(() => {
      const [entry] = JSON.parse(
        localStorage.getItem('diffs.recent-comparisons'),
      );
      return (
        entry.pair[1].path === '/demo/new' && entry.settings.lastFile === ''
      );
    });

    await button('좌우 바꾸기').click();
    assert.deepEqual(await nativeFolderPaths(page), ['/demo/a', '/demo/new']);
    const longPath = '/demo/long-folder-name-for-a-narrow-window';
    await right.fill(longPath);
    await right.press('Enter');
    await pathArea.locator(`input[value="${longPath}"]:enabled`).waitFor();
    assert.deepEqual(await nativeFolderPaths(page), ['/demo/a', longPath]);
    assert.deepEqual(
      await page.evaluate(() => window.folderPathMock.requests.at(-1)),
      { left: '/demo/a', right: longPath, replaceLeft: false },
    );
    await page.setViewportSize({ width: 320, height: 720 });
    await assertNarrowFolderPathRow(page);
  } finally {
    await page.close();
  }
}
