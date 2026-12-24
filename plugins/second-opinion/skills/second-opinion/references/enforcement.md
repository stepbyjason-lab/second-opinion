# enforcement.md — 강제는 caller의 몫 (중개자는 차단하지 않는다)

second-opinion은 **중개(relay) 스킬**이다 — 요청을 외부 벤더로 넘기고 결과를 돌려줄 뿐, **caller가 벤더를 직접 부르는 것은 차단하지 않는다.** 디스패처(`scripts/dispatch.mjs`) 자신은 허용되지 않는 operation·mode·옵션 조합을 spawn 전에 거절하고(예: Codex `--mode plan`), 커맨드 정합성(예: Codex `image-generate`일 때만 `-s workspace-write`)을 보장하는 **도구**다.

"Claude가 벤더를 직접 부르지 말고 반드시 디스패처를 거치게" 강제하고 싶다면, 그건 **부르는 쪽(caller) 프로젝트의 정책**이다. 중개자가 온 머신에 전역으로 강제하면 다른 프로젝트(madi 등)의 정당한 codex/agy 직접호출까지 막는다 — 그래서 강제는 caller 스코프에서만 한다.

## caller가 자기 프로젝트에서 강제하는 법

강제를 원하는 프로젝트는 **자기 레포 스코프**에 PreToolUse 훅을 건다(Claude Code 2.1.323 기준).

### 1. 훅 입력 형태
PreToolUse 훅은 stdin으로 JSON을 받는다:

```json
{ "tool_name": "Bash", "tool_input": { "command": "timeout 280 codex exec - < brief.txt" } }
```

`tool_input.command`에서 명령 문자열을 꺼내 판정한다.

### 2. 최소 훅 스크립트 + 등록 (프로젝트 로컬)

훅 스크립트 — command를 읽어 직접호출이면 exit 2, 아니면 exit 0. 깨진 JSON 입력(`catch`)은 통과시킨다(fail-open). 모듈 import 실패나 탐지 함수 예외는 `catch` 밖이라 이 스크립트가 exit 0을 보장하지 않는다:

```js
// your-project/.claude/hooks/block-direct-vendor.mjs
import { detectDirectInference } from "./detect-vendor.mjs";  // (3)에서 복사한 탐지 로직 — `detectDirectInference`라는 이름으로 export
let raw = ""; for await (const c of process.stdin) raw += c;
let cmd = "";
try { cmd = JSON.parse(raw)?.tool_input?.command ?? ""; }
catch { process.exit(0); }                          // 깨진 입력 → 통과(fail-open)
if (detectDirectInference(cmd)) {                   // 벤더명(truthy) 반환 시 차단, null이면 통과
  process.stderr.write("Direct codex/agy/grok call blocked in THIS project — route through your dispatcher.\n");
  process.exit(2);
}
process.exit(0);
```

등록 — 프로젝트 훅 설정에 PreToolUse로 건다(예: `your-project/.claude/settings.json`의 `hooks` 키, Claude Code 2.1.323 기준):

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash|PowerShell",
        "hooks": [
          { "type": "command", "command": "node \"${CLAUDE_PROJECT_DIR}/.claude/hooks/block-direct-vendor.mjs\"" }
        ]
      }
    ]
  }
}
```

### 3. 탐지 로직 — 복사해서 쓴다 (import 아님)

탐지 참조 구현은 `scripts/core/enforcement.mjs`와 어댑터 선언(`scripts/adapters/codex.mjs`·`scripts/adapters/agy.mjs`·`scripts/adapters/grok.mjs`)이며, `scripts/vendor-policy.mjs`가 이를 묶은 `detectDirectInference(command)`를 re-export한다. 모델은 **default-deny**다 — codex/agy/grok 실행 자체를 기본 차단하고, 관리 서브커맨드(`login`·`--version`·`models` 등)와 `--help`/`--version` 같은 정보 조회는 통과시킨다. 어느 조합이 통과하는지는 그 함수가 정본이다. codex는 bare 호출·`review`·`resume`·`fork`·추론전용 플래그(`-m`/`-i` 등)로도 추론을 돌리므로 이 진입점도 차단 대상이다. Grok은 `$grok`/`${grok}` 변수형과 `--prompt-file` 추론도 같은 default-deny다. 셸 구분자·투명 wrapper(`timeout`·`env` 등)·셸 wrapper(`bash -lc`·`cmd /c`·`powershell -Command`) 재귀·패키지 러너(`npx`·`pnpm exec` 등)·heredoc 본문 제외·`codex sandbox`/`codex cloud exec` 커맨드 캐리어까지 판정해 벤더명 또는 null을 돌려준다. 다만 `codex sandbox linux -- codex exec -`처럼 플랫폼 하위 명령이 `sandbox` 바로 뒤에 오면 그 토큰을 실행 명령으로 읽어 안쪽 `codex`까지 가지 못하고 null을 돌려준다.

**그 파일을 직접 import하지 말 것.** 플러그인은 호스트가 버전별 캐시 경로(예: Claude Code는 `~/.claude/plugins/cache/second-opinion/second-opinion/<버전>/scripts/vendor-policy.mjs`)에 설치하므로 버전이 오르면 그 경로가 깨질 수 있다. 대신 `scripts/core/enforcement.mjs` 전체와 세 어댑터의 `CODEX_ENFORCEMENT_SPEC`·`AGY_ENFORCEMENT_SPEC`·`GROK_ENFORCEMENT_SPEC`(그 선언이 쓰는 상수·함수 포함)을 **네 레포로 복사**하고, `export const detectDirectInference = createDirectInferenceDetector(() => [세 spec]);`로 묶어(위 예시의 `./detect-vendor.mjs`) 직접 관리하라.

### 4. 한계 (공시)

이 탐지는 **부주의 방지용**이지 적대적 우회에 대한 보증이 아니다. 정적 파서라 다음은 못 잡는다: 셸 별칭(`Set-Alias cx codex`), PowerShell `-EncodedCommand`(base64로 인코딩된 명령), 스크립트 파일 안에 숨긴 간접 호출. 관리 서브커맨드 allowlist는 벤더 CLI가 새 서브커맨드를 추가하면 재검증이 필요하다.

## 경계

이 훅은 **그 프로젝트에서만** 발동한다. 다른 프로젝트의 codex/agy/grok 직접호출은 건드리지 않는다 — 그게 중개자와 caller-강제의 올바른 스코프다.
