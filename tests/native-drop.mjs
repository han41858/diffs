import assert from 'node:assert/strict';

// Exercise the real Tauri JS listener and layout without a native window.
export async function testNativeDrops(browser) {
  for (const [platform, deviceScaleFactor, folder] of [
    ['MacIntel', 2, true],
    ['MacIntel', 2, false],
    ['MacIntel', 1, true],
    ['Win32', 1.5, false],
    ['Win32', 2, true],
  ]) {
    const page = await browser.newPage({
      deviceScaleFactor,
      viewport: { width: 1200, height: 780 },
    });
    page.setDefaultTimeout(3500);
    try {
      await page.addInitScript(
        ({ platform, folder }) => {
          Object.defineProperty(navigator, 'platform', { value: platform });
          window.isTauri = true;
          window.events = {};
          window.inputs = [];
          window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
          window.__TAURI_INTERNALS__ = {
            metadata: {
              currentWebview: { label: 'main' },
              currentWindow: { label: 'main' },
            },
            transformCallback: (fn) => fn,
            async invoke(cmd, args) {
              if (cmd === 'plugin:event|listen') {
                window.events[args.event] = args.handler;
                return 1;
              }
              if (cmd === 'plugin:event|unlisten') return;
              if (cmd === 'directory') return folder;
              if (cmd === 'start_comparison') {
                window.inputs.push(args.left, args.right);
                return { id: 'drop', rows: [] };
              }
              if (cmd === 'cancel_comparison') return;
              if (cmd === 'read_text') {
                window.inputs.push(args.root);
                return { value: args.root, parent: '/', revision: args.root };
              }
              throw Error(cmd);
            },
          };
        },
        { platform, folder },
      );
      await page.goto(process.env.TEST_URL || 'http://localhost:5173');
      await page.waitForFunction(
        () => window.events['tauri://drag-drop'] !== undefined,
      );
      const paths = ['left', 'right'].map((side) =>
        folder ? '/' + side : '/' + side + '.txt',
      );
      for (const [index, path] of paths.entries()) {
        const zone = page.locator('.zone').nth(index);
        const box = await zone.boundingBox();
        const scale = platform === 'Win32' ? deviceScaleFactor : 1;
        const payload = {
          paths: [path],
          position: {
            x: Math.round((box.x + box.width / 2) * scale),
            y: Math.round((box.y + box.height / 2) * scale),
          },
        };
        for (const type of ['enter', 'over', 'drop']) {
          await page.evaluate(
            ({ type, payload }) =>
              window.events['tauri://drag-' + type]({ payload }),
            { type, payload },
          );
          if (type !== 'drop')
            await page.locator('.zone.hover').and(zone).waitFor();
        }
        if (index === 0) await page.getByText(path, { exact: true }).waitFor();
      }
      await page.waitForFunction(() => window.inputs.length === 2);
      assert.deepEqual(await page.evaluate(() => window.inputs), paths);
      console.log(
        'Native drop simulation passed',
        platform,
        deviceScaleFactor,
        folder ? 'folders' : 'files',
      );
    } finally {
      await page.close();
    }
  }
}
