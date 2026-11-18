# adapter-antigravity — Antigravity/Gemini

기본 커맨드는 SKILL.md fast-path 참조.

## 텍스트 과업 세부

### 명시적 plan/review mode

`--mode plan|review`는 caller가 요청할 때만 사용한다. 두 값 모두 AGY native
`--mode plan`으로 번역되고 `--dangerously-skip-permissions`는 제거된다. 실제 `--cwd`가
그대로 `--add-dir`에 결속되므로 별도 sandbox·worktree·snapshot 없이 같은 프로젝트 전체를
읽는다. mode 생략은 기존 default full-access 호출이며 자동으로 plan이 되지 않는다.

headless plan은 승인 프롬프트를 띄울 수 없어 `command` 도구를 auto-deny한다. dispatcher는
explicit plan/review 입력에 `agy-native-readonly/v1` control envelope를 자동 결합해
native 파일 읽기·목록·검색만 사용하고 terminal·command·shell·`git diff`를 실행하지
않도록 한다. mode 생략이나 다른 벤더의 입력은 바꾸지 않는다. 적용 사실은 dry-run과
receipt의 `inputProfile`에서 확인한다. 그래도 auto-denial 뒤 0바이트가 반환되면
dispatcher는 provider exit 0을 성공으로 승격하지 않고 exit 4로 닫는다.

**plan/review는 `--cwd` 안만 읽는다.** 작업 폴더 밖 파일을 `read_file`로 읽으려 하면 agy가 헤드리스에서
자동 거부하고, 그때까지의 작업을 버린 채 출력 없이
끝낸다. stderr 원문은 `jetski: no output produced — a tool required the "read_file" permission that headless
mode cannot prompt for, so it was auto-denied.`이다. `--err`를 준 호출이면 dispatcher가 이 문장에서 도구
이름을 뽑아 `dispatch agy permission denied` 줄과 영수증 `vendorDenial`로 남긴다. 리뷰에 필요한 파일은
`--cwd` 안에 두거나 brief에 싣는다. 밖 읽기를 여는 플래그(`--add-dir` 추가)는 쓰기 범위까지 넓힐 수 있어
제공하지 않는다.

- **brief는 무-플래그 stdin으로** (파일 리다이렉트) — 대용량 입력도 통과하고, argv 경로의
  30,000자 한계가 없다. 파일 리다이렉트가 stdin을 닫아주므로 hang 걱정도 없다. stdin은
  미문서화(#525/#542)라 자동업데이트로 다시 깨질 수 있으므로, 대형 입력이나 재파손 시
  `--add-dir`로 디렉토리를 허용하고 파일 경로를 읽게 하는 폴백을 쓴다
- 디스패처는 `--cwd`를 모든 AGY operation의 `--add-dir`로 전달한다. AGY는 process
  cwd와 무관하게 이전 host project를 선택할 수 있어, spawn cwd와 영수증 cwd만으로는
  파일 접근 대상을 결속하지 못한다 — 이 결속이 그 최소 수정이다.
- hidden sentinel을 읽었는지 기계적으로 확인해야 하면 `--out <path>`와
  `--expect-output <ASCII-token, max 1024 chars>`을 추가한다. token은 대상 파일에만 두고 brief에는
  exact 파일 경로와 읽기 지시만 쓴다. token은 AGY argv·stdin에는 전달되지 않지만 raw·portable receipt에는 원문 그대로 기록되며,
  receipt sink는 벤더가 읽을 수 있는 입력 경로에 두지 않는다. stdout에 없으면 raw `--out`은 보존한 채 exit 4 / `outputCheckStatus=missing`이다.
- ⚠️ argv로 줄 때(`-p "$(cat brief.txt)"`)만 적용되는 함정 둘: **`</dev/null` 필수**
  (stdin 안 닫으면 무한 hang) + **30,000자 한계** (Windows CreateProcess) — 특별한
  이유가 없으면 stdin 경로를 기본으로 쓸 것
- AGY의 모델 생략과 버전 없는 `gemini`는 Gemini 4 Hydrogen으로 고정한다. 이 기본 선택에서 effort를 생략하면 `gemini-4-hydrogen-high`를 전달한다. 이름으로 명시한 Gemini 4 모델(`argon`·`hydrogen`·`carbon`, `gemini-4-argon` 같은 기본 ID)도 이름에도 `--effort`에도 effort가 없으면 카탈로그와 상관없이 `-high`를 붙인다. 모델명 없는 Gemini 4(`gemini-4`·`Gemini 4`·`gemini-4-high`)는 exit 2로 거부하고, 메시지에 세 ID를 보인다. 이름에 Gemini 4나 Argon·Hydrogen·Carbon이 들어가면(자리와 상관없이) 허용 목록으로 판정한다. 이름을 소문자로 바꾸고 문자·숫자가 아닌 것을 모두 뺀 뒤, 「(선택) agy·antigravity 접두어 + (선택) gemini 또는 gemini 4 + Argon·Hydrogen·Carbon 중 하나 + (선택) effort 낱말 하나(low·medium·high, Hydrogen·Carbon은 xhigh까지)」 꼴이어야 받는다. 그 밖(`gemini4`·`gemini-4.0-hydrogen`·`hydrogen-max`)은 모두 거부한다. 4 없이 모델 이름만 쓴 꼴(`hydrogen`·`gemini-hydrogen`)도 그 Gemini 4 모델로 본다. Gemini 4 Carbon은 계정·카탈로그에 따라 없을 수 있고, 없으면 agy에서 실패한다. Orchestrator는 정식 ID `gemini-pro-orchestrator-g1-pro`로 부른다 — 표시 이름 「Orchestrator (Argon)」은 Argon이 들어 있어 거부된다.
- Gemini 4는 세 모델이다 — Gemini 4 Argon(초기 프리미엄), Gemini 4 Hydrogen(후기 실속), Gemini 4 Carbon(후기 프리미엄). 이름 없이(`gemini`만, 또는 모델 생략) 부르면 Hydrogen만 불리고, Argon·Carbon은 `argon`·`carbon`이나 정확한 ID(`gemini-4-argon`·`gemini-4-carbon`)를 명시해야만 불린다. 카탈로그에 둘이 있어도 `gemini`는 그쪽으로 가지 않는다. 어떤 모델과 effort 변형이 카탈로그에 실리는지는 계정·카탈로그에 따라 다르다. 예를 들어 Argon은 low·medium·high, Hydrogen은 low·medium·high·xhigh까지 실린 계정이 있고, Carbon이 없는 계정이 있다.
- AGY 모델 목록은 계정·카탈로그에 따라 다르다(`agy models`로 확인한다). 한 계정의 예: `gemini-4-hydrogen-{low,medium,high,xhigh}`, `gemini-4-argon-{low,medium,high}`, `gemini-3.8-flash-{low,medium,high}`, `claude-opus-5-5-{low,medium,high}`, `claude-sonnet-5-5-{low,medium,high}`, `gpt-oss-120b-medium`, `gemini-pro-orchestrator-g1-pro`. 예시의 `--model gemini --effort high`는 `gemini-4-hydrogen`에 effort `high`로 나간다. 이 예처럼 Carbon이 없는 계정이 있다.
- 기본 ID와 `--effort low|medium|high`를 함께 쓸 수 있다. `--effort xhigh`는 Gemini 4 Hydrogen 또는 Gemini 4 Carbon의 정확한 XHigh ID가 현재 카탈로그에 있을 때만 그 ID로 바꾼다. Gemini 4 Carbon의 카탈로그 등재는 별도이며, 이 동작이 구독 권한을 부여하지 않는다.
- effort 표기는 두 가지가 함께 쓰인다. 꼬리 없는 기본 ID(`gemini-4-hydrogen`)는 `--effort low|medium|high`를 받고, 꼬리가 붙은 ID(`gemini-4-hydrogen-high`, `gemini-3.8-flash-medium`, `claude-opus-5-5-high`)는 이름에 effort가 있어 `--effort`를 받지 않는다. 꼬리 ID에 `--effort`를 함께 주면 디스패처가 exit 2로 거절한다. Gemini 4가 아닌 꼬리 없는 ID에 `--effort`를 빼면 agy가 effort를 요구하며 거절한다. 디스패처가 꼬리를 붙이는 곳은 두 곳이다: effort 없는 Gemini 4 기본 ID(`gemini`·모델 생략·이름으로 명시한 Argon·Hydrogen·Carbon)는 `-high`, `--effort xhigh`는 카탈로그의 `-xhigh` ID(Hydrogen·Carbon만, 이미 꼬리가 붙은 ID에 xhigh를 주면 exit 2).
- `agy models`는 정규 slug를 보여준다. 접미사가 있는 ID를 직접 지정할 때는 `--effort`를 생략한다. 영수증 `model`은 전달한 ID이며 백엔드 모델의 별도 확인은 아니다.
- 정확한 카탈로그 항목이 family/version 추론보다 우선한다. Claude Code를 지명하려면 `--vendor claude --model opus`로 벤더를 고정한다.
- ⚠️ `antigravity chat`은 이 스킬의 headless 채널이 아니다 — IDE 채팅 디스패치이며
  `--model` 표면이 `agy`와 다르다. headless second-opinion에는 반드시 `agy`를 쓸 것
- ⚠️ quota: 사용량이 여러 모델에서 **동일 %로 동반 상승**한다 —
  **모델을 바꾸면 quota를 아낀다고 가정하지 말 것** (풀 구조 미확정)
- ⚠️ Antigravity가 제공하는 Claude 모델(Opus/Sonnet)은 Claude Code 결과를 독립
  벤더로 교차 검증했다는 증거가 아니다. 사용자가 Claude-family 고추론 렌즈를 명시하면
  쓸 수 있지만, 그 결과는 Antigravity 호스트의 Claude-family 의견으로 라벨링하고
  Claude Code host/runtime 검증으로 포장하지 말 것
- Codex 불능 상태에서 GPT 계보의 제3 시각이 필요하면: **`"GPT-OSS 120B (Medium)"`**
  (OpenAI 오픈웨이트, Antigravity 제공). 단 Codex 본체의 대체가 아니라 추가
  시각이며, 지명 벤더 무단 대체 금지 규칙은 그대로 적용된다
- **인증: Antigravity IDE 로그인을 공유** — IDE에 로그인돼 있으면 agy 별도
  로그인 불필요. IDE가 없거나 응답 없이 exit 0이면 `agy` 1회 대화 실행(로그인) 안내

정본은 `scripts/vendor-policy.mjs`이며 아래 커맨드는 비정본 설명이다.

> **Codex Desktop / Windows 호스트 참고**:
> SKILL.md fast-path의 Bash 예시는 Bash 문법이다. Codex Desktop의 `exec_command`에서는 `timeout`과
> `< brief.txt` 리다이렉트를 그대로 쓸 수 없다.
>
> `agy`가 PATH에 없을 수 있다 — Codex 세션에서 `Get-Command agy`가 실패해도
> 디스패처는 다음 fallback 경로를 스스로 찾는다:
> `$env:LOCALAPPDATA\agy\bin\agy.exe`
> (예: `C:\Users\<user>\AppData\Local\agy\bin\agy.exe`)
>
> PowerShell 등가 패턴:
>
> ```powershell
> node "$env:CLAUDE_PLUGIN_ROOT/scripts/dispatch.mjs" --vendor agy --brief brief.txt --model gemini --effort high --out out.txt --err err.txt
> ```
>
> `agy models` 출력으로 사용 가능한 모델 라벨을 확인할 수 있다 (Codex 세션에서도 통과).

## 파일 입력 과업 — 이미지·영상 분석

이미지와 영상 모두 파일이 있는 디렉토리를 허용하고 짧은 경로 지시를 brief.txt에 적는다.
디스패처가 brief를 stdin으로 보내고 닫는다. 임의 셸 `timeout` wrapper는 쓰지 않는다. **리뷰에 300초 같은
짧은 `--timeout`을 주지 않는다** — 30분을 넘는 리뷰도 있다. 오래 걸리는 호출은
dispatcher의 3600초 비용 백스톱 아래 백그라운드로 관찰하고, `exit 124`·빈 출력은 성공이나
"리뷰 없음"으로 바꾸지 않는다.

```bash
FILE="<이미지 또는 영상 파일의 절대경로>"
node "$CLAUDE_PLUGIN_ROOT/scripts/dispatch.mjs" --vendor agy --operation image-analyze --brief brief.txt --cwd "$(dirname "$FILE")" --input "$FILE" --model gemini --effort high --out out.txt --err err.txt
```

## 파일 산출물 과업 — 이미지 생성

이미지 생성 전 `references/image-craft.md`(벤더무관 프롬프트 크래프트)로 프롬프트를 채운다.

### Antigravity (agy)

**brief 내용 (정본 — Claude가 brief에 담는다)**: image-craft로 채운 프롬프트 + 저장 지시. 예:

```text
Generate an image: <프롬프트>. Save it as <파일명>.png.
```

**실행 (정본 — 디스패처)**: `node "$CLAUDE_PLUGIN_ROOT/scripts/dispatch.mjs" --vendor agy --operation image-generate --brief brief.txt --model gemini --effort high --out out.txt --err err.txt` — raw `echo … | "$AGY"`는 비정본(내부 동작 설명용)이며 정본은 디스패처 호출이다.

- 사진급 생성모델을 지원한다. 단 **저장 위치 지시를 무시**하고 자기 scratch 디렉토리
  `~/.gemini/antigravity-cli/scratch/`에 저장한다 (파일명은 지시대로 따름) — 거기서
  회수해 사용자가 원한 위치로 복사
- "IMG-SAVED" 같은 성공 답변이 요청 경로 기준으로는 거짓일 수 있다

## 설치·업데이트·복구

- **설치·업데이트(같은 명령, 공식 installer)** — Windows PowerShell:
  `irm https://antigravity.google/cli/install.ps1 | iex`
  / macOS·Linux: `curl -fsSL https://antigravity.google/cli/install.sh | bash`
  (v1.0.15 이상이 필요하다 — 미만이면 위 명령을 다시 실행해 업데이트한다. 기본 모델 ID에 `--effort`를
  따로 주는 호출은 agy가 effort를 별도 축으로 받기 시작한 1.1.26 이상이 필요하다).
  **검증**: `agy --version` + 실제 스모크(파일 존재 ≠ 동작). Antigravity IDE가 깔려 있어도
  headless CLI `agy`는 별개다 — IDE 존재를 설치됨으로 오인하지 말 것. 채널 혼용 시 stale
  PATH로 낡은 본이 잡힐 수 있으니 설치 후 호스트 앱 재시작으로 배제.
- agy 인증 문제: `agy` 1회 대화 실행(재로그인)
