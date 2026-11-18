# second-opinion

[English](./README.md) | **한국어**

Claude Code 안에서 **다른 벤더의 AI**(Codex/GPT, Antigravity/Gemini, Claude, Grok, Devin)를 일상어로 부려 쓰는
어댑터 스킬 — 점검·리뷰·의견부터 작업 오프로드, 이미지 생성까지.

**버전 0.9.27**

> "이 설계 코덱스로 점검받고 싶어" / "안티그래비티한테 물어봐" / "그록으로 봐줘" / "데빈으로 봐줘" / "교차 검증해줘"
> "코덱스한테 로고 시안 이미지 만들어달라고 해줘" / "클로드 사용량 아끼게 이 번역은 제미나이로"
> — 이렇게 말하면 발동한다. 슬래시 커맨드를 외울 필요가 없다.

쓰임 세 축: ① **의견** — 공유 맹점을 뚫는 교차 리뷰 (대표 용도이자 이름의 유래)
② **용량** — 원할 때 작업을 벤더 quota로 오프로드 (언제 돌릴지는 항상 사용자가 결정)
③ **능력** — 벤더 고유 기능. 이미지 생성은 Codex와 AGY에서 지원

## 왜

같은 벤더의 렌즈를 아무리 늘려도 그 벤더가 공유하는 맹점은 뚫리지 않는다.
Claude가 만든 것을 Claude가 검토하면 결함을 과소보고한다 — 벤더를 바꾸는 것이
렌즈를 늘리는 것과는 다른 축의 검증이다. 이 스킬은 그 축을 대화 한 줄로 연다.

## 무엇을 주나

### 통합 생성 API

소비 프로젝트는 `dispatch.mjs --request-json <파일> --response-json <파일>`로 호출할 수
있다. 요청은 `system`과 `user`를 별도 JSON 필드로 유지하고 요청 provider/model만
지정한다. 디스패처는 provider를 바꾸지 않고 같은 provider만 제한적으로 재시도한다.
`max_retries` 기본값은 5(허용 0~16), 백오프는 2초에서 2배씩 늘어 60초에서 멈추며
full jitter를 적용한다. `Retry-After`가 없으면 0부터 계획 백오프까지, 있으면 스케줄링 값을
최대 3600초로 제한해 하한으로 쓰고 계획값과 하한 중 큰 값을 상한으로 삼아 대기를 뽑는다.
수신한 헤더 원문은 제한하지 않고 그대로 기록한다.
`silence_timeout_seconds`는 payload 침묵 임계이며 기본값 600초, 허용 범위 1~3600초다.
transport heartbeat·SSE 주석·빈 `data:`·공백 payload는 재장전하지 않고, 그 밖의 비어 있지
않은 payload는 재장전한다. 기존 `connect_timeout_seconds`·`read_timeout_seconds`도 침묵
임계 별칭으로 계속 받으며 둘 다 오면 큰 값을 쓴다. `silence_timeout_seconds`가 있으면 그 값이
우선한다. `timeout_seconds`는 호출자가 보낼 때만 총 경과 마감이고, 없으면 호출자 총 경과
상한도 없다. 디스패처의 60분(3600초) 비용 상한은 유지하며 재시도 sleep은 비용 시계에서 뺀다.
JSON/SSE 파싱에 성공하고 텍스트가 문자열로 존재하지만 공백뿐인
응답만 벤더의 일시 실패로 재시도한다. 텍스트 필드 부재·비문자열(`content: null` 포함)과
malformed JSON/SSE는 영구 `invalid-response`로 둔다. Gemini provider는 응답 조각 중
`thought: true`가 붙은 조각(모델의 추론)을 답에서 빼며(비스트림·스트림 `text` 모두), 생각 조각만 온
응답은 빈 응답으로 보아 재시도한다. 벤더 간 라우팅과 예산은
호출자 소유라 `budget` 필드는 거부하고,
모든 API 시도에는 같은 `max_completion_tokens`를 보낸다. 응답은 요청한
`provider`/`model`, `model_reported`, 표준화된 `usage`, provider 원본 stop 신호,
`attempts`를 반환하며 `fallback_chain`은 없다. HTTP는 응답 model이 귀속을 증명하면
`usage: null`이어도 성공할 수 있다. usage가 유일한 귀속 채널인 subscription adapter는
usage가 없으면 계속 실패한다. HTTP 응답 model이 요청과 다르면 실패한다.
스트림은 채택된 시도의 chunk만 공개하고 공개 전 채택 버퍼를 16 MiB로 제한한다(기존 미완성
frame 8 MiB·전체 stream 64 MiB 가드도 유지). provider base override는 해당 provider의
신뢰된 HTTPS origin 안에서만 허용하고 redirect는 거부한다. response target은
request·provider env file·두 receipt sink와 겹칠 수 없고 원자적으로 교체된다. HTTP와 구독
생성 모두 설정된 raw·closed-portable 영수증을 기록한다.
HTTP 실패 response와 raw 영수증은 `retryAfter`를 `{ observed, value }`로 기록한다.
`value`는 수신한 `Retry-After` 원문이고, `observed: true`이면서 `value: null`이면 헤더가
없었으며, `observed: false`이면 응답 헤더를 관측하지 못했다는 뜻이다.

실패 어휘에서 payload 침묵 초과의 `failureActor`는 `vendor`, 호출자가
명시한 전체 마감 초과는 `caller`, 3600초 비용 상한 도달은 `dispatcher`다. 재시도 대기도
호출마다 달라진다.

`max_completion_tokens`가 너무 작으면 텍스트가 남지 않아 같은 provider 재시도를 소진할 수
있다. subscription 빈 출력의 재시도는 CLI 프로세스를 다시 띄우므로 최대 `1 + max_retries`회
(기본값이면 6회) spawn한다. 반복 CLI 호출 비용이 진단 가치보다 크면 `max_retries`를 낮춘다.

- **자연어 트리거** — "코덱스로 점검", "제미나이로 봐줘", "다른 AI 시각으로", "second opinion"
- **벤더 자동 제안** — 지정 안 하면 작업 성격으로 고른다: 코드 리뷰·기술 감사 → Codex /
  빠른 다각 점검·문서 검토·볼륨 호출 → Gemini / 중요 판단 → 둘 다 병렬 후 대조
- **gotcha 내장** — 아래 함정들을 스킬이 알아서 피한다

| 함정 | 스킬의 처리 |
|---|---|
| `agy -p "<텍스트>"`는 stdin을 안 닫으면 **무한 hang** + argv라 **30,000자 한계** | brief를 stdin으로 전달(`-p - < brief.txt`) — hang 없음, argv 한계 없음 |
| AGY 모델을 생략하거나 버전 없는 이름을 씀 | 디스패처는 `--vendor agy`의 모델 생략과 AGY로 해석된 `gemini`를 Gemini 4 Hydrogen으로 고정한다. 영수증 `model`은 전달한 ID이며 백엔드 확인과는 별개다. |
| subprocess·영수증 cwd가 temp여도 AGY가 이전 host project를 계속 사용할 수 있음 | 모든 AGY 호출에 요청 workspace를 `--add-dir`로 결속하고, 필요하면 `--expect-output`으로 hidden token 읽기를 검사 |
| Codex는 현재 정규 모델 slug를 요구 | `terra`·`sol`(지금 `gpt-6.1-terra`·`gpt-6.1-sol`) 같은 가족 이름이나 `sol@ultra`처럼 effort를 함께 준다. 디스패처가 live Codex cache에서 실제 slug로 해석하고 광고된 effort를 확인한다. 실제 값은 영수증 `model`에서 확인 |
| Codex 모델 캐시에 opencodex 프록시 항목도 들어 있음(`anthropic/…`·`xai/…`처럼 공급자 네임스페이스를 단 슬러그, 설명 「Routed via opencodex」). 그 프록시로는 라우팅하면 안 됨 | **opencodex 경유 항목으로는 어떤 이름도 해석·라우팅하지 않음** — 벤더를 박든 생략하든, 버전이 있든 없든. 슬러그의 `/`나 그 설명으로 알아보고 Codex 카탈로그에서 뺌. 이 항목만 가리키던 이름은 `--vendor codex`에서 쓴 그대로 나가고(`claude-opus-4-6`은 `claude-opus-4-6`, `pro`는 `pro`), 자동 라우팅에서는 Codex 후보가 아님. `--request-json` 경로의 Codex 이름 해석도 같은 카탈로그를 읽음 |
| 모델 버전이 빠르게 바뀌는데, 벤더는 버전 없는 이름을 거절함(codex `-m sol`, agy `--model gemini`, grok `-m grok` 모두 exit 1) | 버전 없는 이름은 `--vendor`를 박든 생략하든 카탈로그에서 그 계열의 최신 모델로 바꿈. `sol` → 최신 카탈로그 slug(`gpt-6.1-sol`), `terra` → 최신 카탈로그 slug(`gpt-6.1-terra`), `opus` → 최신 카탈로그 slug(`claude-opus-5-5`), AGY `gemini` → Gemini 4 Hydrogen 고정(`gemini-4-hydrogen`, 예외), `grok` → 최신 카탈로그 slug(`grok-4.7`). 버전은 이름에서 숫자로 읽는다(`3.10`이 `3.8`보다 높고, 8자리 날짜와 이름 끝의 `-0813` 같은 4자리 월일은 버전이 아니며, `-high`·`-fast` 같은 effort·속도 꼬리는 새 버전이 아님). 버전 없는 이름이 이미 카탈로그 모델 하나의 제 이름이면 다른 라인과 견주지 않고 그 모델로 감. 버전을 적은 이름은 다른 버전으로 바꾸지 않고, 후보가 없는 버전 없는 이름은 쓴 그대로 넘김. 영수증에는 `modelRequested`와 전달한 ID `model`이 따로 남으며 백엔드 확인은 별개 |
| `opus`·`fable`처럼 모델명만 알고 벤더는 모름 | cache-first Codex·AGY·Claude 메타데이터를 대조. 버전 없는 `opus`·`fable`(`claude-opus-5-5`·`claude-fable-5-2`)은 다른 벤더처럼 Claude의 최신 slug로 전달. 버전명은 고정 family 표가 아니라 현재 메타데이터에서 유도 |
| 같은 가족이 여러 벤더 카탈로그에 있을 수 있음 | 정확한 카탈로그 항목이 family/version 추론보다 우선한다. Claude를 고르려면 `--vendor claude --model opus`로 벤더를 고정하며 박힌 벤더는 바뀌지 않는다 |
| 박힌 `--vendor`라도 그 벤더가 게시하지 않는 이름이 그대로 넘어가면 안 됨 | 그 **한 벤더의 카탈로그로만** `--model`을 해석(`--vendor agy --model opus` → 최신 카탈로그 slug). 자동 라우팅과 같은 하루 한 번 갱신을 따른다. 버전 없는 이름은 후보가 여럿이어도 그 계열의 최신으로 바꾸고, 그 밖의 이름은 한 모델로 정해지지 않으면 호출자가 쓴 문자열을 그대로 넘겨 맞게 쓴 이름을 바꿔 부르지 않음 |
| 호출마다 공급자 카탈로그를 조회하면 시작·네트워크 시간이 낭비되고, 갱신하지 않으면 새 모델을 놓침 | 모델 메타데이터만 `~/.second-opinion/model-catalog-v1.json`에 캐시하고 하루 한 번 갱신. 나이는 디스패처 자신의 마지막 갱신부터 잰다. 24시간 안이면 갱신하지 않는다. 24시간을 넘었거나 지난 갱신에서 claude·agy·grok 중 한 벤더라도 조회에 실패했으면(설치되지 않은 벤더 CLI는 실패로 치지 않고, Codex는 매 호출 자기 로컬 캐시를 다시 읽으므로 이 재시도 대상이 아니다) `--vendor devin`을 뺀 호출(`--model`이 없어도)이 **호출과 떨어진 백그라운드 갱신**을 하나 띄우고 자기는 있는 카탈로그로 가며, 결과는 다음 호출부터 쓴다. 동시 호출도, 앞 갱신이 도는 중에 온 호출도 갱신을 하나만 띄운다. 조회가 오류로 끝나거나 0건인 벤더는 마지막 성공 목록을 쓰고, 다음 호출이 24시간을 기다리지 않고 다시 띄운다. 캐시 파일이 없을 때만 호출 안에서 갱신하며 자동 라우팅과 `--model`을 준 `--vendor claude\|agy\|grok`만 그렇다. `--vendor codex`와 `--model` 없는 호출은 기다리지 않고, `--vendor devin`은 카탈로그를 건드리지 않으며, `--request-json`은 매핑도 갱신도 하지 않는다. 이미 로컬인 Codex cache는 현재 `CODEX_HOME`에서 다시 읽음 |
| Windows에서 codex sandbox의 **파일 읽기 불능** | "파일 읽어봐" 대신 내용을 brief에 발췌 동봉 |
| 이미지 생성: agy는 **지정 저장 위치를 무시**(자기 scratch 폴더에 저장), codex는 **쓰기 샌드박스 필요** + Windows 복사 실패 가능 | 벤더별 실제 산출물 위치를 알고, 파일 존재를 직접 확인 후 원한 위치로 옮김 — 벤더의 "저장했다"를 성공으로 안 침 |
| "이상 없음"은 약한 신호(특히 Gemini의 false-negative 편향) | "문제를 못 찾음 ≠ 문제 없음" 명시 전달 |
| Grok `--tools`는 이름이 전부 틀리면 조용히 열린다. Grok은 Claude/Cursor 하네스 설정을 기본으로 읽는다 | plan/review는 `--permission-mode plan`을 바닥으로 쓰고 격리 env 13개 강제(Claude 6 + Cursor 6 + `GROK_CODEX_SESSIONS_ENABLED`). 프로젝트 루트 `CLAUDE.md`는 남을 수 있다 |
| AGY 추론 수준 선택 | 기본 선택에서 effort를 생략하면 `gemini-4-hydrogen-high`를 전달하고 이름으로 명시한 Gemini 4 모델(`argon`·`hydrogen`·`carbon`, `gemini-4-argon` 같은 기본 ID)도 이름에도 `--effort`에도 effort가 없으면 카탈로그와 상관없이 High 꼬리를 붙인다. `--effort xhigh`는 Hydrogen·Carbon의 정확한 XHigh 변형이 카탈로그에 있을 때만 해당 ID로 바꾼다. 접미사가 있는 ID에는 별도 effort를 붙이지 않는다. |
| Gemini 4는 세 모델: Argon(초기 프리미엄)·Hydrogen(후기 실속)·Carbon(후기 프리미엄) | 이름 없이 불리는 것은 Gemini 4 Hydrogen뿐이다. Argon·Carbon은 `argon`·`carbon`이나 정확한 ID(`gemini-4-argon`)를 적어야만 불리며, `gemini`만 쓰면 카탈로그에 둘이 있어도 그쪽으로 가지 않는다. 모델명 없는 Gemini 4(`gemini-4`·`Gemini 4`·`gemini-4-high`)는 exit 2로 거부하고, 메시지에 세 ID를 보인다. 이름에 Gemini 4나 Argon·Hydrogen·Carbon이 들어가면(자리와 상관없이) 허용 목록으로 판정한다. 이름을 소문자로 바꾸고 문자·숫자가 아닌 것을 모두 뺀 뒤, 「(선택) agy·antigravity 접두어 + (선택) gemini 또는 gemini 4 + Argon·Hydrogen·Carbon 중 하나 + (선택) effort 낱말 하나(low·medium·high, Hydrogen·Carbon은 xhigh까지)」 꼴이어야 받는다. 그 밖(`gemini4`·`gemini-4.0-hydrogen`·`hydrogen-max`)은 모두 거부한다. 4 없이 모델 이름만 쓴 꼴(`hydrogen`·`gemini-hydrogen`)도 그 Gemini 4 모델로 본다. Gemini 4 Carbon은 계정·카탈로그에 따라 없을 수 있고, 없으면 agy에서 실패한다. Orchestrator는 정식 ID `gemini-pro-orchestrator-g1-pro`로 부른다 — 표시 이름 「Orchestrator (Argon)」은 Argon이 들어 있어 거부된다. 이 규칙은 `--vendor agy`이거나 `--vendor`를 생략한 호출에만 적용되고, 다른 `--vendor`는 이 규칙으로 판정하지 않는다. |
| AGY는 effort 표기가 두 가지로 함께 쓰임: 꼬리 없는 기본 ID(`gemini-4-hydrogen`)+`--effort low\|medium\|high`, 또는 꼬리가 붙은 ID(`gemini-4-hydrogen-high`·`gemini-3.8-flash-medium`)에 `--effort` 없음 | 꼬리 ID에 `--effort`를 함께 주면 디스패처가 exit 2로 거절한다. 꼬리를 직접 붙이는 곳은 둘뿐: effort 없는 Gemini 4 기본 ID(`gemini`·모델 생략·이름으로 명시한 Argon·Hydrogen·Carbon)는 `-high`, `--effort xhigh`는 카탈로그의 `-xhigh` ID(Hydrogen·Carbon만, 이미 꼬리가 붙은 ID에 xhigh를 주면 exit 2) |
| AGY 계정 기본 모델은 바뀔 수 있음 | 디스패처는 AGY 모델을 생략하면 Gemini 4 Hydrogen High ID를 명시해 전달하므로 계정 기본값에 선택을 맡기지 않는다 |
| Grok 리뷰 예시가 reasoning effort를 빼면 벤더 기본값으로 조용히 실행됨 | 표준 리뷰 예시는 가성비 기준 `--effort medium`을 명시. dispatch가 그대로 전달하고 영수증의 `effortRequested`에 요청값을 남김 |
| 리뷰어에게 exact current diff 확인이나 스위트 실행을 시킴 | Claude plan/review에는 Bash/PowerShell과 `--permission-mode bypassPermissions`가 있어 리뷰어가 `git diff`와 `node --test`를 직접 돌리고, `--no-host-shell`로 셸을 제거할 수 있다. Devin plan/review는 `exec`를 열어 두어 같은 명령을 직접 돌린다. Grok·AGY explicit mode에는 git shell이 없으므로 linked-worktree 리뷰는 **변경 파일 목록과 unified diff 전문**을 brief에 넣고, 스위트 결과는 **호출자가 직접 재서 값으로** 준다 |
| Devin이 호출자 agent/editor 스킬과 MCP 설정을 가져옴 | 모든 Devin 호출에 `read_config_from` 여덟 축을 끈 bundled config를 전달. default는 전권, plan/review는 쓰기 도구를 막는 PreToolUse hook을 더해 거절 이유를 자식이 관측한 뒤 계속 실행하되 `exec`는 열어 둠 — 셸 쓰기는 brief로 금지하고 사후 관측으로 센다 |

가족 이름이 지금 풀리는 모델이다. 이 판을 낼 때 읽은 카탈로그 기준이며, 카탈로그가 바뀌면 결과도 바뀌므로 실제 값은 영수증 `model`로 확인한다.

| 벤더 | 입력 | 풀리는 모델 | effort |
|---|---|---|---|
| Codex | `sol` / `terra` / `luna` / `astra` | `gpt-6.1-sol` / `gpt-6.1-terra` / `gpt-6-luna` / `gpt-6-astra` | low·medium·high·xhigh·max (luna 외에는 ultra도) |
| Claude | `opus` / `sonnet` / `fable` / `haiku` | `claude-opus-5-5` / `claude-sonnet-5-5` / `claude-fable-5-2` / `claude-haiku-5-5` | low·medium·high·xhigh·max |
| Grok | `grok` | `grok-4.7` | `--effort`를 그대로 전달 |
| AGY | `gemini` 또는 모델 생략 | `gemini-4-hydrogen`(effort 생략 시 `gemini-4-hydrogen-high`) | low·medium·high, xhigh는 `gemini-4-hydrogen-xhigh`가 카탈로그에 있을 때 |
| Devin | `swe`(별칭) | `swe-2-high` | 슬러그 끝: `swe-2-high`·`swe-2-medium`·`swe-2-max` |

- **실행 영수증** — 벤더를 부른 뒤 관측한 것을 한 줄로 남긴다: 요청한 벤더·모델,
  알 수 있으면 실제 응답 backend, exit/timeout 상태, 거부된 대체가 있었으면 그 사실.
  **요청과 실행은 다르다** — 모델 라벨이 조용히 무시돼 계정 기본값으로 강등된 경우가
  여기서 드러난다.

  기계로 읽어야 하는 호출자는 `SECOND_OPINION_RECEIPT`에 파일 경로를 주면 된다.
  호출마다 JSON 한 줄이 append된다 — 벤더·작업·입력 `modelRequested`·정규화된
  `model`·effort·exit·소요시간, 그리고
  **프로세스가 실제로 떴는지** 여부. Codex 호출은 Codex 자신의 세션 로그에서 읽은
  실측 토큰(입력·캐시된 입력·출력·추론·총계·컨텍스트창·쿼터 소진율)도 함께 남는다.
  Devin 호출은 export 대화 기록에서 session ID와 스텝별 합계 prompt/completion/cache token을
  `vendorUsage`에 남긴다. 단일 프롬프트 크기가 아니라 전체 step 합계다.
  선택적 `--expect-output <ASCII token, 최대 1024자>`은 최대 12회 반복할 수 있다.
  `--expect-output-file <경로>`는 **같은 token을 파일에서 읽는다** — UTF-8 한 줄에 하나(BOM 허용,
  LF·CRLF 둘 다, 줄 앞뒤 공백은 벗기고 빈 줄은 무시하며 token이 하나도 없으면 거절). 생성기가 낸
  순서 있는 목록을 **반복 플래그로 옮겨 적지 않고 파일째 넘기기 위한 것**이다. 두 형태를 한 호출에
  함께 줄 수는 없다 — token 출처는 호출당 하나이며, 그래야 적혀 있던 순서와 사람이 친 순서가
  섞이지 않는다. token이 거절되면 **실제로 준 플래그 이름과 몇 번째 token이 무엇인지**를 함께 낸다.
  모든 token을 stdout에서
  literal 검사하며 하나라도 없으면 raw output을 보존한 채 exit 4, stderr에 빠진 token 이름 전부를
  낸다. `outputCheckStatus`는 기존 집계 호환값으로 남기고, raw·portable 영수증은 항상
  명령줄 순서의 `{ token, status }` `outputChecks`를 남긴다. output check가 없으면 빈 배열이 아닌
  `null`이다.
  이 기록에는 token 원문이 남으므로 두 영수증 sink를 벤더가 읽을 수 있는 `--cwd` 아래에 두거나 다음
  벤더 입력으로 재사용하지 않는다. 재출력이 output check를 거짓으로 만족시킬 수 있다.
  선택적 `--expect-total <n>`은 **전체 구획 수를 신고**한다(1~1000, 두 형태 중 어느 쪽으로든 기대 token을
  최소 하나 요구한다. **파일 줄 수로 자동 설정하지 않는다** — 그러면 전건 등록과 부분 등록이 항상 같아져
  이 값이 가르려던 구별 자체가 사라진다).
  판정에 쓰지 않고 영수증 `expectedTotal`에만 남기므로 exit code가 바뀌지 않는다. **읽는 법은 셋이다** —
  `null`이면 **미신고**라 부분 등록 여부를 알 수 없고, `outputChecks.length`와 **같으면 전건 등록**,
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
  raw CLI 행은 실측하고 자격증명을 가린 `argv`와 해석된 `executable`을 기록하며, 프로세스가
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
  평범한 오설정 방지이지 보안 경계가 아니다. 디스패처 자체의 exit 집합은 `0`·`2`·`3`·`4`·`124`(실패한 벤더 자식은 자기 코드, 예: `1`)이고,
  자식이 성공한 plan/review의 변경 관측·관측 실패에는 각각 `5`·`6`이, `bypassPermissions`를 요청한
  claude 호출의 실제 권한 모드가 다르거나 확인되지 않으면 `7`이 추가된다.
  `ts`는 타임스탬프일 뿐 상관 키가 아니다. 두 파일의 원자성·동일 행수·순서·행별 짝짓기를
  보증하지 않으며 한 dispatch가 항상 두 행을 만든다고 주장하지 않는다.
  `--vendor claude`도 같은 dispatcher를 사용한다. 기본 60분(3600초) 비용 상한은 일반 리뷰 마감이 아니다. 리뷰에
  300초 같은 짧은 `--timeout`을 절대 주지 않는다. 30분을 넘는 리뷰도 있다.
  오래 걸리는 호출은 백그라운드로 두어 job 생사와 `--err` 진행을 관찰한 뒤 완성된 출력과 영수증이
  있을 때만 findings를 채택한다. Claude Code에서 백그라운드로 띄울 때는 Bash 도구의 `timeout`도
  `7200000`으로 준다. 도구 자체의 시간 한도(Claude Code 2.1.288 전에는 기본 30분)에 닿으면 디스패처와
  벤더 CLI가 함께 죽어 영수증이 남지 않는다. Claude result JSON의 실제 model·token usage·cost를
  `vendorUsage`에 결속하고 빈/깨진/다른 모델 출력은 exit 4로 거부한다. 디스패처는 중립
  broker로서 동일 벤더 호출을 기계 차단하지 않으며, 리뷰 독립성 인정 여부는 호출자
  방법론(Madi 등)이 영수증을 대조해 판정한다. 호출자의 설정은 **두 경로**로 벤더 자식에게
  간다 — 라이프사이클 훅이 이벤트마다 맥락을 밀어넣는 경로와, 벤더 CLI가 스스로 읽어
  프롬프트에 붙이는 지시 문서(`AGENTS.md`·`CLAUDE.md`) 경로다. codex·claude는
  `--mode plan|review`에서 **둘 다 기본 차단**이라 리뷰어가 호출자의 진행 상태 대신 brief를
  본다. `--host-hooks`/`--host-docs`로 한 축만 다시 열고(claude는 `--host-skills`와 함께일 때만) `--no-host-hooks`/`--no-host-docs`로
  `--mode`를 안 준 호출에서도 막으며, 모든 호출이 `hostIsolation`을 두 영수증에 남긴다 — **raw 실행 행은
  자식에게 실제로 넘긴 플래그·환경변수**, portable 행은 dispatcher 소유 config 경로를 안정적인
  bundled label로 바꾸고 검증된 Claude 거부 규칙 목록도 라벨로 바꾸며, 유효한 dry-run 행은 **넘길 계획**, 그 밖의 spawn 전
  실패 행은 **빈 배열**로 적는다. 자식이 그것을 어떻게 집행했는지는 적지 않는다. **codex
  홈에 놓인 `AGENTS.md`는 문서 스위치로 걷히지 않는다.** `--host-skills`(claude 전용)는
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
  호스트 Claude 설정이 `bypassPermissions`를 막으면(`permissions.disableBypassPermissionsMode`) 자식은
  그 설정의 `defaultMode`로 돌아 셸 명령이 거부되는데도 호출이 exit 0으로 끝날 수 있다.
  `bypassPermissions`를 요청한 모든 claude 호출(셸을 연
  plan/review, `--mode`를 생략한 호출)에서 디스패처는 자식이 시작 이벤트로 알린 실제 권한 모드를 요청과
  비교한다. 같으면 호출자에게 달라지는 것이 없고 `--out`도 결과 줄 한 줄 그대로다. 다르거나 자식이
  모드를 알리지 않으면 exit 7이며, stderr가 `permission mode differs`(다름, 요청·실제 모드)와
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
  (`-s read-only`)뿐이고 이 프로젝트는 샌드박스를 쓰지 않는다. Codex의 `exec review`는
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
  `agy-native-readonly/v1` 입력 profile을 자동 적용한다. 따라서 평범한 brief에
  `git diff`가 있어도 headless shell 대신 native 읽기·목록·검색으로 처리한다.
  AGY plan/review는 `--cwd` 안만 읽는다. 밖의 파일을 읽으려 하면 agy가 자동 거부하고 그 턴을
  출력 없이 끝낸다. `--err`를 준 호출이면 디스패처가 거부된 도구를 적은 `agy permission denied`
  줄을 내고 두 영수증에 `vendorDenial`을 남긴다(exit는 4 그대로). 리뷰에 필요한 파일은 `--cwd`
  안에 두거나 brief에 싣는다.

  **CLI 영수증**으로 모델 비용을 비교한다면
  `(inputTokens - cachedInputTokens) + outputTokens`로 계산한다.
  `reasoningOutputTokens`를 따로 더하면 안 된다 — `outputTokens`에 이미 포함돼 있다.
  API provider는 캐시 입력 사용량을 보고하지 않는다(raw usage에는 `cachedInputTokens`가 없고
  portable shape에서는 `null`). 이 공식을 그대로 옮기면 캐시 입력을 이중차감할 수 있다.

## 요구사항

- **Claude Code** (스킬 실행 호스트)
- **Codex CLI** — `npm install -g @openai/codex` 후 `codex login` (ChatGPT 계정 또는 API 키)
- **Antigravity CLI (`agy`)** — Windows PowerShell: `irm https://antigravity.google/cli/install.ps1 | iex`
  (macOS/Linux: `curl -fsSL https://antigravity.google/cli/install.sh | bash` /
  Windows CMD: `curl -fsSL https://antigravity.google/cli/install.cmd -o install.cmd && install.cmd && del install.cmd`) 후 Google 계정 로그인.
  **v1.0.15 이상 필수** — 그보다 낮은 버전은 Windows 비-TTY에서 출력이 조용히 유실된다. 기본 모델 ID에
  `--effort`를 따로 주는 호출은 agy가 effort를 별도 축으로 받기 시작한 1.1.26 이상이 필요하다
- **Grok CLI** — Windows PowerShell: `irm https://x.ai/cli/install.ps1 | iex` 후
  `grok login` (SuperGrok OAuth). 텍스트만. 이미지 과업은 거부한다.
- **Devin CLI** — Devin OAuth 로그인 후 `--vendor devin`으로 명시 호출한다. 텍스트만이며 Windows
  fallback은 `%LOCALAPPDATA%\devin\cli\bin\devin.exe`다. Devin에는 `--effort`가 없어 effort를 슬러그로
  고른다 — SWE-2는 `swe-2-high`·`swe-2-medium`·`swe-2-max`(Free, 262K)이고 별칭 `swe`는 SWE-2 High로
  돈다. 실제로 돈 모델은 영수증 `vendorUsage.actualModels`, 현재 목록은 `devin models list`로 확인한다.
- 각 CLI 벤더는 선택 설치이며, 설치·인증된 벤더만 독립적으로 동작한다.

### API provider (생성 경로 전용) — 선택

위 CLI 벤더는 각 CLI가 자체 인증을 쓰므로 **키가 필요 없다.** 키는 `--request-json`의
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
실행한다. 나열한 provider마다 기존 `--request-json` 경로로 64-token·재시도 0회 요청을 한 번
보내고 provider·model·status·소요시간·`failureClass` 표를 출력한다. 결과를 캐시하거나 대체
모델을 고르지 않으며, 설정된 일반 영수증만 영구 증거로 남는다.

```bash
cp .env.local.sample .env.local   # 쓰는 provider만 채운다
```

**디스패처는 `.env.local`을 스스로 읽지 않는다.** 요청 JSON의 `env_file`로 경로를 넘기면
그때 읽는다. 키 **값**은 argv·영수증·로그·에러·문서 어디에도 실리지 않으며, 어댑터는 변수
**이름**만 선언한다. `.env.local`은 함께 배포되는 `.gitignore`가 추적에서 제외하고,
커밋되는 것은 `.sample` 템플릿뿐이다.

필요한 것만 채우면 된다. 키가 없는 provider를 지목하면 `auth-failed`/`user`로 실패하며,
**다른 provider로 넘어가지 않는다** — 설계상 폴백이 없다.

## 설치

### A. 플러그인으로 (권장)

```
/plugin marketplace add stepbyjason-lab/second-opinion
/plugin install second-opinion@second-opinion
```

### B. CLI (헤드리스/스크립트)

```bash
claude -p "/plugin marketplace add stepbyjason-lab/second-opinion"
claude plugin install second-opinion@second-opinion
```

`claude plugin install`은 `--help`에 안 나오지만 동작한다. 대화형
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

## 사용 예

Madi에서 가장 자주 쓰는 리뷰는 대상·근거·수정 금지·영수증을 한 번에 명시하면 된다.

```
현재 변경을 Codex로 Madi 리뷰해줘. 현재 worktree를 점검해 P0~P3 findings를 파일/줄
근거와 번호 목록으로 보고하고, 파일은 수정하지 말고 실행 영수증도 돌려줘.
```

독립 2차 패스는 같은 brief와 대상을 유지한 채 다른 벤더를 지정하고, 두 영수증이 나온 뒤에만
findings를 대조해 달라고 요청한다.

linked Git worktree의 current diff를 Grok이나 Antigravity에 리뷰시킬 때는 brief에 변경 파일 목록과
unified diff 전문을 넣는다. 이 explicit review mode에는 `git diff`가 없으므로 `.git`, 부모 저장소,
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
이 부분 swe-2-max 데빈으로 리뷰해줘
```

## 데이터 경계 (중요)

**brief에 담은 내용은 통째로 외부 벤더(OpenAI/Google/xAI/Cognition)에 전송된다.**
스킬은 시크릿·자격증명·원시 repo 덤프를 brief에 넣지 않도록 지시받지만,
최종 책임은 사용자에게 있다. 민감한 코드베이스에서는 발췌 범위를 직접 확인하라.

## 정직한 한계

- 벤더 CLI의 **로컬 인증 상태**를 그대로 쓴다 — 로그인이 만료되면 호출이 실패하고, 스킬은 그 사실을 그대로 보고한다(성공 위장 없음). 벤더를 **지명**했다면 설치/로그인 안내 후 재시도를 제안한다 — 조용히 다른 리뷰어로 대체하지 않는다(대체는 동의 시에만)
- 사용량은 각 벤더 구독의 quota를 소모한다
- 세션 이관·백그라운드 잡 관리 같은 무거운 기능은 없다 — 그건 [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc)(공식, Apache-2.0)를 병행 설치하면 된다. 이 스킬과 배타적이지 않다
- Windows(Git Bash)에서 동작한다(이미지 생성 포함). macOS/Linux는 동일 명령 구조지만 아직 실측하지 않았다

### Codex 권한

Codex 텍스트 호출의 sandbox와 approval은 디스패처가 정하지 않고 사용자의 `~/.codex/config.toml`의 `sandbox_mode`·`approval_policy`에서 상속된다. 명시 CLI 옵션·프로필·앱 세션 정책에 따라 실제 호출은 달라질 수 있으므로 config 한 줄로 단정하지 않는다. 발주 전에 stderr 실행 헤더의 sandbox·approval 줄을 확인하고, 구현 루프 전에 작업 폴더에 짧게 파일을 써서 쓰기가 되는지 확인한다. `danger-full-access`는 파일 접근 제한을 푸는 설정이며 OS 관리자 권한과 다르다. 사용자 동의로만 켜며 디스패처나 설치가 묵시적으로 켜지 않는다. 이 설정을 되돌리려면 추가한 `sandbox_mode`·`approval_policy` 두 줄만 지운다.

### 리뷰어 셸 안전

Claude `--mode plan|review`에서 셸을 열면 직접 실행하는 `git push/reset/clean/checkout/restore/switch/rm/commit/merge/rebase`, `git branch -d/-D/--delete`, 변경을 일으키는 `git stash`(인자 없음·옵션으로 시작하는 형태·push/save/pop/apply/drop/clear/branch), PowerShell `Remove-Item`과 `rm/del/ri/erase/rd/rmdir`, Bash `rm/rmdir`를 거부한다. `git stash`의 help·version 형태(`-h`·`--help`·`--version`)도 거부된다 — argv 여유를 지키려는 의도된 대가이며, 도움말은 `git help stash`로 본다. `&` 호출과 `;`·파이프로 이어진 조각도 거부하며 줄 전체가 실행되지 않는다. 거부된 명령은 `permission_denials`에 남고 다음 명령은 계속 실행된다. git 읽기(`diff/log/status/show/rev-parse/blame/ls-files`, 브랜치 목록, stash list/show, `git -C` 읽기), PowerShell 읽기·파이프, `node --test`·`node`·`node -e`, `Set-Content`·`Out-File`·리다이렉트·`New-Item`·`Copy-Item`·`Move-Item` 같은 파일 쓰기는 승인 없이 계속 실행된다. `cmd`/PowerShell/Node 중첩 호출, .NET 삭제, 변경 명령 앞의 `git -C`/`git -c`는 이 직접 규칙을 우회한다. 나머지는 브리프의 금지 지시와 아래 사후 관측이 맡는다. `--no-host-shell`은 셸과 permission mode를 제거한다.

모든 벤더의 `--mode plan|review` 실호출은 cwd Git 작업 트리의 시작과 끝을 비교한다. 생김·바뀜·지워짐·스테이징 상태와 HEAD·브랜치 변경을 센다. 호출 전부터 더러운 파일은 다시 바뀌었을 때만 세고, 이 호출 자신의 `--out`·`--err`와 영수증 파일, 무시 파일, 끝나기 전 원상 복구된 변경은 세지 않는다. 추적하지 않는 중첩 Git 저장소와 하위 모듈의 안쪽은 관측·복사하지 않는다. 커밋된 상태 그대로인 파일은 호출 전에 복사하지 않고, 바뀌거나 지워지면 호출 시작 시 커밋에서 Git이 되살린 내용을 보존한다. 줄바꿈·필터 변환 때문에 이 보존본은 호출 전 작업 트리 바이트와 다를 수 있다. 기존 미커밋 파일과 추적되지 않는 파일의 보존본은 호출 전 바이트 그대로다. 변경 관측은 호출 중 트리가 바뀌었다는 뜻이며 변경 주체를 가리지 않는다. 결과는 `unchanged`(변경 없음), `changed`(변경 관측), `unavailable`(Git 저장소 아님), `failed`(관측 실패·이유) 네 가지다. raw 영수증에는 경로·종류·HEAD/브랜치 전후·실패 이유와 바뀌거나 지워진 파일의 호출 전 내용 보존본 경로가 남는다. 호출 전 미커밋 내용도 보존되며, 관측 실패에서도 이미 떠 둔 보존본은 남긴다. 보존본이 남은 호출은 `~/.second-opinion/worktree-preservations.jsonl`에 그 위치와 시각을 쌓는다. 로그 쓰기 실패는 관측 경로를 지우지 않고 따로 알린다. 완료된 관측에서는 변경 관측으로 센 파일의 보존본만 남으며 자동 복원하지 않는다. portable 영수증에는 결과와 변경 경로 수만 남으며 경로·보존본·실패 이유는 없다. 변경 관측은 stderr 한 줄에 결과·개수와 HEAD·브랜치 변화를, 관측 실패는 결과·이유를 알린다. 자식 성공이면 변경 관측은 exit 5, 관측 실패는 exit 6이다(기존 0·2·3·4·124와 다름. 실제 권한 모드가 다르거나 확인되지 않아 exit 7이 되면 7이 앞선다). 자식 실패·타임아웃은 자식 exit을 유지하면서 영수증·stderr에 관측 결과를 남긴다. `--out`은 그대로 보존된다. mode 생략과 `--dry-run`에는 관측 결과가 없다.

무시 파일, 추적하지 않는 중첩 Git 저장소·하위 모듈의 안쪽, cwd Git 저장소 밖 파일은 관측·보존하지 않아 이 기능으로 호출 전 내용을 되찾을 수 없다.

## 라이선스

[MIT](./LICENSE)
