import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertNarrowFolderPathRow } from './folder-path.mjs';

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
  await home.waitFor();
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
  await pair(5 * mib + 1);
  await large.getByText('다른 구간 1개', { exact: true }).waitFor();
  assert.equal(await page.locator('.monaco-editor').count(), 0);
  await large.getByRole('button', { name: '다음 차이' }).click();
  assert.equal(await large.locator('mark').count(), 2);
  assert.equal(await large.getByLabel('왼쪽 원문').innerText(), 'A');
  await page.getByRole('button', { name: '좌우 바꾸기' }).click();
  assert.equal(await large.getByLabel('왼쪽 원문').innerText(), 'B');
  await back.click();
  await pair(8 * mib, 'same');
  await large.getByText('전체 동일', { exact: true }).waitFor();
  await back.click();
  await pair(8 * mib + 1);
  await page.getByRole('alert').filter({ hasText: '8 MiB' }).waitFor();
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
  await page.getByRole('button', { name: '텍스트 읽기 취소' }).click();
  await home.waitFor();
  await pair(6 * mib, 'same');
  await large.getByText('전체 동일', { exact: true }).waitFor();
  await page.evaluate(async () => {
    window.resumeOldText();
    await new Promise((r) =>
      requestAnimationFrame(() => requestAnimationFrame(r)),
    );
  });
  assert.equal(await large.getByText('전체 동일', { exact: true }).count(), 1);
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
}
