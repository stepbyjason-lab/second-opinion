# second-opinion

[English](./README.md) | **한국어**

Claude Code 안에서 **다른 벤더의 AI**(Codex/GPT, Antigravity/Gemini, Claude, Grok, Devin)를 일상어로 부려 쓰는
어댑터 스킬 — 점검·리뷰·의견부터 작업 오프로드, 이미지 생성, 오디오·영상 검수까지.

**버전 0.9.31**

> "이 설계 코덱스로 점검받고 싶어" / "안티그래비티한테 물어봐" / "그록으로 봐줘" / "데빈으로 봐줘" / "교차 검증해줘"
> "코덱스한테 로고 시안 이미지 만들어달라고 해줘" / "클로드 사용량 아끼게 이 번역은 제미나이로"
> — 이렇게 말하면 스킬이 불리도록 스킬 설명에 걸어 두었다(실제로 스킬을 고르는 것은 호스트다). 슬래시 커맨드를 외울 필요가 없다.

쓰임 세 축: ① **의견** — 공유 맹점을 뚫는 교차 리뷰 (대표 용도이자 이름의 유래)
② **용량** — 원할 때 작업을 벤더 quota로 오프로드 (언제 돌릴지는 항상 사용자가 결정)
③ **능력** — 벤더 고유 기능. 이미지 생성(`--operation image-generate`: `--aspect-ratio`, Codex 전용 `--background`, 참고 그림 `--input`, `--image-out`, `--count 1..4`, 그리고 명시한 비율과 픽셀 비율이 어긋날 때 `<stem>.original<ext>` 원본 보존 후 로컬 `ffmpeg` 가운데 자르기)은 Codex·AGY(나노바나나3)·Grok에서 지원하고, 오디오·영상 검수(`--operation media-analyze --input <파일>`)는 Codex(`--model astra`, 구독 `codex app-server --stdio` 경로: 오디오는 네이티브 오디오 직접 입력, 영상은 **키프레임과 추출 오디오로 본 검수**)·AGY에서 지원

## 왜

벤더를 바꾸는 것은 렌즈를 늘리는 것과는 다른 축의 검증이다. 이 스킬은 그 축을 대화 한 줄로 연다.

## 무엇을 주나

### 통합 생성 API

소비 프로젝트는 `dispatch.mjs --request-json <파일> --response-json <파일>`로 호출할 수
있다. 요청에는 `schema_version: 1`·`operation: "generate"`·`provider`·`model`·`user`가 필수이고
`model`에는 전체 모델 ID를 쓴다(`luna`·`grok` 같은 계열 이름은 여기서 풀지 않는다). `claude`·`agy` provider는 `--request-json`에서 지원하지 않는다. 시작 전에 거절하므로 `--vendor claude`·`--vendor agy`로 부른다. `system`은 선택이다. `system`과 `user`는 별도 JSON 필드로 유지하며(구독 CLI에는 한 brief로 태그해
직렬화해 넘긴다) provider와 model은 요청이 지정한다. 디스패처는 provider를 바꾸지 않고 같은 provider만 제한적으로 재시도한다.
`max_retries` 기본값은 5(허용 0~16), 백오프는 2초에서 2배씩 늘어 60초에서 멈추며
full jitter를 적용한다. `Retry-After`가 없으면 0부터 계획 백오프까지, 있으면 스케줄링 값을
최대 3600초로 제한해 하한으로 쓰고 계획값과 하한 중 큰 값을 상한으로 삼아 대기를 뽑는다.
`silence_timeout_seconds`는 payload 침묵 임계이며 기본값 600초, 허용 범위 1~3600초다.
SSE 스트림에서는 transport heartbeat·주석·빈 `data:`·`[DONE]`·공백 payload는 재장전하지 않고, 그 밖의 비어 있지 않은 JSON payload는 재장전한다(파싱하지 못하면 호출이 실패한다). 비스트림 HTTP 본문은 공백이 아닌 바이트가 오면 재장전한다. 기존 `connect_timeout_seconds`·`read_timeout_seconds`도 침묵
임계 별칭으로 계속 받으며 둘 다 오면 큰 값을 쓴다. `silence_timeout_seconds`가 있으면 그 값이
우선한다. `timeout_seconds`는 호출자가 보낼 때만 총 경과 마감이고, 없으면 호출자 총 경과
상한도 없다. 디스패처의 60분(3600초) 비용 상한은 유지하며 재시도 sleep은 비용 시계에서 뺀다.
JSON/SSE 파싱에 성공하고 텍스트가 문자열로 존재하지만 공백뿐인
응답은 벤더의 일시 실패로 재시도한다(파싱에 성공한 응답 중에서는 이것만이다. HTTP 429·5xx, 네트워크 오류, 연결·읽기 timeout도 재시도한다). 텍스트 필드 부재·비문자열(`content: null` 포함)과
malformed JSON/SSE는 영구 `invalid-response`로 둔다. 다만 Gemini 응답 조각의 `text`가 문자열이 아니면
그 조각은 빈 문자열로 치고, 스트림에서는 텍스트가 이미 도착한 뒤의 비문자열 조각을 건너뛴다. Gemini provider는 응답 조각 중
`thought: true`가 붙은 조각(모델의 추론)을 답에서 빼며(비스트림·스트림 `text` 모두), 생각 조각만 온
응답은 빈 응답으로 보아 재시도한다. 벤더 간 라우팅과 예산은
호출자 소유라 `budget` 필드는 거부하고,
모든 API 시도에는 같은 `max_completion_tokens`를 보낸다. 응답은 요청한
`provider`/`model`, `model_reported`, 표준화된 `usage`, provider 원본 stop 신호,
`attempts`를 반환하며 `fallback_chain`은 없다. HTTP는 응답 model이 귀속을 증명하면
`usage: null`이어도 성공할 수 있다. usage가 유일한 귀속 채널인 subscription adapter는
usage가 없으면 계속 실패한다. HTTP 응답 model은 앞뒤 공백을 자른 값이 요청 model과 같아야 한다.
스트림은 채택된 시도의 chunk만 공개하고 공개 전 채택 버퍼를 16 MiB로 제한한다(기존 미완성
frame 8 MiB·전체 stream 64 MiB 가드도 유지). provider base override는 해당 provider의
신뢰된 HTTPS origin 안에서만 허용하고 redirect는 거부한다. response target은
request·provider env file·두 receipt sink와 겹칠 수 없고 원자적으로 교체된다. HTTP와 구독
생성 모두 설정된 raw·closed-portable 영수증을 기록하려 시도한다(기록 I/O가 실패해도 호출은
계속되는 fail-open이라 행이 없을 수 있다).
HTTP 실패 response와 raw 영수증은 실패한 호출의 마지막 시도 `retryAfter`를 기록한다(재시도 끝에 성공하면 없다. 읽는 법: `plugins/second-opinion/skills/second-opinion/SKILL.md`의 「영수증 필드와 버전 없는 모델 이름 규칙 (정본)」 절).

실패 어휘에서 payload 침묵 초과의 `failureActor`는 `vendor`, 호출자가
명시한 전체 마감 초과는 `caller`, 3600초 비용 상한 도달은 `dispatcher`다. 재시도 대기도
호출마다 달라진다.

`max_completion_tokens`가 너무 작으면 HTTP 전송에서는 텍스트가 남지 않아 같은 provider 재시도를 소진할 수
있고, 구독(CLI) provider는 값을 기록만 하고 CLI에는 적용하지 않는다. subscription 빈 출력의 재시도는 CLI 프로세스를 다시 띄우므로 최대 `1 + max_retries`회
(기본값이면 6회) spawn한다. 반복 CLI 호출 비용이 진단 가치보다 크면 `max_retries`를 낮춘다.

- **자연어 트리거** — "코덱스로 점검", "제미나이로 봐줘", "다른 AI 시각으로", "second opinion"
- **벤더 자동 제안** — 벤더를 지정하지 않으면 스킬 지침이 호출한 Claude에게 작업 성격으로 고르도록 시킨다(디스패처가
  분류하는 것이 아니다): 코드 리뷰·기술 감사 → Antigravity (Gemini) /
  빠른 다각 점검·문서 검토·볼륨 호출 → Antigravity (Gemini) / 중요 판단 → Antigravity + Codex 병렬로 부른 뒤 대조하자고 제안
- **gotcha 내장** — 아래 함정들을 스킬이 알아서 피한다

| 함정 | 스킬의 처리 |
|---|---|
| `agy -p "<텍스트>"`는 stdin을 안 닫으면 **무한 hang**(agy 1.1.1 기준) + argv라 **약 32,767자 한계**(Windows CreateProcess 명령행 상한) | 디스패처가 brief를 agy의 stdin으로 써서 넘기고 닫는다(`-p` 텍스트 인자 없음) — hang 없음, argv 한계 없음. 8 MiB를 넘는 brief는 거절한다(상한은 `plugins/second-opinion/skills/second-opinion/references/adapter-antigravity.md`에 있다) |
| AGY 모델을 생략하거나 버전 없는 이름을 씀 | agy가 버전 없는 `gemini`를 거절하므로 디스패처가 Gemini 4 Hydrogen을 고른다(Gemini 4 규칙은 `dispatch.mjs --help`의 AGY 문단). 영수증 `model`은 전달한 ID이며 백엔드 확인과는 별개다. |
| subprocess·영수증 cwd가 temp여도 AGY가 이전 host project를 계속 사용할 수 있음 | 모든 AGY 호출에 요청 workspace를 `--add-dir`로 결속하고, 필요하면 `--expect-output`으로 hidden token 읽기를 검사 |
| Codex는 현재 정규 모델 slug를 요구 | `terra`·`sol` 같은 가족 이름이나 `sol@ultra`처럼 effort를 함께 준다. 디스패처가 live Codex cache에서 slug로 해석한다. 받는 effort 값은 아래 표에 있고, 벤더를 생략한 자동 라우팅에서는 라우팅된 모델이 광고한 effort 값이 그 목록을 좁힐 수 있다. 영수증 `model`은 디스패처가 넘긴 slug다 |
| Codex 모델 캐시에 opencodex 프록시 항목도 들어 있음(`anthropic/…`·`xai/…`처럼 공급자 네임스페이스를 단 슬러그, 설명 「Routed via opencodex」). 그 프록시로는 라우팅하면 안 됨 | **opencodex 경유 항목으로는 어떤 이름도 해석·라우팅하지 않음** — 벤더를 박든 생략하든, 버전이 있든 없든. 슬러그의 `/`나 그 설명으로 알아보고 Codex 카탈로그에서 뺌. 이 항목만 가리키던 이름은 `--vendor codex`에서 쓴 그대로 나가고, 자동 라우팅에서는 Codex 후보가 아님. 호출자가 프록시 슬러그를 `--model`에 직접 쓰면 디스패처는 막지 않고 쓴 그대로 넘긴다(해석·라우팅을 하지 않을 뿐이다). `--request-json` 경로의 Codex 이름 해석도 같은 카탈로그를 읽음 |
| 모델 버전이 빠르게 바뀌는데, 벤더는 버전 없는 이름을 거절함(codex `-m sol`, agy `--model gemini`, grok `-m grok` 모두 exit 1) | 버전 없는 계열 이름(`sol`·`terra`·`opus`·`grok` 등)은 그 계열의 최신 카탈로그 모델로 풀리도록 되어 있다. 다만 카탈로그 상태에 따라 다른 ID로 풀리거나 쓴 그대로 갈 수 있다. 어느 ID가 되는지는 호출 전 `--dry-run`의 `modelRequested`→`model`로, 호출 뒤 영수증 `model`로 확인하고, 재현이 필요하면 전체 ID를 쓴다. 계약: `plugins/second-opinion/skills/second-opinion/SKILL.md`의 「영수증 필드와 버전 없는 모델 이름 규칙 (정본)」 절 |
| `opus`·`fable`처럼 모델명만 알고 벤더는 모름 | `--vendor`를 생략하면 이름을 Codex·AGY·Claude 카탈로그와 대조하고, 어느 카탈로그 모델과도 맞지 않는 이름은 exit 2로 거절한다. 벤더를 알면 `--vendor`로 박아 대조를 건너뛴다. 버전 없는 `opus`·`fable`은 바로 위 행의 버전 없는 이름 계약을 따른다 |
| 같은 가족이 여러 벤더 카탈로그에 있을 수 있음 | 벤더를 고정한다: `--vendor claude --model opus`. 박힌 벤더는 바뀌지 않는다 |
| 박힌 `--vendor`라도 그 벤더가 게시하지 않는 이름이 그대로 넘어가면 안 됨 | 그 **한 벤더의 카탈로그로만** `--model`을 푼다(`--vendor agy --model opus` → 카탈로그 slug). Devin 슬러그는 풀지 않고 쓴 그대로 전달하고, Gemini 4 이름은 대신 `--help`의 규칙을 따른다. 계약은 위 행이 가리키는 SKILL.md 절에 있다 |
| 호출마다 공급자 카탈로그를 조회하면 시작·네트워크 시간이 낭비되고, 갱신하지 않으면 새 모델을 놓침 | 모델 메타데이터만 `~/.second-opinion/model-catalog-v1.json`에 캐시하고, 디스패처가 정한 때에 백그라운드에서 갱신한다. 그래서 나중 호출은 다른 카탈로그를 볼 수 있다. 이름이 어느 ID로 풀렸는지는 `--dry-run`이나 영수증 `model`로 확인한다 |
| Windows에서 codex sandbox의 **파일 읽기 불능** | Codex 어댑터는 기본으로 Codex가 파일을 읽게 하고, 읽기가 실패했을 때만 내용을 brief에 발췌해 넣는 방법을 폴백으로 둔다 |
| 이미지 생성 벤더가 "저장했다"고 보고하거나 참고 그림 비율에 끌림 | `--image-out`(및 `--count 1..4`, 2장 이상이면 `<stem>-1<ext>`..`<stem>-N<ext>`)을 주면 모든 목표 파일의 바이너리 헤더(`width`·`height`)를 검증해 누락·손상 시 exit 4로 막고, 명시한 `--aspect-ratio`(`auto` 제외)와 `0.5%` 넘게 어긋나면 `<stem>.original<ext>`에 원본을 보존한 뒤 로컬 `ffmpeg` 가운데 자르기로 비율을 맞춰 raw 영수증 `imageGenerate`에 기록한다. `--image-out`을 생략한 호출은 산출 파일을 직접 확인 — 벤더의 "저장했다"를 성공으로 안 침. Codex는 `--cwd` 안의 경로를 준다. |
| "이상 없음"은 약한 신호 | "문제를 못 찾음 ≠ 문제 없음" 명시 전달 |
| Grok `--tools`는 이름이 전부 틀리면 조용히 열린다. Grok은 Claude/Cursor 하네스 설정을 기본으로 읽는다 | plan/review는 `--permission-mode plan`을 바닥으로 쓰고 격리 env 13개 강제(Claude 6 + Cursor 6 + `GROK_CODEX_SESSIONS_ENABLED`). 프로젝트 루트 `CLAUDE.md`는 남을 수 있다 (Grok 1.0.5 기준) |
| AGY 추론 수준 선택 | effort를 생략하면 Gemini 4 모델에는 High 꼬리가 붙는다. `--effort xhigh`는 AGY 카탈로그에 그 XHigh 변형이 있을 때만 해당 ID로 바꾼다. effort는 기본 ID에 `--effort`로 주거나 꼬리가 붙은 ID에 담아 주되 둘을 함께 주지 않는다 — low·medium·high·xhigh로 끝나는 ID에 `--effort`를 함께 주면 exit 2로 거절한다. 규칙은 `dispatch.mjs --help`의 AGY 문단에 있다 |
| Gemini 4는 네 모델: Argon·Hydrogen·Carbon·Neon | 이름 없이 불리는 것은 Hydrogen뿐이다. Argon·Carbon·Neon은 이름을 적어야만 불린다. 이름에 Gemini 4나 Argon·Hydrogen·Carbon·Neon이 들어가면 허용 목록으로 판정하고, 목록 밖(`gemini-4`·`gemini4`·`hydrogen-max`)은 exit 2로 거부한다. 이 규칙은 `--vendor agy`이거나 `--vendor`를 생략한 호출에만 적용된다. 전체 규칙은 `dispatch.mjs --help`의 AGY 문단에 있다 |
| AGY 계정 기본 모델은 바뀔 수 있음 | 디스패처는 AGY 모델을 생략하면 Gemini 4 Hydrogen High ID를 명시해 전달하므로 계정 기본값에 선택을 맡기지 않는다 |
| Grok 리뷰 예시가 reasoning effort를 빼면 벤더 기본값으로 조용히 실행됨 | 표준 리뷰 예시는 가성비 기준 `--effort medium`을 명시. dispatch가 그대로 전달하고 영수증의 `effortRequested`에 요청값을 남김 |
| 리뷰어에게 exact current diff 확인이나 스위트 실행을 시킴 | Claude plan/review에는 Bash/PowerShell과 `--permission-mode bypassPermissions`가 있어 리뷰어가 `git diff`와 `node --test`를 직접 돌리고, `--no-host-shell`로 셸을 제거할 수 있다. Devin plan/review는 `exec`를 열어 두어 같은 명령을 직접 돌린다. Grok explicit mode에는 셸 없는 읽기 도구 목록만 걸리고, AGY는 native plan 모드에 셸·git 대신 읽기·목록·검색을 쓰라는 brief 접두문이 붙으므로(지시일 뿐 디스패처가 강제하는 도구 목록이 아니다) 둘 다 git 실행을 기대할 수 없다. 그래서 linked-worktree 리뷰는 **변경 파일 목록과 unified diff 전문**을 brief에 넣고, 스위트 결과는 **호출자가 직접 재서 값으로** 준다 |
| Devin이 호출자 agent/editor 스킬과 MCP 설정을 가져옴 | 모든 Devin 호출에 `read_config_from` 여덟 축을 끈 bundled config를 전달. default는 전권, plan/review는 쓰기 도구를 막고 거절 이유를 자식에게 돌려주는 PreToolUse hook을 더하되 `exec`는 열어 둠 — 셸 쓰기는 brief로 금지하고 사후 관측으로 센다 |

디스패처가 받는 effort 값이다(`--vendor`를 생략한 자동 라우팅에서는 라우팅된 모델이 광고한 값이 Codex·Claude 목록을 좁힐 수 있다).

| 벤더 | `--effort` |
|---|---|
| Codex | low·medium·high·xhigh·max·ultra |
| Claude | low·medium·high·xhigh·max |
| Grok | Codex와 같은 여섯 값 — 라벨 정규화(`light`→`low`·`very-high`→`xhigh`·`maximum`→`max`)를 거친 뒤 검사한다 |
| AGY | low·medium·high, xhigh는 AGY 카탈로그가 그 변형을 낼 때만 |
| Devin | 없음 — effort는 슬러그에 들어 있다 |

- **실행 영수증** — 벤더를 부른 뒤 관측한 것을 한 줄로 남긴다: 요청한 벤더·모델,
  알 수 있으면 실제 응답 backend, exit/timeout 상태, 거부된 대체가 있었으면 그 사실.
  **요청과 실행은 다르다** — 영수증은 벤더가 모델을 보고하고 디스패처가 그것을 읽을 수 있을 때만 그 모델을 적는다
  (`modelReported: none`은 기록된 보고 모델이 없다는 뜻이다). 그래서 영수증 하나로는 대체가 없었다고 단정할 수 없다.
  벤더별로 무엇이 남는지는 `plugins/second-opinion/skills/second-opinion/SKILL.md`의 「영수증 필드와 버전 없는 모델 이름 규칙 (정본)」 절이 정한다.

  기계로 읽어야 하는 호출자는 `SECOND_OPINION_RECEIPT`에 파일 경로를 주면 된다.
  명령줄 해석을 통과한 호출마다 JSON 한 줄을 append하려 시도한다(쓰기 I/O가 실패하면 행이 없을 수 있다) — 벤더·작업·입력 `modelRequested`·정규화된
  `model`·effort·exit·소요시간, 그리고
  **프로세스가 실제로 떴는지** 여부. Codex 호출은 Codex 자신의 세션 로그에서 읽은
  실측 토큰도 함께 남는다(Devin은 session ID와 토큰 합계). 벤더별로 무엇이 남고 `null`이 무슨 뜻인지는 `plugins/second-opinion/skills/second-opinion/SKILL.md`의 「영수증 필드와 버전 없는 모델 이름 규칙 (정본)」 절이 정한다.
  선택적 `--expect-output <token: 출력 가능한 ASCII 0x21-0x7e, 공백 없음, 최대 1024자>`은 최대 12회
  반복할 수 있고 `--out`과 함께만 받는다.
  `--expect-output-file <경로>`는 **같은 token을 파일에서 읽는다** — UTF-8 한 줄에 하나(BOM 허용,
  LF·CRLF 둘 다, 줄 앞뒤 공백은 벗기고 빈 줄은 무시하며 token이 하나도 없으면 거절). 생성기가 낸
  순서 있는 목록을 **반복 플래그로 옮겨 적지 않고 파일째 넘기기 위한 것**이다. 두 형태를 한 호출에
  함께 줄 수는 없다 — token 출처는 호출당 하나이며, 그래야 적혀 있던 순서와 사람이 친 순서가
  섞이지 않는다. 형식이 틀린 token은 **실제로 준 플래그 이름과 몇 번째 token이 무엇인지**를 함께 내고(긴 값은 줄여 보인다), 12개를 넘으면 개수 한도만 알린다.
  두 형태 모두 저자 본문에서 앞뒤 공백을 뺀 한 줄이 token과 정확히 같거나 백틱 한 쌍으로 감싼
  token일 때만 센다. 문장 속 언급·부정문·목록·같은 줄의 다른 글자는 세지 않는다. 기본 판정이며
  opt-in 인자는 없다. Claude는 검증된 JSON의 `result`, Grok은 `text`만 보고 도구 결과·다시 흘러나온
  입력은 제외한다. Codex·AGY·Devin은 plain 답변 stdout(Codex 오디오·영상 `app-server`는 추출된 최종 응답 텍스트)을 쓴다.
  벤더가 exit 0인데 표시가 없으면 exit 4, stderr에 빠진 token 이름 전부를 내고 본문에 언급만 된 이름은
  `mentioned without marker line`으로 따로 알린다(claude·grok 결과가
  형식 검사에 걸리면 목록 없이 그 exit 4가 먼저다. 벤더가 실패하면 그 벤더의 exit 코드가 유지된다). `--out`은 쓰인 그대로 둔다 — 벤더 stdout이고,
  bypassPermissions를 요청한 claude 호출만 결과 줄 하나를 쓰며(스트림에 결과 줄이 없었으면 비어 있다) Codex 오디오·영상 `app-server` 호출은 추출된 최종 응답 텍스트만 쓴다.
  숨은 토큰 읽기 검사 brief에는 파일을 읽고 토큰을 한 줄로 내라고 적는다. `outputCheckStatus`는 기존 집계 호환값으로 남기고, raw·portable 영수증은 항상
  명령줄 순서의 `{ token, status }` `outputChecks`를 남긴다. output check가 없으면 빈 배열이 아닌
  `null`이다.
  이 기록에는 token 원문이 남으므로 두 영수증 sink를 벤더가 읽을 수 있는 `--cwd` 아래에 두거나 다음
  벤더 입력으로 재사용하지 않는다. 재출력이 output check를 거짓으로 만족시킬 수 있다.
  선택적 `--expect-total <n>`은 **전체 구획 수를 신고**한다(1~1000, 두 형태 중 어느 쪽으로든 기대 token을
  최소 하나 요구한다. **파일 줄 수로 자동 설정하지 않는다** — 그러면 전건 등록과 부분 등록이 항상 같아져
  이 값이 가르려던 구별 자체가 사라진다).
  판정에 쓰지 않고 영수증 `expectedTotal`에만 남기므로 exit code가 바뀌지 않는다. **읽는 법은 셋이다** —
  `null`이면 **미신고**라 부분 등록 여부를 알 수 없고, `outputChecks.length`와 **같으면 신고한 구획 수만큼 token을 등록한 것**(token이 서로 다른지는 검사하지 않는다),
  **크면 부분 등록**이다. 신고가 없으면 `outputCheckStatus: matched`만으로는 전 구획이 돌았는지 알 수 없다.

  raw 영수증은 재현을 위해 `cwd`·`outPath`·`errPath`·`pid`를 그대로 보존하므로 반드시
  저장소 밖에 둔다. `SECOND_OPINION_PORTABLE_RECEIPT`는 raw와 독립적으로 설정하는 누적
  portable JSONL sink다. 닫힌 typed emitter가 raw를 필터링하지 않고 조립하므로
  **디스패처가 소유한 locator 필드**가 구조적으로 배제된다. `hostIsolation`의 dispatcher 소유
  config 경로와 검증된 Claude 거부 규칙 목록도 portable 행에서는 안정적인 bundled label로 기록한다. 다만 자유 형식 vendor 문자열에는
  민감한 텍스트가 남을 수 있으므로 공개 공유 전 내용을 검토해야 한다.

  sink 해석은 환경변수 > `~/.second-opinion/config.json`의 `receipt`·`portableReceipt` >
  없음 순서다. config 부재·파손은 무시하고 기본 경로를 만들지 않으며 드라이브 정책도 강제하지
  않는다. 해석된 경로에는 기존 입출력 충돌 가드가 그대로 적용된다. 모든 행은
  `transport`(`cli`|`api`)를 기록하고 CLI에서만 `vendor`, API에서만 `provider`가 채워진다.
  raw CLI 행은 자격증명을 가린 `argv`와 `executable`을 기록한다(dry-run과 spawn 전에 실패한 행은 계획한 값을 적으며,
  argv를 못 만들었으면 빈 배열이다). 프로세스가
  없는 API 행은 둘 다 `null`이다. 영수증은 기존 정규화 값 옆에 `modelReported`·
  `effortRequested`·`truncatedSuspected`·provider 원본 stop 신호·`promptSource`·실측
  `promptBytes`를 기록한다. `lensId`는 `--lens-id` 또는 JSON
  `lens_id`를 해석 없이 보존하며 미지정이면 `null`이다. 시도 수·실제 대기·성공 시도·토큰 상한
  적용 여부·실패 class/actor/remedy도 남긴다. 실패 어휘는 `oversized-response`·
  `invalid-response`·`attribution-unavailable`·`model-unavailable`·
  `payload-incompatible`를 구별하며 기존 `usage-unavailable`도 계속 허용한다.

  완료된 dispatch는 설정된 각 sink에 append를 한 번씩 독립 시도한다. portable I/O 실패는
  경로 없는 고정 경고만 남기는 fail-open이며 다른 sink나 dispatch exit를 바꾸지 않는다.
  정규화 후 같은 경로이거나 이미 존재하는 같은 파일이면 spawn 전 exit 2로 거부하지만 이는
  평범한 오설정 방지이지 보안 경계가 아니다. 디스패처 자체의 exit 집합은 `0`·`2`·`3`·`4`·`124`(실패한 벤더 자식은 자기 코드, 예: `1`. Codex 오디오·영상 `app-server` 호출의 프로토콜 오류·turn 실패는 자식이 0이 아닌 코드로 끝나지 않았으면 `1`)이고,
  자식이 성공한 plan/review의 변경 관측·관측 실패에는 각각 `5`·`6`이, `bypassPermissions`를 요청한
  claude 호출의 실제 권한 모드가 다르거나 확인되지 않으면 `7`이 추가된다. 모두 그 호출이 원래 exit 0이었을 때만이며
  (출력 검사 실패 `4`와 자식 실패는 그 exit가 유지된다) `7`이 `5`·`6`보다 앞선다.
  `ts`는 타임스탬프일 뿐 상관 키가 아니다. 두 파일의 원자성·동일 행수·순서·행별 짝짓기를
  보증하지 않으며 한 dispatch가 항상 두 행을 만든다고 주장하지 않는다.
  `--vendor claude`도 같은 dispatcher를 사용한다. 기본 60분(3600초) 비용 상한은 일반 리뷰 마감이 아니다. 리뷰에
  300초 같은 짧은 `--timeout`을 절대 주지 않는다.
  오래 걸리는 호출은 백그라운드로 두어 job 생사와 `--err` 진행을 관찰한 뒤 완성된 출력과 영수증이
  있을 때만 findings를 채택한다. Claude Code에서 백그라운드로 띄울 때는 Bash 도구의 `timeout`도
  `7200000`으로 준다. 도구 자체의 시간 한도에 닿으면 디스패처와
  벤더 CLI가 함께 죽어 영수증이 남지 않는다. Claude result JSON의 실제 model·token usage·cost는 영수증에 결속되고(필드 규칙은 위 정본 절), 빈/깨진 출력과, 출력 토큰이 가장 많은 모델이 요청 모델과 다른 출력은 자식이 0으로 끝났을 때 exit 4로 거부한다(자식이 실패하면 그 코드가 유지되고, 적은 출력만 낸 보조 모델이 섞인 것은 통과한다). 디스패처는 중립
  broker로서 동일 벤더 호출을 기계 차단하지 않으며, 리뷰 독립성 인정 여부는 호출자
  방법론(Madi 등)이 영수증을 대조해 판정한다. 호출자의 설정은 **두 경로**로 벤더 자식에게
  간다 — 라이프사이클 훅이 이벤트마다 맥락을 밀어넣는 경로와, 벤더 CLI가 스스로 읽어
  프롬프트에 붙이는 지시 문서(`AGENTS.md`·`CLAUDE.md`) 경로다. codex·claude는
  `--mode plan|review`에서 **둘 다 기본 차단**이라 리뷰어가 호출자의 진행 상태 대신 brief를
  본다(codex-cli 0.169.0, Claude Code 2.1.323, Grok 1.0.67 기준). `--host-hooks`/`--host-docs`로 한 축만 다시 열고(claude는 `--host-skills`와 함께일 때만) `--no-host-hooks`/`--no-host-docs`로
  `--mode`를 안 준 호출에서도 막으며, 영수증 행마다 `hostIsolation`을 남긴다(두 sink를 모두 설정했으면 두 영수증 모두) — **raw 실행 행은
  자식에게 실제로 넘긴 플래그·환경변수**(Codex 호출은 여기에 호출 단위 `-c approval_policy="never"`가 항상 들어가고, `app-server`는 `thread/start`에도 `approvalPolicy: "never"`를 보낸다. `~/.codex/config.toml`은 건드리지 않는다), portable 행은 dispatcher 소유 config 경로를 안정적인
  bundled label로 바꾸고 검증된 Claude 거부 규칙 목록도 라벨로 바꾸며, 유효한 dry-run 행은 **넘길 계획**, 영수증을 쓰는 그 밖의 spawn 전
  실패 행은 **빈 배열**로 적는다. 자식이 그것을 어떻게 집행했는지는 적지 않는다. **codex
  홈에 놓인 `AGENTS.md`는 문서 스위치로 걷히지 않는다.**
  `--mode`를 생략하고 실제 호스트·호출자 격리 축이 하나도 걸리지 않았을 때만(`--no-host-hooks`·`--no-host-docs` 미지정, Claude `--safe-mode`·개별 차단 축 없음, Devin bundled config 없음) stderr에 `[dispatch] 격리 없음` 한 줄과 raw·portable 영수증에 `isolationNotice: "격리 없음"`을 기록한다(벤더 인자를 조립하기 전에 끝난 호출(검증 거절·준비 실패)과 `--request-json` 호출에는 둘 다 없다).
  직접 `run()` 호출에서 `null`·빈 문자열·오타 등 비유효 `mode`를 넘기면 스폰 없이 `exit 2`(`invalid_mode`)로 거절한다(portable 영수증의 `requestedMode`는 `"invalid"`로 기록).
  `--host-skills`(claude 전용)는
  자식이 스킬·플러그인을 쓰게 하며, 이때 호출은 `--safe-mode` 없이 돌고 훅·MCP·
  CLAUDE.md는 각자의 스위치로 모든 mode에서 기본 차단된다. claude 리뷰어에게는 **git 이력을 읽고
  시험을 돌리도록 셸도 준다**. `--permission-mode bypassPermissions`에서 `git -C`, PowerShell
  변수·반복문과 `node --test`를 승인 대기 없이 실행한다. Write·Edit·Agent 도구는 없지만 셸은
  파일을 쓸 수 있으므로 직접 파괴 명령 밖의 쓰기는 brief에서 금지하고 사후 관측으로 센다. `--no-host-shell`은 Bash/PowerShell과 permission mode를
  제거하고 기본 `Read,Glob,Grep`만 남긴다. `--host-skills`도 켰다면 `Skill`은 남는다.
  `--host-mcp`는 `--host-skills`와 함께 호출자의 MCP 도구를 연다. plan/review에서 셸이 열려 있으면
  들어온 MCP 도구도 승인 없이 실행된다. MCP를 닫으려면 `--no-host-mcp`를 쓴다.
  이것은 **구성 격리이지 filesystem
  sandbox가 아니며** full-access와 공존한다.
  호스트 Claude 설정이 `bypassPermissions`를 막으면(`permissions.disableBypassPermissionsMode`, Claude Code 2.1.323 기준) 자식은
  그 설정의 `defaultMode`로 돌아 셸 명령이 거부되는데도 호출이 exit 0으로 끝날 수 있다.
  `bypassPermissions`를 요청한 모든 claude 호출(셸을 연
  plan/review, `--mode`를 생략한 호출)에서 디스패처는 자식이 시작 이벤트로 알린 실제 권한 모드를 요청과
  비교한다. 같으면 호출자에게 달라지는 것이 없고 `--out`도 결과 줄 한 줄 그대로다(단 `--mode`를 생략하고 `--host-skills --host-hooks --host-mcp --host-docs`로 모든 호스트 격리 축을 연 호출은 별도 `[dispatch] 격리 없음` 줄과 `isolationNotice` 필드가 붙는다). 다르거나 자식이
  모드를 알리지 않으면 exit 0 대신 7이며, stderr가 `permission mode differs`(다름, 요청·실제 모드)와
  `permission mode unconfirmed`(확인 못 함, 요청 모드만)를 구별해 적고 raw·portable 영수증에
  `permissionMode {requested, actual, status}`가 더해진다. 자식이 실패했거나 exit 4가 됐으면 그 exit를
  유지하고, 7은 변경 관측의 5·6보다 앞선다. `--no-host-shell`은 bypass를 요청하지 않아 이 확인을 받지
  않는다. `--host-skills`에서는 호스트 설정의 `permissions.deny`가 리뷰어 셸에도 적용되어 디스패처의
  직접 파괴 명령 거부 규칙과 합쳐지며, 호스트 설정이 막지 않는 한 그 규칙과 `bypassPermissions`는 기본
  갈래와 같게 동작한다. 부모 전용 `CLAUDECODE` marker는 child
  환경에서 제거해 의도한 nested 호출이 vendor CLI에서 다시 거부되지 않게 한다.
  파일 영수증 sink는 기본으로 꺼져 있으며, 설정하지 않으면 영수증 행을 쓰지 않는다.
  그래도 live plan/review 관측은 미커밋 내용의 임시 사본을 만들 수 있고, 보존본이 남으면 로그에 위치와 시각을 쓴다.

  text 호출에는 caller가 `--mode plan` 또는 `--mode review`를 명시할 수 있다. 두 mode는
  같은 실제 project cwd 전체를 유지한다. Claude는 plan/review identity를 receipt에 각각
  보존하고, native plan workflow 없이 기본 `Read,Glob,Grep,Bash,PowerShell`과
  `--permission-mode bypassPermissions`를 사용한다. 스킬·플러그인은 기본 제외되며 `--host-skills`가
  `Skill` 도구를 추가하고, `--no-host-shell`은 Bash/PowerShell과 permission mode를 제거한다.
  실행용 sandbox·별도 worktree·실행용 snapshot·축약 packet을 만들지 않는다.

  **mode가 실제로 얼마나 조이는지는 벤더마다 다르고, Codex에서는 아무것도 조이지 않는다.**
  Claude는 `--tools` allowlist에서 내장 Write·Edit를 빼되 셸은 기본으로 남기고, AGY는 native
  plan + 읽기 전용 입력 프로필을 사용한다. 그런데 Codex CLI에는 그 층이 없다 — 권한을 좁히는 수단이 샌드박스
  (`-s read-only`)뿐이고 이 프로젝트는 리뷰에 `-s read-only`를 쓰지 않는다(이미지 생성에만 `-s workspace-write`를 붙인다). Codex의 `exec review`는
  리뷰 워크플로를 고르는 것이지 권한 수준이 아니다(`codex exec review --help`의 옵션도
  `--uncommitted`·`--base` 같은 대상 지정뿐이다). `--mode review`로 부른 Codex
  호출의 sandbox 값은 mode가 아니라
  `~/.codex/config.toml`에서 온다. Codex 리뷰의 쓰기는 brief로 금지하고 사후 관측으로 세니
  `--mode review`를 안전장치로 계산하지 말 것. Grok plan/review는 Codex보다 강하다 —
  `--permission-mode plan`과 닫힌 `--tools` allowlist. 도구 이름이 전부 틀리면
  fail-open이므로 `plan`이 바닥이다. Devin plan/review는 Claude 옆에 선다 — bundled PreToolUse
  hook이 쓰기 도구를 막고 이유를 자식에게 돌려주되 `exec`는 열어 두어 리뷰어가 git과 시험을
  직접 돌린다. 셸이 도는 이상 셸로 파일을 쓸 수 있으므로 brief로 금지하고 사후 관측으로 센다는
  자세는 Claude의 셸과 같다. `--mode`를 생략하면 기존 default 호출이며, Claude에서는 이것이 **full-access**
  호출이다 — 모든 기본 도구와 비대화형 실행을 caller가 준 실제 cwd에서 갖는다. 제한된 도구 구성은
  명시적 `--mode plan|review`에서만 생기며 Write·Edit는 없지만 git 셸은 기본으로 남으므로
  filesystem 읽기 전용은 아니다. 권한 분리는 오직 flag 조합으로만 이뤄진다.
  receipt에는
  `requestedMode`·`effectiveMode`·`inputProfile`이 기록된다. 명시 mode의 출력이 비면 exit
  4로 실패한다. AGY explicit plan/review는
  `agy-native-readonly/v1` 입력 profile을 자동 적용한다. 이 profile은 brief를 그대로 두고 native 읽기·목록·검색만 쓰라는 지시를 덧붙인다(지시일 뿐 디스패처가 도구 목록으로 강제하지는 않는다).
  AGY plan/review는 `--cwd` 안만 읽는다(agy 1.3.1 기준). 밖의 파일을 읽으려 하면 agy가 자동 거부하고 그 턴을
  출력 없이 끝낸다. `--err`를 주었고 stdout이 비었으며 timeout이 아니면, stderr 마지막 16KB에 agy의
  거부 문장(또는 auto-denied·denied permission 낱말)이 있을 때 디스패처가 거부된 도구를 적은(문장이 정확할 때만 도구 이름을 알 수 있고, 낱말만 맞으면 `tool`이 `null`이다)
  `agy permission denied` 줄을 내고 두 영수증에 `vendorDenial`을 남긴다(다른 문구는 탐지하지 못한다).
  exit 4는 agy가 0으로 끝났을 때이고, agy가 0이 아닌 코드로 끝나면 그 코드가 그대로다. 리뷰에 필요한 파일은 `--cwd`
  안에 두거나 brief에 싣는다.

  영수증끼리 토큰 사용량을 비교하는 식이 어느 행에 적용되고 왜 Claude·Grok·AGY·API provider 행에는 옮길 수 없는지는 `plugins/second-opinion/skills/second-opinion/SKILL.md`의 「영수증 필드와 버전 없는 모델 이름 규칙 (정본)」 절이 정한다.

## 요구사항

- **Claude Code** (스킬 실행 호스트)
- **Codex CLI** — Windows PowerShell: `powershell -ExecutionPolicy ByPass -c "irm https://chatgpt.com/codex/install.ps1 | iex"`(공식 standalone installer) 후 `codex login` (ChatGPT 계정 또는 API 키) (codex-cli 0.177.4 기준). 오디오·영상 검수(`--operation media-analyze --input <파일>` 또는 하위호환 `image-analyze`)는 구독 기반 `codex app-server --stdio`로 실행되며 카탈로그에 `audio` 입력 모달리티가 광고된 `--model`(예: `--model astra`) 명시가 필수다(정적 이미지만 있을 때는 기존 `codex exec -i` 유지). Codex CLI에는 네이티브 영상 디코더가 없으므로 영상 검수는 로컬 `ffprobe`/`ffmpeg`가 장면 전환 키프레임(최대 8장, 2장 미만 클립만 균등 간격 보충)과 64kbps 모노 MP3 오디오를 격리 임시 폴더에 추출해 주입하고 종료 시 삭제하는 **「키프레임과 추출 오디오로 본 검수」** 이며, 두 영수증의 `mediaInspection`과 stderr 요약에 그대로 기록된다(순수 오디오는 `"네이티브 오디오 직접 입력"`).
- **Antigravity CLI (`agy`)** — Windows PowerShell: `irm https://antigravity.google/cli/install.ps1 | iex`
  (macOS/Linux: `curl -fsSL https://antigravity.google/cli/install.sh | bash` /
  Windows CMD: `curl -fsSL https://antigravity.google/cli/install.cmd -o install.cmd && install.cmd && del install.cmd`) 후 Google 계정 로그인 (agy 1.5.11 기준).
  **v1.0.15 이상 필수** — 그보다 낮은 버전은 Windows 비-TTY에서 출력이 조용히 유실된다. 기본 모델 ID에
  `--effort`를 따로 주는 호출은 agy가 effort를 별도 축으로 받기 시작한 1.1.26 이상이 필요하다
- **Grok CLI** — Windows PowerShell: `irm https://x.ai/cli/install.ps1 | iex` 후
  `grok login` (SuperGrok OAuth). `--mode`를 생략하고 `--model`·`--out`·`--err`를 함께 주면 Windows(Git Bash)에서 `--operation image-generate`로 이미지 생성이 동작한다(`--aspect-ratio` 14종 `1:1`·`16:9`·`9:16`·`4:3`·`3:4`·`3:2`·`2:3`·`2:1`·`1:2`·`19.5:9`·`9:19.5`·`20:9`·`9:20`·`auto`, `--input` 참고 이미지 최대 3장 — 단일 `--input` 1장과 입력 비율과 다른 `--aspect-ratio`는 단일 편집이 입력 비율로 고정되므로 spawn 전 `exit 2`로 거절하고 입력 그림 2장 이상 또는 Codex/AGY 사용을 안내, `--image-out`, `--count 1..4` 내장 병렬 도구 호출 지원, `--background`는 `exit 2` 거절; 명시적 `--mode`와 `--operation image-analyze`·`media-analyze`는 거부). 호출 전 구독/과금 상태를 확인하고 `--image-out`을 지정하거나 산출 파일을 직접 확인한다.
- **Devin CLI** — Devin OAuth 로그인 후 `--vendor devin`으로 명시 호출한다. 텍스트만이며 Windows
  fallback은 `%LOCALAPPDATA%\devin\cli\bin\devin.exe`다(Devin CLI 3000.10.31 기준). Devin에는 `--effort`가 없으므로 원하는 모델 슬러그를 직접 지명한다.
  실제로 돈 모델이 영수증에 어떻게 남는지는 `plugins/second-opinion/skills/second-opinion/SKILL.md`의 「영수증 필드와 버전 없는 모델 이름 규칙 (정본)」 절이 정하고, 현재 목록은 `devin models list`로 확인한다.
- 각 CLI 벤더는 선택 설치이며, 설치·인증된 벤더만 독립적으로 동작한다.

### 지원 벤더와 모델

아래 표는 지원하는 모델 목록이며, 호출 가능 여부는 각 벤더 계정 권한을 따른다. Devin은 카탈로그 없이 `--vendor devin`과 원하는 모델 슬러그를 직접 지명한다(현재 목록은 `devin models list`로 조회). `--list-models`는 릴리스 스냅샷과 현재 로컬 실행 원천을 네트워크 호출 없이 구분해 보여 준다. Codex 실행 목록은 활성 `CODEX_HOME`에 따라 달라진다. 일반 자동 라우팅은 일치하지 않거나 모호하거나 필수 카탈로그가 없으면 호출 전에 거절하며, 일부 Gemini 이름은 별도 규칙을 따른다. 명시 벤더에는 목록 밖 이름도 전달할 수 있고 수용 여부는 해당 벤더 CLI가 정한다.

릴리스 관리자는 `node plugins/second-opinion/scripts/generate-release-models.mjs <catalog.json> <new-snapshot.json>`으로 새 스냅샷을 만들고 내보낸 모델 필드를 검토해 `plugins/second-opinion/scripts/release-models.json`을 교체한 뒤, 저장소 루트에서 `node plugins/second-opinion/scripts/render-release-models.mjs`를 실행한다. 생성기는 기존 출력 파일을 덮어쓰지 않는다. `--list-models`는 모든 원천이 사용 가능하면(Devin `direct-only` 포함) 0, 없음·빈 목록·손상·사용 불가는 1, 추가 인자는 2를 반환한다.

<!-- release-models:start -->
| 벤더 | 모델 ID | 선택 방식 |
|---|---|---|
| agy | `claude-opus-5-5-high` | catalog |
| agy | `claude-opus-5-5-low` | catalog |
| agy | `claude-opus-5-5-medium` | catalog |
| agy | `claude-sonnet-5-5-high` | catalog |
| agy | `claude-sonnet-5-5-low` | catalog |
| agy | `claude-sonnet-5-5-medium` | catalog |
| agy | `gemini-4-carbon-high` | catalog |
| agy | `gemini-4-carbon-low` | catalog |
| agy | `gemini-4-carbon-medium` | catalog |
| agy | `gemini-4-hydrogen-high` | catalog |
| agy | `gemini-4-hydrogen-low` | catalog |
| agy | `gemini-4-hydrogen-medium` | catalog |
| agy | `gemini-4-hydrogen-xhigh` | catalog |
| agy | `gemini-4-neon-high` | catalog |
| agy | `gemini-4-neon-low` | catalog |
| agy | `gemini-4-neon-medium` | catalog |
| agy | `gemini-4-neon-xhigh` | catalog |
| agy | `gemini-pro-orchestrator` | catalog |
| agy | `gemini-pro-orchestrator-argon` | catalog |
| agy | `gemini-pro-orchestrator-neon` | catalog |
| claude | `claude-fable-5` | catalog |
| claude | `claude-fable-5-1` | catalog |
| claude | `claude-fable-5-2` | catalog |
| claude | `claude-haiku-4-5-20251001` | catalog |
| claude | `claude-haiku-5-5` | catalog |
| claude | `claude-opus-4-6` | catalog |
| claude | `claude-opus-4-7` | catalog |
| claude | `claude-opus-4-8` | catalog |
| claude | `claude-opus-5` | catalog |
| claude | `claude-opus-5-5` | catalog |
| claude | `claude-sonnet-4-6` | catalog |
| claude | `claude-sonnet-5` | catalog |
| claude | `claude-sonnet-5-5` | catalog |
| codex | `codex-auto-review` | catalog |
| codex | `gpt-5.5` | catalog |
| codex | `gpt-5.6-luna` | catalog |
| codex | `gpt-5.6-sol` | catalog |
| codex | `gpt-5.6-terra` | catalog |
| codex | `gpt-6-astra` | catalog |
| codex | `gpt-6-luna` | catalog |
| codex | `gpt-6-sol` | catalog |
| codex | `gpt-6.1-sol` | catalog |
| codex | `gpt-6.1-terra` | catalog |
| codex | `gpt-6.2-astra` | catalog |
| codex | `gpt-6.2-sol` | catalog |
| codex | `gpt-6.3-astra` | catalog |
| grok | `grok-4.5` | catalog |
| grok | `grok-4.6` | catalog |
| grok | `grok-4.7` | catalog |
| grok | `grok-4.7-build-fast` | catalog |
<!-- release-models:end -->

### API provider (생성 경로 전용) — 선택

위 CLI 벤더는 각 CLI가 자체 로그인을 쓰므로 이 디스패처에 **키를 줄 필요가 없다**(Codex의 API 키 로그인은 CLI가 따로 관리한다). 아래 표의 키는 `--request-json`의
**API transport**에만 쓰인다 — HTTP provider 하나에 직접 붙는 경로다. 6종을 지원한다.

| provider | 키 변수 | 기본 base URL |
|---|---|---|
| OpenRouter | `OPENROUTER_API_KEY` | `https://openrouter.ai/api/v1` |
| NVIDIA NIM | `NVIDIA_NIM_API_KEY` | `https://integrate.api.nvidia.com/v1` |
| Gemini (AI Studio) | `GEMINI_API_KEY` | `https://generativelanguage.googleapis.com/v1beta` |
| Mistral | `MISTRAL_API_KEY` | `https://api.mistral.ai/v1` |
| GitHub Models | `GITHUB_MODELS_API_KEY` | `https://models.github.ai/inference` |
| Zhipu (Z.ai / GLM) | `ZHIPU_API_KEY` | `https://api.z.ai/api/paas/v4` |

provider마다 `<PROVIDER>_BASE_URL`도 받으며 모델은 항상 요청 JSON에서 온다. base URL
재정의는 **그 provider의 신뢰 HTTPS origin 안에서만** 허용되고, 벗어나면 요청이 나가기 전에
거부된다.

provider를 한 번 진단하려면
`{ "schema_version": 1, "providers": [{ "provider": "...", "model": "..." }], "env_file": "..." }`
JSON을 만들고 `node plugins/second-opinion/scripts/provider-probe.mjs --targets-json <파일>`을
실행한다. 나열한 provider마다 기존 `--request-json` 경로로 `max_completion_tokens` 64·재시도 0회 요청을 한 번
시도하고(호출할 수 없는 provider, 예를 들어 키가 없는 provider는 전송 없이 실패 행으로 나온다) provider·model·status·소요시간·`failureClass` 표를 출력한다. 결과를 캐시하거나 대체
모델을 고르지 않으며, 설정된 일반 영수증만 영구 증거로 남는다. `codex`·`grok` provider는 실제 CLI를 띄우며 사용량이 든다(`claude`·`agy`는 거절)(64 토큰 제한은 적용되지 않는다).

생성 경로에는 단독 진입점 `plugins/second-opinion/scripts/generation-dispatch.mjs --request-json <파일> --response-json <파일>`도 있다. `--dry-run`은 brief를 stdin으로 보내지 않는 호출(Grok, Devin, Codex 오디오·영상)에 `stdinMode: "none"`을 표시한다.

```bash
cp .env.local.sample .env.local   # 쓰는 provider만 채운다
```

**디스패처는 `.env.local`을 스스로 읽지 않는다.** 요청 JSON의 `env_file`로 경로를 넘기면
그때 읽는다. 디스패처는 키 **값**을 argv·영수증에 싣지 않으며, 어댑터는 변수
**이름**만 선언한다. 오류 문구와 `Retry-After`의 가림 방식과 그 한계는 `plugins/second-opinion/skills/second-opinion/SKILL.md`의 「호출 fast-path」 절에 있다. 호출자가 `lens_id`·경로 같은 자유 문자열에 직접 넣은 값까지 걸러 주지는 않는다. `.env.local`은 함께 배포되는 `.gitignore`가 추적에서 제외하고,
커밋되는 것은 `.sample` 템플릿뿐이다.

필요한 것만 채우면 된다. 키가 없는 provider를 지목하면 `auth-failed`/`user`로 실패하며,
**다른 provider로 넘어가지 않는다** — 설계상 폴백이 없다.

## 설치

### A. 플러그인으로 (권장)

```
/plugin marketplace add stepbyjason-lab/second-opinion
/plugin install second-opinion@second-opinion
```

이 슬래시 명령은 Claude Code 2.1.323 기준으로 확인했다.

### B. CLI (헤드리스/스크립트)

```bash
claude -p "/plugin marketplace add stepbyjason-lab/second-opinion"
claude plugin install second-opinion@second-opinion
```

이 명령은 Claude Code 2.1.323 기준으로 확인했다. `claude plugin install`은 `claude plugin --help` 목록에 나온다(Claude Code 2.1.323 기준). 대화형
`/plugin` 다이얼로그를 못 여는 환경에서 유용.

Claude 이외의 호스트에서는 그 호스트의 available-skills 카탈로그가 제공한 정확한 스킬
경로를 사용한다. root alias와 상대 경로를 그대로 결합하며, 캐시에서 marketplace/plugin
이름이 반복되는 것은 정상이다. 경로 단계를 합치거나 버전 디렉터리를 재구성하지 않는다.
Windows PowerShell 5.1에서는 `Test-Path -LiteralPath`로 정확한 경로를 확인한다.
`rg --files ... | rg '...$'`의 빈 결과만으로 스킬이 없다고 판정하면 안 된다.

### C. 수동 복사

```bash
git clone https://github.com/stepbyjason-lab/second-opinion
cp -r second-opinion/plugins/second-opinion/skills/second-opinion ~/.claude/skills/
```

이 복사는 스킬 폴더만 옮기므로 스킬이 부르는 `plugins/second-opinion/scripts/dispatch.mjs`와 정책 모듈은 따라오지 않는다. 디스패처까지 쓰려면 A·B처럼 플러그인으로 설치하거나 저장소의 `plugins/second-opinion/scripts/`를 직접 가리켜 호출한다.

## 사용 예

Madi에서 가장 자주 쓰는 리뷰는 대상·근거·수정 금지·영수증을 한 번에 명시하면 된다.

```
현재 변경을 Codex로 Madi 리뷰해줘. 현재 worktree를 점검해 P0~P3 findings를 파일/줄
근거와 번호 목록으로 보고하고, 파일은 수정하지 말고 실행 영수증도 돌려줘.
```

독립 2차 패스는 같은 brief와 대상을 유지한 채 다른 벤더를 지정하고, 두 영수증이 나온 뒤에만
findings를 대조해 달라고 요청한다.

linked Git worktree의 current diff를 Grok이나 Antigravity에 리뷰시킬 때는 brief에 변경 파일 목록과
unified diff 전문을 넣는다. Grok explicit review mode에는 셸이 없고 AGY는 셸·git을 쓰지 말라는 지시를 받으므로(디스패처가 강제하는 도구 목록은 아니다) `git diff`를 기대할 수 없다. `.git`, 부모 저장소,
임의 scratch 디렉터리를 뒤져 대상을 재구성하라고 시키지 않는다.

설치 후 아무 세션에서:

```
이 인증 로직, 코덱스로 한번 점검받고 싶어
```
```
방금 쓴 기획서 제미나이한테 검토시켜줘 — 논리 구멍 위주로
```
```
이 아키텍처 결정, 중요한 거니까 코덱스랑 안티그래비티 둘 다 의견 들어보고 대조해줘
```
```
이 부분 그록으로도 봐줘
```
```
이 부분 데빈으로 max effort로 리뷰해줘
```

## 데이터 경계 (중요)

**brief에 담은 내용은 통째로 외부 벤더(OpenAI/Google/Anthropic/xAI/Cognition, `--request-json`이면 요청의 `system`·`user`가 고른 provider로)에 전송된다.** `--dry-run`이나 벤더를 띄우기 전에 실패한 호출은 아무것도 보내지 않는다. AGY plan/review, 이미지 생성 옵션, Codex 영상 입력은 디스패처의 제어 텍스트를 brief에 덧붙인다(이미지 제어 텍스트에는 로컬 절대경로가 들어간다).
스킬은 시크릿·자격증명·원시 repo 덤프를 brief에 넣지 않도록 지시받지만,
최종 책임은 사용자에게 있다. 민감한 코드베이스에서는 발췌 범위를 직접 확인하라.

## 정직한 한계

- 벤더 CLI의 **로컬 인증 상태**를 그대로 쓴다 — 로그인이 만료되면 호출이 실패하고, 스킬은 그 사실을 그대로 보고한다(성공 위장 없음). 벤더를 **지명**했다면 설치/로그인 안내 후 재시도를 제안한다 — 조용히 다른 리뷰어로 대체하지 않는다(대체는 동의 시에만)
- 사용량은 각 벤더 구독의 quota를 소모한다
- 세션 이관·백그라운드 잡 관리 같은 무거운 기능은 없다 — 그건 [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc)(OpenAI 제공, Apache-2.0, codex-plugin-cc v1.0.6 기준)를 병행 설치하면 된다
- Windows(Git Bash)에서 Codex·AGY(나노바나나3)·Grok 이미지 생성, 오디오·영상 검수까지 시험했다.

### Codex 권한

Codex 텍스트 호출의 `sandbox_mode`는 디스패처가 정하지 않고 사용자의 `~/.codex/config.toml`에서 상속된다. 반면 `approval_policy`는 비대화형 호출이 승인 대기·거절로 멈추지 않도록 디스패처가 호출 단위로 `-c approval_policy="never"`(오디오·영상 `app-server`는 `thread/start`의 `approvalPolicy: "never"` 포함)를 주입해 고정하며 `~/.codex/config.toml`은 수정하지 않는다. 명시 CLI 옵션·프로필·앱 세션 정책에 따라 실제 호출은 달라질 수 있으므로 config 한 줄로 단정하지 않는다. 발주 전에 stderr 실행 헤더의 sandbox·approval 줄을 확인하고, 구현 루프 전에 작업 폴더에 짧게 파일을 써서 쓰기가 되는지 확인한다. `danger-full-access`는 파일 접근 제한을 푸는 설정이며 OS 관리자 권한과 다르다. 사용자 동의로만 켜며 디스패처나 설치가 묵시적으로 켜지 않는다. `~/.codex/config.toml`의 `sandbox_mode`(또는 `approval_policy`) 설정을 되돌릴 때는 새로 추가한 줄만 지우고, 이미 있던 값을 바꿨다면 원래 값으로 복원한다.

### 리뷰어 셸 안전

Claude `--mode plan|review`에서 셸을 열면 직접 실행하는 `git push/reset/clean/checkout/restore/switch/rm/commit/merge/rebase`, `git branch -d/-D/--delete`, 변경을 일으키는 `git stash`(인자 없음·옵션으로 시작하는 형태·push/save/pop/apply/drop/clear/branch), PowerShell `Remove-Item`과 `rm/del/ri/erase/rd/rmdir`, Bash `rm/rmdir`를 거부한다. `git stash`의 help·version 형태(`-h`·`--help`·`--version`)도 거부된다 — argv 여유를 지키려는 의도된 대가이며, 도움말은 `git help stash`로 본다. 위 명령이 `&` 호출이나 `;`·파이프로 이어진 조각 안에 있어도 거부하며 줄 전체가 실행되지 않는다(파이프 자체를 막는 것은 아니다). 거부된 명령은 `permission_denials`에 남고 다음 명령은 계속 실행된다. git 읽기(`diff/log/status/show/rev-parse/blame/ls-files`, 브랜치 목록, stash list/show, `git -C` 읽기), PowerShell 읽기·파이프, `node --test`·`node`·`node -e`, `Set-Content`·`Out-File`·리다이렉트·`New-Item`·`Copy-Item`·`Move-Item` 같은 파일 쓰기는 자식이 `bypassPermissions`를 따르는 동안 승인 없이 계속 실행된다(호스트 설정이 막으면 자식이 요청을 무시할 수 있다. 위 권한 모드 확인 참조). `cmd`/PowerShell/Node 중첩 호출, .NET 삭제, 변경 명령 앞의 `git -C`/`git -c`는 이 직접 규칙을 우회한다. 나머지는 브리프의 금지 지시와 아래 사후 관측이 맡는다. `--no-host-shell`은 셸과 permission mode를 제거한다.

모든 벤더의 `--mode plan|review` 실호출은 cwd Git 작업 트리의 시작과 끝을 비교한다. 생김·바뀜·지워짐·스테이징 상태와 HEAD·브랜치 변경을 센다. 호출 전부터 더러운 파일은 다시 바뀌었을 때만 세고, 이 호출 자신의 `--out`·`--err`와 영수증 파일, 무시 파일, 끝나기 전 원상 복구된 변경은 세지 않는다. 추적하지 않는 중첩 Git 저장소와 하위 모듈의 안쪽은 관측·복사하지 않는다. 커밋된 상태 그대로인 파일은 호출 전에 복사하지 않고, 바뀌거나 지워지면 호출 시작 시 커밋에서 Git이 되살린 내용을 보존한다. 줄바꿈·필터 변환 때문에 이 보존본은 호출 전 작업 트리 바이트와 다를 수 있다. 기존 미커밋 파일과 추적되지 않는 파일의 보존본은 호출 전 바이트 그대로다. 변경 관측은 호출 중 트리가 바뀌었다는 뜻이며 변경 주체를 가리지 않는다. 결과는 `unchanged`(변경 없음), `changed`(변경 관측), `unavailable`(Git 저장소 아님), `failed`(관측 실패·이유) 네 가지다. raw 영수증에는 경로·종류·HEAD/브랜치 전후·실패 이유와 바뀌거나 지워진 파일의 호출 전 내용 보존본 경로가 남는다. 호출 전 미커밋 내용도 보존되며, 관측 실패에서도 이미 떠 둔 보존본은 남긴다. 보존본이 남은 호출은 `~/.second-opinion/worktree-preservations.jsonl`에 그 위치와 시각을 쌓는다. 로그 쓰기 실패는 관측 경로를 지우지 않고 따로 알린다. 완료된 관측에서는 변경 관측으로 센 파일의 보존본만 남으며 자동 복원하지 않는다. portable 영수증에는 결과와 변경 경로 수만 남으며 경로·보존본·실패 이유는 없다. 변경 관측은 stderr 한 줄에 결과·개수와 HEAD·브랜치 변화를, 관측 실패는 결과·이유를 알린다. 자식이 성공해 원래 exit 0이었을 때 변경 관측은 exit 5, 관측 실패는 exit 6이다(기존 0·2·3·4·124와 다름. 실제 권한 모드가 다르거나 확인되지 않아 exit 7이 되면 7이 앞서고, 출력 검사 실패 exit 4는 그대로 유지된다). 자식 실패·타임아웃은 자식 exit을 유지하며, 관측 결과를 stderr에 알리고 설정된 각 영수증에 기록을 시도한다. `--out`은 그대로 보존된다. mode 생략과 `--dry-run`에는 관측 결과가 없다.

무시 파일, 추적하지 않는 중첩 Git 저장소·하위 모듈의 안쪽, cwd Git 저장소 밖 파일은 관측·보존하지 않아 이 기능으로 호출 전 내용을 되찾을 수 없다.

## 라이선스

[MIT](./LICENSE)
