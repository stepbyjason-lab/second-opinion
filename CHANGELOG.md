# Changelog

> Release bookkeeping: when `plugin.json` advances before its release entry,
> add `Planned release version: <plugin.json version>` under `## Unreleased`.
> Replace it with the matching release heading when releasing.

## Unreleased

- 공개 문서(README 한·영, `.env.local.sample`)와 지원하지 않는 provider 오류의 안내 목록에서 GitHub Models를 뺐다.

## 0.9.31 — 2026-12-24

- `--request-json`의 `claude`·`agy` provider는 지원하지 않는다. 시작 전에 `unsupported-capability`로 거절하고 `--vendor` 일반 호출을 안내한다. 이전에도 모든 호출이 실패했다.
- NTFS의 큰 파일 ID가 숫자 반올림으로 겹쳐 서로 다른 두 파일을 같은 파일로 보던 결함을 고쳤다. 멀쩡한 호출이 exit 2로 거절되거나 영수증 행이 빠지거나 작업 트리 관측에서 파일이 제외될 수 있었다(0.9.30에도 있었다).
- 생성 경로의 단독 진입점 `scripts/generation-dispatch.mjs --request-json <파일> --response-json <파일>`를 추가했다(`dispatch.mjs --request-json`과 같은 계약).
- `provider-probe.mjs`는 `codex`·`grok` provider를 받으면 실제 CLI를 띄운다(사용량이 든다. `claude`·`agy`는 시작 전에 거절한다). 0.9.30은 전송 없이 `unsupported-capability`로 실패했다.
- `--dry-run`의 `stdinMode`는 Grok·Devin·Codex 오디오·영상에서 `none`이다(0.9.30은 항상 `brief-file`).
- 디스패처를 `core/`·`adapters/`·`generation/`·`operations/` 모듈로 분리했다.
- `--expect-output`·`--expect-output-file`은 저자 본문에서 앞뒤 공백을 뺀 한 줄이 token과 정확히 같거나 백틱 한 쌍으로 감싼 token일 때만 센다. 문장 속 언급·부정문·목록·같은 줄의 다른 글자는 세지 않는다. 모든 token의 기본 판정이며 opt-in 인자는 없다. Claude는 검증된 JSON의 `result`, Grok은 `text`만 검사해 도구 결과·다시 흘러나온 입력을 제외하고, Codex·AGY·Devin은 plain 답변 stdout(Codex `app-server`는 추출된 최종 응답 텍스트)을 쓴다. 표시가 없으면 raw output을 보존하고 exit 4·`missing`이며, 본문에 언급만 된 이름은 stderr의 `mentioned without marker line`으로 따로 알린다. 영수증 status 값 집합·무토큰 호출은 유지한다. 숨은 토큰 읽기 검사 brief에는 토큰을 한 줄로 내라고 적는다.
- Codex 비대화형 `exec`·`app-server` 호출에 `-c approval_policy="never"`(및 `thread/start` `approvalPolicy: "never"`)를 호출 단위로 주입하고, 직접 `run()`의 `null`·빈 문자열·오타 등 비유효 `mode`를 exit 2(`invalid_mode`)로 거절한다(raw `requestedMode`는 문자열 정규화, portable은 `"invalid"` 기록). `--mode`를 생략하고 호스트·호출자 격리 축이 하나도 활성화되지 않았을 때만 stderr `[dispatch] 격리 없음` 한 줄과 raw·portable 영수증 `isolationNotice: "격리 없음"`을 기록한다.

## 0.9.30 — 2026-12-15

- **3벤더 구독 CLI 이미지 생성 통합 옵션 5종(`--aspect-ratio`·`--background`·`--input`·`--image-out`·`--count`) 및 사전 거절**: `--operation image-generate`(Codex·AGY·Grok)에 벤더별 내장 도구 스키마와 일치하는 다섯 옵션을 추가했다. `--aspect-ratio`는 AGY 7종(`1:1`·`2:3`·`3:2`·`3:4`·`4:3`·`9:16`·`16:9`, 생략 시 `1:1`), Grok 14종(`1:1`·`16:9`·`9:16`·`4:3`·`3:4`·`3:2`·`2:3`·`2:1`·`1:2`·`19.5:9`·`9:19.5`·`20:9`·`9:20`·`auto`, 생략 시 `auto`), Codex 8종(`1:1`·`16:9`·`9:16`·`4:3`·`3:4`·`3:2`·`2:3`·`auto`, 생략 시 `auto`)을 받고, `--background`(`transparent`·`opaque`·`auto`)는 내장 `transparent_background`를 지원하는 Codex에서만 허용한다. `--input`은 `image-generate`에서도 참고·편집 이미지(`.png`·`.jpg`·`.jpeg`·`.webp`·`.gif`, 50MB 이하; Codex 최대 5장, Grok·AGY 최대 3장)를 받으며 AGY에는 입력·출력 부모 폴더를 `--add-dir`에 자동 결속하고 Grok(`--add-dir` 미지원, `--cwd` 세션 전용)과 Codex에는 각각 내장 `image_edit` 및 `referenced_image_paths` 제어 블록으로 전달한다(옵션 없는 기존 `image-generate` argv는 그대로 유지). `--image-out`은 목표 파일 경로(`--count 2..4`이면 `<stem>-1<ext>`..`<stem>-N<ext>`)를 지정하고 입출력·영수증 경로 충돌 및 `transparent` + JPEG 모순을 막는다. `--count`(`1..4`)는 Grok에서 1회 실행 내 병렬 도구 호출로, Codex·AGY에서 디스패처 내부 순차 반복 호출로 동작한다. 미지원 벤더·옵션·값·장수는 모두 spawn 전 `exit 2`로 거절하고 허용 목록을 stderr로 안내한다.
- **Grok 단일 입력 편집 비율 충돌 사전 거절과 Grok 제어 프롬프트 격리**: Grok 내장 `image_edit`는 참조 이미지가 1장일 때 `aspect_ratio`를 무시하고 입력 이미지 비율로 출력을 고정하므로, Grok에서 `--input` 1장과 입력 이미지 실제 픽셀 비율과 다른 `--aspect-ratio`(`auto` 제외, 오차 `1%` 초과)를 함께 주면 spawn 전 `exit 2`로 즉시 거절하고 입력 그림 2장 이상 또는 Codex/AGY 사용을 안내한다. 또한 Grok에 이미지 제어 옵션이 주어지면 원본 `--brief` 파일을 건드리지 않고 격리 임시 프롬프트 파일을 만들어 `--prompt-file`로 전달한 뒤 종료 시 정리한다.
- **모든 벤더 공통 정확한 비율 맞춤(`ffmpeg` center crop + `.original` 원본 보존), stale 목표 파일 차단 및 raw 영수증 픽셀 기록**: 명시한 `--aspect-ratio`(`auto` 제외)와 생성 결과 이미지의 실제 픽셀 비율이 `0.5%` 넘게 어긋나면(참고 이미지 비율 끌림이나 벤더 프리셋 비율 스냅 포함), 원본을 `<dir>/<stem>.original<ext>`(다중 장수는 `<dir>/<stem>-i.original<ext>`)로 옆에 보존한 뒤 로컬 `ffmpeg` 가운데 자르기(`center crop`, PNG는 RGBA 알파 보존)로 목표 비율에 맞춘 최종 이미지를 저장하고 순수 Node 바이너리 헤더 파서(PNG/JPEG/GIF/WebP)로 재검증해 실패 시 `exit 4`로 막는다(호출 전부터 디스크에 남아 있던 미갱신 stale `--image-out` 파일도 spawn 전 해시·시각 스냅샷 대조로 무손상 보존한 채 `exit 4`로 차단한다). raw 영수증(`SECOND_OPINION_RECEIPT`)은 `imageGenerate`에 지정 옵션과 생성 파일별 `width`·`height`·`format`·`hasAlpha`·`cropped`·`originalPath`를 기록한다(`portable-receipt.mjs` 닫힌 v2 스키마는 불변 유지).
- **도움말·어댑터 참고 문서 정비**: `--help`, `SKILL.md`, `references/adapter-{codex,grok,antigravity}.md`, `references/image-craft.md`, 영·한 README를 새 이미지 생성 계약과 동기화하고, `adapter-codex.md`에 남아 있던 유료 폴백 전용 `Size`/`Quality` 안내를 구독 내장 `image_gen` 스키마에 맞게 바로잡았다.

## 0.9.29 — 2026-12-14

- **Codex 오디오·영상 검수 지원(`--operation media-analyze`, 구독 `app-server` 경로)**: `OPERATIONS`에 `media-analyze`를 추가하고(기존 `image-analyze`도 하위호환으로 동일 미디어 입력을 받음), Codex 호출에 오디오·영상 `--input`이 포함되면 추가 유료 API 키 없이 구독 기반 `codex app-server --stdio`(`localImage` + `localAudio`)로 실행한다. 정적 이미지만 있는 Codex 호출은 기존 `codex exec -i` argv를 바이트 단위로 유지한다. 오디오·영상 호출은 `--model`을 반드시 명시해야 하며 활성 `CODEX_HOME/models_cache.json`에서 `audio` 입력 모달리티를 광고하는 모델(예: `--model astra`, 현재 카탈로그에서는 `gpt-6.3-astra` 슬러그에만 있는 모달리티)이 아니면 spawn 전에 `exit 2`로 거절한다.
- **정직한 영상 검수 표기(「키프레임과 추출 오디오로 본 검수」)와 장면 전환 우선 추출**: Codex CLI에는 네이티브 영상 디코더가 없으므로 로컬 영상(`.mp4`·`.mov`·`.mkv`·`.webm`·`.avi`·`.m4v`, 원본 512 MiB 이하) 검수는 `ffprobe`/`ffmpeg`가 격리 임시 폴더(`os.tmpdir()/second-opinion-codex-media-*`)에 장면 전환 기준 키프레임(`select='eq(n,0)+gt(scene,0.25)'`, 최대 8장; 장면 전환 프레임이 2장 미만인 정적·완만 클립만 균등 간격 최대 8장 보충)과 64kbps 모노 24kHz MP3 오디오 트랙(무음 영상은 프레임만)을 추출해 전달하고 모든 종료 경로에서 임시 폴더를 완전히 삭제하는 **「키프레임과 추출 오디오로 본 검수」** 다. 직접 지원 오디오(`.wav`·`.mp3`·`.m4a`·`.ogg`, 20 MiB 이하)는 무변환 첨부하고 대용량 원본이나 `.flac`·`.aac`·`.opus`·`.wma`는 압축 MP3로 격리 변환한다. raw·portable 양쪽 영수증의 선택 필드 `mediaInspection`(`mode`, `disclosure`, `keyframesExtracted`, `audioAttached`)과 `[dispatch]` stderr 요약 줄에 영상은 `"키프레임과 추출 오디오로 본 검수"`, 오디오 단독은 `"네이티브 오디오 직접 입력"`으로 기록한다(비-미디어 호출은 기존 영수증 키 집합과 `inputProfile: "none"`을 그대로 유지).
- **미디어 생략 경고 fail-closed·비대화형 요청 자동 거절·rollout 모델 회수**: `app-server`가 미디어 생략·읽기 실패 경고를 내면 턴이 완료되어도 거짓 통과를 막기 위해 `exit 4`로 실패시키고, 비대화형 승인 요청(`ServerRequest`)은 즉시 거절 응답해 멈추지 않는다. Codex rollout 로그에 `token_usage_record` 모델명이 기록되어 있으면 `vendorUsage` 회수 시 참고 모델 목록도 함께 채운다.
- **릴리스 모델 스냅샷 현행화**: `release-models.json`과 영·한 README 지원 모델 표에 `codex`의 `gpt-6.3-astra`를 동기화했다.
- 문서: 모델 표에서 검증 상태 열 제거
- 문서: 코드 리뷰 기본 벤더를 Codex에서 Antigravity로 변경

## 0.9.28 — 2026-12-14

- AGY에서 Gemini 4 Neon을 Carbon과 같은 규칙으로 받는다. `neon`·`gemini-4-neon`과 effort 꼬리(`gemini-4-neon-medium`), `--effort`(카탈로그에 있으면 `xhigh`도)를 쓸 수 있고, effort를 생략하면 High ID로 나간다. 이름을 적을 때만 불리며 `gemini`와 모델 생략은 그대로 Hydrogen이다. 이전에는 `gemini-4-neon`이 exit 2로 거부됐다. Orchestrator는 정식 ID `gemini-pro-orchestrator`·`gemini-pro-orchestrator-argon`·`gemini-pro-orchestrator-neon`으로 부르며, 도움말과 지원표를 이 세 ID로 맞췄다.
- 보안 패치: `--request-json` 생성 경로(`generation-dispatch`)가 오류 메시지를 300자로 자른 **뒤에** 알려진 API 키를 가렸다. 그래서 키가 300자 경계에 걸리면 잘린 키 앞부분이 반환되는 오류 메시지(응답 JSON의 `message`)에 남을 수 있었다. 이제는 키를 먼저 가린 뒤에 자르고, 분류되지 않은 오류도 비밀값 목록이 없는 자리에서 미리 자르지 않는다. 같은 가림에 있던 노출 셋도 함께 막았다. 공백 정규화로 공백 낀 키가 다시 만들어지던 것, 짧은 키가 긴 키 안에 있으면 긴 키 앞부분이 남던 것, `dispatchGeneration`이 던지는 오류 객체의 `stack`과 `retryAfter`에 원문 키가 남던 것이다. 300자 안에 담기는 원문 양은 `[REDACTED]` 길이만큼 달라질 수 있다. 성공 응답, 재시도 분류, 영수증 필드 구조는 그대로다.
- **Grok·AGY 이미지 생성 정비**: Grok `--operation image-generate`를 `--mode` 생략 시 허용하고(`--model`·`--out`·`--err` 필수, 명시적 `--mode`와 `--operation image-analyze`는 거부), Windows(Git Bash)에서 AGY(백엔드 나노바나나3 / Nano Banana 3)와 Grok 이미지 생성 실동작 및 `grok-result-json`·양쪽 영수증 기록을 확인해 공개 문서·도움말·회귀 테스트를 현행화했다.
- **통합 릴리스 예외(0.9.28)**: 긴급 보안 패치와 기능·문서 변경(AGY Gemini 4 Neon, Grok·AGY 이미지 생성 정비)을 한 릴리스로 묶어 통합 검증·배포한다.
- 도움말: AGY 이미지 모델 근거 보강

## 0.9.27 — 2026-11-16

- AGY 일반 호출의 기본 모델을 Gemini 4 Hydrogen High로 고정한다. Hydrogen·Carbon의 XHigh는 해당 모델 ID가 AGY 카탈로그에 있을 때만 별도 effort에서 변환한다. Gemini 4를 모델명 없이(`gemini-4`·`Gemini 4`·`gemini-4-high`) 주면 exit 2로 거부하고 쓸 수 있는 세 ID를 보인다. 이름으로 명시한 Argon·Hydrogen·Carbon도 이름에도 `--effort`에도 effort가 없으면 카탈로그와 상관없이 High 꼬리를 붙인다. 이름에 Gemini 4나 Argon·Hydrogen·Carbon이 들어가면(자리와 상관없이) 허용 목록으로 판정한다. 이름을 소문자로 바꾸고 문자·숫자가 아닌 것을 모두 뺀 뒤, 「(선택) agy·antigravity 접두어 + (선택) gemini 또는 gemini 4 + Argon·Hydrogen·Carbon 중 하나 + (선택) effort 낱말 하나(low·medium·high, Hydrogen·Carbon은 xhigh까지)」 꼴이어야 받는다. 그 밖(`gemini4`·`gemini-4.0-hydrogen`·`hydrogen-max`)은 모두 거부한다. 4 없이 모델 이름만 쓴 꼴(`hydrogen`·`gemini-hydrogen`)도 그 Gemini 4 모델로 본다. Gemini 4 Carbon은 계정·카탈로그에 따라 없을 수 있고, 없으면 agy에서 실패한다. Orchestrator는 정식 ID `gemini-pro-orchestrator-g1-pro`로 부른다 — 표시 이름 「Orchestrator (Argon)」은 Argon이 들어 있어 거부된다. 꼬리가 붙은 AGY ID에 `--effort`를 함께 주면 agy의 exit 1까지 가지 않고 디스패처가 exit 2로 거절한다.
- 호스트 Claude 설정이 `bypassPermissions`를 막으면(`permissions.disableBypassPermissionsMode`) 자식은 요청을 무시하고 그 설정의 `defaultMode`로 돌아 셸 명령이 거부되는데도 호출이 exit 0으로 끝날 수 있었다. 실측에서는 `--host-skills` 갈래에서만 나타났다. 이제 디스패처는 `bypassPermissions`를 요청한 모든 claude 호출(셸을 연 plan/review, `--mode`를 생략한 호출)을 `--output-format stream-json --verbose`로 부르고, 시작 이벤트의 `permissionMode`를 요청한 값과 비교한다. 같으면 호출자에게 달라지는 것이 없다: `--out`은 결과 줄 한 줄과 줄바꿈으로 지금과 같고, `--expect-output`은 결과 줄에서만 찾으며, exit·stderr·영수증 필드도 그대로다(raw 영수증의 `argv`와 dry-run 출력에는 출력 형식 인자가 바뀐 채 보인다). 다르거나 자식이 모드를 알리지 않으면 exit 7이다. stderr는 `permission mode differs`와 `permission mode unconfirmed`로 둘을 구별하고, raw·portable 영수증에는 `permissionMode {requested, actual, status}`가 더해진다. 자식이 실패했거나 exit 4가 됐으면 그 exit를 유지하고, 그 밖에는 7이 변경 관측의 5·6보다 앞선다. 시작 이벤트의 나머지(계정·경로 정보)는 어디에도 저장하지 않으며 결과 줄이 없으면 `--out`에 이벤트 흐름을 쓰지 않는다. `--no-host-shell`처럼 bypass를 요청하지 않는 호출은 그대로 json 출력이다.
- `bypassPermissions`를 요청한 claude 호출의 raw 영수증 `argv`와 dry-run 출력에 `--output-format stream-json --verbose`가 보인다(이전에는 `--output-format json`). 호출자가 받는 결과(`--out`·exit·stderr·영수증 필드 구성)는 같다. portable 영수증은 이 인자를 싣지 않으므로 바뀌지 않는다.
- 문서: `--host-skills`에서도 디스패처의 거부 규칙과 `bypassPermissions`는 호스트 설정이 막지 않는 한 기본 갈래와 같게 동작하고, 호스트 설정의 `permissions.deny`는 리뷰어 셸에도 적용되어 디스패처의 거부 규칙과 합쳐진다고 `--help`·SKILL.md·`adapter-claude.md`·README 2종에 적었다. `adapter-claude.md`의 `permissions.allow` 경고를 이 내용과 맞췄다.
- 문서: Claude Code에서 백그라운드로 띄우는 호출은 Bash 도구의 `timeout`도 `7200000`으로 주라고 SKILL.md·어댑터 참고·README 2종·`--help`에 적었다. 도구 자체의 시간 한도에 닿으면 디스패처와 벤더 CLI가 함께 죽어 영수증이 남지 않는다.
- `generation-dispatch`의 Gemini provider는 응답 조각 중 `thought: true`가 붙은 조각(모델의 추론)을 답에서 뺀다. 비스트림 `text`와 스트림 `text`·`onChunk` 모두 해당한다. 생각 조각만 온 응답은 빈 응답으로 처리돼 재시도된다. `thoughtSignature`만 붙은 조각과 생각 표시가 없는 응답은 그대로다.
- Claude plan/review 셸은 `git stash -u`처럼 옵션으로 시작하는 `stash`(git이 `stash push`로 실행한다), `git stash save`, `git stash branch`, `git branch --delete`도 실행 전에 거부하고 `permission_denials`에 남긴다. `git stash list/show`와 브랜치 목록은 그대로 실행된다.
- AGY plan/review가 `--cwd` 밖 파일을 읽으려다 헤드리스 자동 거부로 출력 없이 끝나면, `--err`를 준 호출에서 디스패처가 거부된 도구를 적은 `dispatch agy permission denied` 줄을 내고 raw·portable 영수증에 `vendorDenial {tool, source}`를 남긴다. 판별은 agy stderr 문장으로 하며, 문장이 바뀌어도 거부 낱말이 있으면 `tool: null`로 남긴다. exit는 4 그대로다. 문서에 AGY plan/review는 `--cwd` 안만 읽는다는 것을 적었다.

### 공개 뒤 발견한 문서 오류 수정 (2026-11-19)

0.9.27은 사실과 다른 줄 알면서 고치지 않은 도움말·주석 문장을 그대로 공개했다. 판 번호는 그대로 두고 그 문장을 모두 고쳤다. 동작 코드는 바뀌지 않았다.

- `--help`: 모드를 뺀 호출에도 디스패처가 claude `--safe-mode`·Devin 묶음 설정·`--no-host-*` 차단을 더한다는 것, `--vendor` 호출의 `--timeout`(시작부터 잰 경과 시간)과 `--request-json`의 3600초(재시도 대기를 뺀 유료 실행 시간)가 다른 시계라는 것, `--vendor`와 `--model`을 둘 다 빼면 거절된다는 것, 생성 경로가 HTTP 429·5xx·네트워크 오류·연결/읽기 timeout도 재시도한다는 것, HTTP·구독 생성 영수증이 실제로 남기는 것, 모델 이름 해석 안내(규칙은 SKILL.md 정본 절로 모았다), Devin `vendorUsage`가 null이 되는 이유 셋, AGY 거부 탐지의 조건과 exit, 빈 환경변수는 설정 파일 값에 진다는 것, `hostIsolation`이 담는 범위.
- README 2종: `--out`은 벤더 stdout 그대로이고 bypassPermissions를 요청한 claude 호출만 결과 줄 하나라는 것(README.ko.md에는 claude·grok 형식 검사가 먼저라는 예외도).
- SKILL.md·adapter-devin.md: Devin `vendorUsage`가 null이 되는 이유를 transcript를 읽지 못할 때만이 아니라 형식이 맞지 않을 때(JSON 오류, session ID 없음, 토큰 필드 오류)까지 적었다.
- 공개 코드 주석: 프로세스 종료(taskkill 실패는 무시되고 살아남은 자손은 남는다), Claude 스트림 init 줄, stderr 침묵 시계, Gemini 4 이름의 xhigh 규칙, agy 최신 이름의 꼬리 처리, 직접 추론 탐지 순서, safe-mode 대체 스위치, agy 기본 모드의 빈 출력, 그 밖에 0.9.27 줄 단위 대조가 짚은 주석.

## 0.9.26 — 2026-10-05

- 디스패처는 호출 결과와 영수증을 반환하기 전에 `--out`·`--err` 파일 쓰기 완료를 확인한다. 대기 중인 파일 I/O 때문에 종료 직후 출력이 비어 보이는 경우를 막고, 타임아웃의 종료 코드는 유지한다.

- Claude plan/review 셸은 직접 `git push/reset/clean/checkout/restore/switch/rm/commit/merge/rebase`, `branch -d/-D`, 변경 `stash`(인자 없음·push/pop/apply/drop/clear), PowerShell `Remove-Item`과 `rm/del/ri/erase/rd/rmdir`, Bash `rm/rmdir`를 실행 전에 거부한다. `&`·`;`·파이프 조각도 대상이며 줄 전체를 막고 `permission_denials`에 남긴다. 이후 명령은 계속된다. git 읽기(`diff/log/status/show/rev-parse/blame/ls-files`, 브랜치 목록, stash list/show, `git -C` 읽기), PowerShell 읽기·파이프, `node --test`·`node`·`node -e`, `Set-Content`·`Out-File`·리다이렉트·`New-Item`·`Copy-Item`·`Move-Item` 쓰기는 승인 없이 된다. 중첩 `cmd`/PowerShell/Node, .NET 삭제, 변경 하위 명령 앞의 `git -C`/`git -c`는 직접 규칙을 우회하며 나머지는 brief 금지 지시와 사후 관측이 맡는다. `--no-host-shell`은 셸과 permission mode를 제거한다.
- 모든 벤더의 live plan/review는 cwd Git 트리 전후를 비교한다. 생김·바뀜·지워짐·스테이징과 HEAD·브랜치 변경을 세고 기존 미커밋 파일은 다시 바뀔 때만 센다. 호출 자신의 `--out`·`--err`와 영수증 파일, 무시 파일과 끝나기 전 원복된 변경은 제외된다. 추적하지 않는 중첩 Git 저장소·하위 모듈의 안쪽은 관측·복사하지 않는다. 커밋된 상태 그대로인 파일은 호출 전에 복사하지 않고 변경·삭제 때 호출 시작 시 커밋에서 Git이 되살린 내용을 보존한다. 줄바꿈·필터 변환 때문에 이 보존본은 호출 전 작업 트리 바이트와 다를 수 있다. 기존 미커밋 파일과 추적되지 않는 파일의 보존본은 호출 전 바이트 그대로다. `unchanged`·`changed`·`unavailable`(Git 아님)·`failed`(이유) 결과는 호출 중 변경을 뜻할 뿐 작성자를 가리지 않는다. raw 영수증에는 경로·종류·HEAD/브랜치 전후·실패 이유와 바뀌거나 지워진 파일의 호출 전 내용 보존본 위치(미커밋 내용 포함)가 남는다. 관측 실패에서도 이미 떠 둔 보존본은 남긴다. 보존본이 남은 호출은 `~/.second-opinion/worktree-preservations.jsonl`에 그 위치와 시각을 쌓으며, 로그 쓰기 실패는 관측 경로를 지우지 않고 따로 알린다. 완료된 관측에서는 관측된 변경의 보존본만 남고 자동 복원하지 않는다. portable 영수증에는 결과와 변경 경로 수만 남으며 경로·보존본·실패 이유는 없다. `changed`는 stderr에 결과·개수와 HEAD·브랜치 변화를, `failed`는 결과·이유를 한 줄로 낸다. 자식 성공의 변경 관측은 exit 5, 실패 관측은 exit 6으로 기존 0·2·3·4·124와 다르다. 자식 실패·타임아웃은 원래 exit을 유지하고 관측은 영수증·stderr에 남긴다. `--out`은 그대로다. mode 생략·`--dry-run`에는 관측 결과가 없다.
- Claude plan/review의 긴 거부 규칙 목록은 portable 영수증에서 검증된 bundled label로 기록해 영수증 행을 유지한다. raw 영수증과 실제 자식 argv에는 전체 규칙이 남는다.
- 무시 파일, 추적하지 않는 중첩 Git 저장소·하위 모듈의 안쪽, cwd Git 저장소 밖 파일은 관측·보존하지 않아 이 기능으로 호출 전 내용을 되찾을 수 없다.

- 공개 실행 예시는 버전 없는 모델 가족 이름을 쓰고 실제 버전은 영수증 `model`에서 확인한다. Codex 권한 상속·실행 헤더 확인·쓰기 확인·사용자 동의와 설정 되돌리기를 안내한다.

## 0.9.25 — 2026-09-27

- Claude plan/review는 `--permission-mode bypassPermissions`로 셸을 열어 리뷰어가 `git -C`,
  PowerShell 변수·반복문과 `node --test`를 승인 대기 없이 실행한다. Write·Edit·Agent 도구는
  제공하지 않는다. `--allowed-tools`의 `node` 규칙은 싣지 않는다. 셸은 파일을 쓸 수 있으므로
  brief의 금지 지시가 경계다. `--no-host-shell`은 셸과 permission mode를 함께 제거해
  기본 `Read,Glob,Grep`만 남긴다(`--host-skills`를 켰다면 `Skill`은 남는다).
  `--host-skills --host-mcp`와 열린 셸을 함께 쓰면 호출자의 MCP 도구도 승인 없이 실행된다.

## 0.9.24 — 2026-09-26

- 공개 문서에서 이력을 뺐다(동작 변경 없음). `--help`·SKILL.md·`references/*.md`·README 2종에 섞여 있던
  날짜 붙은 실측, 라운드·버전 이력, 사고 경위, 결정 근거, 옛 동작 비교를 걷어내고 현재 동작과 사용자가 할
  일만 남겼다. 벤더 CLI 버전 조건, 사용 규칙이 되는 표, 호출자가 고르는 모델 목록(SWE-2 슬러그 표 포함),
  지원 범위 문장은 남긴다. 이력 문구를 박던 시험 셋은 같은 자리의 현재 동작 문구를 검사하도록 바꿨다.
- 문서만 보강했다(동작 변경 없음). claude plan/review 리뷰어 셸이 명령을 **모양으로** 거른다는 실측
  (claude 2.1.283, 2026-09-26)을 `--help`·SKILL.md·adapter-claude.md·README 2종에 같은 말로 싣는다 —
  평범한 읽기 명령은 `;`·파이프·`2>&1`·cwd 밖 경로와 함께도 돌고 `node`도 돌지만, `git -C`와 PowerShell
  스크립트 문법(변수 대입·`foreach`·괄호식·`$()` 치환)은 거부되고 한 줄에 하나라도 섞이면 줄 전체가
  거부된다. 리뷰어는 이를 모른 채 시작해 madi 리뷰게이트 두 번에서 첫 거부 1건 뒤 멈췄으므로, claude
  리뷰어 brief에 실을 안내 문장을 SKILL.md·adapter-claude.md에 둔다. 디스패처는 이 안내를 자식에게
  넣지 않는다.

## 0.9.23 — 2026-09-26

- claude plan/review 리뷰어가 **`node`를 직접 돌린다** — 허용 규칙 `Bash(node *)`·`PowerShell(node *)`
  하나를 셸과 함께 싣는다. 0.9.22까지는 셸이 열려 있어도 자식 정책이 `dontAsk`에서 `node --version`·
  `node --test`를 거부해(claude 2.1.25x·2.1.283 실측) 리뷰어가 판정하는 스위트를 스스로 돌리지 못했다.
  이 규칙은 여는 것이지 셸을 묶는 것이 아니다 — 셸을 묶는 목록은 여전히 싣지 않고(allow 목록은
  도구를 묶지 못함), 쓰기를 자동 승인하는 permission mode도 쓰지 않는다. Write·Edit는 계속 없고
  `--no-host-shell`은 셸과 이 규칙을 함께 없앤다(`--tools=Read,Glob,Grep`). `node`는 스크립트를 무엇이든
  실행하므로 쓰기를 붙잡는 것은 여전히 brief의 금지 지시다. mode 생략 호출과 codex·agy·grok·devin
  argv는 바뀌지 않는다. `--help`·SKILL.md·adapter-claude.md·README 2종에 같은 말로 적는다.

## 0.9.22 — 2026-09-26

- Devin plan/review에서 명령 실행(`exec`)을 연다 — 리뷰어가 `git diff`·`git log`·시험을 직접 돌린다.
  `write`·`edit`·`apply_patch`·`notebook_edit`·`write_to_process`는 계속 PreToolUse에서 막고 거절 이유가
  자식에게 돌아가 세션이 계속된다. 셸이 도는 이상 리뷰어는 셸로 파일을 쓸 수 있으므로, 쓰기를 붙잡는 것은
  brief의 금지 지시뿐이라는 한계를 claude 리뷰와 같은 뜻으로 `--help`·SKILL.md·adapter-devin.md·README
  2종에 공시한다.

## 0.9.21 — 2026-09-24

- **버전 없는 모델 이름은 그 계열의 최신 버전으로 나간다.** codex·claude·agy·grok에 `sol`·`luna`·
  `terra`·`astra`·`opus`·`sonnet`·`fable`·`haiku`·`gemini`·`grok`을 주면 `--vendor`를 박았든 생략했든
  카탈로그에서 최신을 골라 실행하고 영수증 `model`에 그 버전을 남긴다(2026-09-23 카탈로그: `sol` →
  `gpt-6-sol`, `terra` → `gpt-5.6-terra`, `opus` → `claude-opus-5-5`, `gemini` → `gemini-3.8-flash`,
  `grok` → `grok-4.7`). 벤더는 버전 없는 이름을 exit 1로 거절한다. 0.9.20까지는 같은 이름이 카탈로그
  상태에 따라 갈렸고(`terra`는 박히고 `sol`·`luna`는 후보가 둘이라 원문 그대로 나가 거절됨), claude는
  `opus`·`sonnet`·`haiku`를 원문 그대로 넘겨 영수증에 실제 버전이 남지 않았다.
- 카탈로그에 출시 순서가 없으므로 버전은 이름에서 숫자로 읽는다. `3.10`이 `3.8`보다 높고, 하이픈
  버전(`claude-opus-5-5` = 5.5)을 읽고, 8자리 날짜와 이름 끝의 4자리 월일(`-0813`)은 버전이 아니며,
  effort·속도 꼬리는 새 버전이 아니다. 같은 버전의 변형 라인보다 꼬리 없는 라인을 고른다. 버전 없는
  이름이 이미 카탈로그 모델 하나의 제 이름이면 다른 라인과 견주지 않고 그 모델로 나간다. agy는 effort를
  따로 받으므로 `gemini`는 꼬리 없는 slug로 나가고 호출자의 `--effort`가 붙는다 — 없으면 채우지 않는다.
  버전을 적은 이름과 0.9.18의 뒤 토큰·네임스페이스·날짜 해석은, 0.9.19 결과가 opencodex 경유 항목이
  아니던 것은 0.9.19와 같다.
- **opencodex 경유 항목으로는 어떤 이름도 해석·라우팅하지 않는다.** Codex의 `models_cache.json`에는
  opencodex가 넣은 프록시 항목이 Codex 자체 모델과 함께 있다(2026-09-24 실측 38개 중 31개 — 슬러그가
  `anthropic/…`·`xai/…`처럼 공급자 네임스페이스를 달고 설명이 「Routed via opencodex → <공급자>」).
  슬러그의 `/`나 그 설명으로 알아보고 Codex 카탈로그에서 빼므로, `--vendor`를 박았든 생략했든, 버전이
  있든 없든 결과가 이 항목이 되지 않는다. 이 항목만 가리키던 이름은 `--vendor codex`에서 쓴 그대로
  나간다 — 0.9.18~0.9.20의 네임스페이스 해석(`claude-opus-4-6` → `anthropic/claude-opus-4-6`, `pro` →
  `google-antigravity/gemini-3.1-pro`)도 이제 원문이다. 자동 라우팅에서는 Codex 후보가 아니어서, 다른
  벤더도 받지 않는 이름(`pro`·`flash`)은 unknown으로 멈춘다. `--request-json` 경로의 Codex 이름 해석도
  같은 카탈로그를 읽어 이 항목으로 가지 않는다. 통합 캐시의 Codex 행에도 이 항목은 남지 않는다.
- **카탈로그는 하루 한 번 갱신된다.** 24시간이 지났거나 지난 갱신에서 claude·agy·grok 중 한 벤더의 조회가
  실패했으면(설치되지 않은 벤더 CLI는 실패로 치지 않고, Codex는 매 호출 자기 캐시를 다시 읽어 이 재시도 대상이 아니다)
  `--vendor devin`을 뺀 호출이(`--model`이 없어도) 백그라운드 갱신을 하나 띄우고 자기는 있는 카탈로그로
  간다. 락으로 동시 호출·진행 중 갱신에서도 하나만 뜬다. 떨어진 갱신은 호출자의 작업 폴더가 아니라
  캐시 폴더에서 돌아, 호출 직후 호출자가 임시 폴더를 지우는 것을 막지 않는다. 조회가 실패하거나 0건인
  벤더는 마지막 성공 목록을 쓰고 다음 호출이 다시 띄운다. 캐시가 없으면 자동 라우팅과 `--model`을 준
  `--vendor claude|agy|grok` 호출만 그 자리에서 갱신한다. 0.9.20의 동기 갱신·fresh miss 즉시 갱신·
  degraded 5분 재시도와 「고정 벤더는 갱신하지 않는다」를 대체한다. `--vendor codex`는 기다리지 않고
  `--vendor devin`은 카탈로그를 건드리지 않는다. `--request-json` 경로에는 최신 매핑도 갱신도 없다.
- `agy models`의 현재 출력(머리줄 + `슬러그<탭>라벨`)을 읽는다. 0.9.20 파서는 이를 0건으로 읽어 갱신이
  매번 실패했고 agy 목록이 3.6 flash에 머물러 있었다.

## 0.9.20 — 2026-09-24

- Devin 모델 정보를 `--help`·`SKILL.md`·`references/adapter-devin.md`·README 2종에 같은 내용으로 실었다.
  effort 인자가 없는 Devin에서 호출자가 고를 SWE-2 슬러그(`swe-2-high`·`swe-2-medium`·`swe-2-max`)와
  별칭 `swe`(실호출에서 `SWE-2 High`로 실행), 실제 모델은 영수증 `vendorUsage.actualModels`로, 목록 변경은
  `devin models list`로 확인한다는 것이다. 0.9.19 문서에는 예시 `swe-2-max` 한 줄뿐이라 다른 effort를 고를
  방법이 없었다. 다섯 표면이 같은 표를 싣는지 시험 하나로 지킨다.
- 동작 변경 없음. 버전 표기만 0.9.20으로 올렸다.

## 0.9.19 — 2026-09-22

- Devin CLI를 다섯 번째 구독 vendor로 추가했다. `--vendor devin`은 text 단발 실행만 받으며 brief를
  `--prompt-file` 경로로 전달하고, 호출자가 준 model slug를 그대로 쓴다. image operation과
  `--effort`는 spawn 전에 거부하며 자동 모델 라우팅 후보에는 들어가지 않는다.
- mode 생략은 `--permission-mode dangerous`로 승인 대기 없는 전권 실행, plan/review는 같은 비대화형
  자세에 쓰기·명령 도구를 막는 PreToolUse hook을 더해 거절 이유를 자식이 관측하고 계속하게 한다. 여덟 `read_config_from` source를 끈 bundled config로
  호출자 스킬·MCP를 격리하되 Devin 상시 지시 문서는 남는 한계를 공시한다.
- 내부 export transcript에서 session ID와 스텝별 합계 prompt/completion/cache token을 읽어 기존
  raw·portable `vendorUsage`에 싣는다. Windows PATH 실패 시
  `%LOCALAPPDATA%\devin\cli\bin\devin.exe`도 찾는다.
- 기존 codex·agy·claude·grok argv fixture와 자동 라우팅 카탈로그 집합은 그대로 보존했다.
- 차단 테스트는 matcher·hook 응답의 단위 검증으로 한정하고 합성 완료 토큰을 제거했다.
  실호출에서 차단된 다섯 도구와 Devin CLI 3000.10.31에 미노출된 `apply_patch`를 문서에서 구분한다.
- portable `hostIsolation.argv`의 Devin config 절대경로를 안정적인 bundled label로 바꿔 dispatcher 소유
  locator를 제거한다. raw 영수증은 재현을 위해 실제 경로를 계속 보존한다.
- dispatcher가 직접 만든 Devin 임시 디렉터리만 정리하도록 소유권을 표시해, `run()` 호출자가 넘긴
  transcript 디렉터리를 삭제하지 않는다. mode 표의 Grok plan 누락도 바로잡았다.

## 0.9.18 — 2026-09-19

- `--vendor`를 박은 호출도 **그 한 벤더의 카탈로그로** 모델 이름을 해석한다. 지금까지는 codex만
  해석했고 나머지는 호출자가 쓴 문자열이 검증 없이 벤더까지 가서, 그 벤더가 게시하지 않는 이름이
  `--dry-run`을 통과하고 실호출에서야 거절됐다. `--vendor agy --model "opus 4.6"`이 agy가 게시하는
  slug로 바뀌어 나간다.
- **뒤따르는 토큰은 다른 모델이므로 갈아끼우지 않는다.** 카탈로그 이름이 호출자가 쓴 이름 **앞에**
  토큰을 더 가진 것(`anthropic/claude-opus-4-6`)은 같은 모델이라 해석하지만, **뒤에** 더 가진
  것(`claude-sonnet-4` → `claude-sonnet-4-6`, `gpt-oss-120b` → `gpt-oss-120b-medium`)은 부르지 않은
  모델이라 후보에서 뺀다. 두 방향이 한 조건에 합쳐져 있어 구별되지 않던 자리를 갈랐다.
- 박은 경로는 **이미 있는 것만 읽는다.** 공급자 프로세스를 띄우지 않고 캐시를 갱신하지도 않으므로,
  카탈로그가 없거나 낡았거나 후보가 유일하지 않으면 호출자가 쓴 문자열을 그대로 넘긴다. 맞게 쓴
  이름이 다른 모델로 바뀌는 일은 없고, 영수증은 요청한 이름(`modelRequested`)과 실제 쓴
  이름(`model`)을 계속 따로 남긴다.
- `--vendor`를 생략한 자동 라우팅은 그대로다. 순위 취급을 바꾸지 않았다.
- **도움말이 `--mode` 생략을 가르친다.** 형제 플래그 `--operation`은 생략이 무슨 뜻인지 `--brief`
  옆에서 가르치는데 `--mode`는 말하지 않아, 그 줄을 읽은 호출자가 `--mode default`를 쓰고 검증
  오류를 받았다(실제로 발생). 받는 값이 `plan`·`review` 둘뿐이고 전권 호출은 플래그를 빼는
  것이라는 사실을 도움말과 SKILL에 적었다.

## 0.9.17 — 2026-09-13

- `--operation`을 생략하면 `text`다. 텍스트 호출이 압도적으로 많은데 매번 적어야 했고, 그 자리에서
  발주가 막힌 적이 있다. 생략을 이미지로 읽는 경로는 없다 — `--operation` 없이 `--input`을 주면
  추론하지 않고 거절한다. `image-generate`는 텍스트 호출과 구별할 표지가 없으므로 여전히 명시해야
  한다. `--operation`을 주던 기존 호출은 argv·영수증이 그대로다.
- `--expect-output-file <경로>`로 기대 토큰을 파일에서 읽는다. 한 줄에 토큰 하나이며 BOM·CRLF·줄
  앞뒤 공백·빈 줄을 받아들이고 토큰이 하나도 없으면 거절한다. 생성기가 낸 순서 있는 목록을 반복
  플래그로 옮겨 적다 순서가 뒤집히던 사고를 없애기 위한 것이라, `--expect-output`과 한 호출에 함께
  줄 수 없다 — 출처가 둘이면 순서가 다시 섞인다. 검증은 두 형태가 같은 코드를 탄다.
- `--expect-total`은 그대로 호출자가 신고한다. 파일 줄 수로 자동 설정하지 않는다 — 그러면 전건
  등록과 부분 등록이 항상 같아져 이 값이 가르려던 구별이 사라진다.
- 기대 토큰이 거절될 때 **실제로 준 플래그 이름과 몇 번째 토큰이 무엇인지**를 함께 낸다. 열두 줄
  파일에서 한 토큰이 틀렸을 때 호출자가 이분 탐색을 하지 않아도 된다. 반복 플래그로 준 호출도 같다.
- 토큰 파일도 `--brief`·`--input`과 같은 별칭 보호를 받는다. `--out`·`--err`·영수증 sink와 같은
  파일이면 출력을 열기 전에 `exit 2`다. 호출자가 넘긴 파일과 디스패처가 쓰는 파일의 목록을 한 곳으로
  모아, 새 입력이 한 검사에서만 보호받고 다른 검사에서 빠지는 모양을 구조적으로 없앴다.

## 0.9.16 — 2026-09-08

- Claude plan/review는 훅·MCP·`CLAUDE.md`와 스킬·플러그인을 기본 차단하면서
  Bash/PowerShell로 git 이력을 직접 읽는다. `--host-skills`는 스킬·플러그인만 명시적으로
  열고 나머지 차단을 유지하며, `--no-host-shell`은 셸 자체를 제거한다.
- CLI 영수증은 실제 invocation과 함께 조립된다. 실행 행은 실제 격리 argv/env, 유효한 dry-run은
  계획, 그 밖의 spawn 전 실패는 빈 배열을 기록하며 네 벤더 모두 기록 argv가 실제 argv의 한
  연속 구간임을 회귀 테스트로 확인한다.
- 자체 도움말·README·SKILL·Claude/Codex 어댑터를 현재 동작에 맞추고, 제거된 git 명령 규칙
  목록을 여전히 전달하는 것처럼 읽히던 설명과 깨진 Markdown 표를 바로잡았다.

## 0.9.15 — 2026-09-06

- 벤더 자식이 **호출자의 설정을 물려받지 않게** 하는 스위치를 넣었다. 호출자 설정은 두 경로로
  간다 — 훅이 이벤트마다 맥락을 밀어넣는 경로와, CLI가 스스로 읽어 붙이는 지시 문서
  (`AGENTS.md`·`CLAUDE.md`) 경로다. codex·claude는 `--mode plan|review`에서 **둘 다 기본
  차단**이며, argv는 codex `--disable hooks` + `-c project_doc_max_bytes=0`, claude는
  `--settings '{"disableAllHooks":true}'` + `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1`이다.
  `--host-hooks`/`--host-docs`가 한 축을 다시 열고 `--no-host-hooks`/`--no-host-docs`는
  `--mode default`에서도 막는다. ⚠ **codex 홈의 `AGENTS.md`는 문서 스위치로 걷히지 않는다.**
- `--host-skills`(claude 전용)로 자식이 **스킬·플러그인을 쓸 수 있다.** 스킬을 열려면
  `--safe-mode`와 `--disable-slash-commands`가 **둘 다** 빠져야 하고(둘이 각각 스킬을 끈다),
  그래서 그 스위치가 뭉쳐서 하던 일을 훅·MCP·CLAUDE.md 각각의 좁은 레버로 다시 세웠다.
  기본값은 off다 — 켜면 개인 스킬 카탈로그 68,961 B가 함께 들어오고 호출당 범위를 좁히는
  스위치가 없다.
  ⚠ 켜면 호출자의 `permissions.allow` 규칙도 리뷰어에 로드된다(추론, 미실측) — adapter-claude 공시 참조.
- claude plan/review mode에서 **git 이력을 직접 조회**할 수 있다. 셸 도구를 열되 무엇이 그것을
  붙잡는지는 실측한 대로만 말한다 — `--tools`에 `Bash`만 넣으면 Windows 자식에는 셸이 아예 없고
  (등록되는 이름이 `PowerShell`이다), `--permission-mode dontAsk` 없이는 셸이 통째로 사라지며,
  `--allowed-tools`의 읽기용 git 규칙은 **묶지 못한다**(목록 밖 `git remote -v`가 실행됐다).
  **어떤 명령 규칙 목록도 전달하지 않는다.** allow는 도구를 묶지 못하고 deny는 이름을 채워도
  같은 효과를 내는 다른 이름이 남아 증명이 되지 않는다. 셸은 파일도 쓸 수 있으므로
  리뷰어를 붙잡는 것은 brief의 금지 지시다(codex adapter가 이미 문서화한 자세와 같다).
  엄격한 읽기 전용이 필요하면 `--no-host-shell`로 닫는다.
- **claude 자식에게 호출자의 MCP 서버가 닿지 않는다** — 도구 정의가 통째로 프롬프트에 실려
  컨텍스트 비용이 크다. `--host-mcp`/`--no-host-mcp`가 그 경로를 옮기며 다른 것과 규칙이 같다.
  codex에는 per-call 수단이 없다(`--disable plugins`·`-c mcp_servers={}` 둘 다 자식 보고를
  못 줄였다).
- 두 영수증에 `hostIsolation {argv, env}`가 남는다 — **실행 행은 디스패처가 자식에게 실제로 넘긴
  플래그·환경변수**, 유효한 dry-run 행은 **넘길 계획**, 그 밖의 spawn 전 실패 행은 **빈 배열**이다.
  자식이 그것을 어떻게 집행했는지는 적지 않는다. 플래그를 넘긴 것과 그 플래그가 먹은 것은 다르고,
  이 라운드에서 둘이 다른 경우를 실측했다. 초기 판에서 넘긴 거부 목록이 아니라 자식 자신의
  정책이 변경계 git을 막았고, 최종 호출은 그 명령 규칙 목록을 전달하지 않는다.

## 0.9.14 — 2026-08-31

- `--effort`를 **agy에도** 전달한다. agy 1.1.26이 reasoning effort를 모델 이름에서 분리해
  `--effort low|medium|high`를 따로 받는데, dispatcher는 그 축을 막고 있어 caller가 접미사
  표기밖에 못 썼다. 이제 두 표기를 **그대로** 넘긴다 — slug를 재작성하지 않으므로 벤더가 실제로
  무엇을 받았는지가 영수증에 남는다. agy의 허용값은 `low|medium|high` 셋뿐이라 그것만 통과시킨다.
- Documentation: agy 1.1.26 실측을 도움말·주석·`SKILL.md`·어댑터 문서·README 2종에 반영했다.
  섞으면 거부된다는 것(`conflicts with --effort=high`), effort 없는 이름도 거부된다는 것
  (`requires --effort`), 그리고 **기본 모델이 계정 쪽에 있어 로컬 변경 없이 바뀐다는 것**
  (`gemini-3.7-flash` → `gemini-3.8-flash-high` 실측)을 적었다. 코드 주석의 기준 버전도 1.1.3 → 1.1.26.

## 0.9.13 — 2026-08-31

- Documentation: 읽기 전용 모드의 제약을 **벤더 중립으로** 다시 적었다. 기존 문구가 Grok/AGY만
  이름을 댔는데 Claude의 `--mode plan`·`--mode review`도 도구가 `Read,Glob,Grep`뿐이라 같은 제약이다 —
  shell이 없어 `git diff`도 테스트 실행도 못 한다. 변경 파일 목록·unified diff 전문·인용 정본을
  brief에 인라인하고 스위트 결과는 호출자가 재서 넘기라는 규율을 `SKILL.md`·README 2종에 적었다.

- `--expect-total <n>`을 추가했다. 호출자가 **전체 구획 수를 신고**하면 디스패처가 판정에 쓰지 않고
  영수증 `expectedTotal`에만 기록한다(미신고면 `null`). exit code와 fail-open은 그대로다. 읽는 법은 셋 —
  `null`은 미신고, `outputChecks.length`와 같으면 전건 등록, 크면 부분 등록이다. 이전에는
  `outputCheckStatus: matched`가 「전건 등록」과 「일부만 등록」을 같은 값으로 냈다.
  `--expect-total`은 `--expect-output`을 최소 하나 요구한다 — 신고만 있고 등록이 0이면
  `outputChecks`가 `null`이라 부분 등록이 전건으로 읽힌다.

## 0.9.12 — 2026-08-29

- `--expect-output`(ASCII token, 최대 1024자)을 최대 12회 반복할 수 있게 했다. 모든 token이 stdout에 literal로 있어야
  exit 0이며, 하나라도 없으면 exit 4와 함께 stderr에 빠진 token 이름 전부를 낸다. raw·portable
  영수증은 항상 `outputChecks`를 기록한다. 요청 순서의 원문 token별 `matched`/`missing` 배열이며,
  요청이 없으면 `null`이다. 기존 `outputCheckStatus`는 집계 호환값으로 유지한다.
- Documentation: add a Madi-centered review fast path to dispatcher help, the
  skill, and both READMEs. It shows the explicit `--mode review` invocation,
  preserves the no-edit requirement, and explains how to make an independent
  second pass without changing the review target.
- Documentation: make Grok review effort explicit across help and examples.
  The standard Madi review baseline is `--effort medium` for cost/quality
  balance; the dispatcher forwards it unchanged and records the request.
- Documentation: require an exact changed-file list and unified diff in the
  brief for Grok/AGY current-diff reviews of linked Git worktrees. Their explicit
  review modes lack a git shell, so callers must not ask them to discover `.git`
  metadata or reconstruct the diff from scratch directories.
- Documentation: make explicit that the default 3600-second timeout is a cost
  backstop, not a routine review deadline. Long calls are monitored in the
  background. A short review timeout such as 300 seconds is prohibited because
  reviews can exceed 30 minutes; timeout, empty output, or a missing
  receipt is a failed review, never "no findings".

## 0.9.11 — 2026-08-19

- SuperGrok OAuth 구독 CLI vendor `grok`을 dispatcher에 추가했다. 기존
  `codex` / `agy` / `claude` argv·mode 매핑은 그대로다. brief는 `--prompt-file`로만
  넘기고, JSON `usage` 토큰으로 귀속하며, image 과업은 거부한다. Windows는
  `%USERPROFILE%\.grok\bin\grok.exe` fallback을 쓴다.
- Grok 호출은 stdin에 brief를 중복 쓰지 않는다. portable `USAGE_SOURCES`에
  `grok-result-json`을 넣고, `$grok`/`${grok}` 직접 호출도 enforcement가 잡으며,
  구독 generation은 JSON `text`만 응답 본문과 stream chunk로 쓴다.
- Grok `--mode plan|review`는 `--permission-mode plan`을 `--tools`와 함께 건다.
  `--tools` 이름이 전부 틀리면 grok이 도구를 여는 실측(fail-open)에 대한 바닥이다.
- Grok plan/review spawn은 하네스 호환 env 13개를 `false`로 강제한다:
  `GROK_CLAUDE_*` 6, `GROK_CURSOR_*` 6, `GROK_CODEX_SESSIONS_ENABLED` 1.
  Codex의 다른 칸은 grok에서 inert라 sessions만 끈다. `~/.grok/config.toml`은
  쓰지 않는다. 프로젝트 루트 `CLAUDE.md`는 compat를 꺼도 남을 수 있다.
  호환 on으로 덮기를 실측하지 않는다 — on은 세션을 죽인다. 검증은 꺼진 상태만.

## 0.9.10 — 2026-08-17

- Generation requests now use payload silence as the liveness signal through
  `silence_timeout_seconds` (default 600 seconds, range 1–3600). Heartbeats, SSE comments,
  empty data fields, and whitespace do not reset silence. Legacy
  `connect_timeout_seconds`/`read_timeout_seconds` fields remain accepted as aliases and
  use the larger value when both are present. `timeout_seconds` is now an optional caller
  deadline; omitting it removes the caller total-time cap. Silence is attributed to the
  vendor, while the 3600-second cost backstop is attributed to the dispatcher and excludes
  retry sleeps. Work that reaches the cost cap must be split into smaller requests. A
  confirmed success is no longer replaced by a later `env_file` reread failure.
- Same-provider retries now use full jitter while preserving `Retry-After` as a lower
  bound capped at 3600 seconds for scheduling. HTTP failure responses and raw receipts
  still expose the unchanged raw header observation and
  distinguish an absent header from unobserved response headers. Consumers that froze
  the 0.9.8 failure vocabulary as a constant must update their integration; retry waits
  are intentionally no longer a fixed sequence.

## 0.9.9 — 2026-08-16

- Receipts now place requested and executed evidence side by side without changing raw
  schema v1 or portable schema v2: `modelReported`, `effortRequested`, normalized and raw
  stop signals, `promptSource`, measured `promptBytes`, and matching attempt counts. Raw
  CLI rows add measured, credential-redacted `argv` and `executable`; API rows retain
  truthful `null` process fields and portable rows retain no locators.
- Repaired mixed Gemini `parts` extraction and restored empty `parts` to same-provider
  transient retry. Real subprocess timeout 124 and stable receipt-config guards remove
  two silent-success paths. HTTP 404/410 and payload-shape failures now preserve vendor
  versus dispatcher responsibility instead of blaming the caller or retrying unchanged
  payloads.
- HTTP generation may return attributed model output with `usage: null`, recorded as
  `not-reported`; subscription paths still require usage when it is their attribution
  evidence. The subscription failure label is now `attribution-unavailable`.
- Added `provider-probe.mjs`, a one-shot, no-cache/no-substitution diagnostic that sends
  one minimal request per configured provider through `--request-json` and prints status,
  duration, and failure class. Removed the unused `<PROVIDER>_MODEL` sample/documentation;
  request JSON remains the model source. No release or deployment was performed.

## 0.9.8 — 2026-08-15

- Corrected the unified `--request-json/--response-json` generation scope: one request
  now contacts exactly its named provider. Cross-provider order, fallback, attempt
  budgets, and token slicing were removed; bounded same-provider retry remains
  (default 5 retries, 2s exponential backoff capped at 60s, `Retry-After`, separate
  30s connect/120s read limits, and one absolute deadline). Only successfully parsed
  JSON/SSE with a present empty string is retried as a transient vendor failure;
  missing/non-string text (including `content: null`) and malformed JSON/SSE remain
  permanent invalid responses.
- Generation rejects caller `budget`, accepts `max_retries` and opaque `lens_id`, returns
  `attempts` instead of `fallback_chain`, preserves the same completion-token limit on
  every API attempt, and fails closed on incomplete usage or an HTTP model mismatch.
- Accepted streaming content is buffered up to 16 MiB before publication; overflow is
  a permanent `oversized-response`. Failure results and receipts record class, actor,
  remedy, attempts, actual waits, and the successful attempt.
- Provider base overrides are restricted to each provider's trusted HTTPS origin and
  HTTP response bodies are excluded from external errors. Response output is atomic
  and cannot alias the request, env file, or raw/portable receipt sinks.
- HTTP generation receipts now use the same raw and closed-portable sinks. They cover
  both CLI and HTTP transports, separate
  CLI `vendor` from API `provider`, preserve `lensId`, and mark nonexistent HTTP process
  fields as `null`. Sink resolution is env > `~/.second-opinion/config.json` > none;
  missing or malformed config remains fail-open. UTF-8 BOM on provider env files is
  handled by the existing line `trim()`; the redundant explicit BOM replacement was removed.

## 0.9.7 — 2026-08-12

- **독립 portable JSONL sink 추가.** `SECOND_OPINION_PORTABLE_RECEIPT`는 raw와 별개로 opt-in하는
  누적 형제 sink다. 완료된 dispatch는 설정된 각 sink에 append를 한 번씩 독립 시도하며, 한쪽
  I/O 실패는 경로 없는 고정 경고만 남기고 다른 쪽과 dispatch exit를 바꾸지 않는다.
- raw `SECOND_OPINION_RECEIPT`의 v1 키·값·locator·append·fail-open 동작은 설치된 0.9.6과
  동일하다. portable은 raw를 필터링하지 않고 닫힌 typed emitter로 조립해 **디스패처가 소유한
  locator 필드**를 구조적으로 배제한다. 자유 형식 vendor 문자열에는 민감한 텍스트가 남을 수
  있으므로 공개 공유 전 내용 검토가 필요하다.
- raw와 portable이 정규화 후 같은 경로이거나 이미 존재하는 같은 파일이면 spawn 전 exit 2로
  거부한다. 이는 평범한 오설정 방지이며 보안 경계가 아니다. exit 집합은 계속
  `0`·`2`·`3`·`4`·`124`다.
- `ts`는 타임스탬프일 뿐 상관 키가 아니다. 두 파일의 원자성·동일 행수·순서·행별 짝짓기를
  보증하지 않으며, 한 dispatch가 항상 두 행을 만든다고 주장하지 않는다.

## 0.9.6 — 2026-08-11

- **문서: `--mode review`의 강도가 벤더마다 다르다는 사실을 명시**. 표와 산문이
  "읽기 전용 리뷰"를 세 벤더 공통인 것처럼 서술해, 호출자가 Codex 리뷰도 권한이
  제한된다고 오해했다. 실제로는 Claude만 `--tools` allowlist로, AGY만 native plan +
  읽기 전용 입력 프로필로 쓰기 도구를 없앤다.
- **Codex는 권한을 제한하지 않는다 — Codex CLI의 한계다.** 권한을 좁히는 수단이
  샌드박스(`-s read-only`)뿐인데 이 프로젝트는 샌드박스를 쓰지 않는다(맥락 전달이
  어렵고 결과 품질이 떨어진다). `codex exec review --help`의 옵션도 `--uncommitted`·
  `--base`처럼 대상 지정뿐이라, `exec review`는 워크플로 선택이지 권한 수준이 아니다.
- 실측 계기: `--mode review`로 부른 Codex 호출의 영수증에 `sandbox: danger-full-access`가
  그대로 찍혔다. 그 값은 mode가 아니라 `~/.codex/config.toml`의 `sandbox_mode`에서 온다.
  Codex 리뷰에서 파일을 지키는 것은 brief의 금지 지시뿐이다.
- 코드 변경 없음. SKILL.md·adapter-codex.md·README 양본만 수정.

## 0.9.5 — 2026-08-02

- 긴 코드베이스의 고추론 작업이 완료 직전에 잘리지 않도록 공통 기본 timeout을
  1800초에서 2700초(45분)로 늘렸습니다. 명시적 `--timeout` 범위는 기존과 동일하게
  1~3600초이며, AGY의 `--print-timeout`에도 같은 값이 전달됩니다. CLI 도움말, 소스
  주석, SKILL, Claude 어댑터, 양쪽 README와 테스트를 함께 갱신했습니다.

## 0.9.4 — 2026-08-02

- 설치된 Codex/Claude 플러그인 캐시에서도 테스트 모음이 저장소 작업 디렉터리나
  루트 README에 의존하지 않고 실행되도록 경로 확인을 모듈 위치 기준으로 변경했습니다.
  공개 소스 스냅샷에서는 영문·한글 README 쌍을 계속 검증합니다. 런타임 라우팅
  동작, CLI 도움말, 영수증 형식에는 변경이 없습니다.

## 0.9.3 — 2026-08-02

- **Cache-first provider catalogs.** Automatic routing caches model-only metadata
  for 24 hours in `~/.second-opinion/model-catalog-v1.json`. Fresh hits launch no
  provider process; a fresh miss forces one refresh. Failed refreshes retain
  last-known-good data and retry after five minutes, while incomplete first
  discovery still fails closed. The active `CODEX_HOME` cache is re-read locally
  so models do not bleed between Codex environments. Process-backed metadata
  discovery is bounded to 20 seconds and 8 MB per provider.
  Explicit `--vendor` bypasses discovery and cache refresh.
- **Ranked, version-aware routing.** Case and separators are normalized. Exact
  provider entries outrank dynamically inferred Claude family/version names:
  `opus` stays Claude's latest alias, `opus 4.8` becomes `claude-opus-4-8`, and
  display-derived `fable` becomes the advertised canonical `claude-fable-5`;
  the exact AGY entries make bare `opus 4.6` and `sonnet 4.6` route to AGY. `Claude Code opus 4.6`
  or explicit `--vendor claude` selects Claude. `terra`, `gpt 5.5`, and `5.5`
  resolve through the current Codex catalog. No fixed model-family table was added.
- **Current effort names.** Codex recognizes `max` and `ultra` where the selected
  model advertises them; UI labels normalize as `light`→`low`, `very-high`→`xhigh`,
  and `maximum`→`max`.
- Claude catalog discovery now uses the CLI initialize control metadata rather
  than scraping `--help`. Only model fields are retained; account metadata is
  discarded. Receipt schema remains version 1 and no public option was added.

## 0.9.2 — 2026-08-01

- **Default model-to-vendor routing.** When `--vendor` is omitted, `--model` is
  matched against the current Codex cache, `agy models`, and Claude help catalog.
  One matching vendor is selected; zero or multiple vendors, or an unreadable
  catalog, fail closed. An explicit `--vendor` still wins.
- **Future-proof Claude alias binding.** Result validation now uses exact and
  boundary-based alias matching instead of a hardcoded Opus/Sonnet/Haiku list,
  so aliases such as `fable` bind correctly to `claude-fable-5`.
- No new option or receipt schema was added.

## 0.9.1 — 2026-07-31

- **Claude default is full access again.** `--vendor claude` without `--mode` now
  runs with `--dangerously-skip-permissions --tools=default` — every built-in
  tool plus non-interactive execution — instead of the empty `--tools=`
  allowlist. Explicit `--mode plan|review` is unchanged and stays read-only on
  `--tools=Read,Glob,Grep`.
- **Why it was broken.** The empty allowlist was never a general-purpose
  decision. `f6b6953` introduced `--tools=` as a review-only minimal bridge when
  Claude first entered the dispatcher; `60a760f` added explicit plan/review and
  preserved that temporary constraint in the `else` branch, freezing it into the
  general contract; `6a83b66` repaired only the review identity and left the
  tool-less default out of scope. The result was a general call weaker than the
  read-only modes: anything asked to implement had to ship its patch as output
  text. This was a design regression inherited from a review bridge — not a
  missing sandbox and not a missing mode.
- **Measured.** In an isolated temporary directory, one default call created a
  file, modified it, and ran a command, all successfully; the receipt recorded
  `default/default`, `invoked=true`, `exit=0`, `vendorUsageStatus=ok`.
- `--safe-mode` stays on in every mode. It is configuration isolation (the
  target project's CLAUDE.md, hooks, plugins, and MCP servers), not a filesystem
  sandbox, and it coexists with full access. No sandbox, worktree, snapshot, or
  rewritten cwd is used as the permission model — the split is flags alone, and
  every mode runs in the caller's real cwd.
- Regression tests pin the split: default carries no empty `--tools=`, carries
  `--tools=default` and `--dangerously-skip-permissions`, and never inherits
  `--permission-mode` or the `Read,Glob,Grep` allowlist; plan/review keep the
  closed allowlist and never expose `Write`, `Edit`, `Bash`, `PowerShell`, or
  `Agent`; omitting `--mode` still records `default/default` with
  `inputProfile=none`.
- No new mode was added, AGY and Codex argv are unchanged, and the receipt schema
  version remains 1.

## 0.9.0 — 2026-07-29

- **Codex model normalization.** `--model luna@high` now separates a recognized
  final effort token and resolves `luna` to the exact or unique suffix match in
  Codex's local `models_cache.json` (for example `gpt-5.6-luna`). Exact slugs stay
  unchanged; missing, malformed, zero-match, or ambiguous caches preserve the
  original model so Codex can reject it loudly instead of the dispatcher guessing.
- Receipts and dry-runs now distinguish the caller's `modelRequested` from the
  normalized `model` passed to the vendor. The receipt schema version remains 1.
- AGY and Claude argv behavior is unchanged.

## 0.8.10 — 2026-07-29

- **Claude explicit plan/review mode hotfix**. `--mode plan|review` now preserves
  the matching `effectiveMode` in dry-runs and receipts. Both modes retain
  `--safe-mode` and use only `--tools=Read,Glob,Grep`; neither enables
  `--permission-mode plan` or Claude's native plan workflow. The tool-less default
  Claude argv and AGY/Codex mappings are unchanged.

## 0.8.9 — 2026-07-28

- **`--help` 신설**. 인자 없이 실행하거나 첫 인자가 `--help`/`-h`/`help`면 사용법을
  stdout에 출력하고 exit 0. 벤더·오퍼레이션·플래그 목록은 파서가 강제하는 상수에서
  직접 생성해 코드와 어긋날 수 없다.
- **unknown-argument 에러에 사용법 첨부**. 호출자가 플래그를 잘못 주면 그 자리에서
  유효 목록을 받는다. 실측 계기: 비-Claude 호스트의 호출자가 agy native `--add-dir`를
  디스패처에 넘겼다가 `unknown argument`만 받고 `SINGLE_OPTIONS`를 직접 읽어 `--cwd`를
  알아내야 했다.
- **enum 거부 에러가 허용값을 싣는다**. `invalid --effort: turbo (claude accepts low,
  medium, high, xhigh, max)`처럼 벤더별로 다른 집합까지 알려준다. `--operation`·`--mode`
  에러도 손으로 친 문자열 대신 상수에서 생성한다.
- **소스 헤더 주석**에 파일을 찾는 법을 적었다 — 버전 디렉터리를 하드코딩하지 말 것.
  실측: 한 호출자가 0.8.2 경로에 고정된 채 남아, 0.8.3이 고친 agy 5분 내부 타임아웃에
  계속 걸렸다. 호스트마다 자체 플러그인 캐시를 쓰며 매니페스트가 없을 수도 있다
  (Codex는 `installed_plugins.json` 없이 자체 cache 사용 — 실측).
- 사용법은 **조건부 호출 규칙을 재진술하지 않는다**. 어느 벤더/오퍼레이션/모드가
  무엇을 요구하는지는 검증이 강제하고 에러가 정확히 보고한다. 손으로 쓴 산문 사본은
  검증 로직과 조용히 어긋나며, 실제로 리뷰가 두 라운드 연속 부정확을 찾아냈다.

## 0.8.8 — 2026-07-28

- AGY explicit `--mode plan|review` 입력에 `agy-native-readonly/v1` control envelope를
  자동 결합한다. headless plan이 승인할 수 없는 terminal·command·shell·`git diff`
  대신 native read/list/search를 사용하게 해, 수동 brief 교정으로만
  성공했던 호출 조건을 provider translation의 기본 동작으로 만든다.
- mode 생략과 Claude/Codex 입력은 byte-for-byte 보존한다. dry-run과 JSONL receipt에
  additive `inputProfile`을 기록하며, explicit mode 0바이트 exit 4 안전망은 유지한다.

## 0.8.7 — 2026-07-28

- **Broker Neutrality 복원**. dispatcher의 `CLAUDECODE` 기반 unconditional self-call hard block을 제거한다. dispatcher는 중립 broker로서 실행 규율(safe-mode, timeout, raw output, 모델 결속, 영수증)을 보장하며 동일 호스트/벤더 호출을 차단하지 않는다. 리뷰 독립성 검증 책임은 caller(Madi 등)가 영수증과 리뷰 역할을 대조해 판정하도록 본래 층으로 분리한다.
- Claude Code 부모의 `CLAUDECODE` session marker는 Claude child에 전달하지 않는다.
  broker가 호출을 허용해도 vendor CLI가 nested-session으로 다시 거부하는 우회 실패를 막는다.
- **명시적 실행 mode**. `--mode plan|review`를 text 호출에만 추가한다. AGY/Claude는
  native plan, Codex review는 native `exec review`로 번역하며 Codex plan은 명시 실패한다.
  mode 생략은 기존 default argv다. receipt는 `requestedMode`·`effectiveMode`를 기록한다.
- plan/review는 같은 실제 project cwd 전체를 읽고 쓰기 도구만 제거한다. sandbox,
  worktree, snapshot, packet 분리는 하지 않는다.
- 명시적 plan/review의 0바이트 출력을 exit 4로 fail-closed한다. AGY headless plan에서
  command permission auto-denial이 exit 0·빈 리뷰로 위장되는 실측 결함을 막는다.

## 0.8.6 — 2026-07-28

- **Claude child customization 격리**. reverse channel argv에 `--safe-mode`를 고정해
  대상 프로젝트의 CLAUDE.md·skills·plugins·hooks·MCP·auto-memory가 inline review
  brief를 덮어쓰지 못하게 한다. OAuth·명시 model/effort와 기존 tool-less
  `--tools=` 경계는 유지한다. Madi cwd 실측에서 Dashboard Stop hook가 요청 결과를
  바꾸던 2-turn 오염을 재현했고, safe mode에서는 한 턴에 요청 토큰을 반환했다.
- safe mode가 보조 Haiku classifier를 함께 기록하므로 receipt의 요청 모델 검증은
  최대 output token을 낸 dominant model에 결속한다. 최대값이 다른 model family 사이에서
  동률이면 fail-closed한다.

## 0.8.5 — 2026-07-28

- **Claude reverse channel을 정식 dispatcher에 연결**. 비-Claude host는
  `--vendor claude --operation text`로 model·effort·out·err를 명시하고, raw
  `claude -p`나 280초 셸 timeout을 쓰지 않는다. 공통 1800초 runaway backstop과
  프로세스 트리 회수·stdin·raw output·stderr·JSONL receipt를 그대로 사용한다.
- **Claude 결과·모델 결속을 fail-closed로 검증**. exit 0이어도 빈/깨진 result JSON,
  `is_error`, modelUsage 부재, 요청과 다른 실제 model family는 raw output을 보존한 채
  exit 4다. receipt `vendorUsage`에는 ANSI 표시 아티팩트를 제거한 실제 모델과
  token usage·cost를 기록한다.
- **동일 벤더 자기검증 차단**. `CLAUDECODE`가 활성인 Claude Code host에서는 Claude
  dispatch를 spawn 전에 exit 2로 거부하고 uninvoked receipt를 남긴다. 이 판은
  tool-less text bridge만 포함한다.

## 0.8.4 — 2026-07-27

- **AGY를 요청 workspace에 결속**. 디스패처의 `--cwd`를 모든 AGY operation의
  `--add-dir`로 전달하고 image input directory와 중복 제거한다. host와 temp에 같은
  상대경로·다른 hidden token을 둔 실측에서 target token만 반환했다.
- **선택적 hidden output check**. `--expect-output <ASCII token>`은 `--out`과 함께
  child stdout을 chunk 경계까지 literal 검사한다. child exit 0이어도 token이 없으면
  raw output은 보존하고 dispatcher/receipt exit 4, 있으면 exit 0이다. token 자체는
  vendor argv·brief·receipt에 전달하지 않으며 receipt에는 `outputCheckStatus`만 남긴다.

## 0.8.3 — 2026-07-25

- **agy 내부 타임아웃과 디스패처 타임아웃을 정합**. agy의 print 모드는 자체
  타임아웃(`--print-timeout`, 기본 `5m0s`)을 갖는데 디스패처는 이를 몰랐다.
  디스패처 기본값이 1800초라, 5분 넘는 작업은 디스패처가 손대기 전에 agy가
  스스로 종료했고 **`exit=124`가 아니라 `exit=1`이라 타임아웃으로 보이지도
  않았다**. 실측: 리뷰 렌즈가 4회 연속 304~306초에 exit 1 + 출력 0바이트로
  죽었고(같은 시각 가벼운 슬롯은 111초에 정상 종료), brief를 4.4KB→2.7KB로
  줄여도 동일했다 — brief는 애초에 변수가 아니었다.
  이제 `--timeout` 값을 `--print-timeout <N>s`로 전파한다. 고정 상수가 아니라
  파생값이라 두 상한이 다시 어긋나지 않는다.

## 0.8.2 — 2026-07-22

- **문서: agy 1.1.5 모델 라벨/slug 규칙 정정**. `agy models`가 이제 라벨이 아니라
  slug를 출력하고(모델 피커는 라벨), agy 1.1.5는 정규 slug와 디스플레이 라벨을 둘 다
  받는다(실측). 모르는·깨진 이름은 exit 1로 loud reject — 구버전의 silent-downgrade가
  검증으로 대체됐다. 모델 목록에 Gemini 3.6 Flash 추가. agy 영수증 한계(요청 모델·
  실행 여부까지, 실측 토큰·실제 backend는 Codex 전용)도 명시. 코드 변경 없음.

## 0.8.1 — 2026-07-21

- **테스트 이식성 수정**: `run()`이 상대경로를 절대화해 기록하는지 검증하는 P0 회귀
  테스트가 경로를 문자열로 엄격 비교해, `os.tmpdir()`과 `process.cwd()`의 드라이브
  문자 대소문자가 다른 Windows 머신에서 실패했다. `path.relative(a, b) === ""`(프로덕션
  `samePath()`와 같은 의미, 플랫폼 정확) 비교로 바꿔 같은 파일을 정확히 검증하되
  대소문자 차이는 무시한다. 절대경로 검사(`isAbsolute`)는 그대로 유지. 코드 동작 무변경,
  테스트 파일만 수정.

## 0.8.0 — 2026-07-21

- **P0: 영수증·`--out`/`--err` 경로 충돌 데이터 손실 차단**: 기존 영수증 파일을 벤더 출력이
  truncate하던 0.7.0 설정을 CLI 단계에서 exit 2로 거부한다.
- **Codex 실측 사용량 영수증**: opt-in JSONL 영수증에 `vendorUsage`·`vendorUsageStatus`를
  추가한다. `--err`의 session id와 정확히 하나인 rollout 로그의 마지막 `token_count`에서
  토큰·컨텍스트·quota를 동기식 fail-open으로 읽으며, 다른 벤더·수집 불가에는 `null`과 원인을 남긴다.

## 0.7.0 — 2026-07-20

- **opt-in 디스패치 파일 영수증**: `SECOND_OPINION_RECEIPT`에 경로를 지정하면, 기존 stderr
  한 줄을 유지한 채 호출마다 JSONL 관측 레코드를 append한다. 기록 실패와 출력 경로 충돌은
  fail-open으로 무시하며, `spawn` 이벤트가 실제 발생했는지도 `invoked` 필드로 남긴다.

## 0.6.1 — 2026-07-17

- **디스패처 타임아웃을 "작업 제한"에서 "폭주 백스톱"으로**: 기본 타임아웃을 280초 →
  1800초로 올린다. 짧은 고정 타임아웃이 codex high/xhigh 추론(파일 여러 개 정독)을
  최종 출력 전에 SIGTERM으로 잘라 "exit 124, 출력 비어있음, 추론이 stderr에 갇힘"을
  반복시켰다. 아울러 타임아웃 종료를 **SIGTERM → 유예 → 강제 트리킬(Windows
  `taskkill /T /F`, POSIX SIGKILL) → 유한 대기 후 강제 해소**로 바꿔, 벤더가 종료를
  무시하거나 자손이 stdio를 쥐어도 디스패처가 무한 대기하지 않고 자손도 트리째 정리한다.
- **Antigravity 파일접근 복구**: agy 호출에 `--dangerously-skip-permissions`를 부여한다.
  headless agy는 도구 권한 프롬프트를 못 띄워 자동 거부하므로, 이게 없으면 파일을 읽어야
  하는 브리프가 빈 출력으로 끝난다(`jetski: no output produced`). codex가 config 기본으로
  이미 도는 full-access 자세와 대칭이며, 플래그는 디스패처 내부에서 조립돼 오케스트레이터
  셸 라인에 드러나지 않는다.
- **탐지 참조 구현 하드닝**: caller-강제용 `detectDirectInference`를 exec-only deny-list에서
  **default-deny**로 교체한다(codex bare·review·resume·fork·추론 플래그, agy 비-관리 호출까지
  차단, 패키지 러너·heredoc·커맨드 캐리어 커버). 관리 allowlist는 설치 CLI(codex 0.144.1·
  agy 1.1.3) 실측 기준. `references/enforcement.md`에 한계 공시 추가.
- **Claude 어댑터 벤더 중립화**: "역방향 채널" 표현을 제거하고 codex·antigravity 어댑터와
  같은 중립 명명(`adapter-claude — Claude Code`)으로 통일한다.

## 0.6.0 — 2026-07-13

- **전역 강제 훅 제거 — 중개자 정화**: 0.5.0에서 넣은 PreToolUse 훅은 모든 프로젝트의
  codex/agy 직접호출을 차단해, 중개(relay) 스킬이 남의 벤더 호출까지 막는 스코프 위반이었다.
  훅(`hooks/`)을 제거한다 — second-opinion은 이제 아무것도 차단하지 않는다. 커맨드 정합성은
  디스패처(도구)가 계속 보장한다.
- **강제는 caller 책임으로**: "디스패처를 반드시 거치게" 강제하려는 프로젝트는 자기 스코프에서
  PreToolUse 훅을 건다 — 방법은 `references/enforcement.md`. 탐지 참조 구현 `detectDirectInference`는
  `scripts/vendor-policy.mjs`에 export로 유지(단위테스트 보존).

## 0.5.1 — 2026-07-13

- **정션/심링크 안전 메인모듈 가드**: 디스패처와 PreToolUse 훅을 정션·심링크 경로로
  실행해도 양쪽 경로를 실경로로 정규화해 main 진입을 놓치지 않는다.

## 0.5.0 — 2026-07-12

- **기계적 벤더 라우팅**: 오케스트레이터가 매 호출 커맨드를 다시 조립하며 위험 플래그를
  자의로 붙이던 문제(codex 불필요 -s 반복)를 코드로 닫는다. 이제 Claude는 operation
  (text/image-analyze/image-generate)만 고르고, 실제 argv 조립·실행은 디스패처
  (scripts/dispatch.mjs, 정본 scripts/vendor-policy.mjs)가 맡는다. 가변값은 허용하되
  가변 argv는 불허 — -s는 이미지 생성에서만 자동, 비-git은 --skip-git-repo-check 자동.
- **PreToolUse 훅**: codex exec·agy 직접 추론호출을 command-word 기준으로 탐지해 차단하고
  디스패처 경로를 안내한다(관리 명령·오탐은 통과, 내부 오류는 fail-open).
- **문서 정비**: fast-path를 디스패처 호출로, 이미지 brief 스펙 정본화, 어댑터 3종
  카테고리 골격 통일.

## 0.4.0 — 2026-07-12

- **실행 영수증**: 벤더 호출 후 한 줄로 관측을 보고한다 — 요청 벤더·모델 → 실제 응답 backend →
  exit/timeout → 폴백·강등. "요청=실행"을 가정하지 않아, 모델이 조용히 계정 기본값으로 강등된 것을
  드러낸다. 부르는 쪽(외부 오케스트레이터)이 지정 모델의 실제 실행을 확인할 근거.
- **버전·능력 마커**: SKILL.md 상단에 호환 기준 버전을 표시해, 소비자가 최소 버전 의존을 걸 수 있게 한다.
- **아웃바운드 brief secret redacting**: brief를 벤더에 보내기 전 시크릿(API키·토큰·자격증명)이 실수로
  섞였는지 확인·마스킹한다(출력 stderr redact와 대칭). 검토·번역·오프로드 대상에 원래 포함된 예제·더미
  자격증명은 정당한 내용이라 건드리지 않는다.

## 0.3.0 — 2026-07-11

- **brief 구조화**: 벤더 지시를 순서 있는 5필드(역할/대상/제약/Output Format/Do NOT)로 서술.
  제약을 앞, 금지를 끝에 둬 긴 컨텍스트에서 중간 지시가 씹히는 것(lost-in-the-middle)을 피한다.
- **대용량 파일-스필**: 대상이 이미 파일이면 경로를 넘기고, 조립할 내용이 8,000자 이상이면
  임시 파일에 써서 경로로 전달한다(신뢰 채널 argv의 최악-호스트 안전선). 데이터 경계 규칙은 유지.
- **멀티모달 파일 입력**: 이미지·영상 분석을 양 벤더로 — Codex는 `-i`(영상은 ffmpeg로 프레임 추출),
  Antigravity는 `--add-dir`로 디렉토리 허용 후 경로 참조.
- **이미지 프롬프트 크래프트 레퍼런스**(`references/image-craft.md`) 신규 — 벤더무관 조명·카메라·
  스타일·구도 지침. 네거티브 프롬프트 벤더 차이도 명확화.
- **어댑터 설치·업데이트 안내 정비**: codex는 공식 standalone installer(`install.ps1`), Claude Code와
  Antigravity도 공식 installer로 통일. 채널 혼용 금지·stale PATH·실제 스모크 검증 규율 추가.
- **agy 1.1.1 stdin 파손 수정**: `-p -`가 깨져 무-플래그 stdin으로 전환(미문서화 경로라 `--add-dir` 폴백 병기).
- **결과 전달 하드닝**: 벤더 stderr relay 시 32자 이상 토큰 마스킹, 금지 규칙에 근본원인(버전·버그·환경)
  태그, 검증은 실제 사용 방식 그대로.

## 0.2.1 — 2026-07-04

- Codex 미인식 시 오진단 수정: `codex` 명령이 안 잡힌다고 바로 "미설치"로 단정하지 않는다.
  stale PATH(방금 재설치했는데 세션이 그보다 먼저 떠 있던 경우) 및 winget 설치 특유의
  알려진 별칭 버그([openai/codex#28321](https://github.com/openai/codex/issues/28321) —
  실행파일이 `codex.exe`로 리네임 안 되고 남아있어 winget이 별칭을 만들었다고 거짓 보고)를
  먼저 확인하고, 각각 다른 처방(앱 재시작 / 공식 스크립트 재설치 또는 비파괴적 shim)을
  제시한다. Windows Defender 오탐 이슈([#3207](https://github.com/openai/codex/issues/3207))도
  참고로 남김(별개 이슈, 혼동 방지)

## 0.2.0 — 2026-07-03

- 포지셔닝 확장: 점검·리뷰 전용 어댑터 → **외부 AI 어댑터**. 쓰임 세 축 — ① 의견(교차
  점검, 기존) ② 용량(원할 때 작업을 외부 벤더 quota로 오프로드 — 언제 돌릴지는 항상
  사용자가 결정) ③ 능력(벤더 고유 기능)
- 이미지 생성 지원 문서화 (2026-07-03 실측 기준): Codex는 gpt-image-2로 생성(쓰기 허용
  샌드박스 필요, 산출물은 `~/.codex/generated_images/`), Antigravity는 사진급 생성(지정
  경로를 무시하고 자체 scratch 폴더에 저장). 공통 규칙 — 성공 판정은 벤더의 답변이
  아니라 실제 파일 존재로 하고, 산출물을 사용자가 원한 위치까지 옮겨서 보고
- 트리거 확장: "코덱스한테 시켜줘/만들어달라고 해줘", "외부 AI로 처리해줘", "사용량
  아끼게 외부로 돌려줘" 등 과업 위임 표현 인식

## 0.1.6 — 2026-07-03

- "다벤더 대조" 섹션 제거(0.1.5에서 도입) — 여러 AI의 리뷰 결과를 비교·종합하는 방법은
  어댑터가 아니라 호출하는 쪽 워크플로우의 몫. 스킬은 벤더 호출과 정직한 전달에 집중
- quota 안내 정정 — 모델 전환이 quota를 절약한다고 가정하지 말 것 (실사용 관측: 여러
  모델의 사용량이 같은 비율로 동반 상승, 풀 구조는 미확정). 모델 전환을 quota 절약
  수단으로 안내하던 기존 문구 삭제
- Antigravity 선택 가능 모델 목록(티어 포함) 수록 — `agy models` 실측 기준 (2026-07-03)
- Codex 인증 안내 보강 — 머신마다 각자 로그인해도 충돌하지 않음(실험 확인). auth 파일의
  머신 간 복사만 금지

## 0.1.5 — 2026-07-03

- **다벤더 대조 섹션 신설** — 3벤더 라이브 테스트(Gemini+GPT-OSS+Codex)에서 검증된
  패턴 명문화: ① finding×vendor 매트릭스(수렴=신뢰 신호, 단독 발견=검증 1순위 —
  실측: 단독 P1 4건 전부 실재) ② stale-input 함정(벤더 지적이 최신 코드와 모순되면
  코드를 정본으로 재확인, 오판은 원인과 함께 보고) ③ 보고 형식(수렴/단독/오판 3묶음,
  검증 라벨 4종 정의)

## 0.1.4 — 2026-07-03

- **`agy models`로 라벨 확인 안내** — slug silent-ignore 함정의 근본 해법: 정확한
  디스플레이 라벨을 명령으로 조회해 복사 (머큐리 실측)
- **GPT-OSS 120B 제3 시각 옵션 문서화** — Codex 불능 시 Antigravity의
  `"GPT-OSS 120B (Medium)"`(OpenAI 오픈웨이트)로 GPT 계보 시각 확보 가능.
  지명 벤더 무단 대체 금지 규칙은 유지 (WHITE2 발견 → 머큐리 재현)

## 0.1.3 — 2026-07-03

- **agy stdin 경로가 기본**: `-p - < brief.txt` — argv 30,000자 한계 없음(105KB 실측,
  머큐리 독립 재현) + 파일 리다이렉트가 stdin을 닫아 hang도 원천 해소. argv 경로 함정
  (`</dev/null`·30k)은 argv 사용 시 한정으로 재분류. `-p`만 쓰고 `-` 빠뜨리면 help로
  떨어지는 함정 명시 (WHITE2 발견 → 머큐리 재현)
- **agy 인증 문서화**: Antigravity IDE 로그인 공유 — IDE 로그인 상태면 CLI 별도 로그인
  불필요 (WHITE2 실측)

## 0.1.2 — 2026-07-03

- **복구 안내 자급화**: agy 설치 명령을 SKILL.md에 직접 수록. 이전 버전은 "README의
  설치 스크립트"를 참조했는데 플러그인 배포본에는 README가 없어 안내 불능이었음
  (WHITE2 실전 테스트 #3에서 발견). IDE ≠ headless CLI 오인 주의도 명시

## 0.1.1 — 2026-07-03

- **지명된 벤더는 대체하지 않는다**: 사용자가 벤더를 지명했는데 CLI 미설치/인증 만료면,
  복구 명령(설치·`codex login` 등)을 안내하고 재시도를 기본 흐름으로. Claude 자체 리뷰로의
  조용한 대체 금지(동의 시에만). WHITE2 실전 테스트에서 나온 피드백 반영
- `refresh_token_reused` gotcha 추가: auth.json을 머신 간 복사/sync하면 발생 —
  재로그인으로 해소, auth 파일 비복제가 근본 해법
- README에 CLI 설치 경로(B) 추가: `claude -p "/plugin marketplace add …"` +
  `claude plugin install`(hidden command, 실측)

## 0.1.0 — 2026-07-03

첫 공개.

- `second-opinion` 스킬: Codex(`codex exec -` stdin 경유)·Antigravity(`agy --model <라벨> -p` + stdin close) 어댑터
- 자연어 트리거(한/영), 벤더 자동 제안(코드→Codex / 다각·볼륨→Gemini / 중요 판단→병렬 대조)
- 실측 gotcha 내장: agy stdin EOF 무한 hang · `--model` slug silent-ignore(계정 기본값 강등) · Windows codex sandbox 파일읽기 불능(발췌 동봉 폴백) · agy argv 30,000자 한계 · false-negative 편향 전달 원칙
- 데이터 경계 규칙(시크릿·원시 덤프 전송 금지)·정직 실패 보고 원칙
- 검증: Windows(Git Bash)에서 양 벤더 라이브 스모크 통과. macOS/Linux 미실측(정직 라벨)
