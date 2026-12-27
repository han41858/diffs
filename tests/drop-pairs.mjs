import assert from 'node:assert/strict';
import { url } from './browser-helpers.mjs';
import { nativeFolderPaths } from './folder-path.mjs';
import { testSelectedLines } from './text.mjs';

export async function testNativeDropPairs(browser, images) {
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
              if (/^(Z:|\\\\)/.test(args.path)) {
                if (args.path.endsWith('slow.txt')) {
                  await new Promise(
                    (resolve) => (window.finishShare = resolve),
                  );
                }
                return { pin: `share:${args.path}` };
              }
              return args.path.endsWith('-folder');
            case 'start_comparison':
              return { id: 'empty', rows: [] };
            case 'cancel_comparison':
              return;
            case 'read_text':
              if (/^(Z:|\\\\)/.test(args.root)) {
                if (args.pin !== `share:${args.root}`)
                  throw Error('공유 선택 누락');
                return { value: args.root, parent: '', revision: null };
              }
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
            case 'read_image_file': {
              const remote = /^(Z:|\\\\)/.test(args.path);
              if (remote && args.pin !== `share:${args.path}`)
                throw Error('공유 선택 누락');
              const path = remote
                ? '/sample/' + args.path.split('\\').at(-1)
                : args.path;
              return Uint8Array.from(images[path]).buffer;
            }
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

    const remoteText = 'Z:\\z.txt';
    await drop(0, [remoteText, texts[1]]);
    await page.getByText('Text Compare', { exact: true }).waitFor();
    assert.deepEqual(await paths.allTextContents(), [remoteText, texts[1]]);
    await page.getByText('공유 파일 · 읽기 전용').waitFor();
    assert.equal(
      await page.getByRole('button', { name: '왼쪽 저장' }).isDisabled(),
      true,
    );
    await page.getByRole('button', { name: '좌우 바꾸기' }).click();
    await page
      .getByRole('status', { name: '오른쪽 저장 상태' })
      .getByText('공유 파일 · 읽기 전용')
      .waitFor();
    await back.click();

    const remotePictures = ['Z:\\z.png', '\\\\server\\share\\a.png'];
    await drop(1, remotePictures);
    await preview.locator('input:enabled').waitFor();
    assert.deepEqual(await paths.allTextContents(), remotePictures);
    await back.click();

    await drop(0, ['Z:\\slow.txt', texts[1]]);
    await page.waitForFunction(() => typeof window.finishShare === 'function');
    await drop(0, texts);
    await page.evaluate(() => window.finishShare());
    await page.getByText('Text Compare', { exact: true }).waitFor();
    assert.deepEqual(await paths.allTextContents(), texts);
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
