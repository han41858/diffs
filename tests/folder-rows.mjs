import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';
import {
  url,
  setGlob,
  rowStatus,
  assertRowStatus,
} from './browser-helpers.mjs';

export async function testFolderRowIdentity(browser) {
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
    {
      path: 'dir',
      left_dir: true,
      right_dir: true,
      left_dir_modified: 1700000000000,
      right_dir_modified: 1700200000000,
      status: 'same',
    },
    { ...stable, path: 'dir/child.ts' },
    { path: 'empty', left_dir: true, right_dir: true, status: 'same' },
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
    const cell = (target, side) => target.locator(`button.${side}`);
    const folderLeft = cell(folder, 'left');
    const empty = row('empty');
    const emptyLeft = cell(empty, 'left');
    async function assertCell(target, side, picked, metadataCount) {
      const state = await target.evaluate((el) => {
        const style = getComputedStyle(el);
        const bounds = el.getBoundingClientRect();
        const entry = el.querySelector('.entry');
        const fields = [
          ...el.querySelectorAll('[id$="-size"], [id$="-modified"]'),
        ];
        const icon = entry.children[1];
        const name = entry.lastElementChild;
        return {
          background: style.backgroundColor,
          shadow: style.boxShadow,
          height: el.closest('.row-controls').getBoundingClientRect().height,
          pressed: el.getAttribute('aria-pressed'),
          nameFont: getComputedStyle(name).fontFamily,
          fields: fields.map((field) => {
            const computed = getComputedStyle(field);
            return {
              family: computed.fontFamily,
              numbers: computed.fontVariantNumeric,
              align: computed.textAlign,
              fits: field.scrollWidth <= field.clientWidth,
            };
          }),
          layout: [icon, name, ...fields].map((node) => {
            const rect = node.getBoundingClientRect();
            return [
              rect.x - bounds.x,
              rect.y - bounds.y,
              rect.width,
              rect.height,
            ];
          }),
        };
      });
      assert.equal(state.height, 27);
      assert.equal(state.pressed, String(picked));
      assert.equal(
        state.background,
        picked
          ? side === 'left'
            ? 'rgb(220, 234, 255)'
            : 'rgb(255, 233, 212)'
          : await target.evaluate((el) =>
              el.matches(':hover')
                ? getComputedStyle(el).getPropertyValue('--wash').trim() ===
                  '#edf4ff'
                  ? 'rgb(237, 244, 255)'
                  : 'rgb(255, 243, 230)'
                : 'rgba(0, 0, 0, 0)',
            ),
      );
      assert.equal(state.shadow.includes('inset'), picked);
      assert.equal(state.fields.length, metadataCount);
      assert.doesNotMatch(state.nameFont, /monospace/);
      for (const field of state.fields) {
        assert.match(
          field.family,
          /^ui-monospace,.*Menlo,.*Consolas,.*monospace$/,
        );
        assert.equal(field.numbers, 'tabular-nums');
        assert.equal(field.align, 'right');
        assert.ok(field.fits);
      }
      assert.ok(state.layout[0][3] >= 15);
      for (const [, y, , height] of state.layout) {
        assert.ok(y >= 4 && y + height <= state.height - 5);
      }
      assert.equal(await list.locator('.entry .lucide-check').count(), 0);
      return state.layout;
    }
    const fileLayout = await assertCell(left, 'left', false, 2);
    const folderLayout = await assertCell(folderLeft, 'left', false, 2);
    const emptyLayout = await assertCell(emptyLeft, 'left', false, 1);
    assert.equal(await emptyLeft.locator('[id$="-size"]').textContent(), '0 B');
    assert.equal(await empty.getAttribute('aria-expanded'), null);

    await left.click();
    assert.deepEqual(await assertCell(left, 'left', true, 2), fileLayout);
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

    await folderLeft.click({ modifiers: ['Control'] });
    assert.deepEqual(
      await assertCell(folderLeft, 'left', true, 2),
      folderLayout,
    );
    await folderLeft.locator('[data-folder-toggle]').click();
    await row('dir/child.ts').waitFor();
    assert.equal(await folder.getAttribute('aria-expanded'), 'true');
    assert.deepEqual(
      await assertCell(folderLeft, 'left', true, 2),
      folderLayout,
    );
    await folderLeft.press('ArrowLeft');
    await row('dir/child.ts').waitFor({ state: 'detached' });
    assert.equal(await folder.getAttribute('aria-expanded'), 'false');
    await emptyLeft.press('Space');
    assert.deepEqual(await assertCell(emptyLeft, 'left', true, 1), emptyLayout);
    assert.ok(await emptyLeft.evaluate((el) => el === document.activeElement));
    assert.equal(
      await list.locator('button.left[aria-pressed="true"]').count(),
      3,
    );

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
      await list.locator('button.left[aria-pressed="true"]').count(),
      0,
    );
    for (const [target, layout, count] of [
      [anchor, fileLayout, 2],
      [folder, folderLayout, 2],
      [empty, emptyLayout, 1],
    ]) {
      assert.deepEqual(
        await assertCell(cell(target, 'right'), 'right', true, count),
        layout,
      );
    }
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

export async function testFileTypeIcons(browser) {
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

export async function loadTreeModule(name) {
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

export async function testProjectionWork() {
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

export async function testComparisonRowWork(browser) {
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
          const heading = el.querySelector('.heading').getBoundingClientRect();
          const top = heading.bottom;
          const bottom = el.getBoundingClientRect().top + el.clientHeight;
          const virtual = el
            .querySelector('.virtual-rows')
            .getBoundingClientRect();
          const mounted = [...el.querySelectorAll('.row-controls')];
          const height = mounted[0].getBoundingClientRect().height;
          const total = Number(
            mounted[0].parentElement.getAttribute('aria-setsize'),
          );
          const rects = mounted.map((row) => row.getBoundingClientRect());
          const rows = rects.filter(
            (rect) => rect.bottom > top && rect.top < bottom,
          );
          return (
            Math.abs(el.scrollHeight - (heading.height + total * height)) <=
              1 &&
            rects.every((rect, i) => {
              const position = Number(
                mounted[i].parentElement.getAttribute('aria-posinset'),
              );
              return (
                rect.height === height &&
                Math.abs(rect.top - virtual.top - (position - 1) * height) < 1
              );
            }) &&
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
    const total = page.getByText('선택 10001개 · 29.3 KiB', { exact: true });
    await total.waitFor({ timeout: 4000 });
    assert.equal(await folder.getAttribute('aria-expanded'), 'false');
    assert.equal(
      await folder.locator('button.left').getAttribute('aria-pressed'),
      'true',
    );
    await folder.press('ArrowRight');
    assert.equal(
      await child.locator('../..').getAttribute('aria-setsize'),
      '10002',
    );
    assert.equal(await child.locator('[data-picked]').count(), 0);
    assert.ok(await total.isVisible());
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
    const nameSort = page.getByRole('button', { name: /^왼쪽 이름 정렬/ });
    await nameSort.click();
    await nameSort.click();
    await setGlob(page, 'Exclude', 'row-9*.txt');
    assert.equal(await rowAt(1).getAttribute('aria-setsize'), '8890');
    for (const f of [0.5, 1, 0]) await jump(f);
    await setGlob(page, 'Exclude', '');
    await nameSort.click();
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
        return height === 33 && Math.abs(el.scrollTop / height - anchor) < 1;
      },
      anchor,
      { timeout: 4000 },
    );
    await jump(1);
  } finally {
    await page.close();
  }
}
