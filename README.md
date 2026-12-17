# Diffs

두 폴더, 두 텍스트 파일 또는 두 이미지를 나란히 비교하는 개인용 로컬 앱입니다. 초기 PoC는 읽기 전용이며 파일 내용을 서버에 전송하지 않습니다.

## 실행

Node.js 22.12 이상과 npm을 사용합니다. macOS 데스크톱 앱에는 Rust stable과 [Tauri 2 개발 환경](https://v2.tauri.app/start/prerequisites/)도 필요합니다.

```sh
npm ci
npm run tauri -- dev
```

브라우저에서 화면만 확인하려면 `npm run dev`를 실행합니다. 브라우저에서는 파일 드롭과 파일·폴더 선택 버튼을 사용합니다. 브라우저가 제공하는 파일 목록을 사용하므로 빈 폴더, 링크, 실제 경로 및 권한 처리 결과는 데스크톱과 다를 수 있습니다.

## 사용법

- 첫 화면의 왼쪽과 오른쪽 영역을 클릭하거나 키보드로 열어 파일 두 개 또는 폴더 두 개를 지정합니다. 데스크톱에서는 각 영역 전체에 하나씩 드롭할 수 있습니다. 하단의 `최근 비교`를 펼쳐 이전 비교를 다시 열거나 목록에서 제거할 수 있습니다.
- 홈에서 PNG·JPEG·WebP 정지 이미지 두 개를 선택하거나 드롭하면 이름과 형식이 달라도 픽셀을 비교할 수 있습니다. `픽셀 차이 강조`를 끄면 원본을 볼 수 있고, `새 비교`를 누르면 선택이 초기화됩니다.
- 폴더에서는 상대 경로와 바이트 내용으로 파일을 비교합니다. 상태와 Include·Exclude 패턴으로 결과를 좁힙니다. 예를 들어 `**/*.ts`를 포함하고 `**/dist/**`를 제외할 수 있습니다.
- 폴더는 처음에 접혀 있습니다. 폴더 행을 클릭하거나 좌우 방향키로 접고 펼칩니다. 필터를 적용하면 일치하는 항목까지 자동으로 펼쳐집니다. 필터를 해제하면 이전 펼침 상태로 돌아갑니다.
- 폴더 목록에서 파일을 더블클릭하거나 선택 후 Enter를 누릅니다. 양쪽 텍스트의 차이는 이전·다음으로 탐색할 수 있습니다. PNG·JPEG·WebP 정지 이미지는 좌우 원본을 미리 보고 `픽셀 차이 강조`를 켜거나 끌 수 있습니다. 한쪽에만 있으면 반대편에 `파일 없음`이 표시됩니다.
- 텍스트 보기는 파일당 5 MiB 이하의 UTF-8을 지원합니다. NUL 바이트가 있으면 바이너리로 간주합니다. 폴더 비교 시 링크는 따라가지 않으며 디렉터리 탐색 실패 시 불완전한 목록 대신 오류를 표시합니다.

[개발 명세](docs/development-spec.md) 중 파일 복사·이동은 후속 범위입니다. 대규모 목록 성능과 Finder·WKWebView 동작은 실제 macOS에서 추가 검증이 필요합니다.

## 개발 및 검증

- `npm test`로 Rust 비교 엔진을 검증합니다. 데스크톱 라이브러리는 필요하지 않습니다.
- `npm run build`로 TypeScript를 검사하고 웹 자산을 빌드합니다.
- `npm run dev -- --strictPort`로 5173 포트에 서버를 띄운 뒤 별도 터미널에서 `npm run test:browser`를 실행합니다. Chromium 경로가 `/usr/bin/chromium`과 다르면 `CHROMIUM`에 실행 파일 경로를 지정합니다.
- `node --test tests/*.test.mjs`로 폴더 트리와 후보 포맷 회귀 검사를 실행합니다. `node --test .github/scripts/preview.test.mjs`로 프리뷰 대상과 리뷰 대기 동작을 검증합니다. `node tests/ci.mjs`로 워크플로, 룰셋, 문서의 일치를 확인합니다.
- `npm run format`과 `cargo fmt --manifest-path src-tauri/Cargo.toml`로 코드를 정리합니다. `npm run format:check`로 Prettier 위반을 확인합니다.

[작업 지침](AGENTS.md) · [CI 및 릴리스](docs/ci-release.md) · [AI 개발 설정과 승인 방법](docs/ai-development.md)
