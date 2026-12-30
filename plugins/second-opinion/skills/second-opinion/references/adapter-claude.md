# adapter-claude — Claude Code reverse channel

## 리뷰 독립성과 중립 broker

dispatcher는 호출자의 실행 요청을 중립적으로 중계하며, 동일 호스트/벤더 호출 여부를 기계적으로 차단하지 않는다. 동일 벤더 호출 시 독립 리뷰 인정 여부는 호출자가 실제 기록된 영수증과 역할을 대조해 판정한다.

Claude Code 부모에서 실행할 때 dispatcher는 parent session marker `CLAUDECODE`를 child
환경 복사본에서 제거한다. 그렇지 않으면 Claude CLI 자체의 nested-session 보호가 정당한
same-host 호출까지 거부할 수 있다. child에는 설정된 receipt sink 경로
(`SECOND_OPINION_RECEIPT`·`SECOND_OPINION_PORTABLE_RECEIPT`)를 넘기지 않고, 문서 격리 변수
`CLAUDE_CODE_DISABLE_CLAUDE_MDS`는 호출이 정한 값으로 맞춘다. 부모 환경과 receipt의
caller 증거는 바꾸지 않는다.


## 정식 호출

raw `claude -p`나 셸 `timeout` wrapper를 직접 쓰지 않는다.

```bash
node "$CLAUDE_PLUGIN_ROOT/scripts/dispatch.mjs" --vendor claude --operation text \
  --brief brief.txt --cwd <작업 repo 또는 임시 dir> \
  --model opus --effort high \
  --out claude-result.json --err claude-stderr.txt
```

예시의 `--model opus`는 그 계열의 최신 카탈로그 모델로 풀리도록 되어 있다. 다른 가족은 `sonnet`·`fable`·`haiku`다. 어느 ID로 풀렸는지는 `--dry-run`의 `modelRequested`→`model`과 영수증 `model`에서 확인하고, 규칙은 `plugins/second-opinion/skills/second-opinion/SKILL.md`의 「영수증 필드와 버전 없는 모델 이름 규칙 (정본)」 절이 정한다.

같은 실제 project cwd를 읽는 plan/review는 각각 `--mode plan|review`를 추가한다. 둘 다
native plan workflow를 켜지 않고 기본적으로 `Read,Glob,Grep` + 셸(git 조회·`node` 실행)로 번역된다
(`--no-host-shell`이면 셸이 빠지고 `--host-skills`이면 `Skill`이 더해진다). receipt의
`requestedMode`·`effectiveMode`는 각각 plan/review로 보존된다. mode 생략은 아래 full-access
default 호출이며 자동으로 plan/review가 되지 않는다. Write·Edit를 빼는 읽기 전용 도구 제한은
명시적 `--mode plan|review`뿐이고, 쓰기 모드(`--mode` 생략)에서 내장 도구를 파일 편집 7종
(`Read,Edit,Write,Glob,Grep,Bash,PowerShell`)으로만 좁히려면 `--file-edit-tools`를 쓴다.

PowerShell도 동일한 `node ... dispatch.mjs` argv를 사용한다. brief 내용은 dispatcher가
바이트 그대로 stdin으로 전달하므로 `Get-Content | claude`를 조립하지 않는다.

- Claude 카탈로그는 Claude initialize control response의 모델 메타데이터에서 얻는다. 이 요청은 추론을 실행하지 않으며, dispatcher는 응답 중 모델 필드만 24시간 cache에 저장하고 계정·조직 정보는 버린다. `--help` 문구를 모델 카탈로그로 해석하지 않는다.
- 모델 이름 해석은 위 정본 절이 정한다. Claude를 고르려면 `--vendor claude --model opus`로 벤더와 가족 이름을 준다. `Claude Code` 접두사는 자동 라우팅 힌트라 명시적 `--vendor`의 값에 붙이지 않는다.
- `--model`과 `--effort`는 필수다. 디스패처가 받는 effort는
  `low | medium | high | xhigh | max`다.
- `--out`과 `--err`도 필수다. raw JSON·stderr가 증거 봉투의 backend output이 된다.
- 기본 호출은 `--no-session-persistence`를 붙여 Claude CLI의 세션 기록을 남기지 않는다. `--keep-session`(claude 전용, 값 없는 불리언 플래그)을 주면 `--no-session-persistence`를 생략해 Claude CLI가 세션 기록(jsonl)을 남긴다. 다른 벤더에 주면 spawn 전에 exit 2로 거절되며, 격리 축이 아니므로 `hostIsolation`·`isolationNotice`는 바뀌지 않고 raw 영수증 `argv`에만 `--no-session-persistence` 유무가 반영된다.
- 기본 호출은 `--tools=default`로 내장 도구 전체를 연다. `--file-edit-tools`(claude 전용, `--mode` 생략 전용, 값 없는 불리언 플래그)를 주면 `--tools=Read,Edit,Write,Glob,Grep,Bash,PowerShell`만 열어 웹 검색·서브에이전트·Notebook 도구를 뺀다. `--host-skills`와 함께 써도 `Skill`을 암묵 추가하지 않고 정확히 이 7개 도구만 허용하며, `--keep-session`과 병용할 수 있다. 다른 벤더나 `--mode plan`·`--mode review`에 주면 spawn 전에 exit 2로 거절된다. `hostIsolation.argv`(raw·portable 영수증)와 raw 영수증 `argv`에는 바뀐 `--tools=...` 항목만 반영되고 `hostIsolation.env`·`isolationNotice`는 바뀌지 않는다.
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
  보안 경계가 아닌 평범한 오설정 방지다. 디스패처 자체의 exit 집합은 `0`·`2`·`3`·`4`·`124`(실패한 벤더 자식은 자기 코드, 예: `1`)이고,
  자식이 exit 0으로 끝났고 결과 검증·`--expect-output` 검사도 통과한 호출에 한해 plan/review의
  변경 관측·관측 실패에는 각각 `5`·`6`이, `bypassPermissions`를 요청한 claude 호출의 실제 권한 모드가
  다르거나 확인되지 않으면 `7`이 추가된다.
  `ts`는 타임스탬프일 뿐 상관 키가 아니다. 원자성·동일 행수·순서·행별 짝짓기와 항상 두 행을 보증하지 않는다.
- Claude 결과가 exit 0이어도 빈 결과, 깨진 JSON, `is_error`, modelUsage 부재, 요청과 다른
  실제 model family는 exit 4로 fail-closed한다. `--out`에는 받은 출력을 쓰되, stream-json으로 부르는 호출(기본 호출·셸을 연 plan/review)은 파싱된 `result` 한 줄만 쓰므로 깨진 stream 원문이나 result 없는 stream 전체는 남지 않는다.
- safe mode의 보조 Haiku classifier도 `modelUsage`에 남을 수 있다. 요청 모델 검증은
  최대 output token을 낸 dominant model에 결속하며, 최대값이 다른 model family 사이에서
  동률이면 fail-closed한다(output token 최대값이 없으면 모든 모델을 대조한다). 검증이 통과했을 때와 실패했을 때 영수증에 무엇이 남는지는 위 정본 절이 정한다.
- `modelUsage` key 이름의 터미널 색 코드 조각은 지우고 대조한다. 영수증의 실제 모델 기록은 `plugins/second-opinion/skills/second-opinion/SKILL.md`의 「영수증 필드와 버전 없는 모델 이름 규칙 (정본)」 절이 정한다.

## Timeout과 hang

Claude argv에는 짧은 작업 timeout을 넣지 않는다. dispatcher 기본 3600초는 정상 추론을
중단시키는 작업 예산이 아니라 비정상 hang을 회수하는 runaway backstop이다. **리뷰에 300초 같은
짧은 `--timeout`을 주지 말 것** — 30분을 넘는 리뷰도 있다. 백그라운드 job의
실행 상태와 `--err` 진행을 관찰한다. 도달하면
직접 자식에게 종료 신호를 보내고, 유예 뒤에도 남으면 Windows에서는 `taskkill /T /F`(실패는 무시하는
best effort), POSIX에서는 직접 자식에게만 `SIGKILL`을 보낸 뒤 exit 124로 닫고 receipt
exit를 `timeout`으로 기록한다. 자식의 하위 프로세스가 남을 수 있어 트리 회수는 보장하지 않는다. 중단된 리뷰는 resume하지 않고 같은 brief로 처음부터 다시
실행한다. `exit 124`·빈 출력·영수증 부재는 리뷰 결과가 아니라 실패다.

## 도구 경계

| 호출 | requested/effective | 권한 | cwd |
|---|---|---|---|
| mode 생략 | `default/default` | 모든 기본 도구(`--file-edit-tools` 지정 시 파일 편집 도구 7종만) + 비대화형 실행 요청(host 설정이 막으면 적용되지 않을 수 있음) | caller가 준 실제 cwd |
| `--mode plan` | `plan/plan` | `Read,Glob,Grep` + git·시험 셸(`--no-host-shell`이면 셸 없음, `--host-skills`면 `Skill` 추가) | 같은 실제 cwd |
| `--mode review` | `review/review` | `Read,Glob,Grep` + git·시험 셸(`--no-host-shell`이면 셸 없음, `--host-skills`면 `Skill` 추가) | 같은 실제 cwd |

default Claude child는 기본 호출에서 `--safe-mode --disable-slash-commands
--dangerously-skip-permissions --tools=default`(`--file-edit-tools` 지정 시 `--tools=Read,Edit,Write,Glob,Grep,Bash,PowerShell`)인 **full-access 호출**이다(`--host-skills`를 주면
앞의 두 스위치는 빠진다). 기본 도구 전체(`--file-edit-tools` 지정 시 파일 편집 도구 7종 `Read,Edit,Write,Glob,Grep,Bash,PowerShell`만)를 쓸 수 있고, headless라
권한을 물을 수 없으므로 비대화형 실행을 요청한다. host 설정이 bypass를 막으면 요청이 적용되지 않을
수 있다(아래 「호스트 설정이 권한 모드를 바꿀 때」). 따라서 brief에 파일
경로와 저장소 조사 지시를 그대로 줄 수 있으며, 결과를 출력 텍스트에 실어 나를 필요가 없다.

Write·Edit를 빼는 읽기 전용 도구 제한은 명시적 `--mode plan|review`뿐이다(쓰기 모드인 `--mode` 생략에서
파일 편집 도구 7종으로만 좁히려면 `--file-edit-tools`를 쓴다). 두 mode는 기본적으로
`--tools=Read,Glob,Grep,Bash,PowerShell`로 실제 project cwd를 탐색한다(`--no-host-shell`이면
`--tools=Read,Glob,Grep`만, `--host-skills`이면 `Skill`이 더해진다). native plan workflow는 켜지 않고
셸이 열린 호출에는 `--permission-mode bypassPermissions`를 붙여 셸 명령을 승인 대기 없이 실행하도록 요청한다.
Write·Edit·Agent는 제공하지 않지만 셸은 파일을 쓸 수 있으므로 filesystem 읽기 전용은 아니다.

### 리뷰어의 git 조회

리뷰어가 변경 이력과 시험 결과를 직접 확인하도록 plan/review에도 기본으로 Bash/PowerShell을 제공한다
(`--no-host-shell`이면 제공하지 않는다). 두 이름은 플랫폼별 셸 등록을 지원한다.
셸이 열린 호출은 `--permission-mode bypassPermissions`로 명령을 승인 대기 없이 실행하도록 요청하며, host 설정이 막으면
적용되지 않을 수 있다.

Write·Edit·Agent 도구는 제공하지 않지만 셸은 파일을 쓸 수 있다. 직접 파괴 명령 규칙은
나열된 명령만 거부하며, 거부 목록에 없는 쓰기는 host 권한이 허용하는 한 실행된다. brief의 금지 지시와
사후 관측이 나머지를 맡되, 사후 관측은 cwd Git 작업 트리 안의 변경만 센다(아래 「리뷰 셸 안전과 사후 관측」). 셸과 그 permission mode를 함께 없애려면 `--no-host-shell`을 쓴다. 기본 도구는
`--tools=Read,Glob,Grep`이고, `--host-skills`도 명시했다면 `Skill`은 남는다.

### 리뷰어의 시험 실행

열린 셸에서는 `git -C` 읽기·`git merge-base`·`git merge-tree`, PowerShell 변수·반복문, `node --test`를 포함한 명령을 직접 실행한다.
읽기·시험을 열기 위한 brief 안내는 필요하지 않다. 직접 파괴 명령은 거부되고 다른 쓰기는 brief와 사후 관측이 맡는다(Claude Code 2.1.283 기준).

`--safe-mode`는 **`--host-skills`를 주지 않은 모든 호출**에 남는다. 이것은 **구성 격리**
(대상 프로젝트의 CLAUDE.md·hook·plugin·MCP 비활성)이지 filesystem sandbox가 아니며,
full-access와 공존한다 — `claude --help`는 customization 비활성만 설명하고 내장
도구에는 아무 말도 하지 않는다(Claude Code 2.1.323 기준).

`--host-skills`를 주면 그 스위치 하나가 빠진다. 스킬을 열려면 다른 길이 없다 —
`--disable-slash-commands`의 정의문이 `claude --help`에서 **"Disable all skills"**
이고, `--safe-mode`도 skills를 따로 끄기 때문에 **둘 다** 빠져야 스킬이 산다. 그래서 그
스위치가 하던 일이 각각의 좁은 레버로 다시 세워진다(아래 레버 플래그의 존재는 Claude Code 2.1.323 기준으로 확인했다).

| `--safe-mode`가 뭉쳐서 끄던 것 | 대체 레버 |
|---|---|
| hook | `--settings '{"disableAllHooks":true}'` — 인라인 `--settings`가 훅 게이트가 읽는 source 중 하나라 파일을 건드리지 않고 그 호출만 끈다 |
| MCP | `--strict-mcp-config` — `--mcp-config`를 주지 않으므로 서버가 하나도 남지 않는다 |
| CLAUDE.md | `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1` — `--safe-mode`가 스스로 세우던 값이라 이 갈래에서만 직접 세운다 |
| skill·plugin | 대체 레버 없음 — `--safe-mode`와 `--disable-slash-commands`를 둘 다 빼서 skill과 plugin이 살아 있게 하는 것이 이 플래그의 목적이다 |

`--host-skills` 갈래에서는 훅·문서 차단이 읽기 전용 mode뿐 아니라 **모든 mode에서 기본**이다.
`--safe-mode`가 사라진 뒤에는 호스트 설정을 막는 것이 그 레버들밖에 없기 때문이다. 켠 plan/review 호출에는
`--tools`에 `Skill`이 더해진다 — 스킬이 살아 있어도 그 도구가 없으면 부를 수단이 없다. mode를 생략한
호출은 `--tools=default`(`--file-edit-tools` 지정 시 정확히 7개 파일 편집 도구만 유지)라 `Skill`을 따로 더하지 않는다.

`--host-mcp`는 `--host-skills`와 함께 호출자의 MCP 도구를 연다. plan/review에서 셸이 열려 있으면
들어온 MCP 도구도 승인 없이 실행된다. 셸을 닫으려면 `--no-host-shell`, MCP를 닫으려면
`--no-host-mcp`를 쓴다(Claude Code 2.1.323 기준).

⚠ **`--host-skills`는 호출자의 권한 규칙도 열 수 있다.** `--safe-mode`가 빠지면 호스트 설정의 `permissions.allow`·`deny`가
자식 `claude -p`에도 병합돼 적용된다. `permissions.allow`도 bypass가 막혀 다른 모드로 돌 때
승인 없이 실행되는 범위에 영향을 줄 수 있다. `permissions.deny`는 리뷰어 셸에도 적용되어 디스패처의 직접 파괴 명령 거부 규칙과 합쳐진다(Claude Code 2.1.323 기준).
`permissions.disableBypassPermissionsMode`와 `defaultMode`는 아래 절처럼 요청한 권한 모드를 바꾼다(Claude Code 2.1.323 기준).
이 플래그를 쓸 때는 호출자 설정을 확인한다. 호스트 설정이 막지 않는 한 디스패처의 거부 규칙과
`bypassPermissions`는 `--host-skills`에서도 기본 갈래와 같게 동작한다.

### 호스트 설정이 권한 모드를 바꿀 때

호스트 Claude 설정에 `permissions.disableBypassPermissionsMode: "disable"`이 있으면 디스패처가 넘긴
`--permission-mode bypassPermissions`(또는 `--dangerously-skip-permissions`)는 적용되지 않는다. 자식은
병합된 설정의 `defaultMode`로 돌기 때문에 셸 명령이 거부되는데도 호출은 exit 0으로 끝날 수 있다.

디스패처는 설정 파일을 읽어 추측하지 않는다. `bypassPermissions`를 요청한 모든 호출(셸을 연 plan/review,
`--mode`를 생략한 호출)에서 claude를 `--output-format stream-json --verbose`로 부르고, 시작 이벤트
(`system/init`)의 `permissionMode`를 요청한 값과 비교한다.

- 같다 — 호출자에게 달라지는 것이 없다. `--out`은 결과 줄 한 줄과 줄바꿈으로 지금과 같은 형식이고,
  `--expect-output`·`--expect-output-file`은 검증된 JSON의 `result` 저자 본문만 검사한다. 앞뒤 공백을 뺀 한 줄이
  token과 정확히 같거나 백틱 한 쌍으로 감싼 token일 때만 센다. 문장 속 언급·부정문·목록·같은 줄의 다른 글자는
  세지 않고 마크다운 인용(`>`) 줄과 펜스 코드블록(```` ``` ````·`~~~`) 안의 줄도 세지 않으며(인용 줄은 바깥 펜스를 열거나 닫지 않음), 도구 결과·다시 흘러나온 입력·다른 JSON 필드도 제외한다. 표시가 없으면 exit 4이며 본문에 언급만 된 이름은
  stderr의 `mentioned without marker line`으로 따로 알린다. exit·stderr·영수증 필드도 그대로다(단 `--mode`를
  생략하고 `--host-skills --host-hooks --host-mcp --host-docs`로 모든 호스트 격리 축을 연 호출은 별도
  `[dispatch] 격리 없음` stderr 줄과 `isolationNotice: "격리 없음"` 영수증 필드가 붙는다. raw 영수증의 `argv`와
  dry-run에는 바뀐 출력 형식 인자가 그대로 보인다).
- 다르다 — exit 7. stderr에 `dispatch permission mode differs: requested bypassPermissions, the child reported <실제 모드>`가 나온다.
- 확인 못 한다(시작 이벤트나 `permissionMode`가 없음) — 같은 exit 7. stderr는
  `dispatch permission mode unconfirmed`로 「다름」과 구별해 적는다.

다르거나(exit와 무관하게) 확인 못 했을 때(호출이 달리 실패하지 않았을 때만) raw·portable 영수증에 `permissionMode {requested, actual, status}`가 더해진다
(`status`는 `different`·`unconfirmed`이고 확인 못 하면 `actual`은 `null`). 자식이 실패했거나 결과 검증·
`--expect-output` 검사로 exit 4가 됐으면 그 exit를 유지하고, 그 밖에는 7이 작업 트리 관측의 5·6보다
앞선다. 관측 결과는 영수증에 그대로 남는다. `--no-host-shell` 호출은 bypass를 요청하지 않아 이
확인을 받지 않는다. 시작 이벤트의 나머지(계정·경로 정보)는 `--out`·영수증·stderr 어디에도 저장하지 않고,
결과 줄이 없으면 `--out`에 이벤트 흐름을 대신 쓰지 않는다.

켤 때는 개인 스킬과 그 설명 텍스트도 함께 들어온다. 호출당 범위를 좁히는 스위치는 없다 —
`strictPluginOnlyCustomization`은 managed settings 전용 키라 `--settings`로도 호출마다 지정할 수
없다(Claude Code 2.1.323 기준). 그래서 기본값은 off다.

권한 모델로 sandbox·worktree·snapshot·packet 분리·cwd 재작성은 사용하지 않는다.
요청하는 권한은 위 표의 mode별 flag 조합과 host 격리 스위치(`--no-host-shell`·`--host-skills` 등)로
정해지고, 실제 적용되는 권한 모드는 host 설정에 따라 달라질 수 있다. 자식은 항상 caller가 준 실제
cwd에서 실행된다.

## 비용

nested Claude 호출은 풀 세션이다. 모델과 effort를 생략하지 말고, 현재 검증에
필요한 최소 brief만 보낸다.

## 설치·복구

Claude Code 2.1.323 기준:
- 확인: `claude --version`
- 공식 native installer: Windows `irm https://claude.ai/install.ps1 | iex`
- native 기본 경로: `~/.local/bin/claude`
- 업데이트: `claude update`
- 인증: Pro·Max·Ultra·Team·Enterprise 또는 Console 계정 필요

native·npm·winget을 섞지 않는다. Windows에서 `.cmd`/`.bat`만 발견되고 native
`claude.exe`가 없으면 dispatcher는 channel mixing으로 거부한다.

## 리뷰 셸 안전과 사후 관측

Claude plan/review 셸은 직접 `git push/reset/clean/checkout/restore/switch/rm/commit/merge/rebase`, `branch -d/-D/--delete`, 변경 `stash`(인자 없음·옵션으로 시작하는 형태·push/save/pop/apply/drop/clear/branch), PowerShell `Remove-Item`·`rm/del/ri/erase/rd/rmdir`, Bash `rm/rmdir`를 거부한다. `git stash`의 help·version 형태(`-h`·`--help`·`--version`)도 거부된다 — argv 여유를 지키려는 의도된 대가이며, 도움말은 `git help stash`로 본다. `&`·`;`·파이프 조각도 거부하고 그 줄 전체를 막아 `permission_denials`에 남긴다. 다음 명령은 계속된다. git 읽기(`diff/log/status/show/rev-parse/blame/ls-files`, 브랜치 목록, stash list/show, `git -C` 읽기), PowerShell 읽기·파이프, `node --test`·`node`·`node -e`, `Set-Content`·`Out-File`·리다이렉트·`New-Item`·`Copy-Item`·`Move-Item` 쓰기는 승인 없이 된다. 중첩 `cmd`/PowerShell/Node, .NET 삭제, 변경 하위 명령 앞의 `git -C`/`git -c`는 직접 규칙을 우회한다. 나머지는 brief 금지 지시와 사후 관측이 맡는다. `--no-host-shell`은 셸과 permission mode를 제거한다.

모든 벤더의 live plan/review는 cwd Git 작업 트리 전후를 비교한다. 생김·바뀜·지워짐·스테이징과 HEAD·브랜치 변경을 세며 기존 미커밋 파일은 다시 바뀔 때만 센다. 이 호출 자신의 `--out`·`--err`와 영수증 파일, 무시 파일, 끝나기 전 원복된 변경은 제외된다. 추적하지 않는 중첩 Git 저장소·하위 모듈의 안쪽은 관측·복사하지 않는다. 커밋된 상태 그대로인 파일은 호출 전에 복사하지 않고 변경·삭제 때 호출 시작 시 커밋에서 Git이 되살린 내용을 보존한다. 줄바꿈·필터 변환 때문에 이 보존본은 호출 전 작업 트리 바이트와 다를 수 있다. 기존 미커밋 파일과 추적되지 않는 파일의 보존본은 호출 전 바이트 그대로다. 결과는 `unchanged`·`changed`·`unavailable`(Git 아님)·`failed`(이유)이고, 변경 관측은 누가 바꿨는지 판정하지 않는다. raw 영수증에는 경로·종류·HEAD/브랜치 전후·실패 이유·바뀌거나 지워진 파일의 호출 전 내용 보존본 위치(기존 미커밋 내용 포함)가 남는다. 관측 실패에서도 이미 떠 둔 보존본은 남긴다. 보존본이 남은 호출은 `~/.second-opinion/worktree-preservations.jsonl`에 그 위치와 시각을 쌓는다. 로그 쓰기 실패는 관측 결과와 경로를 지우지 않고 따로 알린다. 완료된 관측에서는 변경 관측으로 센 보존본만 남고 자동 복원하지 않는다. portable 영수증에는 결과와 변경 경로 수만 남으며 경로·보존본·실패 이유는 없다. `changed`는 stderr 한 줄에 결과·개수와 HEAD·브랜치 변화를, `failed`는 결과·이유를 알린다. 자식이 exit 0으로 끝나고 결과 검증·`--expect-output` 검사도 통과했으면 exit 5/6으로 기존 0·2·3·4·124와 구별되고(실제 권한 모드가 다르거나 확인되지 않아 exit 7이 되면 7이 앞선다), 자식 실패·타임아웃·exit 4(결과 검증·출력 검사 실패)이면 그 exit을 유지하고 관측 결과는 영수증에 남는다. `--out`은 그대로다. mode 생략·`--dry-run`에는 관측 결과가 없다.

무시 파일, 추적하지 않는 중첩 Git 저장소·하위 모듈의 안쪽, cwd Git 저장소 밖 파일은 관측·보존하지 않아 이 기능으로 호출 전 내용을 되찾을 수 없다.
