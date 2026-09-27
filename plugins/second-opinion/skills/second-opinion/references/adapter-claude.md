# adapter-claude — Claude Code reverse channel

## 리뷰 독립성과 중립 broker

dispatcher는 호출자의 실행 요청을 중립적으로 중계하며, 동일 호스트/벤더 호출 여부를 기계적으로 차단하지 않는다. 동일 벤더 호출 시 독립 리뷰 인정 여부는 caller(Madi 등)가 실제 기록된 영수증과 역할을 대조해 판정한다.

Claude Code 부모에서 실행할 때 dispatcher는 parent session marker `CLAUDECODE`를 child
환경에서만 제거한다. 그렇지 않으면 Claude CLI 자체의 nested-session 보호가 정당한
same-host 호출까지 거부한다. 다른 환경과 receipt의 caller 증거는 바꾸지 않는다.


## 정식 호출

raw `claude -p`나 셸 `timeout` wrapper를 직접 쓰지 않는다.

```bash
node "$CLAUDE_PLUGIN_ROOT/scripts/dispatch.mjs" --vendor claude --operation text \
  --brief brief.txt --cwd <작업 repo 또는 임시 dir> \
  --model opus --effort high \
  --out claude-result.json --err claude-stderr.txt
```

같은 실제 project cwd를 읽는 plan/review는 각각 `--mode plan|review`를 추가한다. 둘 다
native plan workflow를 켜지 않고 `Read,Glob,Grep` + 셸(git 조회·`node` 실행)로 번역되며, receipt의
`requestedMode`·`effectiveMode`는 각각 plan/review로 보존된다. mode 생략은 아래 full-access
default 호출이며 자동으로 plan/review가 되지 않는다. 즉 제한된 내장 도구 구성은 명시적
`--mode plan|review`뿐이고, 내장 도구를 좁히려면 반드시 mode를 명시해야 한다.

PowerShell도 동일한 `node ... dispatch.mjs` argv를 사용한다. brief 내용은 dispatcher가
바이트 그대로 stdin으로 전달하므로 `Get-Content | claude`를 조립하지 않는다.

- `--vendor`를 생략한 자동 라우팅은 Claude initialize control response의 모델 메타데이터를
  사용한다. 이 요청은 추론을 실행하지 않으며, dispatcher는 응답 중 모델 필드만 24시간
  cache에 저장하고 계정·조직 정보는 버린다. `--help` 문구를 모델 카탈로그로 해석하지 않는다.
- `opus`·`sonnet`·`fable`·`haiku`처럼 버전 없는 이름은 initialize metadata가 광고한 slug 중
  그 계열의 최신 버전으로 바꿔 전달한다(`opus` → `claude-opus-5-5`, `haiku` →
  `claude-haiku-4-5-20251001`). 영수증 `model`에 실제 버전이, `modelRequested`에 준 이름이
  남는다. 현재 metadata에서 발견한 family를 바탕으로
  `opus 5`·`opus 4.8` 같은 versioned 이름을 정규 ID로 만들며 고정 family 목록은 없다.
  AGY에도 정확한 `opus 4.6`·`sonnet 4.6` 항목이 있으므로 bare 입력은 AGY가 우선한다.
  Claude Code를 원하면 `--vendor`를 생략한 `Claude Code opus 4.6`, 또는
  `--vendor claude --model claude-opus-4-6`처럼 벤더를 고정한다. `Claude Code` 접두사는
  자동 라우팅 힌트이므로 명시적 `--vendor`의 `--model` 값에는 붙이지 않는다.
- `--model`과 `--effort`는 필수다. Claude CLI 2.1.215 기준 effort는
  `low | medium | high | xhigh | max`다.
- `--out`과 `--err`도 필수다. raw JSON·stderr가 증거 봉투의 backend output이 된다.
- `SECOND_OPINION_RECEIPT=<JSONL 경로>`를 설정하면 요청 모델·실제 model family·token
  usage·cost·exit·duration·invoked 여부를 한 행으로 묶는다.
- raw 영수증은 재현을 위한 `cwd`·출력 경로·process 식별자를 보존하므로 저장소 밖에 둔다.
  `SECOND_OPINION_PORTABLE_RECEIPT`는 raw와 독립적으로 opt-in하는 누적 JSONL sink다. 닫힌
  typed emitter가 raw를 필터링하지 않고 조립하므로 **디스패처가 소유한 locator 필드**가
  구조적으로 배제된다. 자유 형식 vendor 문자열에는 민감한 텍스트가 남을 수 있으므로 공개
  공유 전 내용을 검토해야 한다.
  완료된 dispatch는 설정된 각 sink에 append를 한 번씩 독립 시도한다. portable I/O 실패는
  경로 없는 고정 경고만 남기는 fail-open이며 다른 sink나 dispatch exit를 바꾸지 않는다.
  정규화 후 같은 경로 또는 이미 존재하는 같은 파일은 spawn 전 exit 2로 거부하지만, 이는
  보안 경계가 아닌 평범한 오설정 방지다. exit 집합은 `0`·`2`·`3`·`4`·`124` 그대로다.
  `ts`는 타임스탬프일 뿐 상관 키가 아니다. 원자성·동일 행수·순서·행별 짝짓기와 항상 두 행을 보증하지 않는다.
- Claude 결과가 exit 0이어도 빈 결과, 깨진 JSON, `is_error`, modelUsage 부재, 요청과 다른
  실제 model family는 exit 4로 fail-closed한다. raw output은 그대로 보존한다.
- safe mode의 보조 Haiku classifier도 `modelUsage`에 남을 수 있다. 요청 모델 검증은
  최대 output token을 낸 dominant model에 결속하며, 최대값이 다른 model family 사이에서
  동률이면 fail-closed한다. receipt의 `actualModels`에는 보조 모델까지 모두 보존한다.
- `modelUsage` key 끝의 `[1m]`은 Claude CLI의 ANSI 표시 아티팩트다. receipt에는 이를
  제거한 모델명을 기록한다.

## Timeout과 hang

Claude argv에는 짧은 작업 timeout을 넣지 않는다. dispatcher 기본 3600초는 정상 추론을
중단시키는 작업 예산이 아니라 비정상 hang을 회수하는 runaway backstop이다. **리뷰에 300초 같은
짧은 `--timeout`을 주지 말 것** — 30분을 넘는 리뷰도 있다. 백그라운드 job의
실행 상태와 `--err` 진행을 관찰한다. 도달하면
Windows에서는 `taskkill /T /F`, POSIX에서는 강제 종료로 자식 트리까지 회수하고 receipt
exit를 `timeout`으로 기록한다. 중단된 리뷰는 resume하지 않고 같은 brief로 처음부터 다시
실행한다. `exit 124`·빈 출력·영수증 부재는 리뷰 결과가 아니라 실패다.

## 도구 경계

| 호출 | requested/effective | 권한 | cwd |
|---|---|---|---|
| mode 생략 | `default/default` | 모든 기본 도구 + 비대화형 실행 | caller가 준 실제 cwd |
| `--mode plan` | `plan/plan` | `Read,Glob,Grep` + git·시험 셸 | 같은 실제 cwd |
| `--mode review` | `review/review` | `Read,Glob,Grep` + git·시험 셸 | 같은 실제 cwd |

default Claude child는 `--safe-mode --disable-slash-commands
--dangerously-skip-permissions --tools=default`인 **full-access 호출**이다. 기본 도구
전체(읽기·쓰기·편집·명령 실행)를 쓸 수 있고, headless라 권한을 물을 수 없으므로 비대화형
실행을 허용한다. 따라서 brief에 파일 경로와 저장소 조사 지시를 그대로 줄 수
있으며, 결과를 출력 텍스트에 실어 나를 필요가 없다.

제한된 도구 구성은 명시적 `--mode plan|review`뿐이다. 두 mode는
`--tools=Read,Glob,Grep,Bash,PowerShell`로 실제 project cwd를 탐색한다. native plan workflow는 켜지 않고
`--permission-mode bypassPermissions`를 붙여 셸 명령을 승인 대기 없이 실행한다.
Write·Edit·Agent는 제공하지 않지만 셸은 파일을 쓸 수 있으므로 filesystem 읽기 전용은 아니다.

### 리뷰어의 git 조회

리뷰어가 변경 이력과 시험 결과를 직접 확인하도록 plan/review에도 Bash/PowerShell을 제공한다.
두 이름은 플랫폼별 셸 등록을 지원한다. `--permission-mode bypassPermissions`로 명령을 승인
대기 없이 실행한다.

Write·Edit·Agent 도구는 제공하지 않지만 셸은 파일을 쓸 수 있다. 리뷰어의 쓰기를 금지하는 것은
brief의 지시다. 셸과 그 permission mode를 함께 없애려면 `--no-host-shell`을 쓴다. 기본 도구는
`--tools=Read,Glob,Grep`이고, `--host-skills`도 명시했다면 `Skill`은 남는다.

### 리뷰어의 시험 실행

열린 셸에서는 `git -C`와 PowerShell 변수·반복문, `node --test`를 포함한 명령을 직접 실행한다.
명령 모양별 거부를 피하기 위한 brief 안내는 필요하지 않다. 셸이 여는 쓰기 능력은 brief로 금지한다.

`--safe-mode`는 **`--host-skills`를 주지 않은 모든 호출**에 남는다. 이것은 **구성 격리**
(대상 프로젝트의 CLAUDE.md·hook·plugin·MCP 비활성)이지 filesystem sandbox가 아니며,
full-access와 공존한다 — `claude --help` 2.1.251은 customization 비활성만 설명하고 내장
도구에는 아무 말도 하지 않는다.

`--host-skills`를 주면 그 스위치 하나가 빠진다. 스킬을 열려면 다른 길이 없다 —
`--disable-slash-commands`의 정의문이 `claude --help` 2.1.251에서 **"Disable all skills"**
이고, `--safe-mode`도 skills를 따로 끄기 때문에 **둘 다** 빠져야 스킬이 산다. 그래서 그
스위치가 하던 일이 각각의 좁은 레버로 다시 세워진다.

| `--safe-mode`가 뭉쳐서 끄던 것 | 대체 레버 |
|---|---|
| hook | `--settings '{"disableAllHooks":true}'` — 인라인 `--settings`가 훅 게이트가 읽는 source 중 하나라 파일을 건드리지 않고 그 호출만 끈다 |
| MCP | `--strict-mcp-config` — `--mcp-config`를 주지 않으므로 서버가 하나도 남지 않는다 |
| CLAUDE.md | `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1` — `--safe-mode`가 스스로 세우던 값이라 이 갈래에서만 직접 세운다 |
| skill·plugin | 없앤다. 이것이 목적이다 |

`--host-skills` 갈래에서는 훅·문서 차단이 읽기 전용 mode뿐 아니라 **모든 mode에서 기본**이다.
`--safe-mode`가 사라진 뒤에는 호스트 설정을 막는 것이 그 레버들밖에 없기 때문이다. 켠 호출에는
`--tools`에 `Skill`이 더해진다 — 스킬이 살아 있어도 그 도구가 없으면 부를 수단이 없다.

`--host-mcp`는 `--host-skills`와 함께 호출자의 MCP 도구를 연다. plan/review에서 셸이 열려 있으면
들어온 MCP 도구도 승인 없이 실행된다. 셸을 닫으려면 `--no-host-shell`, MCP를 닫으려면
`--no-host-mcp`를 쓴다.

⚠ **`--host-skills`는 호출자의 권한 규칙도 열 수 있다.** `--safe-mode`가 빠지면 user settings의
`permissions.allow`가 자식에게 전달될 수 있다. 이 플래그를 쓸 때는 호출자 설정을 확인한다.

켤 때는 개인 스킬과 그 설명 텍스트도 함께 들어온다. 호출당 범위를 좁히는 스위치는 없다 —
`strictPluginOnlyCustomization`은 machine 단위 `managed-settings.json` 키라 호출마다 지정할 수
없다. 그래서 기본값은 off다.

권한 모델로 sandbox·worktree·snapshot·packet 분리·cwd 재작성은 사용하지 않는다.
권한은 오직 위 표의 mode별 flag 조합으로 결정되며, 자식은 항상 caller가 준 실제 cwd에서
실행된다.

## 비용

nested Claude 호출은 풀 세션이다. 모델과 effort를 생략하지 말고, 현재 검증에
필요한 최소 brief만 보낸다.

## 설치·복구

- 확인: `claude --version`
- 공식 native installer: Windows `irm https://claude.ai/install.ps1 | iex`
- native 기본 경로: `~/.local/bin/claude`
- 업데이트: `claude update`
- 인증: Pro/Max/Team/Enterprise 계정 필요

native·npm·winget을 섞지 않는다. Windows에서 `.cmd`/`.bat`만 발견되고 native
`claude.exe`가 없으면 dispatcher는 channel mixing으로 거부한다.
