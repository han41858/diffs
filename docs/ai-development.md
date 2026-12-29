# Diffs AI 자동 개발

[운영 기준](https://github.com/han41858/ai-native/blob/8cd0409ba0cb4e529312fe45eea3d3205c2ba666/docs/ai-automation.md)과 [엔진 도입 지침](https://github.com/han41858/ai-dev-workflows/blob/4197343c1bcbf1f5d4325cb85c2094bc55092b8dce77b2fd4a8f576a97c5b8a8/docs/adoption.md)을 바탕으로 [설정 v2](../.github/ai-development.json)를 사용합니다. 설정 파일의 `version: 2`는 정책 형식입니다. 자동 개발과 후속 대조는 v3만 사용합니다. 전환 검토 기준은 Diffs `dev` 커밋 `aa3619bb3124dcd0faf949427e4d1d5556e23186`입니다.

엔진 참고 문서는 [설정 필드](https://github.com/han41858/ai-dev-workflows/blob/4197343c1bcbf1f5d4325cb85c2094bc55092b8dce77b2fd4a8f576a97c5b8a8/docs/configuration.md), [운영 절차](https://github.com/han41858/ai-dev-workflows/blob/4197343c1bcbf1f5d4325cb85c2094bc55092b8dce77b2fd4a8f576a97c5b8a8/docs/operations.md), [장애 대응](https://github.com/han41858/ai-dev-workflows/blob/4197343c1bcbf1f5d4325cb85c2094bc55092b8dce77b2fd4a8f576a97c5b8a8/docs/troubleshooting.md), [버전 갱신과 복귀](https://github.com/han41858/ai-dev-workflows/blob/4197343c1bcbf1f5d4325cb85c2094bc55092b8dce77b2fd4a8f576a97c5b8a8/docs/updates.md)로 나뉩니다.

## 실행 전 관리자 설정

개발 라벨을 붙이기 전에 아래 설정을 확인합니다. 호환성 검사만으로 실제 보호 규칙을 확인할 수 없습니다. 최신 기준을 강제하는 룰셋이나 필수 Job 등록이 빠져도 PR 게시·독립 리뷰·CI는 진행될 수 있으며 자동 머지 직전에 `strict_checks`로 사람 확인을 요청합니다.

1. [dev 룰셋](../.github/rulesets/dev.json)과 기존 GitHub 룰셋을 대조해 삭제 방지, 강제 푸시 방지, PR 필수, 최신 기준 반영, [필수 검사 두 개](ci-release.md#필수-검사), squash 허용, 우회 대상 없음을 확인합니다. `gh api repos/han41858/diffs/rules/branches/dev`로 실제 규칙을 확인합니다. JSON 병합만으로 GitHub 설정이 바뀌지 않습니다.
2. Settings → Environments에서 `ai-development`를 만들고 Deployment branches and tags를 Selected branches and tags로 설정합니다. 브랜치 `dev` 하나만 허용하고 태그는 허용하지 않습니다. 아래 값은 이 환경에만 설정합니다. Actions에서 고정한 외부 Action과 Docker 사용을 허용합니다.
3. [공통 라벨 6개](ai-automation.md#공통-라벨-규격)와 자동 개발 호환성 검사 성공을 확인합니다. 모델에 Issue 제목·본문, 루트 지침, 허용 경로의 코드와 diff가 전달될 수 있으므로 비밀이나 개인정보가 포함된 작업은 승인하지 않습니다.

| 종류 | 이름 | 용도 |
| --- | --- | --- |
| 변수 | `AI_CODEX_MODEL`, `AI_CLAUDE_MODEL` | 도구와 구조화 응답을 지원하는 OpenAI 및 Anthropic 모델 ID |
| 비밀 | `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` | 개발과 독립 리뷰에 모두 필요 |
| 비밀 | `AI_STATE_KEY` | 저장소 전용 무작위 32바이트 이상을 인코딩한 서명 키. 진행 중 교체 금지 |
| 비밀 | `AI_GITHUB_TOKEN` | 이 저장소만 허용한 fine-grained PAT. Contents와 Pull requests 읽기·쓰기, 보호 우회 금지 |

개발·머지·머지 결과 확인 단계에서 `AI_GITHUB_TOKEN`을 사용합니다. v3 머지 단계에는 모델 키를 전달하지 않습니다. 후속 대조는 기본 토큰과 서명 키만 받고, 호환성 검사는 읽기 전용 기본 토큰만 받습니다. 후보 코드에는 이 자격 증명을 전달하지 않습니다.

## v3 전환

[공통 엔진 전환 절차](https://github.com/han41858/ai-dev-workflows/blob/4197343c1bcbf1f5d4325cb85c2094bc55092b8dce77b2fd4a8f576a97c5b8a8/docs/v3-transition.md)에 따라 개발·대조·호환성 워크플로를 같은 SHA로 함께 교체합니다. 신규 승인은 모두 v3로 실행하며 활성화 변수나 이슈 번호 목록은 필요 없습니다. 개발 라벨과 쓰기 권한 요건은 유지합니다.

1. 전환 전에 신규 승인을 멈춥니다. 실행 중인 작업과 대기열, 열린 개발 PR, PR 게시 전 중단 및 미확정 쓰기를 확인합니다. 기존 v2 작업은 이전 엔진에서 완료하거나 인계합니다. v3는 이전 실행 기록을 재개하거나 선행 완료 근거로 사용하지 않습니다. 기존 작업을 재실행하거나 기록을 삭제하지 않습니다.
2. 필수 검사와 호환성 검사 통과 후 머지합니다. `dev`에서 세 호출부의 SHA와 push로 시작한 후속 대조를 확인합니다. 첫 승인 이슈에서 개발·독립 리뷰, 머지, 머지 결과 대조와 이슈 종료를 확인합니다.
3. 문제가 생기면 신규 승인을 멈추고 미결 예약·실제 PR·사용량을 대조합니다. 진행 중인 v3 작업을 모두 정리한 뒤에만 이전 호출부 세 개와 고정 SHA, 해당 정책을 함께 복원합니다. 상태 댓글과 누적 사용량을 보존합니다.

## Issue 승인과 복구

- [작성 기준](ai-automation-issues.md)에 맞게 완료 조건과 검증 방법을 적습니다. 수동 머지를 요청한 경우에만 `ai:manual-merge`를 먼저 추가합니다. 쓰기 권한자가 `ai:develop`을 붙입니다. Codex 개발·Claude 리뷰가 시작됩니다. `ai:develop:claude`만 승인하면 역할이 바뀌며 둘 다 있으면 Codex 개발이 우선합니다.
- **개발 라벨은 독립 리뷰와 CI 통과 후 dev 자동 머지와 Issue 종료까지 승인합니다.** 작업 브랜치는 `ai/issue-<번호>`입니다. `main` 승격과 배포는 별도 승인 대상입니다.
- 기본값은 프리뷰 생략입니다. 앱 확인이 필요하면 개발 승인 전에 Issue에 `preview`(양쪽), `preview:windows`, `preview:macos` 중 하나를 붙입니다. 플랫폼을 지정하면 [프리뷰 요청 연결](../.github/workflows/preview-labels.yml)이 공통 보류 라벨 `preview`를 추가합니다. 이 라벨이 있는지 확인한 뒤 개발을 승인합니다. PR에만 요청하면 머지가 보류되지 않습니다.
- [빌드 대상과 보관 정책](ci-release.md#deployment와-프리뷰)에 따라 자동 개발 PR은 최신 HEAD의 `diffs-desktop-preview`를 7일간 공개합니다. Windows에서는 `Diffs-win-x64.exe`를 실행합니다. 이미지 읽기 지원 범위는 [개발 명세](development-spec.md)를 확인합니다. Apple Silicon Mac에서는 ZIP을 한 번 풀고 `Diffs-mac-arm64.dmg`를 열어 `Diffs.app`을 Applications로 드래그합니다. 일반 PR에서 macOS만 요청하면 DMG를 직접 받습니다. macOS 프리뷰는 번들 무결성 확인용 임시 서명을 사용합니다. Apple Developer ID 서명과 공증이 없어 Gatekeeper가 실행을 제한할 수 있습니다. 출처와 HEAD를 확인하고 합성 파일로 테스트합니다.
- 확인한 뒤 쓰기 권한자가 Issue에서 `preview`를 제거합니다. HEAD나 산출물이 바뀌면 새 링크를 다시 확인합니다. `ai:manual-merge`는 독립적으로 유지되며 담당자가 직접 머지하거나 라벨을 제거해 자동 머지를 재개합니다.
- 긴급 중단은 `ai:stop`입니다. 원인과 누적 사용량을 확인한 뒤 중단 라벨을 제거하고 수동 실행에서 `issue`와 `resume=true`를 지정합니다. 서명된 상태가 없으면 기존 작업과 중복 여부를 확인한 뒤 권한자가 개발 라벨을 다시 부여합니다.
- 하위 작업은 [실행 순서 판단](ai-automation-issues.md#하위-issue의-실행-순서-정하기)을 거쳐 각각 승인합니다. 병렬 또는 부분 의존 작업의 상위에는 `ai:sequential`을 붙이지 않습니다. 전체 순차 실행에만 상위에 이 라벨을 사용합니다. 통합 검증이 필요하면 처음부터 검증용 하위를 포함합니다.
- [AI 자동 개발](../.github/workflows/ai-development.yml)은 Issue별로 개발하고 머지 요청은 대상 브랜치별로 직렬화합니다. [후속 작업 대조](../.github/workflows/ai-reconcile.yml)는 선행 조건이 충족된 대기 작업을 재확인합니다. 대기 중인 Issue를 재개하려고 승인 라벨을 반복해서 붙이지 않습니다.

### 상위 이슈 자동 종료

[후속 대조](https://github.com/han41858/ai-dev-workflows/blob/4197343c1bcbf1f5d4325cb85c2094bc55092b8dce77b2fd4a8f576a97c5b8a8/docs/operations.md#외부-상위-이슈-검증)는 같은 저장소의 직속 하위가 하나 이상이고 모두 완료로 닫히면 상위를 다시 확인합니다. 상위에 개발 라벨이나 `ai:stop`이 있거나, 중첩·다른 저장소·불완전한 목록·계획 없음 종료가 있으면 보류합니다. 순차 작업은 승인 당시 순서도 일치해야 합니다.

- 엔진 기록이 있는 하위는 완료 증빙을 검증합니다. 기록 없는 일반 하위는 GitHub의 완료 종료로 집계합니다. 이 예외만으로 선행 조건을 충족하지는 않습니다.
- 전체 흐름을 사람이 확인해야 하면 검증용 하위를 열어 두고 확인 후 완료 처리합니다. 순차 작업에서는 첫 개발 승인 전에 등록합니다. 단순히 상위 본문에 체크리스트만 두면 자동 종료를 막을 수 없습니다.
- 종료 신호가 누락됐다면 **AI 후속 작업 대조**를 수동 실행해 요약을 확인합니다. 기존 `closeParent` 설정은 무시되므로 사용하지 않습니다.

### 선행 작업 확인

본문에 같은 저장소의 선행 작업을 한 줄에 하나씩 적습니다. 예시도 조건으로 읽으므로 실제 참조만 넣습니다. GitHub 차단 관계와 본문에서 인식한 조건, 순차 실행을 지정한 경우 하위 Issue 순서까지 모두 충족해야 합니다.

| Issue 본문의 한 줄 | 엔진 동작 |
| --- | --- |
| `선행 이슈: #12` 또는 `선행 PR: #4` | 선행 작업으로 등록하고 완료 여부를 확인합니다. |
| `- 선행 이슈: #12`, `## 선행 PR: #4`, `**선행 이슈: #12**` | 서식을 제거한 뒤 같은 조건으로 처리합니다. 인용과 체크박스도 지원하며 같은 참조는 한 번만 반영합니다. |
| `선행 이슈: 12` | 선언으로 인식하지만 번호 형식이 잘못되어 개발을 차단합니다. |

`## 선행 이슈`나 `## 선행 PR`을 쓰면 다음 제목까지 각 구간에 완전한 선언이 필요합니다. 빈 구간이나 `- #12`처럼 번호만 적은 줄이 있으면 다른 구간에 정상 선언이 있어도 `dependency_reference`로 중단합니다. 자기 참조나 완료 여부를 확인할 수 없는 선행 작업도 개발을 막습니다. 승인 전에 Issue 본문 원문과 GitHub 차단 관계를 대조해 빠진 조건이 없는지 확인합니다.

- 직접 지정한 PR은 머지 커밋이 현재 `dev` 이력에 있어야 합니다. PR #1~#3처럼 이전 기준인 `main`에 머지한 PR도 같은 조건으로 확인합니다. 새 작업은 계속 `dev`만 대상으로 합니다.
- 엔진 기록이 없는 선행 Issue는 GitHub에서 완료로 닫혀 있고 `ai:stop`이 없어야 합니다. 같은 저장소의 종료 PR과 머지 커밋이 현재 `dev` 이력에 있는지 확인합니다. 단순 언급이나 Issue만 닫은 경우는 인정하지 않습니다.

### 중단된 선행 Issue를 별도 PR로 완료하기

Diffs는 `dependencies.githubCompletion`을 사용합니다. 서명된 중단 상태가 `needs_human`, `failed`, `ci_failed` 중 하나이고 미확정 작업이나 엔진 머지 기록이 없을 때 아래 절차를 따릅니다. 서명이 손상됐거나 기록이 중복되면 사람 확인이 필요합니다.

[완료 증빙](https://github.com/han41858/ai-dev-workflows/blob/4197343c1bcbf1f5d4325cb85c2094bc55092b8dce77b2fd4a8f576a97c5b8a8/docs/v3-completion.md)을 확인할 때 서명이 없거나 손상된 구형 표식을 기록 없음으로 처리하지 않습니다. v3는 마지막 중단 사건을 기준으로 인계를 확인합니다. 이전 기록 수동 확인이 표시되면 선행 작업의 실제 PR과 이슈 종료를 확인합니다. 후속 작업은 대기를 유지합니다. 승인된 관계를 바꿔야 한다면 기존 작업을 중단하고 남은 범위와 선행 관계를 다시 승인받습니다.

1. 선행 Issue 제목·본문(체크박스 포함), 정책 설정과 순차 계획을 유지합니다. 진행 상황은 댓글로 남깁니다. 기존 엔진 PR이 있으면 변경을 확인하고 머지 없이 닫습니다.
2. 별도 브랜치에서 작업하고 PR 본문에 `Closes #번호`로 선행 Issue를 연결합니다. 검증과 머지 승인을 거쳐 `dev`에 머지합니다. 머지 시각은 서명된 중단 사건 시각보다 늦어야 합니다. 엔진 작업 브랜치나 해당 엔진 표식이 있는 PR은 대체할 수 없습니다.
3. 별도 PR을 머지한 뒤에는 선행 Issue의 자동 개발을 다시 실행하지 않습니다.
4. GitHub에서 완료 종료와 종료 PR 연결, `dev` 이력, 중단 라벨 해제 여부를 확인합니다. 후속 Issue 본문과 승인 라벨을 유지하면 후속 작업 대조가 조건을 다시 확인해 개발을 요청합니다. 계속 대기하면 `waiting_dependency` 댓글과 **AI 후속 작업 대조** 실행 요약에서 선행 번호와 사유를 확인합니다.

검증된 인계와 직접 머지는 선행 조건 및 상위 종료 판정에 사용할 수 있습니다. 원래 작업의 재개나 머지를 승인하지 않습니다.

### 머지 후 CI 연결 확인

머지 전에는 CI 실행에 PR 번호와 HEAD가 직접 연결돼 있어야 합니다. 머지 직후 CI 판정이 `unknown`이면 5초 간격으로 최대 3회 다시 확인합니다. 머지 후 GitHub가 연결 목록을 빈 배열로 반환하면 최종 HEAD에 연결된 PR이 해당 PR 한 건뿐인지 확인합니다. 저장소와 기준·작업 브랜치가 일치하고 PR 생성부터 머지 사이에 시작한 실행만 인정합니다. 최신 적격 실행의 해당 시도에서 필수 검사 두 개가 각각 한 번씩 성공해야 합니다. 실패나 누락을 과거 성공으로 대체하지 않습니다.

`needs_human · merge_ci`에서 멈추면 `gh api --paginate repos/han41858/diffs/commits/{HEAD}/pulls`로 연결된 PR 전체를 조회하고 Actions에서 최신 실행의 HEAD와 두 검사 결과를 확인합니다. 연결이 모호하면 후속 작업을 보류합니다. 직접 연결이 복구되거나 유일한 대상이 확인되고 검사 조건이 충족되면 해당 Issue를 수동 재개합니다.

### 수동 재개 입력

쓰기 권한자가 `dev`에서 **AI 자동 개발**을 실행할 때 `issue`와 `resume=true`를 지정합니다. 미확정 쓰기가 있으면 먼저 추가 입력 없이 재개해 대조합니다. 개발 메모와 함께 아래 세 요청 중 하나만 선택할 수 있습니다.

- `development_note`는 개발 모델에 이번 실행만 전달할 최대 2,000자의 메모입니다. 비밀이나 개인정보를 제외합니다.
- `manual_development_attempt`는 PR 게시 전 개발 한도를 소진한 경우 해당 실행 ID와 시도 번호를 지정해 이슈당 한 번 추가 개발을 요청합니다.
- `review_head`는 [중단 단계와 사유](#중단-단계와-사유)를 확인한 뒤 현재 PR의 전체 HEAD SHA로 Issue당 한 번만 요청합니다. 개발 실행 횟수(`attempts`)는 소진했지만 모델 요청 횟수(`requests`)가 남아 있고, 기준 커밋과 HEAD에 일치하는 서명된 검증 기록이 있는 미승인 후보여야 합니다. `needs_human` 상태의 `review_blocked` 또는 재검토 가능한 `budget_exhausted`에만 적용합니다.
- `manual_ci_attempt`는 [실패한 필수 CI의 추가 수정](#필수-포맷-검사-실패-시)에 사용합니다.
- v3에서 `operation_uncertain`이 발생하면 실제 요청 결과를 먼저 확인합니다. 쓰기 권한자가 미반영을 확인한 경우에만 `resume=true`와 `abandon_reservation`에 해당 64자리 예약 ID를 지정합니다. 다른 보완 입력과 섞지 않습니다. 머지 예약을 포기한 실행은 머지하지 않으며 별도 재개 시 ID를 비웁니다.
- 순차 작업은 승인 당시의 순서를 유지합니다. 변경으로 중단되면 원래 순서를 복원하고 선행 조건을 확인합니다. 순서 재확정 입력은 제공하지 않습니다.

### 필수 검사 완료와 후속 작업 대조

이슈별로 개발하고 `dev` 머지 요청만 직렬화합니다. [v3 실행](https://github.com/han41858/ai-dev-workflows/blob/4197343c1bcbf1f5d4325cb85c2094bc55092b8dce77b2fd4a8f576a97c5b8a8/docs/v3-execution.md)에서는 `complete`가 최신 HEAD와 승인·필수 검사를 다시 대조해 머지를 요청합니다. 차례를 반환한 뒤 `followup`에서 결과를 확인하고 필요한 기준 갱신과 재검증을 수행합니다. 새 HEAD에는 독립 리뷰와 새 CI가 필요합니다.

`dev`의 자동 개발 실행이 성공하거나 실패하면 `v3-reconcile`이 서명 기록과 실제 진행 상태를 대조합니다. 시간 예약은 없습니다. 이벤트 조건을 통과한 대조 Job만 `ai-reconcile` 그룹에 들어갑니다. 실행 중인 대조는 유지하고 대기 중인 요청은 최신 1건으로 교체합니다. 대기 실행이 취소됐으면 마지막 대조에서 대상 이슈의 후속 요청과 실제 실행 ID를 확인합니다.

Actions 로그의 `github_http`에서 단계별로 REST 요청 수(`rest.requests`)와 그중 304 응답 수(`rest.notModified`), GraphQL 요청 수(`graphql.requests`)와 관측 비용(`graphql.cost`)을 구분합니다. 비용이 `null`이면 미측정입니다. `quotas`에서 토큰 역할과 API 종류별 잔여량 및 초기화 시각을 확인합니다. `count`에 재시도와 페이지별 요청이 포함되므로 `retries`를 더하지 않습니다.

같은 저장소의 `ai/issue-*` PR에서 [필수 검사](ci-release.md#필수-검사)가 끝나면 `workflow_run`으로 기본 브랜치의 대조를 시작합니다. 실패하거나 취소된 검사도 대조를 시작할 수 있어 같은 PR에서 대조가 여러 번 실행될 수 있습니다. 완료 이벤트는 시작 신호로만 사용합니다. PR 코드를 체크아웃하거나 산출물을 실행하지 않습니다. 저장소 전체의 대기 작업마다 서명된 상태와 최신 PR·HEAD·CI를 다시 확인합니다. 사람 확인·중단·실패 상태는 검사 성공만으로 해제하지 않습니다.

이벤트가 누락되거나 실행 중·최근 요청으로 건너뛴 작업은 다음 대조에서 확인합니다. 일부 요청이 거부되면 다른 작업은 계속 처리하고 `dispatch_incomplete`로 실패합니다. 로그와 Job Summary에서 이슈 번호와 사유를 확인합니다.

최근 대조 결과를 확인하거나 기본 브랜치에서 **AI 후속 작업 대조**를 수동 실행합니다. 첫 승인 실행이 서명 전에 취소됐다면 자동 재시도하지 않습니다. 실행 요약에서 해당 Issue를 찾아 기존 작업과 사용량을 확인하고 개발 라벨을 다시 부여합니다. 중단·수동 보류 또는 재시도 한도 도달 시에는 먼저 원인을 확인합니다.

## 워크플로 연결과 검증

| 파일 | 워크플로 | Job과 실행 조건 |
| --- | --- | --- |
| `ai-development.yml` | AI 자동 개발 | 개발 및 독립 리뷰 → 기준 확인 및 머지 → 머지 결과 대조 및 기준 갱신. 개발 라벨 추가, 보류 해제 또는 수동 재개 |
| `ai-reconcile.yml` | AI 후속 작업 대조 | 누락된 실행 찾기. 자동 개발 PR 필수 검사 완료, 기본 브랜치의 자동 개발 성공·실패, 이슈 변경, PR 머지와 수동 실행 |
| `ai-compatibility.yml` | AI 개발 설정 검사 | 자동 개발 호환성. PR과 수동 실행 |

### 엔진 갱신과 적용 확인

모든 호출부는 같은 엔진 커밋에 고정합니다. 정책을 갱신하기 전 신규 승인을 멈추고 진행 중인 작업을 완료하거나 인계합니다. 이전 정책 해시의 진행 상태를 새 정책으로 재개할 수 없습니다. 진행 중인 실행은 원래 SHA로 마칩니다. 복귀 시 세 호출부와 변경한 정책을 함께 복원하고 상태·서명 키·카운터를 보존합니다. 이전 실행의 재시도로 새 SHA를 검증하지 않습니다. 설치기는 구형 호출부를 자동 변환하지 않습니다. 구형 양식은 별도 사본에서 최신 템플릿과 대조해 기본 브랜치·필수 검사·권한을 맞춥니다. 업데이트 시 검토한 엔진에서 `npm ci --ignore-scripts` 후 `node scripts/adopt.ts /path/to/diffs`와 `node scripts/adopt.ts /path/to/diffs --check`를 실행합니다. Diffs에서는 `npm ci` 후 `node tests/ci.mjs`와 `node --test tests/*.test.mjs`를 실행합니다.

갱신 후 처음 승인된 자동 개발 PR에서 다음 두 가지를 확인합니다. 이전 실행을 재실행하면 원래 커밋의 워크플로를 사용하므로 새 버전의 검증 근거로 쓰지 않습니다.

1. 필수 검사 완료 후 **AI 후속 작업 대조**의 로그와 요약을 확인합니다. 후속 요청 대상이면 해당 이슈의 **AI 자동 개발** 실행이 실제로 생성됐는지 실행 ID로 대조합니다. 실행 중이거나 최근 요청으로 건너뛴 경우에는 다음 대조 결과를 확인합니다.
2. 자동 머지 후 실제 머지 커밋, 이슈의 완료 종료와 상태 댓글의 `completed`를 함께 확인합니다. `merge_ci`가 남으면 [머지 후 CI 연결 확인](#머지-후-ci-연결-확인)에 따라 조사합니다. 최초 판정이 `unknown`이었던 근거가 없으면 재조회 효과는 미확인으로 둡니다.

### 편집과 독립 리뷰

- `src/`, `src-tauri/src/` 아래에서 허용하는 확장자는 `.ts`, `.tsx`, `.css`, `.rs`, `.md`입니다. 문서는 별도로 `README.md`와 `docs/development-spec.md`를 허용합니다. 숨김 경로, 도구 설정 패턴, 250자를 넘는 경로는 제외합니다.
- `src-tauri/tests/` 바로 아래에는 Rust 테스트를 추가할 수 있습니다. `tests/`에서는 [정책의 `edits.extraFiles`](../.github/ai-development.json)에 열거한 기존 기능별 시나리오만 수정합니다. 새 파일과 삭제·이름 변경은 차단합니다.
- 보호 파일 중 `tests/tree.test.mjs`만 독립 리뷰 모델이 후보 HEAD에서 요청해 읽을 수 있습니다. 개발 모델의 직접 조회와 두 모델의 편집은 차단합니다.

워크플로, 정책·검증 파일, 의존성, Tauri 권한과 빌드 설정은 별도 PR로 검토합니다. 게시 전 네트워크가 차단된 Node 24 컨테이너에서 변경된 `src/`의 TypeScript·TSX·CSS와 허용된 테스트 모듈에 [후보 포맷 스크립트](../.github/scripts/format-candidate.mjs)로 Prettier를 적용합니다. 변경된 Rust 소스와 테스트는 격리 이미지의 rustfmt로 교정합니다. README와 개발 명세에는 누락된 마지막 줄바꿈만 추가합니다. 공통 엔진은 변경 범위를 다시 확인하고 모든 `tests/*.mjs` 구문 검사와 외부 의존성이 필요 없는 트리·경로 분류·초안·문서·프리뷰 단위 검사를 실행합니다. 이어서 웹 빌드와 Chromium 전체 브라우저 검사를 통과한 후보를 커밋합니다. 필수 검사에서 `npm run format:check`와 `src-tauri`의 `cargo fmt --all --check`로 포맷 위반을 차단합니다. PR CI에서는 기존 경로 분류에 따라 웹 빌드와 브라우저 검사를 다시 실행하고 Windows·macOS Rust 테스트와 macOS 컴파일을 검증합니다.

새 단위 테스트는 `unit` 명령에 추가합니다. 설치된 npm 패키지가 필요하면 [CI 정책 검사](../tests/ci.mjs)의 `installedOnly`에 의존성을 명시합니다. CI는 `tests/`와 `.github/scripts/` 바로 아래의 `*.test.mjs`가 두 목록 중 한 곳에만 있는지 확인합니다.

`node --check`는 각 파일의 구문만 검사합니다. 후속 `browser` 단계가 TypeScript 타입 검사, Vite 빌드와 브라우저 테스트 실행을 통해 모듈 연결 오류와 화면 회귀를 검사합니다. 시나리오를 옮기면 로컬에서 전체 브라우저 검사를 실행하고 PR CI에서도 확인합니다.

### 브라우저 시나리오와 격리 이미지

`npm run test:browser`는 [실행기](../tests/browser.mjs)에서 전체 검사를 같은 순서로 실행합니다. 기능 변경 시 아래 모듈을 먼저 확인합니다. 실행기와 [공통 도우미](../tests/browser-helpers.mjs), 네이티브 드롭 모의 코드는 자동 편집 범위 밖입니다. 새 모듈을 도입할 때는 실행 연결과 편집 목록, CI 경로 분류, 회귀 검사를 함께 검토합니다.

| 기능 | `tests/`의 시나리오 |
| --- | --- |
| 최근 항목과 경로 변경, 네이티브 쌍 드롭 | `folder-path.mjs`, `drop-pairs.mjs` |
| 폴더 새로 고침, 필터와 정렬, 단축키 | `folder-refresh.mjs`, `folder-filter.mjs`, `shortcuts.mjs` |
| 가상 목록·아이콘·행 렌더링, 정밀 판정 | `folder-rows.mjs`, `precision.mjs` |
| 폴더에서 상세 보기로 이동하는 통합 흐름, 이미지, 텍스트 | `folder.mjs`, `image.mjs`, `text.mjs` |
| 파일 작업과 전송 | `copy.mjs` |

### Rust 후보 포맷 검증

[검증 이미지](../.github/check-image/Dockerfile)의 `format` 대상은 Node 24와 Rust 1.100.1 배포판의 rustfmt를 포함합니다. 빌드할 때 공식 배포 파일의 SHA-256을 검증합니다. 운영용 `browser` 대상은 이 단계를 상속해 Chromium과 앱 의존성을 추가합니다. 저장소 루트에서 Linux x64로 빌드하고, 필수 CI가 쓰는 Rust stable과 출력이 일치하는지 확인합니다.

```sh
docker build --target format -f .github/check-image/Dockerfile -t diffs-format:local .
git archive HEAD | docker run --rm -i --network none --read-only --cap-drop=ALL \
  --security-opt=no-new-privileges --tmpfs /tmp:rw,nosuid,nodev -w /tmp \
  diffs-format:local sh -ec '
    mkdir candidate && cd candidate && tar xf -
    printf "mod untouched;pub async fn f(){}" > src-tauri/src/example.rs
    printf "fn other(){}" > src-tauri/src/untouched.rs
    node .github/scripts/format-candidate.mjs --rustfmt src-tauri/src/example.rs
    grep -Fx "pub async fn f() {}" src-tauri/src/example.rs
    grep -Fx "fn other(){}" src-tauri/src/untouched.rs'
```

포매터는 전달된 Rust 파일만 표준 입력으로 처리합니다. 구문 오류나 도구 누락 시 게시 전에 실패합니다. 검사 이미지를 교체할 때는 다음 순서를 따릅니다.

1. 승인된 이미지 게시 후 레지스트리에서 익명으로 내려받을 수 있는 다이제스트를 확인합니다. 로컬 이미지 ID는 사용하지 않습니다.
2. 신규 승인을 멈추고 진행·대기 중인 이슈를 완료하거나 인계합니다. 이전 정책 해시로 승인된 이슈를 새 정책으로 재개할 수 없습니다.
3. 정책 PR에서 `.github/ai-development.json`의 `image`를 검증한 다이제스트로 고정합니다. `format.command`의 `--rustfmt`와 `checks`의 브라우저 검사를 유지합니다. 처음 실패한 후보의 수정 파일 목록으로 포맷 후 `cargo fmt --manifest-path src-tauri/Cargo.toml --all --check`를 확인합니다. CI 도구 버전이 변경되면 동일한 검사를 반복합니다.
4. 전환 후 첫 Rust PR에서 포맷과 검사 결과를 확인합니다. 원복 시에도 진행 이슈를 정리한 후 이전 이미지와 호환되는 검사 목록 및 `tests/ci.mjs`를 함께 복원합니다.

### 브라우저 검사 이미지

자동 개발은 공개 GHCR 패키지 `ghcr.io/han41858/diffs/format`에 게시한 `browser` 대상의 다이제스트를 사용합니다. 같은 이미지로 포맷, 구문, 단위, 브라우저 검사를 차례로 실행합니다. 신뢰하는 커밋에서 Linux x64 Docker로 아래 명령을 실행합니다. 빌드는 네트워크를 사용하며 두 패키지 명세만 이미지에 복사합니다. 검사는 원본을 읽기 전용으로 마운트하고 임시 복사본에서 실행합니다.

```sh
docker build --target browser -f .github/check-image/Dockerfile -t diffs-check:local .
candidate=$(mktemp -d)
git archive HEAD | tar -x -C "$candidate"
docker run --rm --network none --read-only --cap-drop=ALL \
  --security-opt=no-new-privileges --pids-limit 384 --cpus 2 --memory 3g \
  --user "$(id -u):$(id -g)" --tmpfs /tmp:rw,nosuid,nodev,size=1g \
  -e HOME=/tmp -e CI=true -v "$candidate:/candidate:ro" -w /candidate \
  --entrypoint /bin/sh diffs-check:local -ec \
  'cp -R . /tmp/project && cd /tmp/project && sh .github/scripts/check-browser.sh'
```

[브라우저 검사 스크립트](../.github/scripts/check-browser.sh)는 `package.json`과 `package-lock.json`이 이미지와 일치할 때만 미리 설치한 의존성을 연결합니다. 컨테이너 안에서 로컬 서버를 시작해 `npm run test:browser`를 실행합니다. 이 단계의 제한 시간은 빌드를 포함해 900초입니다. 후보 검사에 실패하면 엔진이 같은 단계로 기준 커밋도 검사합니다. 기준까지 실패하면 `baseline_failed`로 멈추므로 이미지와 기준 커밋의 호환성을 먼저 확인합니다.

패키지 명세 또는 Chromium을 바꿀 때는 새 이미지로 위 검사를 통과한 뒤 승인된 태그로 게시합니다. 패키지 명세 변경은 정책의 다이제스트 변경과 같은 PR에 포함합니다. 이전 태그를 덮어쓰지 않습니다. 실제 Windows·macOS의 네이티브 동작은 이 검사에서 확인할 수 없습니다.

### 개선 효과 확인

정책 적용 후 새로 생성된 같은 저장소의 `ai/issue-번호` → `dev` PR을 생성 순서로 10건 확인합니다. 수동 인계 PR은 별도 집계합니다. 각 PR의 커밋과 CI 실행을 대조하고 취소·생략된 실행을 제외한 첫 필수 검사 결과를 집계합니다. 재실행은 첫 시도를 덮어쓰지 않습니다. 실행 기록이 없거나 진행 중이면 미확인으로 두고 확인된 분모를 표시합니다. 목표는 10건 중 8건 이상 첫 검사 통과입니다.

브라우저·포맷·기준 충돌 등 실패 지점과 수동 재개 횟수도 기록합니다. 개발 한도와 파일 분리의 효과를 구분하기 위해 `budget_exhausted`(예산 소진), `base_moved`(기준 변경), `base_conflict`(병합 충돌)로 중단된 횟수를 각각 집계합니다. 같은 실행 ID와 시도 번호에서 반복 보고된 같은 사유는 한 번만 셉니다. [사용량 기준](ai-automation-usage.md)에 따라 이슈별 요청 수와 관측 범위를 함께 비교합니다. 한도 소진으로 PR까지 도달하지 못한 이슈는 첫 검사 통과율과 별도로 확인합니다.

### 독립 리뷰 결과

[Diffs 리뷰 등급](../AGENTS.md#리뷰와-검증-결과-표시)에 따라 [공통 엔진](https://github.com/han41858/ai-dev-workflows/blob/4197343c1bcbf1f5d4325cb85c2094bc55092b8dce77b2fd4a8f576a97c5b8a8/docs/operations.md#독립-리뷰-결과)이 PR 봇 댓글 한 건과 Actions 실행 요약에 최신 판정과 근거를 표시합니다. 댓글에는 이전 리뷰 요약을 최대 3건까지 접어 둡니다. 이전 엔진이 저장하지 않은 결과는 소급해 작성하지 않습니다.

- 🔴 머지 차단만 자동 보완과 반복 판정에 사용합니다. 🟠 운영 차단이 함께 있거나 단독으로 남으면 ⚪ 판단 보류로 사람에게 넘깁니다. 근거가 부족해도 보류합니다.
- 🟡 개선 권고와 🔵 선택적 제안만 있다면 머지를 권고할 수 있습니다. 표시용 댓글은 승인 근거가 아니며 실제 머지에는 기존 승인 정책과 필수 검사를 적용합니다.
- 리뷰어는 차단 사항부터 최대 6건을 제출합니다. 차단 사항만 6건을 넘으면 판정을 보류합니다. 승인·수정 요청에서는 요약에 생략 건수를 적습니다. 응답 자체가 6건을 넘으면 일부만 채택하거나 재교정하지 않고 `review_blocked`로 사람에게 넘깁니다.
- 기준 커밋과 HEAD가 일치하는 게시 전 격리 검사와 이번 실행에서 확인한 필수 CI를 구분합니다. CI 진행 중은 🟡 부분 검증, 취소·조회 근거 부족은 ⚪ 미확인입니다.

첫 적용 때 Draft PR에 봇 댓글이 생기고 필수 CI 확인 후 같은 댓글이 갱신되는지 확인합니다. 실행 요약에만 보이면 게시 경고와 `GITHUB_TOKEN`의 실제 권한(`issues: write`, `pull-requests: read`)을 확인합니다.

승인·수정 요청에서는 공개 PR 댓글과 실행 요약, 이슈 댓글의 서명 상태에 리뷰 요약과 지적이 남습니다. 인증정보로 보이는 항목은 가려지지만 모든 비밀이나 개인정보를 탐지할 수 없습니다. `reviewReadOnly`의 `tests/tree.test.mjs`에는 합성 데이터만 사용하고 비공개 자료를 포함한 파일을 추가하지 않습니다.

판단을 보류하면 모델의 요약과 지적 원문을 Issue 댓글과 서명 상태, PR 리뷰와 이력, Actions 실행 요약에 싣지 않습니다. 고정 사유와 지적 등급, 검증 상태를 표시합니다. 편집 허용 경로가 공개 검사를 통과하고 현재 후보 HEAD의 텍스트 파일에서 해당 줄을 확인한 경우에만 위치를 표시합니다. 위치는 검토 단서입니다. 기존 서명 기록은 검증 후 읽으며 과거 댓글이나 실행 기록은 삭제하지 않습니다.

### 오프라인 Prettier 갱신

격리 환경에서는 네트워크와 설치 스크립트를 사용하지 않습니다. `.github/vendor/prettier.tgz`는 라이선스와 고지를 포함한 npm 원본입니다. 실행 전 `package-lock.json`의 SHA-512와 대조하고 임시 폴더에서 버전을 확인한 뒤 저장소의 `prettier.config.mjs`를 적용합니다.

Prettier를 변경할 때는 잠금 파일과 함께 패키지를 갱신합니다. 잠금 파일의 다운로드 주소가 공식 npm 레지스트리인지 검토한 뒤 저장소 루트에서 실행합니다.

```sh
url=$(node -p "require('./package-lock.json').packages['node_modules/prettier'].resolved")
curl --fail --location "$url" --output .github/vendor/prettier.tgz
npm ci
node --test tests/format-candidate.test.mjs
npm run format:check
```

### 필수 포맷 검사 실패 시

격리 환경에서 Prettier를 불러오거나 포맷하는 데 실패하면 게시 전에 중단합니다. rustfmt도 게시 전 변경된 Rust 파일에 적용하고 CI에서 전체 크레이트를 다시 검사합니다. UI는 npm 의존성 설치 직후 Prettier를 실행하고 Rust는 의존성 다운로드 전에 rustfmt를 실행합니다. 포맷 오류가 발생한 Job에서는 이후 빌드와 테스트를 생략합니다. 포맷만 실패해도 필수 검사는 실패하고 프리뷰 빌드는 생략합니다.

v3는 [판정 규칙](https://github.com/han41858/ai-dev-workflows/blob/4197343c1bcbf1f5d4325cb85c2094bc55092b8dce77b2fd4a8f576a97c5b8a8/docs/v3-decision.md)에 따라 기준 변경과 보류 상태를 먼저 확인합니다. 실패한 검사와 현재 HEAD, 최신 기준이 일치할 때만 해당 실패에 대한 보완을 요청합니다.

1. Actions의 **Prettier 수정 내용 출력** 또는 **rustfmt 검사**에서 차이를 확인합니다. Prettier는 실패한 러너의 작업 복사본에서만 수정 내용을 만듭니다.
2. 현재 HEAD의 최신 실패 실행 ID와 시도를 `manual_ci_attempt=123456/2` 형식으로 지정하면 기준이 최신이고 요청 한도가 남아 있을 때 Issue당 한 번 추가 수정을 요청할 수 있습니다. 모델은 실패한 Job과 단계 이름을 받습니다. `development_note`에 민감 정보를 뺀 수정 요약을 적습니다. 실패 Job이 없으면 메모가 필수입니다. 새 HEAD는 격리 검사와 독립 리뷰, CI를 다시 거칩니다.
3. 직접 수정해야 하면 Issue에 `ai:stop`을 붙이고 사람이 인계받습니다. PR 브랜치에서 `npm ci`, `npm run format`, `cargo fmt --manifest-path src-tauri/Cargo.toml --all`을 실행하고 `git diff`로 범위를 확인합니다.
4. 사람이 수정한 HEAD는 기존 자동 리뷰의 승인 대상에서 벗어납니다. 새 커밋을 직접 검토하고 두 필수 검사를 확인한 뒤 수동으로 머지와 Issue 종료를 처리합니다.

## 중단 단계와 사유

Issue 상태 댓글과 Actions 실행 요약에서 PR 번호와 HEAD를 먼저 대조합니다. 같은 `needs_human`이라도 아래와 같이 구분합니다.

- `developer_blocked`·`review_blocked`는 개발자나 리뷰어가 사람의 확인을 요청한 경우입니다. 모델이 요청한 경우 `reasonDetailCode`에 따라 엔진의 고정 문구만 공개합니다. 분류가 없거나 알 수 없으면 추가 호출 없이 `human_decision`을 사용합니다. 세부 분류는 승인·재개·머지 판단에 쓰지 않습니다. 필요한 결정은 [수동 재개 입력](#수동-재개-입력)의 `development_note`로 전달합니다.
- 마지막 개발 호출까지 `in_progress`이면 `budget_exhausted`입니다. 최초 개발(`development`), 리뷰 지적 보완(`revision`), CI 실패 보완(`ci_repair`), 게시 전 검사(`validation`)에서 한도를 소진했다면 `review_head`로 이전 HEAD를 재검토할 수 없습니다. 게시되지 않은 수정이 있는지 확인하고 남은 실행 한도와 작업 범위를 점검합니다.
- 독립 리뷰(`review`)에서 보완 한도를 소진했다면 `review_head`의 다른 조건을 모두 충족할 때만 추가 리뷰를 요청할 수 있습니다.

## 실행 한도

개발 요청에는 요약 최대 1,200자(UTF-16 코드 단위)와 편집 항목 최대 40개(`limits.edits`)를 안내합니다. 같은 파일의 편집도 항목마다 셉니다. 상한을 넘으면 교정 요청에 해당 제출량과 상한을 함께 표시합니다.

모델 요청 한 건의 입력 상한은 900,000바이트이며 응답 한 건의 출력 상한은 32,000토큰입니다. 요청당 제한 시간은 900초입니다. `output_limit`으로 중단되면 마지막 응답의 출력 토큰 수와 작업 범위를 확인합니다.

v3는 남은 요청에서 독립 리뷰 1회를 확보합니다. 이슈당 요청은 최대 55회이며 개발 20턴과 리뷰 10턴 한도를 함께 적용합니다. 사용량 응답이 누락돼도 요청 횟수와 입출력 상한은 유지합니다.

요청·보완·재시도·처리 시간 상한은 설정의 `limits`에서 관리합니다. 사람 확인이나 중단으로 끝난 실행도 성공으로 표시될 수 있습니다. 로그의 `automation_halt`에서 단계와 사유 코드, 입력 한도(바이트) 또는 출력 한도(토큰)를 확인합니다. Issue 댓글과 실행 요약에서 현재 단계, 승인, 모델 사용량과 중단 사유를 확인합니다. 상태 서명을 수정하거나 예산을 초기화하지 않습니다. [복구 절차](https://github.com/han41858/ai-dev-workflows/blob/4197343c1bcbf1f5d4325cb85c2094bc55092b8dce77b2fd4a8f576a97c5b8a8/docs/troubleshooting.md)를 따릅니다.

GitHub REST 조회에서 응답을 받기 전 연결이 끊기거나 시간 초과가 발생하면 본문 없는 GET에 한해 새 연결로 한 번 재시도합니다. 두 시도는 30초를 공유합니다. 취소된 요청, HTTP 오류 응답, GraphQL 및 쓰기 요청에는 적용하지 않습니다. 첫 요청과 재시도 모두 `User-Agent: ai-dev-workflows`를 사용합니다. 장애가 발생하면 `github_request` 로그에서 경과 시간(`elapsedMs`), 재시도 횟수와 재시도 응답 코드(`httpStatus`)를 확인합니다.
