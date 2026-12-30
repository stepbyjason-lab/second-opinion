# adapter-grok — Grok Build CLI (SuperGrok 구독)

정본 호출은 디스패처다. raw `grok -p "..."` 는 쓰지 않는다 — prompt가 process argv에 노출된다.

```bash
node "$CLAUDE_PLUGIN_ROOT/scripts/dispatch.mjs" --vendor grok --operation text \
  --brief brief.txt --cwd <작업 repo> --model grok --effort medium \
  --out grok-result.json --err grok-stderr.txt
```

읽기 전용 plan/review는 `--mode plan|review`를 붙인다. dispatcher가 `--permission-mode plan`과 `--tools read_file,grep,list_dir`와 `--no-subagents`를 넣는다. default는 `--permission-mode bypassPermissions`로 headless 승인 프롬프트를 피한다.

Grok CLI의 `--effort`는 선택값이다. 다만 코드 리뷰의 **표준 예시는 가성비 기준
`--effort medium`**을 명시한다. dispatcher는 `light`·`very-high`·`maximum` 같은 UI 라벨을 `low`·`xhigh`·`max`로 바꾼 뒤 `low | medium | high | xhigh | max | ultra`만 허용하고(그 밖의 값은 exit 2) Grok CLI의 `--effort`로 전달하며,
영수증의 `effortRequested`로 요청값을 남긴다. 더 깊은 검토가 필요할 때만 caller가 명시적으로
올린다.

## Linked Git worktree의 current-diff 리뷰

Grok explicit plan/review는 디스패처가 `--tools`로 좁혀 `read_file`, `grep`, `list_dir`만 가진다(Grok 자체는 `run_terminal_command`도 갖는다, Grok 1.0.67 기준). terminal·`git diff`가 없으므로
worktree 루트의 `.git`이 파일인 경우 current diff를 스스로 발견할 수 없다.

current-diff 리뷰의 caller는 brief `대상 내용`에 다음을 **전문으로** 넣는다.

1. 변경 파일 목록
2. exact unified diff
3. “위 diff와 지정 파일만 검토하고 `.git`, 부모 repo, 임의 `.scratch`는 탐색하지 말 것”이라는 제약

`--cwd`는 실제 worktree로 유지한다. inline diff는 cwd 대체나 별도 snapshot이 아니라, Git shell 없는
리뷰어가 검토할 정확한 대상을 확정하는 증거다. 이 세 항목이 없으면 Grok 결과를 current-diff 리뷰
증거로 채택하지 말고 호출 전에 brief를 다시 조립한다.

## Timeout과 liveness

**리뷰에 300초 같은 짧은 `--timeout`을 절대 주지 않는다.**
dispatcher의 기본 3600초는 완료 목표가 아니라 runaway 비용 백스톱이다. 오래 걸리는 호출은
백그라운드로 두고 job의 실행 상태와 `--err` 진행을
관찰한다. 종료 뒤 `--out`·exit·영수증을 함께 확인한다. `exit 124`, 빈 출력, 또는 영수증 부재는
리뷰 결과가 아니라 실패이며 findings나 리뷰 증거로 쓰지 않는다.

### ⚠ `--tools` allowlist는 이름이 맞을 때만 막는다 — 전부 틀리면 **조용히 열린다**

**grok 1.0.5 기준, `--permission-mode bypassPermissions` 고정, 파일 쓰기 요청**

| `--tools` 값 | 읽기 | 쓰기 | 결과 |
|---|---|---|---|
| `read_file,grep,list_dir` (**dispatcher가 쓰는 값**) | — | **차단** | `NO_WRITE_TOOL` 응답, 파일 미생성 |
| `bogus_tool_xyz` (전부 무효) | 가능 | **가능** | 요청한 파일이 **실제로 생성됨** |

**이름이 맞으면 allowlist가 실제로 먹는다.** 그러나 **이름이 전부 무효면 grok이 에러를 내지 않고 전체 도구를 연다.**(Grok 1.0.5에서 확인)
`bypassPermissions`(전부 자동 승인)와 겹치면 위 표처럼 쓰기도 열린다.

- dispatcher는 plan/review에 **`--permission-mode plan`을 `--tools`와 함께** 건다. allowlist가 깨져도 native plan이 바닥이다. default는 그대로 `bypassPermissions`.
- 내장 도구 이름 목록은 `grok --help`·`grok inspect` 어디에도 없다. 위 표가 유일한 근거다(Grok 1.0.67 기준).

### ⚠ Grok은 다른 하네스 설정을 기본으로 읽어 온다 — 리뷰 호출에서 env로 끈다

`grok inspect` 결과:

```
Harness Compatibility
└ cursor : skills · rules · agents · mcps · hooks · sessions — 전부 on (default)
└ claude : skills · rules · agents · mcps · hooks · sessions — 전부 on (default)
└ codex  : sessions — on (default)
```

**읽기만이 아니라 따른다.** 호출자의 전역 지침 파일 내용이 응답에 그대로 반영될 수 있다.
`Permissions` 절도 `~/.claude/settings.json`을 원본으로 읽고 모르는 항목만 건너뛴다(Grok 1.0.5 기준).

끄는 키(grok 1.0.5 user-guide): env > config.toml > default(on).
`GROK_CONFIG` overlay는 compat 테이블을 받지 않는다.

`--mode plan|review` spawn이 `false`로 덮는 칸은 **13개**다.

| 벤더 | 강제 env | grok 1.0.5에서 실제로 켜지는 것 |
|---|---|---|
| Claude | `GROK_CLAUDE_{SKILLS,RULES,AGENTS,MCPS,HOOKS,SESSIONS}_ENABLED` | 지침·훅·MCP·스킬 포함 |
| Cursor | `GROK_CURSOR_{SKILLS,RULES,AGENTS,MCPS,HOOKS,SESSIONS}_ENABLED` | 동형 |
| Codex | `GROK_CODEX_SESSIONS_ENABLED`만 | `sessions` 하나. 나머지 Codex 칸은 예약·inert |

사용자 `config.toml`은 쓰지 않는다. default 호출은 강제하지 않는다.

**남는 갭(공시):** 프로젝트 루트 `CLAUDE.md` / `AGENTS.md`는 compat를 꺼도 파일 이름
자체로 인식된다. Grok 자기 `~/.grok` 스킬·훅·플러그인도 그대로다. Claude 채널
`--safe-mode`와 같은 전면 격리는 아니다(Grok 1.0.67 기준).

**`--host-hooks`·`--no-host-hooks`·`--host-docs`·`--no-host-docs`는 Grok에 주지 않는다.** codex·claude
전용이라 `--mode`와 상관없이 호출 전에 exit 2로 거절되고, 오류 문구가 플래그를 빼라고 알려 준다. 빼도 잃는
격리는 없다 — `--mode plan|review`는 위 표의 Claude·Cursor 훅을 플래그 없이 끄고, 위 「남는 갭」은 이 플래그로도
막지 못한다.

## 인증·설치

- 공식 Windows 설치: `irm https://x.ai/cli/install.ps1 | iex`
- native 경로: `%USERPROFILE%\.grok\bin\grok.exe` (`.grok`을 다른 드라이브로 정션한 경우도 같다)
- PATH에 없어도 dispatcher가 그 fallback을 찾는다
- 구독 로그인: `grok login` (SuperGrok OAuth). API key 경로는 이 어댑터 범위 밖이다
- 확인: `grok version` · `grok models`

## Transport

- brief는 `--prompt-file <brief 절대경로>`로 넘긴다. dispatcher는 stdin을 닫기만 하고 brief 본문을 쓰지 않는다.
- `--request-json` 구독 생성은 `--output-format json` 결과의 `text` 필드를 응답 본문과 stream chunk로 꺼낸다. 전체 JSON 문서를 `response.text`나 chunk로 쓰지 않는다. `text`가 없거나 JSON이 아니면 fail-closed.
- `--output-format json` (grok 1.0.5 기준, SuperGrok OAuth):
  - `text`, `stopReason`, `usage.input_tokens` / `output_tokens` / `total_tokens`
  - `modelUsage`의 키(요청 slug에 `-build` 같은 실행 접미사가 붙을 수 있다)
  - `total_cost_usd`가 있으면 사용하고, 없으면 토큰 필드로만 귀속한다.
- `--operation image-generate`는 Windows(Git Bash)에서 동작한다. **`--mode`는 반드시 생략**한다(`--mode default`·`plan`·`review`는 exit 2 거부). **`--model`·`--out`·`--err`는 필수**이며, `--operation image-analyze`·`media-analyze`는 spawn 전 exit 2로 거부한다.

## 파일 산출물 과업 — 이미지 생성

디스패처는 `image-generate` 호출에 `references/image-craft.md`(벤더무관 프롬프트 크래프트) 비파괴 래퍼를 기본으로 적용한다(이미 다듬은 프롬프트에서 래퍼를 빼려면 `--no-image-enhance` 또는 `~/.second-opinion/config.json`의 `"imageEnhance": false`를 쓴다). 호출 전 구독 로그인 상태(`grok models` 및 `~/.grok/config.toml`)와 과금 조건을 먼저 확인한다.

```bash
node "$CLAUDE_PLUGIN_ROOT/scripts/dispatch.mjs" --vendor grok --operation image-generate \
  --brief brief.txt --cwd <작업 repo> --model grok --aspect-ratio 16:9 --image-out out/hero.jpg \
  --out grok-result.json --err grok-stderr.txt
```

- **지원 옵션과 사전 거절**:
  - `--aspect-ratio`: **14종** `1:1`·`16:9`·`9:16`·`4:3`·`3:4`·`3:2`·`2:3`·`2:1`·`1:2`·`19.5:9`·`9:19.5`·`20:9`·`9:20`·`auto` (생략 시 `auto`, 그 밖의 값은 spawn 전 `exit 2` 거절).
  - `--input <파일>`: 참고·편집 이미지(`.png`·`.jpg`·`.jpeg`·`.webp`·`.gif`, 50MB 이하, 최대 3장; 초과 시 `exit 2`). 지정하면 내장 `image_gen` 대신 `image_edit` 도구를 호출한다(Grok 데몬 세션은 `--add-dir`를 받지 않고 `--cwd` 안에서만 세션을 열므로 디스패처는 `--cwd`만 전달한다). **단일 이미지 편집(`--input` 1장)은 Grok 내장 `image_edit`가 입력 이미지 비율로 출력을 고정하므로, `--input` 1장과 입력 비율과 다른 `--aspect-ratio`(`auto` 제외)를 함께 주면 spawn 전 `exit 2`로 거절**하고 「입력 그림 2장 이상, 또는 Codex/AGY 사용(`Pass 2 or more --input images, or use --vendor codex or --vendor agy`)」을 안내한다.
  - `--image-out <파일>`: `.png`·`.jpg`·`.jpeg`·`.webp` 목표 경로(`--count 2..4`이면 `<stem>-1<ext>`..`<stem>-N<ext>`). Grok 내장 도구가 세션 폴더(`~/.grok/sessions/.../images/`)에 JPEG를 먼저 저장하더라도 목표 경로 복사와 포맷 정합을 수행하며, 명시한 비율(`auto` 제외)과 픽셀 비율이 `0.5%` 넘게 어긋나면 원본을 `<stem>.original<ext>`에 보존한 뒤 로컬 `ffmpeg` 가운데 자르기(`center crop`)로 맞춘다.
  - `--count <1..4>`: Grok은 1회 CLI 실행 안에서 내장 병렬 `image_gen`/`image_edit` 도구 호출로 `1..4`장을 생성한다(범위 밖은 `exit 2`).
  - `--no-image-enhance`: 기본 켜짐인 `references/image-craft.md` 비파괴 프롬프트 개선 래퍼를 이번 호출에서만 끈다(상시 끄기는 `~/.second-opinion/config.json`의 `"imageEnhance": false`, 상세는 `SKILL.md` 「3b. 이미지 생성」).
  - `--background`: Grok 구독 CLI 도구 스키마에 배경 투명도 옵션이 없으므로 spawn 전 `exit 2`로 거절한다(`--no-host-hooks`도 codex·claude 전용이라 Grok에 넘기면 `exit 2` 거절).
  - **그림이 없을 때 까닭(`exit 4`)**: 거절·한도 소진으로 목표 그림이 없거나 회수된 그림이 `--count`보다 부족하면(`--image-out` 생략 1장 호출 포함) 검증된 JSON 봉투 `text`(UTF-16LE/BE BOM 포함)에서 가림·정규화한 `dispatch image answer` 한 줄(최대 1,024자)을 stderr에 출력한다(1 MiB stdout 캡처 대상 아님; 세부 규칙은 `SKILL.md` 「3b. 이미지 생성」).
- 이미지 생성 제어 옵션이 하나라도 있거나 기본 프롬프트 개선 래퍼로 본문이 바뀐 `image-generate` 호출은 원본 `--brief` 파일을 수정하지 않고 격리 임시 폴더에 프롬프트 파일을 만들어 `--prompt-file`로 넘긴 뒤 종료 시 삭제한다(CLI 제어 옵션 없이 `--no-image-enhance`·`"imageEnhance": false`·기래핑 입력으로 본문이 그대로인 호출은 원본 `--brief` 경로를 유지한다). 호출 후에는 `text` 보고만 믿지 말고 목표 파일 존재와 내용을 직접(`Read` 도구) 확인한다.

## 모델

예시는 `--model grok --effort medium`을 쓴다. 버전 없는 `grok`은 `grok models` 카탈로그의 최신 모델로 풀리도록 되어 있고, 규칙은 `plugins/second-opinion/skills/second-opinion/SKILL.md`의 「영수증 필드와 버전 없는 모델 이름 규칙 (정본)」 절이 정한다. 어느 ID로 풀렸는지는 `--dry-run`의 `modelRequested`→`model`과 영수증 `model`로 확인한다. 반환된 `modelUsage` 키 중 요청 모델과 맞는 키가 하나 이상 있어야 귀속으로 인정한다.
`--vendor`를 생략한 자동 라우팅은 카탈로그에 맞는 모델이 없으면 거절한다(exit 2). `--vendor grok`을 명시하면 이름이 Grok CLI에 쓴 그대로 갈 수 있다. 디스패처가 그 모델을 호출 전에 막지는 않으며, 받아들일지는 Grok CLI가 정한다.

## 복구

1. `executable_not_found` — 공식 install.ps1 재실행, 새 셸에서 PATH 확인, 또는 `%USERPROFILE%\.grok\bin\grok.exe` 존재 확인
2. 인증 실패 / `No auth credentials` — `grok login` 후 재시도 (Grok 1.0.67 기준)
3. 빈 JSON / usage 없음 — 구독 fail-closed. 전역 규율을 풀지 않는다
4. HTTP 403 `personal-team-blocked:spending-limit` / 크레딧 소진 — `auth-failed`/`user`로 분류해 크레딧·결제 확인을 안내한다(출력 검증 실패 시 `exit=4`, 자식이 비영 종료하면 해당 코드 유지; 1 MiB를 넘는 JSON 응답 본문은 검사하지 않는다). Grok JSON 응답은 UTF-16LE/BE BOM을 모두 디코딩하며, 홀수 바이트·잘린 버퍼는 예외 없이 `invalid-json`으로 fail-closed 처리한다.
