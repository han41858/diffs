# Diffs AI 자동 개발

[운영 기준](https://github.com/han41858/ai-native/blob/547c8ee603024f972183b7f7cae008816f001bbf/docs/ai-automation.md)과 [엔진 도입 지침](https://github.com/han41858/ai-dev-workflows/blob/ac5c3373cd5a9a0abf8b99fd2d89e4631f33fd0472cb7410737cd6a2d6f5ffb5/docs/adoption.md)을 바탕으로 [설정 v2](../.github/ai-development.json)를 사용합니다. 도입 기준은 `dev` 커밋 `e29a4bee35248a53053e2015dc06560c7288bc16`입니다.

## 실행 전 관리자 설정

1. [dev 룰셋](../.github/rulesets/dev.json)과 기존 GitHub 룰셋을 대조해 삭제 방지, 강제 푸시 방지, PR 필수, 최신 기준 반영, [필수 검사 두 개](ci-release.md#필수-검사), squash 허용, 우회 대상 없음을 확인합니다. `gh api repos/han41858/diffs/rules/branches/dev`로 실제 규칙을 확인합니다. JSON 병합만으로 GitHub 설정이 바뀌지 않습니다.
2. Settings → Environments에서 `ai-development`를 만들고 Deployment branches and tags를 Selected branches and tags로 설정합니다. 브랜치 `dev` 하나만 허용하고 태그는 허용하지 않습니다. 아래 값은 이 환경에만 설정합니다. Actions에서 고정한 외부 Action과 Docker 사용을 허용합니다.
3. [공통 라벨 6개](ai-automation.md#공통-라벨-규격)와 자동 개발 호환성 검사 성공을 확인합니다. 모델에 Issue 제목·본문, 루트 지침, 허용 경로의 코드와 diff가 전달될 수 있으므로 비밀이나 개인정보가 포함된 작업은 승인하지 않습니다.

| 종류 | 이름 | 용도 |
| --- | --- | --- |
| 변수 | `AI_CODEX_MODEL`, `AI_CLAUDE_MODEL` | 도구와 구조화 응답을 지원하는 OpenAI 및 Anthropic 모델 ID |
| 비밀 | `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` | 개발과 독립 리뷰에 모두 필요 |
| 비밀 | `AI_STATE_KEY` | 저장소 전용 무작위 32바이트 이상을 인코딩한 서명 키. 진행 중 교체 금지 |
| 비밀 | `AI_GITHUB_TOKEN` | 이 저장소만 허용한 fine-grained PAT. Contents와 Pull requests 읽기·쓰기, 보호 우회 금지 |

## Issue 승인과 복구

- [작성 기준](ai-automation-issues.md)에 맞게 완료 조건과 검증 방법을 적습니다. 첫 실험은 작은 Issue에 `ai:manual-merge`와 `preview`를 먼저 추가한 뒤 쓰기 권한자가 `ai:develop`을 붙입니다. Codex 개발·Claude 리뷰가 시작됩니다. `ai:develop:claude`만 승인하면 역할이 바뀌며 둘 다 있으면 Codex 개발이 우선합니다.
- **개발 라벨은 독립 리뷰와 CI 통과 후 dev 자동 머지와 Issue 종료까지 승인합니다.** 작업 브랜치는 `ai/issue-<번호>`입니다. `main` 승격과 배포는 별도 승인 대상입니다.
- 같은 저장소의 AI PR에서는 매 HEAD마다 웹 화면을 빌드해 `diffs-web-preview` ZIP을 7일간 제공합니다. 공개 저장소의 산출물이므로 다른 사용자도 다운로드할 수 있습니다. Issue에 `preview`를 붙였다면 게시된 최신 링크로, 그 외에는 Actions 실행 화면에서 ZIP을 받아 빈 폴더에 풀고 그 폴더에서 `python3 -m http.server 5173 --bind 127.0.0.1`을 실행합니다. 브라우저에서 로컬 5173 포트로 접속해 합성 파일로 확인합니다. Tauri 실행 파일은 포함하지 않습니다.
- 확인한 뒤 쓰기 권한자가 Issue에서 `preview`를 제거합니다. HEAD나 산출물이 바뀌면 새 링크를 다시 확인합니다. `ai:manual-merge`는 독립적으로 유지되며 담당자가 직접 머지하거나 라벨을 제거해 자동 머지를 재개합니다.
- 긴급 중단은 `ai:stop`입니다. 원인과 누적 사용량을 확인한 뒤 중단 라벨을 제거하고 수동 실행에서 `issue`와 `resume=true`를 지정합니다. 서명된 상태가 없으면 기존 작업과 중복 여부를 확인한 뒤 권한자가 개발 라벨을 다시 부여합니다.
- `ai:sequential`은 상위에만 붙이고 직접 하위마다 개별 승인합니다. 상위는 전체 요구사항을 사람이 확인하고 닫습니다.

### 대기 실행이 교체된 경우

GitHub는 같은 동시성 그룹에서 대기 중인 실행을 새 요청으로 교체할 수 있습니다. 머지는 기본 브랜치별로 직렬 처리합니다. `complete`가 취소되어도 서명된 `waiting_merge` 상태가 남으면 [엔진의 대조 단계](https://github.com/han41858/ai-dev-workflows/blob/ac5c3373cd5a9a0abf8b99fd2d89e4631f33fd0472cb7410737cd6a2d6f5ffb5/src/reconcile.ts#L68-L140)가 개발 라벨과 PR의 브랜치·HEAD를 확인하고 대기 시각 순으로 재실행을 요청합니다. 실행 중이거나 최근 3분 내 시작한 작업은 건너뜁니다.

매시 17분·47분의 대조 결과를 확인하거나 기본 브랜치에서 **AI 후속 작업 대조**를 수동 실행합니다. 첫 승인 실행이 서명 전에 취소됐다면 자동 재시도하지 않습니다. 실행 요약에서 해당 Issue를 찾아 기존 작업과 사용량을 확인하고 개발 라벨을 다시 부여합니다. 중단·수동 보류 또는 재시도 한도 도달 시에는 먼저 원인을 확인합니다.

## 워크플로 연결과 검증

| 파일 | 워크플로 | Job과 실행 조건 |
| --- | --- | --- |
| `ai-development.yml` | AI 자동 개발 | 이슈 #번호별 개발 및 독립 리뷰 → 기준 확인 및 머지. 개발 라벨 추가, 보류 해제 또는 수동 재개 |
| `ai-reconcile.yml` | AI 후속 작업 대조 | 누락된 실행 찾기. 매시 17분·47분과 수동 실행 |
| `ai-compatibility.yml` | AI 개발 설정 검사 | 자동 개발 호환성. PR, 매주 월요일 UTC 03시 23분과 수동 실행 |

모든 호출부는 같은 엔진 커밋에 고정합니다. 업데이트 시 검토한 엔진에서 `npm ci --ignore-scripts` 후 `node scripts/adopt.ts /path/to/diffs`와 `node scripts/adopt.ts /path/to/diffs --check`를 실행합니다. Diffs에서는 `npm ci` 후 `node tests/ci.mjs`와 `node --test tests/*.test.mjs`를 실행합니다.

편집은 앱 소스와 테스트, README와 개발 명세로 제한합니다. 워크플로, 정책·검증 파일, 의존성, Tauri 권한과 빌드 설정은 별도 PR로 검토합니다. 게시 전 네트워크가 차단된 Node 24 컨테이너에서 허용된 확장자의 UTF-8 텍스트에 누락된 마지막 줄바꿈만 추가하고 폴더 트리 회귀 테스트를 실행합니다. 필수 검사에서 `npm run format:check`와 `src-tauri`의 `cargo fmt --all --check`로 포맷 위반을 차단합니다. 전체 웹 빌드·브라우저 테스트·Rust 테스트·macOS 컴파일 검사는 PR CI가 담당합니다.

### 필수 포맷 검사 실패 시

격리 이미지에는 Prettier와 rustfmt가 없습니다. UI는 브라우저 테스트와 대상 PR의 ZIP 업로드 후, Rust는 테스트와 macOS 컴파일 후에 포맷을 검사합니다. 포맷만 실패해도 필수 검사는 실패합니다. Actions에서 앞 단계의 결과와 업로드된 ZIP을 확인할 수 있습니다.

고정된 [엔진의 CI 판정](https://github.com/han41858/ai-dev-workflows/blob/ac5c3373cd5a9a0abf8b99fd2d89e4631f33fd0472cb7410737cd6a2d6f5ffb5/src/pipeline.ts#L63-L82)은 실패를 `ci_failed`로 기록합니다. 모델에 CI 로그를 보내거나 자동 보완을 반복하지 않습니다. 같은 HEAD를 재개해도 포맷은 바뀌지 않습니다.

1. Actions의 **Prettier 수정 내용 출력** 또는 **rustfmt 검사**에서 차이를 확인합니다. Prettier는 실패한 러너의 작업 복사본에서만 수정 내용을 만듭니다.
2. 코드 수정이 필요하면 Issue에 `ai:stop`을 붙이고 사람이 인계받습니다. PR 브랜치에서 `npm ci`, `npm run format`, `cargo fmt --manifest-path src-tauri/Cargo.toml --all`을 실행하고 `git diff`로 범위를 확인합니다.
3. 수정한 HEAD는 기존 자동 리뷰의 승인 대상에서 벗어납니다. 새 커밋을 직접 검토하고 두 필수 검사를 확인한 뒤 수동으로 머지와 Issue 종료를 처리합니다.

## 실행 한도

요청·보완·재시도·처리 시간 상한은 설정의 `limits`에서 관리합니다. Issue 댓글과 실행 요약에서 현재 단계, 승인, 모델 사용량과 중단 사유를 확인합니다. 상태 서명을 수정하거나 예산을 초기화하지 않습니다. [복구 절차](https://github.com/han41858/ai-dev-workflows/blob/ac5c3373cd5a9a0abf8b99fd2d89e4631f33fd0472cb7410737cd6a2d6f5ffb5/docs/operations.md)를 따릅니다.
