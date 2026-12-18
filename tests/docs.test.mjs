import assert from 'node:assert/strict';
import { existsSync, globSync, readFileSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import test from 'node:test';

// Check local inline links and the ATX heading anchors used by Diffs docs.
// External links are intentionally left alone so CI needs no network access.
test('저장소 문서의 상대 링크와 제목 앵커가 존재한다', () => {
  for (const file of ['README.md', 'AGENTS.md', ...globSync('docs/**/*.md')]) {
    const text = readFileSync(file, 'utf8');
    for (const [, href] of text.matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^(?:[a-z]+:|\/\/)/i.test(href)) continue;
      const [path, anchor] = href.split('#').map(decodeURIComponent);
      const target = path ? resolve(dirname(file), path) : resolve(file);
      const label = file + ' → ' + href;
      assert.ok(
        target.startsWith(process.cwd() + sep) && existsSync(target),
        label,
      );
      if (!anchor || !target.endsWith('.md')) continue;
      const headings = readFileSync(target, 'utf8').matchAll(/^#+ (.+)$/gm);
      const slugs = Array.from(headings, ([, heading]) =>
        heading
          .toLowerCase()
          .replace(/[^\p{L}\p{N}_ -]/gu, '')
          .replaceAll(' ', '-'),
      );
      assert.ok(slugs.includes(anchor), label);
    }
  }
});
