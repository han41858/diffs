import { testCopy } from './copy.mjs';
import { testNativeDrops } from './native-drop.mjs';
import { chromium } from 'playwright-core';
import {
  mkdtemp,
  readFile,
  writeFile,
  mkdir,
  rm,
  utimes,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import ts from 'typescript';

const url = process.env.TEST_URL || 'http://localhost:5173';

const globButton = (page, label) =>
  page.getByRole('button', { name: label, exact: true });
const globEditor = (page, label) =>
  page.getByRole('textbox', { name: `${label} 패턴`, exact: true });

const waitForFilter = (page) =>
  page.locator('.folder .list[aria-busy="false"]').waitFor();

async function setGlob(page, label, value) {
  await globButton(page, label).click();
  await globEditor(page, label).fill(value);
  await page.keyboard.press('Escape');
  await waitForFilter(page);
}

async function assertGlob(page, label, value) {
  await globButton(page, label).click();
  assert.equal(await globEditor(page, label).inputValue(), value);
  await page.keyboard.press('Escape');
}

const statusIcon = (owner) => owner.locator('svg.status-icon');
const rowStatus = (row) => row.locator('.comparison-status');

async function assertStatusIcon(owner) {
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

async function assertRowStatus(row, name) {
  const mark = rowStatus(row);
  assert.equal(await mark.getAttribute('role'), 'img');
  const label = await mark.getAttribute('aria-label');
  if (typeof name === 'string') assert.equal(label, name);
  else assert.match(label, name);
  assert.equal(await mark.getAttribute('title'), label);
  await assertStatusIcon(mark);
}

async function testRecentStorage(browser) {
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
        const include = '**/*.ts\n**/*.md';
        const exclude = '**/dist/**\n**/tmp/**';
        await setGlob(page, 'Include', include);
        await setGlob(page, 'Exclude', exclude);
        await page.waitForFunction(
          ({ key, include, exclude }) => {
            const [{ settings }] = JSON.parse(localStorage.getItem(key));
            return (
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

async function testNativeDropPairs(browser, images) {
  const page = await browser.newPage({ deviceScaleFactor: 2 });
  try {
    page.setDefaultTimeout(12000);
    await page.addInitScript((images) => {
      const callbacks = new Map();
      const listeners = new Map();
      let nextId = 0;

      Object.defineProperty(navigator, 'platform', { value: 'MacIntel' });
      window.isTauri = true;
      window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
      window.__TAURI_INTERNALS__ = {
        metadata: {
          currentWindow: { label: 'main' },
          currentWebview: { label: 'main' },
        },
        transformCallback(callback) {
          const id = ++nextId;
          callbacks.set(id, callback);
          return id;
        },
        unregisterCallback(id) {
          callbacks.delete(id);
        },
        async invoke(command, args) {
          switch (command) {
            case 'plugin:event|listen':
              listeners.set(args.event, args.handler);
              return args.handler;
            case 'plugin:event|unlisten':
              if (listeners.get(args.event) === args.eventId) {
                listeners.delete(args.event);
              }
              return;
            case 'choose_source':
              window.choices = (window.choices || 0) + 1;
              return new Promise((resolve) => {
                window.finishChoice = resolve;
              });
            case 'directory':
              if (args.path === '/sample/missing.txt') {
                throw Error('경로를 확인할 수 없습니다.');
              }
              return args.path.endsWith('-folder');
            case 'start_comparison':
              return { id: 'empty', rows: [] };
            case 'cancel_comparison':
              return;
            case 'read_text':
              return {
                value: window.blockText?.[args.root] ?? args.root,
                parent: '/sample',
                revision: args.root,
              };
            case 'save_text':
              if (window.rejectTextSave) throw Error('외부 변경 감지');
              await window.writeSelectedLineFixture?.(args);
              window.savedText = args;
              return {
                value: args.value,
                parent: '/sample',
                revision: 'saved',
              };
            case 'approve_exit':
              window.approvedExit = true;
              return;
            case 'read_image_file':
              return Uint8Array.from(images[args.path]).buffer;
            default:
              throw Error(`예상하지 않은 Tauri 명령: ${command}`);
          }
        },
      };
      window.hasNativeDropListener = () => listeners.has('tauri://drag-leave');
      window.requestNativeExit = () => {
        const event = 'diffs-exit-requested';
        const id = listeners.get(event);
        callbacks.get(id)({ event, id, payload: null });
      };
      window.emitNativeDrop = (index, paths) => {
        const event = 'tauri://drag-drop';
        const id = listeners.get(event);
        const rect = document
          .querySelectorAll('.zone')
          [index].getBoundingClientRect();
        callbacks.get(id)({
          event,
          id,
          payload: {
            paths,
            position: { x: rect.right - 8, y: rect.top + 8 },
          },
        });
      };
    }, images);
    await page.goto(url);
    const zones = page.locator('.zone');
    const back = page.getByRole('button', { name: '뒤로 가기', exact: true });
    const folders = ['/sample/z-folder', '/sample/a-folder'];
    const texts = ['/sample/z.txt', '/sample/a.txt'];
    const pictures = ['/sample/z.png', '/sample/a.png'];
    const paths = page.locator('.paths strong');
    const preview = page.getByRole('region', { name: '이미지 비교' });
    async function drop(index, paths) {
      await zones.nth(index).waitFor();
      await page.waitForFunction(() => window.hasNativeDropListener());
      await page.evaluate(
        ({ index, paths }) => window.emitNativeDrop(index, paths),
        { index, paths },
      );
    }

    for (const index of [0, 1]) {
      await drop(index, folders);
      await page.locator('.folder .list').waitFor();
      assert.deepEqual(await nativeFolderPaths(page), folders);
      await back.click();

      await drop(index, texts);
      await page.getByText('Text Compare', { exact: true }).waitFor();
      assert.deepEqual(await paths.allTextContents(), texts);
      await back.click();

      await drop(index, pictures);
      await preview.locator('input:enabled').waitFor();
      assert.deepEqual(await paths.allTextContents(), pictures);
      assert.deepEqual(
        await preview
          .locator('img')
          .evaluateAll((imgs) => imgs.map((img) => img.alt)),
        pictures,
      );
      assert.equal(await preview.getByRole('checkbox').isChecked(), true);
      assert.equal(await preview.locator('.image-mask').count(), 2);
      await back.click();
    }

    await drop(0, texts);
    const pane = page.locator('.editor.original, .editor.modified');
    const leftState = page.getByRole('status', { name: '왼쪽 저장 상태' });
    const rightState = page.getByRole('status', { name: '오른쪽 저장 상태' });
    const leave = page.getByRole('dialog', {
      name: '저장하지 않은 변경이 있습니다',
    });
    await pane.nth(0).locator('.view-lines').click();
    await page.keyboard.press('x');
    await leftState.getByText('미저장').waitFor();
    await page.keyboard.press('ControlOrMeta+z');
    await leftState.getByText('저장됨').waitFor();
    await page.keyboard.insertText('left edit again');
    await pane.nth(1).locator('.view-lines').click();
    await page.keyboard.insertText('right edit');
    await rightState.getByText('미저장').waitFor();
    await page.keyboard.press('Meta+s');
    await rightState.getByText('저장됨').waitFor();
    assert.equal(await page.evaluate(() => window.savedText.root), texts[1]);
    await leftState.getByText('미저장').waitFor();
    await page.getByRole('button', { name: '좌우 바꾸기' }).click();
    await rightState.getByText('미저장').waitFor();
    assert.deepEqual(await paths.allTextContents(), [...texts].reverse());
    await page.evaluate(() => (window.rejectTextSave = true));
    await page.getByRole('button', { name: '오른쪽 저장' }).click();
    await page
      .getByRole('alert')
      .filter({ hasText: '외부 변경 감지' })
      .waitFor();
    await rightState.getByText('미저장').waitFor();
    await back.click();
    await leave.getByRole('button', { name: '취소' }).click();
    await rightState.getByText('미저장').waitFor();
    await page.evaluate(() => window.requestNativeExit());
    await leave.getByRole('button', { name: '취소' }).click();
    assert.equal(await page.evaluate(() => window.approvedExit), undefined);
    await page.evaluate(() => window.requestNativeExit());
    await leave.getByRole('button', { name: '변경 폐기' }).click();
    await page.waitForFunction(() => window.approvedExit);
    // The mock records exit approval but does not tear down the actual window.
    await back.click();
    await leave.getByRole('button', { name: '변경 폐기' }).click();

    const leftFile = '/sample/blocks.ts';
    const rightFile = '/sample/blocks.js';
    const leftLines = [
      '// left start',
      '// common A',
      '// common B',
      'const shared = 1;',
      '// common C',
      '// common D',
      '// common E',
      '// common F',
      '// left end',
    ];
    const rightLines = [
      '// common A',
      '// common B',
      'const shared = 2;',
      '// common C',
      '// common D',
      '// right extra',
      '// common E',
      '// common F',
    ];
    await page.evaluate(
      (blockText) => {
        window.blockText = blockText;
        window.savedText = undefined;
        window.rejectTextSave = false;
      },
      {
        [leftFile]: leftLines.join('\n'),
        [rightFile]: rightLines.join('\n'),
      },
    );
    await drop(0, [leftFile, rightFile]);
    const blockGroup = page.getByRole('group', { name: '변경 블록 반영' });
    const blockPicker = page.getByLabel('반영할 변경 블록');
    const applyRight = blockGroup.getByRole('button', {
      name: /왼쪽에서 오른쪽으로 반영/,
    });
    const applyLeft = blockGroup.getByRole('button', {
      name: /오른쪽에서 왼쪽으로 반영/,
    });
    const waitBlocks = (count) =>
      page.waitForFunction(
        (count) =>
          document.querySelector('#text-block-select')?.options.length ===
          count,
        count,
      );
    await waitBlocks(4);
    await blockPicker.selectOption('0');
    assert.equal(await applyRight.textContent(), '반영 →');
    assert.equal(await applyLeft.textContent(), '← 반영');
    // A second activation in the same task must not use the old empty range.
    await blockGroup.evaluate((group) => {
      const [right, left] = group.querySelectorAll('button');
      right.click();
      left.click();
    });
    await waitBlocks(3);
    await leftState.getByText('저장됨').waitFor();
    await rightState.getByText('미저장').waitFor();
    await page.keyboard.press('ControlOrMeta+z');
    await waitBlocks(4);
    await rightState.getByText('저장됨').waitFor();
    await page.keyboard.press('ControlOrMeta+Shift+z');
    await waitBlocks(3);
    await rightState.getByText('미저장').waitFor();

    await blockPicker.selectOption('0');
    await applyLeft.press('Enter');
    await waitBlocks(2);
    await leftState.getByText('미저장').waitFor();
    await blockPicker.selectOption('0');
    await applyRight.click();
    await waitBlocks(1);
    await page.getByRole('button', { name: '좌우 바꾸기' }).click();
    await waitBlocks(1);
    assert.deepEqual(await paths.allTextContents(), [rightFile, leftFile]);
    await blockGroup
      .getByRole('button', {
        name: '1번 블록을 오른쪽에서 왼쪽으로 반영 (blocks.js)',
        exact: true,
      })
      .click();
    await page.getByText('텍스트 동일', { exact: true }).waitFor();
    await blockGroup.waitFor({ state: 'detached' });
    await leftState.getByText('미저장').waitFor();
    assert.equal(await page.evaluate(() => window.savedText), undefined);
    await back.click();
    await leave.getByRole('button', { name: '취소' }).click();
    await leftState.getByText('미저장').waitFor();
    await page.getByRole('button', { name: '왼쪽 저장' }).click();
    await leftState.getByText('저장됨').waitFor();
    const saved = await page.evaluate(() => window.savedText);
    assert.equal(saved.root, rightFile);
    assert.equal(
      saved.value,
      leftLines.join('\n').replace('const shared = 1;', 'const shared = 2;'),
    );
    await rightState.getByText('미저장').waitFor();
    await back.click();
    await leave.getByRole('button', { name: '변경 폐기' }).click();

    await testSelectedLines(page, drop);

    const trigger = zones.nth(0).locator('.zone-trigger');
    const choose = async (path, key) => {
      const count = await page.evaluate(() => window.choices || 0);
      if (key) await trigger.press(key);
      else await trigger.click();
      await page.waitForFunction((n) => window.choices === n + 1, count);
      await zones.nth(1).locator('.zone-trigger').click();
      assert.equal(await page.evaluate(() => window.choices), count + 1);
      assert.equal(await page.locator('.zone-options').count(), 0);
      await page.evaluate((value) => window.finishChoice(value), path);
      await page.waitForFunction(
        () =>
          document.activeElement === document.querySelector('.zone-trigger'),
      );
    };
    await choose('/sample/kept.txt', 'Enter');
    await trigger.getByText('/sample/kept.txt', { exact: true }).waitFor();
    await choose(null, 'Space');
    await choose('/sample/missing.txt');
    await page
      .getByRole('alert')
      .filter({ hasText: '경로를 확인할 수 없습니다' })
      .waitFor();
    await trigger.getByText('/sample/kept.txt', { exact: true }).waitFor();
    await page.getByRole('button', { name: '왼쪽 선택 해제' }).click();
    await page.getByRole('button', { name: '왼쪽 비교 항목 선택' }).waitFor();
    await choose('/sample/kept-folder');
    await trigger.getByText('/sample/kept-folder', { exact: true }).waitFor();
    await drop(1, ['/sample/kept.txt']);
    const alert = page.getByRole('alert');
    await alert.filter({ hasText: '폴더와 파일' }).waitFor();
    for (const [index, paths, reason] of [
      [0, [folders[0], texts[0]], '폴더와 파일'],
      [1, [pictures[0], texts[0]], '이미지와 텍스트'],
      [0, [...texts, '/sample/third.txt'], '최대 두 항목'],
      [1, [texts[0], '/sample/missing.txt'], '경로를 확인할 수 없습니다'],
    ]) {
      await drop(index, paths);
      await alert.filter({ hasText: reason }).waitFor();
      assert.deepEqual(await zones.locator('strong').allTextContents(), [
        '/sample/kept-folder',
        '/sample/kept.txt',
      ]);
    }
    console.log('Synthetic Tauri drop pair test passed');
  } finally {
    await page.close();
  }
}

async function testSelectedLines(page, drop) {
  const dir = await mkdtemp(join(tmpdir(), 'diffs-selected-lines-'));
  try {
    const roots = ['/sample/lines.ts', '/sample/lines.js'];
    const disk = [join(dir, 'lines.ts'), join(dir, 'lines.js')];
    const left = [
      '// common intro',
      '// left-only alpha',
      '// left-only beta',
      '// left-only gamma',
      '// before values',
      'const alphaValue = 1;',
      'const betaValue = 1;',
      'const gammaValue = 1;',
      '// before ambiguous',
      'originalOnly',
      '// common tail',
    ];
    const right = [
      '// common intro',
      '// before values',
      'const alphaValue = 2;',
      'const betaValue = 2;',
      'const gammaValue = 2;',
      '// before ambiguous',
      '9999999999',
      '8888888888',
      '// common tail',
    ];
    const original = [left.join('\n'), right.join('\n')];
    await Promise.all(disk.map((path, i) => writeFile(path, original[i])));
    await page.exposeFunction(
      'writeSelectedLineFixture',
      async ({ root, value }) => {
        const index = roots.indexOf(root);
        assert.notEqual(index, -1);
        await writeFile(disk[index], value);
      },
    );
    await page.evaluate(
      ([roots, original]) => {
        window.blockText = Object.fromEntries(
          roots.map((root, i) => [root, original[i]]),
        );
        window.savedText = undefined;
      },
      [roots, original],
    );
    await drop(0, roots);
    const group = page.getByRole('group', {
      name: '선택 줄 반영',
      exact: true,
    });
    const toRight = group.getByRole('button', {
      name: '왼쪽 선택 줄을 오른쪽으로 반영',
    });
    const toLeft = group.getByRole('button', {
      name: '오른쪽 선택 줄을 왼쪽으로 반영',
    });
    const enabled = (button) => button.and(page.locator('button:enabled'));
    const state = (side) =>
      page.getByRole('status', { name: `${side} 저장 상태` });
    const status = group.getByRole('status');
    const panes = page.locator('.editor.original, .editor.modified');
    async function select(side, text, down = 0) {
      await panes
        .nth(side)
        .locator('.view-lines .view-line')
        .filter({ hasText: text })
        .click();
      await page.keyboard.press('Home');
      for (let i = 0; i < down; i++)
        await page.keyboard.press('Shift+ArrowDown');
    }

    await select(1, '9999999999', 2);
    await status.getByText(/대응 범위를 확정할 수 없어/).waitFor();
    assert.equal(await toLeft.isDisabled(), true);
    await select(0, '// left-only alpha', 2);
    await status.getByText('왼쪽 2–3줄: 오른쪽 1줄 뒤에 삽입').waitFor();
    await select(0, '// common intro');
    await status.getByText(/왼쪽 1줄: 반대편의 대응 범위를/).waitFor();
    assert.equal(await toRight.isDisabled(), true);
    await select(0, '// left-only alpha', 2);
    await enabled(toRight).waitFor();
    // The second activation must not reuse the mapping from before insertion.
    await toRight.evaluate((button) => {
      button.click();
      button.click();
    });
    await state('오른쪽').getByText('미저장').waitFor();
    await page.keyboard.press('ControlOrMeta+z');
    await state('오른쪽').getByText('저장됨').waitFor();
    await page.keyboard.press('ControlOrMeta+Shift+z');
    await state('오른쪽').getByText('미저장').waitFor();

    await select(1, 'const alphaValue = 2;');
    await status.getByText('오른쪽 5줄: 왼쪽 6줄 교체').waitFor();
    await toLeft.click();
    await state('왼쪽').getByText('미저장').waitFor();
    await select(0, 'const betaValue = 1;');
    await enabled(toRight).waitFor();
    await page.getByRole('button', { name: '좌우 바꾸기' }).click();
    assert.equal(await toRight.isDisabled(), true);
    assert.equal(await toLeft.isDisabled(), true);
    await select(1, 'const betaValue = 1;', 2);
    await status.getByText('오른쪽 7–8줄: 왼쪽 6–7줄 교체').waitFor();
    await toLeft.press('Enter');

    assert.equal(await page.evaluate(() => window.savedText), undefined);
    assert.deepEqual(
      await Promise.all(disk.map((path) => readFile(path, 'utf8'))),
      original,
    );
    await page.getByRole('button', { name: '왼쪽 저장' }).click();
    await state('왼쪽').getByText('저장됨').waitFor();
    const expectedRight = [...right];
    expectedRight[3] = left[6];
    expectedRight[4] = left[7];
    expectedRight.splice(1, 0, ...left.slice(1, 3));
    assert.equal(await readFile(disk[1], 'utf8'), expectedRight.join('\n'));
    assert.equal(await readFile(disk[0], 'utf8'), original[0]);
    await page.getByRole('button', { name: '오른쪽 저장' }).click();
    await state('오른쪽').getByText('저장됨').waitFor();
    left[5] = right[2];
    assert.equal(await readFile(disk[0], 'utf8'), left.join('\n'));
    await page.getByRole('button', { name: '뒤로 가기', exact: true }).click();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function testVisibleSelectAll(page, list, platform) {
  const mac = platform === 'MacIntel';
  const modifier = mac ? 'Meta' : 'Control';
  const selectAll = `${modifier}+a`;
  const row = (path) => list.locator(`[data-row-path="${path}"]`);
  const cell = (path, side) => row(path).locator(`button.${side}`);
  const capacity = page.locator('.folder-capacity').getByRole('status');
  const clear = page.getByRole('button', { name: '복사 선택 해제' });

  await row('src').focus();
  await page.keyboard.press(selectAll);
  assert.equal(await capacity.textContent(), '선택 0개 · 0 B');
  await row('src').locator('[data-folder-toggle]').first().click();
  await row('docs').locator('[data-folder-toggle]').first().click();
  await cell('docs/guide.md', 'left').click();
  await cell('src/n.md', 'left').click({ modifiers: [modifier] });
  await setGlob(page, 'Include', 'src/**/*.ts\n**/*.md');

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
  const rightPaths = [
    'src/delete.ts',
    'src/m.ts',
    ...Array.from({ length: 40 }, (_, i) => `src/filler-${i}.ts`),
  ];
  async function assertPicked(side, paths) {
    const picked = await list
      .locator('[data-picked]')
      .evaluateAll((cells) =>
        cells.map((cell) => [
          cell.className,
          cell.closest('[data-row-path]').dataset.rowPath,
        ]),
      );
    assert.deepEqual(new Set(picked.map(([side]) => side)), new Set([side]));
    assert.deepEqual(new Set(picked.map(([, path]) => path)), new Set(paths));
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
  await page.keyboard.press(selectAll);
  await assertPicked('left', [...rightPaths, 'src/z.ts']);
  assert.equal(await capacity.textContent(), '선택 43개 · 129 B');
  await page.getByRole('button', { name: '오른쪽으로 복사' }).waitFor();
  assert.deepEqual(await position(), before);
  assert.equal(
    await right.evaluate((el) => el === document.activeElement),
    true,
  );

  await clear.click();
  await right.focus();
  await page.keyboard.press(selectAll);
  await assertPicked('right', rightPaths);
  assert.equal(await capacity.textContent(), '선택 42개 · 134 B');
  await page.getByRole('button', { name: '왼쪽으로 이동' }).waitFor();

  await clear.click();
  await setGlob(page, 'Include', '');
  await setGlob(page, 'Exclude', '');
  await row('docs').locator('[data-folder-toggle]').first().click();
}

function dispatchFolderKey(page, init) {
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

async function assertFolderReloadBlocked(page, mac) {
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

async function testFolderCommandKeys(page, list, roots, platform) {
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
    1,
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

async function testFolderRefresh(browser) {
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
  const added = [...unchanged, file('src/a.ts'), file('src/b.md')];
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
            pending: null,
            plans: [],
            executions: [],
            delayedSpace: [],
            cancelled: [],
            commands: [],
          };
          window.folderRefreshMock = mock;
          const paths = [...roots, ...nextRoots];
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
                  return paths.shift();
                case 'directory':
                  return true;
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
                  const id = String(mock.calls.length);
                  return new Promise((resolve, reject) => {
                    mock.pending = {
                      resolve: (rows) => resolve({ id, rows }),
                      reject,
                      report: (phase) =>
                        args.progress?.onmessage({ id, ...phase }),
                    };
                  });
                }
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
                      directory: false,
                    })),
                  };
                case 'cancel_trash':
                  return;
                case 'prepare_copy':
                  mock.plans.push(args);
                  return {
                    id: mock.plans.length,
                    files: args.paths.map((path) => {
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
      const toolbar = page.locator('.folder .tools');
      const bounds = () =>
        Promise.all([toolbar.boundingBox(), list.boundingBox()]);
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
      async function settleScan(result) {
        await page.waitForFunction(() => window.folderRefreshMock.pending);
        await page.evaluate((result) => {
          const mock = window.folderRefreshMock;
          const { resolve, reject } = mock.pending;
          mock.pending = null;
          if (typeof result === 'string') reject(result);
          else resolve(result);
        }, result);
      }
      async function respond(result) {
        await settleScan(result);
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
      await report({ phase: 'scanning', left: 12, right: 8 });
      await statusText(/^폴더 탐색 중 · 발견한 파일 20개$/).waitFor();
      assert.equal(await progress.getAttribute('value'), null);
      await report({ phase: 'metadata', completed: 3, total: 8 });
      await statusText(/^파일 정보 비교 · 3 \/ 8 · 37%$/).waitFor();
      assert.equal(await progress.getAttribute('value'), '3');
      assert.equal(await progress.getAttribute('max'), '8');
      assert.equal(
        await cancelScan.evaluate((el) => el === document.activeElement),
        true,
      );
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
      await report({
        phase: 'metadata',
        completed: initial.length,
        total: initial.length + 1,
        rows: initial,
      });
      await row('src').waitFor();
      assert.equal(await row('stale').count(), 0);
      await assertRowStatus(row('src'), '폴더 상태 집계 대기');
      assert.equal(
        await row('src').locator('abbr[title="폴더 크기 집계 대기"]').count(),
        2,
      );
      const initialFilter = page.getByRole('button', { name: /^상태:/ });
      await initialFilter.click();
      await page.getByRole('menuitemradio', { name: /구성 다름/ }).click();
      await waitForFilter(page);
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
        completed: initial.length + 1,
        total: initial.length + 1,
        rows: [file('src/a.ts')],
      });
      await statusText(/100%$/).waitFor();
      await row('src/a.ts').waitFor({ state: 'attached' });
      assert.ok(Math.abs((await sample.boundingBox()).y - sampleY) < 1);
      assert.equal(await focusPath(), 'src/filler-20.ts');
      assert.equal(await row('src/n.md').count(), 0);
      await setGlob(page, 'Include', '**/*.missing');
      assert.equal(await list.getByText('표시할 파일이 없습니다.').count(), 0);
      await cancelScan.click();
      await statusText('폴더 비교를 취소했습니다.').waitFor();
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
      await respond(initial);
      assert.equal(await focusPath(), 'src');
      assert.equal(await row('src').locator('abbr').count(), 0);
      assert.equal(await row('src').count(), 1);
      assert.equal(
        await toolbar.locator('.folder-count').textContent(),
        `4 / ${initial.length}개`,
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
        await dialog.getByText(moveNotice).waitFor();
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
          [{ id: 4, left: roots[0], right: roots[1] }],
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

        await respond([file('src/m.ts'), file('src/z.ts', 'right')]);
        await assertRowStatus(row('src/z.ts'), '왼쪽에만');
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

        await page.getByRole('button', { name: '왼쪽으로 복사' }).click();
        await overwriteAll(copy).click();
        await copy.getByText('복사할 파일 3개 · 9 B').waitFor();
        assert.equal((await executions()).length, 1);
        await copyButton.click();
        await copy.waitFor({ state: 'hidden' });
        const progress = page.getByRole('region', { name: '파일 전송 진행' });
        await progress.getByText(/1 \/ 3번째 파일/).waitFor();
        await progress.getByText(/3 B \/ 9 B.*33%/).waitFor();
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
        assert.equal(await focusPath(), 'src/m.ts');
        await assertListEnd();
        await respond([file('src/m.ts', 'same')]);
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
        // The compact footer can wrap at 360px. Only the list bottom may move.
        const narrowLayout = async () => {
          const [tools, rows] = await bounds();
          assert.ok(rows && rows.height > 0);
          return [tools, rows.x, rows.y, rows.width];
        };
        const narrowBounds = await narrowLayout();
        const excludeButton = globButton(page, 'Exclude');
        await excludeButton.press('Tab');
        assert.equal(
          await toolbar.evaluate((element) => {
            const focused = document.activeElement;
            return (
              element.contains(focused) && !focused.closest('.folder-actions')
            );
          }),
          true,
        );
        const hitTest = (locator) =>
          locator.evaluate((element) => {
            const { x, y, width, height } = element.getBoundingClientRect();
            return element.contains(
              document.elementFromPoint(x + width / 2, y + height / 2),
            );
          });
        await excludeButton.click();
        const editor = globEditor(page, 'Exclude');
        assert.equal(await hitTest(editor), true);
        await editor.press('Escape');
        assert.equal(await isFocused(excludeButton), true);
        const statusButton = toolbar.getByRole('button', { name: /^상태:/ });
        await statusButton.press('ArrowDown');
        const currentStatus = page.getByRole('menuitemradio', {
          checked: true,
        });
        assert.equal(await hitTest(currentStatus), true);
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
        await copyRight.click();
        await copy.waitFor();
        assert.deepEqual(await narrowLayout(), narrowBounds);
        await cancelCopy.click();
        await copy.waitFor({ state: 'hidden' });
        await clearSelection.click();
        assert.equal(await transfer.count(), 0);
        assert.deepEqual(await narrowLayout(), narrowBounds);
        await refresh.focus();
        assert.equal(await hitTest(refresh), true);
        assert.ok(await toolbar.evaluate((element) => element.scrollLeft > 0));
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
      await testFolderSorting(page, respond, shortcut);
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
    } finally {
      await page.close();
    }
  }
  console.log('Synthetic Tauri folder refresh test passed');
}

async function testFilterPublication(page, respond, file, dir, platform) {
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

async function testStructureFilter(page, respond, file, dir, roots) {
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
    { ...dir('structure/empty'), right_dir: false, status: 'left' },
    { ...dir('structure/moved'), left_dir: false, status: 'right' },
    file('structure/moved/old.ts', 'right'),
    file('structure/old.ts', 'left'),
    file('structure/renamed.ts', 'right'),
    {
      ...file('conflict', 'left'),
      right_dir: true,
      status: 'error',
      error: '파일과 폴더의 경로가 겹칩니다.',
    },
    {
      ...file('unreadable.ts', 'left'),
      status: 'error',
      metadata_incomplete: [false, true],
      error: '읽을 수 없습니다.',
    },
  ];
  await refresh.click();
  await respond(rows);
  await choose(structure);
  assert.deepEqual(await paths(), ['both', 'conflict', 'structure']);
  assert.equal(await row('both').getAttribute('aria-expanded'), 'false');
  await toggle('structure').click();
  assert.equal(
    await row('structure/moved').getAttribute('aria-expanded'),
    'false',
  );
  await toggle('structure/moved').click();
  await toggle('both').click();
  const expanded = [
    'both',
    'both/only.ts',
    'conflict',
    'structure',
    'structure/empty',
    'structure/moved',
    'structure/moved/old.ts',
    'structure/old.ts',
    'structure/renamed.ts',
  ];
  assert.deepEqual(await paths(), expanded);
  await choose(/내용 다름/);
  assert.deepEqual(await paths(), ['both', 'both/changed.ts', 'content']);
  await choose(/오류/);
  assert.deepEqual(await paths(), ['conflict', 'unreadable.ts']);
  await assertRowStatus(row('conflict'), '파일과 폴더의 경로가 겹칩니다.');
  await assertRowStatus(row('unreadable.ts'), '읽을 수 없습니다.');
  await choose(/동일/);
  assert.deepEqual(await paths(), ['same']);
  await choose(structure);
  const swap = page.getByRole('button', { name: '좌우 바꾸기' });
  await swap.click();
  assert.deepEqual(await paths(), expanded);
  await assertRowStatus(row('both/only.ts'), '오른쪽에만');
  await swap.click();
  await setGlob(page, 'Include', 'both/**');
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
  await assertGlob(page, 'Include', 'both/**');
  await status.click();
  const item = page.getByRole('menuitemradio', { name: structure });
  assert.equal(await item.getAttribute('aria-checked'), 'true');
  assert.equal(
    await item.evaluate((el) => el === document.activeElement),
    true,
  );
  await page.keyboard.press('Escape');
}

async function testFolderSorting(page, respond, refreshWithShortcut) {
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
}

async function testFolderRowIdentity(browser) {
  const page = await browser.newPage();
  const path = 'z 한글 [#%] 🐱.txt';
  const similar = 'z_0020한글 [#%] 🐱.txt';
  const replacement = 'z 한글 [#%] 🐱-status.txt';
  const info = { size: 3, modified: 1700000000000 };
  const stable = {
    path,
    left: info,
    right: { size: 7, modified: 1700200000000 },
    status: 'changed',
  };
  const pending = {
    path: 'pending.txt',
    left: info,
    right: info,
    status: 'pending',
  };
  const rows = [
    { ...stable, path: 'a-first.ts' },
    { path: 'dir', left_dir: true, right_dir: true, status: 'same' },
    { ...stable, path: 'dir/child.ts' },
    stable,
    { ...stable, path: similar },
    pending,
    { path: 'broken.ts', status: 'error', error: '읽을 수 없습니다.' },
  ];
  try {
    await page.addInitScript(
      ({ rows, replacement, stable, pending }) => {
        const roots = ['/left', '/right'];
        const mock = (window.rowIdMock = {});
        Object.defineProperty(navigator, 'platform', { value: 'Win32' });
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
              case 'plugin:dialog|open':
                return roots.shift();
              case 'directory':
                return true;
              case 'available_space':
                return 4096;
              case 'start_comparison':
                if (mock.finishScan) {
                  return {
                    id: 'next',
                    rows: [{ ...stable, path: replacement }],
                  };
                }
                return new Promise((resolve) => {
                  mock.report = (batch, completed) =>
                    args.progress.onmessage({
                      id: 'initial',
                      phase: 'metadata',
                      completed,
                      total: rows.length,
                      rows: batch,
                    });
                  mock.addFirst = () =>
                    mock.report(rows.slice(0, 1), rows.length);
                  mock.finishScan = () => resolve({ id: 'initial', rows });
                  mock.report(rows.slice(1), rows.length - 1);
                });
              case 'resolve_comparison':
                return new Promise((resolve) => {
                  mock.finishPrecision = () =>
                    resolve({
                      id: args.id,
                      row: { ...pending, status: 'same' },
                    });
                });
              default:
                throw Error(`예상하지 않은 Tauri 명령: ${command}`);
            }
          },
        };
      },
      { rows, replacement, stable, pending },
    );
    await page.goto(url);
    for (const side of ['왼쪽', '오른쪽']) {
      await page
        .getByRole('button', { name: `${side} 비교 항목 선택` })
        .click();
    }
    const list = page.locator('.list');
    const row = (name) => list.locator(`[data-row-path="${name}"]`);
    const anchor = row(path);
    const attributes = (target) =>
      target.evaluate((el) =>
        [el, ...el.querySelectorAll('[id], [aria-describedby]')].map((node) => [
          node.id,
          node.getAttribute('aria-describedby'),
        ]),
      );
    const assertReferences = async () => {
      const issues = await list.evaluate((el) => {
        const ids = [...document.querySelectorAll('[id]')].map(
          (node) => node.id,
        );
        const missing = [...el.querySelectorAll('[aria-describedby]')].flatMap(
          (node) =>
            node
              .getAttribute('aria-describedby')
              .split(/\s+/)
              .filter(
                (id) =>
                  !node
                    .closest('[data-row-path]')
                    .contains(document.getElementById(id)),
              ),
        );
        return { duplicates: ids.length - new Set(ids).size, missing };
      });
      assert.deepEqual(issues, { duplicates: 0, missing: [] });
    };
    await anchor.waitFor();
    const node = await anchor.elementHandle();
    const initial = await attributes(anchor);
    assert.ok(initial[0][0]);
    const assertStable = async () => {
      assert.ok(await anchor.evaluate((el, original) => el === original, node));
      assert.deepEqual(await attributes(anchor), initial);
    };
    assert.notEqual(initial[0][0], await row(similar).getAttribute('id'));
    await assertReferences();

    await page.evaluate(() => window.rowIdMock.addFirst());
    await row('a-first.ts').waitFor();
    await assertStable();
    const folder = row('dir');
    await folder.press('ArrowRight');
    await row('dir/child.ts').waitFor();
    await assertStable();
    await folder.press('ArrowLeft');
    await row('dir/child.ts').waitFor({ state: 'detached' });
    await assertStable();
    await page
      .getByRole('button', { name: '왼쪽 이름 정렬', exact: true })
      .click();
    await page
      .getByRole('button', { name: '왼쪽 이름 정렬, 오름차순' })
      .click();
    await assertStable();
    await setGlob(page, 'Exclude', 'a-first.ts');
    assert.equal(await row('a-first.ts').count(), 0);
    await assertStable();
    await setGlob(page, 'Exclude', '');
    await row('a-first.ts').waitFor();
    await assertStable();

    await page.evaluate(() => window.rowIdMock.finishScan());
    const left = anchor.getByRole('button', {
      name: `왼쪽 전송 선택: ${path}`,
    });
    await left.click();
    await assertStable();
    const pendingRow = row(pending.path);
    await assertRowStatus(pendingRow, '정밀 비교 대기');
    await assertRowStatus(row('broken.ts'), '읽을 수 없습니다.');
    await assertReferences();
    const waiting = pendingRow.locator('[id$="-pending"]');
    const statusId = await rowStatus(pendingRow).getAttribute('id');
    await waiting.waitFor({ state: 'attached' });
    await page.waitForFunction(() => Boolean(window.rowIdMock.finishPrecision));
    await page.evaluate(() => window.rowIdMock.finishPrecision());
    await waiting.waitFor({ state: 'detached' });
    assert.equal(await rowStatus(pendingRow).getAttribute('id'), statusId);
    await assertRowStatus(pendingRow, '동일');
    await assertStable();
    assert.equal(await left.getAttribute('aria-pressed'), 'true');
    assert.ok(await left.evaluate((el) => el === document.activeElement));

    const descriptions = (side) =>
      anchor.locator(`button.${side}`).evaluate((cell) =>
        cell
          .getAttribute('aria-describedby')
          .split(' ')
          .map((id) => {
            const target = document.getElementById(id);
            if (!cell.contains(target)) throw Error('다른 칸을 설명합니다.');
            return target.textContent;
          }),
      );
    const beforeSwap = await Promise.all(['left', 'right'].map(descriptions));
    assert.deepEqual(
      beforeSwap.map(([size]) => size),
      ['3 B', '7 B'],
    );
    assert.notEqual(beforeSwap[0][1], beforeSwap[1][1]);
    await page.getByRole('button', { name: '좌우 바꾸기' }).click();
    assert.deepEqual(await descriptions('left'), beforeSwap[1]);
    assert.deepEqual(await descriptions('right'), beforeSwap[0]);
    assert.equal(
      await anchor.locator('button.right').getAttribute('aria-pressed'),
      'true',
    );
    await assertStable();
    await assertReferences();

    await setGlob(page, 'Include', 'a-first.ts');
    await anchor.waitFor({ state: 'detached' });
    await setGlob(page, 'Include', '');
    await anchor.waitFor();
    assert.deepEqual(await attributes(anchor), initial);
    await node.dispose();

    await page.getByRole('button', { name: '새로 고침', exact: true }).click();
    await row(replacement).waitFor();
    await anchor.waitFor({ state: 'detached' });
    const oldIds = initial.map(([id]) => id).filter(Boolean);
    assert.ok(
      await page.evaluate(
        (ids) => ids.every((id) => !document.getElementById(id)),
        oldIds,
      ),
    );
    await assertReferences();
  } finally {
    await page.close();
  }
}

async function testFileTypeIcons(browser) {
  const page = await browser.newPage({
    viewport: { width: 1000, height: 510 },
  });
  try {
    await page.addInitScript(() => {
      const choices = ['/icons/left', '/icons/right'];
      const info = { size: 3, modified: 1700000000000 };
      const file = (path, status = 'same') => ({
        path,
        left: info,
        right: info,
        status,
      });
      const mock = (window.iconMock = { calls: [], pending: new Map() });
      mock.finish = (extension, kind) => {
        const { resolve, reject } = mock.pending.get(extension);
        mock.pending.delete(extension);
        if (kind === 'failure') {
          reject(Error('type icon unavailable'));
        } else if (kind === 'png') {
          const canvas = document.createElement('canvas');
          canvas.width = canvas.height = 32;
          canvas.getContext('2d').fillRect(0, 0, 15, 15);
          const base64 = canvas.toDataURL().split(',')[1];
          resolve(Uint8Array.from(atob(base64), (c) => c.charCodeAt(0)).buffer);
        } else {
          const rgba = new Uint8Array(1 + 32 * 32 * 4).fill(128);
          rgba[0] = 0x52;
          resolve(rgba.buffer);
        }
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
            case 'plugin:dialog|open':
              return choices.shift();
            case 'directory':
              return true;
            case 'available_space':
              return 4096;
            case 'start_comparison':
              return {
                id: 'old-icons',
                rows: [
                  { path: 'dir', left_dir: true, status: 'left' },
                  file('dir/nested.zip'),
                  file('a000.TXT', 'pending'),
                  ...Array.from({ length: 160 }, (_, i) =>
                    file(`a${String(i + 1).padStart(3, '0')}.txt`),
                  ),
                  file('z00.bad'),
                  file('z01.png'),
                  file('z02'),
                ],
              };
            case 'resolve_comparison':
              return { id: args.id, row: file(args.path, 'changed') };
            case 'replace_comparison':
              return {
                id: 'new-icons',
                rows: [file('a000.TXT'), file('z00.bad'), file('z01.gif')],
              };
            case 'file_type_icon':
              mock.calls.push(args);
              return new Promise((resolve, reject) => {
                mock.pending.set(args.extension, { resolve, reject });
              });
            default:
              throw Error(`Unexpected Tauri command: ${command}`);
          }
        },
      };
    });
    await page.goto(url);
    for (const side of ['왼쪽', '오른쪽']) {
      await page
        .getByRole('button', { name: `${side} 비교 항목 선택` })
        .click();
    }
    const list = page.locator('.folder .list');
    const row = (path) => list.locator(`[data-row-path="${path}"]`);
    const painted = (path) => row(path).locator('[data-system-icon]');
    const fallback = (path) => row(path).locator('.file-type-icon > svg');
    const pending = (extension) =>
      page.waitForFunction(
        (ext) => window.iconMock.pending.has(ext),
        extension,
      );
    const finish = (extension, kind) =>
      page.evaluate(
        ([ext, kind]) => window.iconMock.finish(ext, kind),
        [extension, kind],
      );
    const calls = () => page.evaluate(() => window.iconMock.calls);

    await pending('txt');
    await fallback('a000.TXT').first().waitFor();
    await row('a000.TXT')
      .getByRole('img', { name: '내용 다름', exact: true })
      .waitFor();
    await assertRowStatus(row('a000.TXT'), '내용 다름');
    assert.deepEqual(await calls(), [{ extension: 'txt' }]);
    const before = await row('a000.TXT').boundingBox();
    await finish('txt', 'png');
    await painted('a000.TXT').last().waitFor();
    assert.equal(await painted('a000.TXT').count(), 2);
    assert.deepEqual(await row('a000.TXT').boundingBox(), before);
    assert.equal((await painted('a000.TXT').first().boundingBox()).width, 15);
    assert.equal(await row('dir').locator('[data-icon-extension]').count(), 0);
    assert.equal(await row('dir/nested.zip').count(), 0);
    assert.equal(await painted('a160.txt').count(), 0);

    await list.evaluate((el) => el.scrollTo(0, el.scrollHeight));
    await pending('bad');
    await fallback('z02').first().waitFor();
    await finish('bad', 'failure');
    await pending('png');
    await fallback('z00.bad').first().waitFor();
    await setGlob(page, 'Include', '**/*.txt\n**/*.TXT');
    await row('z01.png').waitFor({ state: 'detached' });
    const path = page.getByRole('textbox', { name: '오른쪽 경로 입력' });
    await path.fill('/icons/replaced');
    await path.press('Enter');
    await page.waitForFunction(
      () =>
        !document.querySelector('[data-row-path="a001.txt"]') &&
        document.querySelector('[data-row-path="a000.TXT"]'),
    );
    await setGlob(page, 'Include', '');
    await fallback('z01.gif').first().waitFor();
    await painted('a000.TXT').first().waitFor();
    assert.equal(await painted('z01.gif').count(), 0);
    await finish('png', 'png');
    await pending('gif');
    assert.equal(await painted('z01.gif').count(), 0);
    await finish('gif', 'rgba');
    await painted('z01.gif').last().waitFor();
    assert.equal(await painted('z01.gif').count(), 2);
    await fallback('z00.bad').first().waitFor();
    assert.deepEqual(await calls(), [
      { extension: 'txt' },
      { extension: 'bad' },
      { extension: 'png' },
      { extension: 'gif' },
    ]);
  } finally {
    await page.close();
  }
}

async function testProgressiveComparison(browser) {
  const page = await browser.newPage({
    viewport: { width: 1000, height: 510 },
  });
  try {
    await page.addInitScript(() => {
      const roots = ['/left', '/right'];
      const info = { size: 3, modified: 1700000000000 };
      const file = (path, status = 'pending') => ({
        path,
        left: info,
        right: info,
        status,
      });
      const mock = {
        starts: [],
        requests: [],
        cancelled: [],
        jobs: new Map(),
        auto: false,
        complete(id, path, status = 'changed') {
          const key = `${id}:${path}`;
          const reply = this.jobs.get(key);
          this.jobs.delete(key);
          reply({ id, row: file(path, status) });
        },
      };
      window.precisionMock = mock;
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
              return roots.shift();
            case 'directory':
              return true;
            case 'available_space':
              return 4096;
            case 'read_text':
              return {
                value: `${args.root}/${args.key}`,
                parent: args.root,
                revision: `${args.root}/${args.key}`,
              };
            case 'save_text':
              mock.saved = args;
              return {
                value: args.value,
                parent: args.root,
                revision: 'saved',
              };
            case 'start_comparison': {
              mock.starts.push({ left: args.left, right: args.right });
              const id = String(mock.starts.length);
              const result = {
                id,
                rows: [
                  {
                    path: 'group',
                    left_dir: true,
                    right_dir: true,
                    status: 'same',
                  },
                  ...Array.from({ length: 40 }, (_, i) =>
                    file(`a${String(i).padStart(2, '0')}.txt`),
                  ),
                  file('group/nested.txt'),
                  ...(id === '1'
                    ? []
                    : [
                        {
                          path: 'group/scanned.txt',
                          left: { ...info, size: Number(id) },
                          status: 'left',
                        },
                      ]),
                  args.left === '/left'
                    ? { path: 'one.txt', left: info, status: 'left' }
                    : { path: 'one.txt', right: info, status: 'right' },
                ],
              };
              if (id === '1') return result;
              return new Promise((resolve) => {
                mock.finishScan = () => resolve(result);
              });
            }
            case 'resolve_comparison': {
              const list = document.querySelector('.list');
              const listBox = list.getBoundingClientRect();
              const heading = list
                .querySelector('.heading')
                .getBoundingClientRect();
              const row = [...list.querySelectorAll('[data-row-path]')].find(
                (element) => element.dataset.rowPath === args.path,
              );
              const box = row?.getBoundingClientRect();
              mock.requests.push({
                ...args,
                visible:
                  !!box &&
                  box.bottom > heading.bottom &&
                  box.top < listBox.bottom,
              });
              if (mock.auto)
                return { id: args.id, row: file(args.path, 'changed') };
              return new Promise((resolve) =>
                mock.jobs.set(`${args.id}:${args.path}`, resolve),
              );
            }
            case 'cancel_comparison':
              mock.cancelled.push(args.id);
              return;
            case 'prepare_copy':
              mock.preparing = true;
              return new Promise((resolve) => {
                mock.finishPrepare = () =>
                  resolve({
                    id: 1,
                    files: args.paths.map((path) => ({
                      path,
                      target: path,
                      size: 3,
                      exists: false,
                    })),
                  });
              });
            case 'execute_copy':
              return new Promise((resolve) => {
                mock.finishCopy = () =>
                  resolve([{ path: 'one.txt', status: 'copied' }]);
              });
            case 'refresh_transfer':
              return new Promise((resolve) => {
                mock.finishPatch = () =>
                  resolve({
                    rows: [
                      file('one.txt', 'same'),
                      file('group/copied.txt', 'same'),
                    ],
                    removed: [],
                    errors: [],
                    comparisonId: '3',
                  });
              });
            default:
              throw Error(`예상하지 않은 Tauri 명령: ${command}`);
          }
        },
      };
    });
    await page.goto(url);
    for (const side of ['왼쪽', '오른쪽']) {
      await page
        .getByRole('button', { name: `${side} 비교 항목 선택` })
        .click();
    }
    const list = page.locator('.list');
    const row = (path) => list.locator(`[data-row-path="${path}"]`);
    const status = page.locator('.folder-status');
    const progress = status.getByRole('progressbar', {
      name: '정밀 비교 진행률',
    });
    const cancel = status.getByRole('button', { name: '정밀 비교 취소' });
    const restart = status.getByRole('button', { name: '정밀 비교 다시 시작' });
    async function assertStatusLayout(transfer) {
      const geometry = await status.evaluate((el) => {
        const list = el.parentElement.querySelector('.list');
        const capacity = el.previousElementSibling;
        return {
          inOrder:
            list.nextElementSibling === capacity &&
            capacity.matches('.folder-capacity') &&
            el.nextElementSibling.matches('.transfer-slot'),
          listBottom: list.getBoundingClientRect().bottom,
          capacityTop: capacity.getBoundingClientRect().top,
          capacityBottom: capacity.getBoundingClientRect().bottom,
        };
      });
      const statusBox = await status.boundingBox();
      assert.ok(geometry.inOrder && statusBox);
      assert.ok(geometry.capacityTop >= geometry.listBottom - 1);
      assert.ok(statusBox.y >= geometry.capacityBottom - 1);
      if (transfer) {
        const box = await transfer.boundingBox();
        assert.ok(box && box.y >= statusBox.y + statusBox.height - 1);
        assert.ok(box.y + box.height <= page.viewportSize().height + 1);
      }
    }
    const back = page.getByRole('button', { name: '뒤로 가기' });
    const swap = page.getByRole('button', { name: '좌우 바꾸기' });
    const refresh = page.getByRole('button', { name: '새로 고침' });
    const filter = async (name) => {
      await page.getByRole('button', { name: /^상태:/ }).click();
      await page.getByRole('menuitemradio', { name }).click();
      await waitForFilter(page);
    };
    const calls = async (count) => {
      await page.waitForFunction(
        (count) => window.precisionMock.requests.length >= count,
        count,
      );
      return page.evaluate(() => window.precisionMock.requests);
    };
    const complete = (id, path, status) =>
      page.evaluate(
        ([id, path, status]) => window.precisionMock.complete(id, path, status),
        [id, path, status],
      );
    const scroll = (bottom) =>
      list.evaluate((el, bottom) => {
        el.scrollTop = bottom ? el.scrollHeight : 0;
      }, bottom);

    await row('a00.txt')
      .locator('[id$="-pending"]')
      .waitFor({ state: 'attached' });
    assert.equal(await progress.getAttribute('value'), '0');
    await status
      .getByRole('status')
      .filter({ hasText: '정밀 비교 중' })
      .waitFor();
    await assertStatusLayout();
    assert.equal(await status.getByText(/비교 완료/).count(), 0);
    await assertRowStatus(row('group'), /^하위 정밀 비교 대기 \d+개$/);
    const sizes = () => row('group').locator('[id$="-size"]').allTextContents();
    assert.equal(await row('group/nested.txt').count(), 0);
    assert.deepEqual(await sizes(), ['3 B', '3 B']);
    assert.deepEqual(
      (await calls(2)).map(({ path, visible }) => [path, visible]),
      [
        ['a00.txt', true],
        ['a01.txt', true],
      ],
    );
    await row('a00.txt').locator('button.left').press('Enter');
    await page.locator('.monaco-diff-editor').waitFor();
    await back.click();
    await scroll(true);
    const listTop = (await list.boundingBox()).y;
    const scrollTop = await list.evaluate((el) => el.scrollTop);
    assert.ok(scrollTop > 0);
    await complete('1', 'a01.txt');
    const third = (await calls(3))[2];
    await progress.and(page.locator('[value="1"]')).waitFor();
    assert.ok(third.visible && third.path > 'a20.txt');
    assert.equal((await list.boundingBox()).y, listTop);
    assert.equal(await list.evaluate((el) => el.scrollTop), scrollTop);
    assert.equal(
      await row('a00.txt')
        .locator('button.left')
        .evaluate((el) => el === document.activeElement),
      true,
    );

    await filter(/동일/);
    assert.equal(await row('a00.txt').count(), 0);
    await filter(/차이만/);
    await setGlob(page, 'Include', 'group/**');
    assert.equal(await row('group').getAttribute('aria-expanded'), 'false');
    assert.equal(await row('group/nested.txt').count(), 0);
    await complete('1', third.path);
    const fourth = (await calls(4))[3];
    assert.deepEqual([fourth.path, fourth.visible], ['a02.txt', false]);
    await row('group').locator('[data-folder-toggle]').first().click();
    await complete('1', fourth.path);
    const fifth = (await calls(5))[4];
    assert.deepEqual([fifth.path, fifth.visible], ['group/nested.txt', true]);
    await setGlob(page, 'Include', '');
    const sort = page.getByRole('button', { name: /^왼쪽 이름 정렬/ });
    await sort.click();
    await sort.click();
    await scroll(false);
    await complete('1', fifth.path);
    const sixth = (await calls(6))[5];
    assert.ok(sixth.visible && sixth.path > 'a20.txt');

    await row('a00.txt').locator('button.left').click();
    await complete('1', 'a00.txt', 'same');
    await row('a00.txt').waitFor({ state: 'detached' });
    assert.ok(await list.evaluate((el) => el.contains(document.activeElement)));
    await page
      .locator('.folder-capacity')
      .getByText('선택 1개 · 3 B')
      .waitFor();
    const firstSession = await calls(7);
    await cancel.click();
    await page.waitForFunction(() =>
      window.precisionMock.cancelled.includes('1'),
    );
    await status
      .getByRole('status')
      .filter({ hasText: '정밀 비교 중단' })
      .waitFor();
    assert.equal(
      await restart.evaluate((el) => el === document.activeElement),
      true,
    );
    await assertStatusLayout();
    const seventh = firstSession[6];
    await complete('1', sixth.path, 'same');
    await complete('1', seventh.path, 'same');
    await assertRowStatus(row(sixth.path), '정밀 비교 대기');
    await assertRowStatus(row(seventh.path), '정밀 비교 대기');

    await swap.click();
    await assertRowStatus(row('one.txt'), '오른쪽에만');
    await restart.click();
    await page.waitForFunction(() => window.precisionMock.finishScan);
    await status
      .getByRole('status')
      .filter({ hasText: '정밀 비교 대기' })
      .waitFor();
    assert.equal(await restart.getAttribute('aria-disabled'), 'true');
    await assertRowStatus(row(sixth.path), '정밀 비교 대기');
    await swap.click();
    await page.evaluate(() => window.precisionMock.finishScan());
    await calls(9);
    const scans = await page.evaluate(() => window.precisionMock.starts);
    assert.deepEqual(scans, [
      { left: '/left', right: '/right' },
      { left: '/right', right: '/left' },
    ]);
    await assertRowStatus(row('one.txt'), '왼쪽에만');
    assert.deepEqual(await sizes(), ['3 B', '5 B']);
    await filter(/구성 다름/);
    assert.equal(await row('group/scanned.txt').count(), 1);
    assert.equal(await row('group/nested.txt').count(), 0);
    assert.equal(await row('a00.txt').count(), 0);
    await row('one.txt').locator('button.left').click();
    await page.getByRole('button', { name: '오른쪽으로 복사' }).click();
    await page.waitForFunction(() => window.precisionMock.preparing);
    const old = (await calls(9)).filter(({ id }) => id === '2');
    assert.equal(old.length, 2);
    await complete('2', old[1].path, 'same');
    await page.evaluate(() => window.precisionMock.finishPrepare());
    const dialog = page.getByRole('dialog', { name: '파일 복사 확인' });
    await dialog.getByRole('button', { name: '복사', exact: true }).click();
    await page.waitForFunction(() => window.precisionMock.finishCopy);
    const viewport = page.viewportSize();
    await page.setViewportSize({ width: 360, height: 620 });
    const transfer = page.getByRole('region', { name: '파일 전송 진행' });
    await transfer.waitFor();
    await status
      .getByRole('status')
      .filter({ hasText: '정밀 비교 대기' })
      .waitFor();
    await assertStatusLayout(transfer);
    assert.equal(await cancel.getAttribute('aria-disabled'), 'true');
    for (const control of [cancel, progress]) {
      const box = await control.boundingBox();
      assert.ok(box && box.x >= 0 && box.x + box.width <= 360);
    }
    await page.evaluate(() => window.precisionMock.finishCopy());
    await page.waitForFunction(() => window.precisionMock.finishPatch);
    const notice = page.locator('.transfer-notice[data-visible]');
    await notice
      .getByRole('status')
      .filter({ hasText: /^1개 복사 완료$/ })
      .waitFor();
    await assertStatusLayout(notice);
    await page.setViewportSize(viewport);
    await complete('2', old[0].path, 'same');
    assert.equal(await row(old[0].path).count(), 0);
    assert.equal(await row(old[1].path).count(), 0);
    assert.equal(await row('one.txt').count(), 1);
    await page.evaluate(() => {
      window.precisionMock.auto = true;
      window.precisionMock.finishPatch();
    });
    await page.waitForFunction(() => {
      const bar = document.querySelector('.precision-progress progress');
      return bar.value === bar.max;
    });
    await status
      .getByRole('status')
      .filter({ hasText: /정밀 비교 완료 · 차이 \d+개 · \d+\.\d초 소요/ })
      .waitFor();
    await assertStatusLayout();
    assert.equal(await row('one.txt').count(), 0);
    assert.equal(await row('group/scanned.txt').count(), 1);
    assert.equal(await row('group/copied.txt').count(), 0);
    assert.equal(await row(old[0].path).count(), 0);
    assert.deepEqual(await sizes(), ['6 B', '8 B']);
    await filter(/내용 다름/);
    assert.equal(await row('group/scanned.txt').count(), 0);
    assert.equal(await row('group/nested.txt').count(), 1);
    await assertRowStatus(row(old[0].path), '내용 다름');
    await filter(/차이만/);
    const requests = await page.evaluate(() => window.precisionMock.requests);
    assert.equal(requests.filter(({ id }) => id === '3').length, 41);
    assert.equal(
      new Set(requests.map(({ id, path }) => `${id}:${path}`)).size,
      requests.length,
    );

    await page.evaluate(() => (window.precisionMock.auto = false));
    await refresh.click();
    await page.waitForFunction(() => window.precisionMock.starts.length === 3);
    await page.evaluate(() => window.precisionMock.finishScan());
    await page.waitForFunction(() => window.precisionMock.jobs.size > 0);
    await row('a00.txt').locator('button.left').press('Enter');
    await page
      .getByRole('button', { name: /오른쪽에서 왼쪽으로 반영/ })
      .click();
    await page.getByText('텍스트 동일', { exact: true }).waitFor();
    await page.getByRole('button', { name: '왼쪽 저장' }).click();
    await page.waitForFunction(() => window.precisionMock.starts.length === 4);
    await page.waitForFunction(() =>
      window.precisionMock.cancelled.includes('3'),
    );
    await page.evaluate(() => {
      const mock = window.precisionMock;
      for (const request of mock.requests.filter(({ id }) => id === '3')) {
        if (mock.jobs.has(`${request.id}:${request.path}`))
          mock.complete(request.id, request.path, 'same');
      }
      mock.auto = true;
      mock.finishScan();
    });
    await page
      .getByRole('status', { name: '왼쪽 저장 상태' })
      .getByText('저장됨')
      .waitFor();
    assert.deepEqual(
      await page.evaluate(() => {
        const { root, key, value } = window.precisionMock.saved;
        return { root, key, value };
      }),
      { root: '/left', key: 'a00.txt', value: '/right/a00.txt' },
    );
    await back.click();
    await page.waitForFunction(() => {
      const bar = document.querySelector('.precision-progress progress');
      return bar.value === bar.max;
    });
    await assertRowStatus(row('a00.txt'), '내용 다름');
    assert.deepEqual(await sizes(), ['7 B', '3 B']);
  } finally {
    await page.close();
  }
}

function nativeFolderPaths(page) {
  return page
    .locator('.folder-path input')
    .evaluateAll((inputs) => inputs.map((input) => input.value));
}

async function assertNarrowFolderPathRow(page) {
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

async function testFolderPathChanges(browser) {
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

async function loadTreeModule(name) {
  const source = await readFile(
    new URL(`../src/${name}.ts`, import.meta.url),
    'utf8',
  );
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
  });
  return import(
    `data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`
  );
}

async function testProjectionWork() {
  const { FolderProjection } = await loadTreeModule('visible-folder-rows');
  const { visibleRows } = await loadTreeModule('tree');
  let reads = 0;
  const file = (path, children = []) => ({
    get path() {
      reads++;
      return path;
    },
    get children() {
      reads++;
      return children;
    },
  });
  const folder = 'toggle';
  const nested = 'toggle/nested';
  const leaf = 'toggle/nested/leaf';
  const tree = [
    file('closed', [
      {
        get path() {
          throw Error('접힌 폴더의 하위 행을 읽었습니다.');
        },
        get children() {
          throw Error('접힌 폴더의 하위 행을 읽었습니다.');
        },
      },
    ]),
    file(
      'steady',
      Array.from({ length: 10000 }, (_, i) => file(`steady/${i}`)),
    ),
    file(folder, [file(nested, [file(leaf)])]),
    file('tail'),
  ];
  const baselineOpen = new Set(['steady', nested]);
  let projection = new FolderProjection(tree, baselineOpen);
  const closedPaths = projection.visible.map((row) => row.path);
  assert.equal(closedPaths.length, 10004);
  const expandedPaths = [...closedPaths.slice(0, -1), nested, leaf, 'tail'];
  // Prime sibling indexes, then measure only logical list updates, not rendering.
  projection = projection.toggle(folder).toggle(folder);
  let oldReads = 0;
  let newReads = 0;
  for (let i = 0; i < 12; i++) {
    if (!baselineOpen.delete(folder)) baselineOpen.add(folder);
    reads = 0;
    const baseline = visibleRows(tree, (row) => baselineOpen.has(row.path));
    oldReads += reads;
    reads = 0;
    projection = projection.toggle(folder);
    newReads += reads;
    const expected = baselineOpen.has(folder) ? expandedPaths : closedPaths;
    assert.equal(projection.visible.length, baseline.length);
    for (const index of [0, 1, 5000, 10001, 10002, 10003, 10004, 10005]) {
      assert.equal(projection.visible.at(index)?.path, expected[index]);
      if (expected[index])
        assert.equal(projection.visible.indexOf(expected[index]), index);
    }
    assert.equal(projection.visible.indexOf(leaf), expected.indexOf(leaf));
    assert.deepEqual(
      baseline.map((row) => row.path),
      expected,
    );
    assert.deepEqual(
      projection.visible.map((row) => row.path),
      expected,
    );
    assert.strictEqual(projection.withTree(tree).visible, projection.visible);
  }
  assert.ok(newReads < oldReads / 100);
  assert.strictEqual(projection.toggle(nested).visible, projection.visible);
  projection = projection.toggle(folder).withTree(null);
  assert.equal(projection.visible.length, 0);
  assert.deepEqual(
    projection.withTree([tree[3], tree[2]]).visible.map((row) => row.path),
    ['tail', folder, nested, leaf],
  );
  const orphan = file('missing/parent', [file('missing/parent/leaf')]);
  const partial = new FolderProjection([orphan], new Set()).toggle(orphan.path);
  const complete = partial.withTree([file('missing', [orphan])]);
  assert.deepEqual(
    partial.visible.map((row) => row.path),
    ['missing/parent', 'missing/parent/leaf'],
  );
  assert.deepEqual(
    complete.visible.map((row) => row.path),
    ['missing'],
  );
  assert.deepEqual(
    complete.toggle('missing').visible.map((row) => row.path),
    ['missing', 'missing/parent', 'missing/parent/leaf'],
  );
  console.log(`표시 목록 토글 12회 행 접근: ${oldReads} → ${newReads}`);
}

async function testComparisonRowWork(browser) {
  const page = await browser.newPage();
  try {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'platform', { value: 'Win32' });
      let previous = new Map();
      const probe = (window.rowWork = { commits: [], space: [] });
      window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
        supportsFiber: true,
        inject: () => 1,
        onCommitFiberRoot(_renderer, root) {
          const next = new Map();
          function visit(first) {
            for (let fiber = first; fiber; fiber = fiber.sibling) {
              if (
                fiber.type === 'div' &&
                fiber.memoizedProps?.className === 'row-controls'
              ) {
                const path = fiber.stateNode.firstElementChild.dataset.rowPath;
                // A row render creates new wrapper JSX props, even if the DOM
                // is unchanged. A memo bailout retains the committed props.
                next.set(path, fiber.memoizedProps);
              } else {
                visit(fiber.child);
              }
            }
          }
          visit(root.current);
          probe.count = next.size;
          probe.commits.push({
            rendered: [...next.keys()].filter(
              (path) => next.get(path) !== previous.get(path),
            ),
            removed: [...previous.keys()].filter((path) => !next.has(path)),
          });
          previous = next;
        },
      };
      const roots = ['/left', '/right'];
      const info = { size: 3, modified: 1700000000000 };
      const file = (path) => ({
        path,
        left: info,
        right: info,
        status: 'same',
      });
      const rows = [
        { path: 'dir', left_dir: true, right_dir: true, status: 'same' },
        file('dir/child.txt'),
        ...Array.from({ length: 10000 }, (_, index) =>
          file(`row-${index}.txt`),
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
        async invoke(command) {
          switch (command) {
            case 'plugin:event|listen':
              return 0;
            case 'plugin:event|unlisten':
            case 'cancel_comparison':
              return;
            case 'choose_source':
            case 'plugin:dialog|open':
              return roots.shift();
            case 'directory':
              return true;
            case 'available_space':
              return new Promise((resolve) => probe.space.push(resolve));
            case 'start_comparison':
              return {
                id: 'row-work',
                rows: probe.refresh
                  ? [
                      ...rows,
                      ...Array.from({ length: 120 }, (_, i) =>
                        file(`aaa-${i}.txt`),
                      ),
                    ]
                  : rows,
              };
            default:
              throw Error(`예상하지 않은 Tauri 명령: ${command}`);
          }
        },
      };
    });
    await page.goto(url);
    for (const side of ['왼쪽', '오른쪽']) {
      await page
        .getByRole('button', { name: `${side} 비교 항목 선택` })
        .click();
    }
    const folder = page.locator('[data-row-path="dir"]');
    const child = page.locator('[data-row-path="dir/child.txt"]');
    const selected = page.getByRole('button', {
      name: '왼쪽 전송 선택: row-0.txt',
      exact: true,
    });
    await selected.waitFor();
    await page.waitForFunction(() => window.rowWork.space.length === 2);
    const items = page.locator('.folder .list [role=listitem]');
    const list = page.locator('.folder .list');
    const edge = await list
      .locator('[data-row-path]')
      .last()
      .getAttribute('data-row-path');
    assert.equal(
      await folder.locator('../..').getAttribute('aria-setsize'),
      '10001',
    );
    assert.ok((await page.evaluate(() => window.rowWork.count)) < 100);
    await page.evaluate(() => window.rowWork.commits.splice(0));
    async function assertWork(rendered, removed = []) {
      const commits = await page.evaluate(() =>
        window.rowWork.commits.splice(0),
      );
      assert.ok(commits.length > 0);
      assert.deepEqual(
        commits.flatMap((commit) => commit.rendered).sort(),
        rendered,
      );
      assert.deepEqual(
        commits.flatMap((commit) => commit.removed),
        removed,
      );
    }

    await folder.press('ArrowRight');
    await child.waitFor();
    await assertWork(['dir', 'dir/child.txt'], [edge]);
    await folder.press('ArrowLeft');
    await child.waitFor({ state: 'detached' });
    await assertWork(['dir', edge].sort(), ['dir/child.txt']);
    await selected.click();
    await page
      .locator('.folder-capacity')
      .getByText('선택 1개 · 3 B')
      .waitFor();
    await assertWork(['row-0.txt']);
    await page.evaluate(() => window.rowWork.space[0](200));
    await page.getByText('여유 공간: 200 B', { exact: true }).waitFor();
    await assertWork([]);
    const rowAt = (position) => list.locator(`[aria-posinset="${position}"]`);
    const jump = async (fraction) => {
      await list.evaluate(
        (el, fraction) =>
          (el.scrollTop = fraction * (el.scrollHeight - el.clientHeight)),
        fraction,
      );
      await page.waitForFunction(
        () => {
          const el = document.querySelector('.folder .list');
          const top = el
            .querySelector('.heading')
            .getBoundingClientRect().bottom;
          const bottom = el.getBoundingClientRect().top + el.clientHeight;
          const rows = [...el.querySelectorAll('.row-controls')]
            .map((row) => row.getBoundingClientRect())
            .filter((rect) => rect.bottom > top && rect.top < bottom);
          return (
            rows.length &&
            rows[0].top <= top + 1 &&
            rows.at(-1).bottom >= bottom - 1 &&
            rows.every(
              (rect, i) => !i || Math.abs(rows[i - 1].bottom - rect.top) < 1,
            )
          );
        },
        null,
        { timeout: 4000 },
      );
      assert.ok(
        (await items.count()) <=
          (await list.evaluate(
            (el) =>
              Math.ceil(
                el.clientHeight /
                  el.querySelector('.row-controls').getBoundingClientRect()
                    .height,
              ) + 18,
          )),
      );
    };
    const end = rowAt(10001).locator('button.left');
    await selected.press('End');
    await end.waitFor({ timeout: 4000 });
    assert.ok(await end.evaluate((el) => document.activeElement === el));
    await end.click({ modifiers: ['Shift'] });
    await page.getByText(/선택 10000개/).waitFor({ timeout: 4000 });
    await end.press('Home');
    await page.getByRole('button', { name: '복사 선택 해제' }).click();
    await page.getByText(/선택 0개/).waitFor();
    await folder.locator('button.left').press('Control+a');
    await page.getByText(/선택 10000개/).waitFor({ timeout: 4000 });
    await folder.press('ArrowRight');
    assert.equal(
      await child.locator('../..').getAttribute('aria-setsize'),
      '10002',
    );
    await page.setViewportSize({ width: 760, height: 520 });
    await list.evaluate((el) => (el.scrollLeft = 60));
    for (const f of [0.5, 1, 0.13, 0.9, 0]) await jump(f);
    assert.ok(await list.evaluate((el) => el.scrollLeft > 0));
    await folder.press('ArrowLeft');
    await page.setViewportSize({ width: 1280, height: 720 });
    await jump(0.5);
    await jump(1);
    await end.press('ArrowUp');
    assert.ok(
      await rowAt(10000)
        .locator('button.left')
        .evaluate((el) => document.activeElement === el),
    );
    await jump(0);
    await selected.focus();
    await page.evaluate(() => (window.rowWork.refresh = true));
    await page.keyboard.press('F5');
    await page.waitForFunction(
      () =>
        document.activeElement
          ?.closest('[aria-posinset]')
          ?.getAttribute('aria-posinset') === '122',
      null,
      { timeout: 4000 },
    );
    assert.ok(await selected.evaluate((el) => el === document.activeElement));
    await jump(0.5);
    const anchor = await list.evaluate(
      (el) =>
        el.scrollTop /
        el.querySelector('.row-controls').getBoundingClientRect().height,
    );
    await list.evaluate((el) => (el.style.fontSize = '18px'));
    await page.waitForFunction(
      (anchor) => {
        const el = document.querySelector('.folder .list');
        const height = el
          .querySelector('.row-controls')
          .getBoundingClientRect().height;
        return height > 33 && Math.abs(el.scrollTop / height - anchor) < 1;
      },
      anchor,
      { timeout: 4000 },
    );
    await jump(1);
  } finally {
    await page.close();
  }
}

await testProjectionWork();
async function testVerdictWork() {
  const { applyVerdicts, buildTree, filterTree, snapshot, treeBuilder } =
    await loadTreeModule('tree');
  const meta = { size: 10, modified: 8 };
  const folder = (path) => ({
    path,
    status: 'same',
    left_dir: true,
    right_dir: true,
  });
  let rows = Array.from({ length: 100 }, (_, i) => [
    folder('d' + i),
    folder('d' + i + '/sub'),
    ...Array.from({ length: 100 }, (_, j) => ({
      path: 'd' + i + '/sub/' + j,
      left: meta,
      right: meta,
      status: 'pending',
    })),
  ]).flat();
  const order = { side: 'left', column: 'size', descending: true };
  const build = treeBuilder(order, new Set(), false);
  let tree = build(rows);
  const modes = [
    'same',
    'changed',
    'error',
    'pending',
    'diff',
    'structure',
  ].map((mode) => {
    const cache = new WeakMap();
    let calls = 0;
    const match = (node) =>
      mode === 'structure'
        ? node.structureChanged
        : mode === 'diff'
          ? ['pending', 'changed'].includes(node.status)
          : mode === node.status;
    const select = (group) =>
      filterTree(
        group,
        (node) => {
          calls++;
          return match(node);
        },
        undefined,
        cache,
      );
    const initial = select(tree);
    return (expected) => {
      calls = 0;
      const actual = select(tree);
      assert.ok(calls <= 3);
      if (mode === 'structure') assert.equal(actual, initial);
      assert.deepEqual(actual, filterTree(expected, match));
    };
  });
  for (const batch of [[2], [3, 4, 5], [6, 7]]) {
    const verdicts = new Map(
      batch.map((i, k) => {
        const previous = rows[i];
        return [
          previous.path,
          {
            previous,
            row: {
              ...previous,
              status: ['same', 'changed', 'error'][k],
              error: k === 2 ? 'read' : undefined,
            },
          },
        ];
      }),
    );
    const old = tree;
    const before = rows;
    rows = applyVerdicts(rows, verdicts);
    tree = build(rows);
    assert.equal(applyVerdicts(rows, verdicts), rows);
    assert.equal(build(rows), tree);
    assert.equal(rows[5000], before[5000]);
    assert.equal(tree[1], old[1]);
    assert.equal(tree[0].folderBytes, old[0].folderBytes);
    assert.equal(
      tree[0].children[0].children[99],
      old[0].children[0].children[99],
    );
    assert.deepEqual(snapshot(rows).counts, snapshot(rows.slice()).counts);
    const expected = buildTree(rows, order);
    assert.deepEqual(tree, expected);
    for (const check of modes) check(expected);
  }
}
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
  assert.equal(await header.innerText(), 'Diffs');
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
    assert.deepEqual([width, height], [126, 36]);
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
  await page.getByText(/바이너리/).waitFor();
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
      expectAligned(button.width, 126);
      expectAligned(button.height, 36);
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
    ['구성 다름', 'a', 'binary'],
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
  await page.locator('.char-insert').first().waitFor();
  await page.getByText(/다음/).click();
  await page.getByText('2 / 2', { exact: true }).waitFor();
  await page.getByText(/이전/).click();
  await page.getByText('1 / 2', { exact: true }).waitFor();
  await back.click();
  assert.equal(await row.getAttribute('aria-pressed'), 'true');

  const preview = page.getByRole('region', { name: '이미지 비교' });
  const left = preview.getByRole('region', { name: '왼쪽', exact: true });
  const right = preview.getByRole('region', { name: '오른쪽', exact: true });
  const fileRow = (path) => page.locator(`button[title="images/${path}"]`);
  const imageIncludes = 'images/*.*\nimages/**/shared.PNG';
  const imageExcludes = '**/dist/**\n**/*.unused';
  await setGlob(page, 'Exclude', imageExcludes);
  await globButton(page, 'Include').click();
  await include.fill(imageIncludes);
  await waitForFilter(page);
  const paired = fileRow('pair.WeBp');
  for (const method of ['preventDefault', 'stopPropagation']) {
    await include.evaluate((el, method) => {
      el.addEventListener('keydown', (event) => event[method](), {
        once: true,
      });
    }, method);
    await include.press('Escape');
    assert.equal(await paired.isVisible(), true);
    assert.equal(await include.inputValue(), imageIncludes);
  }
  await page.keyboard.press('Escape');
  assert.equal(await include.count(), 0);
  await fileRow('right').click();
  await paired.click();
  const list = page.locator('.list');
  const scroll = await list.evaluate((el) => el.scrollTop);
  assert.ok(scroll > 0);
  await paired.press('Enter');
  await left.getByText('원본: 2 × 3 px', { exact: true }).waitFor();
  await right.getByText('원본: 3 × 2 px', { exact: true }).waitFor();
  const leftImage = left.getByRole('img');
  const rightImage = right.getByRole('img');
  assert.ok(
    (await leftImage.boundingBox()).x < (await rightImage.boundingBox()).x,
  );
  const urls = await Promise.all([
    leftImage.getAttribute('src'),
    rightImage.getAttribute('src'),
  ]);
  assert.ok(urls.every((url) => url?.startsWith('blob:')));
  async function assertRestoredList() {
    await paired.waitFor();
    assert.equal(await paired.getAttribute('aria-pressed'), 'true');
    await assertGlob(page, 'Include', imageIncludes);
    await assertGlob(page, 'Exclude', imageExcludes);
    await assertStatus('차이만');
    assert.equal(await fileRow('left').getAttribute('aria-expanded'), 'true');
    assert.equal(await fileRow('right').getAttribute('aria-expanded'), 'false');
    assert.equal(await list.evaluate((el) => el.scrollTop), scroll);
  }
  await back.click();
  await assertRestoredList();
  assert.deepEqual(
    await page.evaluate(
      (urls) =>
        Promise.all(
          urls.map((url) =>
            fetch(url).then(
              () => false,
              () => true,
            ),
          ),
        ),
      urls,
    ),
    [true, true],
  );
  await paired.press('Enter');
  await leftImage.waitFor();
  await page.keyboard.press('Escape');
  await assertRestoredList();

  const highlight = preview.getByRole('checkbox', { name: '픽셀 차이 강조' });
  const overlays = preview.locator('.image-mask, .image-extra');
  async function openPair(name) {
    await fileRow(name).dblclick();
    await preview.locator('input:enabled').waitFor();
    assert.equal(await highlight.isChecked(), true);
  }

  await chooseStatus('전체');
  await openPair('same.png');
  assert.equal(await overlays.count(), 0);
  await back.click();

  async function assertPixel(side, x, y) {
    const mask = side.locator('.image-mask[width="960"][height="240"]');
    assert.deepEqual(
      await mask.evaluate(
        (canvas, { x, y }) => {
          const { width, height } = canvas;
          const context = canvas.getContext('2d');
          const { data } = context.getImageData(0, 0, width, height);
          let count = 0;
          for (let i = 3; i < data.length; i += 4) {
            if (data[i]) count++;
          }
          const offset = (y * width + x) * 4;
          return { rgba: Array.from(data.slice(offset, offset + 4)), count };
        },
        { x, y },
      ),
      { rgba: [255, 0, 255, 102], count: 1 },
    );
  }

  async function capturePixelArea(locator) {
    const png = (await locator.screenshot({ scale: 'css' })).toString('base64');
    return page.evaluate(
      async ({ png, x, y }) => {
        const image = new Image();
        image.src = `data:image/png;base64,${png}`;
        await image.decode();
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 5;
        const context = canvas.getContext('2d');
        const px = Math.floor(((x + 0.5) * image.width) / 960);
        const py = Math.floor(((y + 0.5) * image.height) / 240);
        context.drawImage(image, 2 - px, 2 - py);
        return Array.from(context.getImageData(0, 0, 5, 5).data);
      },
      { png, x, y },
    );
  }

  const originalViewport = page.viewportSize();
  const wideViewport = { width: 2200, height: 900 };
  await page.setViewportSize(wideViewport);
  await openPair('pixel.png');
  await assertPixel(left, x, y);
  await assertPixel(right, x, y);

  await page.setViewportSize({ width: 420, height: 800 });
  assert.ok((await leftImage.boundingBox()).width < 960 / 5);
  await page.waitForFunction(() =>
    [...document.querySelectorAll('canvas.image-mask')].every(
      (canvas) =>
        canvas.width === Math.ceil(canvas.getBoundingClientRect().width),
    ),
  );
  const emphasized = [
    await capturePixelArea(leftImage),
    await capturePixelArea(rightImage),
  ];
  await highlight.uncheck();
  assert.equal(await overlays.count(), 0);
  assert.equal(await leftImage.isVisible(), true);
  assert.equal(await rightImage.isVisible(), true);
  const original = [
    await capturePixelArea(leftImage),
    await capturePixelArea(rightImage),
  ];
  for (const [side, pixels] of emphasized.entries()) {
    let addedRed = 0;
    let removedGreen = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      addedRed += pixels[i] - original[side][i];
      removedGreen += original[side][i + 1] - pixels[i + 1];
    }
    assert.ok(addedRed >= 50 && removedGreen >= 30, `강조가 흐림: ${side}`);
  }

  await page.setViewportSize(wideViewport);
  await highlight.check();
  await assertPixel(left, x, y);
  await assertPixel(right, x, y);
  await back.click();

  await openPair('alpha.png');
  await assertPixel(left, clear.x, clear.y);
  await assertPixel(right, clear.x, clear.y);
  await back.click();
  await page.setViewportSize(originalViewport);

  await openPair('size.png');
  assert.equal(await preview.locator('.image-mask').count(), 0);
  const a = await leftImage.boundingBox();
  const b = await rightImage.boundingBox();
  const aExtra = await left.locator('.image-extra').boundingBox();
  const bExtra = await right.locator('.image-extra').boundingBox();
  const near = (actual, expected) =>
    assert.ok(Math.abs(actual - expected) < 0.05, `${actual} ≈ ${expected}`);
  near(a.y, b.y);
  near(a.width, 2 * b.width);
  near(b.height, 1.5 * a.height);
  near(a.width / 4, a.height);
  near(aExtra.x, a.x + b.width);
  near(aExtra.y, a.y);
  near(aExtra.width, b.width);
  near(aExtra.height, a.height);
  near(bExtra.x, b.x);
  near(bExtra.y, b.y + a.height);
  near(bExtra.width, b.width);
  near(bExtra.height, b.height - a.height);
  const extra = preview.locator('.image-extra');
  const extraStyles = await extra.evaluateAll((els) =>
    els.map((el) => el.getAttribute('style')),
  );
  for (const swapped of [true, false]) {
    await swap.click();
    await left
      .getByText(`원본: ${swapped ? '480 × 360' : '960 × 240'} px`)
      .waitFor();
    await right
      .getByText(`원본: ${swapped ? '960 × 240' : '480 × 360'} px`)
      .waitFor();
    assert.deepEqual(
      await extra.evaluateAll((els) =>
        els.map((el) => el.getAttribute('style')),
      ),
      swapped ? [extraStyles[1], extraStyles[0]] : extraStyles,
    );
  }
  await back.click();

  const nestedImage = fileRow('left/shared.PNG');
  for (const keyboard of [false, true]) {
    if (keyboard) await nestedImage.press('Enter');
    else await nestedImage.dblclick();
    await left.getByText('원본: 2 × 3 px', { exact: true }).waitFor();
    await right.getByText('파일 없음', { exact: true }).waitFor();
    assert.equal(await right.getByRole('img').count(), 0);
    assert.equal(await highlight.count(), 0);
    assert.equal(await overlays.count(), 0);
    if (keyboard) await page.keyboard.press('Escape');
    else await back.click();
    await nestedImage.waitFor();
    assert.equal(await nestedImage.getAttribute('aria-pressed'), 'true');
    assert.equal(await fileRow('left').getAttribute('aria-expanded'), 'true');
  }
  await fileRow('right').press('ArrowRight');
  await fileRow('right/shared.PNG').press('Enter');
  await right.getByText('원본: 2 × 3 px', { exact: true }).waitFor();
  await left.getByText('파일 없음', { exact: true }).waitFor();
  assert.equal(await left.getByRole('img').count(), 0);
  await back.click();
  await fileRow('photo.JpEg').dblclick();
  await right.getByText('원본: 4 × 5 px', { exact: true }).waitFor();
  await back.click();
  await fileRow('broken.png').dblclick();
  await left.getByRole('alert').filter({ hasText: '손상' }).waitFor();
  await right.getByText('파일 없음', { exact: true }).waitFor();
  await back.click();
  const swapLabels = { left: '왼쪽에만', right: '오른쪽에만' };
  const swapIncludes = 'images/**/shared.PNG';
  const rowTitles = () =>
    page
      .locator('button.row')
      .evaluateAll((rows) => rows.map((row) => row.title));
  await setGlob(page, 'Include', swapIncludes);
  for (const [mode, original, reversed] of [
    ['left', left, right],
    ['right', right, left],
  ]) {
    const other = mode === 'left' ? 'right' : 'left';
    const target = fileRow(`${mode}/shared.PNG`);
    await chooseStatus(swapLabels[mode]);
    await target.waitFor();
    const visible = await rowTitles();
    await swap.click();
    await assertStatus(swapLabels[other]);
    await assertGlob(page, 'Include', swapIncludes);
    await assertGlob(page, 'Exclude', imageExcludes);
    assert.deepEqual(await rowTitles(), visible);
    await assertRowStatus(target, swapLabels[other]);
    for (const [label, pattern] of [
      ['Include', 'images/*/shared.PNG'],
      ['Exclude', '**/*.txt'],
    ]) {
      await setGlob(page, label, pattern);
      await assertStatus(swapLabels[other]);
      assert.deepEqual(await rowTitles(), visible);
    }
    await target.press('Enter');
    await assertPaths(
      `b/images/${mode}/shared.PNG`,
      `a/images/${mode}/shared.PNG`,
    );
    await reversed.getByRole('img').waitFor();
    await original.getByText('파일 없음').waitFor();
    await swap.click();
    await original.getByRole('img').waitFor();
    await reversed.getByText('파일 없음').waitFor();
    await back.click();
    await target.waitFor();
    await assertPaths('a', 'b');
    await assertStatus(swapLabels[mode]);
    await assertRowStatus(target, swapLabels[mode]);
    assert.equal(await target.getAttribute('aria-pressed'), 'true');
    await assertGlob(page, 'Include', 'images/*/shared.PNG');
    await assertGlob(page, 'Exclude', '**/*.txt');
    await setGlob(page, 'Include', swapIncludes);
    await setGlob(page, 'Exclude', imageExcludes);
  }
  await chooseStatus('전체');
  await setGlob(page, 'Include', imageIncludes);
  await fileRow('huge.png').dblclick();
  await left.getByRole('alert').filter({ hasText: '8192픽셀' }).waitFor();
  await back.click();
  const excludeButton = globButton(page, 'Exclude');
  await excludeButton.click();
  assert.ok(await focused(globEditor(page, 'Exclude')));
  await page.keyboard.press('Escape');
  assert.equal(await globEditor(page, 'Exclude').count(), 0);
  assert.ok(await focused(excludeButton));
  assert.equal(await back.count(), 1);
  await returnHome(true);

  assert.equal(await recent.getAttribute('open'), null);
  await summary.click();
  await folderRecent.click();
  await fileRow('huge.png').waitFor();
  await assertGlob(page, 'Include', imageIncludes);
  await assertGlob(page, 'Exclude', imageExcludes);
  assert.equal(await fileRow('huge.png').getAttribute('aria-pressed'), 'true');
  await returnHome();
  assert.equal(await recent.getAttribute('open'), null);
  await summary.click();
  await recent.getByRole('button', { name: '최근 비교 제거' }).click();
  await recent.getByText('최근 비교가 없습니다.').waitFor();
  await summary.click();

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

  await writeFile(join(dir, 'renamed.PNG'), alphaBase);
  await choose(0, 'a/images/same.png', false);
  await choose(1, 'renamed.PNG', false);
  await preview.locator('input:enabled').waitFor();
  await left.getByRole('img', { name: 'same.png', exact: true }).waitFor();
  await right.getByRole('img', { name: 'renamed.PNG', exact: true }).waitFor();
  assert.equal(await highlight.isChecked(), true);
  assert.equal(await overlays.count(), 0);
  await returnHome();

  await page.setViewportSize(wideViewport);
  await choose(0, 'a/images/pixel.png', false);
  await drop(1, 'changed.PnG', 'b/images/pixel.png');
  await preview.locator('input:enabled').waitFor();
  assert.equal(await highlight.isChecked(), true);
  await assertPixel(left, x, y);
  await assertPixel(right, x, y);
  await highlight.uncheck();
  assert.equal(await overlays.count(), 0);
  assert.equal(await leftImage.isVisible(), true);
  assert.equal(await rightImage.isVisible(), true);
  await swap.click();
  await assertPaths('changed.PnG', 'pixel.png');
  await left.getByRole('img', { name: 'changed.PnG', exact: true }).waitFor();
  await right.getByRole('img', { name: 'pixel.png', exact: true }).waitFor();
  assert.equal(await highlight.isChecked(), false);
  assert.equal(await overlays.count(), 0);
  await highlight.check();
  await assertPixel(left, x, y);
  await assertPixel(right, x, y);
  await swap.click();
  await assertPaths('pixel.png', 'changed.PnG');
  await left.getByRole('img', { name: 'pixel.png', exact: true }).waitFor();
  await right.getByRole('img', { name: 'changed.PnG', exact: true }).waitFor();
  await assertPixel(left, x, y);
  await assertPixel(right, x, y);
  await returnHome(true);
  await preview.waitFor({ state: 'detached' });
  await page.setViewportSize(originalViewport);

  await choose(0, 'a/config.ts', false);
  await drop(1, 'other.WeBp', 'b/images/pair.WeBp');
  await page
    .getByRole('alert')
    .filter({ hasText: '이미지와 텍스트' })
    .waitFor();
  assert.equal(await preview.count(), 0);
  await choose(0, 'b/images/photo.JpEg', false);
  await preview.locator('input:enabled').waitFor();
  await left.getByText('원본: 4 × 5 px', { exact: true }).waitFor();
  await right.getByText('원본: 3 × 2 px', { exact: true }).waitFor();
  assert.equal(await highlight.isChecked(), true);
  await returnHome();

  await choose(0, 'a/images/broken.png', false);
  await choose(1, 'renamed.PNG', false);
  await left.getByRole('alert').filter({ hasText: '손상' }).waitFor();
  assert.equal(await highlight.isDisabled(), true);
  await returnHome();
  await drop(0, 'base.ts', 'a/dist/nested/out.ts', [
    'added.ts',
    'b/dist/nested/out.ts',
  ]);
  await assertTextDirection(true);
  await assertPaths('base.ts', 'added.ts');
  await swap.click();
  await assertTextDirection(false);
  await assertPaths('added.ts', 'base.ts');
  await swap.click();
  await assertTextDirection(true);
  await assertPaths('base.ts', 'added.ts');
  await returnHome();

  await drop(0, 'left-config.ts', 'a/config.ts');
  await zone(0).getByText('left-config.ts', { exact: true }).waitFor();
  assert.equal(await zone(1).getByText(prompt, { exact: true }).count(), 1);
  await choose(1, 'b/config.ts', false);
  await page.getByText('1 / 2', { exact: true }).waitFor();
  await page.getByRole('button', { name: '↓ 다음', exact: true }).click();
  await page.getByText('2 / 2', { exact: true }).waitFor();
  await page.getByRole('button', { name: '↑ 이전', exact: true }).click();
  await page.getByText('1 / 2', { exact: true }).waitFor();
  await returnHome();
  await summary.click();
  await recent
    .getByRole('button', { name: '텍스트: left-config.ts ↔ config.ts' })
    .click();
  await page.getByText('1 / 2', { exact: true }).waitFor();
  await returnHome(true);
  await page.setViewportSize(wideViewport);
  for (const index of [0, 1]) {
    await drop(index, 'z-config.ts', 'a/config.ts', [
      'a-config.ts',
      'b/config.ts',
    ]);
    await page.getByText('1 / 2', { exact: true }).waitFor();
    assert.deepEqual(await page.locator('.paths strong').allTextContents(), [
      'z-config.ts',
      'a-config.ts',
    ]);
    await returnHome();

    await drop(index, 'z.png', 'a/images/pixel.png', [
      'a.png',
      'b/images/pixel.png',
    ]);
    await left.getByRole('img', { name: 'z.png', exact: true }).waitFor();
    await right.getByRole('img', { name: 'a.png', exact: true }).waitFor();
    await preview.locator('input:enabled').waitFor();
    assert.equal(await highlight.isChecked(), true);
    await assertPixel(left, x, y);
    await assertPixel(right, x, y);
    await returnHome();
  }
  await page.setViewportSize(originalViewport);

  const textSamples = [
    ['sample.TSX', 'typescript', 'const node = <div />;'],
    ['sample.unknown', 'plaintext', 'const node = <div />;'],
    ['sample.JSX', 'javascript', 'const node = <span />;'],
    ['sample.JSON', 'json', '{"enabled": true}'],
    ['sample.html', 'html', '<div>sample</div>'],
    ['sample.css', 'css', 'body { color: red; }'],
    ['sample.md', 'markdown', '# Heading'],
    ['sample.xml', 'xml', '<entry enabled="true" />'],
    ['sample.YmL', 'yaml', 'enabled: true'],
    ['DOCKERFILE', 'dockerfile', 'FROM scratch'],
    ['.BASHRC', 'shell', '# Sample shell configuration'],
    ['sample.txt', 'plaintext', '# Sample shell configuration'],
  ];
  for (let i = 0; i < textSamples.length; i += 2) {
    const [leftName, leftMode, leftValue] = textSamples[i];
    const [rightName, rightMode, rightValue] = textSamples[i + 1];
    await writeFile(join(dir, leftName), leftValue);
    await writeFile(join(dir, rightName), rightValue);
    await choose(0, leftName, false);
    await choose(1, rightName, false);
    await page.locator('.paths strong').nth(1).waitFor();
    await assertPaths(leftName, rightName);
    await assertTextLanguages(leftMode, rightMode);
    if (i === 0) {
      const identical = page.getByText('텍스트 동일', { exact: true });
      await identical.waitFor();
      assert.equal(
        await page.getByRole('button', { name: /쪽 저장/ }).count(),
        0,
      );
      await page
        .locator('.editor.original, .editor.modified')
        .last()
        .locator('.view-lines')
        .click();
      await page.keyboard.insertText('browser must not edit');
      assert.equal(await identical.isVisible(), true);
      await swap.click();
      await assertPaths(rightName, leftName);
      await assertTextLanguages(rightMode, leftMode);
      await identical.waitFor();
    }
    await returnHome();
  }

  await choose(0, 'a');
  await choose(1, 'b');
  await page.locator('.folder .list').waitFor();
  await page.locator('.folder .file-type-icon > svg').first().waitFor();
  assert.equal(await page.locator('.folder [data-icon-extension]').count(), 0);
  assert.equal(await page.locator('.folder [data-system-icon]').count(), 0);
  const browserPaths = page.locator('.folder-path');
  assert.equal(await browserPaths.locator('input, button').count(), 0);
  await assertPaths('a', 'b');
  const pathViewport = page.viewportSize();
  await page.setViewportSize({ width: 320, height: 720 });
  await assertNarrowFolderPathRow(page);
  await page.setViewportSize(pathViewport);
  await returnHome();

  await choose(0, 'b');
  await choose(1, 'a');
  await page.locator('.folder .list').waitFor();
  await assertPaths('b', 'a');
  await returnHome();

  await choose(0, 'a');
  await drop(1, 'kept.ts', 'b/config.ts');
  await page.getByRole('alert').filter({ hasText: '폴더와 파일' }).waitFor();
  await drop(1, 'z.png', 'a/images/pixel.png', ['a.ts', 'b/config.ts']);
  await page
    .getByRole('alert')
    .filter({ hasText: '이미지와 텍스트' })
    .waitFor();
  assert.deepEqual(await page.locator('.zone strong').allTextContents(), [
    'a',
    'kept.ts',
  ]);
  await drop(
    0,
    'z.ts',
    'a/config.ts',
    ['a.ts', 'b/config.ts'],
    ['third.ts', 'b/config.ts'],
  );
  await page.getByRole('alert').filter({ hasText: '최대 두 항목' }).waitFor();
  assert.deepEqual(await page.locator('.zone strong').allTextContents(), [
    'a',
    'kept.ts',
  ]);

  assert.deepEqual(errors, []);
  console.log('Folder, text, and image comparison smoke test passed');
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
} finally {
  await browser.close();
  await rm(dir, { recursive: true, force: true });
}
