# Changelog

## 0.9.32 — 2026-12-30

### 새로 되는 것

- Gemini 직접 호출에서 한도 초과(HTTP 429)를 하루 한도와 분당 한도로 나눠 처리한다. 하루 한도에 닿으면 재시도 없이 바로 멈추고, 분당 한도나 원인이 뚜렷하지 않은 429는 기존 간격과 대기 안내를 따라 재시도하며 오류 본문 원문은 노출하지 않는다. 다른 HTTP 제공자의 잔액·크레딧 부족 중단 분류는 그대로 유지한다.
- HTTP API로 호출할 때 버전 없는 영문 모델 이름을 쓰면 해당 제공자의 실시간 모델 목록을 조회해 최신 모델로 고른다(정확한 전체 모델 ID는 추가 조회 없이 그대로 보낸다). 목록 조회가 실패하거나 비어 있으면 마지막 성공 캐시를 사용하고, 캐시에도 없거나 모호하면 입력 이름을 그대로 보낸다(다른 제공자나 유료 경로로 자동 전환하지 않는다).
  - 응답 모델 확인: Gemini에서 `gemini-4-helium` 요청이 `gemini-helium`으로 보고되는 단일 짝만 허용하고, 역방향이나 다른 모델 불일치는 오류(`exit 4`)로 거절한다.
  - 영수증과 API 응답에 사용자가 적은 이름, 실제로 고른 이름, 제공자가 보고한 이름 세 가지를 함께 남긴다.
- AGY에서 `--model gemini-helium` 또는 `--model helium`과 `--effort xhigh`를 함께 쓸 수 있다. 목록에 해당 `xhigh` 모델이 있을 때만 변환해 실행하고, 없으면 실행 전에 거절한다.
- `--operation image-generate`에서 그림이 나오지 않아 실패(`exit 4`)할 때 비어 있지 않은 벤더 답변 요약을 stderr에 한 줄로 보여 준다(긴 답변은 민감 값을 가린 뒤 앞뒤를 남기고 1,024자로 자르며, 1 MiB 캡처 한도를 넘은 답변은 안내 문구만 낸다).
- HTTP 402와 잔액·크레딧 부족 429는 재시도 없이 바로 멈추고 사용자 결제·잔액 확인이 필요함을 알린다(오류 본문 원문은 노출하지 않는다).
- CLI 호출이 실패하면 stderr 요약 줄과 영수증에 실패 성격, 책임 주체, 조치 안내를 함께 기록한다. Codex 입력 초과나 로컬 모델 캐시 손상, AGY 한도 초과·권한 거부, Claude 권한 모드 불일치·벤더 오류, Grok 지출 한도 차단, Devin 요금제 업그레이드 필요 등 주요 실패를 구분해 안내하며, 공유 영수증에는 로컬 오류 파일 경로를 넣지 않는다. 일반 CLI 호출에서 벤더 stderr를 읽어 까닭을 분류하는 항목(Codex 입력 초과·로컬 모델 캐시 손상, AGY 한도 초과·권한 거부, Grok stderr 기반 지출 한도 차단, Devin 요금제 업그레이드 필요)은 `--err`를 줘야 판별되며(Claude·Grok은 `--err` 필수), `exit 5`·`6`·`7`·`124`, 기대 출력 누락, 실행 전 오류는 `--err` 없이도 분류된다.
- 손상된 로컬 모델 캐시 파일을 다시 만들기 전에 같은 폴더에 백업 사본 1개를 남긴다(정상 갱신이나 기간 만료 갱신에서는 만들지 않는다).
- `--operation image-generate`에 기본으로 켜지는 프롬프트 보강을 추가했다. 사용자가 적은 설명을 보존한 채 품질·구도 기준을 덧붙이고, `--no-image-enhance` 옵션이나 사용자 설정으로 끌 수 있다. 이미 보강된 입력은 다시 감싸지 않으며, 적용 여부와 기준 정보는 영수증과 `--dry-run` 결과에 남는다.
- Claude 쓰기 모드(`--mode` 생략)에서 파일 읽기·수정·검색·셸 7개 도구만 열어 주는 `--file-edit-tools` 옵션을 추가했다(`--host-skills`와 함께 써도 7개로 고정되며, 다른 벤더나 `--mode plan|review`에서는 실행 전에 거절한다).
- Claude에서 세션 기록을 남기는 `--keep-session` 옵션을 추가했다(기본은 기록을 남기지 않으며, 다른 벤더에서는 실행 전에 거절한다).

### 바뀐 것

- Gemini HTTP API에서 버전 없는 모델 이름의 후보 계열이 둘 이상 겹칠 때 `gemini-` 계열을 먼저 고른다(예: `pro` → `gemini-3.1-pro-preview`; `gemini-` 후보도 여럿이거나 다른 제공자·전체 모델 ID 호출은 기존과 같다).
- CLI와 HTTP API가 같은 최신 모델 선택 규칙을 쓴다. `--vendor`를 생략하면 구독 CLI 목록만 찾아 `helium`·`gemini-helium`을 AGY로 연결하며, 유료 HTTP API는 자동 탐색 대상이 아니고 `pro`·`flash`는 자동 라우팅에서 계속 제외된다.
- `--expect-output`·`--expect-output-file`의 단독 마커 줄 판정에서 마크다운 인용(`>`) 줄과 펜스 코드블록(```` ``` ````·`~~~`) 안의 줄은 완료 표시로 세지 않는다(본문 언급만 있으면 `mentioned without marker line`으로 따로 알린다).
- Grok `image-generate` 1장 `--image-out` 생략 시 회수 가능한 이미지가 없으면 `exit 0` 대신 `exit 4`로 실패하고 `expected 1 generated image for --count 1, found 0`과 답변 요약 줄을 stderr에 출력한다.
- AGY `image-generate`를 동시에 돌릴 때 파일이 서로 덮이거나 잘못 회수되지 않도록 이미지 제어 옵션(`--aspect-ratio`·`--input`·`--image-out`·`--count`)이 있는 호출은 고유한 출력 이름을 쓴다(제어 옵션이 없는 호출은 제어 블록 미부착). 자기 파일 없이 다른 호출의 파일만 있으면 `--image-out` 지정 시 `exit 4`, 생략 시 `outputs: []`·`exit 0`으로 끝난다.
- 공개 문서와 미지원 제공자 안내에서 GitHub Models를 뺐다.
- Grok에 `--host-hooks`·`--no-host-hooks`·`--host-docs`·`--no-host-docs`를 넘길 때의 거절 안내를 보강하고, 도움말에 네 옵션이 Codex·Claude 전용임을 명시했다.
- 도움말·한영 README·배경 참고 문서를 최신 동작과 지원 모델 표에 맞춰 정비했다.
- 벤더 복구 안내에 Claude·Grok·Devin 어댑터 문서를 함께 연결했다.

### 고친 것

- 버전 없는 모델 이름을 고를 때 `image`·`tts`·`lite`·`mini`·`fast`·`luna`의 `pro` 같은 다른 종류의 높은 버전이 본 모델을 덮지 않도록 했다(예: `gemini-3.8-flash`와 `gemini-3.9-flash-image`는 `gemini-3.8-flash`, `openai/gpt-6-luna`와 `openai/gpt-6.1-luna-pro`는 `openai/gpt-6-luna`, `grok-4.7`과 `grok-4.8-fast`는 `grok-4.7`). `preview`·`exp`·`experimental`·`beta`·`alpha`·`rc` 같은 출시 단계 꼬리는 본 모델과 같은 종류로 보고 버전을 비교하며, 버전이 같으면 정식판을 고른다(예: `gemini-2.5-pro`와 `gemini-3.1-pro-preview`는 `gemini-3.1-pro-preview`, `gemini-3.1-pro`와 `gemini-3.1-pro-preview`는 `gemini-3.1-pro`). 서로 다른 종류만 남거나 단계 꼬리끼리 동률이면 모호한 것으로 보고 입력 이름을 그대로 보낸다.
- 영수증과 진단 안내의 비밀값 가림을 하나로 통합해, 겹치는 키나 제어문자·공백 변형으로도 비밀값이 새지 않게 했다. 모든 안내 문구와 발췌는 길이를 자르기 전에 먼저 가림 처리를 거친다.
- Grok JSON 출력의 UTF-16BE 인코딩을 바로 읽고, 잘리거나 홀수 바이트인 출력은 오류로 안전하게 중단한다.

## 0.9.31 — 2026-12-24

### 새로 되는 것

- 생성 경로의 단독 진입점 `scripts/generation-dispatch.mjs --request-json <파일> --response-json <파일>`를 추가했다(`dispatch.mjs --request-json`과 같은 계약).
- `provider-probe.mjs`가 `codex`·`grok` provider를 실제 CLI로 점검한다(사용량 소모; `claude`·`agy`는 시작 전 거절).

### 바뀐 것

- `--request-json`의 `claude`·`agy` provider는 지원하지 않는다. 시작 전에 `unsupported-capability`로 거절하고 `--vendor` 일반 호출을 안내한다.
- 디스패처를 `core/`·`adapters/`·`generation/`·`operations/` 모듈로 분리했다.
- `--expect-output`·`--expect-output-file`은 저자 본문에서 앞뒤 공백을 뺀 한 줄이 token과 정확히 같거나 백틱 한 쌍으로 감싼 token일 때만 센다. 문장 속 언급·부정문·목록·같은 줄의 다른 글자는 세지 않는다. 모든 token의 기본 판정이며 opt-in 인자는 없다. Claude는 검증된 JSON의 `result`, Grok은 `text`만 검사해 도구 결과·다시 흘러나온 입력을 제외하고, Codex·AGY·Devin은 plain 답변 stdout(Codex `app-server`는 추출된 최종 응답 텍스트)을 쓴다. 표시가 없으면 raw output을 보존하고 exit 4·`missing`이며, 본문에 언급만 된 이름은 stderr의 `mentioned without marker line`으로 따로 알린다. 영수증 status 값 집합·무토큰 호출은 유지한다. 숨은 토큰 읽기 검사 brief에는 토큰을 한 줄로 내라고 적는다.
- Codex 비대화형 `exec`·`app-server` 호출에 `-c approval_policy="never"`(및 `thread/start` `approvalPolicy: "never"`)를 호출 단위로 주입하고, 직접 `run()`의 `null`·빈 문자열·오타 등 비유효 `mode`를 exit 2(`invalid_mode`)로 거절한다(raw `requestedMode`는 문자열 정규화, portable은 `"invalid"` 기록). `--mode`를 생략하고 호스트·호출자 격리 축이 하나도 활성화되지 않았을 때만 stderr `[dispatch] 격리 없음` 한 줄과 raw·portable 영수증 `isolationNotice: "격리 없음"`을 기록한다.

### 고친 것

- NTFS의 큰 파일 ID가 숫자 반올림으로 겹쳐 서로 다른 두 파일을 같은 파일로 보던 결함을 수정했다(정상 호출의 exit 2 오거절, 영수증 행 누락, 작업 트리 관측 파일 제외 방지).
- `--dry-run`의 `stdinMode`가 Grok·Devin·Codex 오디오·영상에서 `none`으로 정확히 출력된다.

## 0.9.30 — 2026-12-15

- **3벤더 구독 CLI 이미지 생성 통합 옵션 5종(`--aspect-ratio`·`--background`·`--input`·`--image-out`·`--count`) 및 사전 거절**: `--operation image-generate`(Codex·AGY·Grok)에 벤더별 내장 도구 스키마와 일치하는 다섯 옵션을 추가했다. `--aspect-ratio`는 AGY 7종(`1:1`·`2:3`·`3:2`·`3:4`·`4:3`·`9:16`·`16:9`, 생략 시 `1:1`), Grok 14종(`1:1`·`16:9`·`9:16`·`4:3`·`3:4`·`3:2`·`2:3`·`2:1`·`1:2`·`19.5:9`·`9:19.5`·`20:9`·`9:20`·`auto`, 생략 시 `auto`), Codex 8종(`1:1`·`16:9`·`9:16`·`4:3`·`3:4`·`3:2`·`2:3`·`auto`, 생략 시 `auto`)을 받는다. `--background`(`transparent`·`opaque`·`auto`)는 내장 `transparent_background`를 지원하는 Codex에서만 허용한다. `--input`은 참고·편집 이미지(`.png`·`.jpg`·`.jpeg`·`webp`·`.gif`, 50MB 이하; Codex 최대 5장, Grok·AGY 최대 3장)를 받으며 AGY는 입력·출력 부모 폴더를 `--add-dir`에 자동 결속하고 Grok과 Codex는 각각 내장 `image_edit` 및 `referenced_image_paths` 제어 블록으로 전달한다(옵션 없는 기존 `image-generate` argv 유지). `--image-out`은 목표 파일 경로(`--count 2..4`이면 `<stem>-1<ext>`..`<stem>-N<ext>`)를 지정하고 입출력·영수증 경로 충돌과 `transparent` + JPEG 모순을 막는다. `--count`(`1..4`)는 Grok에서 1회 실행 내 병렬 도구 호출로, Codex·AGY에서 순차 반복 호출로 동작한다. 미지원 벤더·옵션·값·장수는 spawn 전 `exit 2`로 거절하고 허용 목록을 stderr로 안내한다.
- **Grok 단일 입력 편집 비율 충돌 사전 거절과 제어 프롬프트 격리**: Grok 내장 `image_edit`는 참조 이미지 1장일 때 `aspect_ratio`를 무시하고 입력 비율로 출력을 고정하므로, `--input` 1장과 실제 픽셀 비율이 `1%` 초과해 다른 `--aspect-ratio`(`auto` 제외)를 함께 주면 spawn 전 `exit 2`로 거절하고 입력 그림 2장 이상 또는 Codex/AGY 사용을 안내한다. 이미지 제어 옵션이 있는 Grok 호출은 원본 `--brief` 파일을 건드리지 않고 격리 임시 프롬프트 파일을 `--prompt-file`로 전달한 뒤 종료 시 정리한다.
- **공통 비율 맞춤(`ffmpeg` center crop + `.original` 보존), stale 목표 파일 차단, raw 영수증 픽셀 기록**: 명시한 `--aspect-ratio`(`auto` 제외)와 생성 이미지 픽셀 비율이 `0.5%` 넘게 어긋나면 원본을 `<dir>/<stem>.original<ext>`(다중 장수는 `<dir>/<stem>-i.original<ext>`)로 보존한 뒤 로컬 `ffmpeg` 가운데 자르기(PNG는 RGBA 알파 보존)로 맞춘 최종 이미지를 저장하고 바이너리 헤더 파서(PNG/JPEG/GIF/WebP)로 재검증해 실패 시 `exit 4`로 막는다. 호출 전부터 남아 있던 미갱신 `--image-out` 파일도 해시·시각 스냅샷 대조로 무손상 보존한 채 `exit 4`로 차단한다. raw 영수증(`SECOND_OPINION_RECEIPT`) `imageGenerate`에 지정 옵션과 생성 파일별 `width`·`height`·`format`·`hasAlpha`·`cropped`·`originalPath`를 기록한다(portable v2 스키마 불변).
- **도움말·어댑터 문서 정비**: `--help`, `SKILL.md`, `references/adapter-{codex,grok,antigravity}.md`, `references/image-craft.md`, 영·한 README를 새 이미지 생성 계약과 동기화하고, `adapter-codex.md`의 유료 폴백 전용 `Size`/`Quality` 안내를 구독 내장 `image_gen` 스키마에 맞게 바로잡았다.

## 0.9.29 — 2026-12-14

- **Codex 오디오·영상 검수 지원(`--operation media-analyze`, 구독 `app-server` 경로)**: `media-analyze`를 추가하고(기존 `image-analyze`도 하위호환으로 동일 미디어 입력 허용), Codex 호출에 오디오·영상 `--input`이 포함되면 별도 유료 API 키 없이 구독 기반 `codex app-server --stdio`(`localImage` + `localAudio`)로 실행한다. 정적 이미지만 있는 Codex 호출은 기존 `codex exec -i` argv를 그대로 유지한다. 오디오·영상 호출은 `--model` 명시가 필수이며 활성 `CODEX_HOME/models_cache.json`에서 `audio` 입력 모달리티를 지원하는 모델(예: `--model astra`, `gpt-6.3-astra`)이 아니면 spawn 전 `exit 2`로 거절한다.
- **영상 검수 표기(「키프레임과 추출 오디오로 본 검수」)와 장면 전환 우선 추출**: Codex CLI에는 네이티브 영상 디코더가 없으므로 로컬 영상(`.mp4`·`.mov`·`.mkv`·`.webm`·`.avi`·`.m4v`, 원본 512 MiB 이하) 검수는 `ffprobe`/`ffmpeg`로 격리 임시 폴더(`os.tmpdir()/second-opinion-codex-media-*`)에 장면 전환 기준 키프레임(`select='eq(n,0)+gt(scene,0.25)'`, 최대 8장; 장면 전환 프레임이 2장 미만인 정적 클립은 균등 간격 최대 8장 보충)과 64kbps 모노 24kHz MP3 오디오 트랙(무음 영상은 프레임만)을 추출해 전달하고 모든 종료 경로에서 임시 폴더를 삭제하는 **「키프레임과 추출 오디오로 본 검수」** 다. 직접 지원 오디오(`.wav`·`.mp3`·`.m4a`·`.ogg`, 20 MiB 이하)는 무변환 첨부하고 대용량 원본이나 `.flac`·`.aac`·`.opus`·`.wma`는 압축 MP3로 격리 변환한다. raw·portable 영수증 선택 필드 `mediaInspection`(`mode`, `disclosure`, `keyframesExtracted`, `audioAttached`)과 `[dispatch]` stderr 요약 줄에 영상은 `"키프레임과 추출 오디오로 본 검수"`, 오디오 단독은 `"네이티브 오디오 직접 입력"`으로 기록한다(비-미디어 호출의 기존 영수증 키 집합·`inputProfile: "none"` 불변).
- **미디어 생략 경고 fail-closed·비대화형 요청 자동 거절·rollout 모델 회수**: `app-server`가 미디어 생략·읽기 실패 경고를 내면 턴이 완료돼도 `exit 4`로 실패시키고, 비대화형 승인 요청은 즉시 거절 응답해 멈추지 않는다. Codex rollout 로그에 `token_usage_record` 모델명이 있으면 `vendorUsage` 회수 시 참고 모델 목록도 채운다.
- **릴리스 모델 스냅샷 현행화**: `release-models.json`과 영·한 README 지원 모델 표에 `codex`의 `gpt-6.3-astra`를 반영했다.
- 문서: 모델 표에서 검증 상태 열을 제거했다.
- 문서: 코드 리뷰 기본 벤더를 Codex에서 Antigravity로 변경했다.

## 0.9.28 — 2026-12-14

- AGY에서 Gemini 4 Neon을 Carbon과 같은 규칙으로 지원한다. `neon`·`gemini-4-neon`과 effort 꼬리(`gemini-4-neon-medium`), `--effort`(카탈로그에 있으면 `xhigh`도)를 쓸 수 있고, effort 생략 시 High ID로 실행된다. 이름을 적을 때만 선택되며 `gemini`와 모델 생략은 그대로 Hydrogen이다. Orchestrator는 정식 ID `gemini-pro-orchestrator`·`gemini-pro-orchestrator-argon`·`gemini-pro-orchestrator-neon`으로 부르며 도움말과 지원표를 이 세 ID로 맞췄다.
- 보안 패치: `--request-json` 생성 경로(`generation-dispatch`)가 오류 메시지를 300자로 자른 뒤에 알려진 API 키를 가리던 결함을 고쳐 키가 경계에서 잘려 노출되지 않도록 먼저 가린 뒤 자른다. 분류되지 않은 오류의 조기 절단과 공백 정규화 복원, 짧은 키가 긴 키 안에 있을 때 앞부분 잔류, 오류 객체 `stack`·`retryAfter`의 원문 키 노출도 함께 막았다. 300자 안에 담기는 원문 길이는 `[REDACTED]` 길이만큼 달라질 수 있으며 성공 응답·재시도 분류·영수증 구조는 그대로다.
- **Grok·AGY 이미지 생성 정비**: Grok `--operation image-generate`를 `--mode` 생략 시 허용한다(`--model`·`--out`·`--err` 필수, 명시적 `--mode`와 `--operation image-analyze`는 거부). AGY(Nano Banana 3)와 Grok 이미지 생성 동작 및 `grok-result-json`·양쪽 영수증 기록 기준에 맞춰 공개 문서·도움말·회귀 테스트를 갱신했다.
- 도움말: AGY 이미지 모델 근거를 보강했다.

## 0.9.27 — 2026-11-16

### 새로 되는 것

- `bypassPermissions`를 요청한 claude 호출(셸을 연 plan/review, `--mode` 생략 호출)을 `--output-format stream-json --verbose`로 불러 시작 이벤트의 `permissionMode`를 요청 값과 대조한다. 호스트 Claude 설정이 `permissions.disableBypassPermissionsMode`로 bypass를 막으면(예: `--host-skills` 경로) 자식이 `defaultMode`로 돌아 셸 명령이 거부되는데도 `exit 0`으로 끝날 수 있었다. 같으면 `--out`은 결과 줄 한 줄과 줄바꿈으로 그대로이고 `--expect-output`·exit·stderr·영수증 필드도 같다. 다르거나 자식이 모드를 알리지 않으면 exit 7이며 stderr는 `permission mode differs`와 `permission mode unconfirmed`로 구별하고 raw·portable 영수증에 `permissionMode {requested, actual, status}`를 기록한다. 자식 실패·exit 4는 원래 exit를 유지하고, 그 밖에는 7이 변경 관측의 5·6보다 앞선다. 시작 이벤트의 나머지 정보는 저장하지 않으며 결과 줄이 없으면 `--out`에 이벤트 흐름을 쓰지 않는다. `--no-host-shell`처럼 bypass를 요청하지 않는 호출은 기존 json 출력이다.
- AGY plan/review가 `--cwd` 밖 파일을 읽으려다 헤드리스 자동 거부로 출력 없이 끝나면, `--err`를 준 호출에서 디스패처가 거부된 도구를 적은 `dispatch agy permission denied` 줄을 내고 raw·portable 영수증에 `vendorDenial {tool, source}`를 남긴다. 문장이 바뀌어도 거부 낱말이 있으면 `tool: null`로 남기며 exit는 4 그대로다. 문서에 AGY plan/review는 `--cwd` 안만 읽는다고 적었다.

### 바뀐 것

- AGY 일반 호출의 기본 모델을 Gemini 4 Hydrogen High로 고정한다. Hydrogen·Carbon의 XHigh는 해당 모델 ID가 AGY 카탈로그에 있을 때만 별도 effort에서 변환한다. Gemini 4를 모델명 없이(`gemini-4`·`Gemini 4`·`gemini-4-high`) 주면 exit 2로 거부하고 쓸 수 있는 세 ID를 보인다. 이름으로 명시한 Argon·Hydrogen·Carbon도 이름에도 `--effort`에도 effort가 없으면 카탈로그와 상관없이 High 꼬리를 붙인다. 이름에 Gemini 4나 Argon·Hydrogen·Carbon이 들어가면 허용 목록으로 판정한다. 이름을 소문자로 바꾸고 문자·숫자가 아닌 것을 모두 뺀 뒤, 「(선택) agy·antigravity 접두어 + (선택) gemini 또는 gemini 4 + Argon·Hydrogen·Carbon 중 하나 + (선택) effort 낱말 하나(low·medium·high, Hydrogen·Carbon은 xhigh까지)」 꼴이어야 받는다. 그 밖(`gemini4`·`gemini-4.0-hydrogen`·`hydrogen-max`)은 거부한다. 4 없이 모델 이름만 쓴 꼴(`hydrogen`·`gemini-hydrogen`)도 해당 Gemini 4 모델로 본다. Gemini 4 Carbon은 계정·카탈로그에 따라 없을 수 있고 없으면 agy에서 실패한다. Orchestrator는 정식 ID `gemini-pro-orchestrator-g1-pro`로 부른다(표시 이름 「Orchestrator (Argon)」은 거부). 꼬리가 붙은 AGY ID에 `--effort`를 함께 주면 디스패처가 exit 2로 거절한다.
- `bypassPermissions`를 요청한 claude 호출의 raw 영수증 `argv`와 dry-run 출력에 `--output-format stream-json --verbose`가 보인다(이전: `--output-format json`). 호출자가 받는 결과(`--out`·exit·stderr·영수증 필드 구성)와 portable 영수증은 같다.
- Claude plan/review 셸은 `git stash -u`처럼 옵션으로 시작하는 `stash`, `git stash save`, `git stash branch`, `git branch --delete`도 실행 전에 거부하고 `permission_denials`에 남긴다. `git stash list/show`와 브랜치 목록은 계속 실행된다.
- 문서: `--host-skills`에서도 디스패처의 거부 규칙과 `bypassPermissions`는 호스트 설정이 막지 않는 한 기본 갈래와 같게 동작하고, 호스트 설정의 `permissions.deny`는 리뷰어 셸에도 적용되어 디스패처의 거부 규칙과 합쳐진다고 `--help`·`SKILL.md`·`adapter-claude.md`·README 2종에 적었다. `adapter-claude.md`의 `permissions.allow` 경고도 이 내용과 맞췄다.
- 문서: Claude Code에서 백그라운드로 띄우는 호출은 Bash 도구의 `timeout`도 `7200000`으로 주라고 `SKILL.md`·어댑터 참고·README 2종·`--help`에 적었다. 도구 시간 한도에 닿으면 디스패처와 벤더 CLI가 함께 종료돼 영수증이 남지 않는다.

### 고친 것

- `generation-dispatch`의 Gemini provider는 응답 조각 중 `thought: true`가 붙은 추론 조각을 답에서 뺀다. 비스트림 `text`와 스트림 `text`·`onChunk` 모두 해당한다. 추론 조각만 온 응답은 빈 응답으로 처리돼 재시도된다. `thoughtSignature`만 붙은 조각과 생각 표시가 없는 응답은 그대로다.

### 공개 뒤 발견한 문서 오류 수정 (2026-11-19)

판 번호 변경 없이 도움말·문서·주석의 오류를 실제 동작에 맞춰 고쳤다(동작 변경 없음).

- `--help`: 모드 생략 호출에도 claude `--safe-mode`·Devin 묶음 설정·`--no-host-*` 차단이 적용된다는 점, `--vendor` 호출의 `--timeout`(시작부터 잰 경과 시간)과 `--request-json`의 3600초(재시도 대기를 뺀 유료 실행 시간)가 다른 시계라는 점, `--vendor`와 `--model`을 둘 다 빼면 거절된다는 점, 생성 경로가 HTTP 429·5xx·네트워크 오류·연결/읽기 timeout도 재시도한다는 점, HTTP·구독 생성 영수증이 실제로 남기는 항목, 모델 이름 해석 안내(`SKILL.md` 정본 절 참조), Devin `vendorUsage`가 null이 되는 세 이유, AGY 거부 탐지 조건과 exit, 빈 환경변수는 설정 파일 값에 진다는 점, `hostIsolation` 범위.
- README 2종: `--out`은 벤더 stdout 그대로이고 `bypassPermissions`를 요청한 claude 호출만 결과 줄 하나라는 점(`README.ko.md`에는 claude·grok 형식 검사가 먼저라는 예외 포함).
- `SKILL.md`·`adapter-devin.md`: Devin `vendorUsage`가 null이 되는 이유에 transcript 형식 오류(JSON 오류, session ID 없음, 토큰 필드 오류)를 추가.
- 공개 코드 주석: 프로세스 종료(`taskkill` 실패 무시와 자손 잔존 가능성), Claude 스트림 init 줄, stderr 침묵 시계, Gemini 4 이름의 xhigh 규칙, agy 최신 이름의 꼬리 처리, 직접 추론 탐지 순서, safe-mode 대체 스위치, agy 기본 모드의 빈 출력, 그 밖의 부정확한 주석.

## 0.9.26 — 2026-10-05

- 디스패처는 호출 결과와 영수증을 반환하기 전에 `--out`·`--err` 파일 쓰기 완료를 확인한다. 대기 중인 파일 I/O 때문에 종료 직후 출력이 비어 보이는 경우를 막고 타임아웃 종료 코드는 유지한다.
- Claude plan/review 셸은 직접 `git push/reset/clean/checkout/restore/switch/rm/commit/merge/rebase`, `branch -d/-D`, 변경 `stash`(인자 없음·push/pop/apply/drop/clear), PowerShell `Remove-Item`과 `rm/del/ri/erase/rd/rmdir`, Bash `rm/rmdir`를 실행 전에 거부한다. `&`·`;`·파이프 조각도 대상이며 줄 전체를 막고 `permission_denials`에 남긴다. 이후 명령은 계속된다. git 읽기(`diff/log/status/show/rev-parse/blame/ls-files`, 브랜치 목록, stash list/show, `git -C` 읽기), PowerShell 읽기·파이프, `node --test`·`node`·`node -e`, `Set-Content`·`Out-File`·리다이렉트·`New-Item`·`Copy-Item`·`Move-Item` 쓰기는 승인 없이 된다. 중첩 `cmd`/PowerShell/Node, .NET 삭제, 변경 하위 명령 앞의 `git -C`/`git -c`는 직접 규칙을 우회하며 나머지는 brief 금지 지시와 사후 관측이 맡는다. `--no-host-shell`은 셸과 permission mode를 제거한다.
- 모든 벤더의 live plan/review는 cwd Git 트리 전후를 비교한다. 생김·바뀜·지워짐·스테이징과 HEAD·브랜치 변경을 세고 기존 미커밋 파일은 다시 바뀔 때만 센다. 호출 자신의 `--out`·`--err`와 영수증 파일, 무시 파일과 끝나기 전 원복된 변경은 제외한다. 추적하지 않는 중첩 Git 저장소·하위 모듈의 안쪽은 관측·복사하지 않는다. 커밋된 상태 그대로인 파일은 호출 전에 복사하지 않고 변경·삭제 때 호출 시작 시 커밋에서 Git이 되살린 내용을 보존한다. 줄바꿈·필터 변환 때문에 이 보존본은 호출 전 작업 트리 바이트와 다를 수 있다. 기존 미커밋 파일과 추적되지 않는 파일의 보존본은 호출 전 바이트 그대로다. `unchanged`·`changed`·`unavailable`(Git 아님)·`failed`(이유) 결과는 호출 중 변경을 뜻할 뿐 작성자를 가리지 않는다. raw 영수증에는 경로·종류·HEAD/브랜치 전후·실패 이유와 바뀌거나 지워진 파일의 호출 전 내용 보존본 위치(미커밋 내용 포함)가 남는다. 관측 실패에서도 이미 떠 둔 보존본은 남긴다. 보존본이 남은 호출은 `~/.second-opinion/worktree-preservations.jsonl`에 그 위치와 시각을 쌓으며, 로그 쓰기 실패는 관측 경로를 지우지 않고 따로 알린다. 완료된 관측에서는 관측된 변경의 보존본만 남고 자동 복원하지 않는다. portable 영수증에는 결과와 변경 경로 수만 남으며 경로·보존본·실패 이유는 없다. `changed`는 stderr에 결과·개수와 HEAD·브랜치 변화를, `failed`는 결과·이유를 한 줄로 낸다. 자식 성공의 변경 관측은 exit 5, 실패 관측은 exit 6으로 기존 0·2·3·4·124와 다르다. 자식 실패·타임아웃은 원래 exit을 유지하고 관측은 영수증·stderr에 남긴다. `--out`은 그대로다. mode 생략·`--dry-run`에는 관측 결과가 없다.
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

- 공개 문서를 현재 동작 중심으로 정비했다(동작 변경 없음). `--help`·`SKILL.md`·`references/*.md`·README 2종에서 불필요한 과거 기록을 덜어내고 현재 동작과 사용법 위주로 남겼다(벤더 CLI 버전 조건, 사용 규칙 표, SWE-2 슬러그 등 모델 목록, 지원 범위는 유지).
- 문서만 보강했다(동작 변경 없음). Claude plan/review 리뷰어 셸이 명령 형식으로 허용·거부를 가르는 동작을 `--help`·`SKILL.md`·`adapter-claude.md`·README 2종에 반영했다. 일반 읽기 명령은 `;`·파이프·`2>&1`·cwd 밖 경로와 함께도 실행되고 `node`도 동작하지만, `git -C`와 PowerShell 스크립트 문법(변수 대입·`foreach`·괄호식·`$()` 치환)은 거부되며 한 줄에 섞이면 줄 전체가 거부된다. 리뷰어 brief에 포함할 안내 문구를 `SKILL.md`·`adapter-claude.md`에 추가했다(디스패처는 자동 삽입하지 않는다).

## 0.9.23 — 2026-09-26

- Claude plan/review 리뷰어가 `node`를 직접 실행하도록 허용 규칙 `Bash(node *)`·`PowerShell(node *)`
  하나를 셸과 함께 싣는다. 자식 정책이 `dontAsk`에서 `node --version`·`node --test`를 거부해
  리뷰어가 시험을 직접 실행하지 못하던 문제를 해소했다. 이 규칙은 셸을 묶는 목록이 아니며
  Write·Edit는 계속 없다. `--no-host-shell`은 셸과 이 규칙을 함께 제거한다(`--tools=Read,Glob,Grep`).
  `node`는 임의 스크립트를 실행할 수 있으므로 쓰기를 붙잡는 것은 brief의 금지 지시다.
  mode 생략 호출과 codex·agy·grok·devin argv는 바뀌지 않는다.

## 0.9.22 — 2026-09-26

- Devin plan/review에서 명령 실행(`exec`)을 연다 — 리뷰어가 `git diff`·`git log`·시험을 직접 돌린다.
  `write`·`edit`·`apply_patch`·`notebook_edit`·`write_to_process`는 계속 PreToolUse에서 막고 거절 이유가
  자식에게 돌아가 세션이 계속된다. 셸이 도는 이상 리뷰어는 셸로 파일을 쓸 수 있으므로, 쓰기를 붙잡는 것은
  brief의 금지 지시뿐이라는 한계를 claude 리뷰와 같은 뜻으로 `--help`·`SKILL.md`·`adapter-devin.md`·README
  2종에 공시한다.

## 0.9.21 — 2026-09-24

- **버전 없는 모델 이름은 그 계열의 최신 버전으로 나간다.** codex·claude·agy·grok에 `sol`·`luna`·`terra`·`astra`·`opus`·`sonnet`·`fable`·`haiku`·`gemini`·`grok`을 주면 `--vendor`를 지정했든 생략했든 카탈로그에서 최신을 골라 실행하고 영수증 `model`에 그 버전을 남긴다(예: `sol` → `gpt-6-sol`, `terra` → `gpt-5.6-terra`, `opus` → `claude-opus-5-5`, `gemini` → `gemini-3.8-flash`, `grok` → `grok-4.7`).
- 버전은 이름에서 숫자로 읽는다(`3.10` > `3.8`, 하이픈 버전 `claude-opus-5-5` = 5.5). 8자리 날짜와 이름 끝 4자리 월일(`-0813`)은 버전이 아니고, effort·속도 꼬리는 새 버전이 아니다. 같은 버전의 변형 라인보다 꼬리 없는 라인을 고른다. 버전 없는 이름이 카탈로그 모델 하나의 고유 이름이면 다른 라인과 견주지 않고 그대로 쓴다. agy는 effort를 따로 받으므로 `gemini`는 꼬리 없는 slug로 나가고 호출자의 `--effort`가 붙는다.
- **opencodex 경유 항목으로는 어떤 이름도 해석·라우팅하지 않는다.** Codex `models_cache.json`의 프록시 항목(슬러그의 `/`나 「Routed via opencodex → <공급자>」 설명)은 Codex 카탈로그와 통합 캐시에서 제외한다. `--vendor` 지정 여부나 버전 유무와 무관하게 프록시 항목으로 풀리지 않으며, 해당 항목만 가리키던 이름은 `--vendor codex`에서 원문 그대로 전달되고 자동 라우팅에서는 `unknown`으로 멈춘다.
- **카탈로그는 하루 한 번 갱신된다.** 24시간이 지났거나 지난 갱신에서 claude·agy·grok 중 한 벤더의 조회가 실패했으면(설치되지 않은 벤더 CLI는 실패로 치지 않고, Codex는 매 호출 자기 캐시를 다시 읽어 이 재시도 대상이 아니다) `--vendor devin`을 뺀 호출이(`--model`이 없어도) 락 보호 백그라운드 갱신을 하나 띄우고 현재 카탈로그로 진행한다. 갱신 프로세스는 캐시 폴더에서 실행해 호출자 임시 폴더 정리를 막지 않는다. 조회 실패·0건 벤더는 마지막 성공 목록을 유지한다. 캐시가 없으면 자동 라우팅과 `--model`을 준 `--vendor claude|agy|grok` 호출만 동기 갱신한다(`--vendor devin`은 카탈로그를 건드리지 않는다).
- `agy models`의 현재 출력 형식(머리줄 + `슬러그<탭>라벨`)을 파싱한다.

## 0.9.20 — 2026-09-24

- Devin 모델 정보를 `--help`·`SKILL.md`·`references/adapter-devin.md`·README 2종에 같은 표로 실었다. effort 인자가 없는 Devin에서 고를 SWE-2 슬러그(`swe-2-high`·`swe-2-medium`·`swe-2-max`)와 별칭 `swe`(`SWE-2 High`), 실제 모델 확인(`vendorUsage.actualModels`), 목록 조회(`devin models list`)를 안내한다.
- 동작 변경 없음. 버전 표기만 0.9.20으로 올렸다.

## 0.9.19 — 2026-09-22

- Devin CLI를 다섯 번째 구독 vendor로 추가했다. `--vendor devin`은 text 단발 실행만 받으며 brief를 `--prompt-file` 경로로 전달하고, 호출자가 준 model slug를 그대로 쓴다. image operation과 `--effort`는 spawn 전에 거부하며 자동 모델 라우팅 후보에는 들어가지 않는다.
- mode 생략은 `--permission-mode dangerous`로 승인 대기 없는 전권 실행, plan/review는 같은 비대화형 자세에 쓰기·명령 도구를 막는 PreToolUse hook을 더해 거절 이유를 자식이 관측하고 계속하게 한다. 여덟 `read_config_from` source를 끈 bundled config로 호출자 스킬·MCP를 격리하되 Devin 상시 지시 문서는 남는 한계를 공시한다.
- 내부 export transcript에서 session ID와 스텝별 합계 prompt/completion/cache token을 읽어 기존 raw·portable `vendorUsage`에 싣는다. Windows PATH 실패 시 `%LOCALAPPDATA%\devin\cli\bin\devin.exe`도 찾는다.
- 기존 codex·agy·claude·grok argv fixture와 자동 라우팅 카탈로그 집합은 유지한다.
- 차단 테스트는 matcher·hook 응답의 단위 검증으로 한정하고 합성 완료 토큰을 제거했다. Devin CLI 3000.10.31에 미노출된 `apply_patch`를 문서에서 구분한다.
- portable `hostIsolation.argv`의 Devin config 절대경로를 안정적인 bundled label로 바꿔 dispatcher 소유 locator를 제거한다. raw 영수증은 재현을 위해 실제 경로를 계속 보존한다.
- dispatcher가 직접 만든 Devin 임시 디렉터리만 정리하도록 소유권을 표시해, `run()` 호출자가 넘긴 transcript 디렉터리를 삭제하지 않는다. mode 표의 Grok plan 누락도 바로잡았다.

## 0.9.18 — 2026-09-19

- `--vendor`를 지정한 호출도 해당 벤더 카탈로그로 모델 이름을 해석한다(예: `--vendor agy --model "opus 4.6"` → agy 게시 slug).
- 뒤따르는 토큰은 다른 모델이므로 치환하지 않는다. 앞쪽 접두 토큰(`anthropic/claude-opus-4-6`)은 같은 모델로 해석하고, 뒤쪽 토큰(`claude-sonnet-4` → `claude-sonnet-4-6`, `gpt-oss-120b` → `gpt-oss-120b-medium`)은 후보에서 제외한다.
- 지정 벤더 경로는 기존 카탈로그만 읽으며 공급자 프로세스를 띄우거나 캐시를 갱신하지 않는다. 카탈로그가 없거나 낡았거나 후보가 유일하지 않으면 원문을 그대로 넘긴다. 영수증은 요청 이름(`modelRequested`)과 실제 이름(`model`)을 따로 남긴다.
- `--vendor`를 생략한 자동 라우팅은 변경 없다.
- 도움말과 `SKILL.md`에 `--mode` 받는 값이 `plan`·`review` 둘뿐이고 전권 호출은 `--mode`를 생략하는 것임을 명시했다.

## 0.9.17 — 2026-09-13

- `--operation`을 생략하면 `text`가 기본이다. `--operation` 없이 `--input`을 주면 추론하지 않고 거절하며, `image-generate`는 명시해야 한다. 기존 `--operation` 명시 호출의 argv·영수증은 그대로다.
- `--expect-output-file <경로>`로 기대 토큰을 파일에서 읽는다. 한 줄에 토큰 하나이며 BOM·CRLF·줄 앞뒤 공백·빈 줄을 허용하고 토큰이 하나도 없으면 거절한다. `--expect-output`과 함께 쓸 수 없으며 두 형태는 같은 검증 경로를 탄다.
- `--expect-total`은 호출자가 직접 신고한다(파일 줄 수로 자동 설정하지 않는다).
- 기대 토큰이 거절될 때 실제 플래그 이름과 토큰 순번·값을 함께 출력한다.
- 토큰 파일도 `--brief`·`--input`과 같은 별칭 보호를 받아 `--out`·`--err`·영수증 sink와 같은 파일이면 출력을 열기 전에 `exit 2`로 거절한다.

## 0.9.16 — 2026-09-08

- Claude plan/review는 훅·MCP·`CLAUDE.md`와 스킬·플러그인을 기본 차단하면서 Bash/PowerShell로 git 이력을 직접 읽는다. `--host-skills`는 스킬·플러그인만 명시적으로 열고 나머지 차단을 유지하며, `--no-host-shell`은 셸 자체를 제거한다.
- CLI 영수증은 실제 invocation과 함께 조립된다. 실행 행은 실제 격리 argv/env, 유효한 dry-run은 계획, 그 밖의 spawn 전 실패는 빈 배열을 기록하며 네 벤더 모두 기록 argv가 실제 argv의 한 연속 구간임을 회귀 테스트로 확인한다.
- 도움말·README·SKILL·Claude/Codex 어댑터 문서를 현재 동작에 맞추고 제거된 git 명령 규칙 목록 설명과 깨진 Markdown 표를 바로잡았다.

## 0.9.15 — 2026-09-06

- 벤더 자식이 호출자 설정(훅·지시 문서 `AGENTS.md`·`CLAUDE.md`)을 상속하지 않도록 스위치를 추가했다. codex·claude는 `--mode plan|review`에서 둘 다 기본 차단한다(codex: `--disable hooks` + `-c project_doc_max_bytes=0`, claude: `--settings '{"disableAllHooks":true}'` + `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1`). `--host-hooks`/`--host-docs`로 한 축을 다시 열고 `--no-host-hooks`/`--no-host-docs`는 `--mode default`에서도 차단한다. Codex 홈의 `AGENTS.md`는 문서 스위치로 걷히지 않는다.
- `--host-skills`(claude 전용)로 스킬·플러그인을 열 수 있다. 기본값은 off다(켜면 개인 스킬 카탈로그가 함께 들어오고 호출당 범위를 좁히는 스위치가 없다). 켜면 호출자의 `permissions.allow` 규칙도 리뷰어에 로드될 수 있다.
- claude plan/review에서 git 이력을 직접 조회하도록 셸을 연다. Windows 자식에서는 등록 이름이 `PowerShell`이며 명령 규칙 목록은 전달하지 않는다. 셸이 파일을 쓸 수 있으므로 쓰기 경계는 brief의 금지 지시다. 엄격한 읽기 전용이 필요하면 `--no-host-shell`로 닫는다.
- claude 자식에게 호출자의 MCP 서버가 닿지 않도록 차단하고 `--host-mcp`/`--no-host-mcp` 스위치를 추가했다. codex에는 호출 단위 차단 수단이 없다.
- 두 영수증에 `hostIsolation {argv, env}`를 남긴다. 실행 행은 실제로 넘긴 플래그·환경변수, 유효한 dry-run은 넘길 계획, 그 밖의 spawn 전 실패는 빈 배열이다.

## 0.9.14 — 2026-08-31

- `--effort`를 `agy`에도 전달한다. `agy` 1.1.26의 허용값 `low|medium|high`만 통과시키며 모델 slug를 재작성하지 않고 그대로 넘긴다.
- 문서: `agy` 1.1.26 기준 동작(접미사·`--effort` 혼용 거부, effort 없는 이름 거부, 기본 모델이 계정 쪽에 있어 로컬 변경 없이 바뀔 수 있음 예: `gemini-3.7-flash` → `gemini-3.8-flash-high`)을 도움말·주석·`SKILL.md`·어댑터 문서·README 2종에 반영했다.

## 0.9.13 — 2026-08-31

- 문서: 읽기 전용 모드의 제약을 벤더 중립으로 다시 적었다. Grok·AGY뿐 아니라 Claude의 `--mode plan`·`--mode review`도 도구가 `Read,Glob,Grep`뿐이라 shell이 없으므로 변경 파일 목록·unified diff 전문·인용 정본을 brief에 인라인하고 스위트 결과는 호출자가 재서 넘기는 규율을 `SKILL.md`·README 2종에 적었다.
- `--expect-total <n>`을 추가했다. 호출자가 전체 구획 수를 신고하면 판정에 쓰지 않고 영수증 `expectedTotal`에만 기록한다(미신고면 `null`). `--expect-total`은 `--expect-output` 최소 하나를 요구한다.

## 0.9.12 — 2026-08-29

- `--expect-output`(ASCII token, 최대 1024자)을 최대 12회 반복할 수 있게 했다. 모든 token이 stdout에 literal로 있어야 exit 0이며, 하나라도 없으면 exit 4와 함께 stderr에 빠진 token 이름 전부를 낸다. raw·portable 영수증은 항상 `outputChecks`를 기록한다(요청 순서 원문 token별 `matched`/`missing` 배열, 미요청 시 `null`; 기존 `outputCheckStatus` 호환 유지).
- Documentation: add a general multi-vendor review example to dispatcher help, the skill, and both READMEs. It shows the explicit `--mode review` invocation, preserves the no-edit requirement, and explains how to make an independent second pass without changing the review target.
- Documentation: make Grok review effort explicit across help and examples. The standard review baseline is `--effort medium`; the dispatcher forwards it unchanged and records the request.
- Documentation: require an exact changed-file list and unified diff in the brief for Grok/AGY current-diff reviews of linked Git worktrees. Their explicit review modes lack a git shell, so callers must not ask them to discover `.git` metadata or reconstruct the diff from scratch directories.
- Documentation: make explicit that the default 3600-second timeout is a cost backstop, not a routine review deadline. Long calls are monitored in the background; timeout, empty output, or a missing receipt is a failed review, never "no findings".

## 0.9.11 — 2026-08-19

- SuperGrok OAuth 구독 CLI vendor `grok`을 dispatcher에 추가했다. 기존 `codex`/`agy`/`claude` argv·mode 매핑은 그대로다. brief는 `--prompt-file`로만 넘기고 JSON `usage` 토큰으로 귀속하며 image 과업은 거부한다. Windows는 `%USERPROFILE%\.grok\bin\grok.exe` fallback을 쓴다.
- Grok 호출은 stdin에 brief를 중복 쓰지 않는다. portable `USAGE_SOURCES`에 `grok-result-json`을 넣고, `$grok`/`${grok}` 직접 호출도 enforcement가 잡으며, 구독 generation은 JSON `text`만 응답 본문과 stream chunk로 쓴다.
- Grok `--mode plan|review`는 `--permission-mode plan`을 `--tools`와 함께 건다(도구 이름이 모두 틀릴 때 도구가 열리는 fail-open 방지 바닥).
- Grok plan/review spawn은 하네스 호환 env 13개를 `false`로 강제한다(`GROK_CLAUDE_* 6`, `GROK_CURSOR_* 6`, `GROK_CODEX_SESSIONS_ENABLED 1`). `~/.grok/config.toml`은 쓰지 않는다. 프로젝트 루트 `CLAUDE.md`는 compat를 꺼도 남을 수 있다. 호환 옵션을 켜면 세션이 종료되므로 끈 상태만 지원한다.

## 0.9.10 — 2026-08-17

- Generation requests now use payload silence as the liveness signal through `silence_timeout_seconds` (default 600 seconds, range 1–3600). Heartbeats, SSE comments, empty data fields, and whitespace do not reset silence. Legacy `connect_timeout_seconds`/`read_timeout_seconds` fields remain accepted as aliases and use the larger value when both are present. `timeout_seconds` is now an optional caller deadline; omitting it removes the caller total-time cap. Silence is attributed to the vendor, while the 3600-second cost backstop is attributed to the dispatcher and excludes retry sleeps. Work that reaches the cost cap must be split into smaller requests. A confirmed success is no longer replaced by a later `env_file` reread failure.
- Same-provider retries now use full jitter while preserving `Retry-After` as a lower bound capped at 3600 seconds for scheduling. HTTP failure responses and raw receipts still expose the unchanged raw header observation and distinguish an absent header from unobserved response headers. Consumers that froze the 0.9.8 failure vocabulary as a constant must update their integration; retry waits are intentionally no longer a fixed sequence.

## 0.9.9 — 2026-08-16

- Receipts now place requested and executed evidence side by side without changing raw schema v1 or portable schema v2: `modelReported`, `effortRequested`, normalized and raw stop signals, `promptSource`, measured `promptBytes`, and matching attempt counts. Raw CLI rows add measured, credential-redacted `argv` and `executable`; API rows retain truthful `null` process fields and portable rows retain no locators.
- Repaired mixed Gemini `parts` extraction and restored empty `parts` to same-provider transient retry. Real subprocess timeout 124 and stable receipt-config guards remove two silent-success paths. HTTP 404/410 and payload-shape failures now preserve vendor versus dispatcher responsibility instead of blaming the caller or retrying unchanged payloads.
- HTTP generation may return attributed model output with `usage: null`, recorded as `not-reported`; subscription paths still require usage when it is their attribution evidence. The subscription failure label is now `attribution-unavailable`.
- Added `provider-probe.mjs`, a one-shot, no-cache/no-substitution diagnostic that sends one minimal request per configured provider through `--request-json` and prints status, duration, and failure class. Removed the unused `<PROVIDER>_MODEL` sample/documentation; request JSON remains the model source.

## 0.9.8 — 2026-08-15

- Corrected the unified `--request-json/--response-json` generation scope: one request now contacts exactly its named provider. Cross-provider order, fallback, attempt budgets, and token slicing were removed; bounded same-provider retry remains (default 5 retries, 2s exponential backoff capped at 60s, `Retry-After`, separate 30s connect/120s read limits, and one absolute deadline). Only successfully parsed JSON/SSE with a present empty string is retried as a transient vendor failure; missing/non-string text (including `content: null`) and malformed JSON/SSE remain permanent invalid responses.
- Generation rejects caller `budget`, accepts `max_retries` and opaque `lens_id`, returns `attempts` instead of `fallback_chain`, preserves the same completion-token limit on every API attempt, and fails closed on incomplete usage or an HTTP model mismatch.
- Accepted streaming content is buffered up to 16 MiB before publication; overflow is a permanent `oversized-response`. Failure results and receipts record class, actor, remedy, attempts, actual waits, and the successful attempt.
- Provider base overrides are restricted to each provider's trusted HTTPS origin and HTTP response bodies are excluded from external errors. Response output is atomic and cannot alias the request, env file, or raw/portable receipt sinks.
- HTTP generation receipts now use the same raw and closed-portable sinks. They cover both CLI and HTTP transports, separate CLI `vendor` from API `provider`, preserve `lensId`, and mark nonexistent HTTP process fields as `null`. Sink resolution is env > `~/.second-opinion/config.json` > none; missing or malformed config remains fail-open. UTF-8 BOM on provider env files is handled by the existing line `trim()`; the redundant explicit BOM replacement was removed.

## 0.9.7 — 2026-08-12

- **독립 portable JSONL sink 추가.** `SECOND_OPINION_PORTABLE_RECEIPT`는 raw와 별개로 opt-in하는 누적 형제 sink다. 완료된 dispatch는 설정된 각 sink에 append를 한 번씩 독립 시도하며, 한쪽 I/O 실패는 경로 없는 고정 경고만 남기고 다른 쪽과 dispatch exit를 바꾸지 않는다.
- raw `SECOND_OPINION_RECEIPT`의 v1 키·값·locator·append·fail-open 동작은 설치된 0.9.6과 동일하다. portable은 raw를 필터링하지 않고 닫힌 typed emitter로 조립해 **디스패처가 소유한 locator 필드**를 구조적으로 배제한다. 자유 형식 vendor 문자열에는 민감한 텍스트가 남을 수 있으므로 공개 공유 전 내용 검토가 필요하다.
- raw와 portable이 정규화 후 같은 경로이거나 이미 존재하는 같은 파일이면 spawn 전 exit 2로 거부한다. 이는 평범한 오설정 방지이며 보안 경계가 아니다. exit 집합은 계속 `0`·`2`·`3`·`4`·`124`다.
- `ts`는 타임스탬프일 뿐 상관 키가 아니다. 두 파일의 원자성·동일 행수·순서·행별 짝짓기를 보증하지 않으며, 한 dispatch가 항상 두 행을 만든다고 주장하지 않는다.

## 0.9.6 — 2026-08-11

- **문서: `--mode review`의 강도가 벤더마다 다르다는 사실을 명시**. 표와 산문이 "읽기 전용 리뷰"를 세 벤더 공통인 것처럼 서술해, 호출자가 Codex 리뷰도 권한이 제한된다고 오해했다. 실제로는 Claude만 `--tools` allowlist로, AGY만 native plan + 읽기 전용 입력 프로필로 쓰기 도구를 없앤다.
- **Codex는 권한을 제한하지 않는다 — Codex CLI의 한계다.** 권한을 좁히는 수단이 샌드박스(`-s read-only`)뿐인데 이 프로젝트는 샌드박스를 쓰지 않는다(맥락 전달이 어렵고 결과 품질이 떨어진다). `codex exec review --help`의 옵션도 `--uncommitted`·`--base`처럼 대상 지정뿐이라, `exec review`는 워크플로 선택이지 권한 수준이 아니다.
- 영수증의 `sandbox: danger-full-access` 값은 mode가 아니라 `~/.codex/config.toml`의 `sandbox_mode`에서 오며, Codex 리뷰에서 파일을 지키는 것은 brief의 금지 지시뿐이다.
- 코드 변경 없음. `SKILL.md`·`adapter-codex.md`·README 2종만 수정.

## 0.9.5 — 2026-08-02

- 긴 코드베이스의 고추론 작업이 완료 직전에 잘리지 않도록 공통 기본 timeout을 1800초에서 2700초(45분)로 늘렸다. 명시적 `--timeout` 범위는 기존과 동일하게 1~3600초이며, AGY의 `--print-timeout`에도 같은 값이 전달된다. CLI 도움말·소스 주석·`SKILL.md`·Claude 어댑터·README 2종·테스트를 함께 갱신했다.

## 0.9.4 — 2026-08-02

- 설치된 Codex/Claude 플러그인 캐시에서도 테스트 모음이 저장소 작업 디렉터리나 루트 README에 의존하지 않고 실행되도록 경로 확인을 모듈 위치 기준으로 변경했다. 공개 소스 스냅샷에서는 영문·한글 README 쌍을 계속 검증한다. 런타임 라우팅 동작, CLI 도움말, 영수증 형식에는 변경이 없다.

## 0.9.3 — 2026-08-02

- **Cache-first provider catalogs.** Automatic routing caches model-only metadata for 24 hours in `~/.second-opinion/model-catalog-v1.json`. Fresh hits launch no provider process; a fresh miss forces one refresh. Failed refreshes retain last-known-good data and retry after five minutes, while incomplete first discovery still fails closed. The active `CODEX_HOME` cache is re-read locally so models do not bleed between Codex environments. Process-backed metadata discovery is bounded to 20 seconds and 8 MB per provider. Explicit `--vendor` bypasses discovery and cache refresh.
- **Ranked, version-aware routing.** Case and separators are normalized. Exact provider entries outrank dynamically inferred Claude family/version names: `opus` stays Claude's latest alias, `opus 4.8` becomes `claude-opus-4-8`, and display-derived `fable` becomes the advertised canonical `claude-fable-5`; the exact AGY entries make bare `opus 4.6` and `sonnet 4.6` route to AGY. `Claude Code opus 4.6` or explicit `--vendor claude` selects Claude. `terra`, `gpt 5.5`, and `5.5` resolve through the current Codex catalog. No fixed model-family table was added.
- **Current effort names.** Codex recognizes `max` and `ultra` where the selected model advertises them; UI labels normalize as `light`→`low`, `very-high`→`xhigh`, and `maximum`→`max`.
- Claude catalog discovery now uses the CLI initialize control metadata rather than scraping `--help`. Only model fields are retained; account metadata is discarded. Receipt schema remains version 1 and no public option was added.

## 0.9.2 — 2026-08-01

- **Default model-to-vendor routing.** When `--vendor` is omitted, `--model` is matched against the current Codex cache, `agy models`, and Claude help catalog. One matching vendor is selected; zero or multiple vendors, or an unreadable catalog, fail closed. An explicit `--vendor` still wins.
- **Future-proof Claude alias binding.** Result validation now uses exact and boundary-based alias matching instead of a hardcoded Opus/Sonnet/Haiku list, so aliases such as `fable` bind correctly to `claude-fable-5`.
- No new option or receipt schema was added.

## 0.9.1 — 2026-07-31

- **Claude default is full access again.** `--vendor claude` without `--mode` now runs with `--dangerously-skip-permissions --tools=default` — every built-in tool plus non-interactive execution — instead of the empty `--tools=` allowlist. Explicit `--mode plan|review` is unchanged and stays read-only on `--tools=Read,Glob,Grep`.
- `--safe-mode` stays on in every mode for configuration isolation (project `CLAUDE.md`, hooks, plugins, and MCP servers), coexisting with full access. Every mode runs in the caller's real cwd without a sandbox, worktree, snapshot, or rewritten cwd.
- Regression tests pin the split: default carries `--tools=default` and `--dangerously-skip-permissions` without `--permission-mode` or `Read,Glob,Grep`; plan/review keep the closed allowlist without `Write`, `Edit`, `Bash`, `PowerShell`, or `Agent`; omitting `--mode` still records `default/default` with `inputProfile=none`.
- No new mode was added, AGY and Codex argv are unchanged, and the receipt schema version remains 1.

## 0.9.0 — 2026-07-29

- **Codex model normalization.** `--model luna@high` separates a recognized final effort token and resolves `luna` to the exact or unique suffix match in Codex's local `models_cache.json` (for example `gpt-5.6-luna`). Exact slugs stay unchanged; missing, malformed, zero-match, or ambiguous caches preserve the original model so Codex can reject it loudly instead of the dispatcher guessing.
- Receipts and dry-runs distinguish the caller's `modelRequested` from the normalized `model` passed to the vendor. The receipt schema version remains 1.
- AGY and Claude argv behavior is unchanged.

## 0.8.10 — 2026-07-29

- **Claude explicit plan/review mode hotfix**. `--mode plan|review` preserves the matching `effectiveMode` in dry-runs and receipts. Both modes retain `--safe-mode` and use only `--tools=Read,Glob,Grep`; neither enables `--permission-mode plan` or Claude's native plan workflow. The tool-less default Claude argv and AGY/Codex mappings are unchanged.

## 0.8.9 — 2026-07-28

- **`--help` 신설**. 인자 없이 실행하거나 첫 인자가 `--help`/`-h`/`help`면 사용법을 stdout에 출력하고 exit 0이다. 벤더·오퍼레이션·플래그 목록은 파서가 강제하는 상수에서 직접 생성해 코드와 어긋나지 않는다.
- **unknown-argument 에러에 사용법 첨부**. 플래그를 잘못 주면 그 자리에서 유효 목록을 출력한다.
- **enum 거부 에러에 허용값 포함**. 벤더별로 다른 허용 집합까지 안내한다(예: `invalid --effort: turbo (claude accepts low, medium, high, xhigh, max)`). `--operation`·`--mode` 에러도 상수에서 생성한다.
- **소스 헤더 주석**에 버전 디렉터리를 하드코딩하지 않고 현재 설치본을 찾는 법을 적었다(호스트마다 자체 플러그인 캐시를 쓰며 매니페스트가 없을 수도 있다).
- 사용법은 조건부 호출 규칙을 산문으로 중복 기술하지 않고 검증 로직과 에러 메시지가 정확한 조건을 보고한다.

## 0.8.8 — 2026-07-28

- AGY explicit `--mode plan|review` 입력에 `agy-native-readonly/v1` control envelope를 자동 결합한다. headless plan이 승인할 수 없는 terminal·command·shell·`git diff` 대신 native read/list/search를 사용하게 해 기본 동작으로 만든다.
- mode 생략과 Claude/Codex 입력은 byte-for-byte 보존한다. dry-run과 JSONL receipt에 additive `inputProfile`을 기록하며, explicit mode 0바이트 exit 4 안전망은 유지한다.

## 0.8.7 — 2026-07-28

- **Broker Neutrality 복원**. dispatcher의 `CLAUDECODE` 기반 unconditional self-call hard block을 제거했다. 동일 호스트/벤더 호출을 차단하지 않고 실행 규율(safe-mode, timeout, raw output, 모델 결속, 영수증)을 보장한다. 리뷰 독립성 검증 책임은 caller 층에 둔다.
- Claude Code 부모의 `CLAUDECODE` session marker는 Claude child에 전달하지 않는다.
- **명시적 실행 mode**. `--mode plan|review`를 text 호출에만 추가했다. AGY/Claude는 native plan, Codex review는 native `exec review`로 번역하며 Codex plan은 명시 실패한다. mode 생략은 기존 default argv다. receipt는 `requestedMode`·`effectiveMode`를 기록한다.
- plan/review는 같은 실제 project cwd 전체를 읽고 쓰기 도구만 제거한다. sandbox, worktree, snapshot, packet 분리는 하지 않는다.
- 명시적 plan/review의 0바이트 출력을 exit 4로 fail-closed한다(AGY headless plan에서 command permission auto-denial이 exit 0·빈 리뷰로 위장되는 결함 방지).

## 0.8.6 — 2026-07-28

- **Claude child customization 격리**. reverse channel argv에 `--safe-mode`를 고정해 대상 프로젝트의 `CLAUDE.md`·skills·plugins·hooks·MCP·auto-memory가 inline review brief를 덮어쓰지 못하게 한다. OAuth·명시 model/effort와 기존 tool-less `--tools=` 경계는 유지한다.
- safe mode가 보조 Haiku classifier를 함께 기록하므로 receipt의 요청 모델 검증은 최대 output token을 낸 dominant model에 결속한다. 최대값이 다른 model family 사이에서 동률이면 fail-closed한다.

## 0.8.5 — 2026-07-28

- **Claude reverse channel을 정식 dispatcher에 연결**. 비-Claude host는 `--vendor claude --operation text`로 model·effort·out·err를 명시하고 raw `claude -p`나 짧은 셸 timeout 대신 공통 1800초 runaway backstop과 프로세스 트리 회수·stdin·raw output·stderr·JSONL receipt를 사용한다.
- **Claude 결과·모델 결속을 fail-closed로 검증**. exit 0이어도 빈/깨진 result JSON, `is_error`, modelUsage 부재, 요청과 다른 실제 model family는 raw output을 보존한 채 exit 4다. receipt `vendorUsage`에는 ANSI 표시 아티팩트를 제거한 실제 모델과 token usage·cost를 기록한다.
- **동일 벤더 자기검증 차단**. `CLAUDECODE`가 활성인 Claude Code host에서는 Claude dispatch를 spawn 전에 exit 2로 거부하고 uninvoked receipt를 남긴다. 이 판은 tool-less text bridge만 포함한다.

## 0.8.4 — 2026-07-27

- **AGY를 요청 workspace에 결속**. 디스패처의 `--cwd`를 모든 AGY operation의 `--add-dir`로 전달하고 image input directory와 중복 제거한다.
- **선택적 hidden output check**. `--expect-output <ASCII token>`은 `--out`과 함께 child stdout을 chunk 경계까지 literal 검사한다. child exit 0이어도 token이 없으면 raw output은 보존하고 dispatcher/receipt exit 4, 있으면 exit 0이다. token 자체는 vendor argv·brief·receipt에 전달하지 않으며 receipt에는 `outputCheckStatus`만 남긴다.

## 0.8.3 — 2026-07-25

- **agy 내부 타임아웃과 디스패처 타임아웃을 정합**. agy print 모드의 자체 타임아웃(`--print-timeout`, 기본 `5m0s`) 때문에 5분 넘는 작업이 디스패처 `exit=124`가 아니라 `exit=1`로 종료되던 문제를 고쳤다. 이제 `--timeout` 값을 `--print-timeout <N>s`로 파생·전파해 두 상한을 일치시킨다.

## 0.8.2 — 2026-07-22

- **문서: agy 1.1.5 모델 라벨/slug 규칙 정정**. `agy models`가 slug를 출력하고 agy 1.1.5는 정규 slug와 디스플레이 라벨을 둘 다 받는다. 모르는·깨진 이름은 exit 1로 거부한다(구버전 silent-downgrade 대체). 모델 목록에 Gemini 3.6 Flash를 추가하고, agy 영수증 한계(요청 모델·실행 여부까지, 실측 토큰·실제 backend는 Codex 전용)도 명시했다. 코드 변경 없음.

## 0.8.1 — 2026-07-21

- **테스트 이식성 수정**: `run()`이 상대경로를 절대화해 기록하는지 검증하는 회귀 테스트가 경로를 문자열로 엄격 비교해 Windows에서 드라이브 문자 대소문자 차이로 실패하던 문제를 `path.relative(a, b) === ""` 비교로 바꿨다. 절대경로 검사는 유지한다. 코드 동작 무변경.

## 0.8.0 — 2026-07-21

- **P0: 영수증·`--out`/`--err` 경로 충돌 데이터 손실 차단**: 기존 영수증 파일을 벤더 출력이 truncate하던 설정을 CLI 단계에서 exit 2로 거부한다.
- **Codex 실측 사용량 영수증**: opt-in JSONL 영수증에 `vendorUsage`·`vendorUsageStatus`를 추가한다. `--err`의 session id와 정확히 하나인 rollout 로그의 마지막 `token_count`에서 토큰·컨텍스트·quota를 동기식 fail-open으로 읽으며, 다른 벤더·수집 불가에는 `null`과 원인을 남긴다.

## 0.7.0 — 2026-07-20

- **opt-in 디스패치 파일 영수증**: `SECOND_OPINION_RECEIPT`에 경로를 지정하면, 기존 stderr 한 줄을 유지한 채 호출마다 JSONL 관측 레코드를 append한다. 기록 실패와 출력 경로 충돌은 fail-open으로 무시하며, `spawn` 이벤트가 실제 발생했는지도 `invoked` 필드로 남긴다.

## 0.6.1 — 2026-07-17

- **디스패처 타임아웃을 "작업 제한"에서 "폭주 백스톱"으로**: 기본 타임아웃을 280초 → 1800초로 올렸다. 짧은 타임아웃이 고추론 작업 완료 전 SIGTERM을 유발하던 문제를 해소한다. 타임아웃 종료는 SIGTERM → 유예 → 강제 트리킬(Windows `taskkill /T /F`, POSIX SIGKILL) → 유한 대기 후 강제 해소로 바꿔 자손 프로세스가 stdio를 쥐어도 무한 대기하지 않는다.
- **Antigravity 파일접근 복구**: agy 호출에 `--dangerously-skip-permissions`를 부여한다. headless agy의 도구 권한 자동 거부로 빈 출력(`jetski: no output produced`)이 나던 문제를 막는다.
- **탐지 참조 구현 하드닝**: caller-강제용 `detectDirectInference`를 default-deny로 교체했다(codex bare·review·resume·fork·추론 플래그, agy 비-관리 호출, 패키지 러너·heredoc·커맨드 캐리어 커버). 관리 allowlist는 설치 CLI(codex 0.144.1·agy 1.1.3) 기준. `references/enforcement.md`에 한계 공시 추가.
- **Claude 어댑터 벤더 중립화**: "역방향 채널" 표현을 제거하고 codex·antigravity 어댑터와 같은 중립 명명(`adapter-claude — Claude Code`)으로 통일했다.

## 0.6.0 — 2026-07-13

- **전역 강제 훅 제거 — 중개자 정화**: 다른 프로젝트의 직접 호출까지 막던 `hooks/` PreToolUse 훅을 제거한다. 디스패처는 차단하지 않으며 커맨드 정합성만 보장한다.
- **강제는 caller 책임으로**: 디스패처 경유를 강제할 프로젝트는 자기 스코프에서 PreToolUse 훅을 건다(`references/enforcement.md`). 탐지 참조 구현 `detectDirectInference`는 `scripts/vendor-policy.mjs` export로 유지한다.

## 0.5.1 — 2026-07-13

- **정션/심링크 안전 메인모듈 가드**: 디스패처와 PreToolUse 훅을 정션·심링크 경로로 실행해도 양쪽 경로를 실경로로 정규화해 main 진입을 놓치지 않는다.

## 0.5.0 — 2026-07-12

- **기계적 벤더 라우팅**: 오케스트레이터가 매 호출 커맨드를 다시 조립하며 위험 플래그를 임의로 붙이던 문제(codex 불필요 `-s` 반복)를 닫는다. 이제 `operation`(text/image-analyze/image-generate)만 고르고 실제 argv 조립·실행은 디스패처(`scripts/dispatch.mjs`, 정본 `scripts/vendor-policy.mjs`)가 맡는다. 가변값은 허용하되 가변 argv는 불허하며, `-s`는 이미지 생성에서만 자동, 비-git은 `--skip-git-repo-check` 자동이다.
- **PreToolUse 훅**: codex exec·agy 직접 추론호출을 command-word 기준으로 탐지해 차단하고 디스패처 경로를 안내한다(관리 명령·오탐은 통과, 내부 오류는 fail-open).
- **문서 정비**: fast-path를 디스패처 호출로, 이미지 brief 스펙 정본화, 어댑터 3종 카테고리 골격 통일.

## 0.4.0 — 2026-07-12

- **실행 영수증**: 벤더 호출 후 한 줄로 관측을 보고한다 — 요청 벤더·모델 → 실제 응답 backend → exit/timeout → 폴백·강등. "요청=실행"을 가정하지 않아 조용한 모델 강등을 드러낸다.
- **버전·능력 마커**: `SKILL.md` 상단에 호환 기준 버전을 표시해 소비자가 최소 버전 의존을 걸 수 있게 한다.
- **아웃바운드 brief secret redacting**: brief를 벤더에 보내기 전 시크릿(API키·토큰·자격증명)이 실수로 섞였는지 확인·마스킹한다(출력 stderr redact와 대칭). 검토 대상에 원래 포함된 예제·더미 자격증명은 건드리지 않는다.

## 0.3.0 — 2026-07-11

- **brief 구조화**: 벤더 지시를 순서 있는 5필드(역할/대상/제약/Output Format/Do NOT)로 서술한다.
- **대용량 파일-스필**: 대상이 이미 파일이면 경로를 넘기고 조립할 내용이 8,000자 이상이면 임시 파일에 써서 경로로 전달한다.
- **멀티모달 파일 입력**: 이미지·영상 분석을 양 벤더로 — Codex는 `-i`(영상은 ffmpeg로 프레임 추출), Antigravity는 `--add-dir`로 디렉토리 허용 후 경로 참조.
- **이미지 프롬프트 크래프트 레퍼런스**(`references/image-craft.md`) 신규 — 벤더무관 조명·카메라·스타일·구도 지침. 네거티브 프롬프트 벤더 차이도 명확화.
- **어댑터 설치·업데이트 안내 정비**: codex는 공식 standalone installer(`install.ps1`), Claude Code와 Antigravity도 공식 installer로 통일. 채널 혼용 금지·stale PATH·실제 스모크 검증 규율 추가.
- **agy 1.1.1 stdin 파손 수정**: `-p -`가 깨져 무-플래그 stdin으로 전환(미문서화 경로라 `--add-dir` 폴백 병기).
- **결과 전달 하드닝**: 벤더 stderr relay 시 32자 이상 토큰 마스킹, 금지 규칙에 근본원인(버전·버그·환경) 태그, 검증은 실제 사용 방식 그대로.

## 0.2.1 — 2026-07-04

- Codex 미인식 시 잘못된 미설치 안내 방지: stale PATH와 winget 설치 별칭 버그([openai/codex#28321](https://github.com/openai/codex/issues/28321))를 먼저 확인하고 각각 다른 처방(앱 재시작 / 공식 스크립트 재설치 또는 비파괴적 shim)을 제시한다. Windows Defender 오탐 이슈([#3207](https://github.com/openai/codex/issues/3207))도 참고로 안내한다.

## 0.2.0 — 2026-07-03

- 포지셔닝 확장: 점검·리뷰 전용 어댑터에서 외부 AI 어댑터로 확장했다(① 의견: 교차 점검 ② 용량: 외부 벤더 quota로 오프로드 — 언제 돌릴지는 사용자가 결정 ③ 능력: 벤더 고유 기능).
- 이미지 생성 지원 문서화: Codex는 gpt-image-2로 생성(쓰기 허용 샌드박스 필요, 산출물은 `~/.codex/generated_images/`), Antigravity는 지정 경로를 무시하고 자체 scratch 폴더에 저장한다. 성공 판정은 실제 파일 존재로 하고, 산출물을 원하는 위치로 옮겨 보고한다.
- 트리거 확장: "코덱스한테 시켜줘/만들어달라고 해줘", "외부 AI로 처리해줘", "사용량 아끼게 외부로 돌려줘" 등 과업 위임 표현 인식.

## 0.1.6 — 2026-07-03

- "다벤더 대조" 섹션 제거: 여러 AI의 리뷰 결과를 비교·종합하는 방법은 호출자 워크플로우의 몫이다.
- quota 안내 정정: 모델 전환이 quota를 절약한다고 가정하지 말 것(동반 상승 관측, 풀 구조 미확정).
- Antigravity 선택 가능 모델 목록(티어 포함)을 `agy models` 기준 수록.
- Codex 인증 안내 보강: 머신마다 각자 로그인해도 충돌하지 않으며, auth 파일의 머신 간 복사만 금지.

## 0.1.5 — 2026-07-03

- 다벤더 대조 섹션 신설: finding×vendor 매트릭스(수렴=신뢰 신호, 단독 발견=검증 1순위), stale-input 함정(최신 코드와 모순되면 코드를 정본으로 재확인), 보고 형식(수렴/단독/오판 3묶음, 검증 라벨 4종 정의).

## 0.1.4 — 2026-07-03

- `agy models`로 정확한 디스플레이 라벨을 확인하는 안내 추가(slug silent-ignore 함정 해소).
- GPT-OSS 120B 제3 시각 옵션 문서화: Codex 불능 시 Antigravity의 `"GPT-OSS 120B (Medium)"`(OpenAI 오픈웨이트)로 GPT 계보 시각 확보 가능(지명 벤더 무단 대체 금지 규칙 유지).

## 0.1.3 — 2026-07-03

- agy stdin 경로 기본화: `-p - < brief.txt`로 argv 30,000자 한계와 stdin hang을 해소한다. argv 경로 함정(`</dev/null`·30k)은 argv 사용 시에만 적용된다. `-p`만 쓰고 `-`를 빠뜨리면 help로 떨어지는 함정도 명시했다.
- agy 인증 문서화: Antigravity IDE 로그인 공유(IDE 로그인 상태면 CLI 별도 로그인 불필요).

## 0.1.2 — 2026-07-03

- 복구 안내 자급화: agy 설치 명령을 `SKILL.md`에 직접 수록했다(이전 판의 "README의 설치 스크립트" 참조가 배포본에 README가 없어 안내 불능이던 문제를 해소). IDE ≠ headless CLI 오인 주의도 명시했다.

## 0.1.1 — 2026-07-03

- 지명된 벤더는 대체하지 않는다: CLI 미설치·인증 만료 시 복구 명령을 안내하고 재시도한다. Claude 자체 리뷰로의 조용한 대체 금지(동의 시에만).
- `refresh_token_reused` gotcha 추가: `auth.json`을 머신 간 복사·sync하면 발생하므로 재로그인으로 해소하고, auth 파일 비복제를 근본 해법으로 안내한다.
- README에 CLI 설치 경로(B) 추가: `claude -p "/plugin marketplace add …"` + `claude plugin install`(hidden command).

## 0.1.0 — 2026-07-03

첫 공개.

- `second-opinion` 스킬: Codex(`codex exec -` stdin 경유)·Antigravity(`agy --model <라벨> -p` + stdin close) 어댑터
- 자연어 트리거(한/영), 벤더 자동 제안(코드→Codex / 다각·볼륨→Gemini / 중요 판단→병렬 대조)
- 알려진 함정 안내 내장: agy stdin EOF 무한 hang · `--model` slug silent-ignore(계정 기본값 강등) · Windows codex sandbox 파일읽기 불능(발췌 동봉 폴백) · agy argv 30,000자 한계 · false-negative 편향 전달 원칙
- 데이터 경계 규칙(시크릿·원시 덤프 전송 금지)·정직 실패 보고 원칙
- Windows(Git Bash) 동작 확인.
