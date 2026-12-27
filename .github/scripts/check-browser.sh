#!/bin/sh
# Run only in the disposable project copy made by the engine.
set -eu
for file in package.json package-lock.json; do
  if ! cmp -s "$file" "/opt/diffs/$file"; then
    echo "$file 변경 후 검증 이미지를 다시 빌드하세요." >&2
    exit 1
  fi
done
ln -sT /opt/diffs/node_modules node_modules
npm run build
export TEST_URL=http://127.0.0.1:4173
node_modules/.bin/vite preview --host 127.0.0.1 --port 4173 --strictPort &
server=$!
trap 'kill "$server" 2>/dev/null || true' EXIT
node --input-type=module <<'JS'
import { setTimeout as delay } from 'node:timers/promises';
for (let i = 0; i < 100; i++) {
  if (await fetch(process.env.TEST_URL).then(r => r.ok, () => false)) process.exit(0);
  await delay(100);
}
throw Error('브라우저 검사 서버가 응답하지 않습니다.');
JS
npm run test:browser
