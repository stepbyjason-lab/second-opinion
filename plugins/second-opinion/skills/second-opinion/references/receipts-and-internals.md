# 영수증·재시도·격리·함정 처리 배경 참고

이 문서는 `README.md`·`README.ko.md`를 설명서로 가볍게 유지하려고 옮겨 둔 배경 설명이다.
호출 규칙(플래그·기본값·조합 제한·종료 코드 표)은 `node plugins/second-opinion/scripts/dispatch.mjs --help`가 정본이고,
영수증의 `vendorUsage`·`vendorUsageStatus`·`actualModels`·`cachedInputTokens` 비교 식·`retryAfter`·`isolationNotice`·`imageEnhance`·모델 이름 계약은 [../SKILL.md](../SKILL.md)의 「영수증 필드와 버전 없는 모델 이름 규칙 (정본)」 절이 정본이다.

---

## 1. 통합 생성 API 배경과 재시도 규칙

소비 프로젝트는 `dispatch.mjs --request-json <파일> --response-json <파일>`(또는 단독 진입점 `plugins/second-opinion/scripts/generation-dispatch.mjs`)로 텍스트 생성을 요청한다. 요청 스키마 v1은 `schema_version: 1`·`operation: "generate"`·`provider`·`model`·`user`가 필수이고 `system`은 선택이다. `model`에 정확한 전체 모델 ID(`gemini-helium`·`gemini-4-helium`·`gemini-3.8-flash` 등)를 주면 목록 조회 0회로 원문 그대로 보내고, 순수 영문자 계열 이름(`helium`·`hydrogen`·`flash` 등)을 주면 CLI와 같은 `core/resolve.mjs` `latestBareModel` 엔진(최단 본 모델·effort 미분리 시 변형 꼬리 없는 본 모델 우선으로 `image`·`tts`·`lite`·`mini`·`fast`·`luna`의 `pro` 같은 다른 종류가 덮지 못하게 하고, 출시 단계 꼬리 `preview`·`exp`·`experimental`·`beta`·`alpha`·`rc`는 같은 종류로 버전 비교 후 동률이면 정식판 우선, 후보 계열이 둘 이상이면 provider 선언 접두사(`gemini`는 `gemini-`)로 먼저 좁히고 그래도 서로 다른 종류만 남거나 단계 꼬리끼리 동률이면 모호로 원문 유지)으로 해당 HTTP provider의 `/models` 목록을 동적 조회해 최신 ID로 바꾼다. `claude`·`agy` provider는 `--request-json`에서 지원하지 않으므로 시작 전에 거절한다(`--vendor claude`·`--vendor agy` 일반 호출을 쓴다).

- **동적 모델 목록 탐색·캐시·폴백**: `gemini`는 `GET ${baseUrl}/models?pageSize=200`(최대 10페이지 `nextPageToken`, `x-goog-api-key` 헤더, `supportedGenerationMethods`에 `"generateContent"` 포함 항목만 추출, `models/` 접두사 제거), OpenAI 호환 4종(`openrouter`·`nvidia_nim`·`mistral`·`zhipu`)은 `GET ${baseUrl}/models`(`Authorization: Bearer` 헤더, `data[].id` 추출)을 호출한다(`redirect: "error"`, 페이지당 타임아웃 10초·남은 시간 상한 반영, 본문 상한 4 MiB). 라이브 성공 시 `~/.second-opinion/api-model-catalog-v1.json`(`schemaVersion: 1`, `${provider}@${baseUrl}` 키, `{ checkedAt, models }`, 비밀값 미저장, 원자적 tmp+rename, fail-open)을 갱신하고, 실패·빈 목록 시 마지막 정상 캐시로 폴백(stderr 1줄 경고)하며, 캐시 부재·미일치·여전히 모호 시 입력 이름을 원문 그대로 통과시킨다(stderr 1줄 경고, 타 provider·유료 경로 자동 전환 없음). 테스트가 `deps.fetch`만 단독 주입하면(`apiCatalogCachePath` 미지정) 디스크 캐시를 읽거나 쓰지 않는다.
- **분리와 무폴백**: `system`과 `user`는 별도 JSON 필드로 유지한다(구독 CLI에는 한 brief로 태그해 직렬화해 넘긴다). 벤더 간 라우팅과 예산은 호출자 소유라 `budget` 필드를 거부하며, 디스패처는 provider를 바꾸지 않고 같은 provider만 제한적으로 재시도한다. 응답에는 요청한 `provider`/`requested_model`, 해석된 `model`, `reported_model`, `model_reported`, 표준화된 `usage`, provider 원본 stop 신호, `attempts`가 담기고 `fallback_chain`은 없다.
- **재시도·백오프 산식**: `max_retries` 기본값은 5(허용 0~16)다. 백오프는 2초에서 시작해 2배씩 늘고 60초에서 멈추며 full jitter를 적용한다.
  - `Retry-After`가 없으면 대기 시간은 `[0, 계획 백오프]`에서 뽑는다.
  - `Retry-After`가 있으면 스케줄링 값을 최대 3600초로 제한해 하한으로 두고, `[하한, max(계획 백오프, 하한)]`에서 뽑는다.
  - 재시도 대기는 호출마다 의도적으로 달라진다. HTTP 실패로 끝난 호출의 응답과 raw 영수증은 마지막 시도의 `retryAfter`를 남긴다(재시도 끝에 성공하면 남기지 않는다). 읽는 법은 `SKILL.md` 정본 절을 본다.
- **침묵 임계와 전체 마감**: `silence_timeout_seconds`는 payload 침묵 임계이며 기본 600초(허용 1~3600초)다.
  - SSE 스트림에서는 transport heartbeat(`heartbeat`·`ping`·`keepalive`), 주석, 빈 `data:`, `[DONE]`, 공백 payload는 시계를 재장전하지 않고, 파싱되는 비어 있지 않은 JSON payload만 재장전한다(파싱 실패 시 호출 실패).
  - 비스트림 HTTP 본문은 공백이 아닌 바이트가 오면 재장전한다.
  - 기존 `connect_timeout_seconds`·`read_timeout_seconds`도 침묵 임계 별칭으로 받으며 둘 다 있으면 큰 값을 쓰고, `silence_timeout_seconds`가 있으면 그 값이 우선한다.
  - `timeout_seconds`는 호출자가 보낼 때만 적용하는 총 경과 마감이고 생략하면 호출자 총 경과 상한은 없다. 디스패처의 60분(3600초) 비용 백스톱은 유지하되 재시도 sleep은 비용 시계에서 뺀다.
  - 실패 어휘에서 payload 침묵 초과의 `failureActor`는 `vendor`, 호출자가 명시한 전체 마감 초과는 `caller`, 3600초 비용 상한 도달은 `dispatcher`다.
- **응답 분류와 재시도 대상**: JSON/SSE 파싱에 성공한 응답 가운데 텍스트가 문자열로 존재하지만 공백뿐인 응답만 일시 실패로 재시도한다(HTTP 429·5xx, 네트워크 오류, 연결·읽기 timeout도 재시도).
  - HTTP `402`와 Gemini 이외 provider의 잔액·크레딧 부족 `429`(Zhipu 코드 `1113` provider 훅 및 `"exceeded your current quota"` 등 에러 본문 앞 16 KiB의 잔액 부족 문구)는 `code: "billing_required"`·`failureClass: "auth-failed"`·`failureActor: "user"`·`retryable: false`로 분류해 재시도 없이 즉시 중단한다. `gemini` provider의 HTTP `429`는 `quotaId`·`quotaMetric`·`description`·`error.message`(비-JSON·잘린 본문은 원문 fallback)의 quota 종류에 따라 모두 `rate_limited`(`failureClass: "rate-limited"`, `failureActor: "vendor"`)로 분류하며, 하루 한도(RPD)는 `retryable: false`(같은 모델 재시도 안 함), 분당 한도(RPM)와 미상 `429`는 `retryable: true`(기존 백오프·`Retry-After` 유지)다. 에러 본문 원문은 `message`·`remedy`·stderr·영수증 어디에도 싣지 않는다.
  - 텍스트 필드 부재·비문자열(`content: null` 포함)과 malformed JSON/SSE는 영구 `invalid-response`다. 다만 Gemini 응답 조각의 `text`가 문자열이 아니면 빈 문자열로 치고, 스트림에서 텍스트가 이미 도착한 뒤의 비문자열 조각은 건너뛴다. Gemini의 `thought: true` 조각(모델 추론)은 비스트림·스트림 답에서 모두 빼며, 생각 조각만 온 응답은 빈 응답으로 보고 재시도한다.
- **귀속·토큰 상한·보안 경계**:
  - 모든 API 시도에는 같은 `max_completion_tokens`를 보낸다. 너무 작으면 HTTP 전송에서는 텍스트가 남지 않아 재시도를 소진할 수 있다. 구독(CLI) provider는 이 값을 기록만 하고 CLI에는 적용하지 않는다.
  - HTTP 응답은 모델 귀속이 증명되면 `usage: null`이어도 성공할 수 있고, 앞뒤 공백을 자른 응답 model이 해석된 요청 model과 정확히 같아야 한다. 유일한 예외로 `gemini` provider에서 `gemini-4-helium` 요청(또는 `helium` → `gemini-4-helium` 해석)에 보고된 `gemini-helium` 단일 exact-pair만 허용하며(REST API가 같은 모델에 반환하는 이름), 역방향(`gemini-helium` → `gemini-4-helium`)·접두/부분문자열·타 모델·타 provider·`null` 불일치는 모두 `model_mismatch`(`exit=4`)로 거절한다. API 응답 JSON(성공·실패)은 `requested_model`(입력)·`model`(해석)·`reported_model`(보고 또는 `null`)을 남기고, 모든 raw·portable 영수증(CLI·API)은 `modelRequested`(입력)·`model`(해석)·`reportedModel`(보고 문자열 또는 `null`) 세 이름을 모두 기록한다(API는 호환 `requestedModel`도 유지, `sanitizedFailure`가 `resolvedModel`·`reportedModel` 비밀값 가림, `modelReported: "observed"|"none"` enum 불변). 구독 어댑터는 usage가 유일한 귀속 채널이라 usage가 없으면 계속 실패한다.
  - 구독 빈 출력 재시도는 CLI 프로세스를 다시 띄워 최대 `1 + max_retries`회(기본 6회) spawn한다. 반복 CLI 호출 비용이 진단 가치보다 크면 `max_retries`를 낮춘다.
  - 스트림은 채택된 시도의 chunk만 공개하며 채택 전 16 MiB, 미완성 frame 8 MiB, 전체 stream 64 MiB 가드를 둔다.
  - Provider base URL 재정의는 그 provider의 신뢰된 HTTPS origin 안에서만 허용하고 redirect는 거부한다. `--response-json` 대상은 request·env file·두 receipt sink와 겹칠 수 없고 원자적으로 교체된다.
  - HTTP와 구독 생성 모두 설정된 raw·closed-portable 영수증 기록을 시도한다(쓰기 I/O 실패는 fail-open이라 행이 없을 수 있다).

### API provider(선택)와 진단 도구

CLI 벤더는 각 CLI가 자체 로그인을 쓰므로 이 디스패처에 키를 넘길 필요가 없다. 아래 5종 키는 `--request-json`의 API transport에서만 쓴다.

| provider | 키 변수 | 기본 base URL |
|---|---|---|
| OpenRouter | `OPENROUTER_API_KEY` | `https://openrouter.ai/api/v1` |
| NVIDIA NIM | `NVIDIA_NIM_API_KEY` | `https://integrate.api.nvidia.com/v1` |
| Gemini (AI Studio) | `GEMINI_API_KEY` | `https://generativelanguage.googleapis.com/v1beta` |
| Mistral | `MISTRAL_API_KEY` | `https://api.mistral.ai/v1` |
| Zhipu (Z.ai / GLM) | `ZHIPU_API_KEY` | `https://api.z.ai/api/paas/v4` |

각 provider는 `<PROVIDER>_BASE_URL`을 함께 받는다. `.env.local.sample`을 `.env.local`로 복사해 쓰는 provider만 채우고(함께 배포되는 `.gitignore`가 `.env.local` 추적을 막는다), 요청 JSON의 `env_file`로 경로를 넘긴다. **디스패처는 `.env.local`을 스스로 읽지 않는다.** 키 값은 argv·영수증에 싣지 않고 어댑터는 변수 이름만 선언한다. 다만 호출자가 `lens_id`·경로 같은 자유 문자열에 직접 넣은 값까지 걸러 주지는 않는다. 키가 없는 provider를 지정하면 `auth-failed`/`user`로 실패하며 다른 provider로 넘어가지 않는다.

일회성 provider 진단은 `{ "schema_version": 1, "providers": [{ "provider": "...", "model": "..." }], "env_file": "..." }` JSON을 준비해 `node plugins/second-opinion/scripts/provider-probe.mjs --targets-json <파일>`로 돌린다. 나열한 provider마다 `max_completion_tokens` 64·재시도 0회 요청을 기존 `--request-json` 경로로 보내고 status·소요시간·`failureClass` 표를 출력한다. 결과를 캐시하거나 대체 모델을 고르지 않으며, 설정된 일반 영수증만 영구 증거로 남는다. `codex`·`grok`은 실제 CLI를 띄워 사용량이 들고 64토큰 상한도 적용되지 않는다(`claude`·`agy`는 거절).

---

## 2. 실행 영수증과 종료 코드 배경

요청한 모델과 실제로 돈 모델은 다르다. `modelReported`(`"observed"|"none"`)는 채택된 응답·사용량 귀속에서 모델 보고가 관측되었는지 여부이고, `reportedModel`은 단일 보고 모델 문자열(또는 `null`)을 남긴다(API `model_mismatch` 실패 행에서는 `modelReported: "none"`이어도 거절된 보고 모델 문자열이 진단용으로 `reportedModel`에 기록되고, CLI 복수 `actualModels` 행에서는 `modelReported: "observed"`이면서 `reportedModel: null`이며 전체 배열은 `vendorUsage.actualModels`에 남는다). `vendorUsage`·`vendorUsageStatus`·`actualModels`·`cachedInputTokens` 비교 식의 상세 규칙과 왜 API provider 및 다른 CLI 행에 그 식을 옮길 수 없는지는 [../SKILL.md](../SKILL.md)의 「영수증 필드와 버전 없는 모델 이름 규칙 (정본)」 절을 따른다. 캐시된 입력 토큰은 보통 할인되므로 `totalTokens`를 그대로 비교하면 사용량이 부풀려지며, CLI와 API가 캐시 정보를 남기는 방식도 서로 다르다.

- **raw vs portable sink**:
  - `SECOND_OPINION_RECEIPT`: 명령줄 해석을 통과한 호출마다 JSON 한 줄을 append하려 시도한다. 재현할 때 쓰도록 `cwd`·`outPath`·`errPath`·`pid`를 그대로 남기므로 반드시 저장소 밖에 둔다.
  - `SECOND_OPINION_PORTABLE_RECEIPT`: raw와 독립적으로 설정하는 누적 JSONL sink다. 닫힌 typed emitter(`schemaVersion: 2`)가 raw를 필터링하지 않고 따로 조립하므로 디스패처가 소유한 locator 필드가 구조적으로 빠진다. `hostIsolation`의 dispatcher 소유 config 경로와 검증된 Claude 거부 규칙 목록도 안정적인 bundled label로 바뀐다. 다만 자유 형식 vendor 문자열에는 민감한 텍스트가 남을 수 있으므로 공개 공유 전 내용을 검토한다.
  - sink 해석 우선순위는 **환경변수 > `~/.second-opinion/config.json`의 `receipt`·`portableReceipt` > 없음**이다. config 부재·파손은 무시하고 기본 경로를 만들지 않으며 드라이브 정책도 강제하지 않는다.
  - 완료된 dispatch는 설정된 각 sink에 독립적으로 한 번씩 append한다. portable I/O 실패는 경로 없는 고정 경고만 남기는 fail-open이며 다른 sink나 dispatch exit를 바꾸지 않는다. 정규화 후 같은 경로거나 이미 존재하는 같은 파일이면 spawn 전 exit 2로 거절하지만 이는 오설정 방지이지 보안 경계가 아니다.
  - `ts`는 타임스탬프일 뿐 상관 키가 아니다. 두 파일의 원자성·동일 행수·순서·행별 짝짓기·항상 두 행을 보증하지 않는다.
  - 파일 영수증 sink는 기본으로 꺼져 있으며 설정하지 않으면 행을 쓰지 않는다. 다만 live plan/review 작업 트리 관측은 미커밋 내용의 임시 사본을 만들 수 있고, 보존본이 남으면 로그에 위치와 시각을 쓴다.
- **기록 필드 개요**:
  - 모든 행은 `transport`(`cli`|`api`)를 남기며 CLI는 `vendor`, API는 `provider`만 채운다.
  - raw CLI 행은 자격증명을 가린 `argv`·`executable`을 남긴다(dry-run과 spawn 전 실패는 계획값, 조립 전이면 빈 배열). 프로세스가 없는 API 행은 둘 다 `null`이다.
  - `modelRequested`(입력)·`model`(해석)·`reportedModel`(벤더 보고 문자열 또는 `null`; CLI는 `vendorUsage.actualModels` 길이 1일 때만 그 문자열, 그 외는 `null`)·`modelReported`·`effortRequested`·`truncatedSuspected`·provider 원본 stop 신호·`promptSource`·실측 `promptBytes`·불투명 `lensId`(`--lens-id`/JSON `lens_id`, 미지정 시 `null`)·시도 수·대기·성공 시도·토큰 상한 적용 여부·`failureClass`/`failureActor`/`remedy`를 함께 남긴다(API 행은 호환 `requestedModel`을 더 남기며, CLI 행에는 붙지 않는다).
  - `exit !== 0` CLI 호출은 stderr `[dispatch]` 요약줄에도 `class=... actor=... remedy=...`를 출력한다(`exit=0`·`--dry-run`은 세 필드 모두 `null`). 진단 `remedy`·발췌는 비밀값 가림(`core/redact.mjs`)을 먼저 수행한 뒤 제어문자를 공백으로 바꾸고 1,024자로 자른다.
  - **그림 거절 까닭 표면화(`dispatch image answer`)와 통합 비밀값 가림**: `image-generate`에서 목표 파일 부재·미갱신·장수 부족(Grok 1장 `--image-out` 생략 포함)으로 `exit=4`가 나면(답이 비어 있지 않을 때) stderr에 `dispatch image answer (<vendor>, no image; full text in --out or stdout): ...` 한 줄을 출력하며 raw·portable 영수증에는 본문을 저장하지 않는다. 1 MiB 캡처 상한 초과로 일부가 버려진 stdout 답은 본문 대신 `answer exceeds the 1 MiB capture limit; not shown here` 고정 문구만 낸다(검증된 JSON 봉투 본문 `authorText`는 이 캡처와 무관). `core/receipt.mjs`의 `redactEvidenceValue`(`redactArgv`·`redactNullable`·`incomplete_details.reason` 포함)와 `answerExcerpt`는 모두 `core/redact.mjs`의 `redactSecrets`를 재사용해 겹치는 키·긴 키 내부 짧은 키·공백/제어문자(C1 `\x80-\x9f` 포함)·앞뒤 공백 제거 변형까지 절단 전에 한 번에 가린다. `redactSecrets`(및 `redactEvidenceValue`)는 일치하는 비밀값이 없으면 원문을 그대로 반환하고, `answerExcerpt`는 가림 뒤 공백·제어문자 한 칸 정규화와 `trim()`, 1,024자 초과 시 앞뒤 보존(` [...] `) 절단을 적용한다.
  - 실패 어휘는 `oversized-response`·`invalid-response`·`attribution-unavailable`·`model-unavailable`·`payload-incompatible`을 구별하고 기존 `usage-unavailable`도 허용한다. 어댑터 진단은 Codex(`input_too_large`→`bad-invocation`/`caller`, `models_cache.json` 손상→`vendor-state-corrupt`/`dispatcher`, 수동 백업·삭제 안내만), AGY(`RESOURCE_EXHAUSTED`/429→`rate-limited`/`vendor`, 자동 전환 없음; 헤드리스 거부→`auth-failed`/`caller`), Claude(`exit=7` 권한 모드 불일치·미확인→`auth-failed`/`user`, `vendor-reported-error`→`vendor-error`/`vendor`), Grok(HTTP 403 `personal-team-blocked:spending-limit`→`auth-failed`/`user`, 1 MiB 초과 본문 미검사; UTF-16LE/BE BOM 디코딩 및 홀수·잘린 버퍼 `invalid-json`), Devin(`Upgrade to Pro`→`auth-failed`/`user`)을 판별한다. 미분류 실패는 `unclassified`/`caller`로 두고 stderr·raw 영수증에는 `--err` 포인터를, portable `remedy`에는 로컬 경로 없는 고정 문구만 쓴다.
- **이미지 프롬프트 개선 래퍼(`imageEnhance`)**:
  - `~/.second-opinion/config.json`의 `"imageEnhance": false`(불리언)로 상시 끌 수 있고, `--no-image-enhance`로 호출별 끄기를 한다(우선순위: **CLI > config > 기본 ON**, 부재·파손·비-불리언은 기본 ON 유지).
  - 이미 `<second-opinion-image-enhance` 또는 `<second-opinion-image-control` 마커가 든 입력은 원본 바이트 그대로 통과한다(`reason: "already-wrapped"`). `image-generate`의 raw·portable(`schemaVersion: 2`)·`--dry-run`만 `imageEnhance { enabled, applied, reason, template, templateSha256 }`를 남기고, `text`·`image-analyze`·`media-analyze` 입력은 바이트 불변이며 이 필드를 붙이지 않는다.
- **종료 코드 배경**:
  - 디스패처 자체의 exit 집합은 `0`·`2`·`3`·`4`·`124`다(실패한 벤더 자식은 자기 코드, 예: `1`; Codex 오디오·영상 `app-server` 프로토콜 오류·turn 실패는 자식이 0이 아닌 코드로 끝나지 않았으면 `1`).
  - 자식이 성공해 기대 출력 검사 등까지 통과해 원래 exit 0이었을 때만, plan/review 변경 관측·관측 실패에 `5`·`6`이, `bypassPermissions`를 요청한 Claude 호출의 실제 권한 모드가 다르거나 확인되지 않으면 `7`이 추가된다. 우선순위는 **자식 실패 / `4` → `7` → `5` → `6`**이다.
  - 기본 60분(3600초) 비용 상한은 일반 리뷰 마감이 아니다. 리뷰에 300초 같은 짧은 `--timeout`을 주지 말고 백그라운드 실행으로 생사와 `--err` 진행을 관찰한 뒤 완성 출력과 영수증이 있을 때만 결과를 채택한다. Claude Code에서 백그라운드로 띄울 때는 Bash 도구 `timeout`도 `7200000`으로 준다(도구 자체 한도에 닿으면 디스패처·벤더 CLI가 함께 종료돼 영수증이 남지 않는다).

---

## 3. 기대 토큰 검사(`--expect-output` / `--expect-output-file` / `--expect-total`)

- `--expect-output <token>`은 출력 가능한 ASCII(`0x21–0x7e`, 공백 없음, 최대 1024자)를 최대 12회 반복하며 `--out`이 필수다.
- `--expect-output-file <경로>`는 같은 token을 UTF-8 파일(한 줄에 하나, BOM·LF/CRLF 허용, 앞뒤 공백 제거, 빈 줄 무시, 최소 1개)에서 읽는다. 두 형태는 한 호출에 함께 줄 수 없다(출처가 둘이면 순서가 섞인다).
- 형식이 틀린 token은 실제로 준 플래그 이름·몇 번째 token인지·값(긴 값은 줄여 표시)을 함께 내고, 12개 초과·빈 파일·중복 출처는 사유만 낸다.
- **단독 마커 줄 판정**: 저자 본문에서 앞뒤 공백을 뺀 한 줄이 token과 정확히 같거나 백틱 한 쌍으로 감싼 token일 때만 센다. 문장 속 언급·부정문·목록·같은 줄의 다른 글자는 세지 않는다. 마크다운 인용(`>`) 줄과 펜스 코드블록(```` ``` ````·`~~~`) 안의 줄도 세지 않는다(인용 줄은 바깥 펜스를 열거나 닫지 않음). Claude는 검증된 JSON의 `result`, Grok은 `text`만 보고 도구 결과·재출력 입력은 제외한다. Codex·AGY·Devin은 plain 답변 stdout(Codex 오디오·영상 `app-server`는 추출된 최종 응답 텍스트)을 쓴다.
- 벤더가 exit 0인데 표시가 없으면 exit 4, stderr에 빠진 token 전부를 내고 본문에 언급만 된 이름은 `mentioned without marker line`으로 따로 알린다(Claude·Grok 결과 형식 검사가 먼저 실패하면 목록 없이 exit 4). 벤더가 실패하면 그 exit 코드를 유지한다. `--out`은 쓰인 그대로 둔다(단 `bypassPermissions`를 요청한 Claude 호출은 결과 줄 하나만 쓰고 없으면 비어 있으며, Codex `app-server`는 추출된 최종 응답 텍스트만 쓴다).
- `outputCheckStatus`는 집계 호환값이고 raw·portable 영수증은 항상 `outputChecks`(`{ token, status }[]` 또는 미요청 시 `null`)를 남긴다. **token 원문이 기록되므로 두 영수증 sink를 벤더가 읽을 수 있는 `--cwd` 아래에 두거나 다음 벤더 입력으로 재사용하지 않는다.**
- `--expect-total <n>`(1~1000, 최소 1개 token 필수, 파일 줄 수로 자동 설정하지 않음)은 판정에 쓰지 않고 `expectedTotal`에만 남긴다. `null`이면 미신고, `outputChecks.length`와 같으면 신고한 구획 수만큼 token 등록(고유성 미검사), 더 크면 부분 등록이다.

---

## 4. 호스트 격리·권한 모드·실행 자세 배경

호출자의 설정은 두 경로로 벤더 자식에게 간다 — 라이프사이클 훅과, 벤더 CLI가 스스로 읽어 붙이는 지시 문서(`AGENTS.md`·`CLAUDE.md`)다. **codex·claude**는 `--mode plan|review`에서 둘 다 기본 차단이라 리뷰어가 호출자 진행 상태 대신 brief를 본다(codex-cli 0.169.0, Claude Code 2.1.323 기준). Grok은 이 두 플래그(`--host-hooks`/`--host-docs` 계열)를 받지 않고, `--mode plan|review`에서 Claude·Cursor에서 가져오는 하네스 설정만 env 13개로 끄며 프로젝트 루트 `CLAUDE.md`/`AGENTS.md`와 `~/.grok` 설정은 남는다.

- **`hostIsolation` 기록**: 영수증 행마다 `hostIsolation { argv, env }`가 남는다. raw 실행 행은 자식에게 넘긴 격리 플래그·환경변수(Codex 호출은 호출 단위 `-c approval_policy="never"`, `app-server`는 `thread/start` `approvalPolicy: "never"` 포함; `~/.codex/config.toml` 미수정), portable 행은 dispatcher 소유 config 경로와 검증된 Claude 거부 규칙 목록을 안정적인 bundled label로 바꾼 값, 유효 dry-run은 계획, 영수증을 쓰는 그 밖의 spawn 전 실패 행은 빈 배열을 적는다. 자식이 그것을 어떻게 집행했는지는 적지 않는다. **codex 홈에 놓인 `AGENTS.md`는 문서 스위치로 걷히지 않는다.**
- **`isolationNotice`와 `invalid_mode`**: `--mode`를 생략하고 실제 호스트·호출자 격리 축이 하나도 걸리지 않았을 때만(`--no-host-hooks`·`--no-host-docs` 미지정, Claude `--safe-mode`·차단 축 없음, Devin bundled config 없음) stderr `[dispatch] 격리 없음` 한 줄과 raw·portable 영수증 `isolationNotice: "격리 없음"`을 기록한다. 벤더 인자를 조립하기 전에 끝난 호출(검증 거절·준비 실패)과 `--request-json` 호출에는 둘 다 없다. 직접 `run()` 호출에 `null`·빈 문자열·오타 등 비유효 `mode`를 넘기면 스폰 없이 `exit 2`(`invalid_mode`)로 거절한다(portable `requestedMode`는 `"invalid"`).
- **Claude `--host-skills`·`--host-mcp`·`--no-host-shell`·`--keep-session`·`--file-edit-tools`**:
  - `--host-skills`(claude 전용)는 `--safe-mode` 없이 스킬·플러그인을 열며, 훅·MCP·`CLAUDE.md`는 모든 mode에서 기본 차단된다. `--host-mcp`는 `--host-skills`와 함께 호출자 MCP 도구를 열고, plan/review에서 셸이 열려 있으면 MCP 도구도 승인 없이 실행된다(`--no-host-mcp`로 닫음).
  - Claude 리뷰어는 기본적으로 `Read,Glob,Grep,Bash,PowerShell`과 `--permission-mode bypassPermissions`를 받아 `git -C`, PowerShell 변수·반복문, `node --test`를 승인 대기 없이 돌린다. `--no-host-shell`은 Bash/PowerShell과 permission mode를 제거하고 `Read,Glob,Grep`만 남긴다(`--host-skills`도 켰다면 `Skill`은 남는다).
  - `--keep-session`은 기본 `--no-session-persistence`를 생략해 세션 jsonl을 남긴다(격리 축 아님). `--file-edit-tools`(`--mode` 생략 전용)는 `--tools=default` 대신 파일 편집 7종(`Read,Edit,Write,Glob,Grep,Bash,PowerShell`)만 연다(`--host-skills` 병용 시에도 정확히 7종).
  - 부모 전용 `CLAUDECODE` marker는 child 환경에서 제거한다. 디스패처는 중립 broker로서 동일 벤더 호출을 기계 차단하지 않으며 리뷰 독립성은 호출자 방법론이 영수증으로 판정한다.
- **Claude `disableBypassPermissionsMode`와 `exit 7`**: 호스트 Claude 설정이 `bypassPermissions`를 막으면 자식이 `defaultMode`로 떨어져 셸 명령이 거부되는데도 exit 0으로 끝날 수 있다. `bypassPermissions`를 요청한 모든 Claude 호출에서 디스패처는 시작 이벤트의 실제 권한 모드를 요청과 비교한다. 다르면 `permission mode differs`, 확인 못 하면 `permission mode unconfirmed`를 stderr에 적고 양쪽 영수증에 `permissionMode {requested, actual, status}`를 덧붙인 뒤 exit 0 대신 `7`을 낸다(`--no-host-shell`은 미검사). `--host-skills`에서는 호스트 `permissions.deny`도 리뷰어 셸에 합쳐진다.
- **벤더별 `--mode` 강도 차이**:
  - 명시적 `--mode plan|review`는 같은 실제 project cwd 전체를 유지하며 실행용 sandbox·별도 worktree·실행용 snapshot·축약 packet을 만들지 않는다.
  - **Codex**: 아무것도 조이지 않는다(`--mode plan`은 거절, `--mode review`는 native `exec review` 워크플로를 고를 뿐 `-s read-only`를 쓰지 않으므로 권한은 `~/.codex/config.toml`에서 상속).
  - **Claude**: 내장 Write·Edit·Agent를 빼되 셸은 기본으로 남긴다.
  - **Grok**: `--permission-mode plan` + 닫힌 `--tools read_file,grep,list_dir` + `--no-subagents`(도구 이름이 전부 틀리면 fail-open이라 `plan`이 바닥).
  - **Devin**: bundled PreToolUse hook으로 쓰기 도구를 막되 `exec`는 열어 두어 리뷰어가 git과 시험을 직접 돌린다. 셸이 도는 이상 셸로 파일을 쓸 수 있으므로 brief로 금지하고 사후 관측으로 센다.
  - **AGY**: native `--mode plan` + `agy-native-readonly/v1` 입력 프로필(읽기·목록·검색만 쓰라는 지시이지 도구 차단이 아님). `--cwd` 안만 읽으므로 밖 파일 읽기는 자동 거부·빈 출력으로 끝날 수 있다. `--err`·빈 stdout·비타임아웃일 때 stderr 마지막 16KB에 거부 문장(또는 `auto-denied`/`denied permission`)이 있으면 `agy permission denied` 줄과 영수증 `vendorDenial {tool, source}`를 남기고 exit 4로 끝낸다.
  - `--mode` 생략은 Claude에서 모든 기본 도구(또는 `--file-edit-tools` 7종)를 여는 full-access 호출이다. 명시 mode가 빈 출력을 내면 exit 4다.

### Codex 권한과 리뷰어 셸 안전·사후 관측

Codex 텍스트 호출의 `sandbox_mode`는 디스패처가 정하지 않고 `~/.codex/config.toml`에서 상속한다. 반면 `approval_policy`는 호출 단위로 `-c approval_policy="never"`(`app-server`는 `thread/start` `approvalPolicy: "never"` 포함)를 주입해 고정하며 `~/.codex/config.toml`은 수정하지 않는다. 명시 CLI 옵션·프로필·앱 세션 정책에 따라 실제 호출은 달라질 수 있으므로 config 한 줄로 단정하지 않는다. 발주 전 stderr 실행 헤더의 sandbox·approval 줄을 확인하고, 구현 루프 전에는 작업 폴더에 짧게 파일을 써서 쓰기가 되는지 확인한다. `danger-full-access`는 파일 접근 제한을 푸는 설정이며 OS 관리자 권한과 다르다. 사용자 동의로만 켜며 디스패처나 설치가 묵시적으로 켜지 않는다. `~/.codex/config.toml`의 `sandbox_mode`(또는 `approval_policy`)를 되돌릴 때는 새로 추가한 줄만 지우고 이미 있던 값을 바꿨다면 원래 값으로 복원한다.

Claude `--mode plan|review`에서 셸을 열면 직접 실행하는 `git push/reset/clean/checkout/restore/switch/rm/commit/merge/rebase`, `git branch -d/-D/--delete`, 변경하는 `git stash`(인자 없음·옵션으로 시작하는 형태·push/save/pop/apply/drop/clear/branch), PowerShell `Remove-Item`·`rm/del/ri/erase/rd/rmdir`, Bash `rm/rmdir`를 거부한다. `git stash`의 `-h`·`--help`·`--version`도 argv 여유를 지키려고 함께 거부한다(도움말은 `git help stash`). `&`·`;`·파이프 조각도 거부하며 줄 전체가 막히고 `permission_denials`에 남는다(`&&`는 미매칭). git 읽기(`diff/log/status/show/rev-parse/blame/ls-files`, 브랜치 목록, stash list/show, `git -C` 읽기), PowerShell 읽기·파이프, `node --test`·`node`·`node -e`, `Set-Content`·`Out-File`·리다이렉트·`New-Item`·`Copy-Item`·`Move-Item` 쓰기는 `bypassPermissions`가 적용되는 동안 승인 없이 실행된다. 중첩 `cmd`/PowerShell/Node, .NET 삭제, 변경 명령 앞의 `git -C`/`git -c`는 이 직접 규칙을 우회하므로 brief 금지 지시와 사후 관측이 맡는다. `--no-host-shell`은 셸과 permission mode를 제거한다.

모든 벤더의 live `--mode plan|review` 호출은 cwd Git 작업 트리의 시작과 끝을 비교한다.

- **측정 범위**: 생김·바뀜·지워짐·스테이징 상태와 HEAD·브랜치 변경을 센다. 기존 미커밋 파일은 다시 바뀔 때만 세며, 호출 자신의 `--out`·`--err`·영수증 파일·무시 파일·종료 전 원상 복구된 변경은 제외한다. 추적하지 않는 중첩 Git 저장소와 하위 모듈의 안쪽은 관측·복사하지 않는다.
- **보존본**: 커밋된 상태 그대로인 파일은 호출 전에 복사하지 않고 변경·삭제 시 호출 시작 시 커밋에서 Git이 되살린 내용을 보존한다(줄바꿈·필터 변환 때문에 호출 전 작업 트리 바이트와 다를 수 있음). 기존 미커밋·추적되지 않는 파일은 바이트 그대로 보존한다. 보존본이 남은 호출은 `~/.second-opinion/worktree-preservations.jsonl`에 위치와 시각을 쌓으며, 로그 쓰기 실패는 관측 결과·경로를 지우지 않고 따로 알린다. 자동 복원하지 않는다.
- **결과와 종료**: `unchanged`, `changed`, `unavailable`(Git 저장소 아님), `failed`(이유) 중 하나이며 작성자를 가리지 않는다. raw 영수증은 경로·종류·HEAD/브랜치 전후·실패 이유·보존본 위치를 남기고, portable 영수증은 결과와 변경 경로 수만 남긴다. `changed`는 stderr에 개수·HEAD/브랜치 변화를, `failed`는 이유를 한 줄로 낸다. 원래 exit 0일 때 `changed`는 `5`, `failed`는 `6`이고, 자식 실패·타임아웃·exit `4`는 원래 exit을 유지하며 `7`이 `5`·`6`보다 앞선다. `--out`은 그대로 둔다. mode 생략과 `--dry-run`에는 관측 결과가 없다.
- **복구 불가 경계**: 무시 파일, 추적하지 않는 중첩 Git 저장소·하위 모듈의 안쪽, cwd Git 저장소 밖 파일은 관측·보존하지 않으므로 이 기능으로 호출 전 내용을 되찾을 수 없다.

---

## 5. 내장된 함정 처리(gotchas)

| 함정 | 처리 |
|---|---|
| `agy -p "<텍스트>"`는 stdin을 닫지 않으면 hang + argv 약 32,767자 한계 | 무-플래그 stdin으로 brief를 쓰고 닫음. 8 MiB 초과 거절(상한: [adapter-antigravity.md](./adapter-antigravity.md)) |
| AGY 모델 생략·버전 없는 이름(`gemini`) 거절 | Gemini 4 Hydrogen(High)으로 고정(Gemini 4 모델이라 정식 ID 필요; 규칙은 `dispatch.mjs --help`) |
| AGY가 이전 host project를 계속 읽을 수 있음 | 모든 AGY 호출에 `--cwd`를 내부 `--add-dir`로 결속; 필요하면 `--expect-output` 검사 |
| Codex 정규 모델 slug 요구 | 가족 이름(`terra`·`sol` 등)이나 `sol@ultra` 축약을 live Codex 캐시로 해석 |
| Codex 캐시의 opencodex 프록시 항목(`anthropic/…` 등) | 어떤 이름도 opencodex 경유 항목으로 해석·라우팅하지 않음(직접 입력한 프록시 슬러그만 그대로 전달) |
| 버전 없는 가족 이름은 벤더 CLI가 거절 | 최신 카탈로그 모델로 풀리도록 시도(재현 필요 시 전체 ID; `--dry-run`·영수증 `model` 확인) |
| 모델명만 알고 벤더를 모름 | `--vendor` 생략 시 구독 CLI 카탈로그(Codex·AGY·Claude·Grok)에만 대조하고 미일치 시 exit 2(유료 HTTP API 미탐색, Devin 제외, 일반 티어 단어 `pro`·`flash` 자동 라우팅 제외, `helium`·`gemini-helium`은 `agy:gemini-helium`) |
| 같은 가족이 여러 벤더에 존재 | `--vendor claude --model opus`처럼 벤더 고정 |
| 고정 `--vendor`의 미게시 모델명 | 그 한 벤더의 카탈로그로만 해석(Devin은 그대로 전달, Gemini 4는 `--help` 규칙) |
| 카탈로그 캐시 비용 vs 최신성 | CLI 메타데이터는 `~/.second-opinion/model-catalog-v1.json`에 캐시하고 정한 때 백그라운드로 갱신(손상 캐시는 `<cache>.bak-<timestamp>` 1개 fail-open 보존). HTTP API 순수 계열 이름은 동적 `/models` 우선 조회 후 실패·빈 목록 시 `~/.second-opinion/api-model-catalog-v1.json`(비밀값 없음) 캐시·원문 순서로 폴백(정확한 전체 ID는 조회 0회) |
| 경로별 Helium 모델 이름 차이 | CLI/AGY는 `gemini-helium`(또는 꼬리 부착 ID; `--vendor` 생략 `helium`·`gemini-helium`도 `agy:gemini-helium`), Gemini REST API는 계열명 `helium` → `gemini-4-helium` 해석(`gemini-helium` 단일 exact-pair 보고명만 수락) |
| Windows에서 Codex sandbox 파일 읽기 실패 | 기본으로 Codex가 직접 읽게 하고 실패 시 내용 발췌 동봉을 폴백으로 유지 |
| 이미지 생성 "저장했다" 허위 보고·참고 그림 비율 끌림 | `--image-out`(+ `--count 1..4`) 시 바이너리 헤더 검증·stale 파일 차단(exit 4), 명시 비율과 0.5% 초과 시 `<stem>.original<ext>` 보존 후 로컬 `ffmpeg` 가운데 자르기 |
| "이상 없음"은 약한 신호 | "문제를 못 찾음 ≠ 문제 없음"으로 명시 전달 |
| Grok `--tools` 전부 오타 시 fail-open·타 하네스 설정 로드 | plan/review에서 `--permission-mode plan`을 바닥으로 두고 격리 env 13개 강제(루트 `CLAUDE.md`/`AGENTS.md`는 잔존 가능) |
| AGY 추론 수준 선택 | effort 생략 시 Gemini 4 High; `--effort xhigh`는 카탈로그 변형 존재 시만(꼬리 부착 ID + `--effort` 병용은 exit 2; Helium 규칙은 `--help`) |
| Gemini 4 네 모델(Argon·Hydrogen·Carbon·Neon) | 생략 시 Hydrogen만 선택; 허용 목록 밖(`gemini-4`·`gemini4`·`hydrogen-max`)은 exit 2. 현재 `agy models` 목록에는 Argon·`gemini-pro-orchestrator-argon`이 나오지 않으므로 호출 전 `agy models`로 확인(정식 규칙은 `--help`) |
| AGY 계정 기본 모델 변동 | 생략 시 Gemini 4 Hydrogen High ID를 명시 전달 |
| Grok 리뷰 예시의 reasoning effort 누락 | 표준 리뷰 예시에 가성비 기준 `--effort medium` 명시 |
| 리뷰어의 `git diff`·스위트 실행 여부 | Claude·Devin은 셸/exec 개방(`--no-host-shell`로 닫음), Grok은 셸 없음, AGY는 지시상 미사용 → linked-worktree 리뷰는 변경 파일 목록과 unified diff 전문을 brief에 포함하고 스위트 결과는 호출자가 재서 전달 |
| Devin의 호출자 스킬·MCP 유입 | `read_config_from` 8축을 끈 bundled config 전달; plan/review는 PreToolUse 쓰기 차단 + `exec` 개방 |

---

## 6. 벤더별 `--effort`와 릴리스 모델 스냅샷

`--vendor`를 고정했을 때 디스패처가 받는 `--effort` 값이다(`--vendor` 생략 자동 라우팅에서는 선택 모델이 광고한 값이 목록을 좁힐 수 있다).

| 벤더 | `--effort` |
|---|---|
| Codex | `low`·`medium`·`high`·`xhigh`·`max`·`ultra` |
| Claude | `low`·`medium`·`high`·`xhigh`·`max` |
| Grok | `low`·`medium`·`high`·`xhigh`·`max`·`ultra` (`light`→`low`, `very-high`→`xhigh`, `maximum`→`max` 정규화 후 검사) |
| AGY | `low`·`medium`·`high` (`xhigh`는 카탈로그에 해당 변형이 있을 때만; Helium은 `--help` 참고) |
| Devin | 없음 — effort는 모델 슬러그 끝에 들어 있다 |

`--list-models`는 네트워크 호출·갱신 없이 릴리스 스냅샷과 로컬 실행 원천을 구분해 보여주며(Codex는 활성 `CODEX_HOME` 의존), 모든 원천이 사용 가능하면(Devin `direct-only` 포함) 0, 없음·빈 목록·손상·사용 불가는 1, 추가 인자는 2를 반환한다.

---

## 7. 멀티벤더·linked-worktree 리뷰 배경

긴 리뷰나 다벤더 대조는 대상·근거·수정 금지·영수증을 한 번에 적는다. 독립 2차 패스는 같은 brief와 대상을 유지한 채 다른 벤더만 바꾸고, 두 영수증이 모두 나온 뒤에 findings를 대조한다. linked Git worktree의 current diff를 Grok이나 AGY에 맡길 때는 brief에 변경 파일 목록과 unified diff 전문을 넣고 `.git`·부모 저장소·임의 scratch 디렉터리 탐색을 금지한다.
