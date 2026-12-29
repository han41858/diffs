import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import { url } from './browser-helpers.mjs';
import { nativeFolderPaths } from './folder-path.mjs';
import {
  assertReadOnlyFind,
  testSelectedCharacters,
  testSelectedLines,
  testTextNormalization,
  testTextCommentRule,
  testTextFind,
  testTextInline,
  testTextStructure,
  testTextTable,
} from './text.mjs';

async function testShareFolders(browser, images) {
  const page = await browser.newPage();
  const mapped = 'Z:\\sample';
  const unc = '\\\\server\\share';
  const local = 'C:\\sample';
  try {
    await page.addInitScript(
      ({ mapped, unc, local, image, archive }) => {
        Object.defineProperty(navigator, 'platform', { value: 'Win32' });
        const callbacks = new Map();
        const listeners = new Map();
        const picked = [local, mapped];
        const mock = (window.shareFolderMock = {
          next: 0,
          starts: [],
          cancelled: [],
          writes: [],
          renames: [],
          zipReads: [],
        });
        window.isTauri = true;
        window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
        const info = { size: 3, modified: 1700000000000 };
        const text = {
          path: 'note.txt',
          status: 'pending',
          left: info,
          right: info,
        };
        const directory = (path) => ({
          path,
          status: 'same',
          left_dir: true,
          right_dir: true,
          left_dir_modified: info.modified,
          right_dir_modified: info.modified,
        });
        window.__TAURI_INTERNALS__ = {
          metadata: {
            currentWindow: { label: 'main' },
            currentWebview: { label: 'main' },
          },
          transformCallback(callback) {
            callbacks.set(++mock.next, callback);
            return mock.next;
          },
          unregisterCallback(id) {
            callbacks.delete(id);
          },
          async invoke(command, args) {
            if (command === 'plugin:event|listen') {
              listeners.set(args.event, args.handler);
              return args.handler;
            }
            if (command === 'plugin:event|unlisten') {
              listeners.delete(args.event);
              return;
            }
            switch (command) {
              case 'choose_source':
              case 'plugin:dialog|open':
                return picked.shift();
              case 'directory':
                return args.path === local ? true : { folder: true };
              case 'start_comparison': {
                const id = String(mock.starts.length + 1);
                mock.starts.push({
                  id,
                  left: args.left,
                  right: args.right,
                  refresh: args.refresh,
                });
                const rows = [
                  directory('empty'),
                  directory('nested'),
                  directory('nested/empty'),
                  text,
                  {
                    path: 'pixel.png',
                    status: 'changed',
                    left: info,
                    right: info,
                  },
                  {
                    path: 'nested/raw.bin',
                    status: 'changed',
                    left: info,
                    right: info,
                  },
                  {
                    path: 'snapshot.ZIP',
                    status: 'left',
                    left: { ...info, size: archive.length },
                  },
                ];
                if (!args.refresh) return { id, rows };
                return new Promise((resolve, reject) => {
                  mock.finish = (failure) => {
                    delete mock.finish;
                    if (failure) reject(Error('네트워크 공유 연결 끊김'));
                    else
                      resolve({ id, rows: [...rows, directory('new-empty')] });
                  };
                });
              }
              case 'resolve_comparison':
                return { id: args.id, row: { ...text, status: 'same' } };
              case 'cancel_comparison':
                mock.cancelled.push(args.id);
                return;
              case 'read_text':
                if (args.key !== 'note.txt') throw Error('비교 키 누락');
                return args.root === local
                  ? { value: 'local', parent: local, revision: 'local' }
                  : { value: 'share', parent: '', revision: null };
              case 'read_binary': {
                const { root, key, pin } = args;
                if (key === 'snapshot.ZIP') {
                  mock.zipReads.push(root);
                  if (root !== local || pin || !args.requestId)
                    throw Error('목록 ZIP 읽기 경로 오류');
                  return Uint8Array.from(archive).buffer;
                }
                if (
                  ![local, mapped].includes(root) ||
                  key !== 'nested/raw.bin' ||
                  pin ||
                  !args.requestId
                )
                  throw Error('공유 바이너리 비교 경로 누락');
                return Uint8Array.of(0, root === local ? 65 : 66, 255).buffer;
              }
              case 'read_image':
                if (args.key !== 'pixel.png') throw Error('비교 키 누락');
                if (mock.deferImage && args.root === local) {
                  mock.deferImage = false;
                  await new Promise((resolve) => (mock.finishImage = resolve));
                  throw Error('취소된 이미지의 읽기 오류');
                }
                return Uint8Array.from(image).buffer;
              case 'prepare_copy':
                mock.writes.push([
                  args.from,
                  args.to,
                  args.paths,
                  !!args.moving,
                ]);
                throw Error('공유 쓰기 권한 거부');
              case 'rename_entry':
                mock.renames.push(args);
                if (args.newName === 'occupied.txt')
                  throw Error('이미 사용 중인 이름입니다.');
                if (args.newName === 'lost.txt')
                  throw Error('공유 이름 변경 결과를 확인할 수 없습니다.');
                return {
                  path: args.newName,
                  patch: {
                    rows: [
                      { path: args.path, status: 'right', right: info },
                      { path: args.newName, status: 'left', left: info },
                    ],
                    errors: [],
                    removed: [],
                  },
                };
              case 'available_space':
                return 4096;
              case 'file_type_icon':
                return new ArrayBuffer(0);
              case 'double_click_interval':
                return 500;
              default:
                if (/^(prepare_|execute_trash$|save_)/.test(command))
                  mock.writes.push(command);
                throw Error(`예상하지 않은 요청: ${command}`);
            }
          },
        };
        mock.hasDrop = () => listeners.has('tauri://drag-leave');
        mock.drop = () => {
          const event = 'tauri://drag-drop';
          const id = listeners.get(event);
          const rect = document.querySelector('.zone').getBoundingClientRect();
          callbacks.get(id)({
            event,
            id,
            payload: {
              paths: [mapped, unc],
              position: { x: rect.left + 8, y: rect.top + 8 },
            },
          });
        };
      },
      {
        mapped,
        unc,
        local,
        image: images['/sample/z.png'],
        archive: [...zipFixture([{ name: 'body.txt' }])],
      },
    );
    await page.goto(url);
    const button = (name) => page.getByRole('button', { name, exact: true });
    const row = (path) => page.locator(`[data-row-path="${path}"]`);
    const side = (path) => row(path).locator('[data-source="left"]').first();
    for (const name of ['왼쪽', '오른쪽']) {
      await button(`${name} 비교 항목 선택`).click();
    }
    await row('empty').waitFor();
    assert.deepEqual(await nativeFolderPaths(page), [local, mapped]);
    await button('비교 세션').click();
    const sessions = page.getByRole('dialog', { name: '비교 세션' });
    assert.equal(
      await sessions.getByRole('button', { name: '새 세션 저장' }).isDisabled(),
      true,
    );
    assert.equal(
      await page.evaluate(() =>
        localStorage.getItem('diffs.comparison-sessions'),
      ),
      null,
    );
    await sessions.getByRole('button', { name: '닫기' }).click();
    await side('nested').press('Enter');
    const raw = side('nested/raw.bin');
    await raw.press('Enter');
    const hex = page.getByRole('region', { name: '바이너리 Hex 비교' });
    await hex.getByText('값 차이 1바이트 · 한쪽 끝 0바이트').waitFor();
    await hex.getByRole('button', { name: '다음 차이' }).click();
    assert.deepEqual(await hex.locator('[data-active]').allTextContents(), [
      '41',
      '42',
    ]);
    await button('뒤로 가기').click();
    await raw.waitFor();
    assert.equal(
      await raw.evaluate((element) => element === document.activeElement),
      true,
    );
    await page.evaluate(() => (window.shareFolderMock.deferImage = true));
    const pixel = side('pixel.png');
    await pixel.press('Enter');
    await page.waitForFunction(
      () => typeof window.shareFolderMock.finishImage === 'function',
    );
    await button('이미지 읽기 취소').click();
    await pixel.waitFor();
    assert.equal(
      await pixel.evaluate((el) => el === document.activeElement),
      true,
    );
    await side('note.txt').press('Enter');
    await page.getByText('공유 파일 · 읽기 전용').waitFor();
    await page.evaluate(async () => {
      window.shareFolderMock.finishImage();
      await new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      );
    });
    assert.equal(await page.getByText('취소된 이미지의 읽기 오류').count(), 0);
    assert.equal(
      await page.getByText('Text Compare', { exact: true }).isVisible(),
      true,
    );
    assert.equal(await button('오른쪽 저장').isDisabled(), true);
    await button('뒤로 가기').click();
    await pixel.press('Enter');
    const image = page.getByRole('region', { name: '이미지 비교' });
    await image.locator('input:enabled').waitFor();
    const urls = await image
      .getByRole('img')
      .evaluateAll((images) => images.map((img) => img.src));
    assert.equal(urls.length, 2);
    assert.ok(urls.every((url) => url.startsWith('blob:')));

    await button('다음 차이 파일').click();
    const zip = page.getByRole('region', { name: 'ZIP 내부 비교' });
    const entry = zip.getByRole('row').filter({
      has: page.getByRole('rowheader', { name: 'body.txt', exact: true }),
    });
    await entry.getByRole('cell', { name: '왼쪽 전용' }).waitFor();
    assert.equal(await image.count(), 0);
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
    await button('좌우 바꾸기').click();
    await entry.getByRole('cell', { name: '오른쪽 전용' }).waitFor();
    await page.keyboard.press('Escape');
    await row('snapshot.ZIP').waitFor();
    assert.deepEqual(await nativeFolderPaths(page), [mapped, local]);
    await page.waitForFunction(
      () =>
        document.activeElement?.closest('[data-row-path]')?.dataset.rowPath ===
        'snapshot.ZIP',
    );
    assert.deepEqual(
      await page.evaluate(() => window.shareFolderMock.zipReads),
      [local],
    );
    await button('좌우 바꾸기').click();
    await button('뒤로 가기').click();

    await page.waitForFunction(() => window.shareFolderMock.hasDrop());
    await page.evaluate(() => window.shareFolderMock.drop());
    await page
      .getByText('복구 가능한 휴지통 이동을 보장할 수 없습니다.')
      .waitFor();
    assert.deepEqual(await nativeFolderPaths(page), [mapped, unc]);
    await button('동기화 미리보기').click();
    const preview = page.getByRole('dialog', { name: '폴더 동기화 미리보기' });
    await preview
      .getByRole('combobox', { name: '동기화 방향' })
      .selectOption('mirror-left');
    assert.equal(
      await preview
        .getByRole('checkbox', { name: '미러 삭제 후보 포함' })
        .isDisabled(),
      true,
    );
    await preview
      .getByText(/공유 폴더에서는 삭제 후보를 만들 수 없습니다/)
      .waitFor();
    await preview.getByRole('button', { name: '닫기', exact: true }).click();
    await side('note.txt').click({ button: 'right' });
    const menu = page.getByRole('menu');
    await menu.getByRole('menuitem', { name: /이름 변경/ }).waitFor();
    assert.equal(
      await menu.getByRole('menuitem', { name: /휴지통/ }).count(),
      0,
    );
    await page.keyboard.press('Escape');
    await page.keyboard.press('Delete');
    assert.equal(await button('오른쪽으로 복사').isEnabled(), true);
    assert.equal(await button('오른쪽으로 이동').isEnabled(), true);
    assert.equal(await button('이름 변경').isEnabled(), true);
    assert.equal(await button('휴지통으로 이동').count(), 0);
    assert.deepEqual(
      await page.evaluate(() => window.shareFolderMock.writes),
      [],
    );
    assert.equal(await page.locator('dialog[open]').count(), 0);

    await page.keyboard.press('Control+r');
    await page.getByText('공유 쓰기 권한 거부').waitFor();
    assert.deepEqual(await page.evaluate(() => window.shareFolderMock.writes), [
      [mapped, unc, ['note.txt'], false],
    ]);
    await page.keyboard.press('Escape');
    await page.locator('dialog[open]').waitFor({ state: 'hidden' });

    const rename = page.getByRole('dialog', { name: '이름 변경' });
    const name = rename.getByRole('textbox', { name: '새 이름' });
    const confirm = rename.getByRole('button', { name: '확인', exact: true });
    await page.keyboard.press('F2');
    await name.fill('occupied.txt');
    await confirm.click();
    await rename.getByText('이미 사용 중인 이름입니다.').waitFor();
    await name.fill('renamed.txt');
    await confirm.click();
    await rename.waitFor({ state: 'hidden' });
    await side('renamed.txt').waitFor();
    assert.equal(
      await side('renamed.txt').getAttribute('aria-pressed'),
      'true',
    );

    await page.keyboard.press('F2');
    await name.fill('lost.txt');
    await confirm.click();
    await rename
      .getByText('공유 이름 변경 결과를 확인할 수 없습니다.')
      .waitFor();
    assert.equal(await row('lost.txt').count(), 0);
    await rename.getByRole('button', { name: '취소' }).click();
    assert.deepEqual(
      await page.evaluate(() =>
        window.shareFolderMock.renames.map(({ roots, side, path, newName }) => [
          roots,
          side,
          path,
          newName,
        ]),
      ),
      [
        [[mapped, unc], 0, 'note.txt', 'occupied.txt'],
        [[mapped, unc], 0, 'note.txt', 'renamed.txt'],
        [[mapped, unc], 0, 'renamed.txt', 'lost.txt'],
      ],
    );
    assert.deepEqual(await page.evaluate(() => window.shareFolderMock.writes), [
      [mapped, unc, ['note.txt'], false],
    ]);
    await button('좌우 바꾸기').click();
    await button('새로 고침').click();
    await page.waitForFunction(() => window.shareFolderMock.finish);
    assert.deepEqual(
      await page.evaluate(() => {
        const { left, right, refresh } = window.shareFolderMock.starts.at(-1);
        return [left, right, refresh];
      }),
      [unc, mapped, true],
    );
    await row('empty').waitFor();
    await button('새로 고침 취소').click();
    await page.evaluate(() => window.shareFolderMock.finish(false));
    await page.waitForFunction(() => {
      const { starts, cancelled } = window.shareFolderMock;
      return cancelled.includes(starts.at(-1).id);
    });
    assert.equal(await row('new-empty').count(), 0);
    await button('새로 고침').click();
    await page.waitForFunction(() => window.shareFolderMock.finish);
    await page.evaluate(() => window.shareFolderMock.finish(true));
    await page
      .getByRole('alert')
      .filter({ hasText: '공유 연결 끊김' })
      .waitFor();
    await row('empty').waitFor();
    await button('새로 고침').click();
    await page.waitForFunction(() => window.shareFolderMock.finish);
    await page.evaluate(() => window.shareFolderMock.finish(false));
    await row('new-empty').waitFor();
  } finally {
    await page.close();
  }
}

async function testBrowserHexDrops(browser) {
  const page = await browser.newPage();
  try {
    await page.goto(url);
    const zone = page.locator('.zone').first();
    const hex = page.getByRole('region', { name: '바이너리 Hex 비교' });
    const next = hex.getByRole('button', { name: '다음 차이' });
    const previous = hex.getByRole('button', { name: '이전 차이' });
    const scroller = hex.getByRole('region', { name: '좌우 바이트 스크롤' });
    const active = hex.locator('[data-active]');
    const back = page.getByRole('button', { name: '뒤로 가기' });
    const drop = async (sizes, mode) => {
      await zone.waitFor();
      await zone.evaluate(
        (target, { sizes, mode }) => {
          const dataTransfer = new DataTransfer();
          for (const [side, size] of sizes.entries()) {
            const bytes = new Uint8Array(size).fill(65);
            if (mode === 'changes') {
              bytes[1] = 0;
              if (side === 1) for (const i of [0, 2048, 4096]) bytes[i] = 66;
            }
            if (mode === 'invalid' && size) bytes[0] = 255;
            const extension = ['changes', 'invalid'].includes(mode)
              ? 'dat'
              : 'bin';
            dataTransfer.items.add(new File([bytes], `${side}.${extension}`));
          }
          target.dispatchEvent(
            new DragEvent('drop', { bubbles: true, dataTransfer }),
          );
        },
        { sizes, mode },
      );
    };
    await drop([4097, 4098], 'changes');
    await hex.getByText('값 차이 3바이트 · 한쪽 끝 1바이트').waitFor();
    assert.match(await hex.locator('.hex-chars').first().textContent(), /^A\./);
    for (const offset of ['000000', '000800', '001000', '001001']) {
      await next.click();
      await hex
        .getByRole('status')
        .filter({ hasText: `0x${offset}` })
        .waitFor();
      assert.deepEqual(
        await active.allTextContents(),
        offset === '001001' ? ['--', '41'] : ['41', '42'],
      );
    }
    assert.equal(await next.isDisabled(), true);
    assert.deepEqual(
      await active.evaluateAll((cells) =>
        cells.map((cell) => cell.dataset.difference),
      ),
      ['tail', 'tail'],
    );
    const positions = await active.evaluateAll((cells) =>
      cells.map((cell) => cell.getBoundingClientRect().top),
    );
    assert.equal(positions[0], positions[1]);
    assert.ok(await scroller.evaluate((element) => element.scrollTop > 0));
    await page.getByRole('button', { name: '좌우 바꾸기' }).click();
    assert.deepEqual(await active.allTextContents(), ['41', '--']);
    await previous.click();
    await hex.getByRole('status').filter({ hasText: '0x001000' }).waitFor();
    assert.deepEqual(await active.allTextContents(), ['42', '41']);
    await scroller.evaluate((element) => (element.scrollTop = 0));
    await active.first().waitFor({ state: 'detached' });
    await hex.locator('[data-row-offset="0"]').waitFor();
    assert.equal(await page.locator('.monaco-editor').count(), 0);
    await back.click();

    await drop([0, 1], 'invalid');
    await hex.getByText('값 차이 0바이트 · 한쪽 끝 1바이트').waitFor();
    await next.click();
    assert.deepEqual(await active.allTextContents(), ['--', 'FF']);
    await back.click();
    const limit = 1024 ** 2;
    for (const size of [0, limit]) {
      await drop([size, size], 'equal');
      await hex.getByText('전체 바이트 동일').waitFor();
      assert.equal(await next.isDisabled(), true);
      assert.ok((await hex.locator('[data-row-offset]').count()) < 100);
      await back.click();
    }
    await drop([0, limit + 1], 'over');
    await page.getByRole('alert').filter({ hasText: '1 MiB' }).waitFor();
    assert.equal(await hex.count(), 0);
  } finally {
    await page.close();
  }
}

function zipFixture(entries) {
  const locals = [];
  const index = [];
  let offset = 0;
  for (const {
    name,
    value = 'A',
    method = 0,
    flags = 0,
    attrs = 0,
    size = value.length,
  } of entries) {
    const key = Buffer.from(name);
    const plain = Buffer.from(value);
    const data = method === 8 ? deflateRawSync(plain) : plain;
    const crc = value === '' ? 0 : value === 'B' ? 0x4ad0cf31 : 0xd3d99e8b;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(key.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(0x0314, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(size, 24);
    central.writeUInt16LE(key.length, 28);
    central.writeUInt32LE(attrs, 38);
    central.writeUInt32LE(offset, 42);
    const trailer = Buffer.alloc(flags & 8 ? 16 : 0);
    if (trailer.length) {
      trailer.writeUInt32LE(0x08074b50);
      central.copy(trailer, 4, 16, 28);
    } else {
      central.copy(local, 14, 16, 28);
    }
    locals.push(local, key, data, trailer);
    index.push(central, key);
    offset += local.length + key.length + data.length + trailer.length;
  }
  const central = Buffer.concat(index);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, central, end]);
}

async function testBrowserZipDrops(browser) {
  const page = await browser.newPage();
  try {
    await page.goto(url);
    const zone = page.locator('.zone').first();
    const zip = page.getByRole('region', { name: 'ZIP 내부 비교' });
    const back = page.getByRole('button', { name: '뒤로 가기' });
    const drop = async (...archives) => {
      await zone.waitFor();
      await zone.evaluate(
        (target, archives) => {
          const dataTransfer = new DataTransfer();
          for (const [side, bytes] of archives.entries())
            dataTransfer.items.add(
              new File(
                [Uint8Array.from(atob(bytes), (byte) => byte.charCodeAt(0))],
                `${side}.ZIP`,
              ),
            );
          target.dispatchEvent(
            new DragEvent('drop', { bubbles: true, dataTransfer }),
          );
        },
        archives.map((archive) => archive.toString('base64')),
      );
    };
    const verdict = (path, text) =>
      zip
        .getByRole('row', { name: new RegExp(`^${path} `) })
        .getByRole('cell', { name: text })
        .waitFor();
    const same = { name: 'same.txt' };
    const changed = { name: 'dir/body.txt' };
    await drop(
      zipFixture([
        same,
        { name: 'left.txt' },
        changed,
        { name: 'empty/', value: '' },
      ]),
      zipFixture([
        { ...changed, value: 'B' },
        { ...same, method: 8, flags: 8 },
        { name: 'nested.zip' },
      ]),
    );
    await verdict('same.txt', '동일');
    await verdict('dir/body.txt', '차이');
    await verdict('dir', '차이');
    await verdict('empty', '왼쪽 전용');
    await verdict('nested.zip', '오른쪽 전용');
    assert.deepEqual(await zip.getByRole('rowheader').allTextContents(), [
      'dir',
      'dir/body.txt',
      'empty',
      'left.txt',
      'nested.zip',
      'same.txt',
    ]);
    assert.equal(await zip.getByRole('button').count(), 0);
    await page.getByRole('button', { name: '좌우 바꾸기' }).click();
    await verdict('left.txt', '오른쪽 전용');
    await back.click();

    const badCrc = zipFixture([{ name: 'broken' }]);
    badCrc[30 + 'broken'.length] = 66;
    await drop(
      badCrc,
      zipFixture([
        { name: 'encrypted', flags: 1 },
        { name: 'unsupported', method: 99 },
        { name: 'overflow', method: 8, size: 1, value: 'A'.repeat(65536) },
      ]),
    );
    await verdict('broken', /미확정.*손상/);
    await verdict('encrypted', /미확정.*암호화/);
    await verdict('unsupported', /미확정.*지원하지 않는/);
    await verdict('overflow', /미확정.*크기 한도/);
    await back.click();

    await page.evaluate(() => {
      window.DecompressionStream = undefined;
    });
    await drop(zipFixture([same]), zipFixture([{ ...same, method: 8 }]));
    await verdict('same.txt', /미확정.*이 환경/);
    await back.click();

    const empty = zipFixture([]);
    const oversized = Buffer.alloc(1024 ** 2 + 1);
    empty.copy(oversized);
    for (const [bad, message] of [
      [oversized, '1 MiB'],
      [empty.subarray(0, 21), '손상'],
      [zipFixture([same, same]), '중복'],
      [zipFixture([{ name: '../outside' }]), '안전하지'],
      [zipFixture([{ name: '/absolute' }]), '안전하지'],
      [zipFixture([{ name: 'C:/drive' }]), '안전하지'],
      [zipFixture([{ name: 'link', attrs: 0xa0000000 }]), '링크'],
      [zipFixture([{ ...same, size: 2 * 1024 ** 2 + 1 }]), '한도'],
      [
        zipFixture(Array.from({ length: 1025 }, (_, i) => ({ name: `${i}` }))),
        '한도',
      ],
    ]) {
      await drop(bad, empty);
      await page.getByRole('alert').filter({ hasText: message }).waitFor();
      assert.equal(await zip.count(), 0);
    }
  } finally {
    await page.close();
  }
}

export async function testNativeDropPairs(browser, images) {
  await testBrowserHexDrops(browser);
  await testBrowserZipDrops(browser);
  await testShareFolders(browser, images);
  const page = await browser.newPage({ deviceScaleFactor: 2 });
  try {
    page.setDefaultTimeout(12000);
    const archive = [...zipFixture([{ name: 'native.txt' }])];
    await page.addInitScript(
      ({ images, archive }) => {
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
              case 'read_binary': {
                const { root, key, pin, requestId } = args;
                if (key !== null || !requestId)
                  throw Error('직접 비교 경로 오류');
                if (root === 'Z:\\raw.bin' && pin !== `share:${root}`)
                  throw Error('공유 선택 누락');
                if (root === 'Z:\\sample.ZIP') {
                  if (pin !== `share:${root}`)
                    throw Error('ZIP 공유 선택 누락');
                  return Uint8Array.from(archive).buffer;
                }
                if (root.endsWith('/slow.zip')) {
                  window.runningZip = requestId;
                  await new Promise((resolve) => (window.finishZip = resolve));
                  return Uint8Array.from(archive).buffer;
                }
                if (root.endsWith('/slow.bin')) {
                  window.runningHex = requestId;
                  await new Promise((resolve) => (window.finishHex = resolve));
                  throw Error('취소 후 도착한 Hex 오류');
                }
                if (root.endsWith('/denied.bin'))
                  throw Error('Hex 읽기 권한 거부');
                return Uint8Array.of(0, root === 'Z:\\raw.bin' ? 65 : 66)
                  .buffer;
              }
              case 'cancel_text_read':
                window.cancelledHex = args.requestId;
                return;
              case 'read_text':
                if (args.root === '/sample/raw.dat')
                  throw '바이너리 파일은 열 수 없습니다.';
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
                if (args.root.startsWith('/sample/normalized-')) {
                  await window.writeNormalizedFixture(args);
                } else {
                  await window.writeSelectedLineFixture?.(args);
                }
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
        window.hasNativeDropListener = () =>
          listeners.has('tauri://drag-leave');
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
      },
      { images, archive },
    );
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

    const hex = page.getByRole('region', { name: '바이너리 Hex 비교' });
    const zip = page.getByRole('region', { name: 'ZIP 내부 비교' });
    const remoteZip = 'Z:\\sample.ZIP';
    await drop(0, [remoteZip, texts[0]]);
    await page
      .getByRole('alert')
      .filter({ hasText: 'ZIP과 다른 형식' })
      .waitFor();
    await drop(0, [remoteZip, remoteZip]);
    await zip.getByRole('rowheader', { name: 'native.txt' }).waitFor();
    await zip.getByRole('cell', { name: '동일', exact: true }).waitFor();
    await back.click();
    await drop(0, ['/sample/slow.zip', remoteZip]);
    await page.waitForFunction(() => Boolean(window.runningZip));
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.cancelledHex === window.runningZip);
    await zones.first().waitFor();
    assert.equal(await zip.count(), 0);

    const raw = '/sample/raw.dat';
    await drop(0, [raw, texts[1]]);
    await hex.getByText('전체 바이트 동일').waitFor();
    await page.evaluate(async () => {
      window.finishZip();
      await new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      );
    });
    assert.equal(await zip.count(), 0);
    assert.equal(await hex.getByText('전체 바이트 동일').isVisible(), true);
    await back.click();
    await drop(0, ['Z:\\raw.bin', raw]);
    await hex.getByText('값 차이 1바이트 · 한쪽 끝 0바이트').waitFor();
    await back.click();
    await drop(0, [raw, '/sample/denied.bin']);
    await page
      .getByRole('alert')
      .filter({ hasText: 'Hex 읽기 권한 거부' })
      .waitFor();
    assert.equal(await hex.count(), 0);
    await drop(0, ['/sample/slow.bin', raw]);
    await page.waitForFunction(() => Boolean(window.runningHex));
    await page.getByRole('button', { name: 'Hex 읽기 취소' }).click();
    await page
      .getByRole('status')
      .filter({ hasText: 'Hex 읽기를 취소했습니다.' })
      .waitFor();
    await page.waitForFunction(() => window.cancelledHex === window.runningHex);
    await drop(0, texts);
    await page.getByText('Text Compare', { exact: true }).waitFor();
    await page.evaluate(async () => {
      window.finishHex();
      await new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      );
    });
    assert.equal(await page.getByText('취소 후 도착한 Hex 오류').count(), 0);
    assert.equal(await hex.count(), 0);
    await back.click();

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
    await assertReadOnlyFind(page, 1, 'z.txt');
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

    await testTextFind(page, drop);
    await testSelectedCharacters(page, drop);
    await testSelectedLines(page, drop);
    await testTextNormalization(page, drop);
    await testTextInline(page, drop);
    await testTextCommentRule(page, drop);
    await testTextStructure(page, drop);
    await testTextTable(page, drop);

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
    const single = page.getByRole('button', {
      name: '단독 열기',
      exact: true,
    });
    await choose('/sample/direct.bin', 'Enter');
    await single.click();
    await hex.getByText('오른쪽 · 파일 없음', { exact: true }).waitFor();
    await hex.getByRole('button', { name: '다음 차이' }).click();
    await hex.getByRole('status').filter({ hasText: '0x000000' }).waitFor();
    assert.deepEqual(await hex.locator('[data-active]').allTextContents(), [
      '00',
      '--',
    ]);
    await back.click();

    await choose(remoteZip, 'Space');
    await single.click();
    await zip.getByRole('rowheader', { name: 'native.txt' }).waitFor();
    assert.deepEqual(await zip.getByRole('cell').allTextContents(), [
      '파일',
      '없음',
      '왼쪽 전용',
    ]);
    await back.click();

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
      [0, [texts[0], pictures[0]], '이미지와 텍스트'],
      [0, ['/sample/raw.GIF', pictures[0]], '이미지와 바이너리'],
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
