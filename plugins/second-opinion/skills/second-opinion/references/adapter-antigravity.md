# adapter-antigravity — Antigravity/Gemini

기본 커맨드는 SKILL.md fast-path 참조.

## 텍스트 과업 세부

### 명시적 plan/review mode

`--mode plan|review`는 caller가 요청할 때만 사용한다. 두 값 모두 AGY native
`--mode plan`으로 번역되고 `--dangerously-skip-permissions`는 제거된다. 실제 `--cwd`가
그대로 `--add-dir`로 전달되고 별도 sandbox·worktree는 만들지 않는다. plan/review가 작업 트리 변경 관측용으로 남기는 보존본은 AGY의 작업 복제본이 아니다(`adapter-claude.md`의 「리뷰 셸 안전과 사후 관측」). AGY가 읽을 수 있는
범위는 같은 프로젝트 전체이지만, 실제로 무엇을 읽는지는 AGY가 정하며 dispatcher가 보장하지 않는다. mode 생략은 기존 default full-access 호출이며 자동으로 plan이 되지 않는다.

headless plan은 승인 프롬프트를 띄울 수 없어 `command` 도구를 auto-deny한다. dispatcher는
explicit plan/review 입력에 `agy-native-readonly/v1` control envelope(자연어 지시문)를 자동 결합해
native 파일 읽기·목록·검색만 사용하고 terminal·command·shell·`git diff`를 실행하지
않도록 모델에 지시한다. 도구 실행을 dispatcher가 직접 막는 것은 아니다. 이 지시문은 mode 생략이나 다른 벤더에는 붙지 않는다(이미지 생성의 제어 블록과 기본 프롬프트 개선 래퍼는 별개다). 적용 사실은 dry-run과
receipt의 `inputProfile`에서 확인한다. 그래도 auto-denial 뒤 0바이트가 반환되면
dispatcher는 provider exit 0을 성공으로 승격하지 않고 exit 4로 닫는다.

**plan/review는 `--cwd` 안만 읽는다(agy 1.3.1 기준).** 작업 폴더 밖 파일을 `read_file`로 읽으려 하면 agy가 헤드리스에서
자동 거부하고, 그때까지의 작업을 버린 채 출력 없이
끝낸다. stderr 원문은 `jetski: no output produced — a tool required the "read_file" permission that headless
mode cannot prompt for, so it was auto-denied.`이다. `--err`를 주었고 stdout이 비었으며 timeout이 아니면,
dispatcher가 stderr 마지막 16KB에서 이 문장의 도구 이름을 뽑아 `dispatch agy permission denied` 줄과 영수증
`vendorDenial`로 남긴다(영수증은 sink를 설정했을 때만이다. auto-denied·denied permission 낱말만 있으면 도구는 null, 다른 문구는 탐지하지 못한다).
탐지 조건과 exit는 SKILL.md 정본이다. 리뷰에 필요한 파일은
`--cwd` 안에 두거나 brief에 싣는다. 밖 읽기를 여는 플래그(`--add-dir`)는 폴더를 작업 공간에 넣어 쓰기 범위도 함께 넓히므로
제공하지 않는다(agy 1.5.11 기준).

- **brief는 무-플래그 stdin으로 넘어가며 8 MiB를 넘으면 거절된다**(`brief exceeds 8MB`, 모든 벤더 공통 상한 `MAX_BRIEF_BYTES`). 이 크기 계약의 정본은 이 항목이다. stdin은 미문서화(#525/#542)라 agy 자동업데이트로 다시 깨질 수
  있다. 디스패처에는 `--add-dir` 옵션이 없어(`unknown argument`로 거절) 폴백이 필요하면 파일을
  `--cwd` 안에 두고 brief에 그 파일 경로를 적어 읽게 한다
- 디스패처는 `--cwd`를 모든 AGY operation의 `--add-dir`로 전달한다. AGY는 process cwd와 무관하게 이전 host project를 선택할 수 있어, spawn cwd와 영수증 cwd만으로는 파일 접근 대상을 결속하지 못한다.
- hidden sentinel을 읽었는지 기계적으로 확인해야 하면 `--out <path>`와
  `--expect-output <token: 공백 없는 출력 가능 ASCII 0x21-0x7e, max 1024 chars>`을 추가한다. token은 대상 파일에만 두고 brief에는
  exact 파일 경로와 읽기 지시, “읽은 토큰을 한 줄로 내라”를 쓴다. 앞뒤 공백을 뺀 저자 본문의 한 줄이 token과
  정확히 같거나 백틱 한 쌍으로 감싼 token일 때만 센다. 문장 속 언급·부정문·목록·같은 줄의 다른 글자는 세지 않는다. 마크다운 인용(`>`) 줄과 펜스 코드블록(```` ``` ````·`~~~`) 안의 줄도 세지 않는다(인용 줄은 바깥 펜스를 열거나 닫지 않음).
  token은 AGY argv·stdin에는 전달되지 않지만 raw·portable receipt에는 원문 그대로 기록되며,
  receipt sink는 벤더가 읽을 수 있는 입력 경로에 두지 않는다. AGY가 exit 0으로 끝났는데 표시 줄이 없으면 raw `--out`은 보존한 채 exit 4 / `outputCheckStatus=missing`이며, 본문에 언급만 됐으면 stderr가 `mentioned without marker line`으로 따로 알린다(AGY가 비영 종료하거나 timeout이면 그 종료값을 유지하고 검사는 `not-evaluated`다).
- AGY의 모델 생략과 버전 없는 `gemini`는 Gemini 4 Hydrogen으로 간다. Gemini 4 허용·거부 규칙과 **Helium**(`gemini-helium-low`/`medium`/`high`/`xhigh`는 `--effort` 없이, `gemini-helium`·`helium`은 `--effort low|medium|high|xhigh`를 허용 — `--effort xhigh`는 카탈로그에 `gemini-helium-xhigh`가 있을 때만 선택되고 없으면 exit 2; `--vendor`를 생략해도 구독 CLI 카탈로그 기준으로 `helium`·`gemini-helium`은 `agy:gemini-helium`으로 해석되지만 `pro`·`flash` 같은 일반 티어 단어는 자동 라우팅에서 제외되어 exit 2) 규칙은 `dispatch.mjs --help`가 정본이다. Gemini REST API(`--request-json`)에서는 계열명 `helium`이 동적 목록 조회를 통해 `gemini-4-helium`으로 해석되고, 응답이 보고하는 동일 모델명 `gemini-helium` 단일 짝만 수락된다(정확한 전체 ID는 목록 조회 없이 원문 전송). Argon·Carbon·Neon은 `argon`·`carbon`·`neon`이나 정확한 ID를 명시해야만 불린다. Orchestrator는 정식 ID `gemini-pro-orchestrator`·`gemini-pro-orchestrator-argon`·`gemini-pro-orchestrator-neon`으로 부른다. 현재 `agy models` 목록에는 `gemini-4-argon`과 `gemini-pro-orchestrator-argon`이 나오지 않으므로 호출 전에 `agy models`로 가용 여부를 확인한다(목록에 없는 ID는 `agy`에서 실패한다). 어떤 모델과 effort 변형이 있는지는 계정·카탈로그에 따라 다르다.
- AGY 모델 목록은 계정·카탈로그에 따라 다르다(`agy models`로 확인한다). 예시의 `--model gemini --effort high`는 Gemini 4 Hydrogen에 effort `high`로 나간다.
- effort 표기는 두 가지다. 꼬리 없는 기본 ID는 `--effort low|medium|high`를 받고, 꼬리가 붙은 ID(`<기본 ID>-high` 꼴)는 이름에 effort가 있어 `--effort`를 함께 주면 디스패처가 exit 2로 거절한다. `--effort xhigh`는 Gemini 4 Hydrogen·Carbon·Neon 및 Helium의 `-xhigh` ID가 현재 카탈로그에 있을 때만 그 ID로 바뀌며, 이 동작이 구독 권한을 부여하지는 않는다. 나머지 규칙은 `--help`가 정본이다.
- `agy models`는 정규 slug를 보여준다. 접미사가 있는 ID를 직접 지정할 때는 `--effort`를 생략한다. 영수증 `model`은 디스패처가 전달한 ID이며 백엔드 모델의 별도 확인은 아니다.
- Claude Code를 지명하려면 `--vendor claude --model opus`로 벤더를 고정한다.
- ⚠️ IDE CLI의 `chat`(실행 파일명 `antigravity-ide`)은 이 스킬의 headless 채널이 아니다 — IDE 채팅 세션을 열며
  `--model` 대신 `--mode ask|edit|agent`를 받는다(Antigravity IDE 1.107.0 기준). headless second-opinion에는 반드시 `agy`를 쓸 것
- ⚠️ quota: 같은 그룹(Gemini / Claude·GPT) 안의 모델은 주간·5시간 한도를 함께 쓴다 —
  **같은 그룹 안에서 모델을 바꿔도 quota가 줄지 않는다**(agy 1.5.11 문서 기준)
- ⚠️ Antigravity가 제공하는 Claude 모델(Opus/Sonnet)은 Claude Code 결과를 독립
  벤더로 교차 검증했다는 증거가 아니다. 사용자가 Claude-family 고추론 관점을 명시하면
  쓸 수 있지만, 그 결과는 Antigravity 호스트의 Claude-family 의견으로 라벨링하고
  Claude Code host/runtime 검증으로 포장하지 말 것
- **인증: Antigravity IDE 로그인을 공유** — App·CLI·IDE 확장이 하나의 인증 계층을 쓰므로 IDE에 로그인돼 있으면 agy 별도
  로그인이 필요 없다(agy 1.5.11 문서 기준). IDE가 없거나 응답 없이 exit 0이면 `agy` 1회 대화 실행(로그인) 안내

벤더 argv 조립의 정본은 `scripts/adapters/agy.mjs`(호환 파사드 `scripts/vendor-policy.mjs`)이다. 아래 raw `agy` 커맨드는 그 내부 동작을 설명하는 비정본이고, 실행 정본은 아래 dispatcher 호출이다.

> **Codex Desktop / Windows 호스트 참고**:
> SKILL.md fast-path의 Bash 예시는 Bash 문법이다. 셸이 PowerShell이면 `timeout`과
> `< brief.txt` 리다이렉트를 그대로 쓸 수 없다. 셸을 Bash로 지정하면 쓸 수 있다.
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
> `agy models` 출력으로 사용 가능한 모델 라벨을 확인할 수 있다 (agy 1.5.11 기준).

## 파일 입력 과업 — 이미지·영상 분석

이미지와 영상 모두 파일이 있는 디렉토리를 허용하고 짧은 경로 지시를 brief.txt에 적는다.
디스패처가 brief를 stdin으로 보내고 닫는다. 임의 셸 `timeout` wrapper는 쓰지 않는다. **리뷰에 300초 같은
짧은 `--timeout`을 주지 않는다.** 오래 걸리는 호출은
dispatcher의 3600초 비용 백스톱 아래 백그라운드로 관찰하고, `exit 124`·빈 출력은 성공이나
"리뷰 없음"으로 바꾸지 않는다.

```bash
FILE="<이미지 또는 영상 파일의 절대경로>"
node "$CLAUDE_PLUGIN_ROOT/scripts/dispatch.mjs" --vendor agy --operation media-analyze --brief brief.txt --cwd "$(dirname "$FILE")" --input "$FILE" --model gemini --effort high --out out.txt --err err.txt
```

(`--operation image-analyze`도 동일하게 동작한다.)

## 파일 산출물 과업 — 이미지 생성

실제 백엔드 이미지 모델 ID는 `gemini-nano-banana-3`(나노바나나3)이고, 앱 화면 배지에는 「Neon Banana」로 표시된다.

디스패처는 `image-generate` 호출에 `references/image-craft.md`(벤더무관 프롬프트 크래프트) 비파괴 래퍼를 기본으로 적용한다(이미 다듬은 프롬프트에서 래퍼를 빼려면 `--no-image-enhance` 또는 `~/.second-opinion/config.json`의 `"imageEnhance": false`를 쓴다). AGY CLI stdout과 디스패처 영수증의 `model`은 호출로 넘긴 Gemini 모델 ID를 기록할 뿐 백엔드 이미지 모델 ID(`gemini-nano-banana-3`)를 따로 보고하지 않는다(`--mode`는 생략하고 산출 파일 존재와 내용을 직접 확인한다).

### Antigravity (agy)

**brief 내용 (정본 — Claude가 brief에 담는다)**: 피사체·카메라·조명·구도 묘사(디스패처가 `references/image-craft.md` 비파괴 래퍼를 기본 적용하며, 이미 다듬은 프롬프트는 `--no-image-enhance` 또는 `~/.second-opinion/config.json`의 `"imageEnhance": false`로 끈다). 종횡비·참고 이미지·출력 경로·장수는 디스패처 CLI 옵션으로 넘긴다.

```bash
node "$CLAUDE_PLUGIN_ROOT/scripts/dispatch.mjs" --vendor agy --operation image-generate \
  --brief brief.txt --model gemini --effort high --aspect-ratio 16:9 --image-out out/hero.png \
  --out out.txt --err err.txt
```

raw `echo … | "$AGY"`는 비정본(내부 동작 설명용)이며 정본은 디스패처 호출이다.

- **지원 옵션과 사전 거절**:
  - `--aspect-ratio`: 내장 `generate_image`(`AspectRatio`)가 받는 **7종** `1:1`·`2:3`·`3:2`·`3:4`·`4:3`·`9:16`·`16:9` (생략 시 `1:1`; `auto`를 포함한 그 밖의 값은 spawn 전 `exit 2` 거절).
  - `--input <파일>`: 참고·편집·합성 이미지(`.png`·`.jpg`·`.jpeg`·`.webp`·`.gif`, 50MB 이하, 내장 `ImagePaths` 상한 **최대 3장**; 4장 이상은 spawn 전 `exit 2` 거절). 디스패처가 입력·출력 부모 폴더를 `--add-dir`에 자동 결속하고, 참고 이미지 비율에 끌리지 않도록 명시적 `AspectRatio` 전달을 제어 블록으로 함께 지시한다.
  - `--image-out <파일>`: `.png`·`.jpg`·`.jpeg`·`.webp` 목표 경로(`--count 2..4`이면 `<stem>-1<ext>`..`<stem>-N<ext>`). 명시한 `--aspect-ratio`와 실제 생성 픽셀 비율이 `0.5%` 넘게 어긋나면 원본을 `<stem>.original<ext>`에 보존한 뒤 로컬 `ffmpeg` 가운데 자르기(`center crop`)로 정확한 비율을 맞추고 raw 영수증 `imageGenerate`에 실측 `width`·`height`를 기록한다.
  - **동시 실행 충돌 방지**: 이미지 제어 옵션(`--aspect-ratio`·`--input`·`--image-out`·`--count`)이 주어진 호출(및 `--count 2..4` 각 회차)에서 고유 `ImageName`(`generated_output_<n>_<8hex>`)을 지시한다(제어 옵션이 없는 호출에는 제어 블록이 붙지 않아 `ImageName` 지시가 생략된다). 출력 회수 시 자기 고유 이름 파일을 우선 선택하며 다른 호출의 고유 이름 파일은 제외한다(자기 파일 없이 다른 호출 파일만 있으면 `--image-out` 지정 시 `exit 4`로 차단하고, `--image-out` 생략 시에는 `outputs: []`로 반환하며 `exit 0`으로 끝난다).
  - `--count <1..4>`: AGY 내장 `generate_image`는 1회 호출당 1장을 생성하므로 디스패처가 내부 순차 반복 호출(`1..N`)로 처리한다(범위 밖은 `exit 2`).
  - `--no-image-enhance`: 기본 켜짐인 `references/image-craft.md` 비파괴 프롬프트 개선 래퍼를 이번 호출에서만 끈다(상시 끄기는 `~/.second-opinion/config.json`의 `"imageEnhance": false`, 상세는 `SKILL.md` 「3b. 이미지 생성」).
  - `--background`: AGY `generate_image` 도구 스키마에 배경 투명도 인자가 없으므로 spawn 전 `exit 2`로 거절한다.
- 산출 파일이 요청 경로에 있는지 직접(`Read` 도구) 확인한다.

## 설치·업데이트·복구

- **설치(공식 installer)** — Windows PowerShell:
  `irm https://antigravity.google/cli/install.ps1 | iex`
  / macOS·Linux: `curl -fsSL https://antigravity.google/cli/install.sh | bash` (agy 1.5.11 기준).
  **업데이트**는 `agy update`(agy 1.5.11 기준 하위 명령)다.
  (v1.0.15 이상이 필요하다 — 미만이면 `agy update`로 업데이트한다. 기본 모델 ID에 `--effort`를
  따로 주는 호출은 agy가 effort를 별도 축으로 받기 시작한 1.1.26 이상이 필요하다).
  **검증**: `agy --version` + 실제 스모크(파일 존재 ≠ 동작). Antigravity IDE가 깔려 있어도
  headless CLI `agy`는 별개의 설치물이다(IDE 실행 파일은 `antigravity-ide`, CLI는 `agy`, agy 1.5.11 기준) — IDE 존재를 설치됨으로 오인하지 말 것. 채널 혼용 시 stale
  PATH로 낡은 본이 잡힐 수 있으니 설치 후 호스트 앱 재시작으로 배제.
- agy 인증 문제: `agy` 1회 대화 실행(재로그인)
- **자주 보이는 실패 진단(`failureClass`·`failureActor`·`remedy`)**:
  - `RESOURCE_EXHAUSTED` / `429` 속도·할당량 한도: `rate-limited`/`vendor`로 분류하고 리셋 대기(응답에 표시된 경우 포함) 후 재호출 또는 호출자의 명시적 모델 변경을 안내한다(자동 전환 없음, 자식 종료 코드 유지).
  - 헤드리스 권한 자동 거부(`vendorDenial`): `auth-failed`/`caller`로 분류하고 필요한 파일을 `--cwd` 안에 두거나 brief에 포함하도록 안내한다(`exit=4` 유지).
