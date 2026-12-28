import assert from 'node:assert/strict';
import {
  url,
  waitForFilter,
  setGlob,
  assertRowStatus,
} from './browser-helpers.mjs';
import { loadTreeModule } from './folder-rows.mjs';

export async function testProgressiveComparison(browser) {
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
                      file('blocked.txt'),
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
    const cancel = status.getByRole('button', { name: '자동 정밀 일시중지' });
    const restart = status.getByRole('button', { name: '자동 정밀 재개' });
    const comparison = page.getByRole('combobox', { name: '폴더 비교 방식' });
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
    assert.deepEqual(
      [fourth.path, fourth.visible],
      ['group/nested.txt', false],
    );
    await setGlob(page, 'Exclude', '[abc');
    await list
      .getByRole('alert')
      .filter({ hasText: '잘못된 glob 패턴' })
      .waitFor();
    assert.equal(await cancel.getAttribute('aria-disabled'), 'true');
    await complete('1', fourth.path);
    await setGlob(page, 'Exclude', 'group/**');
    await status.getByText(/범위 밖 미판정 38개/).waitFor();
    assert.equal((await calls(4)).length, 4);
    await setGlob(page, 'Exclude', '');
    await status
      .getByText(/범위 처리 완료 · 1 \/ 1 · 범위 밖 미판정 38개/)
      .waitFor();
    assert.equal(await status.getByText(/정밀 비교 완료/).count(), 0);
    assert.equal(await cancel.getAttribute('aria-disabled'), 'true');
    await row('group').locator('[data-folder-toggle]').first().click();
    await assertRowStatus(row('group/nested.txt'), '내용 다름');
    await filter(/동일/);
    await setGlob(page, 'Include', '');
    const fifth = (await calls(5))[4];
    assert.deepEqual([fifth.path, fifth.visible], ['a02.txt', false]);
    await filter(/차이만/);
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
    await progress.and(page.locator('[value="7"]')).waitFor();
    const counts = () =>
      page.evaluate(() => ({
        reads: window.precisionMock.requests.length,
        scans: window.precisionMock.starts.length,
        cancellations: window.precisionMock.cancelled.length,
      }));
    assert.deepEqual(await counts(), { reads: 7, scans: 1, cancellations: 0 });

    await comparison.selectOption('quick');
    await filter('메타데이터 일치');
    await setGlob(page, 'Include', 'a10.txt');
    await assertRowStatus(row('a10.txt'), '메타데이터 일치 · 내용 미판정');
    assert.deepEqual(await counts(), { reads: 7, scans: 1, cancellations: 0 });
    await comparison.selectOption('manual');
    await filter('차이만');
    await assertRowStatus(row('a10.txt'), '정밀 비교 대기');
    await row('a10.txt').locator('button.left').click();
    await filter(/내용 다름/);
    assert.equal(await row('a10.txt').count(), 0);
    assert.deepEqual(await counts(), { reads: 7, scans: 1, cancellations: 0 });
    await status.getByRole('button', { name: '선택 항목 정밀 비교' }).click();
    const requested = (await calls(8))[7];
    assert.deepEqual([requested.id, requested.path], ['1', 'a10.txt']);
    await complete('1', 'a10.txt', 'changed');
    await row('a10.txt').locator('[aria-label="내용 다름"]').waitFor();
    await assertRowStatus(row('a10.txt'), '내용 다름');
    assert.deepEqual(await counts(), { reads: 8, scans: 1, cancellations: 0 });
    await setGlob(page, 'Include', '');
    await filter(/차이만/);
    await comparison.selectOption('automatic');
    await swap.click();
    await assertRowStatus(row('one.txt'), '오른쪽에만');
    await restart.click();
    const resumed = (await calls(10)).slice(8);
    assert.ok(resumed.every(({ id }) => id === '1'));
    assert.equal(await progress.getAttribute('value'), '8');
    assert.deepEqual(await counts(), { reads: 10, scans: 1, cancellations: 0 });

    await refresh.click();
    await page.waitForFunction(() => window.precisionMock.finishScan);
    await page.waitForFunction(() =>
      window.precisionMock.cancelled.includes('1'),
    );
    for (const { id, path } of resumed) await complete(id, path, 'same');
    await swap.click();
    await page.evaluate(() => window.precisionMock.finishScan());
    await page.waitForFunction(
      () =>
        window.precisionMock.requests.filter(({ id }) => id === '2').length ===
        2,
    );
    const scans = await page.evaluate(() => window.precisionMock.starts);
    assert.deepEqual(scans, [
      { left: '/left', right: '/right' },
      { left: '/right', right: '/left' },
    ]);
    await assertRowStatus(row('one.txt'), '왼쪽에만');
    assert.deepEqual(await sizes(), ['3 B', '5 B']);
    await filter(/구성 다름/);
    await assertRowStatus(row('group'), '구성 다름 · 하위 정밀 비교 대기 1개');
    assert.equal(await row('group/scanned.txt').count(), 1);
    assert.equal(await row('group/nested.txt').count(), 0);
    assert.equal(await row('a00.txt').count(), 0);
    assert.equal(await row('one.txt').count(), 0);
    await filter(/왼쪽에만/);
    await setGlob(page, 'Exclude', 'blocked.txt');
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
    await status
      .getByText(/범위 처리 완료 · 41 \/ 41 · 범위 밖 미판정 1개/)
      .waitFor();
    assert.ok(!(await calls(10)).some(({ path }) => path === 'blocked.txt'));
    await setGlob(page, 'Exclude', '');
    await page.waitForFunction(() => {
      const bar = document.querySelector('.precision-progress progress');
      return bar.value === bar.max;
    });
    await status
      .getByRole('status')
      .filter({ hasText: /정밀 비교 완료 · 차이 \d+개 · \d+\.\d초 소요/ })
      .waitFor();
    await assertStatusLayout();
    await filter(/구성 다름/);
    await assertRowStatus(row('group'), '구성 및 내용 다름');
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
    assert.equal(requests.filter(({ id }) => id === '3').length, 42);
    assert.deepEqual(
      requests.filter(({ path }) => path === 'blocked.txt').map(({ id }) => id),
      ['3'],
    );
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

export async function testVerdictWork() {
  const {
    applyVerdicts,
    buildTree,
    filterTree,
    isCommonFolder,
    snapshot,
    treeBuilder,
  } = await loadTreeModule('tree');
  const meta = { size: 10, modified: 8 };
  const paired = { path: 'paired', left: meta, right: meta, status: 'pending' };
  const newer = {
    ...paired,
    path: 'newer',
    right: { ...meta, modified: 9 },
  };
  const incomplete = {
    ...paired,
    path: 'incomplete',
    metadata_incomplete: [false, true],
  };
  const bigger = {
    ...paired,
    path: 'bigger',
    right: { ...meta, size: 11 },
    status: 'changed',
  };
  const evidence = [paired, newer, incomplete, bigger];
  assert.deepEqual(snapshot(evidence).counts, {
    remaining: 3,
    errors: 0,
    differences: 1,
    sameFiles: 0,
    changedFiles: 1,
    metadataSame: 1,
    metadataDifferent: 1,
  });
  const resolved = applyVerdicts(
    evidence,
    new Map([
      ['paired', { previous: paired, row: { ...paired, status: 'changed' } }],
      ['newer', { previous: newer, row: { ...newer, status: 'same' } }],
    ]),
  );
  assert.deepEqual(snapshot(resolved).counts, {
    remaining: 1,
    errors: 0,
    differences: 2,
    sameFiles: 1,
    changedFiles: 2,
    metadataSame: 0,
    metadataDifferent: 0,
  });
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
  rows.push({ path: 'd0/sub/only', left: meta, status: 'left' });
  rows.push({ path: 'outside', left: meta, status: 'left' });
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
    const structure = mode === 'structure';
    const canMatchOnItsOwn = structure ? () => true : undefined;
    const scope = structure ? isCommonFolder : undefined;
    const select = (group) =>
      filterTree(
        group,
        (node) => {
          calls++;
          return match(node);
        },
        canMatchOnItsOwn,
        cache,
        scope,
      );
    const initial = select(tree);
    if (structure) {
      assert.deepEqual(
        initial.map(({ path }) => path),
        ['d0'],
      );
      const [sub] = initial[0].children;
      assert.equal(sub.path, 'd0/sub');
      assert.deepEqual(
        sub.children.map(({ path }) => path),
        ['d0/sub/only'],
      );
      assert.equal(initial[0].descendantStructureChanged, true);
      assert.equal(initial[0].contentChanged, false);
    }
    return (expected) => {
      calls = 0;
      const actual = select(tree);
      assert.ok(calls <= 3);
      if (structure) {
        assert.equal(
          actual[0].children[0].children,
          initial[0].children[0].children,
        );
      }
      assert.deepEqual(
        actual,
        filterTree(expected, match, canMatchOnItsOwn, undefined, scope),
      );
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
    const limited = buildTree([
      {
        path: 'omitted-parent',
        left_dir: true,
        right_dir: true,
        scopeIncomplete: true,
        status: 'limited',
      },
    ])[0];
    assert.equal(limited.status, 'limited');
    assert.deepEqual(limited.folderBytes, { left: null, right: null });
    assert.equal(limited.structureChanged, false);
    assert.deepEqual(tree, expected);
    for (const check of modes) check(expected);
  }
}
