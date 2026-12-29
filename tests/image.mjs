import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  globButton,
  globEditor,
  waitForFilter,
  setGlob,
  assertGlob,
  assertRowStatus,
} from './browser-helpers.mjs';

export async function testImages({
  dir,
  drop,
  alphaBase,
  prompt,
  assertTextDirection,
  zone,
  page,
  include,
  back,
  swap,
  x,
  y,
  clear,
  assertPaths,
  returnHome,
  recent,
  summary,
  chooseStatus,
  focused,
  assertStatus,
  folderRecent,
  choose,
}) {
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
  const objectUrls = async () => {
    const urls = await Promise.all([
      leftImage.getAttribute('src'),
      rightImage.getAttribute('src'),
    ]);
    assert.ok(urls.every((url) => url?.startsWith('blob:')));
    return urls;
  };
  const urls = await objectUrls();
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
  async function assertRevoked(urls) {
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
  }
  await back.click();
  await assertRestoredList();
  await assertRevoked(urls);
  await paired.press('Enter');
  await leftImage.waitFor();
  const reopenedUrls = await objectUrls();
  assert.ok(reopenedUrls.every((url) => !urls.includes(url)));
  await page.keyboard.press('Escape');
  await paired.waitFor();
  assert.ok(await focused(paired));
  await assertRestoredList();
  await assertRevoked(reopenedUrls);

  const highlight = preview.getByRole('checkbox', { name: '픽셀 차이 강조' });
  const zoomIn = preview.getByRole('button', { name: '확대', exact: true });
  const zoomOut = preview.getByRole('button', { name: '축소', exact: true });
  const reset = preview.getByRole('button', { name: '배율 복원' });
  const overlay = preview.getByRole('button', { name: '겹쳐 보기' });
  const composite = preview.getByRole('region', { name: '겹쳐 보기' });
  const opacity = preview.getByRole('slider', {
    name: '오른쪽 이미지 불투명도',
  });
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

  async function assertPixel(side, x, y, width = 960, height = 240) {
    const mask = side.locator(
      `.image-mask[width="${width}"][height="${height}"]`,
    );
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

  async function capturePixelArea(locator, sampleX = x, sampleY = y) {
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
      { png, x: sampleX, y: sampleY },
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
  await overlay.click();
  assert.equal(await opacity.inputValue(), '50');
  assert.equal(await composite.locator('.image-mask').count(), 1);
  await assertPixel(composite, clear.x, clear.y);
  await highlight.uncheck();
  // At 2× the pixelated layers give each source pixel a 2×2 CSS area.
  // Sample its center in page coordinates, not in a rounded element crop.
  await zoomIn.click();
  const layers = composite.locator('img');
  const sampleAlpha = async () => {
    const bounds = await layers.evaluateAll(async (images) => {
      await Promise.all(images.map((image) => image.decode()));
      return images.map((image) => {
        const { x, y, width, height } = image.getBoundingClientRect();
        return {
          x: x + window.scrollX,
          y: y + window.scrollY,
          scaleX: width / image.naturalWidth,
          scaleY: height / image.naturalHeight,
        };
      });
    });
    assert.equal(bounds.length, 2);
    const [base, upper] = bounds;
    assert.deepEqual(base, upper);
    assert.equal(base.scaleX, 2);
    assert.equal(base.scaleY, 2);
    const clip = {
      x: Math.floor(base.x + (clear.x + 0.5) * base.scaleX),
      y: Math.floor(base.y + (clear.y + 0.5) * base.scaleY),
      width: 1,
      height: 1,
    };
    const png = (await page.screenshot({ clip, scale: 'css' })).toString(
      'base64',
    );
    return page.evaluate(async (png) => {
      const image = new Image();
      image.src = `data:image/png;base64,${png}`;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 1;
      const context = canvas.getContext('2d');
      context.drawImage(image, 0, 0);
      return Array.from(context.getImageData(0, 0, 1, 1).data);
    }, png);
  };
  const half = await sampleAlpha();
  await opacity.press('Home');
  assert.equal(await opacity.inputValue(), '0');
  const hidden = await sampleAlpha();
  await opacity.press('End');
  assert.equal(await opacity.inputValue(), '100');
  const shown = await sampleAlpha();
  assert.deepEqual(hidden, [237, 241, 246, 255]);
  assert.ok(hidden[0] > half[0] && half[0] > shown[0]);
  // The upper fixture has alpha 128/255 before applying the slider opacity.
  for (const [actual, expected] of [
    [half, [193, 212, 248]],
    [shown, [150, 183, 251]],
  ]) {
    assert.equal(actual[3], 255);
    assert.ok(
      expected.every((channel, i) => Math.abs(channel - actual[i]) <= 2),
      `합성 픽셀: ${actual} (기대 RGB: ${expected})`,
    );
  }
  await swap.click();
  assert.equal(await opacity.inputValue(), '100');
  // The transparent upper pixel must not cover the partially opaque lower one.
  const swappedSample = await sampleAlpha();
  assert.ok(
    swappedSample.every((channel, i) => Math.abs(channel - shown[i]) <= 1),
  );
  await swap.click();
  await overlay.click();
  assert.equal(await opacity.count(), 0);
  assert.equal(await highlight.isChecked(), false);
  await back.click();

  await openPair('large.png');
  for (let i = 0; i < 3; i++) await zoomIn.click();
  await assertPixel(left, 2501 - 2048, 32, 1024, 64);
  await assertPixel(right, 2501 - 2048, 32, 1024, 64);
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
  const leftStage = left.locator('.image-stage');
  const rightStage = right.locator('.image-stage');
  const camera = (stage) =>
    stage.evaluate((el) => {
      const stage = el.getBoundingClientRect();
      const frame = el.querySelector('.image-frame').getBoundingClientRect();
      return {
        x: (stage.x + stage.width / 2 - frame.x) / frame.width,
        y: (stage.y + stage.height / 2 - frame.y) / frame.height,
        width: frame.width,
        height: frame.height,
      };
    });
  async function assertCenter(stage, expected) {
    const actual = await camera(stage);
    assert.ok(Math.abs(actual.x - expected.x) < 0.002);
    assert.ok(Math.abs(actual.y - expected.y) < 0.002);
  }
  const fit = await camera(leftStage);
  await zoomOut.click();
  near((await camera(leftStage)).width, fit.width / 2);
  near((await camera(rightStage)).width, fit.width / 2);
  await reset.click();
  await zoomIn.click();
  const zoomed = await camera(leftStage);
  near(zoomed.width, fit.width * 2);
  near((await camera(rightStage)).width, zoomed.width);

  const stage = await leftStage.boundingBox();
  const px = stage.x + stage.width / 2;
  const py = stage.y + stage.height / 2;
  await page.mouse.move(px, py);
  await page.mouse.down();
  await page.mouse.move(px + 38, py - 28, { steps: 4 });
  await page.mouse.up();
  const dragged = {
    x: fit.x - 38 / zoomed.width,
    y: fit.y + 28 / zoomed.height,
  };
  await assertCenter(leftStage, dragged);
  await assertCenter(rightStage, dragged);
  await rightStage.press('ArrowRight');
  const moved = { ...dragged, x: dragged.x + 32 / zoomed.width };
  await assertCenter(leftStage, moved);
  await assertCenter(rightStage, moved);

  await overlay.click();
  await left.waitFor({ state: 'detached' });
  const overlayStage = composite.locator('.image-stage');
  await assertCenter(overlayStage, moved);
  const layerSpecs = () =>
    composite
      .locator('.image-original')
      .evaluateAll((images) =>
        images.map((image) => [
          parseFloat(image.style.width),
          parseFloat(image.style.height),
          image.style.opacity,
        ]),
      );
  const [base, upper] = await layerSpecs();
  near(base[0], 100);
  near(base[1], 200 / 3);
  assert.equal(base[2], '');
  assert.deepEqual(upper, [50, 100, '0.5']);
  await swap.click();
  assert.deepEqual(await layerSpecs(), [
    [...upper.slice(0, 2), ''],
    [...base.slice(0, 2), '0.5'],
  ]);
  assert.deepEqual(
    await extra.evaluateAll((els) => els.map((el) => el.getAttribute('style'))),
    [extraStyles[1], extraStyles[0]],
  );
  await assertCenter(overlayStage, moved);
  await swap.click();
  await overlay.click();
  await assertCenter(leftStage, moved);
  await assertCenter(rightStage, moved);
  await reset.click();
  near((await camera(leftStage)).width, fit.width);
  near((await camera(rightStage)).width, fit.width);
  await assertCenter(leftStage, fit);
  await assertCenter(rightStage, fit);

  await zoomIn.click();
  await overlay.click();
  await opacity.press('Home');
  await highlight.uncheck();
  await back.click();
  await openPair('size.png');
  assert.equal(await overlay.getAttribute('aria-pressed'), 'false');
  assert.equal(await reset.isDisabled(), true);
  await assertCenter(leftStage, fit);
  await assertCenter(rightStage, fit);
  await overlay.click();
  assert.equal(await opacity.inputValue(), '50');
  await back.click();

  const nestedImage = fileRow('left/shared.PNG');
  for (const keyboard of [false, true]) {
    if (keyboard) await nestedImage.press('Enter');
    else await nestedImage.dblclick();
    await left.getByText('원본: 2 × 3 px', { exact: true }).waitFor();
    await right.getByText('파일 없음', { exact: true }).waitFor();
    assert.equal(await right.getByRole('img').count(), 0);
    for (const control of [
      highlight,
      zoomIn,
      zoomOut,
      reset,
      overlay,
      opacity,
    ]) {
      assert.equal(await control.count(), 0);
    }
    assert.equal(
      await preview.locator('.image-stage[data-pannable]').count(),
      0,
    );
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

  await writeFile(join(dir, 'renamed.PNG'), alphaBase);
  const openSingle = page.getByRole('button', {
    name: '단독 열기',
    exact: true,
  });
  await page.evaluate(() => {
    const read = Blob.prototype.arrayBuffer;
    Blob.prototype.arrayBuffer = async function () {
      Blob.prototype.arrayBuffer = read;
      await new Promise((resolve) => (window.resumeOldImage = resolve));
      return read.call(this);
    };
  });
  await drop(1, 'old.png', 'renamed.PNG');
  await openSingle.click();
  await page.waitForFunction(() => typeof window.resumeOldImage === 'function');
  await returnHome(true);
  assert.ok(await focused(zone(1).locator('.zone-trigger')));
  await choose(0, 'renamed.PNG', false);
  await openSingle.click();
  const currentImage = { name: 'renamed.PNG', exact: true };
  await left.getByRole('img', currentImage).waitFor();
  await right.getByText('파일 없음', { exact: true }).waitFor();
  assert.equal(await highlight.count(), 0);
  await page.evaluate(async () => {
    window.resumeOldImage();
    await new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(resolve)),
    );
  });
  await swap.click();
  await right.getByRole('img', currentImage).waitFor();
  await left.getByText('파일 없음', { exact: true }).waitFor();
  await returnHome();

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
}
