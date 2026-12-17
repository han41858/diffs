import { testNativeDrops } from './native-drop.mjs';
import { chromium } from 'playwright-core';
import { mkdtemp, readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM || '/usr/bin/chromium',
});
const dir = await mkdtemp(join(tmpdir(), 'diffs-'));
try {
  await testNativeDrops(browser);
  const page = await browser.newPage();
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', (e) => {
    console.error(e);
    errors.push(e);
  });
  await page.goto(process.env.TEST_URL || 'http://localhost:5173');
  for (const side of ['a', 'b']) {
    await mkdir(join(dir, side, 'dist', 'nested'), { recursive: true });
    await writeFile(join(dir, side, 'dist/nested/out.ts'), side);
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
  const zones = page.locator('.zone');
  const recent = page.locator('details.recent');
  const recentSummary = recent.locator('summary');
  const prompt = '파일 또는 폴더를 끌어놓거나 클릭하세요';
  await zones.first().waitFor();
  const [leftZone, rightZone] = await Promise.all([
    zones.nth(0).boundingBox(),
    zones.nth(1).boundingBox(),
  ]);
  assert.ok(leftZone && rightZone);
  assert.equal(leftZone.width, rightZone.width);
  assert.equal(leftZone.y, rightZone.y);
  assert.equal(leftZone.height, rightZone.height);
  assert.equal(rightZone.x - leftZone.x - leftZone.width, 1);
  for (const zone of await zones.all()) {
    assert.equal(await zone.locator('.zone-trigger').innerText(), prompt);
  }
  assert.equal(await recent.getAttribute('open'), null);
  await recentSummary.click();
  await recent.getByText('최근 비교가 없습니다.').waitFor();
  await recentSummary.click();

  async function choose(index, path, folder = true, keyboard = false) {
    const zone = zones.nth(index);
    const trigger = zone.locator('.zone-trigger');
    if (keyboard) await trigger.press('Enter');
    else await trigger.click({ position: { x: 8, y: 8 } });
    const option = zone.getByRole('button', {
      name: folder ? '폴더 선택' : '파일 선택',
    });
    const event = page.waitForEvent('filechooser');
    if (keyboard) {
      await trigger.press('Tab');
      if (folder) await page.keyboard.press('Tab');
      await page.keyboard.press('Enter');
    } else {
      await option.click();
    }
    await (await event).setFiles(join(dir, path));
  }
  await choose(0, 'a', true, true);
  await zones.nth(0).getByText('a', { exact: true }).first().waitFor();
  assert.equal(await zones.nth(0).locator('.source-path').innerText(), 'a');
  assert.equal(await zones.nth(1).locator('.zone-trigger').innerText(), prompt);
  await drop(1, 'binary', 'b/binary');
  await page.getByRole('alert').filter({ hasText: '파일끼리' }).waitFor();
  assert.equal(await zones.nth(0).locator('strong').innerText(), 'a');
  assert.equal(await zones.nth(1).locator('strong').innerText(), 'binary');
  const rightTrigger = zones.nth(1).locator('.zone-trigger');
  await rightTrigger.click({ position: { x: 8, y: 8 } });
  const clearRight = zones.nth(1).getByRole('button', { name: '선택 해제' });
  await clearRight.hover();
  await page.mouse.down();
  assert.equal(
    await rightTrigger.evaluate((el) => document.activeElement === el),
    true,
  );
  await page.mouse.up();
  await clearRight.waitFor({ state: 'detached' });
  assert.equal(await rightTrigger.innerText(), prompt);
  assert.equal(await zones.nth(0).locator('strong').innerText(), 'a');
  await choose(1, 'b', true, true);
  const dist = page.locator('button[title="dist"]');
  const nested = page.locator('button[title="dist/nested"]');
  const leaf = page.locator('button[title="dist/nested/out.ts"]');
  await dist.waitFor();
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
  await leaf.dblclick();
  await page.getByText('1 / 1', { exact: true }).waitFor();
  await page.getByText('폴더 목록').click();
  assert.equal(await nested.getAttribute('aria-expanded'), 'true');
  await nested.press('ArrowLeft');
  assert.equal(await leaf.count(), 0);
  await page.getByText('모두 펼치기').click();
  assert.equal(await leaf.count(), 1);
  await page.getByText('모두 접기').click();
  assert.equal(await nested.count(), 0);
  await dist.press('Enter');
  await page.getByPlaceholder(/Include/).fill('**/out.ts');
  await leaf.waitFor();
  await page.getByPlaceholder(/Include/).fill('');
  assert.equal(await nested.getAttribute('aria-expanded'), 'false');
  await dist.click();
  await page.locator('button[title="binary"]').dblclick();
  await page.getByText(/바이너리/).waitFor();
  assert.equal(await page.locator('button.row').count(), 7);
  await page.locator('select').selectOption('diff');
  await page.getByPlaceholder(/Include/).fill('[');
  await page.getByText(/잘못된 glob/).waitFor();
  await page.getByPlaceholder(/Include/).fill('**/*.ts');
  await leaf.waitFor();
  await page.getByPlaceholder(/Exclude/).fill('**/dist/**');
  const row = page.locator('button.row');
  assert.equal(await row.count(), 1);
  await row.click();
  await row.press('Enter');
  await page.getByText('1 / 2', { exact: true }).waitFor();
  await page.locator('.char-insert').first().waitFor();
  await page.getByText(/다음/).click();
  await page.getByText('2 / 2', { exact: true }).waitFor();
  await page.getByText(/이전/).click();
  await page.getByText('1 / 2', { exact: true }).waitFor();
  await page.getByText('폴더 목록').click();
  assert.equal(await row.getAttribute('aria-pressed'), 'true');

  const preview = page.getByRole('region', { name: '이미지 비교' });
  const left = preview.getByRole('region', { name: '왼쪽', exact: true });
  const right = preview.getByRole('region', { name: '오른쪽', exact: true });
  const folderBack = page.getByRole('button', { name: '폴더 목록' });
  const fileRow = (path) => page.locator(`button[title="images/${path}"]`);
  const include = page.getByPlaceholder(/Include/);
  const exclude = page.getByPlaceholder(/Exclude/);
  await include.fill('images/**');
  await exclude.fill('**/dist/**');
  const paired = fileRow('pair.WeBp');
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
  await folderBack.click();
  assert.equal(await paired.getAttribute('aria-pressed'), 'true');
  assert.equal(await include.inputValue(), 'images/**');
  assert.equal(await exclude.inputValue(), '**/dist/**');
  assert.equal(await page.locator('select').inputValue(), 'diff');
  assert.equal(await fileRow('left').getAttribute('aria-expanded'), 'true');
  assert.equal(await list.evaluate((el) => el.scrollTop), scroll);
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

  const highlight = preview.getByRole('checkbox', { name: '픽셀 차이 강조' });
  const overlays = preview.locator('.image-mask, .image-extra');
  async function openPair(name) {
    await fileRow(name).dblclick();
    await preview.locator('input:enabled').waitFor();
    assert.equal(await highlight.isChecked(), true);
  }

  await page.locator('select').selectOption('all');
  await openPair('same.png');
  assert.equal(await overlays.count(), 0);
  await folderBack.click();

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
  await folderBack.click();

  await openPair('alpha.png');
  await assertPixel(left, clear.x, clear.y);
  await assertPixel(right, clear.x, clear.y);
  await folderBack.click();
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
  await folderBack.click();

  await fileRow('left/shared.PNG').dblclick();
  await left.getByText('원본: 2 × 3 px', { exact: true }).waitFor();
  await right.getByText('파일 없음', { exact: true }).waitFor();
  assert.equal(await right.getByRole('img').count(), 0);
  assert.equal(await highlight.count(), 0);
  assert.equal(await overlays.count(), 0);
  await folderBack.click();
  await fileRow('right/shared.PNG').press('Enter');
  await right.getByText('원본: 2 × 3 px', { exact: true }).waitFor();
  await left.getByText('파일 없음', { exact: true }).waitFor();
  assert.equal(await left.getByRole('img').count(), 0);
  await folderBack.click();
  await fileRow('photo.JpEg').dblclick();
  await right.getByText('원본: 4 × 5 px', { exact: true }).waitFor();
  await folderBack.click();
  await fileRow('broken.png').dblclick();
  await left.getByRole('alert').filter({ hasText: '손상' }).waitFor();
  await right.getByText('파일 없음', { exact: true }).waitFor();
  await folderBack.click();
  await fileRow('huge.png').dblclick();
  await left.getByRole('alert').filter({ hasText: '8192픽셀' }).waitFor();
  await folderBack.click();
  const newComparison = page.getByRole('button', { name: '새 비교' });
  await newComparison.click();
  assert.equal(await recent.getAttribute('open'), null);
  await recentSummary.click();
  const recentFolder = recent.getByRole('button', {
    name: 'a ↔ b',
    exact: true,
  });
  await recentFolder.click();
  await dist.waitFor();
  await newComparison.click();
  assert.equal(await recent.getAttribute('open'), null);
  await recentSummary.click();
  await recent.getByRole('button', { name: '기록 제거: a ↔ b' }).click();
  await recent.getByText('최근 비교가 없습니다.').waitFor();
  assert.match(
    await readFile(join(dir, 'a', 'config.ts'), 'utf8'),
    /timeout: 30/,
  );
  await recentSummary.click();

  async function drop(index, name, path) {
    const dataTransfer = await page.evaluateHandle(
      ({ name, bytes }) => {
        const data = new DataTransfer();
        data.items.add(new File([new Uint8Array(bytes)], name));
        return data;
      },
      { name, bytes: [...(await readFile(join(dir, path)))] },
    );
    async function dispatch(side, type) {
      const rect = await zones.nth(side).boundingBox();
      assert.ok(rect);
      const x = rect.x + 8;
      const y = rect.y + rect.height - 8;
      const targetSide = await page.evaluate(
        ({ x, y, type, dataTransfer }) => {
          const target = document.elementFromPoint(x, y);
          const zone = target?.closest('.zone');
          if (!zone) return -1;
          target.dispatchEvent(
            new DragEvent(type, {
              bubbles: true,
              cancelable: true,
              clientX: x,
              clientY: y,
              dataTransfer,
            }),
          );
          return Array.from(document.querySelectorAll('.zone')).indexOf(zone);
        },
        { x, y, type, dataTransfer },
      );
      assert.equal(targetSide, side);
    }
    const highlighted = page.locator('.zone.hover');
    try {
      await dispatch(1 - index, 'dragover');
      await zones.nth(1 - index).and(highlighted).waitFor();
      assert.equal(await highlighted.count(), 1);
      await dispatch(1 - index, 'dragleave');
      await highlighted.waitFor({ state: 'detached' });
      await dispatch(index, 'dragover');
      await zones.nth(index).and(highlighted).waitFor();
      assert.equal(await highlighted.count(), 1);
      await dispatch(index, 'drop');
      await highlighted.waitFor({ state: 'detached' });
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
  await newComparison.click();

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
  await newComparison.click();
  await preview.waitFor({ state: 'detached' });
  await page.locator('.zone').first().waitFor();
  assert.equal(await page.locator('.zone.chosen').count(), 0);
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
  await newComparison.click();

  await choose(0, 'a/images/broken.png', false);
  await choose(1, 'renamed.PNG', false);
  await left.getByRole('alert').filter({ hasText: '손상' }).waitFor();
  assert.equal(await highlight.isDisabled(), true);
  await newComparison.click();
  await drop(0, 'left-config.ts', 'a/config.ts');
  assert.equal(
    await zones.nth(0).locator('strong').innerText(),
    'left-config.ts',
  );
  assert.equal(await zones.nth(1).locator('.zone-trigger').innerText(), prompt);
  await drop(1, 'right-config.ts', 'b/config.ts');
  await page.getByText('1 / 2', { exact: true }).waitFor();
  assert.deepEqual(errors, []);
  console.log('Folder, text, and image comparison smoke test passed');
} finally {
  await browser.close();
  await rm(dir, { recursive: true, force: true });
}
