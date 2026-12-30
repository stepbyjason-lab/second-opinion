# second-opinion

[English](./README.md) | **한국어**

**버전 0.9.32**

Claude Code 안에서 **다른 벤더의 AI**(Codex/GPT, Antigravity/Gemini, Claude, Grok, Devin)를 일상어로 불러 쓰는 어댑터 스킬이다. 교차 리뷰부터 작업 오프로드, 이미지 생성, 오디오·영상 검수까지 대화 한 줄로 이어 준다.

> "이 설계 코덱스로 점검받고 싶어" / "제미나이한테 논리 구멍 봐달라고 해줘" / "코덱스로 로고 시안 만들어줘"
> "클로드 사용량 아끼게 이 번역은 제미나이로" — 슬래시 커맨드를 외울 필요는 없다(스킬 선택은 호스트 몫이다).

---

## 1. 무엇을 할 수 있나

쓰임은 세 가지다.

1. **의견** — 다른 벤더의 눈으로 코드·설계·문서를 점검해 공유 맹점을 뚫는다.
2. **용량** — 원할 때 작업을 다른 벤더 구독 quota로 오프로드한다(언제 돌릴지는 늘 사용자가 정한다).
3. **능력** — 벤더 고유 기능을 쓴다.
   - **이미지 생성**: Codex·Antigravity(나노바나나3)·Grok으로 그린다. "권위 있는 시장님"처럼 짧게 부탁해도 그 느낌이 살아나도록 구도와 빛을 정해 그리며, 원하지 않으면 끌 수 있다. 비율·배경·장수·참고 그림도 정할 수 있다(세부 옵션과 원본 보관 규칙은 `--help`).
   - **오디오·영상 검수**: Codex(소리 입력을 받는 모델 필요)와 Antigravity에서 된다. Codex는 소리를 바로 듣고, 영상은 대표 화면과 뽑아낸 소리를 함께 보는 **키프레임과 추출 오디오로 본 검수**다(모델·세부 옵션은 `--help`).

벤더를 바꾸면 같은 벤더 안에서 관점을 늘릴 때와는 다른 축의 검증이 생긴다. 호출이 실패하면 종료 코드만 던지지 않고 왜 실패했는지(과금·한도·로그인·캐시 손상 등)와 다음에 할 일을 한 줄로 알려 준다.

---

## 2. 설치

### A. 플러그인 (권장)

```
/plugin marketplace add stepbyjason-lab/second-opinion
/plugin install second-opinion@second-opinion
```

### B. CLI (헤드리스·스크립트)

```bash
claude -p "/plugin marketplace add stepbyjason-lab/second-opinion"
claude plugin install second-opinion@second-opinion
```

Claude 이외 호스트에서는 호스트의 available-skills 카탈로그가 준 경로를 그대로 잇는다(반복된 캐시 폴더 이름은 정상). Windows PowerShell 5.1에서는 `Test-Path -LiteralPath`로 경로를 직접 확인한다.

### C. 수동 복사 (스킬 문서만)

```bash
git clone https://github.com/stepbyjason-lab/second-opinion
cp -r second-opinion/plugins/second-opinion/skills/second-opinion ~/.claude/skills/
```

이 방식은 디스패처(`plugins/second-opinion/scripts/dispatch.mjs`)를 옮기지 않으므로 A·B 설치나 저장소 경로 직접 호출이 필요하다.

### 쓸 벤더 CLI (선택 설치)

설치·로그인한 벤더만 독립적으로 동작한다.

| CLI | 설치·로그인 | 메모 |
|---|---|---|
| **Claude Code** | 호스트 자체 설치·로그인 | 스킬 실행 호스트 |
| **Codex CLI** | `powershell -ExecutionPolicy ByPass -c "irm https://chatgpt.com/codex/install.ps1 \| iex"` → `codex login` | 영상 검수는 로컬 `ffprobe`/`ffmpeg` 필요 |
| **Antigravity (`agy`)** | Windows `irm https://antigravity.google/cli/install.ps1 \| iex` (macOS/Linux `curl -fsSL https://antigravity.google/cli/install.sh \| bash`) → Google 로그인 | v1.0.15+ 필수(별도 `--effort`는 1.1.26+) |
| **Grok CLI** | `irm https://x.ai/cli/install.ps1 \| iex` → `grok login` | SuperGrok OAuth |
| **Devin CLI** | 공식 설치 → Devin OAuth 로그인 | Windows fallback `%LOCALAPPDATA%\devin\cli\bin\devin.exe` |

---

## 3. 이렇게 말하면 된다

```
이 인증 로직, 코덱스로 한번 점검받고 싶어
방금 쓴 기획서 제미나이한테 검토시켜줘 — 논리 구멍 위주로
이 아키텍처 결정, 코덱스랑 안티그래비티 둘 다 의견 들어보고 대조해줘
이 부분 그록으로도 봐줘
이 부분 데빈으로 max effort로 리뷰해줘
```

근거 형식과 수정 금지를 한 번에 묶어 말할 수도 있다.

```
지금 바꾼 내용을 코덱스로 점검해줘. 파일은 고치지 말고, 문제를 심각한 순서로
파일과 줄 번호까지 적어 달라고 해줘.
```

다른 벤더로 한 번 더 점검할 때는 같은 요청과 대상을 유지한 채 벤더만 바꿔 두 결과를 대조한다.

벤더를 지정하지 않으면 스킬 지침이 작업 성격에 따라 아래처럼 제안한다(디스패처가 분류하지는 않는다).

| 상황 | 추천 벤더 |
|---|---|
| 코드 리뷰·기술 감사·"놓친 것 찾기" | **Antigravity** (Gemini) |
| 빠른 다각 점검·문서 검토·볼륨 호출 | **Antigravity** (Gemini) |
| 중요한 판단 | **Antigravity + Codex 병렬** 대조 |

---

## 4. 벤더별 되는 것

| 벤더 | 텍스트 | `--mode plan\|review` | 이미지 생성 | 오디오·영상 검수 | 비고 |
|---|---|---|---|---|---|
| **Codex** | 됨 | `review`만(권한 제한 없음) | 됨(`--background` 지원, `--input` 최대 5장) | 됨(`audio` 지원 `--model` 필수, 영상은 키프레임+오디오) | `--cwd` 안으로 `--image-out` 지정 |
| **Antigravity (`agy`)** | 됨 | 됨(native plan + 지시문, `--cwd` 안만 읽기) | 됨(나노바나나3, `--input` 최대 3장) | 됨 | 모델 생략 시 Gemini 4 Hydrogen(High) |
| **Claude** | 됨 | 됨(Write·Edit 제외, git·시험 셸 기본 개방) | 안 됨 | 안 됨 | `--model`·`--effort`·`--out`·`--err` 필수 |
| **Grok** | 됨 | 됨(`plan` + 셸 없는 읽기 도구, env 13개 격리) | 됨(`--mode` 생략, `--input` 최대 3장) | 안 됨 | 표준 리뷰 `--effort medium`; 단일 입력 편집 비율 고정 주의 |
| **Devin** | 됨 | 됨(PreToolUse 쓰기 차단, `exec` 개방) | 안 됨 | 안 됨 | `--vendor devin` 명시·`--effort` 없음(슬러그 지정) |

- 선택 HTTP API provider 5종(OpenRouter·NVIDIA NIM·Gemini·Mistral·Zhipu)은 `--request-json` 전용이다. 변수 이름과 진단 도구(`provider-probe.mjs`)는 [references/receipts-and-internals.md](./plugins/second-opinion/skills/second-opinion/references/receipts-and-internals.md)와 [.env.local.sample](./.env.local.sample)에 있다.

### 지원 벤더와 모델

아래 표는 지원하는 모델 목록이며, 호출 가능 여부는 각 벤더 계정 권한을 따른다. Devin은 카탈로그 없이 `--vendor devin`과 원하는 모델 슬러그를 직접 지명한다(`devin models list`로 조회). `--list-models`는 네트워크 호출 없이 릴리스 스냅샷과 로컬 실행 원천을 구분해 보여 준다.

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
| agy | `gemini-helium-high` | catalog |
| agy | `gemini-helium-low` | catalog |
| agy | `gemini-helium-medium` | catalog |
| agy | `gemini-helium-xhigh` | catalog |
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
| claude | `claude-opus-5-6` | catalog |
| claude | `claude-sonnet-4-6` | catalog |
| claude | `claude-sonnet-5` | catalog |
| claude | `claude-sonnet-5-5` | catalog |
| claude | `claude-sonnet-5-6` | catalog |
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
| codex | `gpt-reserve` | catalog |
| grok | `grok-4.5` | catalog |
| grok | `grok-4.6` | catalog |
| grok | `grok-4.7` | catalog |
| grok | `grok-4.7-build-fast` | catalog |
<!-- release-models:end -->

---

## 5. 데이터가 어디로 가나

- brief에 넣은 내용은 통째로 선택한 외부 벤더(OpenAI/Google/Anthropic/xAI/Cognition 또는 `--request-json` provider)에 전송된다.
- `--dry-run`이나 벤더 실행 전 실패 호출은 아무것도 보내지 않는다.
- AGY plan/review, `image-generate`(기본 프롬프트 다듬기 래퍼·제어 옵션 — 로컬 절대경로 포함 가능), Codex 영상 입력에는 디스패처 제어 텍스트가 brief에 덧붙는다. `text`·`image-analyze`·`media-analyze` 입력은 이미지 래퍼로 바뀌지 않는다.
- 시크릿·자격증명·원시 repo 덤프를 빼는 최종 책임은 사용자에게 있다. 파일 영수증 sink는 기본으로 꺼져 있으며, raw 영수증(`SECOND_OPINION_RECEIPT`)은 경로와 가린 argv를 남기므로 저장소 밖에 둔다.

---

## 6. 한계

- 각 벤더 CLI의 **로컬 로그인 상태**를 그대로 쓴다. 만료되면 실패로 보고하며, 지명한 벤더를 동의 없이 다른 벤더로 바꾸지 않는다.
- 사용량은 각 벤더 구독 quota를 소모한다.
- 세션 이관·백그라운드 잡 관리 같은 기능은 없다. 필요하면 [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc)(Apache-2.0)를 함께 쓴다.
- **권한 격리 강도는 벤더마다 다르다**: Codex의 `--mode review`는 권한을 제한하지 않고 `~/.codex/config.toml`의 `sandbox_mode`를 상속한다(`approval_policy="never"`만 호출마다 주입). Claude·Devin plan/review도 셸(`exec`)이 기본으로 열려 있으므로 쓰기는 brief 금지 지시와 작업 트리 사후 관측으로 확인한다. Grok·AGY plan/review는 git 셸 실행을 기대할 수 없다.
- "문제 없음"은 약한 신호다("문제를 못 찾음 ≠ 문제 없음"). 기본 3600초 `--timeout`은 비용 상한이며 리뷰 마감이 아니다.
- 이미지 생성과 오디오·영상 검수는 Windows(Git Bash)에서 시험했다.

---

## 7. 더 보기

- **호출 규칙 정본**: `node plugins/second-opinion/scripts/dispatch.mjs --help`
- **영수증 필드·모델 이름 계약 정본**: `plugins/second-opinion/skills/second-opinion/SKILL.md` 「영수증 필드와 버전 없는 모델 이름 규칙 (정본)」
- **배경 상세(영수증·종료 코드·재시도 산식·호스트 격리·함정 표·API provider·linked Git worktree 리뷰 규칙: 변경 파일 목록과 unified diff 전문 동봉)**: [references/receipts-and-internals.md](./plugins/second-opinion/skills/second-opinion/references/receipts-and-internals.md)
- **통합 텍스트 생성(`--request-json`)**: 소비 프로젝트용 스키마·재시도·침묵 시간 규칙은 `--help`와 [references/receipts-and-internals.md](./plugins/second-opinion/skills/second-opinion/references/receipts-and-internals.md) 참고
- **어댑터 참고**: [Codex](./plugins/second-opinion/skills/second-opinion/references/adapter-codex.md) · [Antigravity](./plugins/second-opinion/skills/second-opinion/references/adapter-antigravity.md) · [Claude](./plugins/second-opinion/skills/second-opinion/references/adapter-claude.md) · [Grok](./plugins/second-opinion/skills/second-opinion/references/adapter-grok.md) · [Devin](./plugins/second-opinion/skills/second-opinion/references/adapter-devin.md) · [호출자 강제 훅](./plugins/second-opinion/skills/second-opinion/references/enforcement.md)
- **변경 이력·라이선스**: [CHANGELOG.md](./CHANGELOG.md) · [MIT](./LICENSE)
