# <img src="src-tauri/icons/icon.svg" width="44" height="44" align="absmiddle" alt="Diffs 앱 로고"> Diffs

Diffs는 두 폴더나 파일을 나란히 비교하는 Windows·macOS 앱입니다. 선택한 위치에서 직접 비교하며 파일을 별도 분석 서버로 보내지 않습니다.

## 주요 기능

- **폴더** — 이름과 경로로 검색하고 상태별로 필터링합니다. 비교 설정을 저장하고 이전·다음 차이 파일로 이동할 수 있습니다.
- **텍스트** — 변경된 줄과 글자를 강조합니다. 공백이나 대소문자 차이를 무시하고, 변경 블록·선택 줄·지정한 문자 범위를 반대편에 반영한 뒤 저장할 수 있습니다.
- **이미지** — PNG·JPEG·WebP 정지 이미지를 나란히 놓고 다른 픽셀을 색으로 표시합니다.
- **파일 작업** — 선택한 항목을 복사하거나 이동합니다. 폴더 동기화는 실행 전에 방향과 덮어쓰기·삭제 후보를 확인할 수 있습니다.

## 다운로드와 실행

현재 정식 릴리스는 없습니다. GitHub에 로그인한 뒤 [데스크톱 수동 프리뷰](https://github.com/han41858/diffs/actions/workflows/preview.yml)의 성공한 실행에서 보관 기간이 남은 **Artifacts**를 받으세요. 프리뷰는 요청 시 생성되며 7일간 보관됩니다.

| 환경 | 실행 방법 |
| --- | --- |
| Windows x64 | WebView2가 설치된 PC에서 `Diffs-win-x64.exe`를 설치 없이 실행합니다. |
| Apple Silicon Mac | `Diffs-mac-arm64.dmg`를 열어 앱을 응용 프로그램 폴더로 옮깁니다. 임시 서명 앱이라 macOS가 실행 확인을 요청할 수 있습니다. |

홈에 폴더 두 개 또는 파일 두 개를 함께 놓거나, 왼쪽과 오른쪽에서 각각 선택하세요. **비교만으로 원본이 바뀌지는 않습니다.** 저장이나 전송 전에 대상 경로를 확인하세요. Windows 네트워크 공유에서는 휴지통 이동이 제한됩니다.

데스크톱에서 줄의 일부만 옮기려면 원문 편집기의 양쪽에서 복사할 문자와 교체할 문자를 선택하고 각각 `왼쪽 범위 지정`, `오른쪽 범위 지정`을 누르세요. 삽입하려면 대상 편집기에 선택 없이 커서만 두고 범위를 지정하세요. 표시된 줄·열과 화살표 방향을 확인해 `문자 반영`을 누르면 대상 초안만 바뀝니다. 파일에 쓰려면 별도로 저장하세요.

## 소스에서 실행

Node.js 22.12 이상, npm, Rust stable과 운영체제별 [Tauri 2 개발 환경](https://v2.tauri.app/start/prerequisites/)이 필요합니다.

```sh
npm ci
npm run tauri -- dev
```

브라우저에서 화면만 확인하려면 `npm run dev`를 실행하세요. 실제 파일 작업과 빈 폴더·권한 처리는 데스크톱 앱에서 확인하세요.

[사용 안내](docs/user-guide.md) · [개발 및 검증](docs/user-guide.md#개발-및-검증) · [개발 명세](docs/development-spec.md) · [CI 및 릴리스](docs/ci-release.md) · [작업 지침](AGENTS.md) · [AI 개발 설정](docs/ai-development.md)
