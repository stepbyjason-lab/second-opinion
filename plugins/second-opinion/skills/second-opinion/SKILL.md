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

**버전 0.9.27** — 소비자 호환 기준. 능력: 의견·오프로드·이미지 생성·멀티모달 입력·실행 영수증·기계적 라우팅(디스패처). SuperGrok 구독 CLI `grok`과 Devin CLI `devin`. (정본 버전은 `plugin.json`.)

이 스킬은 **아무것도 차단하지 않는다** — 중개(relay)만 한다. 디스패처는 커맨드 정합성을 위한 도구일 뿐이다. "Claude가 디스패처를 반드시 거치게" 강제하는 것은 **부르는 쪽(caller)의 책임**이다 → [references/enforcement.md](references/enforcement.md).

## 설치 경로 확인

- 호스트가 제공한 available-skills 카탈로그의 root alias와 상대 경로를 **그대로 결합한 경로**가 정본이다. marketplace/plugin 이름이 캐시 경로에서 반복되어도 정상 구조일 수 있으므로, 경로를 추측해 한 단계를 제거하거나 버전 경로를 재구성하지 않는다.
- 카탈로그 경로는 먼저 `Test-Path -LiteralPath`·`Get-Item -LiteralPath` 또는 직접 읽기로 확인한다. Windows PowerShell 5.1에서는 `rg --files ... | rg '...$'`가 CRLF 때문에 빈 결과를 낼 수 있으므로 부재 판정에 쓰지 않는다. 탐색이 필요하면 `rg --files <root> -g 'SKILL.md' -g 'dispatch.mjs'`처럼 한 프로세스에서 glob을 적용하거나 `Select-String`을 사용한다.
- 정본 경로의 직접 확인이 실패했을 때만 스킬을 읽을 수 없다고 보고한다. 검색 결과가 비었다는 이유만으로 설치 누락이나 카탈로그 오류라고 단정하지 않는다.

Claude Code 안에서 **다른 벤더의 AI**를 일상어로 부려 쓴다. Codex Desktop 등
비-Claude 호스트에서도 동작한다 — 호스트별 상세·정확한 호출법은 아래 fast-path의
벤더별 어댑터 참고를 볼 것. 쓰임은 세 축:

1. **의견** — 산출물을 다른 벤더의 눈으로 점검. 같은 벤더의 렌즈를 늘리는 것과 벤더를
   바꾸는 것은 다른 축이다 — 공유 맹점은 후자만 뚫는다.
2. **용량** — 사용자가 원할 때 작업을 외부 벤더 quota로 오프로드. **언제 돌릴지는
   사용자/호출자가 정한다** — 이 스킬은 채널만 제공하고 스스로 라우팅 정책을 갖지 않는다.
3. **능력** — 벤더 고유 기능 사용. 이미지 생성 · 이미지/영상 분석 입력 · 대용량 파일 입력을
   지원한다.

## 실행 모드 — 호출자가 명시할 때만

dispatcher는 실행 목적을 추측하지 않는다. `--mode`를 생략하면 기존 `default` 호출이며,
plan/review 권한을 자동 적용하지 않는다. **`--mode`가 받는 값은 `plan`과 `review` 둘뿐이다** —
`--mode default`는 생략과 같은 뜻으로 읽히지 않고 거절된다. 전권 호출은 플래그를 빼는 것이다.

| 호출 | 의미 | provider translation |
|---|---|---|
| mode 생략 | 기존 범용 호출 | AGY·Codex argv 불변; Claude는 모든 기본 도구; Devin은 `dangerous`로 승인 대기 없는 전권 실행 |
| `--mode plan` | 같은 실제 project cwd를 전체 탐색하는 제한된 계획 | AGY native plan; Claude는 `Read,Glob,Grep` + git·시험 셸; Grok plan; Devin은 PreToolUse로 쓰기 차단(명령 실행은 허용); Codex는 호출 전 실패 |
| `--mode review` | 같은 실제 project cwd를 전체 탐색하는 리뷰 | AGY native plan; Claude review(plan과 같은 `Read,Glob,Grep` + git·시험 셸); Grok plan; Devin은 PreToolUse로 쓰기 차단(명령 실행은 허용); Codex native `exec review` — **권한 제한 없음(아래 주의)** |

- 이번 mode는 text operation 전용이다.
- Claude plan/review에는 `Bash,PowerShell`과 `--permission-mode bypassPermissions`가 있어 `git diff`와
  `node --test`를 승인 대기 없이 직접 돌린다. Write·Edit·Agent 도구는 제공하지 않지만 셸은
  파일을 쓸 수 있으므로 직접 파괴 명령은 거부하고 그 밖의 쓰기는 brief와 사후 관측이 맡는다. 셸과 그 permission mode를 없애려면 `--no-host-shell`을 쓴다.
  스킬·플러그인은 기본 제외되고
  `--host-skills`를 명시한 호출에서만 `Skill` 도구가 추가된다.
- 호스트 Claude 설정이 `bypassPermissions`를 막으면(`permissions.disableBypassPermissionsMode`) 자식은
  요청을 무시하고 그 설정의 `defaultMode`로 돈다. 셸 명령이 거부되는데도 호출은 exit 0으로 끝날 수 있다.
  디스패처는 `bypassPermissions`를 요청한 모든 claude
  호출(셸을 연 plan/review, `--mode`를 생략한 호출)에서 자식이 시작 이벤트로 알린 실제 권한 모드를 읽어
  요청과 비교한다. 같으면 호출자에게 달라지는 것이 없다. 다르면 exit 7이고, 자식이 모드를 알리지 않아
  확인하지 못한 경우도 exit 7이다. stderr는 `permission mode differs`(다름)와
  `permission mode unconfirmed`(확인 못 함)를 구별해 적고(다름은 요청·실제 모드, 확인 못 함은 요청 모드만), raw·portable
  영수증에는 `permissionMode {requested, actual, status}`가 더해진다(`status`는 `different`·`unconfirmed`,
  확인 못 하면 `actual`은 `null`). 자식이 실패했거나 exit 4가 됐으면
  그 exit를 유지하고, 그 밖에는 7이 변경 관측의 5·6보다 앞선다. 시작 이벤트의 나머지는 어디에도
  저장하지 않는다. `--no-host-shell`은 bypass를 요청하지 않으므로 이 확인을 받지 않는다.
- Grok·AGY의 explicit plan/review에는 git shell이 없다. linked worktree 리뷰는 호출자가
  **변경 파일 목록과 unified diff 전문, 인용할 정본 전문을 brief 본문에 인라인**하고,
  **스위트 결과를 직접 재서 값으로 준다.** 경로만 주면 리뷰어는 그 자리를 안 읽고,
  그 실패는 산출물에 드러나지 않는다 — 「안 봤다」가 아니라 「지적할 것이 없다」로 돌아온다.
- Devin plan/review는 read-only config의 PreToolUse hook이 write/edit/notebook_edit/
  write_to_process를 막고 이유를 자식에게 돌려준다. `exec`는 열어 두어 리뷰어가 `git diff`·`git log`·시험을
  직접 돌린다 — 셸이 도는 이상 셸로 파일을 쓸 수 있으므로 brief로 금지하고 사후 관측으로 센다
  (Claude의 직접 명령 deny와는 별개다). 호출은 `dangerous`로 비대화형을 유지하므로 거절 뒤에도
  세션이 계속된다. `apply_patch`는 예방적 matcher에만 포함되며 Devin CLI 3000.10.31에서는
  미노출 도구라 실제 차단 성공으로 세지 않는다. mode 생략은 차단 hook 없는 config와 `dangerous`라 승인을 기다리지 않는다.
- **제한된 도구 구성은 명시적 plan/review뿐이다.** mode 생략은 좁은 호출이 아니라 범용
  full-access 호출이며, Write·Edit를 빼려면 mode를 명시해야 한다. Claude에는 git 셸이 기본으로
  남으므로 filesystem 읽기 전용이나 sandbox로 계산하지 않는다(Devin plan/review도 `exec`가 남아 같다).
- ⚠ **`--mode review`의 강도는 벤더마다 다르다 — Codex에서는 권한을 제한하지 않는다.**
  Claude는 `--tools` allowlist에서 **내장 Write·Edit를 빼되 셸은 기본으로 남기고**, AGY는
  native plan + 입력 프로필로 쓰기 경로를 없앤다. 반면 **Codex CLI에는 그런 층이 없다** — 권한을 좁히는 수단이 샌드박스
  (`-s read-only`)뿐이고, 이 프로젝트는 샌드박스를 쓰지 않는다(맥락 전달이 어렵고 결과
  품질이 떨어진다). 그래서 Codex의 `exec review`는 **"무엇을 볼지"를 정하는 워크플로**이지
  권한 축소가 아니다(`codex exec review --help`의 옵션도 `--uncommitted`·`--base`처럼
  대상 지정뿐이다). `--mode review`로 부른 Codex 호출의 sandbox 값은 mode가 아니라
  `~/.codex/config.toml`의 `sandbox_mode`에서 온다. **Codex 리뷰에서 파일을 지키는 것은
  brief의 금지 지시와 사후 관측이 맡으니, `--mode review`를 사전 차단으로 계산하지 말 것.**
- 실행용 sandbox·별도 worktree·실행용 snapshot·packet·분리 cwd를 만들지 않는다. 권한은 mode별 flag 조합으로만
  결정되고, 어느 mode든 caller가 준 실제 cwd에서 실행된다.
- Madi 같은 caller가 review panel을 소집할 때만 `--mode review`를 붙인다.
- reviewer는 파일 수정·stage·commit·설치·공개를 하지 않는다.
- receipt의 `requestedMode`·`effectiveMode`·`inputProfile`로 요청 mode와 provider translation을 확인한다.
- 지원하지 않는 조합은 default로 조용히 폴백하지 않는다.
- 명시적 plan/review가 0바이트를 반환하면 provider exit 0이어도 dispatcher exit 4다.

## Madi 게이트 바로 보내기 — 저자게이트·리뷰게이트

**둘은 같은 호출이다.** 저자게이트와 리뷰게이트는
벤더·모델·mode·격리 플래그까지 같고 **brief와 완주 토큰만 다르다.** 그래서 아래 한 형태가 둘을 덮는다.

**brief는 게이트의 조립기가 만든다 — 손으로 짜지 않는다.** 저자게이트와 리뷰게이트는 각자 조립기를
갖고 있고, 완주 토큰·동결 범위·렌즈 전문도 거기서 나온다. 어느 조립기를 쓰는지는 madi 지도
(`MADI-MAP.md`)의 저자게이트·리뷰게이트 행이 가리킨다. 위의 5필드(역할/대상/제약/출력 형식/Do NOT)는
**게이트가 아닌 일반 호출을 손으로 조립할 때**의 지침이다.

```bash
node <dispatch> --vendor codex --model terra --effort high \
  --brief gate-brief.txt --cwd <target> --out gate.out --err gate.err \
  --no-host-hooks --no-host-docs \
  --expect-output-file tokens.txt --expect-total 7
```

예시의 `--model terra`는 이 판의 카탈로그에서 `gpt-6.1-terra`로 풀린다(아래 「지금 풀리는 모델」 표).

**완주 토큰이 둘의 유일한 차이다.** 저자게이트는 단계마다 하나 — build, 산출물 종별 자체검증, 상류
대조 두 간선, 수리, 재실행, 그리고 2회차부터 판본 대조 — **여섯이나 일곱**이다. 리뷰게이트는 렌즈마다
하나로 **보통 하나에서 셋**이라, 파일보다 `--expect-output`을 반복하는 게 간단하다. 어느 쪽이든 이
개수가 **끝까지 간 호출과 중간에 멈춘 호출을 가르는 유일한 근거**다 — 산출물만 봐서는 안 갈린다.
`--expect-total`은 자동 계산되지 않고 호출자가 「구획이 몇이었나」를 직접 신고하는 값이다.

**codex에 `--mode review`를 붙이지 않는 이유** — codex의 native review 워크플로는 **자기 보고 형식을
brief 위에 덮는다.** brief가 findings 형식을 정하는 게이트에서는 그 형식이 진다. 게다가 codex의
review는 권한을 좁히지도 않으므로(아래 ⚠) mode로 얻을 게 없다. 그래서 **mode를 빼고 격리를 직접
준다** — `--no-host-hooks --no-host-docs`. Claude 리뷰어는 반대로
`--mode review`를 쓴다 — 그쪽은 mode가 실제로 권한을 좁히고 호스트 설정도 기본 차단한다.

**모델·effort는 항상 박는다.** 모델은 가족 이름(codex `terra`→`gpt-6.1-terra`·`sol`→`gpt-6.1-sol`, Claude `opus`→`claude-opus-5-5`)으로 지정하고 실제로 나간 ID는 영수증 `model`에서 확인한다. codex는 `--model`이 필수가 아니지만 게이트 발주는 재현성 때문에 박는다.

독립 2차 패스는 같은 brief·`--cwd`를 보존하고 `--vendor`, 그 벤더의 `--model`/`--effort`,
위 mode 규칙, 그 벤더가 받는 host 격리 플래그(`--no-host-hooks`/`--no-host-docs`는 codex·claude 전용), `--out`/`--err`만 바꿔 보낸다. Grok 2차 패스의 **표준 effort는 가성비 기준
`medium`**이다(`--model grok --effort medium`). 결과의 영수증에서 실제 `vendor`·`model`·
`requestedMode`/`effectiveMode`를 확인한 뒤에만 Madi 패널 증거로 사용한다. Codex의 review는
워크플로 선택일 뿐 권한 격리가 아니므로, 이 명령만으로 쓰기가 막힌다고 간주하지 않는다.

**Linked Git worktree에서 현재 diff를 리뷰할 때:** Grok·AGY의 명시적 plan/review에는 terminal이나
`git diff`가 없다. worktree 루트의 `.git`은 디렉터리가 아니라 부모 저장소를 가리키는 파일일 수
있으므로, vendor에게 `.git`·부모 Git 관리 경로를 찾아 현재 diff를 재구성하라고 시키지 않는다.
`대상 내용`에 **변경 파일 목록과 exact unified diff를 전문으로** 넣고, 그 파일·diff만 근거로
검토하라고 명시한다. 실제 `--cwd`는 그대로 유지한다. diff는 cwd를 대체하는 snapshot이 아니라
리뷰 대상을 확정하는 증거다. 이 packet이 없으면 linked-worktree Grok/AGY 결과는 유효한 current-diff
리뷰 증거로 쓰지 말고, 호출 전에 brief를 다시 조립한다.

## 벤더 선택 (사용자가 지정 안 했을 때의 기본)

| 상황 | 벤더 | 이유 |
|---|---|---|
| 코드 리뷰·기술 설계 점검·"놓친 것 찾기" | **Codex** (GPT) | 종합 감사에 강함, 신뢰 높음 |
| 빠른 다각 점검·문서 검토·아이디어 브레인스토밍·볼륨 호출 | **Antigravity** (Gemini) | 저비용·병렬 가능 |
| 최대 신뢰가 필요한 판단 | 둘 다 병렬 → 결과 대조 | 교차 확인 |
| 이미지 생성 (사용자가 요청한 경우) | 둘 다 가능 | 아래 "파일 산출물 과업" — 채널별 조건 상이 |

## 공통: brief 파일 먼저

**`--operation`은 생략하면 `text`다.** 아래 벤더별 예시는 `--operation text`를 명시하지만, 텍스트
호출에서는 빼도 같은 호출이다(영수증에도 `text`로 남는다). 이미지 과업(`image-analyze`·
`image-generate`)만 명시해야 한다 — 생략을 이미지로 읽는 경로는 없고, `--operation` 없이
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

- **대상이 이미 파일이면 → 경로를 넘긴다**(inline 복사 금지). codex는 로컬 파일을 직접 읽고, agy는 `--add-dir`로 디렉토리를 허용한 뒤 경로를 읽는다.
- `--mode plan|review`는 예외적으로 실제 project cwd 전체를 읽는 명시적 호출이다. 이때
  대상 파일을 inline packet으로 축소하거나 별도 snapshot으로 분리하지 않는다.
- **조립할 내용이 ≥8,000자면 → 임시 파일에 쓰고 경로를 넘긴다.**
  - 8,000자 기준: argv 한계가 호스트별로 직접 실행이면 ~32,767자·cmd.exe 경유면 ~8,191자라 최악값에 맞췄다. 초과분은 stdin·argv 어느 쪽도 안 쓰는 파일읽기로 보내 stdin 상태와 무관하게 만든다.
  - agy로 넘길 땐 스필 파일을 그 `--add-dir` 대상 디렉토리 안에 둔다(밖이면 못 읽는다).
  - Windows 경로는 슬래시(`/`)로 쓰거나 이스케이프에 주의한다(`\u`·`\t` 등으로 오해석될 수 있다).
  - 스필 파일은 안전한 임시 디렉토리(OS temp/스크래치)에 만들고 호출 후 정리한다 — 시크릿이 실릴 수 있으니 레포 tracked·월드읽기 위치에 두지 않는다.
  - 데이터 경계는 그대로다: 파일이든 인라인이든 "시크릿 금지·필요한 부분만 큐레이션"이 적용된다(파일로 넘기는 건 전달 방식일 뿐 "다 퍼줘라"가 아니다).

## 호출 fast-path

소비 애플리케이션의 텍스트 생성은 `dispatch.mjs --request-json <파일>
--response-json <파일>` 통합 경로를 쓸 수 있다. request schema v1은 `operation=generate`,
요청 provider/model, 분리된 `system`/`user`, stream, env-file 포인터,
`max_retries`(기본 5, 0~16), `lens_id`(최대 64자)를 받는다. `budget`은 거부한다.
한 요청은 지정 provider 하나만 접촉하며 같은 provider의 일시 실패만 2초·2배·최대 60초로
재시도하고 full jitter를 적용한다. `Retry-After`가 없으면 `[0, 계획 백오프]`, 있으면
스케줄링 값을 최대 3600초로 제한한 뒤 `[Retry-After, max(계획 백오프, Retry-After)]`에서
대기를 정한다. 수신한 헤더 원문은 제한하지 않고 그대로 기록한다.
`silence_timeout_seconds`는 payload 침묵 임계이며 기본 600초·허용 1~3600초다. transport
heartbeat·SSE 주석·빈 `data:`·공백 payload는 재장전하지 않는다. 기존
`connect_timeout_seconds`·`read_timeout_seconds`도 같은 침묵 임계로 흡수하고 둘 다 오면 큰
값을 쓴다. 새 필드가 있으면 그 값이 우선한다. `timeout_seconds`는 호출자가 보낼 때만 총 경과
마감이며 생략하면 호출자 총 경과 상한이 없다. 공통 3600초 비용 상한은 재시도 sleep을 세지 않는다.
JSON/SSE 파싱에 성공하고 텍스트가 문자열로 존재하지만 공백뿐인 응답만
`vendor-error`/`vendor` 일시 실패로 재시도한다. 텍스트 필드 부재·비문자열(`content: null`
포함)과 malformed JSON/SSE는 영구 `invalid-response`로 둔다.
Gemini provider는 응답 조각 중 `thought: true`가 붙은 조각(모델의 추론)을 답에서 뺀다. 비스트림 `text`와
스트림 `text`·`onChunk` 모두 해당하고, 생각 조각만 온 응답은 빈 응답으로 보아 재시도한다.
벤더 간 라우팅과 예산은 호출자 소유다. 모든 API 시도는 요청의 `max_completion_tokens`를
그대로 받고 CLI는 적용 불가 사실을 영수증에 남긴다. response schema v1은 요청한
provider/model과 `model_reported`, `requested_*`, 표준 `usage`, `attempts`를 반환하며
`fallback_chain`은 없다. HTTP는 응답 model이 귀속을 증명하면 `usage: null`이어도 성공할 수
있고 영수증에 `not-reported`로 남긴다. usage가 유일한 귀속 채널인 subscription adapter는
usage가 없으면 fail-closed다. HTTP 응답 model이 요청 model과 다르면 fail-closed다. stream은 채택된 시도의 chunk만 공개하며
채택 전 16 MiB·미완성 frame 8 MiB·전체 64 MiB 상한을 적용한다. provider base override는
신뢰된 provider HTTPS origin만 허용하고 redirect는 거부한다.
response target은 request·env file·raw/portable receipt와 겹칠 수 없고 원자적으로 교체된다.
구독 생성은 내부 usage receipt를 caller sink와 분리하고 기존 raw/closed-portable writer로 caller
sink를 기록한다. HTTP 생성도 같은 raw/closed-portable sink를 기록한다. 영수증은
`transport=cli|api`로 가르고 CLI의 `vendor`와 API의 `provider`는 배타적이다. 실패는 core adapter
어휘에 `oversized-response`·`invalid-response`·`attribution-unavailable`·
`model-unavailable`·`payload-incompatible`을 더한
`failureClass`·`failureActor`·`remedy` 셋으로 반환한다.
HTTP 실패 response와 raw 영수증은 `retryAfter: { observed, value }`를 함께 반환한다.
`observed: true, value: null`은 `Retry-After` 헤더 부재, `observed: false`는 응답 헤더
미관측이며, 문자열 값은 수신 원문 그대로다.

실패 어휘에서 payload 침묵 초과의 actor는 `vendor`, 호출자가 명시한 전체 마감 초과는 `caller`,
3600초 비용 상한 도달은 `dispatcher`다. full jitter 때문에 재시도 대기도 호출마다 달라진다.

작은 `max_completion_tokens`는 빈 텍스트와 재시도 소진을 부를 수 있다. subscription의 빈 출력
재시도는 실제 CLI를 다시 띄워 최대 `1 + max_retries`회(기본값이면 6회) spawn하므로, 반복 실행
비용이 진단 가치보다 크면 CLI transport의 `max_retries`를 낮춘다.

영수증은 요청과 실행을 나란히 비교할 수 있도록 `modelReported`·`effortRequested`·
`truncatedSuspected`·원본 stop 신호·`promptSource`·실측 `promptBytes`를 기록한다. raw CLI의
`argv`·`executable`은 실측 후 자격증명을 가리고, 프로세스가 없는 API 행은 `null`이다.

provider 생사·응답 진단은 다음처럼 명시적으로 한 번만 실행한다.

```bash
node "$CLAUDE_PLUGIN_ROOT/scripts/provider-probe.mjs" --targets-json providers.json
```

`providers.json`은 `schema_version: 1`, `providers: [{ provider, model }]`, 선택적 `env_file`을
갖는다. 각 항목에 64-token·재시도 0회 요청을 기존 `--request-json` 경로로 보내고 status·
소요시간·`failureClass` 표를 출력한다. 프로브 결과는 저장·캐시하지 않고 대체 모델을 선택하지
않는다. 일반 raw/portable 영수증이 유일한 영구 증거다.

모델을 지정하고 벤더를 모르면 `--vendor`를 생략할 수 있다. 디스패처가 Codex
`models_cache.json`, `agy models`, Claude initialize control metadata, `grok models`를 대조해 자동
라우팅한다. 모델 메타데이터만 `~/.second-opinion/model-catalog-v1.json`에 캐시하며,
이 캐시는 **하루 한 번** 갱신된다. 나이는 디스패처가 이 파일을 마지막으로 갱신한 때부터
재고, 벤더 쪽 시각(Codex cache의 `fetched_at`)으로 재지 않는다. 이미 로컬 파일인 Codex
카탈로그는 현재 `CODEX_HOME`에서 매번 다시 읽어 다른 환경의 cache가 섞이지 않게 한다.

- 24시간 안이면 갱신하지 않는다. 공급자 프로세스를 띄우지 않는다.
- 24시간을 넘었거나 지난 갱신에서 한 벤더라도 조회에 실패했으면, `--vendor devin`을 뺀
  호출(`--model`이 없어도)이 갱신을 **호출과 떨어진 백그라운드**로 하나 띄우고 자기는 있는 카탈로그로 간다.
  갱신 결과는 다음 호출부터 쓴다. 조회 실패 뒤에는 24시간을 기다리지 않고 다음 호출이
  다시 띄운다. 설치돼 있지 않은 벤더 CLI는 실패로 치지 않는다. Codex도 이 재시도 대상이 아니다 —
  매 호출 자기 로컬 캐시를 다시 읽기 때문이다.
- 여러 호출이 동시에 만료를 만나도, 앞 호출이 띄운 갱신이 아직 도는 중이어도 갱신은
  하나만 뜬다.
- 한 벤더의 조회가 오류로 끝나거나 목록이 0건이면 그 벤더는 마지막으로 성공한 목록을 쓴다.
- 캐시 파일이 없을 때만 호출 안에서 갱신을 끝내고 그 결과로 간다. 그 캐시를 읽는
  호출(`--vendor`를 생략한 자동 라우팅과 `--model`을 준 `--vendor claude|agy|grok`)만 그렇다.
  `--vendor codex`는 자기 캐시를 읽으므로, `--model`이 없는 호출은 읽을 이름이 없으므로
  기다리지 않는다. `--vendor devin`은 카탈로그를 읽지도 갱신하지도 않는다.
- `--request-json` 경로는 이 규칙 밖이다 — 최신 매핑도 카탈로그 갱신도 하지 않는다.

정상 데이터가 없는 공급자가 있거나 0개/동순위 복수 후보면 자동 라우팅은 실행 전에
fail-closed한다.

`--vendor`를 명시하면 그 값이 항상 우선하며, 벤더는 절대 바뀌지 않는다. 다만 모델
이름은 그 **한 벤더의 카탈로그로만** 해석한다 — `--vendor agy --model opus`은
agy가 게시하는 slug로 바뀌어 전달된다. 버전을 적은 이름은 후보가 유일하지 않으면
**호출자가 쓴 문자열을 그대로** 벤더에 넘긴다. 벤더의 loud reject를 숨기지 않고, 맞게 쓴
이름을 다른 모델로 바꿔 부르지도 않는다. 영수증은 호출자가 준 이름(`modelRequested`)과
실제 쓴 이름(`model`)을 계속 따로 남긴다.

**버전 없는 이름은 그 계열의 최신 버전으로 바뀐다.** `sol`·`luna`·`terra`·`astra`(Codex),
`opus`·`sonnet`·`fable`·`haiku`(Claude), `grok`(Grok)을 주면 `--vendor`를
박았든 생략했든 카탈로그에서 그 이름을 가진 후보 중 버전이 가장 높은 것이 나간다.
벤더가 버전 없는 이름을 받지 않기 때문이다 — codex `-m sol`, agy `--model gemini`, grok
`-m grok`은 셋 다 exit 1로 거절된다. 카탈로그에는 출시 순서가 없으므로 버전은 이름에서
숫자로 읽는다(`3.10`이 `3.8`보다 높다, `-20251001` 같은 8자리
날짜와 이름 끝의 `-0813` 같은 4자리 월일은 버전이 아니다). `-high`·`-fast` 같은
effort·속도 꼬리는 새 버전이 아니고, 같은 버전에 변형 라인이 있으면 꼬리 없는 라인을
고른다. AGY의 예외: 모델을 생략하거나 `gemini`로 지정하면 최신 버전으로 바꾸지 않고 Gemini 4 Hydrogen으로 고정한다. 이 기본 선택에서 effort를 생략하면 `gemini-4-hydrogen-high`를 전달한다. 이름으로 명시한 Gemini 4 모델(Argon·Hydrogen·Carbon)도 이름에도 `--effort`에도 effort가 없으면 카탈로그와 상관없이 High ID로 보낸다. Gemini 4는 Argon(초기 프리미엄)·Hydrogen(후기 실속)·Carbon(후기 프리미엄) 세 모델이고, 이름 없이 불리는 것은 Hydrogen뿐이다. Argon·Carbon은 `argon`·`carbon`이나 정확한 ID(`gemini-4-argon`·`gemini-4-carbon`)를 적어야만 불리며, `gemini`만 쓴 호출은 카탈로그에 둘이 있어도 그쪽으로 가지 않는다. 버전을 적은 이름(`gpt-5.6-sol`)은 더 새 버전이 있어도 바꾸지 않는다. 후보가
없는 버전 없는 이름은 그대로 나간다. 버전 없는 이름이 이미 카탈로그 모델 하나의 제 이름이면
다른 라인과 버전을 견주지 않고 그 모델로 나간다.

**지금 풀리는 모델** — 이 판을 낼 때 읽은 카탈로그(Codex `models_cache.json`·`model-catalog-v1.json`) 기준이다. 카탈로그가 바뀌면 결과도 바뀌므로 실제 값은 영수증 `model`로 확인한다.

| 벤더 | 입력 | 풀리는 모델 | effort |
|---|---|---|---|
| Codex | `sol` | `gpt-6.1-sol` | low·medium·high·xhigh·max·ultra |
| Codex | `terra` | `gpt-6.1-terra` | low·medium·high·xhigh·max·ultra |
| Codex | `luna` | `gpt-6-luna` | low·medium·high·xhigh·max |
| Codex | `astra` | `gpt-6-astra` | low·medium·high·xhigh·max·ultra |
| Claude | `opus` | `claude-opus-5-5` | low·medium·high·xhigh·max |
| Claude | `sonnet` | `claude-sonnet-5-5` | low·medium·high·xhigh·max |
| Claude | `fable` | `claude-fable-5-2` | low·medium·high·xhigh·max |
| Claude | `haiku` | `claude-haiku-5-5` | low·medium·high·xhigh·max |
| Grok | `grok` | `grok-4.7` | `--effort`를 그대로 전달 |
| AGY | `gemini` 또는 모델 생략 | `gemini-4-hydrogen`(effort 생략 시 `gemini-4-hydrogen-high`) | low·medium·high, xhigh는 `gemini-4-hydrogen-xhigh`가 카탈로그에 있을 때 |
| Devin | `swe`(별칭) | `swe-2-high` | 슬러그 끝: `swe-2-high`·`swe-2-medium`·`swe-2-max` |

**opencodex 경유 항목으로는 어떤 이름도 해석·라우팅하지 않는다.** Codex의
`models_cache.json`에는 opencodex가 넣은 프록시 항목이 Codex 자체 모델과 함께 있다 —
슬러그가 `anthropic/…`·`google-antigravity/…`·`xai/…`처럼 공급자
네임스페이스를 달고, 설명이 「Routed via opencodex → <공급자>」다. 디스패처는 슬러그의 `/`나 그
설명 문구로 이 항목을 알아보고 Codex 카탈로그에서 뺀다. 그래서 `--vendor`를 박았든
생략했든, 버전 없는 이름이든 버전을 적은 이름이든 결과가 이 항목이 되지 않는다. 이 항목만
가리키던 이름은 `--vendor codex`에서 쓴 그대로 나가고(`claude-opus-4-6`은 `claude-opus-4-6`,
`pro`는 `pro`), 자동 라우팅에서는 Codex 후보가 아니다. `--request-json` 경로의 Codex 이름 해석도 같은
카탈로그를 읽으므로 이 항목으로 가지 않는다.

대소문자와 공백·점·하이픈은 같은 이름으로 본다. 정확한 카탈로그 항목이 family/version 추론보다 우선한다. Claude를 지명하려면 `--vendor claude --model opus`처럼 벤더와 가족 이름을 준다. 박힌 `--vendor`는 다른 벤더로 바뀌지 않는다. 버전 없는 `terra`·`sol`은 Codex 카탈로그의 최신 모델(`gpt-6.1-terra`·`gpt-6.1-sol`)로 바뀌고 실제 버전은 영수증 `model`에 남는다. `opus terra`처럼 모델 둘을 한 값에 쓰면 추측하지 않고 unknown으로 거부한다.

`devin`은 모델 이름이 다른 벤더와 겹치므로 **자동 라우팅 후보가 아니다.** 반드시
`--vendor devin`을 명시하며, 호출자가 준 model slug를 그대로 전달한다. `--effort`는 거부한다.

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

이미지 과업은 `--operation image-analyze`(입력 `--input <파일>`)·`--operation image-generate` — 상세는 `references/adapter-codex.md`.

정본은 `scripts/vendor-policy.mjs`다. 아래 raw 벤더 커맨드 언급은 비정본인 내부 동작 설명·수동 디버깅용이다.
timeout은 직접 자식에 `child.kill()`만 수행하므로 벤더가 만든 자손 프로세스가 남을 수 있다.

- brief 내용은 stdin으로 전달된다(디스패처가 처리) — argv에 콘텐츠를 넣지 않는다.
- `--model sol@ultra`(= `gpt-6.1-sol`에 effort `ultra`)처럼 model과 effort를 함께 쓰면 dispatcher가 마지막 `@` 뒤의
  승인된 effort를 분리한다. `light`→`low`, `very-high`→`xhigh`, `maximum`→`max`도
  정규화하며 Codex는 선택 모델이 광고한 `low, medium, high, xhigh, max, ultra` 중
  지원값만 허용한다. Codex 모델은
  `CODEX_HOME/models_cache.json`(기본 `~/.codex/models_cache.json`)의 slug·display name·
  논리 별칭과 대조한다 — opencodex 경유 항목은 대조하지 않는다(위 「opencodex 경유 항목으로는
  어떤 이름도 해석·라우팅하지 않는다」). receipt의 `modelRequested`는 입력 원문, `model`은 실행에 전달한
  정규화 결과다.
- codex는 sandbox 모드와 무관하게 로컬 파일을 읽는다. 큰 내용은 파일로 두고 경로를 지시할 수 있다.
  파일 읽기 오류가 발생하면 `references/adapter-codex.md`의 우회를 따르고, 내용 발췌 동봉은
  안전 폴백으로 쓴다.
- 비-git cwd는 디스패처가 `--skip-git-repo-check`를 자동 판정·삽입한다.
→ 호출 전 필수: `references/adapter-codex.md` 를 반드시 읽을 것 (Windows 호스트 주의·이미지 생성·복구·기타 함정)

### Antigravity (agy)

```bash
node "$CLAUDE_PLUGIN_ROOT/scripts/dispatch.mjs" --vendor agy --operation text --brief brief.txt --model gemini --effort high --out out.txt --err err.txt
```

예시의 `--model gemini --effort high`는 `gemini-4-hydrogen`에 effort `high`로 나간다.

읽기 전용 plan/review는 같은 repo cwd에서 각각 `--mode plan|review`를 추가한다.
둘 다 AGY native `--mode plan`으로 번역되며 default 호출에만 쓰는
`--dangerously-skip-permissions`는 붙지 않는다.

AGY headless는 command permission을 물을 수 없으므로 dispatcher가 explicit mode 입력에
`agy-native-readonly/v1` control envelope를 자동 결합한다. 이 profile은 native
읽기·목록·검색 도구만 사용하고 terminal·command·shell·`git diff`를 실행하지 않게 한다.
원 brief는 손실 없이 보존되고, 적용 사실은 receipt의 `inputProfile`에 기록된다.
그래도 command auto-denial 뒤 출력이 비면 dispatcher가 exit 4로 실패시킨다.
**AGY plan/review는 `--cwd` 안만 읽는다.** 밖의 파일을 읽으려 하면 agy가 헤드리스에서 자동 거부하고,
그때까지의 작업을 버린 채 출력 없이 턴을 끝낸다. `--err`를 준 호출이면 dispatcher가 거부된 도구를 적은
`dispatch agy permission denied` 줄을 내고 raw·portable 영수증에 `vendorDenial {tool, source}`를 남긴다
(agy가 문장을 바꾸면 `tool`은 `null`, 대상 경로는 agy가 주지 않아 남지 않는다. exit는 4 그대로).
리뷰에 필요한 파일은 `--cwd` 안에 두거나 brief에 싣는다.

이미지 분석은 `--operation image-analyze`(입력 `--input <파일>`) — 상세는 `references/adapter-antigravity.md`.

정본은 `scripts/vendor-policy.mjs`다. 아래 raw 벤더 커맨드 언급은 비정본인 내부 동작 설명·수동 디버깅용이다.

- brief는 무-플래그 stdin으로 넣는다. stdin은 미문서화(#525/#542)라 자동업데이트로 다시 깨질
  수 있으므로, 대형 입력이나 재파손 시 `--add-dir`로 디렉토리를 허용하고 파일 경로를 읽게 하는
  폴백을 쓴다.
- 디스패처는 요청 `--cwd`를 AGY의 `--add-dir`로 항상 결속한다. AGY는 process cwd와 무관하게
  이전 host workspace를 읽을 수 있어, spawn cwd와 영수증 cwd만으로는 파일 접근 대상을
  결속하지 못한다.
- 파일 읽기 성공을 hidden token으로 확인해야 하는 호출은 `--out <path>`와
  `--expect-output <ASCII-token, 최대 1024자>`을 함께 쓴다. 이 flag는 최대 12회 반복할 수 있으며 준
  순서대로 모든 token을 stdout에서 literal 검사한다. token은 brief나 vendor argv로 보내지 않고,
  하나라도 없으면 dispatcher/receipt exit 4이며 stderr가 빠진 token 이름 전부를 낸다. token 원문은
  영수증에 남으므로 두 영수증 sink를 벤더가 읽을 수 있는 `--cwd` 아래나 다음 호출 입력으로 두지 않는다.
- **token 목록을 기계가 냈으면 `--expect-output-file <경로>`로 파일째 넘긴다** — UTF-8 한 줄에 token
  하나(BOM 허용, LF·CRLF 둘 다, 줄 앞뒤 공백은 벗기고 빈 줄은 무시, token이 하나도 없으면 거절).
  검증은 `--expect-output`과 같고, 두 형태를 한 호출에 함께 주면 거절한다 — 출처가 둘이면 순서가
  섞인다. 거절되면 **실제로 준 flag
  이름과 몇 번째 token이 무엇인지**를 함께 낸다. 이 파일도 `--brief`·`--input`과 같이 `--out`·`--err`·
  영수증 sink와 같은 파일일 수 없다.
- 구획이 여럿인 호출은 `--expect-total <n>`으로 **전체 구획 수를 신고**한다(1~1000, 두 형태 중 어느
  쪽으로든 기대 token을 최소 하나 요구한다. **파일 줄 수로 자동 설정하지 않는다** — 그러면 전건 등록과
  부분 등록이 항상 같아져 이 값이 가르려던 구별이 사라진다). 판정에 쓰지 않고 영수증 `expectedTotal`에만 남으며 exit code를 바꾸지 않는다. **읽는 법은 셋이다** —
  `expectedTotal`이 `null`이면 **미신고**라 부분 등록 여부를 알 수 없고, `outputChecks.length`와 **같으면 전건 등록**,
  **크면 부분 등록**이다. 신고가 없으면 `outputCheckStatus: matched`만으로는 전 구획이 돌았는지 알 수 없다.
- `--model`은 디스플레이 라벨이나 `agy models`의 정규 slug도 받지만 실행 예시는 가족 이름 `gemini`와 별도 `--effort`를 쓴다. 모르는 이름은 exit code로 확인한다.
- AGY의 effort는 두 가지 표기가 함께 쓰인다. 꼬리 없는 기본 ID(`gemini-4-hydrogen`)는 `--effort low|medium|high`로 effort를 받고, 꼬리가 붙은 ID(`gemini-4-hydrogen-high`·`gemini-3.8-flash-medium`)는 이름에 effort가 들어 있어 `--effort`를 받지 않는다. 꼬리 ID에 `--effort`를 함께 주면 디스패처가 exit 2로 거절한다. 디스패처가 꼬리를 직접 붙이는 곳은 둘뿐이다: effort 없는 Gemini 4 기본 ID(`gemini`·모델 생략·이름으로 명시한 Argon·Hydrogen·Carbon)는 `-high` ID로, `--effort xhigh`는 카탈로그에 있는 `-xhigh` ID로 바꾼다(이미 꼬리가 붙은 ID에 xhigh를 주면 디스패처가 exit 2로 거절).
- AGY는 별도 effort를 받는다. Hydrogen·Carbon의 `xhigh`는 정확한 변형 ID가 카탈로그에 있을 때만 그 ID로 변환한다. 접미사가 있는 ID는 별도 effort 없이 전달한다.
- 모델명 없는 Gemini 4(`gemini-4`·`Gemini 4`·`gemini-4-high`)는 디스패처가 exit 2로 거부하고 메시지에 세 정식 ID(`gemini-4-argon`·`gemini-4-hydrogen`·`gemini-4-carbon`)를 보인다. 이름에 Gemini 4나 Argon·Hydrogen·Carbon이 들어가면(자리와 상관없이) 허용 목록으로 판정한다. 이름을 소문자로 바꾸고 문자·숫자가 아닌 것을 모두 뺀 뒤, 「(선택) agy·antigravity 접두어 + (선택) gemini 또는 gemini 4 + Argon·Hydrogen·Carbon 중 하나 + (선택) effort 낱말 하나(low·medium·high, Hydrogen·Carbon은 xhigh까지)」 꼴이어야 받는다. 그 밖(`gemini4`·`gemini-4.0-hydrogen`·`hydrogen-max`)은 모두 거부한다. 4 없이 모델 이름만 쓴 꼴(`hydrogen`·`gemini-hydrogen`)도 그 Gemini 4 모델로 본다. Gemini 4 Carbon은 계정·카탈로그에 따라 없을 수 있고, 없으면 agy에서 실패한다. Orchestrator는 정식 ID `gemini-pro-orchestrator-g1-pro`로 부른다 — 표시 이름 「Orchestrator (Argon)」은 Argon이 들어 있어 거부된다.
- **agy 영수증 한계**: 영수증의 `model`·`invoked`는 agy에도 기록되지만(요청 모델·실행 여부), 실측 토큰(`vendorUsage`)과 실제 응답 backend 확인은 **Codex 전용**이다. agy는 응답에 모델·session id를 안 실어(헤더 없음) 요청과 실제 실행 모델을 묶을 앵커가 없다. 대신 unknown 모델을 loud reject하므로 강등 위험은 낮다.
→ 호출 전 필수: `references/adapter-antigravity.md` 를 반드시 읽을 것 (Windows 호스트 주의·모델 라벨·이미지 생성·복구·기타 함정)

### Claude 채널

**중립 broker 실행** — 디스패처는 중립 broker로서 실행 규율(safe-mode, timeout, raw output, 모델 결속, 영수증)을 보장한다. 동일 호스트/벤더 호출도 실행하며, 리뷰 독립성 인정 여부는 호출자 방법론(Madi 등)이 영수증을 대조해 판정한다.

raw `claude -p`를 직접 실행하지 않고 같은 디스패처를 쓴다. Claude default 채널은
**full-access**다 — 모든 기본 도구와 비대화형 실행을 갖고 caller가 준 실제 cwd에서 돈다.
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

예시의 `--model opus`는 `claude-opus-5-5`로 풀린다.

- 짧은 raw timeout은 없다. 공통 3600초 비용 상한에 닿으면 작업을 더 작은 요청으로 쪼갠다.
- 호출자 설정은 **두 경로**로 자식에게 간다 — 훅이 이벤트마다 밀어넣는 경로와, CLI가 스스로
  읽어 붙이는 지시 문서(`AGENTS.md`·`CLAUDE.md`) 경로다. codex·claude는 `--mode plan|review`
  에서 둘 다 기본 차단이라 리뷰어가 brief를 본다. `--host-hooks`/`--host-docs`가 한 축을 다시(claude는 `--host-skills`와 함께일 때만)
  열고, `--no-host-hooks`/`--no-host-docs`는 `--mode`를 안 준 호출에서도 막는다.
  ⚠ **`--mode default`는 인자가 아니다** — 「default」는 `--mode`를 아예 안 주는 것이다. **codex 홈의
  `AGENTS.md`는 문서 스위치로 걷히지 않는다** — raw 영수증의 `hostIsolation`은 **실행 행에는 넘긴
  플래그·환경변수, 유효한 dry-run 행에는 계획, 그 밖의 spawn 전 실패 행에는 빈 배열**을 적으므로
  호출자 진술 대신 그 목록으로 판정한다. 자식이 그것을 어떻게 집행했는지까지는 적지 않는다.
  raw 행은 실제 경로를 보존하고 portable 행은 dispatcher 소유 config 경로와 검증된 Claude 거부 규칙 목록을 안정적인 bundled label로 바꾼다.
- `--host-skills`(claude 전용)는 자식이 스킬·플러그인을 쓰게 한다. 이때 호출은
  `--safe-mode` 없이 돌고, 훅·MCP·CLAUDE.md는 각자의 스위치로 **모든 mode에서**
  기본 차단된다. 켜지 않으면 `--safe-mode`가 남는다.
  OAuth와 명시한 model·effort는 어느 쪽이든 유지된다. 이것은 **구성 격리이지 filesystem
  sandbox가 아니며** default의 full-access와 공존한다.
  `--host-skills`에서는 호스트 설정의 `permissions.deny`가 리뷰어 셸에도 적용되어 디스패처의 직접 파괴
  명령 거부 규칙과 합쳐진다. 호스트 설정이 막지 않는 한 디스패처의 거부 규칙과 `bypassPermissions`는
  기본 갈래와 같게 동작한다.
- claude 리뷰어의 셸은 명령 모양별 직접 파괴 명령 거부를 적용한다. `git -C`, PowerShell 변수·반복문,
  `node --test`를 포함한 명령을 직접 실행할 수 있다. Write·Edit·Agent 도구는 빠지지만 셸은 파일을
  쓸 수 있다. 직접 규칙 밖의 쓰기는 brief와 사후 관측이 맡는다. `--no-host-shell`은 Bash/PowerShell과 permission mode를 제거해
  기본 `--tools=Read,Glob,Grep`만 남긴다. `--host-skills`도 켰다면 `Skill`은 남는다.
- `--host-mcp`는 `--host-skills`와 함께 호출자의 MCP 도구를 연다. plan/review에서 셸이 열려 있으면
  들어온 MCP 도구도 승인 없이 실행된다. MCP를 닫으려면 `--no-host-mcp`를 쓴다.
- Claude Code 부모의 session marker인 `CLAUDECODE`는 child에 전달하지 않는다. 이는
  same-host 실행을 가능하게 하는 프로세스 격리이며 리뷰 독립성 판정이나 우회가 아니다.
- exit 0이어도 result JSON이 비었거나 실제 모델명이 요청 별칭/정식명과 다르면 exit 4다.
- 호스트 설정이 막아 자식이 돈 권한 모드가 요청한 `bypassPermissions`와 다르거나 확인되지 않으면
  exit 7이다(위 mode 절).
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

예시의 `--model grok`은 `grok-4.7`로 풀린다.

읽기 전용 plan/review는 `--mode plan|review`를 붙인다. 이미지 과업은 거부한다.

- brief는 `--prompt-file`로만 전달된다. stdin에는 넣지 않는다. `-p "프롬프트"` argv는 쓰지 않는다.
- Grok CLI의 `--effort`는 선택값이지만, **리뷰 표준 예시는 가성비 기준 `--effort medium`**을
  명시한다. dispatcher는 이 값을 Grok CLI의 `--effort`로 그대로 전달하며 영수증의
  `effortRequested`에서 요청값을 확인한다. 더 깊은 검토가 필요할 때만 caller가 명시적으로 올린다.
- `--request-json` 구독 생성은 stdout JSON의 `text` 필드를 응답 본문과 stream chunk로 쓴다. 전체 JSON을 본문이나 chunk로 쓰지 않는다.
- Windows에서 PATH에 `grok`가 없으면 `%USERPROFILE%\.grok\bin\grok.exe` fallback.
- 인증은 `grok login` (OAuth). API key 경로는 이 vendor 범위 밖이다.
- JSON `usage` 토큰이 없으면 subscription fail-closed. 전역 규율을 풀지 않는다.
- plan/review는 `--permission-mode plan` + `--tools read_file,grep,list_dir`. `--tools` 이름이 전부 틀리면 grok은 에러 없이 도구를 연다. native `plan`이 그 바닥이다.
- **Linked Git worktree의 exact-diff 리뷰:** 이 mode에는 terminal·`git diff`가 없다. worktree의
  `.git`이 파일이면 `list_dir .git`은 실패하고 Grok이 부모 Git 관리 경로로 샐 수 있다. caller는
  brief의 `대상 내용`에 변경 파일 목록과 **exact unified diff 전문**을 넣고, `.git`·부모 repo·
  임의 `.scratch` 탐색 금지를 적는다. 이 증거가 없으면 호출하지 말고 brief를 다시 조립한다.
- plan/review spawn은 하네스 호환 env 13개를 `false`로 강제한다: `GROK_CLAUDE_*` 6, `GROK_CURSOR_*` 6, `GROK_CODEX_SESSIONS_ENABLED` 1. Codex의 나머지 칸은 grok에서 inert. 프로젝트 루트 `CLAUDE.md`는 그래도 남을 수 있다 — 상세는 adapter-grok.md. 호환을 켜서 검증하지 않는다. 검증은 꺼진 상태(`grok inspect` off, spawn env false)만.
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
  넘긴다. `devin skills list`에는 Devin 기본 항목만 남고 `devin mcp list`에는 호출자 MCP가 없다.
  프로젝트/사용자 `AGENTS.md` 같은 Devin 상시 지시 문서는 CLI가 운영체제 경로로 직접 읽어 남는다.
- 내부 `--export` 대화 기록의 `final_metrics`를 읽어 스텝별 합계 prompt/completion/cache token과
  session ID를 `vendorUsage`에 남긴다. 읽지 못하면 `vendorUsageStatus`로 구분하고 호출 성공을 꾸미지 않는다.
- 이미지 operation과 `--effort`는 호출 전에 거부한다. 모델 카탈로그·클라우드 세션·ACP는 이 경로에 없다.
- **모델 — effort는 슬러그 끝으로 고른다.** SWE-2: `swe-2-high` · `swe-2-medium` · `swe-2-max`
  (Free, 262K). 별칭 `swe`는 `SWE-2 High`로 돈다. 실제로 돈 모델은 영수증
  `vendorUsage.actualModels`에 남고(transcript에 모델 이름이 없으면 null, transcript를 읽지 못하면 `vendorUsage` 자체가 null이고 이유는 `vendorUsageStatus`), 목록 변경은 `devin models list`로 확인한다. 표는 adapter-devin.md 「모델」 절.
- Windows PATH에서 못 찾으면 `%LOCALAPPDATA%\devin\cli\bin\devin.exe`를 찾는다.
→ 호출 전 필수: `references/adapter-devin.md`

## 오래 걸리는 호출 (60초+ 예상: 큰 brief, 병렬 다건)

Bash `run_in_background`로 띄우고 완료 알림 후 결과 수합. 사용자를 기다리게 하지 않는다.
**Bash 도구의 `timeout`을 `7200000`으로 함께 준다.** 백그라운드 작업에도 도구 자체의 시간 한도가 있다
(Claude Code 2.1.288 전에는 기본 30분). 한도에 닿으면 디스패처와 벤더 CLI가 함께 죽어 영수증·산출물 없이
사용량만 쓴다. 이 한도는 디스패처의 `--timeout`과 별개다.
**리뷰에는 300초 같은 짧은 `--timeout`을 절대 주지 않는다.** 30분을 넘는 리뷰도 있다. 기본
3600초는 완료 목표가 아니라 runaway 비용 백스톱이다. 백그라운드 job의 실행 상태와 `--err` 진행을 관찰하고, 종료 뒤 `--out`·exit·영수증을
대조한다. `exit 124`·빈 출력·영수증 부재는 **리뷰 없음이 아니라 실패**이며 findings나 패널 증거로
바꾸지 않는다.

## 파일 입력 과업 — 대용량·멀티모달

대용량 텍스트는 파일로 두고 읽을 경로를 지시한다. codex는 로컬 파일을 직접 읽고, agy는
`--add-dir`로 디렉토리를 허용해 경로를 참조하거나 무-플래그 stdin으로 받는다. 이미지·영상
분석은 agy에 `--add-dir`와 파일 경로를, codex에 `-i <파일>`을 준다. codex 영상 입력은
ffmpeg로 프레임을 추출한 뒤 그 프레임들을 `-i`로 전달한다(상세 커맨드는 각 어댑터 참고).

- 기존 공통 데이터 경계를 그대로 적용한다 — 외부 벤더에 보낼 필요가 있는 파일만 허용한다
- **입력 과업의 성공 판정은 회신이 실제 파일 내용을 반영하는지로** 한다. 파일명만 읊거나
  "파일을 볼 수 없다"고 답한 것은 실패이며, 산출 과업의 파일 존재 판정과 구분한다

## 파일 산출물 과업 — 공통 규칙만 (벤더 행동은 바뀔 수 있으니 이상하면 재확인)

텍스트가 아니라 **파일**을 만들어야 하는 과업. 채널별 호출 조건과 산출물 위치는 각 어댑터를 따른다.

- **성공 판정은 벤더의 주장이 아니라 파일 존재로** — 실제 아티팩트 위치를 직접 확인하고,
  사용자에게 검증된 실경로(또는 복사해 둔 최종 경로)를 보고한다
- 산출물을 사용자가 원한 위치까지 옮기는 것이 어댑터의 일 — "벤더 폴더에 있어요"로 끝내지 않는다
- 검증은 **실제 사용 방식 그대로** 한다 — 편한 대체 환경은 거짓 통과를 낸다(예: http 서버에서 통과해도 `file://` 더블클릭에서는 실패할 수 있다).
- 이미지 등 시각 산출물은 최종 경로 확인 후 **Read 도구로 사용자에게 표시**한다.
- Codex 이미지 생성 레시피는 `references/adapter-codex.md`를, Antigravity 이미지 생성 레시피는 `references/adapter-antigravity.md`를 호출 전 읽을 것.
- **이미지 생성 전 프롬프트는 `references/image-craft.md`(벤더무관 크래프트)로 채운다** — codex든 agy든 조명·카메라·스타일·구도를 구체화해 품질을 올린다. 단 **네거티브 프롬프트는 벤더별 지원이 달라**(gpt-image-2 미지원) 일괄 권장하지 않는다 — image-craft.md §6·§12와 어댑터별 주의를 따를 것.

## 벤더 불능 시 — 원칙만

사용자가 벤더를 **지명**했다면("코덱스로 점검해줘") 그 벤더 자체가 요구사항이다.
지명한 순간 그 벤더의 계정을 쓰고 있다는 뜻이므로, **복구를 강하게 안내하고 재시도를
기본 흐름으로 삼는다.** 조용히 다른 리뷰어로 대체하지 않는다.

1. **실패를 정확히 보고** — 미설치인지 / 인증 만료인지 / 에러 원문 핵심 한 줄
2. 복구 커맨드는 지명 벤더의 어댑터를 따른다: Codex는 `references/adapter-codex.md`, Antigravity는 `references/adapter-antigravity.md`.
3. **"로그인 끝나면 말해줘 — 바로 재시도할게"** 로 마무리. 여기서 턴을 끝내는 것이
   정답이다(사용자 손이 필요한 단계).
4. **대체 리뷰는 사용자가 동의할 때만** — 다른 벤더 제안은 가능하나, Claude 자체
   리뷰로의 대체는 교차 검증 목적 자체가 무너진다는 점을 반드시 밝히고 제안한다.

벤더를 지명하지 않은 요청("다른 AI 시각으로")이라면 가용한 벤더로 라우팅하면 된다.

## 결과 전달 원칙

1. **벤더 출력은 "그 벤더의 견해"로 전달** — 진실로 relay하지 않는다. 중요한 지적은 가능하면 직접 재확인(파일 대조·간단 실행) 후 "확인됨/미확인" 라벨을 붙인다.
2. 원문 왜곡 금지 — 핵심 findings는 요약하되 severity와 근거를 보존한다.
3. "이상 없음"은 약한 신호다(특히 Gemini는 false-negative 편향) — "문제를 못 찾았다"이지 "문제가 없다"가 아님을 한 줄로 명시한다.
4. 실패(timeout·auth·빈 응답)는 그대로 보고 — 성공한 척 금지.
5. 벤더 stderr/에러를 사용자에게 relay할 때만 32자 이상 연속 토큰을 `[REDACTED]`로 마스킹한다 — 정상 산출물·벤더 입력·로컬 파일 접근에는 적용하지 않는다(해시·ID 오탐 주의).
6. **실행 영수증** — 벤더를 부른 뒤 한 줄로 관측을 남긴다: **요청 벤더·모델 → (알면) 실제 응답 backend → exit/timeout 상태 → 모델 대체가 거부됐으면 그 사실**. "요청 = 실행"을 가정하지 말고 실제 벌어진 것을 적는다 — 라벨 오형식 silent-ignore(모델이 조용히 계정 기본값으로 강등)를 이 영수증이 드러낸다. 순서는 위대로 고정하되 사람이 읽는 한 줄이면 된다(엄격 `Key: Value` 스키마는 불필요). 부르는 쪽(madi 등)이 지정 모델이 실제로 불렸는지 확인할 유일한 신뢰 근거다. 파일 영수증은 opt-in이며 `SECOND_OPINION_RECEIPT`에 JSONL 경로를 설정한다. Codex 호출은 `vendorUsage`과 `vendorUsageStatus`에 rollout 실측을 남기며, `null`은 호출하지 않았다는 뜻이 아니라 수집 불가일 수도 있다. **동시 dispatch 호출마다 서로 다른 `--err` 경로를 사용한다** — 경로를 재사용하면 뒤 호출의 truncate와 앞 호출의 append가 `session id:`를 섞어 사용량을 잘못 귀속시킬 수 있다.
   Claude 호출은 result JSON의 실제 model·token usage·cost를 `vendorUsage`에 남기며
   요청 model과 실제 family가 다르면 exit 4다. 선택적 기대 token 호출(`--expect-output` 또는
   `--expect-output-file`)은 영수증의 `outputCheckStatus`에 `matched`·`missing`·
   `not-requested`·`not-evaluated` 중 하나를 남기고, raw·portable 양쪽의 항상 존재하는
   `outputChecks`에는 준 순서대로 원문 token과 `matched`·`missing` 상태를 남긴다. token을
   요청하지 않으면 `outputChecks`는 빈 배열이 아니라 `null`이다.
   Devin 호출은 export transcript의 스텝별 합계 prompt/completion/cache token과 session ID를
   `vendorUsage`에 남긴다.
7. **portable 영수증** — raw 영수증은 재현용 locator를 보존하므로 저장소 밖에 둔다.
   `SECOND_OPINION_PORTABLE_RECEIPT`는 raw와 독립적으로 opt-in하는 누적 JSONL sink다. 닫힌
   typed emitter가 raw를 필터링하지 않고 조립해 **디스패처가 소유한 locator 필드**를 구조적으로
   배제한다. `hostIsolation`의 dispatcher 소유 config 경로와 검증된 Claude 거부 규칙 목록도 portable 행에서는 안정적인 bundled label이다.
   자유 형식 vendor 문자열에는 민감한 텍스트가 남을 수 있으므로 공개 공유 전 내용을
   검토해야 한다.
   완료된 dispatch는 설정된 각 sink에 append를 한 번씩 독립 시도한다. portable I/O 실패는
   경로 없는 고정 경고만 남기는 fail-open이며 다른 sink나 dispatch exit를 바꾸지 않는다.
   정규화 후 같은 경로 또는 이미 존재하는 같은 파일은 spawn 전 exit 2지만, 이는 보안 경계가
    아닌 평범한 오설정 방지다. 디스패처 자체의 exit 집합은 `0`·`2`·`3`·`4`·`124`(실패한 벤더 자식은 자기 코드, 예: `1`)이고,
    자식이 성공한 plan/review의 변경 관측·관측 실패에는 각각 `5`·`6`이, `bypassPermissions`를 요청한
    claude 호출의 실제 권한 모드가 다르거나 확인되지 않으면 `7`이 추가된다. `ts`는
   타임스탬프일 뿐 상관 키가 아니다. 원자성·동일 행수·순서·행별 짝짓기와 항상 두 행을 보증하지 않는다.
   sink 해석 순서는 환경변수 > `~/.second-opinion/config.json`의 `receipt`·`portableReceipt` >
   없음이다. config가 없거나 깨졌으면 fail-open으로 무시하고 기본 경로를 만들지 않는다. config의
   정적 포인터와 실제 누적 JSONL 파일은 별개이며, 디스패처는 드라이브나 저장 위치 정책으로 경로를
   거부하지 않는다(기존 입출력 충돌 가드는 적용). `--lens-id`/JSON `lens_id`는 해석 없이 양쪽
   영수증에 기록하고 미지정이면 `null`이다.

## 사용량 (선택)

**이 스킬은 quota를 재지 않는다.** 사용량 계측은 호출자 소관이다 — madi 호출자는 어느 프로젝트 폴더에서든
`node "<madi-repo>/tools/usage-guard/checkpoint.mjs" --provider <codex|claude|grok|antigravity>`로 재고,
전체 스냅샷은 `node "<madi-repo>/tools/usage-guard/snapshot-all.mjs"`로 읽는다. `<madi-repo>`는
호출자가 설치한 Madi 저장소의 절대 경로로 바꾼다.
벤더 OAuth source를 그 자리에서 읽는 advisory scheduler이고 gate가 아니라, 조회 실패가 작업을 막지 않는다.

⛔ **캐시된 수치로 잔량을 판단하지 마라.** 스냅샷에 시각이 붙어 있으면 그것부터 읽는다 —
그 시각 뒤에 돈 호출은 반영돼 있지 않다. 낡은 값을 근거로 「여유 있다」고 적으면 그것이 거짓 기록이다.

영수증끼리 사용량을 비교할 때 `totalTokens`를 그대로 쓰지 않는다. 캐시 입력이 포함되고 캐시분은
할인되므로 **캐시 사용량을 보고하는 CLI 영수증에서만** 다음 기준으로 비교한다:

```
비교 기준 = (inputTokens - cachedInputTokens) + outputTokens
```

`reasoningOutputTokens`는 `outputTokens`의 내역이므로 따로 더하지 않는다.
API provider는 캐시 입력을 보고하지 않는다(raw에는 `cachedInputTokens`가 없고 portable에는
`null`). 이 공식을 API에 그대로 옮기면 캐시 입력을 이중차감할 수 있다.

## 리뷰 셸 안전과 사후 관측

Claude plan/review의 셸은 직접 `git push/reset/clean/checkout/restore/switch/rm/commit/merge/rebase`, `branch -d/-D/--delete`, 변경하는 `stash`(인자 없음·옵션으로 시작하는 형태·push/save/pop/apply/drop/clear/branch), PowerShell `Remove-Item`·`rm/del/ri/erase/rd/rmdir`, Bash `rm/rmdir`를 거부한다. `git stash`의 help·version 형태(`-h`·`--help`·`--version`)도 거부된다 — argv 여유를 지키려는 의도된 대가이며, 도움말은 `git help stash`로 본다. `&`, `;`, 파이프 조각도 거부하고 그 줄 전체를 막으며 `permission_denials`에 남긴다. 같은 호출의 다음 명령은 계속된다. git 읽기(`diff/log/status/show/rev-parse/blame/ls-files`, 브랜치 목록, stash list/show, `git -C` 읽기), PowerShell 읽기와 파이프, `node --test`·`node`·`node -e`, `Set-Content`·`Out-File`·리다이렉트·`New-Item`·`Copy-Item`·`Move-Item` 쓰기는 승인 없이 된다. 중첩 `cmd`/PowerShell/Node, .NET 삭제, 변경 하위 명령 앞의 `git -C`/`git -c`는 직접 규칙을 우회한다. 나머지는 brief의 금지 지시와 사후 관측이 맡는다. `--no-host-shell`은 셸과 permission mode를 제거한다.

모든 벤더의 live `--mode plan|review`는 cwd Git 트리의 시작과 끝을 비교한다. 생김·바뀜·지워짐·스테이징, HEAD·브랜치 변경을 세며 기존 미커밋 파일은 다시 바뀌어야 센다. 호출 자신의 `--out`·`--err`와 영수증 파일, 무시 파일과 종료 전에 원복된 변경은 제외된다. 추적하지 않는 중첩 Git 저장소·하위 모듈의 안쪽은 관측·복사하지 않는다. 커밋된 상태 그대로인 파일은 호출 전에 복사하지 않고 변경·삭제 때 호출 시작 시 커밋에서 Git이 되살린 내용을 보존한다. 줄바꿈·필터 변환 때문에 이 보존본은 호출 전 작업 트리 바이트와 다를 수 있다. 기존 미커밋 파일과 추적되지 않는 파일의 보존본은 호출 전 바이트 그대로다. `unchanged`·`changed`·`unavailable`(Git 아님)·`failed`(이유) 중 하나이고, `changed`는 리뷰어가 바꿨다는 귀속 판단이 아니다. raw 영수증은 경로·종류·HEAD/브랜치 전후·실패 이유와 바뀌거나 지워진 파일의 호출 전 내용 보존본 위치(기존 미커밋 내용 포함)를 남긴다. 관측 실패에서도 이미 떠 둔 보존본은 남긴다. 보존본이 남은 호출은 `~/.second-opinion/worktree-preservations.jsonl`에 그 위치와 시각을 쌓으며, 완료된 관측에서는 관측된 변경의 보존본만 남기고 자동 복원하지 않는다. 로그 쓰기 실패는 관측 결과와 경로를 유지한 채 따로 알린다. portable 영수증에는 결과와 변경 경로 수만 남으며 경로·보존본·실패 이유는 없다. `changed`는 stderr에 결과·개수와 HEAD·브랜치 변화, `failed`는 결과·이유를 한 줄로 낸다. 성공한 자식의 `changed`는 exit 5, `failed`는 exit 6으로 기존 0·2·3·4·124와 구별된다(`bypassPermissions`를 요청한 claude 호출의 실제 권한 모드가 다르거나 확인되지 않아 exit 7이 되면 7이 5·6보다 앞선다). 자식 실패·타임아웃은 원래 exit을 유지하고 관측은 영수증·stderr에 남긴다. `--out`은 유지된다. mode 생략·`--dry-run`에는 관측 결과가 없다.

무시 파일, 추적하지 않는 중첩 Git 저장소·하위 모듈의 안쪽, cwd Git 저장소 밖 파일은 관측·보존하지 않아 이 기능으로 호출 전 내용을 되찾을 수 없다.
