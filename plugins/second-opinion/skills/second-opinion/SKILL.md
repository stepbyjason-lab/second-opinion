---
name: second-opinion
description: >
  외부 AI(Codex/GPT, Antigravity/Gemini, Claude, Grok, Devin)를 일상어로 부려 쓰는 어댑터 — 점검·리뷰·의견,
  작업 오프로드, 이미지 생성 같은 벤더 능력까지. 트리거 — "코덱스로 점검받고 싶어",
  "코덱스한테 물어봐/시켜줘", "이거 코덱스 의견 들어봐", "안티그래비티로 봐줘",
  "제미나이한테 검토시켜/만들어달라고 해줘", "그록으로 봐줘", "그록한테 시켜줘", "데빈으로 봐줘",
  "다른 AI 시각으로 봐줘", "교차 검증해줘",
  "이건 외부 AI로 처리해줘", "클로드 사용량 아끼게 외부로 돌려줘", "second opinion",
  "ask codex", "ask gemini/antigravity", "ask grok", "ask devin", "have codex make it". 코드 리뷰·설계 점검·
  아이디어 검증·글 검토·번역·생성 과업 등 용도 불문. 대상 벤더를 안 정했으면 성격에 맞게
  제안한다.
---

# second-opinion — 외부 AI 어댑터

**버전 0.9.32** — 소비자 호환 기준. 능력: 의견·오프로드·이미지 생성·멀티모달(이미지·오디오·영상) 입력·실행 영수증·기계적 라우팅(디스패처). SuperGrok 구독 CLI `grok`과 Devin CLI `devin`. (정본 버전은 `plugin.json`.)

이 스킬은 **호출자를 막지 않는다** — 중개(relay)만 한다. 디스패처는 지원하지 않는 인자·조합을 실행 전에 거절하지만, 호출자의 다른 경로를 차단하지는 않는다. "Claude가 디스패처를 반드시 거치게" 강제하는 것은 **부르는 쪽(caller)의 책임**이다 → [references/enforcement.md](references/enforcement.md).

## 설치 경로 확인

- 호스트가 제공한 available-skills 카탈로그의 root alias와 상대 경로를 **그대로 결합한 경로**가 정본이다. marketplace/plugin 이름이 캐시 경로에서 반복되어도 정상 구조일 수 있으므로, 경로를 추측해 한 단계를 제거하거나 버전 경로를 재구성하지 않는다.
- 카탈로그 경로는 먼저 `Test-Path -LiteralPath`·`Get-Item -LiteralPath` 또는 직접 읽기로 확인한다. Windows PowerShell 5.1에서는 `rg --files ... | rg '...$'`가 CRLF 때문에 빈 결과를 낼 수 있으므로 부재 판정에 쓰지 않는다. 탐색이 필요하면 `rg --files <root> -g 'SKILL.md' -g 'dispatch.mjs'`처럼 한 프로세스에서 glob을 적용하거나 `Select-String`을 사용한다.
- 정본 경로의 직접 확인이 실패했을 때만 스킬을 읽을 수 없다고 보고한다. 검색 결과가 비었다는 이유만으로 설치 누락이나 카탈로그 오류라고 단정하지 않는다.

Claude Code 안에서 **다른 벤더의 AI**를 일상어로 부려 쓴다. Codex Desktop 등
비-Claude 호스트에서도 동작한다 — 호스트별 상세·정확한 호출법은 아래 fast-path의
벤더별 어댑터 참고를 볼 것. 쓰임은 세 축:

1. **의견** — 산출물을 다른 벤더의 눈으로 점검. 같은 벤더로 관점을 늘리는 것과 벤더를
   바꾸는 것은 다른 축이다.
2. **용량** — 사용자가 원할 때 작업을 외부 벤더 quota로 오프로드. **언제 돌릴지는
   사용자/호출자가 정한다** — 이 스킬은 채널만 제공하고 작업을 어느 벤더로 돌릴지 스스로 정하지 않는다. (`--vendor`를 생략하면 디스패처가 모델 이름으로 벤더를 고르는 기계적 라우팅은 있다. 아래 「벤더 선택」은 호출자가 벤더를 안 정했을 때의 제안이다.)
3. **능력** — 벤더 고유 기능 사용. 이미지 생성 · 이미지/오디오/영상 분석 입력 · 대용량 파일 입력을
   지원한다.

## 실행 모드 — 호출자가 명시할 때만

dispatcher는 실행 목적을 추측하지 않는다. `--mode`를 생략하면 기존 `default` 호출이며,
plan/review 권한을 자동 적용하지 않는다. **`--mode`가 받는 값은 `plan`과 `review` 둘뿐이다** —
`--mode default`는 생략과 같은 뜻으로 읽히지 않고 거절된다. 전권 호출은 플래그를 빼는 것이다.

| 호출 | 의미 | provider translation |
|---|---|---|
| mode 생략 | 기존 범용 호출 | plan/review 제한을 붙이지 않는다 — AGY는 `--dangerously-skip-permissions`, Codex는 `exec -c approval_policy="never"`(호스트 격리 플래그를 줬으면 그 인자, 이미지 생성이면 `-s workspace-write`가 더해진다); Claude는 모든 기본 도구(`--file-edit-tools` 지정 시 파일 편집 도구 7종만; 기본 `--safe-mode` 격리); Devin은 bundled config와 `dangerous`로 승인 대기 없는 실행. 실제 호스트·호출자 격리 축이 하나도 걸리지 않은 mode 생략 호출은 stderr `[dispatch] 격리 없음`과 영수증 `isolationNotice: "격리 없음"`을 기록한다 |
| `--mode plan` | 같은 실제 project cwd를 전체 탐색하는 제한된 계획 | AGY native plan; Claude는 `Read,Glob,Grep` + git·시험 셸; Grok plan; Devin은 PreToolUse로 쓰기 차단(명령 실행은 허용); Codex는 호출 전 실패 |
| `--mode review` | 같은 실제 project cwd를 전체 탐색하는 리뷰 | AGY native plan; Claude review(plan과 같은 `Read,Glob,Grep` + git·시험 셸); Grok plan; Devin은 PreToolUse로 쓰기 차단(명령 실행은 허용); Codex native `exec review -c approval_policy="never"` — **권한 제한 없음(아래 주의)** |

- 이번 mode는 text operation 전용이다.
- Claude plan/review에는 `Bash,PowerShell`과 `--permission-mode bypassPermissions`가 있어 `git diff`와
  `node --test`를 승인 대기 없이 직접 돌린다. Write·Edit·Agent 도구는 제공하지 않지만 셸은
  파일을 쓸 수 있으므로 열거한 직접 파괴 명령 형태(아래 「리뷰 셸 안전과 사후 관측」)는 거부하고 그 밖의 쓰기는 brief와 사후 관측이 맡는다. 셸과 그 permission mode를 없애려면 `--no-host-shell`을 쓴다.
  스킬·플러그인은 기본 제외되고
  `--host-skills`를 명시한 호출에서만 `Skill` 도구가 추가된다.
- 호스트 Claude 설정이 `bypassPermissions`를 막으면(`permissions.disableBypassPermissionsMode`, Claude Code 2.1.323 기준) 자식은
  요청을 무시하고 그 설정의 `defaultMode`로 돈다. 셸 명령이 거부되는데도 호출은 exit 0으로 끝날 수 있다.
  디스패처는 `bypassPermissions`를 요청한 모든 claude
  호출(셸을 연 plan/review, `--mode`를 생략한 호출)에서 자식이 시작 이벤트로 알린 실제 권한 모드를 읽어
  요청과 비교한다. 같으면 호출자에게 달라지는 것이 없다(단 `--mode` 생략 후 `--host-skills --host-hooks --host-mcp --host-docs`로 모든 호스트 격리 축을 연 경우에만 별도 `[dispatch] 격리 없음` 줄과 `isolationNotice` 필드가 붙는다). 다르면 exit 7이고, 자식이 모드를 알리지 않아
  확인하지 못한 경우도 exit 7이다. stderr는 `permission mode differs`(다름)와
  `permission mode unconfirmed`(확인 못 함)를 구별해 적고(다름은 요청·실제 모드, 확인 못 함은 요청 모드만), raw·portable
  영수증에는 `permissionMode {requested, actual, status}`가 더해진다(`status`는 `different`·`unconfirmed`,
  확인 못 하면 `actual`은 `null`). 자식이 실패했거나 exit 4가 됐으면
  그 exit를 유지하고, 그 밖에는 7이 변경 관측의 5·6보다 앞선다. 시작 이벤트의 나머지는 어디에도
  저장하지 않는다. `--no-host-shell`은 bypass를 요청하지 않으므로 이 확인을 받지 않는다.
- Grok의 explicit plan/review는 셸 없는 읽기 도구 목록(`read_file,grep,list_dir`)만 받고, AGY는 native plan에
  「셸·git을 쓰지 말라」는 입력 지시를 받는다(디스패처가 도구 목록으로 집행하지는 않는다). 둘 다 git을 돌릴
  것으로 기대할 수 없다. linked worktree 리뷰는 호출자가
  **변경 파일 목록과 unified diff 전문, 인용할 정본 전문을 brief 본문에 인라인**하고,
  **스위트 결과를 직접 재서 값으로 준다.** 경로만 주면 리뷰어가 그 자리를 못 읽거나 안 읽을 수 있고,
  그 실패가 산출물에 드러나지 않을 수 있다 — 「안 봤다」가 아니라 「지적할 것이 없다」로 돌아올 수 있다.
- Devin plan/review는 read-only config의 PreToolUse hook이 write/edit/notebook_edit/
  write_to_process를 막고 이유를 자식에게 돌려준다. `exec`는 열어 두어 리뷰어가 `git diff`·`git log`·시험을
  직접 돌린다 — 셸이 도는 이상 셸로 파일을 쓸 수 있으므로 brief로 금지하고 사후 관측으로 센다
  (Claude의 직접 명령 deny와는 별개다). 호출은 `dangerous`로 비대화형을 유지하므로 거절 뒤에도
  세션이 계속된다. `apply_patch`는 예방적 matcher에만 포함되며 Devin CLI 3000.10.31에서는
  미노출 도구라 실제 차단 성공으로 세지 않는다. mode 생략은 차단 hook 없는 config와 `dangerous`라 승인을 기다리지 않는다.
- **Write·Edit를 빼는 읽기 전용 도구 제한은 명시적 `--mode plan|review`뿐이다.** mode 생략은 범용
  full-access 호출이며, 쓰기 모드(`--mode` 생략)에서 Claude 내장 도구를 파일 편집 7종(`Read,Edit,Write,Glob,Grep,Bash,PowerShell`)으로만
  좁히려면 `--file-edit-tools`를 쓴다. Claude plan/review에는 git 셸이 기본으로
  남으므로 filesystem 읽기 전용이나 sandbox로 계산하지 않는다(Devin plan/review도 `exec`가 남아 같다).
- ⚠ **`--mode review`의 강도는 벤더마다 다르다 — Codex에서는 권한을 제한하지 않는다.**
  Claude는 `--tools` allowlist에서 **내장 Write·Edit를 빼되 셸은 기본으로 남기고**, AGY는
  native plan + 입력 프로필(쓰지 말라는 지시)로 쓰기를 막으려 한다 — 디스패처가 AGY의 도구를 제거하지는 않는다. 반면 **Codex CLI에는 그런 층이 없다** — 권한을 좁히는 수단이 샌드박스
  (`-s read-only`)뿐이고, 이 프로젝트는 리뷰에 `-s read-only`를 쓰지 않는다(맥락 전달이 어렵고 결과
  품질이 떨어진다. 이미지 생성에만 `-s workspace-write`를 붙인다). 그래서 Codex의 `exec review`는 **"무엇을 볼지"를 정하는 워크플로**이지
  권한 축소가 아니다(codex-cli 0.169.0의 `codex exec review --help`는 `--uncommitted`·`--base`·`--commit`
  같은 대상 지정과 모델·설정 옵션을 두고 `-s/--sandbox`는 없다 — 그 `--help`를 직접 읽어 확인). `--mode review`로 부른 Codex 호출의 sandbox 값은 mode가 아니라
  `~/.codex/config.toml`의 `sandbox_mode`에서 온다. **Codex 리뷰에서 파일을 지키는 것은
  brief의 금지 지시와 사후 관측이 맡으니, `--mode review`를 사전 차단으로 계산하지 말 것.**
- 실행용 sandbox·별도 worktree·실행용 snapshot·packet·분리 cwd를 만들지 않는다. 디스패처가 붙이는 인자는 mode뿐 아니라
  `--host-*`·`--no-host-*` 옵션에 따라서도 달라지고(벤더 자신의 설정, 예: Codex `sandbox_mode`나 호스트 Claude 설정은 그 위에 더해진다),
  어느 mode든 caller가 준 실제 cwd에서 실행된다.
- 검토·리뷰 목적의 호출에 `--mode review`를 붙인다(Codex에서 brief가 보고 형식을 정하는 호출은 예외 — 아래 「Codex에 `--mode review`를 붙이지 않는 이유」).
- reviewer는 파일 수정·stage·commit·설치·공개를 하지 않는다.
- receipt의 `requestedMode`·`effectiveMode`·`inputProfile`로 요청 mode와 provider translation을 확인한다.
- 지원하지 않는 조합은 default로 조용히 폴백하지 않는다. 직접 `run()` 호출에 `null`·빈 문자열·오타 등 비유효 `mode`를 넘겨도 스폰 없이 `exit 2`(`invalid_mode`)로 거절한다.
- 명시적 plan/review가 0바이트를 반환하면 provider exit 0이어도 dispatcher exit 4다.

## 긴 리뷰·멀티벤더 대조

긴 리뷰나 여러 벤더 교차 대조는 같은 호출 형태로 보낸다. 다른 벤더를 쓸 때는
그 벤더가 받는 `--model`·`--effort`·mode·격리 플래그로 바꾼다(Devin은 `--effort`를 받지 않는다. 아래 「독립 2차 패스」).

```bash
node <dispatch> --vendor codex --model terra --effort high \
  --brief review-brief.txt --cwd <target> --out review.out --err review.err \
  --no-host-hooks --no-host-docs \
  --expect-output-file tokens.txt --expect-total 3
```

예시의 `--model terra`는 가족 이름이다. 실제로 어느 ID로 풀렸는지는 `--dry-run`의 `modelRequested`→`model`로 호출 전에 확인한다(아래 「영수증 필드와 버전 없는 모델 이름 규칙 (정본)」 절).

**완료 표시(`--expect-output` / `--expect-output-file` + `--expect-total`)로 끝까지 수행했는지 확인한다.** 긴 리뷰는 단계나 항목마다 고유한 완료 표시를 등록한다. 표시가 몇 개 없으면 `--expect-output`을 반복하고, 목록이 파일로 있으면 `--expect-output-file`로 넘긴다. 등록한 표시가 모두 출력에 나왔는지가 **끝까지 간 호출과 중간에 멈춘 호출을 가르는 근거**다 — 산출물만 봐서는 안 갈린다.
단 디스패처는 저자 본문에서 앞뒤 공백을 뺀 단독 줄이 토큰(또는 백틱 한 쌍으로 감싼 토큰)과 정확히 일치하는지만 보므로 토큰이 없는 단계는 검사하지 못하고, 토큰끼리 서로 다른지·순서대로 나왔는지·그 단계가 실제로 수행됐는지도 검사하지 않는다.
`--expect-total`은 자동 계산되지 않고 호출자가 「구획이 몇이었나」를 직접 신고하는 값이다.

**Codex에 `--mode review`를 붙이지 않는 이유** — brief가 보고 형식을 정하는 호출에서는
Codex에 `--mode`를 주지 않는다. mode를 주면 Codex 자체 리뷰 보고 형식이 brief의 형식보다 앞서기 때문이다
(디스패처가 mode를 대신 빼 주지는 않고, 형식도 검증하지 않는다. 확인하는 것은 `--expect-output` 토큰이 저자 본문에 단독 줄로 나왔는지뿐이다). 게다가 Codex의
review는 권한을 좁히지도 않으므로(위 ⚠, codex-cli 0.169.0 기준 `exec review`에 `-s` 없음) mode로 얻을 게 없다. 그래서 **mode를 빼고 격리를 직접
준다** — `--no-host-hooks --no-host-docs`. Claude 리뷰어는 반대로
`--mode review`를 쓴다 — 그쪽은 mode가 실제로 권한을 좁히고 호스트 설정도 기본 차단한다.

**모델·effort는 항상 박는다.** 모델은 가족 이름(codex `terra`·`sol`, Claude `opus`)으로 지정하고 디스패처가 벤더에 넘긴 ID는 `--dry-run`의 `modelRequested`→`model`과 영수증 `model`에서 확인한다(벤더가 실제로 돌린 모델의 증명은 아니다 — `actualModels`는 「영수증 필드와 버전 없는 모델 이름 규칙 (정본)」 절). 재현이 필요하면 전체 모델 ID를 쓴다. Codex는 `--model`이 필수가 아니지만 재현성 때문에 명시하는 편이 안전하다.

**독립 2차 패스**는 같은 brief·`--cwd`를 보존하고 `--vendor`, 그 벤더의 `--model`/`--effort`,
위 mode 규칙, 그 벤더가 받는 host 격리 플래그(`--no-host-hooks`/`--no-host-docs`는 codex·claude 전용), `--out`/`--err`만 바꿔 보낸다. Grok 2차 패스의 **표준 effort는 가성비 기준
`medium`**이다(`--model grok --effort medium`). 결과의 영수증에서 실제 `vendor`·`model`·
`requestedMode`/`effectiveMode`를 확인한 뒤 결과를 대조한다. Codex의 review는
워크플로 선택일 뿐 권한 격리가 아니므로, 이 명령만으로 쓰기가 막힌다고 간주하지 않는다.

**Linked Git worktree에서 현재 diff를 리뷰할 때:** Grok의 명시적 plan/review에는 terminal이나
`git diff` 도구가 없고, AGY는 셸·git을 쓰지 말라는 지시를 받는다(위 mode 절). worktree 루트의 `.git`은 디렉터리가 아니라 부모 저장소를 가리키는 파일일 수
있으므로, vendor에게 `.git`·부모 Git 관리 경로·임의 `.scratch`를 찾아 현재 diff를 재구성하라고 시키지 않는다.
`대상 내용`에 **변경 파일 목록과 exact unified diff를 전문으로** 넣고, 그 파일·diff만 근거로
검토하라고 명시한다. 실제 `--cwd`는 그대로 유지한다. diff는 cwd를 대체하는 snapshot이 아니라
리뷰 대상을 확정하는 증거다. 이 packet이 없으면 linked-worktree Grok/AGY 결과는 유효한 current-diff
리뷰 증거로 쓰지 말고, 호출 전에 brief를 다시 조립한다.

## 벤더 선택 (사용자가 지정 안 했을 때의 기본)

| 상황 | 벤더 |
|---|---|
| 코드 리뷰·기술 설계 점검·"놓친 것 찾기" | **Antigravity** (Gemini) |
| 빠른 다각 점검·문서 검토·아이디어 브레인스토밍·볼륨 호출 | **Antigravity** (Gemini) |
| 최대 신뢰가 필요한 판단 | 둘 다 병렬(**Antigravity** + **Codex**) → 결과 대조 |
| 이미지 생성 (사용자가 요청한 경우; 아래 "파일 산출물 과업" — 채널별 조건 상이) | **Codex·AGY(나노바나나3, `gemini-nano-banana-3`)·Grok** 가능 (Claude·Devin 거부) |
| 오디오·영상 검수 (`--operation media-analyze --input <파일>`) | **Codex (`--model astra`)** (오디오는 네이티브 오디오 직접 입력, 영상은 **키프레임과 추출 오디오로 본 검수**) 또는 **Antigravity (`--model gemini`)** (Claude·Grok·Devin 거부) |

## 공통: brief 파일 먼저

**`--operation`은 생략하면 `text`다.** 아래 벤더별 예시는 `--operation text`를 명시하지만, 텍스트
호출에서는 빼도 같은 호출이다(영수증에도 `text`로 남는다). 이미지·미디어 과업(`image-analyze`·`media-analyze`·
`image-generate`)만 명시해야 한다 — 생략을 이미지·미디어로 읽는 경로는 없고, `--operation` 없이
`--input`을 주면 추론하지 않고 거절한다.

프롬프트+대상 콘텐츠를 **임시 brief 파일**로 만든다(스크래치패드 디렉토리).
- 시크릿·자격증명·원시 repo 덤프 금지 — 필요한 부분만 발췌해 큐레이션 (내용이 통째로 외부 벤더에 전송된다). **전송 전 확인·마스킹**: brief 지시부에 API키·토큰·비밀번호·`.env`·자격증명이 실수로 섞이지 않았는지 보고, 있으면 마스킹하거나 뺀다 — 「결과 전달 원칙」 #5(stderr 출력 redact)와 **대칭**으로 입력(brief)도 지킨다. 단 검토·번역·오프로드 **대상 내용에 원래 들어 있는** 예제·더미·모의 자격증명은 그 과업의 정당한 내용이라 건드리지 않는다(마스킹은 지시부에 실수로 섞인 실제 시크릿에 한정 — 스캐너가 아니라 조립 시 지키는 규율).
- 오프로드·생성 과업은 리뷰 발췌가 아니라 **작업 내용 전체**가 외부로 나간다 — 데이터
  경계 확인이 그만큼 더 중요하다
- 지시는 순서 있게 — 아래 5필드를 이 순서대로 서술한다(양식·템플릿이 아니라 서술 지침):
  1. **역할/Objective** (1줄) — 무엇을 시키는지 한 문장.
  2. **대상 내용** — 리뷰·처리할 내용(inline 허용; 대용량은 아래 "대용량은 파일로"). 생성·from-scratch 과업(이미지 생성 등)은 처리할 대상이 없으니 이 필드를 생략한다.
  3. **Constraints** — 제약·범위.
  4. **Output Format** — 과업유형별로 유연하게: 의견·리뷰면 "findings를 번호 목록으로, 심각도 태그, 없으면 'NO FINDINGS'"; 번역·작성·생성 같은 오프로드면 리뷰 형식을 강제하지 말고 원하는 산출물 형식을 그대로 지정한다.
  5. **Do NOT** (맨 끝) — 금지·피할 것.
  - 왜 이 순서: 제약을 앞, 금지를 끝에 두면 lost-in-the-middle(긴 컨텍스트에서 중간 지시가 씹히는 것)을 피한다.

### 대용량은 파일로 (조립 내용이 크면)

- **대상이 이미 파일이면 → 경로를 넘긴다**(inline 복사 금지). codex는 로컬 파일을 직접 읽고, agy는 디스패처가 `--cwd`를 `--add-dir`로 허용하므로(호출자가 `--add-dir`을 직접 줄 수는 없다) `--cwd` 안의 경로를 읽는다.
- `--mode plan|review`는 예외적으로 실제 project cwd 전체를 읽도록 맡기는 명시적 호출이다(디스패처는 그 cwd에서 실행할 뿐 벤더가 전부 읽었음을 보증하지 않는다). 이때
  대상 파일을 inline packet으로 축소하거나 별도 snapshot으로 분리하지 않는다. 단 Grok·AGY의 linked-worktree
  current-diff 리뷰는 예외다 — 위 「Linked Git worktree」 절의 diff packet은 **넣어야** 한다(packet은 cwd를 대체하지 않는다).
- **조립할 내용이 ≥8,000자면 → 임시 파일에 쓰고 경로를 넘긴다.**
  - 8,000자 기준: argv 한계가 호스트별로 직접 실행이면 ~32,767자(Windows CreateProcess 명령행 상한)·cmd.exe 경유면 ~8,191자라 최악값에 맞췄다. 초과분은 stdin·argv 어느 쪽도 안 쓰는 파일읽기로 보내 stdin 상태와 무관하게 만든다.
  - agy로 넘길 땐 스필 파일을 `--cwd` 안에 둔다(`--cwd` 밖은 읽지 못할 수 있다).
  - Windows 경로는 슬래시(`/`)로 쓰거나 이스케이프에 주의한다(`\u`·`\t` 등으로 오해석될 수 있다).
  - 스필 파일은 안전한 임시 디렉토리(OS temp/스크래치)에 만들고 호출 후 정리한다 — 시크릿이 실릴 수 있으니 레포 tracked·월드읽기 위치에 두지 않는다.
  - 데이터 경계는 그대로다: 파일이든 인라인이든 "시크릿 금지·필요한 부분만 큐레이션"이 적용된다(파일로 넘기는 건 전달 방식일 뿐 "다 퍼줘라"가 아니다).

## 호출 fast-path

플래그·기본값·조합 제한·종료 코드 표는 `node "$CLAUDE_PLUGIN_ROOT/scripts/dispatch.mjs" --help`가 정본이고, 재시도 산식·영수증 내부·격리 배경은 [references/receipts-and-internals.md](references/receipts-and-internals.md)에 있다.

소비 애플리케이션의 텍스트 생성은 `dispatch.mjs --request-json <파일>
--response-json <파일>` 통합 경로(또는 단독 진입점 `scripts/generation-dispatch.mjs --request-json <파일> --response-json <파일>`)를 쓸 수 있다. request schema v1은 `operation=generate`,
요청 provider/model, 분리된 `system`/`user`, stream, env-file 포인터,
`max_retries`(기본 5, 0~16), `lens_id`(최대 64자)를 받는다. `budget`은 거부한다.
정확한 전체 모델 ID(`gemini-helium`·`gemini-4-helium`·`gemini-3.8-flash` 등)는 목록 조회 없이(0회) 원문 그대로 보낸다. 순수 영문자 계열 이름(`helium`·`hydrogen`·`flash` 등)을 주면 CLI와 같은 최신판 변환 엔진(`core/resolve.mjs`의 `latestBareModel`)으로 해당 provider의 `/models` 목록을 동적 조회해 최신 ID로 바꾼다(`gemini`는 `GET /models?pageSize=200` 최대 10페이지·`x-goog-api-key`·`generateContent` 필터·`models/` 제거, OpenAI 호환 `openrouter`·`nvidia_nim`·`mistral`·`zhipu`는 `GET /models`·`Authorization: Bearer`, 페이지당 10초·4 MiB·`redirect: "error"`). 라이브 조회가 성공하면 `~/.second-opinion/api-model-catalog-v1.json`(`schemaVersion: 1`, `${provider}@${baseUrl}` 키, 비밀값 미저장)을 갱신하고, 실패하거나 비면 마지막 정상 캐시로 폴백(stderr 1줄 경고)하며, 후보 계열이 둘 이상이라 모호할 때는 provider가 선언한 접두사(`gemini`는 `gemini-`)로 먼저 좁히며, 캐시도 없거나 미일치·여전히 모호하면 입력 이름을 원문 그대로 통과시킨다(stderr 1줄 경고, 타 provider·유료 경로 자동 전환 없음). `claude`·`agy` provider는 `--request-json`에서 지원하지 않으며 시작 전에 거절한다. `--vendor claude`·`--vendor agy` 일반 호출을 쓴다.
한 요청은 지정 provider 하나만 접촉하며 같은 provider의 일시 실패만 2초·2배·최대 60초로
재시도하고 full jitter를 적용한다. `Retry-After`가 없으면 `[0, 계획 백오프]`, 있으면
스케줄링 값을 최대 3600초로 제한한 뒤 `[Retry-After, max(계획 백오프, Retry-After)]`에서
대기를 정한다. 호출이 HTTP 실패로 끝나면 마지막 시도에서 수신한 헤더 원문을 길이 제한 없이 기록하되 알려진 비밀값은 `[REDACTED]`로 가리고, 재시도 끝에 성공한 호출은 기록하지 않는다.
오류 메시지는 알려진 비밀값을 먼저 가린 뒤 공백을 정리하고 300자로 자른다.
`silence_timeout_seconds`는 payload 침묵 임계이며 기본 600초·허용 1~3600초다. transport
heartbeat·SSE 주석·빈 `data:`·공백 payload는 재장전하지 않는다. 기존
`connect_timeout_seconds`·`read_timeout_seconds`도 같은 침묵 임계로 흡수하고 둘 다 오면 큰
값을 쓴다. 새 필드가 있으면 그 값이 우선한다. `timeout_seconds`는 호출자가 보낼 때만 총 경과
마감이며 생략하면 호출자 총 경과 상한이 없다. 공통 3600초 비용 상한은 재시도 sleep을 세지 않는다.
JSON/SSE 파싱에 성공하고 텍스트가 문자열로 존재하지만 공백뿐인 응답이
`vendor-error`/`vendor` 일시 실패로 재시도된다. HTTP `402`와 Gemini 이외 provider의 잔액·크레딧 부족 `429`(Zhipu 코드 `1113` 및 `"exceeded your current quota"` 등 에러 본문 앞 16 KiB 안의 잔액 부족 문구)는 `code: "billing_required"`·`failureClass: "auth-failed"`·`failureActor: "user"`·`retryable: false`로 분류되어 재시도 없이 즉시 중단한다. Gemini provider의 HTTP `429`는 quota 종류에 따라 모두 `rate_limited`(`failureClass: "rate-limited"`, `failureActor: "vendor"`)로 분류하며, 하루 한도(RPD)는 `retryable: false`로 같은 모델 재시도를 멈추고 분당 한도(RPM)와 미상 `429`는 `retryable: true`로 기존 백오프·`Retry-After`를 유지한다. 에러 본문 원문은 `message`·`remedy`·stderr·영수증 어디에도 싣지 않는다. Gemini는 `parts` 안에서 텍스트가 없거나 문자열이 아닌 조각을
빈 문자열로 합치므로 그 결과가 비면 같은 일시 실패다. subscription adapter의 공백뿐인 CLI 출력도 같다. 그 밖의
텍스트 필드 부재·비문자열(`content: null` 포함. 스트림에서는 문자열 조각을 한 번도 못 본 경우)과 malformed JSON/SSE는 영구 `invalid-response`로 둔다.
Gemini provider는 응답 조각 중 `thought: true`가 붙은 조각(모델의 추론)을 답에서 뺀다. 비스트림 `text`와
스트림 `text`·`onChunk` 모두 해당하고, 생각 조각만 온 응답은 빈 응답으로 보아 재시도한다.
벤더 간 라우팅과 예산은 호출자 소유다. 모든 API 시도는 요청의 `max_completion_tokens`를
그대로 받고 CLI는 적용 불가 사실을 영수증에 남긴다. response schema v1은 요청한
provider/model과 `reported_model`, `model_reported`, `requested_*`, 표준 `usage`, `attempts`를 반환하며
`fallback_chain`은 없다. HTTP는 응답 model이 귀속을 증명하면 `usage: null`이어도 성공할 수
있고 영수증에 `not-reported`로 남긴다. usage가 유일한 귀속 채널인 subscription adapter는
usage가 없으면 fail-closed다. HTTP 응답 model이 해석된 요청 model과 다르면 fail-closed(`model_mismatch`, exit 4)다(유일한 예외: `gemini` provider의 `gemini-4-helium` → `gemini-helium` exact-pair; 접두/부분문자열·역방향·타 provider·`null` 불일치 불허). 응답 JSON(성공·실패)은 `requested_model`(입력)·`model`(해석)·`reported_model`(보고 또는 `null`)을 남기고, 모든 raw·portable 영수증(CLI·API)은 `modelRequested`(입력)·`model`(해석)·`reportedModel`(보고 문자열 또는 `null`) 세 이름을 모두 기록한다(API는 호환 `requestedModel`도 유지, `modelReported: "observed"|"none"` enum 불변). stream은 채택된 시도의 chunk만 공개하며
채택 전 16 MiB·미완성 frame 8 MiB·전체 64 MiB 상한을 적용한다. provider base override는
신뢰된 provider HTTPS origin만 허용하고 redirect는 거부한다.
response target은 request·env file·raw/portable receipt와 겹칠 수 없고 원자적으로 교체된다.
구독 생성은 내부 usage receipt를 caller sink와 분리하고 기존 raw/closed-portable writer로 caller
sink를 기록한다. HTTP 생성도 같은 raw/closed-portable sink를 기록한다. 영수증은
`transport=cli|api`로 가르고 CLI의 `vendor`와 API의 `provider`는 배타적이다. 실패는 core adapter
어휘에 `oversized-response`·`invalid-response`·`attribution-unavailable`·
`model-unavailable`·`payload-incompatible`을 더한
`failureClass`·`failureActor`·`remedy` 셋으로 반환한다.
HTTP 실패 response와 raw 영수증은 마지막 시도의 `retryAfter`를 함께 반환한다(읽는 법은 「영수증 필드와 버전 없는 모델 이름 규칙 (정본)」 절).

실패 어휘에서 payload 침묵 초과의 actor는 `vendor`, 호출자가 명시한 전체 마감 초과는 `caller`,
3600초 비용 상한 도달은 `dispatcher`다. full jitter 때문에 재시도 대기도 호출마다 달라진다.

작은 `max_completion_tokens`는 빈 텍스트와 재시도 소진을 부를 수 있다. subscription의 빈 출력
재시도는 실제 CLI를 다시 띄워 최대 `1 + max_retries`회(기본값이면 6회) spawn하므로, 반복 실행
비용이 진단 가치보다 크면 CLI transport의 `max_retries`를 낮춘다.

영수증은 요청과 실행을 나란히 비교할 수 있도록 `modelRequested`(입력)·`model`(해석)·`reportedModel`(보고 또는 `null`)·`modelReported`·`effortRequested`·
`truncatedSuspected`·원본 stop 신호·`promptSource`·실측 `promptBytes`를 기록한다(API 행은 호환 `requestedModel`도 포함, CLI의 `reportedModel`은 `vendorUsage.actualModels`가 정확히 1개일 때만 그 문자열이고 그 외는 `null`). raw CLI의
`argv`·`executable`은 디스패처가 조립해 자격증명을 가린 값이다(spawn 전에 정해지므로 spawn에 이르지 못한 행에도 남을 수
있고, 실제 프로세스가 받은 인자를 관측한 값은 아니다). 프로세스가 없는 API 행은 `null`이다.

provider 생사·응답 진단은 다음처럼 명시적으로 한 번만 실행한다.

```bash
node "$CLAUDE_PLUGIN_ROOT/scripts/provider-probe.mjs" --targets-json providers.json
```

`providers.json`은 `schema_version: 1`, `providers: [{ provider, model }]`, 선택적 `env_file`을
갖는다. 각 항목에 `max_completion_tokens` 64·재시도 0회 요청(구독 CLI provider에는 64 제한이 적용되지 않고 실제 CLI를 띄워 사용량이 든다. `claude`·`agy`는 거절)을 기존 `--request-json` 경로로 보내고 status·
소요시간·`failureClass` 표를 출력한다. 프로브 결과는 저장·캐시하지 않고 대체 모델을 선택하지
않는다. 일반 raw/portable 영수증이 유일한 영구 증거다.

모델을 지정하고 벤더를 모르면 `--vendor`를 생략할 수 있다. 디스패처가 구독 CLI 카탈로그(Codex
`models_cache.json`, `agy models`, Claude initialize control metadata, `grok models`)에만 모델 이름을
대조해 벤더를 고른다(유료 HTTP API는 절대 탐색하지 않으며, `gemini`와 허용되는 Gemini 4 이름은 카탈로그 이름 조회 없이 AGY로 가고 그 밖의 Gemini 4 꼴은 exit 2로 거부한다 — 아래 AGY 절). `--vendor`를 생략한 `helium`·`gemini-helium`은 `agy:gemini-helium`으로 해석되고(일반 티어 단어 `pro`·`flash`는 `--vendor` 생략 자동 라우팅에서 제외되어 exit 2), 모델 메타데이터는 `~/.second-opinion/model-catalog-v1.json`에 캐시되고
디스패처가 정해진 주기로 갱신한다(손상된 캐시 — JSON 파싱 실패·`schemaVersion` 불일치·비정상 `checkedAt` — 는 덮어쓰기 전에 `<cache>.bak-<timestamp>` 사본 1개를 fail-open으로 보존하고, 정상·TTL 만료 갱신은 백업하지 않는다. Codex는 매 호출 자기 로컬 캐시를 읽는다). `--vendor devin`은 카탈로그를 읽지 않고,
`--request-json` HTTP API는 순수 계열 이름일 때만 자체 동적 목록 캐시(`~/.second-opinion/api-model-catalog-v1.json`)와 같은 최신판 변환 엔진을 쓴다. 자동 라우팅에서 카탈로그가 이름 하나로 모델을
정하지 못하면(맞는 모델이 없거나 여럿이면) 실행 전에 exit 2로 거절한다.

`--vendor`를 명시했을 때의 모델 이름과 버전 없는 이름 규칙은 아래 「영수증 필드와 버전 없는 모델 이름 규칙 (정본)」 절이 정본이다. 박힌 `--vendor`는 절대 바뀌지 않는다.

**AGY의 Gemini 4 이름.** 모델을 생략하거나 `gemini`로 지정하면 Gemini 4 Hydrogen으로 고정되고, effort를 생략하면 High ID로 나간다. Argon·Carbon·Neon은 이름을 적어야 한다(단, `gemini-4-argon`·`gemini-pro-orchestrator-argon`은 현재 `agy models` 목록에 나오지 않으므로 호출 전에 `agy models`로 가용 여부를 확인한다). AGY가 정식 ID만 받아서 Gemini 4 이름에는 버전이 들어간다. 허용·거부 규칙은 `dispatch.mjs --help`의 Gemini 4 절 한 곳이 정본이다.

**디스패처가 받는 effort** — `--vendor`를 박은 호출은 벤더별 고정 목록으로 검사한다.

| 벤더 | 가족 이름 | 받는 effort |
|---|---|---|
| Codex | `sol`·`terra`·`luna`·`astra` | low·medium·high·xhigh·max·ultra |
| Claude | `opus`·`sonnet`·`fable`·`haiku` | low·medium·high·xhigh·max |
| Grok | `grok` | low·medium·high·xhigh·max·ultra |
| AGY | `gemini` 또는 모델 생략 | low·medium·high (xhigh는 정확한 `-xhigh` 변형이 카탈로그에 있을 때) |
| Devin | `swe`(별칭) | `--effort`를 받지 않는다. 슬러그 끝이 effort다: `swe-2-high`·`swe-2-medium`·`swe-2-max` (Devin은 effort를 슬러그 끝에 담으므로 버전이 슬러그에 들어간다) |

`--vendor`를 생략한 자동 라우팅은 선택된 모델이 카탈로그에 광고한 effort가 있으면 그 값만 받는다. `light`·`very-high`·`maximum`은 `low`·`xhigh`·`max`로 정규화한다. 실제로 어느 ID로 풀리는지는 아래 정본 절의 방법(②)으로 확인한다.

**카탈로그 해석·자동 라우팅은 어떤 이름도 opencodex 경유 항목으로 풀지 않는다.** Codex의
`models_cache.json`에는(opencodex가 설치된 환경에서 codex-cli 0.169.0으로 확인) opencodex가 넣은 프록시 항목이 Codex 자체 모델과 함께 있다 —
슬러그가 `anthropic/…`·`google-antigravity/…`·`xai/…`처럼 공급자
네임스페이스를 달고, 설명이 「Routed via opencodex → <공급자>」다. 디스패처는 이 항목을 Codex 카탈로그에서 빼므로
어느 이름도 이 항목으로 풀리지 않고 자동 라우팅 후보도 아니다.

Claude를 지명하려면 `--vendor claude --model opus`처럼 벤더와 가족 이름을 준다. 박힌 `--vendor`는 다른 벤더로 바뀌지 않는다.

`devin`은 모델 이름이 다른 벤더와 겹치므로 **자동 라우팅 후보가 아니다.** 반드시
`--vendor devin`을 명시하며, 호출자가 준 model slug를 그대로 전달한다. `--effort`는 거부하고, 슬러그 뒤에 `@`와 인정되는 effort 낱말을 붙인 것도 effort로 읽어 같이 거부한다.

### Codex

```bash
node "$CLAUDE_PLUGIN_ROOT/scripts/dispatch.mjs" --vendor codex --operation text --brief brief.txt --cwd <작업 repo 또는 임시 dir> --out out.txt --err err.txt
```

코드 리뷰는 같은 repo cwd에서 `--mode review`를 추가한다 — native `exec review`로 번역된다.
`--mode plan`은 승인된 non-sandbox native mapping이 없어 호출 전에 실패한다.

⚠ **Codex의 `--mode review`는 권한을 제한하지 않는다** — 리뷰 워크플로를 고를 뿐이다.
Codex CLI가 제공하는 권한 축소 수단은 샌드박스(`-s read-only`)뿐인데 이 프로젝트는 그걸
쓰지 않으므로, Codex 리뷰는 실제로는 `~/.codex/config.toml`의 `sandbox_mode` 그대로
돈다. 쓰기는 brief로 금지하고 사후 관측으로 센다.
Claude·AGY의 review와 강도가 다르니 같은 안전장치로 취급하지 말 것.

이미지·오디오·영상 과업은 `--operation media-analyze`(또는 하위호환 `image-analyze`, 입력 `--input <파일>`)·`--operation image-generate`를 쓴다. Codex 정적 이미지 단독 입력은 `codex exec -i`를 유지하고, 오디오·영상 입력은 구독 기반 `codex app-server --stdio`(`--model astra` 등 `audio` 모달리티 모델 필수)로 실행한다. Codex 영상 검수는 네이티브 영상 디코더가 없어 `ffprobe`/`ffmpeg`가 키프레임(최대 8장)과 추출 오디오를 임시 폴더에 뽑아 주입하고 종료 시 삭제하는 **「키프레임과 추출 오디오로 본 검수」** 다. Codex 이미지 생성(`--operation image-generate`)은 `--aspect-ratio` (`1:1`·`16:9`·`9:16`·`4:3`·`3:4`·`3:2`·`2:3`·`auto`), `--background` (`transparent`·`opaque`·`auto`), `--input` (참고·편집 이미지 최대 5장), `--image-out`, `--count` (`1..4`, 순차 반복 호출)를 받는다 — 상세는 `references/adapter-codex.md`.

정본은 `scripts/adapters/codex.mjs`(호환 파사드 `scripts/vendor-policy.mjs`)다. 아래 raw 벤더 커맨드 언급은 비정본인 내부 동작 설명·수동 디버깅용이다.
timeout이 나면 먼저 직접 자식에 `child.kill()`을 보내고, 유예가 끝날 때까지 자식이 정리되지 않으면 강제 종료를 시도한다(Windows는 `taskkill /T /F`로 트리를 끊으려 하며 실패해도 무시, POSIX는 직접 자식에 `SIGKILL`만 보낸다). 벤더가 만든 자손 프로세스가 남을 수 있다.

- brief 내용은 stdin으로 전달된다(디스패처가 처리) — argv에 콘텐츠를 넣지 않는다.
- `--model sol@ultra`(= `sol`에 effort `ultra`)처럼 model과 effort를 함께 쓰면 dispatcher가 마지막 `@` 뒤의
  승인된 effort를 분리한다. `light`→`low`, `very-high`→`xhigh`, `maximum`→`max`도
  정규화하며 Codex effort는 `--vendor codex`를 박은 호출에서 공통 목록 `low, medium, high, xhigh, max, ultra`로
  검사하고, `--vendor`를 생략한 자동 라우팅에서는 선택 모델이 카탈로그에 광고한 값이 있으면 그 값만 허용한다. Codex 모델은
  `CODEX_HOME/models_cache.json`(기본 `~/.codex/models_cache.json`)의 slug·display name·
  논리 별칭과 대조한다 — opencodex 경유 항목은 대조하지 않는다(위 「카탈로그 해석·자동 라우팅은 어떤 이름도
  opencodex 경유 항목으로 풀지 않는다」). receipt의 `modelRequested`는 호출자가 쓴 이름, `model`은 실행에 전달한
  이름이다(둘 다 알려진 비밀값은 가린다).
- codex는 sandbox 모드와 무관하게 로컬 파일을 읽는다(codex-cli 0.144.1 기준). 큰 내용은 파일로 두고 경로를 지시할 수 있다.
  파일 읽기 오류가 발생하면 `references/adapter-codex.md`의 우회를 따르고, 내용 발췌 동봉은
  안전 폴백으로 쓴다.
- 비-git cwd는 디스패처가 `--skip-git-repo-check`를 자동 판정·삽입한다.
→ 호출 전 필수: `references/adapter-codex.md` 를 반드시 읽을 것 (Windows 호스트 주의·이미지 생성·복구·기타 함정)

### Antigravity (agy)

```bash
node "$CLAUDE_PLUGIN_ROOT/scripts/dispatch.mjs" --vendor agy --operation text --brief brief.txt --model gemini --effort high --out out.txt --err err.txt
```

예시의 `--model gemini --effort high`는 Gemini 4 Hydrogen에 effort `high`로 나간다(AGY가 받는 Gemini 4 이름이 정해져 있어 버전을 적는다).

읽기 전용 plan/review는 같은 repo cwd에서 각각 `--mode plan|review`를 추가한다.
둘 다 AGY native `--mode plan`으로 번역되며 default 호출에만 쓰는
`--dangerously-skip-permissions`는 붙지 않는다.

AGY headless는 command permission을 물을 수 없으므로 dispatcher가 explicit mode 입력에
`agy-native-readonly/v1` control envelope를 자동 결합한다. 이 profile은 native
읽기·목록·검색 도구만 쓰고 terminal·command·shell·`git diff`를 실행하지 말라고 **지시하는 텍스트**다 —
디스패처가 그 도구를 차단하지는 않는다.
원 brief는 손실 없이 보존되고, 적용 사실은 receipt의 `inputProfile`에 기록된다.
그래도 command auto-denial 뒤 출력이 비고 agy가 0으로 끝났으면 dispatcher가 exit 4로 실패시킨다(0이 아닌 코드는 그대로).
**AGY plan/review는 `--cwd` 안만 읽는다(agy 1.3.1 기준, `scripts/adapters/agy.mjs`의 `agyHeadlessDenial`).** 밖의 파일을 읽으려 하면 agy가 헤드리스에서 자동 거부하고,
그때까지의 작업을 버린 채 출력 없이 턴을 끝낸다. `--err`를 주었고 stdout이 비었으며 timeout이 아니면,
stderr 마지막 16KB에 agy의 거부 문장(또는 auto-denied·denied permission 낱말)이 있을 때 dispatcher가
거부된 도구를 적은 `dispatch agy permission denied` 줄을 내고, 영수증 sink가 설정돼 쓰기가 성공했다면 raw·portable 영수증에 `vendorDenial {tool, source}`가
남는다(정확한 문장이 아니면 `tool`은 `null`, agy 1.3.1 문구에는 대상 경로가 없어 남지 않는다, 다른 문구는
탐지하지 못한다). exit 4는 agy가 0으로 끝났을 때이고, agy가 0이 아닌 코드로 끝나면 그 코드가 그대로다.
리뷰에 필요한 파일은 `--cwd` 안에 두거나 brief에 싣는다.

이미지·미디어 분석은 `--operation image-analyze` 또는 `--operation media-analyze`(입력 `--input <파일>`), 이미지 생성(나노바나나3)은 `--operation image-generate`(`--mode` 생략; `--aspect-ratio` `1:1`·`2:3`·`3:2`·`3:4`·`4:3`·`9:16`·`16:9`, `--input` 참고 이미지 최대 3장, `--image-out`, `--count` `1..4` 순차 반복 지원, `--background`는 exit 2 거절)를 사용한다 — 상세는 `references/adapter-antigravity.md`.

정본은 `scripts/adapters/agy.mjs`(호환 파사드 `scripts/vendor-policy.mjs`)다. 아래 raw 벤더 커맨드 언급은 비정본인 내부 동작 설명·수동 디버깅용이다.

- brief는 무-플래그 stdin으로 넘어가며 8 MiB를 넘으면 거절된다(`MAX_BRIEF_BYTES`, 정본은 `references/adapter-antigravity.md`). 대형 입력이나 stdin 재파손 때는 읽을 파일을 `--cwd` 안에 두고 그 경로를 brief에 적어 읽게 한다(`--add-dir`은 디스패처 인자가 아니라 내부 조립 인자다).
- 디스패처는 요청 `--cwd`를 AGY의 `--add-dir`로 항상 결속한다. AGY는 process cwd와 무관하게
  이전 host workspace를 읽을 수 있어(AGY 0.8.3에서 확인), spawn cwd와 영수증 cwd만으로는 파일 접근 대상을
  결속하지 못한다.
- 파일 읽기 성공을 hidden token으로 확인해야 하는 호출은 `--out <path>`와
  `--expect-output <ASCII-token, 최대 1024자>`을 함께 쓴다. token은 공백 없는 출력 가능 ASCII(0x21–0x7e)다. 이 flag는 최대 12회 반복할 수 있으며 준
  순서대로 저자 본문에서 앞뒤 공백을 뺀 한 줄이 token과 정확히 같거나 백틱 한 쌍으로 감싼 token일 때만 센다.
  문장 속 언급·부정문·목록·같은 줄의 다른 글자는 세지 않는다. 마크다운 인용(`>`) 줄과 펜스 코드블록(```` ``` ````·`~~~`) 안의 줄도 세지 않는다(인용 줄은 바깥 펜스를 열거나 닫지 않음). 두 token 출처에 같은 기본 판정을 쓰며 opt-in 인자는 없다.
  Claude는 검증된 JSON의 `result`, Grok은 `text`만 검사해 도구 결과·다시 흘러나온 입력은 제외한다.
  Codex·AGY·Devin은 plain 답변 stdout을 쓴다. 본문에 언급만 된 이름은 stderr의 `mentioned without marker line`으로
  따로 알린다. 숨은 토큰 검사 brief에는 파일을 읽고 토큰을 한 줄로 내라고 지시한다. token은 brief나 vendor argv로 보내지 않고,
  벤더가 0으로 끝났는데 하나라도 없으면 dispatcher/receipt exit 4이며 stderr가 빠진 token 이름 전부를 낸다(벤더가 실패하면
  그 코드를 유지하고, Claude·Grok 결과 형식 검사가 먼저 실패하면 token 목록 없이 exit 4다). token 원문은
  영수증에 남으므로 두 영수증 sink를 벤더가 읽을 수 있는 `--cwd` 아래나 다음 호출 입력으로 두지 않는다.
- **token 목록을 기계가 냈으면 `--expect-output-file <경로>`로 파일째 넘긴다** — UTF-8 한 줄에 token
  하나(BOM 허용, LF·CRLF 둘 다, 줄 앞뒤 공백은 벗기고 빈 줄은 무시, token이 하나도 없으면 거절).
  검증은 `--expect-output`과 같고, 두 형태를 한 호출에 함께 주면 거절한다 — 출처가 둘이면 순서가
  섞인다. 형식이 잘못된 token이 거절될 때는 **실제로 준 flag
  이름과 몇 번째 token인지, 그 값(40자를 넘으면 앞 40자와 `…`)**을 함께 낸다(12개 초과·빈 파일·두 형태 동시 지정 거절은 사유만 내고 token 위치·값은 없다). 이 파일도 `--brief`·`--input`과 같이 `--out`·`--err`·
  영수증 sink와 같은 파일일 수 없다.
- 구획이 여럿인 호출은 `--expect-total <n>`으로 **전체 구획 수를 신고**한다(1~1000, 두 형태 중 어느
  쪽으로든 기대 token을 최소 하나 요구한다. **파일 줄 수로 자동 설정하지 않는다** — 그러면 전건 등록과
  부분 등록이 항상 같아져 이 값이 가르려던 구별이 사라진다). 판정에 쓰지 않고 영수증 `expectedTotal`에만 남으며 exit code를 바꾸지 않는다. **읽는 법은 셋이다** —
  `expectedTotal`이 `null`이면 **미신고**라 부분 등록 여부를 알 수 없고, `outputChecks.length`와 **같으면 신고한 수만큼 token을 등록**(서로 다른 token인지는 디스패처가 검사하지 않는다),
  **크면 신고한 수보다 적게 등록**이다(등록 수보다 작은 신고값은 거절한다). 등록한 token이 어느 구획의 것인지는 검사하지 않는다. 신고가 없으면 `outputCheckStatus: matched`만으로는 전 구획이 돌았는지 알 수 없다.
- `--model`은 디스플레이 라벨이나 `agy models`의 정규 slug도 받지만 실행 예시는 가족 이름 `gemini`와 별도 `--effort`를 쓴다. Gemini 4 이름이 아니면서 카탈로그가 못 찾는 이름은 디스패처가 막지 않고 그대로 벤더에 넘기므로, 모르는 이름은 벤더가 거부하는지를 그 exit code로 확인한다.
- AGY의 effort는 두 가지 표기가 함께 쓰인다 — 꼬리 없는 기본 ID는 `--effort`로, 꼬리가 붙은 ID는 이름에 effort가 들어 있어 `--effort` 없이 쓴다. 이 표기와 Gemini 4 이름(허용·거부 꼴, Orchestrator 정식 ID 포함), **Helium**(`gemini-helium-*`; `--effort xhigh`는 카탈로그에 `gemini-helium-xhigh`가 있을 때만 허용, 상세는 `dispatch.mjs --help`)의 규칙은 `dispatch.mjs --help`의 AGY 절이 정본이다.
- **agy 영수증 한계**: `vendorUsage`가 비는 것을 포함해 agy 영수증이 담는 것과 담지 못하는 것은 아래 「영수증 필드와 버전 없는 모델 이름 규칙 (정본)」 절의 agy 항목.
→ 호출 전 필수: `references/adapter-antigravity.md` 를 반드시 읽을 것 (Windows 호스트 주의·모델 라벨·이미지 생성·복구·기타 함정)

### Claude 채널

**중립 broker 실행** — 디스패처는 중립 broker로서 실행 규율(safe-mode, timeout, raw output, 모델 결속, 영수증)을 보장한다. 동일 호스트/벤더 호출도 실행하며, 리뷰 독립성 인정 여부는 호출자가 영수증을 대조해 판정한다.

raw `claude -p`를 직접 실행하지 않고 같은 디스패처를 쓴다. Claude default 채널은
**full-access**다 — 모든 기본 도구(`--file-edit-tools` 지정 시 파일 편집 도구 7종만)와 비대화형 실행을 갖고 caller가 준 실제 cwd에서 돈다.
model·effort·out·err는 모두 명시해야 한다. `--mode plan|review`를
명시하면 requested/effective identity를 plan 또는 review로 보존하고, native plan workflow를 켜지 않은 채
`Read,Glob,Grep,Bash,PowerShell`과 `--permission-mode bypassPermissions`로 같은 project cwd를 읽고
`node --test`를 포함한 git·시험 명령을 승인 대기 없이 돌린다.
Write·Edit는 없지만 셸은 파일을 쓸 수 있으므로 filesystem sandbox나 엄격한 읽기 전용으로 계산하지 않는다.
스킬·플러그인은 기본 제외되며 `--host-skills`를 명시해야 `Skill` 도구가 추가된다.

```bash
node "$CLAUDE_PLUGIN_ROOT/scripts/dispatch.mjs" --vendor claude --operation text \
  --brief brief.txt --cwd <작업 repo 또는 임시 dir> --model opus --effort high \
  --out claude-result.json --err claude-stderr.txt
```

예시의 `--model opus`가 어느 ID로 풀렸는지는 `--dry-run`의 `modelRequested`→`model`로 확인한다.

- 기본 timeout은 공통 3600초 비용 상한이고 짧은 기본값은 없다(`--timeout`으로 1~3600초를 줄 수 있지만 리뷰에는 짧게 주지 않는다). 상한에 닿으면 작업을 더 작은 요청으로 쪼갠다.
- 호출자 설정은 **두 경로**로 자식에게 간다 — 훅이 이벤트마다 밀어넣는 경로와, CLI가 스스로
  읽어 붙이는 지시 문서(`AGENTS.md`·`CLAUDE.md`) 경로다. claude는 `--mode plan|review`,
  codex는 `--mode review`(codex의 `--mode plan`은 호출 전 실패)에서 둘 다 기본 차단이라 리뷰어가 brief를 본다. `--host-hooks`/`--host-docs`가 한 축을 다시(claude는 `--host-skills`와 함께일 때만)
  열고, `--no-host-hooks`/`--no-host-docs`는 `--mode`를 안 준 호출에서도 막는다.
  ⚠ **`--mode default`는 인자가 아니다** — 「default」는 `--mode`를 아예 안 주는 것이다. **codex 홈의
  `AGENTS.md`는 문서 스위치로 걷히지 않는다** — raw 영수증의 `hostIsolation`은 **실행 행에는 넘긴
  플래그·환경변수, 유효한 dry-run 행에는 계획, 영수증을 쓰는 그 밖의 spawn 전 실패 행에는 빈 배열**을 적으므로(인자 검증
  오류와 입출력 경로 충돌은 영수증을 쓰기 전에 끝난다)
  호출자 진술 대신 그 목록으로 판정한다. 자식이 그것을 어떻게 집행했는지까지는 적지 않는다.
  raw 행은 실제 경로를 보존하고 portable 행은 dispatcher 소유 config 경로와 검증된 Claude 거부 규칙 목록을 안정적인 bundled label로 바꾼다.
- `--host-skills`(claude 전용)는 자식이 스킬·플러그인을 쓰게 한다. 이때 호출은
  `--safe-mode` 없이 돌고, 훅·MCP·CLAUDE.md는 각자의 스위치로 **모든 mode에서**
  기본 차단된다. 켜지 않으면 `--safe-mode`가 남는다.
  OAuth와 명시한 model·effort는 어느 쪽이든 유지된다. 이것은 **구성 격리이지 filesystem
  sandbox가 아니며** default의 full-access와 공존한다.
  `--host-skills`에서는 호스트 설정의 `permissions.deny`가 리뷰어 셸에도 적용되어 디스패처의 직접 파괴
  명령 거부 규칙과 합쳐진다(Claude Code 2.1.323 기준). 호스트 설정이 막지 않는 한 디스패처의 거부 규칙과 `bypassPermissions`는
  기본 갈래와 같게 동작한다.
- claude 리뷰어의 셸은 명령 모양별 직접 파괴 명령 거부를 적용한다. `git -C`, PowerShell 변수·반복문,
  `node --test`를 포함한 명령을 직접 실행할 수 있다. Write·Edit·Agent 도구는 빠지지만 셸은 파일을
  쓸 수 있다. 직접 규칙 밖의 쓰기는 brief와 사후 관측이 맡는다. `--no-host-shell`은 Bash/PowerShell과 permission mode를 제거해
  기본 `--tools=Read,Glob,Grep`만 남긴다. `--host-skills`도 켰다면 `Skill`은 남는다.
- `--host-mcp`는 `--host-skills`와 함께 호출자의 MCP 도구를 연다. plan/review에서 셸이 열려 있으면
  들어온 MCP 도구도 승인 없이 실행된다. MCP를 닫으려면 `--no-host-mcp`를 쓴다.
- Claude Code 부모의 session marker인 `CLAUDECODE`는 child에 전달하지 않는다. 이는
  same-host 실행을 가능하게 하는 프로세스 격리이며 리뷰 독립성 판정이나 우회가 아니다.
- `--keep-session`(claude 전용, 값 없는 불리언 플래그)은 기본으로 붙는 `--no-session-persistence`를 생략해 Claude CLI가 세션 기록(jsonl)을 남기게 한다. 격리 축이 아니므로 `hostIsolation`·`isolationNotice`는 바뀌지 않으며, 다른 벤더에 주면 spawn 전에 exit 2로 거절된다.
- `--file-edit-tools`(claude 전용, `--mode` 생략 전용, 값 없는 불리언 플래그)는 기본 `--tools=default` 대신 `--tools=Read,Edit,Write,Glob,Grep,Bash,PowerShell`만 열어 웹 검색·서브에이전트·Notebook 도구를 뺀다. `--host-skills`와 함께 써도 `Skill`을 암묵 추가하지 않고 정확히 이 7개 도구만 허용하며, `--keep-session`과 함께 쓸 수 있다. `hostIsolation.argv`(raw·portable 영수증)와 raw 영수증 `argv`에는 바뀐 `--tools=...` 항목만 반영되고 `hostIsolation.env`·`isolationNotice`는 바뀌지 않는다. 다른 벤더나 `--mode plan`·`--mode review`에 주면 spawn 전에 exit 2로 거절된다.
- exit 0이어도 result JSON이 비었거나, 출력 토큰이 가장 많은 실제 모델(출력 토큰이 있는 모델이 없으면 보고된 모든 모델)의
  이름이 요청 별칭/정식명과 맞지 않으면 exit 4다. 출력이 적은 다른 모델이 함께 있어도 통과할 수 있다.
- 호스트 설정이 막아 자식이 돈 권한 모드가 요청한 `bypassPermissions`와 다르거나 확인되지 않으면, 나머지 검사까지 통과해
  exit 0이 될 호출에서 exit 7이다(자식 실패나 exit 4는 그 코드를 유지한다. 위 mode 절).
- default 호출은 파일 경로와 전체 repository 조사·수정 지시를 그대로 줄 수 있다. 결과를 출력
  텍스트로 실어 나를 필요가 없다. `--mode plan|review`도 실제 project cwd를 탐색하며 Write·Edit는
  없지만 git 셸은 기본으로 남는다.
→ 호출 전 필수: `references/adapter-claude.md` 를 반드시 읽을 것 (리뷰 독립성·비용·도구경계·Windows 함정)

### Grok (SuperGrok 구독)

```bash
node "$CLAUDE_PLUGIN_ROOT/scripts/dispatch.mjs" --vendor grok --operation text \
  --brief brief.txt --cwd <작업 repo> --model grok --effort medium \
  --out grok-result.json --err grok-stderr.txt
```

예시의 `--model grok`이 어느 ID로 풀렸는지는 `--dry-run`의 `modelRequested`→`model`로 확인한다.

읽기 전용 plan/review는 `--mode plan|review`를 붙인다. 이미지 생성은 `--mode`를 생략하고 `--operation image-generate`와 `--model`·`--out`·`--err`를 함께 전달하며, `--aspect-ratio` 14종(`1:1`·`16:9`·`9:16`·`4:3`·`3:4`·`3:2`·`2:3`·`2:1`·`1:2`·`19.5:9`·`9:19.5`·`20:9`·`9:20`·`auto`), `--input`(최대 3장, 다중 이미지 `image_edit` 전환; 입력 1장과 다른 비율 지정은 단일 편집이 입력 비율로 고정되므로 spawn 전 exit 2 거절), `--image-out`, `--count`(`1..4`, 내장 병렬 도구 호출)를 지원한다(`--background`는 exit 2 거절, 상세는 `references/adapter-grok.md`). 이미지·미디어 분석(`--operation image-analyze`·`media-analyze`)은 거부한다.

- brief는 `--prompt-file`로만 전달된다. stdin에는 넣지 않는다. `-p "프롬프트"` argv는 쓰지 않는다.
- Grok CLI의 `--effort`는 선택값이지만, **리뷰 표준 예시는 가성비 기준 `--effort medium`**을
  명시한다. dispatcher는 이 값을 Grok CLI의 `--effort`로 그대로 전달하며 영수증의
  `effortRequested`에서 요청값을 확인한다. 더 깊은 검토가 필요할 때만 caller가 명시적으로 올린다.
- `--request-json` 구독 생성은 stdout JSON의 `text` 필드를 응답 본문과 stream chunk로 쓴다. 전체 JSON을 본문이나 chunk로 쓰지 않는다.
- Windows에서 PATH에 `grok`가 없으면 `%USERPROFILE%\.grok\bin\grok.exe` fallback.
- 인증은 `grok login` (OAuth, Grok 1.0.5에서 확인). API key 경로는 이 vendor 범위 밖이다.
- JSON `usage` 토큰이 없으면 subscription fail-closed. 전역 규율을 풀지 않는다.
- plan/review는 `--permission-mode plan` + `--tools read_file,grep,list_dir`(Grok 1.0.67 기준). `--tools` 이름이 전부 틀리면 grok은 에러 없이 도구를 연다(grok 1.0.5 기준, `references/adapter-grok.md`). native `plan`이 그 바닥이다.
- **Linked Git worktree의 exact-diff 리뷰:** 이 mode에는 terminal·`git diff`가 없다. worktree의
  `.git`이 파일이면 `list_dir .git`은 실패하고 Grok이 부모 Git 관리 경로로 샐 수 있다. caller는
  brief의 `대상 내용`에 변경 파일 목록과 **exact unified diff 전문**을 넣고, `.git`·부모 repo·
  임의 `.scratch` 탐색 금지를 적는다. 이 증거가 없으면 호출하지 말고 brief를 다시 조립한다.
- plan/review spawn은 하네스 호환 env 13개를 `false`로 강제한다: `GROK_CLAUDE_*` 6, `GROK_CURSOR_*` 6, `GROK_CODEX_SESSIONS_ENABLED` 1. Codex의 나머지 칸은 grok에서 inert. 프로젝트 루트 `CLAUDE.md`는 그래도 남을 수 있다(grok 1.0.5 기준) — 상세는 adapter-grok.md.
→ 호출 전 필수: `references/adapter-grok.md`

### Devin CLI

```bash
node "$CLAUDE_PLUGIN_ROOT/scripts/dispatch.mjs" --vendor devin --operation text \
  --brief brief.txt --cwd <작업 repo> --model swe-2-max \
  --out devin-result.txt --err devin-stderr.txt
```

읽기 전용 계획·리뷰는 `--mode plan|review`를 붙인다. 두 mode는 쓰기 도구를 PreToolUse에서 막는
같은 read-only config를 쓰되 `exec`는 열어 두어 리뷰어가 git·시험을 직접 돌린다(셸은 파일도 쓸 수 있어
쓰기는 brief로 금지하고 사후 관측으로 센다). mode 생략은 차단 hook 없는
config의 전권 자세다. 세 호출 모두 비대화형 `dangerous`를 써 승인 입력을 기다리지 않는다.

- brief는 `--prompt-file` 경로로만 전달하며 stdin과 argv 본문에는 싣지 않는다.
- dispatcher는 `read_config_from`의 agent/editor 여덟 축을 모두 끈 bundled config를 `--config`로
  넘긴다. `devin skills list`에는 Devin 기본 항목만 남고 `devin mcp list`에는 호출자 MCP가 없다(Devin CLI 3000.10.31 기준, `references/adapter-devin.md`).
  프로젝트/사용자 `AGENTS.md` 같은 Devin 상시 지시 문서는 CLI가 운영체제 경로로 직접 읽어 남는다.
- 내부 `--export` 대화 기록에서 읽는 사용량 필드(`vendorUsage`·`actualModels`·`vendorUsageStatus`)는 아래 「영수증 필드와 버전 없는 모델 이름 규칙 (정본)」 절의 Devin 항목.
- 이미지·미디어 operation(`image-analyze`·`media-analyze`·`image-generate`)과 `--effort`는 호출 전에 거부한다. 모델 카탈로그·클라우드 세션·ACP는 이 경로에 없다.
- **모델 — effort는 슬러그 끝으로 고른다.** SWE-2: `swe-2-high` · `swe-2-medium` · `swe-2-max`
  (Free, 262K — Devin CLI 3000.10.31 기준. 슬러그 끝이 effort를 정하므로 버전이 슬러그에 들어간다). 별칭 `swe`는 `SWE-2 High`로 돈다. 영수증 `actualModels`는 참고값이니 정본 절을 보고, 목록 변경은 `devin models list`로 확인한다. 표는 adapter-devin.md 「모델」 절.
- Windows PATH에서 못 찾으면 `%LOCALAPPDATA%\devin\cli\bin\devin.exe`를 찾는다.
→ 호출 전 필수: `references/adapter-devin.md`

## 오래 걸리는 호출 (60초+ 예상: 큰 brief, 병렬 다건)

Bash `run_in_background`로 띄우고 완료 알림 후 결과 수합. 사용자를 기다리게 하지 않는다.
**Bash 도구의 `timeout`을 `7200000`으로 함께 준다.** 백그라운드 작업에도 도구 자체의 시간 한도가 있다
한도에 닿으면 디스패처와 벤더 CLI가 함께 죽어 영수증·산출물 없이
사용량만 쓴다. 이 한도는 디스패처의 `--timeout`과 별개다.
**리뷰에는 300초 같은 짧은 `--timeout`을 절대 주지 않는다.** 30분을 넘는 리뷰도 있다. 기본
3600초는 완료 목표가 아니라 runaway 비용 백스톱이다. 백그라운드 job의 실행 상태와 `--err` 진행을 관찰하고, 종료 뒤 `--out`·exit·영수증을
대조한다. `exit 124`·빈 출력·영수증 부재는 **리뷰 없음이 아니라 실패**이며 findings나 리뷰 증거로
바꾸지 않는다.

## 파일 입력 과업 — 대용량·멀티모달

대용량 텍스트는 파일로 두고 읽을 경로를 지시한다. codex는 로컬 파일을 직접 읽고, agy는
디스패처가 `--cwd`를 `--add-dir`로 허용해 그 안의 경로를 참조하거나, brief를 디스패처가 무-플래그 stdin으로 넣어 받는다.
이미지·오디오·영상 분석은 호출자가 `--operation media-analyze`(또는 하위호환 `image-analyze`)와 `--input <파일>`(반복 가능)을 주면 디스패처가 agy에는 입력 파일의 디렉토리를
`--add-dir`로 허용하고, codex에는 정적 이미지 단독이면 `-i <파일>`(`codex exec`)로, 오디오·영상이 포함되면 `codex app-server --stdio`의 `localImage`·`localAudio`로 전달한다. `--add-dir`·`-i`·`app-server`는 디스패처가 내부에서 조립하는 벤더 인자라 호출자가
직접 주지 않는다. Codex 오디오·영상 입력은 `--model`에 `audio` 입력 모달리티를 광고하는 모델(예: `--model astra`)을 반드시 지정해야 하며, Codex CLI에는 네이티브 영상 디코더가 없어 영상 검수는 디스패처가 `ffprobe`/`ffmpeg`로 장면 전환 우선 키프레임(최대 8장, 2장 미만 클립만 균등 간격 보충)과 64kbps 모노 MP3 오디오를 격리 임시 폴더에 추출해 전달하고 종료 시 삭제하는 **「키프레임과 추출 오디오로 본 검수」** 다(순수 오디오는 `"네이티브 오디오 직접 입력"`, 두 영수증의 `mediaInspection`과 stderr 요약에 그대로 기록; 상세는 각 어댑터 참고).

- 기존 공통 데이터 경계를 그대로 적용한다 — 외부 벤더에 보낼 필요가 있는 파일만 허용한다
- **입력 과업의 성공 판정은 회신이 실제 파일 내용을 반영하는지로** 한다. 파일명만 읊거나
  "파일을 볼 수 없다"고 답한 것은 실패이며, 산출 과업의 파일 존재 판정과 구분한다

## 파일 산출물 과업 — 공통 규칙만 (벤더 행동은 바뀔 수 있으니 이상하면 재확인)

텍스트가 아니라 **파일**을 만들어야 하는 과업. 채널별 호출 조건과 산출물 위치는 각 어댑터를 따른다.

### 3b. 이미지 생성 (`--operation image-generate`) 공통 옵션과 비율 정합

`--operation image-generate`는 **Codex·AGY·Grok** 세 구독 CLI 벤더를 지원하며(`--mode` 생략 필수; Claude·Devin 및 다른 `--operation`에 이미지 생성 전용 플래그를 주면 spawn 전 `exit 2` 거절), 여섯 옵션을 통합 이름으로 제공한다.

| 옵션 | 지원 벤더 및 허용 값 | 비고 |
|---|---|---|
| `--aspect-ratio <비율>` | **AGY**: `1:1`·`2:3`·`3:2`·`3:4`·`4:3`·`9:16`·`16:9` (생략 시 `1:1`)<br>**Grok**: `1:1`·`16:9`·`9:16`·`4:3`·`3:4`·`3:2`·`2:3`·`2:1`·`1:2`·`19.5:9`·`9:19.5`·`20:9`·`9:20`·`auto` (생략 시 `auto`)<br>**Codex**: `1:1`·`16:9`·`9:16`·`4:3`·`3:4`·`3:2`·`2:3`·`auto` (생략 시 `auto`) | 미지원 비율 값은 spawn 전 `exit 2`로 거절하고 해당 벤더 허용 목록을 stderr에 안내 |
| `--background <모드>` | **Codex 전용**: `transparent`·`opaque`·`auto` | Grok·AGY에 주거나 `transparent`를 `.jpg`/`.jpeg` `--image-out`과 함께 주면 spawn 전 `exit 2` 거절 |
| `--input <파일>` | 반복 가능(`.png`·`.jpg`·`.jpeg`·`.webp`·`.gif`, 파일당 50MB 이하): **Codex 최대 5장**, **Grok·AGY 최대 3장** | AGY는 입력·출력 부모 폴더를 `--add-dir`에 자동 추가(Grok 세션은 `--add-dir`를 받지 않고 `--cwd`로만 열림). Grok에서 `--input` 1장과 입력 픽셀 비율과 다른 `--aspect-ratio`(`auto` 제외)를 함께 주면 단일 편집이 입력 비율로 고정되므로 spawn 전 `exit 2` 거절(입력 그림 2장 이상 또는 Codex/AGY 사용 안내) |
| `--image-out <파일>` | `.png`·`.jpg`·`.jpeg`·`.webp` 목표 경로 (`--brief`·`--input`·`--out`·`--err`·영수증 경로와 충돌 시 `exit 2`) | `--count 1`(또는 생략)은 `<dir>/<stem><ext>`, `--count 2..4`는 `<dir>/<stem>-1<ext>`..`<dir>/<stem>-N<ext>`로 저장. Codex는 `--cwd` 안의 경로를 준다. |
| `--count <1..4>` | 정수 `1..4` (범위 밖·비정수는 spawn 전 `exit 2` 거절) | **Grok**은 1회 실행 안에서 내장 병렬 도구 호출로 처리하고, **Codex·AGY**는 디스패처가 내부 순차 반복 호출(`1..N`)로 생성 |
| `--no-image-enhance` | 값 없는 불리언 플래그 (`image-generate` 전용) | 기본 켜짐인 `references/image-craft.md` 비파괴 프롬프트 개선 래퍼를 이번 호출에서만 끈다. 다른 `--operation`에 주면 spawn 전 `exit 2` 거절 |

- **기본 프롬프트 개선 래퍼(`imageEnhance`)**: `--operation image-generate` 호출은 기본값으로 켜져 있으며, 원 요청 바이트를 `<user-brief>` 안에 무손상으로 보존한 채 `references/image-craft.md` 전문과 규칙(빈 `8K`/`UHD` 버즈워드 강제 삽입 금지·원문 어휘 보존, 사진형에만 카메라·렌즈·필름스톡 어휘 적용하고 비사진형은 시점·프레이밍·매체 질감만 서술, 시대·화법 등록부가 모호할 때 원문에 없는 고전 재료·기법 과잉 구체화 금지, CLI 제어 옵션 우선)을 `<second-opinion-image-enhance>` 래퍼로 결합해 세 벤더에 전달한다(CLI 제어 옵션과 병용해도 `<user-brief>`는 한 번만 감싼다). `text`·`image-analyze`·`media-analyze` 입력은 바이트 단위로 바뀌지 않고 `imageEnhance` 필드가 붙지 않는다.
  - **끄기와 우선순위**: 호출별 `--no-image-enhance`(직접 `run()`은 `imageEnhance: false`, 비-불리언은 `exit 2`) 또는 상시 `~/.second-opinion/config.json`의 `"imageEnhance": false`로 끌 수 있다. 우선순위는 **CLI > `config.json` > 기본 ON**이며, 설정 파일 부재·파손·비-불리언 값은 fail-open으로 기본 ON을 유지한다.
  - **이중 래핑 차단과 실패 처리**: 본문에 이미 `<second-opinion-image-enhance` 또는 `<second-opinion-image-control` 마커가 있으면 원본 바이트를 그대로 통과시킨다(`enabled: true, applied: false, reason: "already-wrapped"`). 활성 상태에서 템플릿 읽기 실패가 나면 조용히 건너뛰지 않고 `exit 3`으로 실패한다.
  - **영수증·`--dry-run` 기록**: `image-generate`의 raw·portable(`schemaVersion: 2`) 영수증과 `--dry-run` JSON은 `imageEnhance { enabled, applied, reason, template, templateSha256 }`를 기록한다(`reason`은 `"default"`·`"cli-flag"`·`"config"`·`"already-wrapped"`, `template`은 적용 시 `"image-craft@<LF정규화 SHA-256 앞 12자>"`·미적용 시 `null`).

- **정확한 비율 맞춤(가운데 자르기와 원본 보존)**: 명시한 `--aspect-ratio`(`auto` 제외)와 실제 생성 이미지의 픽셀 비율이 `0.5%` 넘게 어긋나면(참고 이미지 비율 끌림이나 벤더 프리셋 비율 스냅 포함), 세 벤더 공통으로 원본을 `<dir>/<stem>.original<ext>`(다중 장수는 `<dir>/<stem>-i.original<ext>`)에 먼저 보존한 뒤 로컬 `ffmpeg` 가운데 자르기(`center crop`, PNG는 RGBA 알파 보존)로 정확한 비율 파일을 목표 경로에 기록하고 순수 Node 바이너리 헤더 파서로 픽셀 크기를 재검증한다(검증 실패 시 fail-closed `exit 4`). raw 영수증(`SECOND_OPINION_RECEIPT`)은 `imageGenerate`에 요청 옵션과 파일별 `width`·`height`·`format`·`cropped`·`originalPath`를 기록한다.
- **그림이 없을 때 까닭**: 거절·한도 소진으로 그림을 만들지 못하고 `exit 0`으로 끝난 호출(목표 파일 부재·미갱신, Grok 장수 부족(1장 `--image-out` 생략 포함))은 답이 비어 있지 않으면 `exit 4` 검증 실패 줄 직후 stderr에 `dispatch image answer (<vendor>, no image; full text in --out or stdout): ...` 한 줄을 낸다. `*API_KEY`·`*TOKEN`·`*SECRET`·`*PASSWORD` 환경변수 값을 먼저 가린 뒤 공백·제어문자(C1 `\x80-\x9f` 포함)를 한 칸으로 정리하고 최대 1,024자(초과 시 앞뒤 보존 ` [...] `)로 자르며, 영수증에는 본문을 싣지 않는다. 단일 실행(Grok, Codex·AGY `--count 1`)은 `--expect-output` 검사가 먼저라 토큰이 빠지면 이 줄 없이 `exit 4`이고, Codex·AGY `--count 2..4`는 회차별 그림 검사가 먼저라 그림이 빠지면 이 줄이 나오고 누락 토큰 줄은 없다. Codex·AGY stdout이 1 MiB 캡처를 넘어 일부가 버려지면 본문 대신 `answer exceeds the 1 MiB capture limit; not shown here` 고정 문구만 낸다(Grok은 UTF-16LE/BE BOM 포함 검증된 JSON 봉투의 `text`에서 읽는다). 그림이 이미 있는 실패(헤더 손상·비율·알파 실패)와 성공 호출에는 붙지 않는다.
- **성공 판정은 벤더의 주장이 아니라 파일 존재로** — 실제 아티팩트 위치를 직접 확인하고,
  사용자에게 검증된 실경로(또는 복사해 둔 최종 경로)를 보고한다
- 산출물을 사용자가 원한 위치까지 옮기는 것이 어댑터의 일 — "벤더 폴더에 있어요"로 끝내지 않는다
- 검증은 **실제 사용 방식 그대로** 한다 — 편한 대체 환경은 거짓 통과를 낸다(예: http 서버에서 통과해도 `file://` 더블클릭에서는 실패할 수 있다).
- 이미지 등 시각 산출물은 최종 경로 확인 후 **Read 도구로 사용자에게 표시**한다.
- Codex 이미지 생성 레시피는 `references/adapter-codex.md`를, Antigravity 이미지 생성 레시피는 `references/adapter-antigravity.md`를, Grok은 `references/adapter-grok.md`를 호출 전 읽을 것.
- **이미지 생성 프롬프트 크래프트**: 디스패처는 `image-generate` 호출에 `references/image-craft.md`(벤더무관 크래프트)를 기본으로 비파괴 래핑한다. 이미 다듬은 프롬프트에 래퍼를 빼려면 `--no-image-enhance` 또는 `~/.second-opinion/config.json`의 `"imageEnhance": false`를 사용한다. **네거티브 프롬프트는 벤더별 지원이 달라**(Codex 내장 `image_gen`은 별도 매개변수 없음) 일괄 권장하지 않는다 — image-craft.md §5(빼기)와 어댑터별 주의를 따를 것.

## 벤더 불능 시 — 원칙만

사용자가 벤더를 **지명**했다면("코덱스로 점검해줘") 그 벤더 자체가 요구사항이다.
지명한 순간 그 벤더의 계정을 쓰고 있다는 뜻이므로, **복구를 강하게 안내하고 재시도를
기본 흐름으로 삼는다.** 조용히 다른 리뷰어로 대체하지 않는다.

1. **실패를 정확히 보고** — 미설치인지 / 인증 만료인지 / 에러 원문 핵심 한 줄
2. 복구 커맨드는 지명 벤더의 어댑터를 따른다: Codex는 `references/adapter-codex.md`, Antigravity는 `references/adapter-antigravity.md`, Claude는 `references/adapter-claude.md`, Grok은 `references/adapter-grok.md`, Devin은 `references/adapter-devin.md`.
3. **"로그인 끝나면 말해줘 — 바로 재시도할게"** 로 마무리. 여기서 턴을 끝내는 것이
   정답이다(사용자 손이 필요한 단계).
4. **대체 리뷰는 사용자가 동의할 때만** — 다른 벤더 제안은 가능하나, Claude 자체
   리뷰로의 대체는 교차 검증 목적 자체가 무너진다는 점을 반드시 밝히고 제안한다.

벤더를 지명하지 않은 요청("다른 AI 시각으로")이라면 가용한 벤더로 라우팅하면 된다.

## 결과 전달 원칙

1. **벤더 출력은 "그 벤더의 견해"로 전달** — 진실로 relay하지 않는다. 중요한 지적은 가능하면 직접 재확인(파일 대조·간단 실행) 후 "직접 확인됨/벤더 원문" 라벨을 붙인다.
2. 원문 왜곡 금지 — 핵심 findings는 요약하되 severity와 근거를 보존한다.
3. "이상 없음"은 약한 신호다(특히 Gemini는 false-negative 편향) — "문제를 못 찾았다"이지 "문제가 없다"가 아님을 한 줄로 명시한다.
4. 실패(timeout·auth·빈 응답)는 그대로 보고 — 성공한 척 금지.
5. 벤더 stderr/에러를 사용자에게 relay할 때만 32자 이상 연속 토큰을 `[REDACTED]`로 마스킹한다 — 정상 산출물·벤더 입력·로컬 파일 접근에는 적용하지 않는다(해시·ID 오탐 주의).
6. **실행 영수증** — 벤더를 부른 뒤 한 줄로 관측을 남긴다: **요청 벤더·모델 → (알면) 실제 응답 backend → exit/timeout 상태 → 모델 대체가 거부됐으면 그 사실**. "요청 = 실행"을 가정하지 말고 실제 벌어진 것을 적는다 — 라벨 오형식 silent-ignore(모델이 조용히 계정 기본값으로 강등)를 영수증으로 드러내려는 것이다. 순서는 위대로 고정하되 사람이 읽는 한 줄이면 된다(엄격 `Key: Value` 스키마는 불필요). 호출자가 지정 모델이 실제로 불렸는지 확인하는 근거는 이 영수증이지만, 벤더가 보고한 모델 이상을 입증하지는 않는다. 파일 영수증은 opt-in이며 `SECOND_OPINION_RECEIPT`에 JSONL 경로를 설정한다. `vendorUsage`·`vendorUsageStatus`·`actualModels`는 벤더마다 남기는 것이 달라 아래 「영수증 필드와 버전 없는 모델 이름 규칙 (정본)」 절이 정본이고, `actualModels`는 참고값이라 모델이 바뀌었는지 판단하는 근거로 영수증 하나에 기대지 않는다. **동시 dispatch 호출마다 서로 다른 `--err` 경로를 사용한다** — 경로를 재사용하면 뒤 호출의 truncate와 앞 호출의 append가 `session id:`를 섞어 사용량을 잘못 귀속시킬 수 있다.
   선택적 기대 token 호출(`--expect-output` 또는
   `--expect-output-file`)은 영수증의 `outputCheckStatus`에 `matched`·`missing`·
   `not-requested`·`not-evaluated` 중 하나를 남기고, raw·portable 양쪽의 항상 존재하는
   `outputChecks`에는 준 순서대로 원문 token과 `matched`·`missing` 상태를 남긴다. token을
   요청하지 않으면 `outputChecks`는 빈 배열이 아니라 `null`이다.
7. **portable 영수증** — raw 영수증은 재현용 locator를 보존하므로 저장소 밖에 둔다.
   `SECOND_OPINION_PORTABLE_RECEIPT`는 raw와 독립적으로 opt-in하는 누적 JSONL sink다. 닫힌
   typed emitter가 raw를 필터링하지 않고 조립해 **디스패처가 소유한 locator 필드**를 구조적으로
   배제한다. `hostIsolation`의 dispatcher 소유 config 경로와 검증된 Claude 거부 규칙 목록도 portable 행에서는 안정적인 bundled label이다.
   자유 형식 vendor 문자열에는 민감한 텍스트가 남을 수 있으므로 공개 공유 전 내용을
   검토해야 한다.
   완료된 dispatch는 설정된 각 sink에 append를 한 번씩 독립 시도한다. portable I/O 실패는
   경로 없는 고정 경고만 남기는 fail-open이며 다른 sink나 dispatch exit를 바꾸지 않는다.
   정규화 후 같은 경로 또는 이미 존재하는 같은 파일은 spawn 전 exit 2지만, 이는 보안 경계가
    아닌 평범한 오설정 방지다. 디스패처 자체의 exit 집합은 `0`·`2`·`3`·`4`·`124`(실패한 벤더 자식은 자기 코드, 예: `1`. Codex 오디오·영상 `app-server` 호출의 프로토콜 오류·turn 실패는 자식이 0이 아닌 코드로 끝나지 않았으면 `1`)이고,
    자식이 성공해 기대 출력 검사 등까지 통과해 0이 될 plan/review의 변경 관측·관측 실패에는 각각 `5`·`6`이, `bypassPermissions`를 요청한
    claude 호출의 실제 권한 모드가 다르거나 확인되지 않으면 `7`이 추가된다(이미 4나 자식 실패 코드가 정해졌으면 그 코드가 유지된다). `ts`는
   타임스탬프일 뿐 상관 키가 아니다. 원자성·동일 행수·순서·행별 짝짓기와 항상 두 행을 보증하지 않는다.
   sink 해석 순서는 환경변수 > `~/.second-opinion/config.json`의 `receipt`·`portableReceipt` >
   없음이다. config가 없거나 깨졌으면 fail-open으로 무시하고 기본 경로를 만들지 않는다. config의
   정적 포인터와 실제 누적 JSONL 파일은 별개이며, 디스패처는 드라이브나 저장 위치 정책으로 경로를
   거부하지 않는다(기존 입출력 충돌 가드는 적용). `--lens-id`/JSON `lens_id`는 해석 없이 양쪽
   영수증에 기록하고 미지정이면 `null`이다.

## 릴리스 모델 목록 조회

`node <dispatch.mjs> --list-models`는 네트워크 호출이나 갱신 없이 JSON을 출력한다. `release`는 릴리스 스냅샷이며 `execution`은 현재 로컬 원천이다. Codex는 활성 `CODEX_HOME`의 `models_cache.json`, 그 밖의 카탈로그 벤더는 통합 캐시를 읽는다. `network: not-used`와 `connectivity: unknown`은 접속 상태를 측정하지 않았다는 뜻이다. 상태는 `ok`, `empty`, `missing`, `corrupt`, `unavailable`, Devin의 `direct-only`로 표시한다. 모든 원천이 `ok` 또는 `direct-only`면 exit 0, 그 외는 exit 1, 추가 인자는 exit 2다. 등재는 실호출 성공을 뜻하지 않는다.

## 영수증 필드와 버전 없는 모델 이름 규칙 (정본)

이 절이 영수증 필드(`vendorUsage`·`vendorUsageStatus`·`actualModels`·`cachedInputTokens`·`retryAfter`·`isolationNotice`·`imageEnhance`)와 모델 이름 계약의 정본이다. `node "$CLAUDE_PLUGIN_ROOT/scripts/dispatch.mjs" --help`가 같은 계약을 영어로 짧게 말한다. README 두 편과 `references/*.md`는 이 절을 가리킨다. 이 절과 `--help`가 어긋나면 코드(`scripts/core/receipt.mjs`·`scripts/core/orchestrator.mjs`·`scripts/core/cli-executor.mjs`·`scripts/core/resolve.mjs`·`scripts/adapters/*.mjs`·`scripts/adapters/api/registry.mjs`·`scripts/generation-dispatch.mjs`·`scripts/generation/provider-registry.mjs`·`scripts/generation/errors.mjs`·`scripts/portable-receipt.mjs`)가 맞는 쪽이다.

### 영수증 필드

- **`vendorUsage`·`vendorUsageStatus`** — `vendorUsage`는 벤더가 알린 사용량이다. 사용량을 못 읽거나 벤더(provider)가 주지 않으면 `null`이고, 이유는 `vendorUsageStatus`가 남긴다. `null`은 호출하지 않았다는 뜻이 아니라 수집하지 못했다는 뜻일 수 있다(호출 여부는 `invoked`). 벤더별로는 이렇다.
  - **Codex** — Codex 자신의 세션 로그(rollout)에서 읽은 실측 토큰(입력·캐시된 입력·출력·추론·총계·컨텍스트창·쿼터 소진율)과, rollout에 `token_usage_record` 모델명이 기록된 경우 참고값 `actualModels`. `codex exec`는 `--err`의 세션 ID로, `codex app-server` 미디어 호출은 수신한 스레드 ID(및 `--err` 기록)로 세션 로그를 제때 찾았을 때 남는다.
  - **Claude·Grok** — result JSON의 token usage·cost. 캐시는 `cacheCreationInputTokens`·`cacheReadInputTokens`로 따로 남고 `cachedInputTokens`는 없다(portable에서는 `null`).
  - **Devin** — 내부 `--export` transcript의 `final_metrics`에서 스텝별 합계 prompt/completion/cache token과 session ID를 읽는다(Devin CLI 3000.10.31 기준). 한 프롬프트의 크기가 아니라 모든 step의 합계다. `total_prompt_tokens`→`inputTokens`, `total_completion_tokens`→`outputTokens`, `total_cached_tokens`→`cachedInputTokens`, prompt+completion→`totalTokens`, `session_id`→`vendorUsage.sessionId`로 대응한다. transcript를 읽지 못하면 `vendorUsage`가 `null`이고 이유가 `vendorUsageStatus`에 남으며, 이 실패가 이미 성공한 자식 결과를 실패로 바꾸지는 않는다.
  - **agy** — 토큰을 수집하지 않아 `vendorUsage`는 `unsupported-vendor`로 빈다.
  - **API provider** — provider가 usage를 주면 입력·출력·합계만 표준화해 남기고, 주지 않으면 `null`이다(성공이면 `vendorUsageStatus`는 `not-reported`).
- **`actualModels`·`reportedModel`** — 세 가지가 계약이다. ⓐ `actualModels`는 벤더가 보고한 모델 이름이 있을 때만 남는 참고값이고, 없거나 읽지 못하면 `null`이다. 디스패처가 백엔드를 검증한 값이 아니다. ⓑ 모델이 바뀌었는지 판단하는 근거로 영수증 하나에 기대지 않는다. 영수증 `model`도 호출자가 준 이름에서 디스패처가 해석·전달한 ID일 뿐 실제로 돈 모델의 증명이 아니다. ⓒ 모든 raw·portable 영수증(CLI·API)은 `modelRequested`(입력)·`model`(해석)·`reportedModel`(벤더 보고 문자열 또는 `null`) 세 이름을 모두 기록한다. CLI의 `reportedModel`은 `vendorUsage.actualModels`가 정확히 1개일 때 그 문자열이고 그 외(0개·복수·AGY 미보고)는 `null`이며 `vendorUsage.actualModels` 배열 원문은 보존된다. API는 `modelRequested`·`requestedModel`(둘 다 입력)·`model`(해석)·`reportedModel`(보고 또는 `null`)을 남기고 `modelReported` enum(`"observed"|"none"`)은 불변이다.
- **`cachedInputTokens`와 토큰 비교** — 영수증끼리 사용량을 비교할 때 `totalTokens`를 그대로 쓰지 않는다. 캐시 입력이 포함되고 캐시분은 할인되기 때문이다. `cachedInputTokens`를 기록하는 CLI 영수증(Codex·Devin)에서만 다음 기준으로 비교한다.

  ```
  비교 기준 = (inputTokens - cachedInputTokens) + outputTokens
  ```

  `reasoningOutputTokens`는 `outputTokens`의 내역이므로 따로 더하지 않는다(OpenAI usage 규약, codex-cli 0.169.0에서 필드 존재 확인). 이 식은 토큰 수를 세는 것이지 가격이 아니므로 모델별 요율로 따로 가중한다. Claude·Grok·agy 행에는 이 식을 쓰지 않는다(Claude·Grok은 `cacheCreationInputTokens`·`cacheReadInputTokens`로 따로 남기고, agy는 사용량이 없다). API provider 영수증은 usage가 있으면 raw·portable 모두 `cachedInputTokens`가 `null`이고(provider가 usage를 주지 않으면 `vendorUsage` 자체가 `null`) 디스패처는 provider가 알린 캐시량을 보존하지 않으므로, 이 식을 API에 옮기지 않는다. 캐시 할인이 반영되지 않은 값이라 CLI와 같은 기준이 아니고, 옮기면 캐시 입력을 이중으로 차감할 수 있다.
- **`isolationNotice`** — `--mode`를 생략(`default`)하고 실제 호스트·호출자 격리 축이 하나도 활성화되지 않았을 때만(`--no-host-hooks`·`--no-host-docs` 미지정, Claude `--safe-mode`·차단 축 없음, Devin bundled config 없음) raw·portable 양쪽 영수증에 `"격리 없음"`으로 기록되고 stderr에 `[dispatch] 격리 없음` 한 줄이 출력된다. 명시적 `--mode plan|review`나 호스트 격리가 켜진 호출, 비유효 `mode` 거절 행, 벤더 인자를 조립하기 전에 끝난 행(필수 인자 누락·지원하지 않는 조합 같은 검증 거절, 준비 단계의 파일 입출력 실패), `--request-json` 생성 경로 행, 직접 `run()`에 `mode: "default"`를 넘긴 행에는 이 필드가 없다.
- **`retryAfter`** — HTTP 생성 경로의 실패 response와 raw 영수증은 **마지막 시도의** `retryAfter: { observed, value }`를 남긴다. `value`는 수신한 `Retry-After` 원문 문자열이고 그 안의 비밀값만 가린다. `observed: true`이면서 `value: null`이면 `Retry-After` 헤더가 없었다는 뜻이다. `observed: false`는 응답 헤더를 관측하지 못했다는 뜻이다. 재시도 끝에 성공한 호출의 영수증은 값을 기록하지 않고 `false`로 두므로 관측 실패의 증거가 아니다.
- **`imageEnhance`** — `--operation image-generate` 호출에서만 raw·portable(`schemaVersion: 2`) 영수증과 `--dry-run` JSON에 일관되게 기록되는 5필드 객체 `{ enabled, applied, reason, template, templateSha256 }`다(`text`·`image-analyze`·`media-analyze`·`--request-json`에는 없다). `reason`은 `"default"`·`"cli-flag"`·`"config"`·`"already-wrapped"` 4종 닫힌 열거형이다. `applied: true`이면 `enabled: true`·`reason: "default"`이고 `template`은 `"image-craft@<LF정규화 SHA-256 앞 12자>"`, `templateSha256`은 같은 LF 정규화 SHA-256 해시다. 미적용(`applied: false`)이면 `template`·`templateSha256`은 모두 `null`이며, `enabled: false`는 `"cli-flag"` 또는 `"config"`, `enabled: true`는 `"default"`(실행 전 실패 포함) 또는 `"already-wrapped"`다. 상세 동작과 끄기 우선순위는 위 「3b. 이미지 생성」 절과 `scripts/operations/image-generate.mjs`·`scripts/portable-receipt.mjs`를 따른다.
- **`failureClass`·`failureActor`·`remedy` (CLI 실패 표면화)** — `exit !== 0`인 CLI 호출은 stderr `[dispatch]` 요약줄에 `class=... actor=... remedy=...`를 붙이고 raw·portable 영수증에 세 필드를 모두 채운다(`exit=0`과 `--dry-run`은 세 필드 모두 `null`). 모든 진단 `remedy`·발췌는 비밀값 가림(`core/redact.mjs`)을 먼저 수행한 뒤 제어문자를 공백으로 바꾸고 1,024자로 자른다. 벤더별 진단 훅은 Codex `input_too_large`(`bad-invocation`/`caller`)·`models_cache.json` 스키마 손상(`vendor-state-corrupt`/`dispatcher`, 수동 백업·삭제 명령만 안내하고 자동 수정·재실행 없음), AGY `RESOURCE_EXHAUSTED`/429(`rate-limited`/`vendor`, 자동 전환 없음)·헤드리스 거부(`auth-failed`/`caller`), Claude `exit=7` 권한 모드 불일치/미확인(`auth-failed`/`user`)·`vendor-reported-error`(`vendor-error`/`vendor`), Grok HTTP 403 `personal-team-blocked:spending-limit`(`auth-failed`/`user`, 1 MiB 초과 JSON 본문 미검사), Devin `Upgrade to Pro`(`auth-failed`/`user`)를 판별하며, 전용 종료(`exit=124` `no-output-timeout`/`caller`, `exit=5` `unclassified`/`vendor`, `exit=6` `unclassified`/`dispatcher`, `--expect-output` 누락 `invalid-response`/`vendor`, spawn 전 `exit=2/3` `bad-invocation`/`caller` 또는 `executable-not-found`/`user`)도 정렬한다. 미분류 CLI 실패는 `unclassified`/`caller`로 남기며 stderr와 raw 영수증에는 `--err` 경로 포인터(미지정 시 미지정 안내)를, portable `remedy`에는 로컬 경로가 없는 고정 문구만 기록한다. Grok JSON 응답은 UTF-16LE/BE BOM을 모두 디코딩하며 홀수 바이트·잘린 버퍼는 예외 없이 `invalid-json`으로 처리한다.

### 모델 이름 계약 넷

`--vendor`를 박으면 벤더는 바뀌지 않는다. 그 위에서 호출자가 기댈 수 있는 것은 아래 넷뿐이다. 이름이 풀리는 세부 분기는 코드(`scripts/core/resolve.mjs`의 `resolveVendorModelAlias`·`latestBareModel`)가 정본이며 문서에 옮기지 않는다.

1. **가족 이름은 최신으로 풀리도록 되어 있다.** 버전 없는 순수 영문자 가족 이름(`sol`·`luna`·`terra`·`astra`, `opus`·`sonnet`·`fable`·`haiku`, `grok`, `helium`, `hydrogen`, `flash` 등)은 CLI와 `--request-json` HTTP API가 공통 `latestBareModel` 엔진으로 그 계열의 최신 카탈로그 모델로 풀리도록 되어 있다. 다만 카탈로그 상태에 따라 다른 ID로 풀리거나 쓴 그대로 갈 수 있다(`--vendor` 생략 자동 라우팅은 구독 CLI 카탈로그만 탐색하며 `pro`·`flash`는 제외된다). 최단 본 모델(effort 미분리 경로는 변형 꼬리 없는 본 모델)을 우선해 `image`·`tts`·`lite`·`mini`·`fast`·`luna`의 `pro` 같은 다른 종류가 본 모델을 덮지 못하게 한다. 출시 단계 꼬리(`preview`·`exp`·`experimental`·`beta`·`alpha`·`rc`)는 본 모델과 같은 종류로 버전을 비교하고 버전이 같으면 정식판(단계 꼬리 없음)을 고르며, 후보 계열이 둘 이상이면 provider 선언 접두사(`gemini`는 `gemini-`)로 먼저 좁히고, 그래도 서로 다른 종류만 남거나 단계 꼬리끼리 동률이면 모호로 보아 원문을 그대로 보낸다.
2. **실제 ID는 직접 확인한다.** 어느 ID로 풀렸는지는 호출 전에 `--dry-run` 출력의 `modelRequested`→`model`로, 호출 뒤에 영수증의 `model`로 확인한다(raw·portable 영수증은 `modelRequested`·`model`·`reportedModel`, API 응답은 `requested_model`·`model`·`reported_model` 기록).
3. **재현이 필요하면 전체 ID를 쓴다.** 정확한 전체 ID(`gemini-helium`·`gemini-4-helium`·`gemini-3.8-flash` 등)는 HTTP API에서 목록 조회 0회로 원문 그대로 나간다.
4. **자동 라우팅은 모르는 이름을 거절한다.** `--vendor`를 생략했는데 카탈로그에 맞는 모델이 없으면 디스패처가 실행 전에 exit 2로 거절한다(`unknown model for automatic vendor routing`, `scripts/core/resolve.mjs`의 `resolveModelRouteDetailed`).

예외는 둘이다. AGY의 Gemini 4 이름은 AGY가 정식 ID만 받아서 따로 정해진 허용·거부 규칙을 쓰며(규칙은 `--help`의 Gemini 4 절 한 곳이 정본이다), Devin 슬러그는 해석 없이 그대로 전달된다. `--request-json` HTTP API의 계열 이름은 동적 `/models` 목록(실패·빈 목록 시 `~/.second-opinion/api-model-catalog-v1.json` 캐시 폴백, 캐시도 없거나 미일치·여전히 모호 시 원문 통과)을 쓰며 통합 CLI 카탈로그(`model-catalog-v1.json`)를 건드리지 않는다.

## 리뷰 셸 안전과 사후 관측

Claude plan/review의 셸은 직접 `git push/reset/clean/checkout/restore/switch/rm/commit/merge/rebase`, `branch -d/-D/--delete`, 변경하는 `stash`(인자 없음·옵션으로 시작하는 형태·push/save/pop/apply/drop/clear/branch), PowerShell `Remove-Item`·`rm/del/ri/erase/rd/rmdir`, Bash `rm/rmdir`를 거부한다. `git stash`의 help·version 형태(`-h`·`--help`·`--version`)도 거부된다 — argv 여유를 지키려는 의도된 대가이며, 도움말은 `git help stash`로 본다. 거부 규칙은 줄 맨 앞에 오는 명령과 `&`·`;`·파이프 뒤 조각으로 붙은 명령을 겨냥하며(예: `echo ok; git push`는 막히고 `echo ok && git push`는 이 규칙에 걸리지 않는다) 거부한 명령은 `permission_denials`에 남는다. 같은 호출의 다음 명령은 계속된다. git 읽기(`diff/log/status/show/rev-parse/blame/ls-files`, 브랜치 목록, stash list/show, `git -C` 읽기), PowerShell 읽기와 파이프, `node --test`·`node`·`node -e`, `Set-Content`·`Out-File`·리다이렉트·`New-Item`·`Copy-Item`·`Move-Item` 쓰기는 승인 없이 된다. 중첩 `cmd`/PowerShell/Node, .NET 삭제, 변경 하위 명령 앞의 `git -C`/`git -c`는 직접 규칙을 우회한다. 나머지는 brief의 금지 지시와 사후 관측이 맡는다. `--no-host-shell`은 셸과 permission mode를 제거한다.

모든 벤더의 live `--mode plan|review`는 cwd Git 트리의 시작과 끝을 비교한다. 생김·바뀜·지워짐·스테이징, HEAD·브랜치 변경을 세며 기존 미커밋 파일은 다시 바뀌어야 센다. 호출 자신의 `--out`·`--err`와 영수증 파일, 무시 파일과 종료 전에 원복된 변경은 제외된다. 추적하지 않는 중첩 Git 저장소·하위 모듈의 안쪽은 관측·복사하지 않는다. 커밋된 상태 그대로인 파일은 호출 전에 복사하지 않고 변경·삭제 때 호출 시작 시 커밋에서 Git이 되살린 내용을 보존한다. 줄바꿈·필터 변환 때문에 이 보존본은 호출 전 작업 트리 바이트와 다를 수 있다. 기존 미커밋 파일과 추적되지 않는 파일의 보존본은 호출 전 바이트 그대로다. `unchanged`·`changed`·`unavailable`(Git 아님)·`failed`(이유) 중 하나이고, `changed`는 리뷰어가 바꿨다는 귀속 판단이 아니다. raw 영수증은 경로·종류·HEAD/브랜치 전후·실패 이유와 바뀌거나 지워진 파일의 호출 전 내용 보존본 위치(기존 미커밋 내용 포함)를 남긴다. 관측 실패에서도 이미 떠 둔 보존본은 남긴다. 보존본이 남은 호출은 `~/.second-opinion/worktree-preservations.jsonl`에 그 위치와 시각을 쌓으며, 완료된 관측에서는 관측된 변경의 보존본만 남기고 자동 복원하지 않는다. 로그 쓰기 실패는 관측 결과와 경로를 유지한 채 따로 알린다. portable 영수증에는 결과와 변경 경로 수만 남으며 경로·보존본·실패 이유는 없다. `changed`는 stderr에 결과·개수와 HEAD·브랜치 변화, `failed`는 결과·이유를 한 줄로 낸다. 성공한 자식이 기대 출력 검사 등까지 통과해 0이 될 호출에서 `changed`는 exit 5, `failed`는 exit 6으로 기존 0·2·3·4·124와 구별된다(이미 4가 된 호출은 4를 유지하고, `bypassPermissions`를 요청한 claude 호출의 실제 권한 모드가 다르거나 확인되지 않아 exit 7이 되면 7이 5·6보다 앞선다). 자식 실패·타임아웃은 원래 exit을 유지하고 관측은 영수증·stderr에 남긴다. `--out`은 유지된다. mode 생략·`--dry-run`에는 관측 결과가 없다.

무시 파일, 추적하지 않는 중첩 Git 저장소·하위 모듈의 안쪽, cwd Git 저장소 밖 파일은 관측·보존하지 않아 이 기능으로 호출 전 내용을 되찾을 수 없다.
