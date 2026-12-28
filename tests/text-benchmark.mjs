import { chromium } from 'playwright-core';
// Optional local benchmark. Run against two production previews, outside CI.
const urls = process.argv.slice(2);
if (!urls.length) throw Error('비교할 로컬 프리뷰 주소를 지정하세요.');
for (const url of urls) {
  const target = new URL(url);
  if (
    target.protocol !== 'http:' ||
    !['localhost', '127.0.0.1'].includes(target.hostname)
  )
    throw Error('로컬 프리뷰만 지원합니다.');
}
const b = await chromium.launch({
  executablePath: process.env.CHROMIUM || '/usr/bin/chromium',
  args: ['--enable-precise-memory-info'],
});
console.log(
  b.version(),
  'url, bytes, sample, [read span ms, first DOM ms, last observation ms, sampled JS MiB, max frame gap ms]',
);
const mib = 1024 ** 2;
try {
  for (let i = 0; i < 3; i++)
    for (const [size, unit] of [
      [5 * mib - 1, 'abcdefghijk0123456789'.repeat(5) + '\n'],
      [5 * mib, 'a한글ab'.repeat(10) + '\n'],
      [5 * mib, 'x'],
      [5 * mib + 1, 'x'],
      [8 * mib, 'x'],
      [8 * mib, 'a한글ab'.repeat(10) + '\n'],
      [8 * mib + 1, 'x'],
    ])
      for (const url of urls) {
        const p = await b.newPage();
        await p.goto(url);
        await p.waitForSelector('.zone');
        const result = await p.evaluate(
          async ([len, unit]) => {
            const buf = new TextEncoder().encode(unit);
            const data = new Uint8Array(len);
            data.fill(97);
            for (let i = 0; i + buf.length <= len; i += buf.length)
              data.set(buf, i);
            const dt = new DataTransfer();
            for (let i = 0; i < 2; i++) {
              data[0] = 65 + i;
              dt.items.add(
                new File([data], i + '.txt', { type: 'text/plain' }),
              );
            }
            const original = Blob.prototype.arrayBuffer;
            let readStart, readEnd;
            Blob.prototype.arrayBuffer = async function () {
              readStart ??= performance.now();
              const bytes = await original.call(this);
              readEnd = performance.now();
              return bytes;
            };
            let peak = 0,
              lag = 0,
              t = performance.now(),
              last = t,
              first = 0;
            document
              .querySelector('.zone')
              .dispatchEvent(
                new DragEvent('drop', { bubbles: true, dataTransfer: dt }),
              );
            while (performance.now() - t < 20000) {
              await new Promise((r) => requestAnimationFrame(r));
              const now = performance.now();
              lag = Math.max(lag, now - last);
              last = now;
              peak = Math.max(peak, performance.memory.usedJSHeapSize);
              const err = document.querySelector('p[role=alert]');
              if (err) return err.innerText;
              const big = document.querySelector('.large-pages');
              if (
                !first &&
                (big ||
                  document.querySelectorAll('.view-lines .view-line').length >=
                    2)
              )
                first = now - t;
              if (
                first &&
                (!big ||
                  document
                    .querySelector('.large-text [role=status]')
                    .innerText.includes('다른 구간'))
              )
                return [
                  readEnd - readStart,
                  first,
                  now - t,
                  peak / 1048576,
                  lag,
                ].map(Math.round);
            }
            return 'timeout';
          },
          [size, unit],
        );
        console.log(JSON.stringify([url, size, unit.slice(0, 2), result]));
        await p.close();
      }
} finally {
  await b.close();
}
