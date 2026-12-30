# adapter-codex — Codex/GPT

기본 커맨드는 SKILL.md fast-path 참조.

## 텍스트 과업 세부

### 통합 생성 adapter 계약

`--request-json/--response-json` 경로에서 Codex adapter는 request의 `system`과 `user`를
서로 다른 필드로 받은 뒤 단일-stdin CLI의 명시적 tagged 경계로 직렬화한다. stdout
chunk는 해당 시도가 완료되고 usage까지 검증된 뒤에만 상위 streaming observer에 전달한다.
재시도하더라도 `max_completion_tokens`를 나누거나 바꾸지 않는다. Codex CLI에는 이 상한을
전달할 provider-native 인자가 없으므로 영수증의 `completionTokenLimit`는 요청값과
`not-applicable-cli`를 명시한다.
정상 종료한 구독 어댑터의 출력이 문자열로 존재하지만 공백뿐이면 `vendor-error`/`vendor`
일시 실패로 같은 provider를 재시도한다. 형식 파싱이 실패한 malformed 응답은 영구 실패다.
완료 뒤 Codex rollout
영수증의 token count를 `prompt_tokens`·`completion_tokens`·`total_tokens`로 표준화하며,
이 usage가 Codex 응답의 귀속 증거이므로 없으면 성공처럼 반환하지 않는다. Codex CLI가 응답 model을 직접 보고하지 않으므로
이 경로의 `model_reported`는 정직하게 `none`이다. usage를 읽는 내부 임시 receipt는 caller가
설정한 `SECOND_OPINION_RECEIPT`·`SECOND_OPINION_PORTABLE_RECEIPT`와 분리되며, caller sink는
기존 raw writer와 shipped closed portable emitter가 그대로 기록한다.
두 영수증 모두 `transport=cli`, `vendor=codex`, `provider=null`, 호출자가 준 `lensId`(없으면
`null`)를 기록한다. HTTP provider로의 폴백은 없고 Codex 실패는 다른 벤더 호출로 이어지지 않는다.

빈 출력은 같은 Codex CLI를 다시 띄우며 최대 `1 + max_retries`회(기본값이면 6회) spawn한다.
반복 프로세스 비용이 진단 가치보다 크면 subscription 호출의 `max_retries`를 낮춘다. 영수증끼리
토큰 사용량을 비교하는 식과 그 적용 범위는 `plugins/second-opinion/skills/second-opinion/SKILL.md`의 「영수증 필드와 버전 없는 모델 이름 규칙 (정본)」 절이 정한다.

raw/portable 영수증은 `modelReported`·`effortRequested`·`truncatedSuspected`·원본 stop 신호·
`promptSource`·실측 `promptBytes` 필드를 나란히 두지만, Codex 구독 생성 경로는 요청의
`promptSource`·stop 신호·`truncatedSuspected`·`effortRequested`를 CLI 영수증으로 넘기지 않아 그 값들은 `null`이다
(`CODEX_EFFORT` 값은 raw의 별도 `effort` 필드에 담길 수 있다). `promptBytes`는 실행된 호출에서 직렬화한 실제 brief 바이트이고
spawn 전 실패 행에서는 0이다. raw CLI에만 디스패처가 조립해 리댁션한 `argv`와
`executable`이 추가되고 portable에는 locator를 넣지 않는다.

### Provider 진단 프로브

`node "$CLAUDE_PLUGIN_ROOT/scripts/provider-probe.mjs" --targets-json providers.json`은 나열한
provider/model마다 기존 `--request-json` 경로로 `max_completion_tokens` 64·재시도 0회 요청을 한 번 보내고(구독 CLI provider에는 64 제한이 적용되지 않고 실제 CLI를 띄워 사용량이 든다. `claude`·`agy`는 거절)
status·소요시간·`failureClass`를 표로 낸다. 결과를 저장·캐시하거나 대체 모델을 고르지 않는다.
설정된 raw/portable 영수증만 영구 증거로 남는다.

### 모델 입력 정규화

dispatcher는 `--effort`가 따로 없을 때 `--model sol@ultra`(`sol`에 effort `ultra`)의 마지막 `@ultra`를
effort로 분리한다(`--effort`를 따로 준 호출은 `model@effort`를 분해하지 않는다). `light`·`very-high`·`maximum`은 각각 `low`·`xhigh`·`max`로 바뀌며,
디스패처가 받는 Codex effort는 `low | medium | high | xhigh | max | ultra`이다. Codex 카탈로그는 `CODEX_HOME/models_cache.json`(기본 `~/.codex/models_cache.json`)이다.

버전 없는 `sol`·`luna`·`terra`·`astra`는 그 계열의 최신 카탈로그 모델로 풀리도록 되어 있고, 규칙은 `plugins/second-opinion/skills/second-opinion/SKILL.md`의 「영수증 필드와 버전 없는 모델 이름 규칙 (정본)」 절이 정한다. 카탈로그가 바뀌면 결과도 바뀌므로, 어느 ID로 풀렸는지는 `--dry-run`의 `modelRequested`→`model`과 영수증 `model`에서 확인한다. receipt의 `modelRequested`는 호출자의 원문이고 `model`은 실제 CLI에 전달한 결과다.

Codex cache에는 opencodex가 넣은 프록시 항목(`anthropic/…`·`xai/…`처럼
공급자 네임스페이스를 단 슬러그)도 있다. 디스패처는 opencodex 경유 항목으로 어떤 이름도 해석·라우팅하지 않으므로
`--vendor codex --model opus`는 쓴 그대로 나간다.

### 명시적 review mode

`--mode review`는 실제 repo cwd에서 native `codex exec review -c approval_policy="never" ... -`로 번역한다. sandbox,
worktree, snapshot, packet 분리를 만들지 않는다. mode 생략은 `codex exec -c approval_policy="never" ... -`다(오디오·영상 `app-server` 호출도 `-c approval_policy="never"`와 `thread/start` `approvalPolicy: "never"`를 함께 보낸다).
Codex CLI에는 이 계약이 요구하는 non-sandbox native plan mapping이 없으므로
`--mode plan`은 호출 전 `mode_unsupported`로 실패하며 default로 폴백하지 않는다.

⚠ **Codex의 `--mode review`는 권한을 제한하지 않는다 — Codex CLI의 한계다.**
Claude는 `--tools` allowlist에서 내장 Write·Edit를 빼되 셸은 기본으로 남기고, AGY는 native
plan + 읽기 전용 입력 프로필을 사용한다. Codex에는 그 층이 없다 — 권한을 좁히는 수단이 샌드박스(`-s read-only`)
뿐인데 이 프로젝트는 리뷰에 `-s read-only`를 쓰지 않는다(맥락 전달이 어렵고 결과 품질이 떨어진다. 이미지 생성에만 `-s workspace-write`를 붙인다).
`codex exec review --help`에는 `-s`가 없고(codex-cli 0.169.0 기준), 있는 `--uncommitted`·`--base` 같은 옵션은
**무엇을 볼지**를 고르는 것이지 권한이 아니다. `--mode review`로 부른 호출의 sandbox 값은 mode가 정하지 않고
호출 환경에서 온다 — 기본은 `~/.codex/config.toml`의 설정이며, 명시 CLI 옵션·프로필·앱 세션 정책에
따라 달라질 수 있다(아래 문단).

Codex 텍스트 호출의 `sandbox_mode`는 디스패처가 정하지 않고 사용자의 `~/.codex/config.toml`에서 상속된다. 반면 `approval_policy`는 비대화형 호출이 승인 대기·거절로 멈추지 않도록 디스패처가 호출 단위로 `-c approval_policy="never"`(`app-server`는 `thread/start` `approvalPolicy: "never"` 포함)를 주입해 고정하며 `~/.codex/config.toml`은 수정하지 않는다. 명시 CLI 옵션·프로필·앱 세션 정책에 따라 실제 호출은 달라질 수 있으므로 config 한 줄로 단정하지 않는다. 발주 전에 stderr 실행 헤더의 sandbox·approval 줄을 확인하고, 구현 루프 전에 작업 폴더에 짧게 파일을 써서 쓰기가 되는지 확인한다. `danger-full-access`는 파일 접근 제한을 푸는 설정이며 OS 관리자 권한과 다르다. 사용자 동의로만 켜며 디스패처나 설치가 묵시적으로 켜지 않는다. `~/.codex/config.toml`의 `sandbox_mode`(또는 `approval_policy`) 설정을 되돌릴 때, 새로 추가한 줄만 지우고, 이미 있던 값을 바꿨다면 원래 값으로 복원한다.
→ **Codex 리뷰에서는 brief에 쓰기 금지를 명시하고 호출 후 작업 트리 관측 결과를 확인한다.**
관측 결과는 변경 주체를 가리지 않는다. `--mode review`를 읽기 전용 보증으로 계산하지 않는다.

### 호스트 설정 격리 — 훅과 지시 문서

호출자의 설정은 **두 경로**로 codex 자식에게 간다. 하나는 라이프사이클 훅이고, 다른 하나는
codex CLI가 스스로 읽어 프롬프트에 붙이는 `AGENTS.md`다(codex-cli 0.169.0 기준). `--mode review`는 둘 다 기본 차단이며
argv에 `--disable hooks`와 `-c project_doc_max_bytes=0`이 붙는다.

- **훅** — `hooks`는 codex의 정식 feature 이름이고 `--disable hooks`는 `-c features.hooks=false`와
  같다. `codex features list --disable hooks`에서 `hooks`만 `false`로
  뒤집히고 `plugins`와 `skill_search`는 `true`로 남는다. **플러그인·스킬·MCP 도구를 끄는
  스위치가 아니다** — 다만 그 플러그인이 훅으로만 제공하던 부가 동작은 함께 멈춘다(codex-cli 0.153.4 기준).
- **문서** — `project_doc_max_bytes`는 프로젝트 `AGENTS.md`의 바이트 상한이라 0이면 안 붙는다.
  ⚠ **`CODEX_HOME`의 `AGENTS.md`는 이 키로 걷히지 않는다.** 다른 경로로 실려 그대로 남는다(codex-cli 0.169.0 기준).

`--host-hooks`/`--host-docs`로 한 축을 다시 열고, `--no-host-hooks`/`--no-host-docs`로
`--mode`를 안 준 호출에서도 막는다. ⚠ **`--mode default`는 인자가 아니다** — 「default」는
`--mode`를 아예 생략하는 것이고, 값으로 주면 `exit 2`로 거절된다. 산문 산출이 필요한 codex
호출(리뷰 워크플로 형식에 눌리면 안 되는 경우)이 정확히 이 형태다 —
`--vendor codex --no-host-hooks --no-host-docs`, `--mode` 없이. (`--operation`은 생략하면 `text`라
적지 않아도 되고, 적어도 같다.)
영수증의 `hostIsolation`은 **실행 행에는 넘긴 플래그(항상 포함되는 `-c approval_policy="never"` 포함), 유효한
dry-run 행에는 계획, 영수증을 쓰는 그 밖의 spawn 전 실패 행에는 빈 배열**을 남긴다(인자 검증 오류와
입출력 경로 충돌은 영수증을 쓰기 전에 끝난다). `--mode`를 생략하고 `--no-host-hooks`·`--no-host-docs`도
모두 주지 않아 호스트 격리 축이 하나도 활성화되지 않았을 때만 stderr에 `[dispatch] 격리 없음` 한 줄과
raw·portable 영수증에 `isolationNotice: "격리 없음"`이 기록된다(`--no-host-hooks`·`--no-host-docs`나
`--mode review`가 있으면 기록하지 않는다). 리뷰를 받는 쪽은 호출자
진술이 아니라 그 목록을 보고 판정한다. 그것이 실제로 무엇을 막았는지까지 영수증이 말하지는
않는다 — 집행은 자식 CLI의 것이다.

**`codex debug prompt-input`은 로컬에서** 「모델이 실제로 보는 입력」을 JSON으로 낸다(codex-cli 0.169.0 기준) —
문서 오염을 공짜로 계측하는 자리다. 다만 훅은 런타임에 붙으므로 **이 명령으로는 안 잡힌다.**

- 비-git cwd는 디스패처가 `--skip-git-repo-check`를 자동 판정·삽입한다
- codex는 sandbox 모드와 무관하게 로컬 파일을 읽는다(codex-cli 0.144.1 기준). 큰 내용은 파일로 두고 경로를 지시한다.
  파일 읽기 오류가 발생하면 `/sandbox-add-read-dir`로 읽기 디렉토리를 추가하거나
  `[windows] sandbox="unelevated"`, 또는 bypass를 쓰며, 내용을 brief에 **발췌 동봉**하는 방법은
  안전 폴백으로 유지한다

벤더 argv 조립의 정본은 `scripts/adapters/codex.mjs`(호환 파사드 `scripts/vendor-policy.mjs`)이다. 아래 raw `codex` 커맨드는 그 내부 동작을 설명하는 비정본이고, 실행 정본은 dispatcher 호출이다.

> **Codex Desktop / Windows 호스트 참고**:
> `exec_command`의 셸이 PowerShell이면 Bash의 `timeout`과 `< brief.txt` 리다이렉트를 쓸 수 없다.
> 디스패처 호출(`node ... dispatch.mjs --vendor codex ...`)은 셸과 상관없이 같은 argv이므로 이 문제가 없다.
> brief는 `--brief <파일>`로 주고, 시간 제한은 디스패처 `--timeout`(기본 3600초)이 맡는다.
> 호스트가 자체 실행시간 제한을 두고 있으면 그 한도가 먼저 걸릴 수 있다.

## 파일 입력 과업 — 이미지·오디오·영상 분석

디스패처 호출(`--operation media-analyze` 또는 하위호환 `image-analyze`, `--input <파일>` 최대 16개 반복 가능)이 정본이다. 브리프 본문 안에 파일 경로 문자열만 적으면 멀티모달 첨부가 되지 않으므로 반드시 `--input`으로 명시한다.

### 1. 정적 이미지 단독 분석 (`codex exec -i`)

`--input`이 모두 정적 이미지(`.png`·`.jpg`·`.jpeg`·`.webp`·`.gif`, 파일당 20 MiB 이하)이면 기존 `codex exec -i <이미지파일> ... -` 경로를 그대로 사용한다(codex-cli 0.177.4 기준).

```bash
node "$CLAUDE_PLUGIN_ROOT/scripts/dispatch.mjs" --vendor codex --operation image-analyze \
  --brief brief.txt --input screen.png --model astra --effort low --out out.txt --err err.txt
```

### 2. 오디오·영상 분석 (`codex app-server --stdio`, 구독 경로)

오디오나 영상 파일이 하나라도 `--input`에 포함되면 디스패처는 추가 유료 API 키 없이 구독 기반 `codex app-server --stdio`(`localImage` + `localAudio`)로 실행한다(codex-cli 0.177.4 기준). `--no-host-hooks`·`--no-host-docs` 격리 플래그도 동일하게 전달된다.

```bash
# 오디오 직접 검수 (네이티브 오디오 직접 입력)
node "$CLAUDE_PLUGIN_ROOT/scripts/dispatch.mjs" --vendor codex --operation media-analyze \
  --brief brief.txt --input sample.mp3 --model astra --effort low \
  --no-host-hooks --no-host-docs --out out.txt --err err.txt

# 영상 검수 (키프레임과 추출 오디오로 본 검수 — 로컬 ffprobe/ffmpeg 필요)
node "$CLAUDE_PLUGIN_ROOT/scripts/dispatch.mjs" --vendor codex --operation media-analyze \
  --brief brief.txt --input clip.mp4 --model astra --effort low \
  --no-host-hooks --no-host-docs --out out.txt --err err.txt
```

- **모델 조건(사전 차단)**: 오디오·영상 호출은 `--model` 명시가 필수이며, 활성 `CODEX_HOME/models_cache.json`에서 `input_modalities`에 `audio`가 광고된 모델만 허용한다(가족 이름 `--model astra` 권장; 지원 모델과 해석 결과는 `--list-models`·`--dry-run`으로 확인하며, 미지원 모델이나 `--model` 생략은 spawn 전 `exit 2`로 거절한다).
- **오디오 입력(`"네이티브 오디오 직접 입력"`)**: `.wav`·`.mp3`·`.m4a`·`.ogg`(20 MiB 이하)는 무변환 `localAudio`로 직결하고, 20 MiB 초과(원본 512 MiB 이하) 또는 `.flac`·`.aac`·`.opus`·`.wma`는 `ffmpeg`로 64kbps 모노 24kHz MP3로 격리 변환해 전달한다.
- **영상 입력(「키프레임과 추출 오디오로 본 검수」)**: Codex CLI에는 네이티브 영상 디코더가 없으므로 로컬 영상(`.mp4`·`.mov`·`.mkv`·`.webm`·`.avi`·`.m4v`, 원본 512 MiB 이하) 검수는 **「키프레임과 추출 오디오로 본 검수」** 다. 디스패처가 격리 임시 폴더(`os.tmpdir()/second-opinion-codex-media-*`)에 `ffprobe` 스트림 검사 뒤 ① 장면 전환 우선 키프레임(`select='eq(n,0)+gt(scene,0.25)'`, 최대 8장; 2장 미만 정적·완만 클립만 균등 간격 최대 8장 보충, 가로 최대 1280px JPG)과 ② 64kbps 모노 24kHz MP3 오디오 트랙(무음 영상은 프레임만 첨부하고 매니페스트에 무음 명시)을 추출해 `localImage`+`localAudio`로 주입하며, 정상·실패·타임아웃 모든 종료 경로에서 임시 폴더를 삭제한다.
- **검증·영수증**: raw·portable 양쪽 영수증에 선택 필드 `mediaInspection`(`mode`, `disclosure`, `keyframesExtracted`, `audioAttached`)이 기록되고 `[dispatch]` stderr 요약 줄 끝에도 `media="키프레임과 추출 오디오로 본 검수"`(오디오 단독은 `media="네이티브 오디오 직접 입력"`)가 출력된다. `--out`에는 JSON-RPC 원시 이벤트가 아니라 최종 응답 텍스트만 기록된다. 런타임 미디어 생략·읽기 실패 경고가 관측되면 거짓 통과를 막기 위해 `exit 4`로 실패하며, 비대화형 승인 요청(`ServerRequest`)은 즉시 거절해 멈추지 않는다. rollout에서 읽는 토큰·참고 모델 규칙은 `plugins/second-opinion/skills/second-opinion/SKILL.md`의 「영수증 필드와 버전 없는 모델 이름 규칙 (정본)」 절이 정한다.

## 파일 산출물 과업 — 이미지 생성

### Codex (`image_gen` 구독 내장 도구)

**brief 내용 (정본 — Claude가 brief에 담는다)**: 디스패처가 기본으로 `references/image-craft.md` 비파괴 래퍼를 적용한다(이미 다듬은 프롬프트에서 래퍼를 빼려면 `--no-image-enhance` 또는 `~/.second-opinion/config.json`의 `"imageEnhance": false`를 쓴다). 구독 CLI 내장 `image_gen`(`image_gen.imagegen`) 도구가 직접 받는 인자는 `prompt`·`transparent_background`·`referenced_image_paths`이며, 픽셀 고정 크기나 품질 등급 인자는 내장 도구 스키마에 없다. 종횡비·배경 투명도·참고 이미지·출력 경로·생성 장수는 아래 디스패처 CLI 옵션으로 넘긴다.

```bash
node "$CLAUDE_PLUGIN_ROOT/scripts/dispatch.mjs" --vendor codex --operation image-generate \
  --brief brief.txt --model luna --aspect-ratio 16:9 --image-out out/hero.png \
  --out out.txt --err err.txt
```

- **지원 옵션**:
  - `--aspect-ratio`: `1:1`·`16:9`·`9:16`·`4:3`·`3:4`·`3:2`·`2:3`·`auto` (생략 시 `auto`, 미지원 값은 spawn 전 `exit 2` 거절). 내장 도구에 별도 비율 인자가 없으므로 디스패처가 제어 블록으로 프롬프트 구도를 지시하고, 생성된 픽셀 비율이 명시한 비율(`auto` 제외)과 `0.5%` 넘게 어긋나면 원본을 `<stem>.original<ext>`로 옆에 보존한 뒤 로컬 `ffmpeg` 가운데 자르기(`center crop`, PNG RGBA 알파 보존)로 정확한 비율을 맞춘다.
  - `--background`: `transparent`·`opaque`·`auto` (Codex 전용; `transparent`는 내장 `transparent_background: true`로 매핑되며 `.jpg`/`.jpeg` `--image-out`과 함께 주면 `exit 2` 거절).
  - `--input <파일>`: 참고·편집할 로컬 이미지(`.png`·`.jpg`·`.jpeg`·`.webp`·`.gif`, 50MB 이하, 최대 5장; 초과 시 `exit 2`). 디스패처가 `-i` 대신 내장 `referenced_image_paths` 제어 블록으로 전달하며 참고 그림의 비율에 끌리지 않도록 목표 비율 프레이밍을 함께 지시한다.
  - `--image-out <파일>`: `.png`·`.jpg`·`.jpeg`·`.webp` 저장 경로. `--count 2..4`와 함께 주면 `<stem>-1<ext>`..`<stem>-N<ext>`로 저장한다. Codex 자식이 복사하므로 `--cwd` 안의 경로를 준다.
  - `--count <1..4>`: 생성 장수(범위 밖은 `exit 2`). Codex 내장 도구는 1회 호출당 1장을 생성하므로 디스패처가 내부 순차 반복 호출(`1..N`)로 수행한다.
- **`-s workspace-write` 자동 부착**: 기본 샌드박스에서는 이미지 생성·파일 복사를 수행하지 못해 디스패처가 `-s workspace-write`를 자동 삽입한다. raw `codex exec -s workspace-write` 직접 호출은 비정본(내부 동작 설명용)이며 정본은 디스패처 호출이다.
- 산출물 원본은 `~/.codex/generated_images/` 아래 생성된 뒤 `--image-out` 목표 경로로 복사되며, raw 영수증(`SECOND_OPINION_RECEIPT`)의 `imageGenerate`에 실측 `width`·`height`·`format`·`cropped`·`originalPath`가 기록된다.
- **프롬프트 개선 래퍼(`imageEnhance`)**: 디스패처는 `image-generate` 호출에 `references/image-craft.md` 비파괴 래퍼를 기본으로 적용한다(CLI 옵션이 없어도 적용). 끄려면 `--no-image-enhance` 또는 `~/.second-opinion/config.json`의 `"imageEnhance": false`를 쓰고, 이미 `<second-opinion-image-enhance`·`<second-opinion-image-control` 마커가 든 입력은 원본 그대로 통과한다. raw·portable 영수증과 `--dry-run`의 `imageEnhance`로 적용 여부를 확인한다(상세는 `SKILL.md` 「3b. 이미지 생성」).
- **네거티브 프롬프트**: Codex 내장 `image_gen` 도구에는 별도 negative prompt 매개변수가 없다 — 제외할 것은 프롬프트 본문에 「no extra text」처럼 적는다(OpenAI 이미지 프롬프팅 가이드 기준).
- **이미지 에러 처리**: 모델 접근 거부 → OpenAI 플랜의 이미지 모델 접근 권한 확인 · 생성 timeout → 프롬프트 복잡도를 줄여 재시도 · rate limit → 잠시 후 재시도.

## 설치·업데이트·복구

**정본 = 공식 standalone installer 하나로만 유지한다.** 여러 채널(npm·winget·수동 배치)을 섞지 않는다.
- 설치(Windows) — 공식 안내: <https://learn.chatgpt.com/docs/codex/cli#getting-started>

  ```powershell
  powershell -ExecutionPolicy ByPass -c "irm https://chatgpt.com/codex/install.ps1 | iex"
  ```

  - 설치 경로: `%LOCALAPPDATA%\Programs\OpenAI\Codex\bin\codex.exe` (installer가 User PATH에 자동 등록).
  - **업데이트**는 `codex update`로 올린다(codex-cli 0.169.0 기준).

- **여러 채널 혼용 금지**: npm 전역·winget·수동 배치본을 섞으면 PATH 순서로
  어느 게 실행될지 모호해져 **낡은 본이 조용히 잡히고**, 최신 모델이 서버에서 400
  `"requires a newer version of Codex"`를 낸다(CLI가 낡은 것이지 모델이 막힌 게 아니다).
  기존 난립본은 정리한다: npm shim(`~/AppData/Roaming/npm/codex{,.cmd}`)·
  winget으로 설치한 본·수동 폴더 삭제. installer 재실행으로 최신 갱신.

- **`codex`를 못 찾거나 낡은 게 잡히면** — "미설치"로 단정 말고 순서대로:
  1. **stale PATH 먼저 배제**: 방금 설치·갱신했다면 이 세션(또는 호스트 앱)이 그 전에 떠 있어
     낡은 PATH를 문 것이다 — 새 User PATH는 새로 뜬 프로세스만 읽는다. **호스트 앱 재시작**
     (재부팅 불필요)으로 배제. 급하면 절대경로 `%LOCALAPPDATA%\Programs\OpenAI\Codex\bin\codex.exe`
     직접 호출. **`codex --version` + 실제 모델 스모크로 검증**한 뒤에만 성공으로 본다(파일 존재 ≠ 동작; codex-cli 0.169.0 기준).
  2. 그래도 없으면 위 installer 재실행.

- Codex 인증이 만료되면 터미널에서 `codex login` 1회(codex-cli 0.169.0 기준,
  브라우저 OAuth라 에이전트가 대신 못 한다). 재설치는 `~/.codex/`(auth 포함)를 건드리지 않으므로
  재로그인이 필요 없는 게 정상.
- **자주 보이는 실패 진단(`failureClass`·`failureActor`·`remedy`)**:
  - `input_too_large`(stderr 또는 `app-server` `turnErrorMessage`): `bad-invocation`/`caller`로 분류하고 brief 축소·분할을 안내한다(자식 종료 코드 유지, 예: `exit=1`).
  - `models_cache.json` 스키마 손상(`supports_reasoning_summaries` 누락 등): `vendor-state-corrupt`/`dispatcher`로 분류하고 수동 백업·삭제 명령만 안내한다(디스패처는 벤더 캐시를 자동 백업·삭제·재실행하지 않으며 자식 종료 코드 유지, 예: `exit=1`).
