import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertNarrowFolderPathRow } from './folder-path.mjs';

const textPanes = (page) => page.locator('.editor.original, .editor.modified');
const findBox = (pane) => pane.locator('.find-widget');
const findInput = (box) => box.locator('.find-part :is(input, textarea)');
const replaceInput = (box) => box.locator('.replace-part :is(input, textarea)');
const findButton = (page, expanded) =>
  page.getByRole('button', { name: '찾기', exact: true, expanded });

export async function assertReadOnlyFind(page, side, query) {
  await textPanes(page).nth(side).locator('.view-lines').click();
  assert.equal(
    await page
      .getByRole('button', { name: '바꾸기', exact: true })
      .isDisabled(),
    true,
  );
  await findButton(page, false).click();
  const box = findBox(textPanes(page).nth(side));
  await findInput(box).fill(query);
  await box.getByText('1 of 1', { exact: true }).waitFor();
  const mac = await page.evaluate(() => navigator.platform.startsWith('Mac'));
  await page.keyboard.press(mac ? 'Meta+Alt+f' : 'Control+h');
  assert.equal(await replaceInput(box).isVisible(), false);
  await page.keyboard.press('Escape');
  await findButton(page, false).waitFor();
}

export async function testTextFind(page, drop) {
  const roots = ['/sample/find-left.txt', '/sample/find-right.txt'];
  const original = [
    [
      '블록 1',
      'anchor a',
      'anchor b',
      '줄 1',
      'anchor c',
      'anchor d',
      '문자 [한]',
      'anchor e',
      'anchor f',
      'left start',
      'needle one',
      'needle two',
    ].join('\n'),
    [
      '블록 2',
      'anchor a',
      'anchor b',
      '줄 2',
      'anchor c',
      'anchor d',
      '문자 [글]',
      'anchor e',
      'anchor f',
      'right start',
      'needle red',
      'needle green',
      'needle blue',
    ].join('\n'),
  ];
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
  const panes = textPanes(page);
  const left = findBox(panes.nth(0));
  const right = findBox(panes.nth(1));
  const target = page.getByRole('status', { name: '검색 대상' });
  const state = (side) =>
    page.getByRole('status', { name: `${side} 저장 상태` });
  const leave = page.getByRole('dialog', {
    name: '저장하지 않은 변경이 있습니다',
  });
  const replaceAll = right.getByRole('button', { name: /^Replace All\b/ });
  async function focusStart(side, text) {
    await panes
      .nth(side)
      .locator('.view-lines')
      .getByText(text, { exact: true })
      .click();
    await page.keyboard.press('Home');
  }
  async function assertEditorFocus(side) {
    assert.equal(
      await panes.nth(side).evaluate((pane) => {
        const active = document.activeElement;
        return pane.contains(active) && !active?.closest('.find-widget');
      }),
      true,
    );
  }
  async function startReplace() {
    await page.keyboard.press('Meta+Alt+f');
    await findInput(right).fill('needle');
    await right.getByText(/of 3$/).waitFor();
    await replaceInput(right).fill('changed');
  }
  async function closeRightAndUndo() {
    await page.keyboard.press('Escape');
    await findButton(page, false).waitFor();
    await assertEditorFocus(1);
    assert.equal(await leave.isVisible(), false);
    await page.keyboard.press('ControlOrMeta+z');
    await state('오른쪽').getByText('저장됨').waitFor();
  }

  await focusStart(0, 'left start');
  await page.keyboard.press('Meta+f');
  await target.getByText('검색 대상: 왼쪽').waitFor();
  await findInput(left).fill('needle');
  await left.getByText(/of 2$/).waitFor();

  await focusStart(1, 'right start');
  await target.getByText('검색 대상: 오른쪽').waitFor();
  await findButton(page, false).waitFor();
  await assertEditorFocus(1);
  await findButton(page, false).click();
  const search = findInput(right);
  await search.fill('not present');
  await right.getByText('No results', { exact: true }).waitFor();
  await search.fill('needle');
  await right.getByText('1 of 3', { exact: true }).waitFor();
  await search.press('Enter');
  await right.getByText('2 of 3', { exact: true }).waitFor();
  await search.press('Shift+Enter');
  await right.getByText('1 of 3', { exact: true }).waitFor();

  await startReplace();
  await right.getByRole('button', { name: /^Replace\b(?! All)/ }).click();
  await right.getByText(/of 2$/).waitFor();
  await state('오른쪽').getByText('미저장').waitFor();
  await closeRightAndUndo();

  await startReplace();
  await replaceAll.click();
  await right.getByText('No results', { exact: true }).waitFor();
  await state('오른쪽').getByText('미저장').waitFor();
  await state('왼쪽').getByText('저장됨').waitFor();
  assert.equal(await page.evaluate(() => window.savedText), undefined);
  await closeRightAndUndo();

  const picker = page.getByLabel('반영할 변경 블록');
  await picker
    .locator('option')
    .filter({ hasText: /왼쪽 1줄 \/ 오른쪽 1줄/ })
    .waitFor({ state: 'attached' });
  await picker.selectOption('0');
  await page
    .getByRole('group', { name: '변경 블록 반영' })
    .getByRole('button', { name: /왼쪽에서 오른쪽으로 반영/ })
    .click();
  await state('오른쪽').getByText('미저장').waitFor();
  await focusStart(1, '줄 2');
  await page
    .getByRole('button', { name: '오른쪽 선택 줄을 왼쪽으로 반영' })
    .click();
  await state('왼쪽').getByText('미저장').waitFor();

  const chars = page.getByRole('group', { name: '문자 범위 반영' });
  for (const [side, label, line] of [
    [0, '왼쪽', '문자 [한]'],
    [1, '오른쪽', '문자 [글]'],
  ]) {
    await focusStart(side, line);
    await page.keyboard.press('End');
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('Shift+ArrowLeft');
    await chars.getByRole('button', { name: `${label} 범위 지정` }).click();
  }
  await chars
    .getByRole('button', { name: '왼쪽 문자 범위를 오른쪽으로 반영' })
    .click();

  await focusStart(1, 'right start');
  await startReplace();
  await replaceAll.click();
  await right.getByText('No results', { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await findButton(page, false).waitFor();
  await assertEditorFocus(1);
  await page.keyboard.press('ControlOrMeta+z');
  await state('오른쪽').getByText('미저장').waitFor();
  await startReplace();
  await replaceAll.click();
  await right.getByText('No results', { exact: true }).waitFor();
  await page.getByRole('button', { name: '좌우 바꾸기' }).click();
  await state('왼쪽').getByText('미저장').waitFor();
  await state('오른쪽').getByText('미저장').waitFor();
  await target.getByText('검색 대상: 왼쪽').waitFor();
  await findButton(page, false).click();
  await findInput(left).fill('changed');
  await left.getByText(/of 3$/).waitFor();
  await page.keyboard.press('Escape');
  await findButton(page, false).waitFor();
  assert.equal(await leave.isVisible(), false);
  await page.keyboard.press('Escape');
  await leave.getByRole('button', { name: '취소' }).click();
  await state('왼쪽').getByText('미저장').waitFor();
  assert.equal(await page.evaluate(() => window.savedText), undefined);
  await page.getByRole('button', { name: '왼쪽 저장' }).click();
  await state('왼쪽').getByText('저장됨').waitFor();
  const saved = await page.evaluate(() => window.savedText);
  assert.equal(saved.root, roots[1]);
  assert.equal(
    saved.value,
    original[1]
      .replace('블록 2', '블록 1')
      .replace('문자 [글]', '문자 [한]')
      .replaceAll('needle', 'changed'),
  );
  await state('오른쪽').getByText('미저장').waitFor();
  await page.getByRole('button', { name: '오른쪽 저장' }).click();
  await state('오른쪽').getByText('저장됨').waitFor();
  const other = await page.evaluate(() => window.savedText);
  assert.equal(other.root, roots[0]);
  assert.equal(other.value, original[0].replace('줄 1', '줄 2'));
  await page.keyboard.press('Escape');
  await page
    .getByText('Text Compare', { exact: true })
    .waitFor({ state: 'hidden' });
}

export async function testSelectedCharacters(page, drop) {
  const roots = ['/sample/chars-left.txt', '/sample/chars-right.txt'];
  await page.evaluate(([left, right]) => {
    window.blockText = {
      [left]: 'L[한🙂\n끝]left\nkeep left',
      [right]: 'R[old]right\r\nkeep right',
    };
    window.savedText = undefined;
  }, roots);
  await drop(0, roots);
  const group = page.getByRole('group', { name: '문자 범위 반영' });
  const status = group.getByRole('status');
  const toRight = group.getByRole('button', {
    name: '왼쪽 문자 범위를 오른쪽으로 반영',
  });
  const toLeft = group.getByRole('button', {
    name: '오른쪽 문자 범위를 왼쪽으로 반영',
  });
  const enabled = (button) => button.and(page.locator('button:enabled'));
  const state = (side) =>
    page.getByRole('status', { name: `${side} 저장 상태` });
  const back = page.getByRole('button', { name: '뒤로 가기', exact: true });
  const panes = textPanes(page);

  async function select(side, line, skip, count) {
    await panes
      .nth(side)
      .locator('.view-line')
      .filter({ hasText: line })
      .click();
    await page.keyboard.press('Home');
    for (let i = 0; i < skip; i++) await page.keyboard.press('ArrowRight');
    for (let i = 0; i < count; i++)
      await page.keyboard.press('Shift+ArrowRight');
  }

  async function capture(side, line, skip, count) {
    await select(side, line, skip, count);
    const label = side === 0 ? '왼쪽' : '오른쪽';
    await group.getByRole('button', { name: `${label} 범위 지정` }).click();
  }

  await capture(0, 'L[한🙂', 2, 4);
  await status.getByText(/왼쪽 1줄 3열–2줄 2열.*오른쪽 미지정/).waitFor();
  assert.equal(await toRight.isDisabled(), true);
  await capture(1, 'R[old]right', 2, 3);
  await enabled(toRight).waitFor();
  await select(1, 'R[old]right', 0, 0);
  await page.keyboard.insertText('!');
  await status.getByText(/양쪽 편집기에서 범위를 각각 지정/).waitFor();
  assert.equal(await toRight.isDisabled(), true);
  assert.equal(await toLeft.isDisabled(), true);
  await page.keyboard.press('ControlOrMeta+z');
  await state('오른쪽').getByText('저장됨').waitFor();
  assert.equal(await toRight.isDisabled(), true);

  await capture(0, 'L[한🙂', 2, 4);
  await capture(1, 'R[old]right', 2, 3);
  await status.getByText(/오른쪽 1줄 3열–1줄 6열/).waitFor();
  await enabled(toRight).waitFor();
  // The first edit must invalidate the opposite command in the same task.
  await group.evaluate((toolbar) => {
    const [, , right, left] = toolbar.querySelectorAll('button');
    right.click();
    left.click();
  });
  await state('오른쪽').getByText('미저장').waitFor();
  await state('왼쪽').getByText('저장됨').waitFor();
  await page.keyboard.press('ControlOrMeta+z');
  await state('오른쪽').getByText('저장됨').waitFor();
  await page.keyboard.press('ControlOrMeta+Shift+z');
  await state('오른쪽').getByText('미저장').waitFor();
  assert.equal(await page.evaluate(() => window.savedText), undefined);
  await back.click();
  await page
    .getByRole('dialog', { name: '저장하지 않은 변경이 있습니다' })
    .getByRole('button', { name: '취소' })
    .click();
  await page.getByRole('button', { name: '오른쪽 저장' }).click();
  await state('오른쪽').getByText('저장됨').waitFor();
  const replaced = await page.evaluate(() => window.savedText);
  assert.equal(replaced.root, roots[1]);
  assert.equal(replaced.value, 'R[한🙂\r\n끝]right\r\nkeep right');

  await capture(0, '끝]left', 2, 4);
  await capture(1, '끝]right', 7, 0);
  await enabled(toRight).waitFor();
  assert.equal(await toLeft.isDisabled(), true);
  await page.getByRole('button', { name: '좌우 바꾸기' }).click();
  await status.getByText(/양쪽 편집기에서 범위를 각각 지정/).waitFor();
  assert.equal(await toRight.isDisabled(), true);
  assert.equal(await toLeft.isDisabled(), true);

  await capture(0, '끝]right', 7, 0);
  await capture(1, '끝]left', 2, 4);
  await status.getByText(/왼쪽 2줄 8열 \(삽입 위치\)/).waitFor();
  assert.equal(await toRight.isDisabled(), true);
  await toLeft.press('Enter');
  await state('왼쪽').getByText('미저장').waitFor();
  await state('오른쪽').getByText('저장됨').waitFor();
  await page.getByRole('button', { name: '왼쪽 저장' }).click();
  await state('왼쪽').getByText('저장됨').waitFor();
  const inserted = await page.evaluate(() => window.savedText);
  assert.equal(inserted.root, roots[1]);
  assert.equal(inserted.value, 'R[한🙂\r\n끝]rightleft\r\nkeep right');
  await back.click();

  await drop(0, ['Z:\\z.txt', roots[0]]);
  await state('왼쪽').getByText('공유 파일 · 읽기 전용').waitFor();
  await capture(0, 'z.txt', 0, 1);
  await capture(1, 'L[한🙂', 0, 1);
  await enabled(toRight).waitFor();
  assert.equal(await toLeft.isDisabled(), true);
  await back.click();
}

export async function testSelectedLines(page, drop) {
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

export async function testTextNormalization(page, drop) {
  const roots = ['/sample/normalized-left.txt', '/sample/normalized-right.txt'];
  const left = [
    'anchor a',
    '\tdepth',
    'anchor b',
    '한글A\t B ',
    'anchor c',
    '한글 MIX',
    'anchor d',
    '\t',
    'anchor e',
    '\t한글 VALUE = 1 ',
    'anchor f',
  ];
  const right = [
    'anchor a',
    'depth',
    'anchor b',
    '한글AB',
    'anchor c',
    '한글 mix',
    'anchor d',
    'anchor e',
    '한글 value = 2',
    'anchor f',
  ];
  const original = [left.join('\r\n'), right.join('\n')];
  const dir = await mkdtemp(join(tmpdir(), 'diffs-normalization-'));
  const disk = [join(dir, 'left.txt'), join(dir, 'right.txt')];
  const writeFixture = async ({ root, value }) => {
    const index = roots.indexOf(root);
    assert.notEqual(index, -1);
    await writeFile(disk[index], value);
  };
  try {
    await Promise.all(
      roots.map((root, i) => writeFixture({ root, value: original[i] })),
    );
    await page.exposeFunction('writeNormalizedFixture', writeFixture);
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
    const options = page.getByRole('group', { name: '텍스트 비교 무시 옵션' });
    const blockPicker = page.getByLabel('반영할 변경 블록');
    const blockGroup = page.getByRole('group', { name: '변경 블록 반영' });
    const endings = page.getByText(
      '줄바꿈 형식 다름 · 원문 1줄: 왼쪽 CRLF / 오른쪽 LF',
      { exact: true },
    );
    const endOption = options.getByRole('checkbox', {
      name: '줄바꿈 형식 무시',
    });
    const controls = [
      ['들여쓰기 무시', /왼쪽 2줄 \/ 오른쪽 2줄/],
      ['본문·끝 공백 무시', /왼쪽 4줄 \/ 오른쪽 4줄/],
      ['빈 줄 무시', /왼쪽 8줄 \/ 오른쪽 7줄 뒤/],
      ['대소문자 무시', /왼쪽 6줄 \/ 오른쪽 6줄/],
    ];
    const state = (side, text) =>
      page.getByRole('status', { name: `${side} 저장 상태` }).getByText(text);
    await endings.waitFor();
    await endOption.check();
    await endings.waitFor({ state: 'detached' });
    for (const [name, rawBlock] of controls) {
      const checkbox = options.getByRole('checkbox', { name });
      assert.equal(await checkbox.isChecked(), false);
      await blockPicker
        .locator('option')
        .filter({ hasText: rawBlock })
        .waitFor({ state: 'attached' });
      await checkbox.check();
      await blockPicker
        .locator('option')
        .filter({ hasText: rawBlock })
        .waitFor({ state: 'detached' });
    }
    const replace = page.getByRole('button', { name: '바꾸기', exact: true });
    assert.equal(await replace.isDisabled(), true);
    const meaningful = blockPicker
      .locator('option')
      .filter({ hasText: /왼쪽 10줄 \/ 오른쪽 9줄/ });
    await meaningful.waitFor({ state: 'attached' });
    assert.equal(await blockPicker.locator('option').count(), 1);
    for (const side of ['왼쪽', '오른쪽'])
      await state(side, '저장됨').waitFor();

    const caseOption = options.getByRole('checkbox', { name: '대소문자 무시' });
    const caseBlock = blockPicker
      .locator('option')
      .filter({ hasText: /왼쪽 6줄 \/ 오른쪽 6줄/ });
    await caseOption.uncheck();
    await caseBlock.waitFor({ state: 'attached' });
    await caseOption.check();
    await caseBlock.waitFor({ state: 'detached' });
    await meaningful.waitFor({ state: 'attached' });
    await page.getByRole('button', { name: '↓ 다음' }).click();
    await blockGroup
      .getByRole('button', { name: /왼쪽에서 오른쪽으로 반영/ })
      .click();
    const same = page.getByText('옵션 적용 후 동일', { exact: true });
    await same.waitFor();
    await state('오른쪽', '미저장').waitFor();
    await state('왼쪽', '저장됨').waitFor();
    await endOption.uncheck();
    await endings.waitFor();
    await page.getByText('본문 동일', { exact: true }).waitFor();
    await endOption.check();
    assert.equal(await page.evaluate(() => window.savedText), undefined);
    assert.deepEqual(
      await Promise.all(disk.map((path) => readFile(path, 'utf8'))),
      original,
    );

    await page.getByRole('button', { name: '원문 편집', exact: true }).click();
    assert.equal(await replace.isEnabled(), true);
    await page
      .locator('.editor.modified .view-line')
      .filter({ hasText: 'VALUE = 1' })
      .click();
    await page.keyboard.press('ControlOrMeta+z');
    await state('오른쪽', '저장됨').waitFor();
    await page.keyboard.press('ControlOrMeta+Shift+z');
    await state('오른쪽', '미저장').waitFor();
    await page
      .getByRole('button', { name: '정규화 미리보기', exact: true })
      .click();
    await same.waitFor();
    await page
      .getByRole('button', { name: '오른쪽 저장', exact: true })
      .click();
    await state('오른쪽', '저장됨').waitFor();
    right[8] = left[9];
    assert.equal(await readFile(disk[1], 'utf8'), right.join('\n'));
    assert.equal(await readFile(disk[0], 'utf8'), original[0]);
    await page.getByRole('button', { name: '뒤로 가기', exact: true }).click();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const sharedInline = `한글🙂${'공통'.repeat(8)}`;
const inlineSamples = [
  `L${sharedInline}A🙂 가운데\t유지+끝${sharedInline}`,
  `${sharedInline}B😃 가운데유지끝${sharedInline}R`,
];

async function assertInline(page, left, right, anchors, spaceClass = '') {
  await page.waitForFunction(
    ({ left, right, anchors, spaceClass }) => {
      const spans = (pane, kind) => [
        ...document.querySelectorAll(
          `.editor.${pane} .view-line .diffs-inline-${kind}`,
        ),
      ];
      const text = (parts) => parts.map((part) => part.textContent).join('');
      const removed = spans('original', 'removed');
      const inserted = spans('modified', 'inserted');
      const spaces = [
        ['original:removed', removed],
        ['modified:inserted', inserted],
        ['original:ignored', spans('original', 'ignored')],
        ['modified:ignored', spans('modified', 'ignored')],
      ].filter(([, parts]) => /\s/.test(text(parts)));
      return (
        text(removed).replace(/\s/g, '') === left &&
        text(inserted).replace(/\s/g, '') === right &&
        spans('original', 'inserted-anchor').length === anchors[0] &&
        spans('modified', 'removed-anchor').length === anchors[1] &&
        spaces.map(([name]) => name).join(',') === spaceClass
      );
    },
    { left, right, anchors, spaceClass },
  );
}

export async function testTextInline(page, drop) {
  const roots = ['/sample/inline-left.txt', '/sample/inline-right.txt'];
  await page.evaluate(
    ([paths, values]) => {
      window.blockText = Object.fromEntries(
        paths.map((path, i) => [path, values[i]]),
      );
    },
    [roots, inlineSamples],
  );
  await drop(0, roots);
  const raw = () =>
    assertInline(page, 'LA🙂+', 'B😃R', [1, 3], 'original:removed');
  await raw();
  const whitespace = page.getByRole('checkbox', { name: '본문·끝 공백 무시' });
  await whitespace.check();
  await assertInline(page, 'LA🙂+', 'B😃R', [1, 2]);
  assert.equal(
    await page
      .getByRole('button', { name: '바꾸기', exact: true })
      .isDisabled(),
    true,
  );
  await page.getByRole('button', { name: '원문 편집', exact: true }).click();
  await assertInline(page, 'LA🙂+', 'B😃R', [1, 2], 'original:ignored');
  const swap = page.getByRole('button', { name: '좌우 바꾸기' });
  await swap.click();
  await assertInline(page, 'B😃R', 'LA🙂+', [2, 1], 'modified:ignored');
  await swap.click();
  await whitespace.uncheck();
  await raw();

  await textPanes(page).nth(1).locator('.view-line').click();
  await page.keyboard.press('End');
  await page.keyboard.press('Backspace');
  await assertInline(page, 'LA🙂+', 'B😃', [0, 3], 'original:removed');
  await page.keyboard.press('ControlOrMeta+z');
  await raw();
  await page
    .getByRole('button', { name: /블록을 왼쪽에서 오른쪽으로 반영/ })
    .click();
  await page.getByText('텍스트 동일', { exact: true }).waitFor();
  await assertInline(page, '', '', [0, 0]);
  await page.keyboard.press('ControlOrMeta+z');
  await raw();
  await page.getByRole('button', { name: '뒤로 가기', exact: true }).click();
}

export async function testTextCommentRule(page, drop) {
  const rule = page.getByRole('checkbox', { name: 'JSONC 주석 무시' });
  const comments = page.getByRole('button', { name: '주석 차이 보기' });
  const same = page.getByText('옵션 적용 후 동일', { exact: true });
  const picker = page.getByLabel('반영할 변경 블록');
  const left = textPanes(page).nth(0).locator('.view-line');
  const back = page.getByRole('button', { name: '뒤로 가기', exact: true });

  async function open(roots, values) {
    await page.evaluate(
      ([roots, values]) => {
        window.blockText = Object.fromEntries(
          roots.map((root, i) => [root, values[i]]),
        );
        window.savedText = undefined;
      },
      [roots, values],
    );
    await drop(0, roots);
    await page.getByText('Text Compare', { exact: true }).waitFor();
    await picker.waitFor();
  }

  const roots = ['/sample/config-left.JSONC', '/sample/config-right.jsonc'];
  const body = [
    '{',
    '  // standalone note',
    '  "url": "https://example.invalid/left/*literal*/", // left note',
    String.raw`  "label": "escaped \" // literal",`,
    '  /* block note',
    '     left tail */',
    '  "enabled": true',
    '}',
  ].join('\n');
  const commentChange = body
    .replace('  // standalone note\n', '')
    .replace('left note', 'right note')
    .replace('left tail', 'right tail');

  await open(roots, [body, commentChange]);
  assert.equal(await rule.isChecked(), false);
  await rule.check();
  await same.waitFor();
  await left
    .filter({ hasText: 'https://example.invalid/left/*literal*/' })
    .waitFor();
  await left
    .filter({ hasText: 'escaped' })
    .filter({ hasText: '// literal' })
    .waitFor();
  await comments.click();
  await left.filter({ hasText: '// left note' }).waitFor();
  await left.filter({ hasText: 'left tail */' }).waitFor();
  await left.filter({ hasText: '// standalone note' }).waitFor();
  assert.equal(await left.filter({ hasText: '// literal' }).count(), 0);
  assert.equal(await picker.count(), 0);
  await rule.uncheck();
  await picker.waitFor();
  await left
    .filter({ hasText: 'https://example.invalid/left/*literal*/' })
    .waitFor();
  await back.click();

  const mixed = commentChange.replace('/left/*literal*/', '/right/*literal*/');
  await open(roots, [body, mixed]);
  await rule.check();
  await picker
    .locator('option')
    .filter({ hasText: /왼쪽 3줄 \/ 오른쪽 2줄/ })
    .waitFor({ state: 'attached' });
  assert.equal(await picker.locator('option').count(), 1);
  assert.equal(await left.filter({ hasText: '// left note' }).count(), 0);
  await comments.click();
  await left.filter({ hasText: '// left note' }).waitFor();
  assert.equal(await left.filter({ hasText: 'https://' }).count(), 0);
  await page.getByRole('button', { name: '원문 편집', exact: true }).click();
  await left
    .filter({ hasText: 'https://example.invalid/left/*literal*/' })
    .filter({ hasText: '// left note' })
    .waitFor();
  for (const side of ['왼쪽', '오른쪽']) {
    await page
      .getByRole('status', { name: `${side} 저장 상태` })
      .getByText('저장됨')
      .waitFor();
  }
  assert.equal(await page.evaluate(() => window.savedText), undefined);
  await back.click();

  await open([roots[0], '/sample/config-right.txt'], [body, commentChange]);
  assert.equal(await rule.count(), 0);
  await left.filter({ hasText: '// left note' }).waitFor();
  await back.click();
}

export async function testTextStructure(page, drop) {
  const region = page.getByRole('region', { name: '구조 비교', exact: true });
  const structure = page.getByRole('button', {
    name: '구조 보기',
    exact: true,
  });
  const original = page.getByRole('button', { name: '원문 보기', exact: true });
  const back = page.getByRole('button', { name: '뒤로 가기', exact: true });
  const structureStatus = region.getByRole('status', {
    name: '구조 비교 결과',
  });
  const byteStatus = region.getByRole('status', { name: '원본 바이트 비교' });
  const rows = region.getByRole('listitem');

  async function open(ext, left, right) {
    const roots = [
      `/sample/structure-left.${ext}`,
      `/sample/structure-right.${ext}`,
    ];
    await page.evaluate(
      ([roots, values]) => {
        window.blockText = Object.fromEntries(
          roots.map((root, i) => [root, values[i]]),
        );
        window.savedText = undefined;
      },
      [roots, [left, right]],
    );
    await drop(0, roots);
    await structure.click();
  }

  async function change(path, action) {
    const row = rows.filter({ has: page.getByText(path, { exact: true }) });
    await row.getByText(action, { exact: true }).waitFor();
  }

  await open('JSON', '{"a":1,"b":2}', '{"b":2,"a":1.0}');
  await structureStatus.getByText('구조 동일', { exact: true }).waitFor();
  await byteStatus.getByText('원본 바이트 다름', { exact: true }).waitFor();
  await original.click();
  const draftLine = textPanes(page)
    .nth(1)
    .locator('.view-line')
    .filter({ hasText: '1.0' });
  await draftLine.click();
  await page.keyboard.press('Home');
  for (let i = 0; i < 11; i++) await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Shift+ArrowRight');
  await page.keyboard.insertText('3');
  const saveState = page.getByRole('status', { name: '오른쪽 저장 상태' });
  await saveState.getByText('미저장').waitFor();
  await structure.click();
  await change('$["a"]', '변경');
  await region
    .getByText('구조는 미저장 초안 포함 · 바이트는 저장본 기준')
    .waitFor();
  assert.equal(
    await page.getByRole('button', { name: '오른쪽 저장' }).isVisible(),
    false,
  );
  await page.keyboard.press('ControlOrMeta+s');
  assert.equal(await page.evaluate(() => window.savedText), undefined);
  await original.click();
  await saveState.getByText('미저장').waitFor();
  await textPanes(page).nth(1).locator('.view-lines').click();
  await page.keyboard.press('ControlOrMeta+z');
  await saveState.getByText('저장됨').waitFor();
  await back.click();

  await open('json', '{"array":[1,2],"old":0}', '{"array":[2,1],"new":0}');
  await change('$["array"][0]', '변경');
  await change('$["array"][1]', '변경');
  await change('$["old"]', '삭제');
  await change('$["new"]', '추가');
  await page.getByRole('button', { name: '좌우 바꾸기' }).click();
  await change('$["old"]', '추가');
  await change('$["new"]', '삭제');
  await back.click();

  await open('jsonc', '{/* note */"a":1,}', '{"a":1}');
  await structureStatus.getByText('구조 동일').waitFor();
  await back.click();

  await open('xml', '<r/>', '<r/>');
  await structureStatus.getByText('구조 동일').waitFor();
  await byteStatus.getByText('원본 바이트 동일', { exact: true }).waitFor();
  await back.click();

  await open(
    'xml',
    '<r id="a" old="1"><item>one</item><item>two</item><x/></r>',
    '<r new="1" id="b"><x/><item>one</item><item>new</item><item>three</item></r>',
  );
  await change('/r[1]/@id', '변경');
  await change('/r[1]/@old', '삭제');
  await change('/r[1]/@new', '추가');
  await change('/r[1]/item[2]/#text[1]', '변경');
  await change('/r[1]/item[3]', '추가');
  await change('/r[1]/#순서', '변경');
  assert.equal(await rows.count(), 6);
  await back.click();

  const stylesheet = 'https://fixture.invalid/structure.xsl';
  let stylesheetRequests = 0;
  await page.route(stylesheet, (route) => {
    stylesheetRequests++;
    return route.abort();
  });
  try {
    await open(
      'xml',
      '<?xml version="1.0"?>' +
        `<?xml-stylesheet type="text/xsl" href="${stylesheet}"?>` +
        '<r xmlns:p="urn:example" a="1" b="2"><p:x>&amp;</p:x></r>',
      '<r b="2" a="1" xmlns:q="urn:example"><q:x><![CDATA[&]]></q:x></r>',
    );
    await structureStatus.getByText('구조 동일').waitFor();
    await byteStatus.getByText('원본 바이트 다름', { exact: true }).waitFor();
    await back.click();
    assert.equal(stylesheetRequests, 0);
  } finally {
    await page.unroute(stylesheet);
  }

  for (const [ext, invalid, valid, message] of [
    ['json', String.raw`{"a":1,"\u0061":2}`, '{}', '중복 JSON 객체 키'],
    ['json', '{"a":[1,]}', '{}', '구문이 올바르지 않습니다'],
    ['xml', '<r a="1" a="2"/>', '<r/>', '중복 XML 속성'],
    [
      'xml',
      '<r xmlns:a="urn:x" xmlns:b="urn:x" a:x="1" b:x="2"/>',
      '<r/>',
      '중복 XML 속성',
    ],
    ['xml', '<r><x></r>', '<r/>', '구문이 올바르지 않습니다'],
    ['xml', '<!DOCTYPE r><r/>', '<r/>', 'XML DTD는 지원하지 않습니다'],
    ['json', '['.repeat(65) + '0' + ']'.repeat(65), '[]', '중첩 깊이'],
    ['xml', '<r>'.repeat(65) + '</r>'.repeat(65), '<r/>', '중첩 깊이'],
    [
      'json',
      ' '.repeat(256 * 1024) + 'null',
      'null',
      '구조 비교는 파일당 256 KiB까지 지원합니다.',
    ],
  ]) {
    await open(ext, invalid, valid);
    await region
      .getByRole('alert')
      .filter({ hasText: `왼쪽: ${message}` })
      .waitFor();
    await structureStatus.getByText('구조 비교 불가').waitFor();
    assert.equal(await rows.count(), 0);
    await original.click();
    await textPanes(page).first().waitFor();
    await back.click();
  }
}

export async function testTextTable(page, drop) {
  const region = page.getByRole('region', { name: '테이블 비교', exact: true });
  const table = region.getByRole('table', { name: '셀 비교' });
  const view = page.getByRole('button', { name: '테이블 보기', exact: true });
  const original = page.getByRole('button', { name: '원문 보기', exact: true });
  const back = page.getByRole('button', { name: '뒤로 가기', exact: true });
  const header = region.getByRole('checkbox', { name: '첫 행을 헤더로 사용' });
  const status = region.getByRole('status', { name: '테이블 비교 결과' });
  const row = (name) =>
    table.getByRole('row').filter({
      has: page.getByRole('rowheader', { name, exact: true }),
    });

  async function open(left, right, rightExtension = 'csv') {
    const roots = [
      '/sample/table-left.CSV',
      `/sample/table-right.${rightExtension}`,
    ];
    await page.evaluate(
      ([roots, values]) => {
        window.blockText = Object.fromEntries(
          roots.map((root, i) => [root, values[i]]),
        );
        window.savedText = undefined;
      },
      [roots, [left, right]],
    );
    await drop(0, roots);
    await view.click();
  }

  const quoted = '쉼표, "인용"\r\n다음 줄';
  const tabbed = '탭\t값\n다음 줄';
  await open(
    '\uFEFF이름,내용,기존,꼬리\r\n한글,"쉼표, ""인용""\r\n다음 줄",왼쪽,\r\n\r\n수식,"=SUM(1,2)",,',
    '이름\t내용\t새 열\t꼬리\n한글\t"탭\t값\n다음 줄"\t오른쪽\n\n수식\t=SUM(1,2)\t<b>그대로</b>\t\n마지막',
    'tsv',
  );
  assert.equal(await header.isChecked(), false);
  await region.getByText('왼쪽: CSV (쉼표) · 오른쪽: TSV (탭)').waitFor();
  await region.getByText('행: 데이터 순번 · 열: 열 번호').waitFor();
  await header.check();
  await region.getByText('열 추가 1개 · 삭제 1개').waitFor();
  await region.getByText('행 추가 1개 · 삭제 0개').waitFor();
  for (const [name, action] of [
    ['기존', '삭제'],
    ['새 열', '추가'],
  ]) {
    await table
      .getByRole('columnheader')
      .filter({ has: page.getByText(name, { exact: true }) })
      .getByText(action, { exact: true })
      .waitFor();
  }
  const first = row('행 1').getByRole('cell');
  await first.nth(0).getByText('한글', { exact: true }).waitFor();
  await first.nth(1).getByText('변경', { exact: true }).waitFor();
  assert.deepEqual(await first.nth(1).locator('code').allTextContents(), [
    quoted,
    tabbed,
  ]);
  await first.nth(3).getByText('삭제', { exact: true }).waitFor();
  await first.nth(3).getByText('(빈 값)', { exact: true }).waitFor();
  await first.nth(3).getByText('(셀 없음)', { exact: true }).waitFor();
  const blank = row('행 2').getByRole('cell');
  assert.equal(await blank.first().textContent(), '(빈 값)');
  assert.equal(await blank.nth(1).textContent(), '(셀 없음)');
  await row('행 3').getByText('=SUM(1,2)', { exact: true }).waitFor();
  await row('행 3').getByText('<b>그대로</b>', { exact: true }).waitFor();
  assert.equal(await table.locator('b').count(), 0);
  await row('행 4 · 추가').getByText('마지막').waitFor();
  await page.getByRole('button', { name: '좌우 바꾸기' }).click();
  assert.equal(await header.isChecked(), true);
  await row('행 4 · 삭제').getByText('마지막').waitFor();
  await back.click();

  await open('이름,값,값\n한,1,2\n', '값,값,이름\n1,2,한\n');
  await header.check();
  await status.getByText('셀 차이 0개').waitFor();
  await region.getByText('공통 열 순서 변경').waitFor();
  await back.click();

  await open('왼쪽', '오른쪽');
  await original.click();
  const line = textPanes(page).nth(1).locator('.view-line');
  await line.filter({ hasText: '오른쪽' }).click();
  await page.keyboard.press('End');
  await page.keyboard.insertText('!');
  const saveState = page.getByRole('status', { name: '오른쪽 저장 상태' });
  await saveState.getByText('미저장').waitFor();
  await view.click();
  await table.getByText('오른쪽!', { exact: true }).waitFor();
  await region
    .getByText('테이블은 미저장 초안 포함 · 바이트는 저장본 기준')
    .waitFor();
  assert.equal(
    await page.getByRole('button', { name: '오른쪽 저장' }).isVisible(),
    false,
  );
  await page.keyboard.press('ControlOrMeta+s');
  assert.equal(await page.evaluate(() => window.savedText), undefined);
  await original.click();
  await line.filter({ hasText: '오른쪽!' }).click();
  await page.keyboard.press('ControlOrMeta+z');
  await saveState.getByText('저장됨').waitFor();
  await back.click();

  for (const [invalid, message] of [
    ['한글,"닫히지 않음', '1행 2열의 따옴표'],
    ['"닫힘"뒤에 글자', '1행 1열의 따옴표'],
    ['따"옴표', '1행 1열의 따옴표'],
    ['한'.repeat(90 * 1024), '256 KiB'],
    [','.repeat(100), '열은 100개'],
    ['\n'.repeat(1001), '행은 1000개'],
    [(','.repeat(99) + '\n').repeat(164), '셀은 16384개'],
  ]) {
    await open(invalid, '정상');
    await region
      .getByRole('alert')
      .filter({ hasText: `왼쪽: ` })
      .filter({ hasText: message })
      .waitFor();
    await status.getByText('테이블 비교 불가').waitFor();
    assert.equal(await table.count(), 0);
    await original.click();
    await textPanes(page).first().waitFor();
    await back.click();
  }

  const wide = Array(13).fill('값').join(',');
  await open(
    `${`${wide}\n`.repeat(25)}${wide}`,
    `${`${wide}\n`.repeat(25)}${wide}끝`,
  );
  await region.getByRole('button', { name: '다음 행' }).click();
  await region.getByRole('button', { name: '다음 열' }).click();
  await row('행 26').getByText('값끝', { exact: true }).waitFor();
  await back.click();
}

async function testFolderTextRules(page, dir, choose, returnHome) {
  const folders = ['rules-left', 'rules-right'];
  const paths = ['style.jsonc', 'code.jsonc'];
  const values = [
    '{\r\n  "label": "한글 Alpha", // 왼쪽\r\n  "value": 1\r\n}\r\n',
    '{\n  "label" : "한글 alpha",// 오른쪽 \n  "value": 1\n}\n',
  ];
  // Keep the sizes equal so that the folder verdict needs a byte comparison.
  assert.equal(Buffer.byteLength(values[0]), Buffer.byteLength(values[1]));
  for (const [side, folder] of folders.entries()) {
    await mkdir(join(dir, folder));
    for (const [index, path] of paths.entries()) {
      const value =
        side === 1 && index === 1
          ? values[side].replace('"value": 1', '"value": 2')
          : values[side];
      await writeFile(join(dir, folder, path), value);
    }
  }
  await writeFile(join(dir, folders[1], 'table.csv'), '한글,\n');
  await page.getByLabel('폴더 비교 방식').selectOption('automatic');
  await choose(0, folders[0]);
  await choose(1, folders[1]);

  const back = page.getByRole('button', { name: '뒤로 가기', exact: true });
  const options = page.getByRole('group', { name: '텍스트 비교 무시 옵션' });
  const row = (path) => page.locator(`button.row[data-row-path="${path}"]`);
  const changed = (path) =>
    row(path).getByRole('img', { name: '내용 다름', exact: true });
  for (const [index, path] of paths.entries()) {
    await changed(path).waitFor();
    await row(path).press('Enter');
    const endings = page.getByText(/줄바꿈 형식 다름 · 원문 1줄/);
    await endings.waitFor();
    for (const name of [
      'JSONC 주석 무시',
      '본문·끝 공백 무시',
      '대소문자 무시',
      '줄바꿈 형식 무시',
    ]) {
      await options.getByRole('checkbox', { name, exact: true }).check();
    }
    await endings.waitFor({ state: 'hidden' });
    if (index === 0) {
      await page.getByText('옵션 적용 후 동일', { exact: true }).waitFor();
      await assertInline(page, '', '', [0, 0]);
    } else {
      await page.getByText('1 / 1', { exact: true }).waitFor();
      await assertInline(page, '1', '2', [0, 0]);
    }
    await back.click();
    for (const key of paths) await changed(key).waitFor();
  }
  await row('table.csv').press('Enter');
  await page.getByRole('button', { name: '테이블 보기', exact: true }).click();
  const table = page.getByRole('region', { name: '테이블 비교', exact: true });
  await table.getByText('한쪽 파일만 있음', { exact: true }).waitFor();
  await table.getByText('행 추가 1개 · 삭제 0개').waitFor();
  await table.getByText('열 추가 2개 · 삭제 0개').waitFor();
  await table.getByText('한글', { exact: true }).waitFor();
  await table.getByText('(빈 값)', { exact: true }).waitFor();
  const swap = page.getByRole('button', { name: '좌우 바꾸기', exact: true });
  await swap.click();
  await table.getByText('행 추가 0개 · 삭제 1개').waitFor();
  await table.getByText('열 추가 0개 · 삭제 2개').waitFor();
  const removed = table.getByRole('row').filter({
    has: table.getByRole('rowheader', { name: '행 1 · 삭제', exact: true }),
  });
  await removed.getByText('한글', { exact: true }).waitFor();
  await removed.getByText('(빈 값)', { exact: true }).waitFor();
  await swap.click();
  await page.getByRole('button', { name: '원문 보기', exact: true }).click();
  await textPanes(page).nth(1).waitFor();
  await back.click();
  await row('table.csv').waitFor();
  assert.equal(
    await row('table.csv').evaluate((el) => el === document.activeElement),
    true,
  );
  await returnHome();
}

export async function testLargeText(page) {
  const mib = 1024 ** 2;
  const pair = async (size, mode = 'last') =>
    page.evaluate(
      ({ size, mode }) => {
        const drop = new DataTransfer();
        for (let side = 0; side < 2; side++) {
          const bytes = new Uint8Array(size).fill(97);
          if (mode === 'last') bytes[size - 1] = 65 + side;
          if (mode === 'same')
            bytes.set(new TextEncoder().encode('한🙂'), 1024 * 1024 - 1);
          drop.items.add(new File([bytes], side + '.txt'));
        }
        document
          .querySelector('.zone')
          .dispatchEvent(
            new DragEvent('drop', { bubbles: true, dataTransfer: drop }),
          );
      },
      { size, mode },
    );
  const large = page.getByRole('region', { name: '대용량 텍스트 비교' });
  const back = page.getByRole('button', { name: '뒤로 가기' });
  const home = page.locator('.zone').first();
  const timed = async (size, mode, ready) => {
    const start = performance.now();
    await pair(size, mode);
    await ready.waitFor();
    console.log(
      `Browser text pair: ${size} bytes/file, ${(performance.now() - start).toFixed(1)} ms to expected view`,
    );
  };
  await home.waitFor();
  for (const size of [5 * mib - 1, 5 * mib]) {
    await timed(size, 'last', textPanes(page).nth(1).locator('.view-lines'));
    assert.equal(await large.count(), 0);
    assert.equal(
      await page.getByRole('button', { name: /쪽 저장/ }).count(),
      0,
    );
    assert.equal(
      await page
        .getByRole('button', { name: '바꾸기', exact: true })
        .isDisabled(),
      true,
    );
    await back.click();
    await home.waitFor();
  }
  // Cancel after the first block, before an equal pair can be called identical.
  await page.evaluate(() => {
    const observer = new MutationObserver(() => {
      const cancel = document.querySelector('.large-text .tools button');
      if (
        !document.querySelector('.large-pages') ||
        cancel?.textContent !== '비교 취소'
      )
        return;
      observer.disconnect();
      window.partialVerdict = document.querySelector(
        '.large-text [role=status]',
      ).textContent;
      cancel.click();
    });
    observer.observe(document.body, { childList: true, subtree: true });
  });
  await pair(8 * mib, 'same');
  await page.waitForFunction(() => Boolean(window.partialVerdict));
  assert.equal(await page.evaluate(() => window.partialVerdict), '비교 중…');
  await home.waitFor();
  await timed(
    5 * mib + 1,
    'last',
    large.getByText('다른 구간 1개', { exact: true }),
  );
  assert.equal(await page.locator('.monaco-editor').count(), 0);
  await large.getByRole('button', { name: '다음 차이' }).click();
  assert.equal(await large.locator('mark').count(), 2);
  assert.equal(await large.getByLabel('왼쪽 원문').innerText(), 'A');
  await page.getByRole('button', { name: '좌우 바꾸기' }).click();
  assert.equal(await large.getByLabel('왼쪽 원문').innerText(), 'B');
  await back.click();
  for (const size of [8 * mib - 1, 8 * mib]) {
    await timed(size, 'same', large.getByText('전체 동일', { exact: true }));
    await back.click();
    await home.waitFor();
  }
  await timed(
    8 * mib + 1,
    'last',
    page.getByRole('alert').filter({ hasText: '8 MiB' }),
  );
  await page.reload();
  await home.waitFor();
  // Defer a read past cancellation and completion of the next comparison.
  await page.evaluate(() => {
    const original = Blob.prototype.arrayBuffer;
    Blob.prototype.arrayBuffer = async function () {
      Blob.prototype.arrayBuffer = original;
      await new Promise((resolve) => (window.resumeOldText = resolve));
      return original.call(this);
    };
  });
  await pair(6 * mib);
  await page.waitForFunction(() => typeof window.resumeOldText === 'function');
  await page.getByRole('button', { name: '텍스트 읽기 취소' }).click();
  await home.waitFor();
  await pair(24, 'equal');
  const identical = page.getByText('텍스트 동일', { exact: true });
  await identical.waitFor();
  await page.evaluate(async () => {
    window.resumeOldText();
    await new Promise((r) =>
      requestAnimationFrame(() => requestAnimationFrame(r)),
    );
  });
  assert.equal(await identical.isVisible(), true);
  assert.equal(await large.count(), 0);
  for (const pane of await textPanes(page).all()) {
    assert.equal(
      await pane.locator('.view-line').textContent(),
      'a'.repeat(24),
    );
  }
  await back.click();
}

export async function testFileDrops({
  drop,
  page,
  dir,
  swap,
  assertPaths,
  assertTextLanguages,
  returnHome,
  choose,
}) {
  await testLargeText(page);
  await testFolderTextRules(page, dir, choose, returnHome);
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
      await assertReadOnlyFind(page, 1, 'node');
      assert.equal(await identical.isVisible(), true);
      await swap.click();
      await assertPaths(rightName, leftName);
      await assertTextLanguages(rightMode, leftMode);
      await identical.waitFor();
    }
    await returnHome();
  }

  await writeFile(join(dir, 'bytes.GIF'), 'GIF89a');
  await choose(0, 'bytes.GIF', false);
  await page.getByRole('button', { name: '단독 열기', exact: true }).click();
  const hex = page.getByRole('region', { name: '바이너리 Hex 비교' });
  await hex.getByText(/한쪽 파일만 있음/).waitFor();
  await hex
    .locator('.hex-chars')
    .filter({ hasText: /^GIF89a\s*$/ })
    .waitFor();
  assert.equal(await page.locator('.monaco-editor').count(), 0);
  await returnHome();
  await writeFile(join(dir, 'empty.txt'), '');
  await choose(0, 'empty.txt', false);
  await page.getByRole('button', { name: '단독 열기', exact: true }).click();
  await page.getByText('한쪽 파일만 있음', { exact: true }).waitFor();
  await assertPaths('empty.txt', '파일 없음');
  await swap.click();
  await assertPaths('파일 없음', 'empty.txt');
  await returnHome(true);

  await writeFile(join(dir, 'inline-left.txt'), inlineSamples[0]);
  await writeFile(join(dir, 'inline-right.txt'), inlineSamples[1]);
  await choose(0, 'inline-left.txt', false);
  await choose(1, 'inline-right.txt', false);
  await assertInline(page, 'LA🙂+', 'B😃R', [1, 3], 'original:removed');
  await assertReadOnlyFind(page, 1, '가운데');
  await page.keyboard.press('End');
  await page.keyboard.press('Backspace');
  assert.match(
    await textPanes(page).nth(1).locator('.view-line').textContent(),
    /R$/,
  );
  await assertInline(page, 'LA🙂+', 'B😃R', [1, 3], 'original:removed');
  await returnHome();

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
}
