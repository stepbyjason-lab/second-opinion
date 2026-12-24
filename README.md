# second-opinion

**English** | [한국어](./README.ko.md)

![License: MIT](https://img.shields.io/badge/license-MIT-green) ![Claude Code plugin](https://img.shields.io/badge/Claude_Code-plugin-blue) ![Version](https://img.shields.io/badge/version-0.9.31-informational)

**Use other AI vendors from inside Claude Code — in plain language.**
Second opinions, task offloading, and vendor capabilities like image generation and audio/video inspection.
Subscription vendors: Codex, Antigravity, Claude, Grok (SuperGrok OAuth, checked on Grok 1.0.5), and Devin.

> "Have Codex review this auth logic."
> "Ask Gemini to poke holes in this plan."
> "Have Codex generate an image of the logo concept."
> "I'm low on Claude quota — offload this translation to Gemini."

No slash commands to memorize. No context switching. You say it; Claude follows the skill's routing guidance
(the dispatcher never classifies a task; with `--vendor` omitted it picks only the vendor that owns the model name you gave).

Three ways people use it:

1. **Opinions** — cross-vendor reviews that break through shared blind spots (the flagship use, and the origin of the name)
2. **Capacity** — offload work to a vendor's quota when you choose to (the skill never decides this for you)
3. **Capabilities** — vendor-specific features; image generation (`--operation image-generate` with `--aspect-ratio`, Codex `--background`, `--input` reference images, `--image-out`, and `--count 1..4`, plus automatic `<stem>.original<ext>` backup and local `ffmpeg` center crop whenever a generated image's pixel ratio drifts from an explicit non-`auto` `--aspect-ratio`) is supported on Codex, AGY (Nano Banana 3), and Grok, and audio/video inspection (`--operation media-analyze --input <file>`) is supported on Codex (`--model astra` via subscription `codex app-server --stdio`: native direct audio input, while video inspection is keyframe-and-extracted-audio inspection recorded verbatim as `키프레임과 추출 오디오로 본 검수` in `mediaInspection`) and AGY

## Why cross-vendor?

Switching vendors is a different *axis* of verification than adding more lenses —
and this skill opens that axis with one sentence.

## What you get

### Unified generation API

Consumer projects can call `dispatch.mjs --request-json <file> --response-json <file>`.
(Give a full model ID there: family names such as `luna` or `grok` are not expanded. Providers `claude` and `agy`
are not supported on `--request-json`; the call is refused before anything starts, so use `--vendor claude` or
`--vendor agy`.)
That request keeps `system` and `user` in separate JSON fields and names only the
requested provider/model. The dispatcher never changes provider: it applies bounded
same-provider retries only (`max_retries` defaults to 5, range 0–16), with 2-second
exponential backoff capped at 60 seconds and full jitter. Without `Retry-After`, each
wait is sampled from zero through the planned backoff; with it, the scheduling value
(capped at 3600 seconds) is the lower bound and the upper bound is the larger of the
plan and that lower bound.
`silence_timeout_seconds` is the payload-silence threshold (default 600, range 1–3600).
In an SSE stream, transport heartbeats (JSON events typed `heartbeat`, `ping` or `keepalive`), SSE comments, empty
`data:` fields, `[DONE]`, and whitespace do not reset it; any other non-empty `data:` payload that
parses as JSON does (an unparseable one fails the call). A non-stream HTTP body resets it on any non-blank bytes. Legacy `connect_timeout_seconds` and
`read_timeout_seconds` remain accepted as silence-threshold aliases, with the larger
value used when both are present. An explicit `silence_timeout_seconds` takes precedence.
`timeout_seconds` is optional: when supplied it is the caller's total elapsed-time
deadline, and when omitted there is no caller total-time cap. The dispatcher retains a
60-minute (3600-second) cost backstop, excluding retry sleeps from that cost clock.
Among successfully parsed JSON/SSE bodies, only text that exists as a string but is empty (or
only whitespace) is a transient vendor failure and is retried; HTTP 429/5xx, network errors and
connect/read timeouts are retried as well. Missing or non-string text (including
`content: null`) and malformed JSON/SSE remain permanent invalid responses (a Gemini part
whose text is not a string counts as empty; in a stream, once text has arrived, a later part
whose text is not a string is skipped).
The Gemini provider drops parts marked `thought: true` (the model's reasoning) from the
answer, in non-stream and stream text alike; a response that holds only thought parts
counts as empty and is retried.
Cross-provider routing and budgets belong to the caller; a request containing `budget`
is rejected. Every API attempt receives the unchanged `max_completion_tokens` value.
The response reports the requested `provider`/`model`, `model_reported`, normalized
`usage`, raw provider stop signals, and `attempts`; there is no `fallback_chain`.
HTTP responses may succeed with `usage: null` when their reported model supplies
attribution; subscription adapters still fail closed when usage is their only
attribution channel. An HTTP-reported model, trimmed of surrounding whitespace, must equal the requested model.
Streaming publishes only the accepted attempt and caps accepted pre-publication content
at 16 MiB (with the existing 8 MiB incomplete-frame and 64 MiB total-stream guards).
Provider base overrides must stay on the provider's trusted HTTPS origin and redirects
are rejected. The response target is atomically replaced and cannot alias the request,
provider env file, or either receipt sink. Both HTTP and subscription generation write
configured raw and closed-portable receipts. HTTP failure responses and raw receipts
record `retryAfter` of the final attempt of a failed call (none when a retry later succeeds; how to read it: `plugins/second-opinion/skills/second-opinion/SKILL.md`, section 「영수증 필드와 버전 없는 모델 이름 규칙 (정본)」).

In the failure vocabulary, payload-silence failures report `failureActor: "vendor"`; only an
explicit caller deadline reports `"caller"`, while the 3600-second cost backstop reports
`"dispatcher"`. Retry waits are also intentionally different from call to call.

On the HTTP transport a very low `max_completion_tokens` can leave no text and exhaust
same-provider retries; a subscription (CLI) provider records the value but does not apply it to
the CLI. A subscription empty-output retry launches the CLI again, for up to `1 + max_retries` processes
(six with the default), so lower `max_retries` when repeated CLI launches are not worth that
diagnostic cost.

- **Natural-language triggers** — "review this with Codex", "ask Gemini",
  "get a second opinion", "cross-check this with another AI". Korean triggers work too.
- **Suggested vendor routing** when you don't name one (the skill's guidance to Claude, not a
  dispatcher classifier):

| Task | Routed to |
|---|---|
| Code review, technical audit, "find what I missed" | **Antigravity** (Gemini) |
| Fast multi-angle checks, document review, high-volume calls | **Antigravity** (Gemini) |
| Decisions that really matter | **Antigravity + Codex in parallel**, then compared |

- **Known gotchas, and what is done about each.**

| Gotcha | How the skill handles it |
|---|---|
| `agy -p "<text>"` **hangs forever** if stdin isn't closed (agy 1.1.1), and argv caps the brief at about **32,767 chars** (the Windows CreateProcess command-line limit) | the dispatcher writes the brief to agy's stdin and closes it (no `-p` text argument) — no hang, no argv cap; a brief over 8 MiB is rejected (the limit is stated in `plugins/second-opinion/skills/second-opinion/references/adapter-antigravity.md`) |
| An AGY model is omitted or unversioned | agy rejects a bare `gemini`, so the dispatcher selects Gemini 4 Hydrogen (the Gemini 4 rules are in the AGY paragraph of `dispatch.mjs --help`). Receipt `model` records the dispatched ID, not independent backend confirmation. |
| AGY can keep using a previous host project even when the subprocess and receipt use a temporary `cwd` | binds every AGY call to the requested workspace with `--add-dir`; callers can add `--expect-output` for a hidden-token read check |
| AGY headless plan auto-denies shell commands, so a review brief asking for `git diff` can return exit 0 with no review | explicit AGY plan/review automatically composes the `agy-native-readonly/v1` input profile, using native read/list/search; empty output still fails closed |
| Codex needs a canonical model slug | pass a family name such as `terra` or `sol`, optionally with effort shorthand such as `sol@ultra`; the dispatcher resolves it from its live Codex cache. The effort values it accepts are listed below; with automatic routing (no `--vendor`) the routed model's advertised levels can narrow them. Receipt `model` records the slug the dispatcher passed |
| Codex's model cache also holds opencodex's proxy routes (provider-namespaced slugs such as `anthropic/…` or `xai/…`, described as "Routed via opencodex"), and no call should be routed through that proxy | **no name is ever resolved or routed to an opencodex entry** — pinned or automatic, bare or versioned. The entries are recognized by the `/` in the slug or that description and left out of the Codex catalog. A name only they answered is forwarded as written with `--vendor codex` and is not a Codex candidate for automatic routing. A proxy slug you write in `--model` yourself is not blocked; it goes out as written. The `--request-json` path's Codex name matching reads the same catalog |
| Model versions move fast, and the vendors reject a name without one (codex `-m sol`, agy `--model gemini`, grok `-m grok` all exit 1) | a bare family name (`sol`, `terra`, `opus`, `grok`, …) is meant to resolve to that family's latest catalog model, but depending on the catalog it can resolve to another ID or be passed as written. Check the result with `--dry-run` (`modelRequested` → `model`) before the call and with the receipt's `model` after it; for a reproducible call, pass the full model ID. The contract: `plugins/second-opinion/skills/second-opinion/SKILL.md`, section 「영수증 필드와 버전 없는 모델 이름 규칙 (정본)」 |
| The caller knows `opus` or `fable` but not which vendor owns it | with `--vendor` omitted, the name is matched against the Codex, AGY and Claude catalogs, and a name that matches no catalog model is rejected (exit 2); pass `--vendor` to skip the matching. A bare `opus` or `fable` follows the bare-name contract in the row above |
| The same family can occur in multiple catalogs | pin the vendor: `--vendor claude --model opus`; a pinned vendor never changes |
| A pinned `--vendor` should not let an unpublished `--model` string reach the vendor unresolved | the name is resolved through that one vendor's catalog (`--vendor agy --model opus` → a catalog slug). A Devin slug is forwarded as written, and a Gemini 4 name follows the `--help` rules instead. The contract is in the SKILL.md section named in the row above |
| Provider catalog checks on every call would waste startup and network time, but a catalog that is never refreshed misses new models | caches model-only metadata at `~/.second-opinion/model-catalog-v1.json` and refreshes it in the background on its own schedule, so a later call can see a different catalog. Check what a name resolved to with `--dry-run` or the receipt's `model` |
| Codex file reads can fail in the Windows sandbox | the Codex adapter has Codex read files by default and keeps excerpting content into the brief only as the fallback when a read fails |
| An image-generation vendor reports the file as saved or drifts to a reference image's aspect ratio | with `--image-out` (and optional `--count 1..4`, writing `<stem>-1<ext>`..`<stem>-N<ext>` when `>1`), the dispatcher fails closed (`exit 4`) unless every target file exists with a valid PNG/JPEG/GIF/WebP binary header, preserves `<stem>.original<ext>` and center-crops with local `ffmpeg` whenever an explicit non-`auto` `--aspect-ratio` differs by more than `0.5%`, and records measured `width` and `height` in the raw receipt's `imageGenerate` field; without `--image-out`, confirm the target file exists yourself — a vendor saying "saved" is not treated as success. With Codex give a path inside `--cwd`. |
| "No issues found" is a weak signal | always relayed as "didn't find problems ≠ no problems" |
| Grok `--tools` with every name unknown fail-open; Grok also loads Claude/Cursor harness config by default | plan/review use `--permission-mode plan` as a floor and force isolation env: Claude 6 + Cursor 6 + `GROK_CODEX_SESSIONS_ENABLED`. Project-root `CLAUDE.md` can still load |
| AGY reasoning effort | Without effort, a Gemini 4 model gets the High tail. `--effort xhigh` selects the XHigh variant only when the AGY catalog lists it. Give effort either with `--effort` on a base ID or inside a tailed ID, never both: an ID ending in low, medium, high or xhigh plus `--effort` is refused (exit 2). The rules are in the AGY paragraph of `dispatch.mjs --help` |
| Gemini 4 comes as four models: Argon, Hydrogen, Carbon and Neon | only Hydrogen is ever chosen without being named; Argon, Carbon and Neon run only when you name them. A name holding Gemini 4, Argon, Hydrogen, Carbon or Neon is checked against an allow list, and anything outside it (`gemini-4`, `gemini4`, `hydrogen-max`) is refused with exit 2. These rules apply with `--vendor agy` or without `--vendor`. The full rules are in the AGY paragraph of `dispatch.mjs --help` |
| AGY's account default may move | the dispatcher explicitly selects Gemini 4 Hydrogen High when its AGY model is omitted, so the account default does not choose that call's model |
| Grok review examples that omit reasoning effort silently use the vendor default | the standard review example explicitly uses `--effort medium` for cost/quality balance; dispatch forwards it unchanged and the receipt retains `effortRequested` |
| A review must inspect the exact current diff, or run the suite, to judge | Claude plan/review includes Bash/PowerShell with `--permission-mode bypassPermissions`, so the reviewer can run `git diff`, history commands and `node --test` itself; `--no-host-shell` removes the shell. Devin plan/review leaves `exec` open for the same commands. Grok's explicit modes have no shell, and AGY is only told not to use one (an instruction, not a tool list the dispatcher enforces), so neither can be expected to run git: for linked-worktree reviews put the changed-file list and full unified diff in the brief and state any suite result the caller measured |
| Devin can import the caller's agent/editor skills and MCP configuration | every Devin call receives a bundled config with all eight `read_config_from` sources disabled; default is unrestricted, while plan/review add a PreToolUse hook that blocks the write tools and returns the reason to the child so execution continues — `exec` stays open, so a running shell can still write; the brief forbids it and post-call observation reports changes |

Effort values the dispatcher accepts (with `--vendor` omitted, the routed model's advertised levels can narrow
the Codex and Claude lists):

| Vendor | `--effort` |
|---|---|
| Codex | low, medium, high, xhigh, max, ultra |
| Claude | low, medium, high, xhigh, max |
| Grok | the same six values as Codex, checked after label normalization (`light` → `low`, `very-high` → `xhigh`, `maximum` → `max`) |
| AGY | low, medium, high; xhigh only when the AGY catalog lists that variant |
| Devin | none — the effort is part of the slug |

- **Execution receipts** — after every vendor call the skill states what was
  actually observed: the vendor and model requested, the real backend if the vendor
  reports one, exit/timeout status, and any rejected substitution. Requesting a model
  is not the same as running it. A receipt names the model the vendor reported only when the
  vendor reports one that the dispatcher can read (`modelReported: none` means none was recorded),
  so one receipt is no proof that nothing was substituted.

  For callers that need this machine-readable, set `SECOND_OPINION_RECEIPT` to a
  file path and each dispatch that gets past command-line parsing tries to append one JSON line — vendor, operation,
  `modelRequested`, normalized `model`,
  effort, exit code, duration, and whether the process actually spawned. Codex
  calls also carry measured token usage (and Devin calls the session ID and token
  totals); what each vendor records and what a `null` means: `plugins/second-opinion/skills/second-opinion/SKILL.md`, section 「영수증 필드와 버전 없는 모델 이름 규칙 (정본)」.
  Optional `--expect-output <token: printable ASCII 0x21-0x7e, no spaces, max 1024 chars>` requires
  `--out` and may be repeated up to twelve times.
  `--expect-output-file <path>` supplies the same tokens from a file instead (the same limit of
  twelve tokens and the same `--out` requirement apply) — one per UTF-8
  line (optional BOM, LF or CRLF, line edges trimmed, blank lines ignored, at least one token
  required), so a generator's ordered list is handed over as a file rather than retyped into
  repeated flags. The two forms cannot be combined: tokens come from one source per call, so a
  written order is never interleaved with a typed one. A rejected token names the flag you
  passed and the failing token's position and value (a value longer than 40 characters is shown shortened).
  Every token must occupy a standalone line in the author answer after trimming whitespace;
  the exact token or the token wrapped in one pair of backticks matches. Prose, negation,
  lists and extra text do not match. Claude checks only `result`, Grok only `text` in validated
  JSON; tool results and echoed input are excluded. Codex/AGY/Devin use plain answer stdout
  (Codex audio/video `app-server` uses its extracted final answer).
  This is the default for both token sources, with no opt-in flag. When the vendor itself exits 0,
  missing markers return exit 4 (a vendor that fails or times out keeps its own exit code),
  name every missing token on stderr (a claude/grok result that fails its format check exits `4`
  first, without the list), and `mentioned without marker line` separately names tokens mentioned
  in the answer but never on a line of their own. `--out` is left as written: the vendor's stdout, except that a
  claude call that requested bypassPermissions writes only its result line (nothing when the
  stream had none) and a Codex audio/video `app-server` call writes only its extracted final answer text.
  For a hidden-token read check, ask the author to read the file and emit the token on a standalone line.
  `outputCheckStatus` remains the aggregate compatibility value. Both receipts
  always include `outputChecks`: ordered `{ token, status }` records for requested
  tokens, or `null` when no output check was requested.
  Because those records retain literal tokens, never place either receipt sink under
  a vendor-readable `--cwd` or reuse it as a later vendor input: a replay could falsely satisfy a check.
  Optional `--expect-total <n>` declares how many sections existed (1..1000; it requires expected
  output tokens, from either form, and is never derived from the file's line count — deriving it
  would make full and partial registration indistinguishable, which is the one thing it exists to
  tell apart). It is recorded as `expectedTotal`; a valid value never changes whether the output check passes, so
  exit codes are unchanged (an invalid value, or one below the number of registered tokens, is refused
  with exit 2 before the call starts). Read it three ways: `null` means unreported, so partial registration cannot be ruled out;
  equal to `outputChecks.length` means the caller registered as many tokens as sections it declared (the
  dispatcher does not check that the tokens differ); greater means the caller registered
  only some of them. Without it, `outputCheckStatus: matched` cannot tell those apart.

  The raw receipt deliberately keeps `cwd`, `outPath`, `errPath`, and `pid` for
  reproduction, so keep it outside every repository. Independently set
  `SECOND_OPINION_PORTABLE_RECEIPT` for a cumulative portable JSONL sink. Its closed
  typed emitter excludes dispatcher-owned locator fields instead of filtering raw
  rows. Free-form vendor vocabulary can still contain sensitive text, so review the
  content before public sharing. Receipt resolution is environment first, then the
  `receipt` and `portableReceipt` keys in `~/.second-opinion/config.json`, then no
  sink. Missing or malformed config is ignored, no default path is invented, and the
  dispatcher does not enforce a drive policy. Resolved paths still pass the existing
  input/output collision guards.

  Every row records `transport` (`cli` or `api`), with `vendor` populated only for CLI
  and `provider` only for API. Raw CLI rows record the credential-redacted
  `argv` and `executable` handed to the child (planned values for a dry-run or a failure before the
  process starts, where `argv` can be empty); API rows use `null` because no process exists.
  Receipts place `modelReported`, `effortRequested`, `truncatedSuspected`, raw stop
  signals, `promptSource`, and measured `promptBytes` beside the existing normalized
  values. `lensId` records the caller's opaque `--lens-id` or
  JSON `lens_id` unchanged and is `null` when omitted. Attempts, actual waits, the
  successful attempt, completion-limit application, and failure class/actor/remedy are
  recorded. The failure vocabulary also distinguishes `oversized-response`,
  `invalid-response`, `attribution-unavailable`, `model-unavailable`, and
  `payload-incompatible`; the existing `usage-unavailable` label remains accepted.

  Each completed dispatch independently attempts one append to every configured
  sink. Receipt I/O is fail-open: portable failure emits a fixed path-free warning
  and neither sink can change the other sink or the dispatch exit. Normalized
  same-target paths, and existing files with equal file identity, are rejected with
  exit 2 before spawn as ordinary misconfiguration protection, not a security
  boundary. The base exit set remains `0`, `2`, `3`, `4`, and `124` (a failed vendor child keeps its own code, for example `1`; a Codex audio/video `app-server` protocol or turn failure exits `1` unless the child itself ended non-zero); live plan/review
  adds `5` and `6` after a successful child when observation changes or fails, and `7` replaces them when a
  Claude call that requested `bypassPermissions` ran in a different permission mode or its mode could not be
  confirmed. `ts` is only a
  timestamp, not a correlation key; there is no cross-file atomicity, equal-count,
  ordering, or row-pairing guarantee, and a dispatch is not promised to write two rows.
  The `--vendor claude` channel uses the same dispatcher. The dispatcher uses a 60-minute (3600-second)
  cost backstop by default, not a normal review deadline. Never give a review a
  short `--timeout` such as 300 seconds: reviews can exceed 30 minutes.
  Run long calls in the background, observe job liveness and
  `--err` progress, then accept findings only after a completed output and receipt.
  In Claude Code also pass the Bash tool `timeout` `7200000`: a background job has the tool's
  own time limit, and reaching it kills the
  dispatcher and the vendor CLI together, leaving no receipt.
  Claude result JSON binds the observed model
  family, token usage, and cost (see the receipt-field section in SKILL.md); empty, malformed, or
  wrong-model output returns exit 4 when the child itself exits 0 (a failed child keeps its own exit code). Two separate paths carry the caller's own
  configuration into a vendor child — lifecycle hooks, and the instruction files
  the CLI reads by itself (`AGENTS.md`, `CLAUDE.md`) — and in `--mode plan|review`
  both are blocked by default for codex and claude, so a reviewer sees the brief
  instead of the caller's progress state. `--host-hooks`/`--host-docs` re-allow
  one path (on claude only together with `--host-skills`), `--no-host-hooks`/`--no-host-docs` block it in a call with no `--mode` too,
  and every receipt row records `hostIsolation` (in both receipts when both sinks are configured) — a raw invoked row has
  the exact flags and environment variables handed to the child (a Codex call always includes per-call
  `-c approval_policy="never"` there and, on `app-server`, also sends `approvalPolicy: "never"` on `thread/start`,
  without editing `~/.codex/config.toml`), while portable rows replace
  dispatcher-owned config paths and the validated Claude deny-rule vector with stable bundled labels; a valid dry-run
  has its planned vector, and every other pre-spawn failure that writes a receipt has empty arrays.
  What the child then enforced is not recorded:
  passing a flag and the flag taking effect are different things. An `AGENTS.md` in the
  codex home is NOT covered by the document switch.
  When `--mode` is omitted AND no host/caller isolation axis is active (for example, no `--no-host-hooks`/`--no-host-docs`,
  no Claude `--safe-mode` or blocked axes, and no Devin bundled config), stderr emits `[dispatch] 격리 없음`
  and both raw and portable receipts include `isolationNotice: "격리 없음"` (a call that ends before the vendor
  arguments are assembled, in validation or preparation, and a `--request-json` call, have neither).
  Direct `run()` calls reject explicit invalid `mode` values (`null`, empty string, typos) with exit `2`
  (`invalid_mode`) and zero spawns (portable receipts record `requestedMode: "invalid"`).
  `--host-skills` (claude only)
  lets the child run skills and plugins; the call then runs without `--safe-mode`,
  and hooks, MCP, and `CLAUDE.md` stay blocked by default in every mode through
  their own switches. A claude reviewer also gets a shell so it can read git
  history and run `node --test`. With `--permission-mode bypassPermissions`, shell
  ordinary commands run without approval. Direct destructive command shapes are denied;
  built-in Write/Edit/Agent tools are absent, but the shell can write, so the brief
  and post-call observation cover other writes.
  `--no-host-shell` removes Bash/PowerShell and the permission mode, leaving `Read,Glob,Grep` by default;
  `Skill` remains if `--host-skills` was also set. This is not a
  filesystem sandbox — it is configuration isolation and coexists with tool access.
  A host Claude setting can block `bypassPermissions` (`permissions.disableBypassPermissionsMode`, Claude Code 2.1.323); the
  child then runs in that setting's `defaultMode`, so shell commands can be denied while the call still
  exits 0. For every Claude call that requests
  `bypassPermissions` (plan/review with the shell open, and a call with no `--mode`) the dispatcher reads
  the permission mode the child reports in its start event and compares it with the request. When they
  match, nothing changes for the caller: `--out` is still the one-line result object, and exit, stderr and
  receipt fields are the same (except that omitting `--mode` with all host isolation axes opened via
  `--host-skills --host-hooks --host-mcp --host-docs` adds the separate `[dispatch] 격리 없음` stderr line
  and `isolationNotice: "격리 없음"` receipt field; the raw receipt's `argv` and dry-run show the stream output flags). When they differ, or the child reports no mode, the call exits `7` — stderr says
  `permission mode differs` (requested and actual) or `permission mode unconfirmed` (requested only), and both receipts add
  `permissionMode {requested, actual, status}`. A failed child and exit 4 keep their own exit, and `7`
  comes before `5` and `6`. `--no-host-shell` requests no bypass and is not checked. With `--host-skills`,
  the host's `permissions.deny` also applies to the reviewer shell and adds to the dispatcher's deny rules;
  those rules and `bypassPermissions` otherwise behave as in the default branch unless a host setting
  blocks bypass.
  `--host-mcp` requires `--host-skills` and enables the caller's MCP tools. In
  plan/review with the shell open, those MCP tools also run without approval;
  use `--no-host-mcp` to keep them blocked.
  The dispatcher operates as a neutral broker and does not
  hard-block same-vendor calls; it removes the parent-only `CLAUDECODE` marker
  from the child environment so an intentional nested invocation can start.
  Review independence is evaluated by caller methodologies against recorded receipts.
  File receipt sinks are off by default; without a sink, no receipt row is written.
  Live plan/review observation can still create temporary before-content copies and,
  when a copy remains, append the preservation log.

  Callers may explicitly add `--mode plan` or `--mode review` to text dispatches (Codex accepts only
  `review`; `--mode plan` is refused with `mode_unsupported`).
  These modes keep the same real project cwd; they do not create a sandbox,
  separate review worktree, execution snapshot, or reduced review packet. For Claude, plan/review identities
  remain distinct in the receipt and both use `Read,Glob,Grep,Bash,PowerShell` plus
  `--permission-mode bypassPermissions` by default, without native
  plan workflow. Skills and plugins stay off unless `--host-skills` adds the `Skill`
  tool; `--no-host-shell` removes Bash/PowerShell and the permission mode instead.

  **How much a mode actually restricts depends on the vendor, and for Codex it
  narrows no permissions** (`review` only blocks hooks and project documents by default). Claude removes the built-in Write/Edit tools through its
  `--tools` allowlist but retains a shell by default; AGY uses native plan plus a
  read-only input profile. The
  Codex CLI has no such layer — its only way to narrow permissions is the sandbox
  (`-s read-only`), which this project does not use. Codex's `exec review` selects
  a review workflow, not a permission level (`codex exec review --help` has no `-s` option and
  offers target selectors like `--uncommitted` and `--base`; codex-cli 0.169.0). A `--mode review`
  Codex call's sandbox value comes from
  `~/.codex/config.toml`, not from the mode. For Codex reviews, prohibit writes
  in the brief and inspect the post-call worktree observation; it reports
  changes but does not identify who made them. Do not count `--mode review`
  as a permission restriction.
  Grok plan/review is stronger than Codex: `--permission-mode plan` plus a closed
  `--tools` allowlist. Unknown tool names fail-open (measured on Grok 1.0.5), so `plan` is the floor.
  Devin plan/review sits beside Claude: a bundled PreToolUse hook blocks the write
  tools and returns the reason to the child, but `exec` stays open so the reviewer
  can run git and the suite. A running shell can still write, so the brief
  prohibits writes and post-call observation reports changes, as with Claude's shell.
  Omitting `--mode` preserves the existing default call, which for Claude is the
  **full-access** one: all built-in tools plus non-interactive execution, in the
  caller's real cwd. The restricted tool set comes only from explicit
  `--mode plan|review`; it removes Write/Edit but retains the git shell by default,
  so it is not filesystem read-only. The permission split is flags alone, never an
  isolation primitive.
  Receipts record `requestedMode`, `effectiveMode`, and `inputProfile`. Explicit modes
  fail closed with exit 4 on empty output when the vendor itself exits 0 (a failed vendor keeps its own exit code). AGY explicit plan/review automatically
  applies the `agy-native-readonly/v1` input profile, which keeps the brief as written and adds an instruction to use only
  native read/list/search (an instruction, not a tool list the dispatcher enforces).
  On agy 1.3.1, plan/review reads only inside `--cwd`: a read outside it is auto-denied and agy ends
  the turn with no output. With `--err`, empty stdout and no timeout, agy's denial sentence (or the
  words auto-denied / denied permission) in the last 16 KB of stderr makes the dispatcher print
  `agy permission denied` and both receipts add `vendorDenial`; the tool is named only when the exact
  sentence is found, and wording that is not one of those is not detected. The exit stays 4 when agy itself exits 0; a nonzero agy exit keeps its own code. Put the
  files a review needs inside `--cwd` or in the brief.

  Comparing token use across receipts? Which rows the formula applies to, and why it must not be
  copied to Claude, Grok, agy, or API-provider rows: `plugins/second-opinion/skills/second-opinion/SKILL.md`, section 「영수증 필드와 버전 없는 모델 이름 규칙 (정본)」.

## Requirements

- **Claude Code** (the host that runs the skill)
- **Codex CLI** — Windows PowerShell:
  `powershell -ExecutionPolicy ByPass -c "irm https://chatgpt.com/codex/install.ps1 | iex"`
  (the official standalone installer), then `codex login`
  (ChatGPT account or API key) (codex-cli 0.177.4). Audio/video inspection (`--operation media-analyze --input <file>`, or backward-compatible `image-analyze`) runs through subscription `codex app-server --stdio` and requires an explicit `--model` whose catalog entry advertises `audio` input modalities (such as `--model astra`; static-image-only calls keep `codex exec -i`). Codex CLI has no native video decoder: video inspection is keyframe-and-extracted-audio inspection (`키프레임과 추출 오디오로 본 검수`, requiring local `ffprobe`/`ffmpeg` to extract up to 8 scene-change keyframes, supplementing with uniform frames only when fewer than 2 scenes appear, plus a 64 kbps mono MP3 track into an isolated temp directory cleaned up on exit), recorded in `mediaInspection` across both receipts (pure audio records `네이티브 오디오 직접 입력`).
- **Antigravity CLI (`agy`)** — Windows PowerShell:
  `irm https://antigravity.google/cli/install.ps1 | iex`
  (macOS/Linux: `curl -fsSL https://antigravity.google/cli/install.sh | bash` /
  Windows CMD: `curl -fsSL https://antigravity.google/cli/install.cmd -o install.cmd && install.cmd && del install.cmd`),
  then sign in with a Google account (agy 1.5.11).
  **v1.0.15 or later required** — earlier versions silently drop output in
  non-TTY contexts on Windows (fixed upstream). Passing `--effort` separately with a base
  model ID needs 1.1.26 or later, where agy took reasoning effort as its own axis.
- **Grok CLI** — Windows PowerShell: `irm https://x.ai/cli/install.ps1 | iex`,
  then `grok login` (SuperGrok OAuth). Image generation (`--operation image-generate`) is supported on Windows (Git Bash) when `--mode` is omitted and `--model`, `--out`, and `--err` are provided (`--aspect-ratio` accepts 14 values: `1:1`, `16:9`, `9:16`, `4:3`, `3:4`, `3:2`, `2:3`, `2:1`, `1:2`, `19.5:9`, `9:19.5`, `20:9`, `9:20`, `auto`; `--input` accepts up to 3 reference images via `image_edit`, refusing a single `--input` with a different `--aspect-ratio` at `exit 2` before spawn because single-image edits lock to the input ratio — pass 2+ `--input` images or use Codex/AGY; `--count 1..4` uses parallel built-in tool calls; `--background` exits `2`); explicit `--mode`, `--operation image-analyze`, and `--operation media-analyze` are rejected. Check account/subscription billing status before calling, and pass `--image-out` (or verify the output file at the target path).
- **Devin CLI** — install and sign in with Devin OAuth. Text only; call it explicitly
  with `--vendor devin`. Windows fallback: `%LOCALAPPDATA%\devin\cli\bin\devin.exe` (Devin CLI 3000.10.31).
  Devin has no `--effort`; name the desired model slug explicitly.
  What the receipt records about the model that ran: `plugins/second-opinion/skills/second-opinion/SKILL.md`, section 「영수증 필드와 버전 없는 모델 이름 규칙 (정본)」; `devin models list` shows the current list.

Any CLI vendor is optional; installed and authenticated vendors work independently.

### Supported vendors and models

The table below lists supported models; call availability follows each vendor account's permissions. Devin has no catalog: explicitly name `--vendor devin` and the desired model slug (`devin models list` shows the current slugs). `--list-models` separately shows the release snapshot and current execution sources without network access. The Codex execution list depends on the active `CODEX_HOME`. Automatic routing rejects unknown, ambiguous or unavailable required catalogs before calling; certain Gemini names have separate rules. Explicit vendors may receive unlisted names, which the vendor CLI decides whether to accept.

Release maintainers can create a new snapshot with `node plugins/second-opinion/scripts/generate-release-models.mjs <catalog.json> <new-snapshot.json>`, inspect the exported model fields before replacing `plugins/second-opinion/scripts/release-models.json`, and run `node plugins/second-opinion/scripts/render-release-models.mjs` from the repository root. The generator never overwrites an existing output file. `--list-models` exits 0 when all sources are available (or Devin `direct-only`), 1 for missing, empty, corrupt or unavailable sources, and 2 for extra arguments.

<!-- release-models:start -->
| Vendor | Model ID | Selection |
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

### API providers (generation path only) — optional

The CLI vendors above take no key from this plugin; each CLI carries its own login (for Codex that
can be an API key, which Codex itself manages). The variables below matter only for the
**API transport** of `--request-json`, which contacts one HTTP provider
directly. Six are supported:

| Provider | Key variable | Default base URL |
|---|---|---|
| OpenRouter | `OPENROUTER_API_KEY` | `https://openrouter.ai/api/v1` |
| NVIDIA NIM | `NVIDIA_NIM_API_KEY` | `https://integrate.api.nvidia.com/v1` |
| Gemini (AI Studio) | `GEMINI_API_KEY` | `https://generativelanguage.googleapis.com/v1beta` |
| Mistral | `MISTRAL_API_KEY` | `https://api.mistral.ai/v1` |
| GitHub Models | `GITHUB_MODELS_API_KEY` | `https://models.github.ai/inference` |
| Zhipu (Z.ai / GLM) | `ZHIPU_API_KEY` | `https://api.z.ai/api/paas/v4` |

Each provider also accepts `<PROVIDER>_BASE_URL`. The model always comes from the request
JSON. A base override must stay on that provider's trusted HTTPS origin; anything else
is rejected before the request leaves.

For a one-shot provider diagnostic, prepare a JSON file with
`{ "schema_version": 1, "providers": [{ "provider": "...", "model": "..." }], "env_file": "..." }`
and run `node plugins/second-opinion/scripts/provider-probe.mjs --targets-json <file>`.
It runs one zero-retry request per listed provider, asking for at most 64 completion tokens (not applied to
subscription CLI providers, whose real CLI is started and uses your quota; `claude` and `agy` are refused), through the existing
`--request-json` path (a provider that cannot be called, such as one with no key, fails before anything is
sent) and prints provider, model, status, duration, and `failureClass`.
It does not cache results or select a replacement model; it prints to standard output, so
ordinary configured receipts are the durable evidence unless you save that output yourself.

The generation path also has a standalone entrypoint, `plugins/second-opinion/scripts/generation-dispatch.mjs --request-json <file>
--response-json <file>`. `--dry-run` reports `stdinMode: "none"` for calls that do not feed the brief on stdin
(Grok, Devin, Codex audio/video).

```bash
cp .env.local.sample .env.local   # then fill in only the providers you use
```

**The dispatcher never reads `.env.local` on its own.** You pass the path as
`env_file` inside the request JSON, and it is read at that moment. Key *values* are kept
out of argv, receipts, logs, and documentation by design — adapters declare variable *names* only.
How error messages and `Retry-After` headers are redacted, including the limit of that redaction, is
described in the "호출 fast-path" section of `plugins/second-opinion/skills/second-opinion/SKILL.md`. Free-form fields you choose, such as
`lens_id`, are recorded as given, so never put a key value in one. `.env.local` is git-ignored by the shipped `.gitignore`; only the
`.sample` template is tracked.

Fill in only what you need. Naming a provider whose key is absent fails with
`auth-failed`/`user` — the dispatcher does not fall back to another provider, by design.

## Install

### A. As a plugin (recommended)

```
/plugin marketplace add stepbyjason-lab/second-opinion
/plugin install second-opinion@second-opinion
```

These slash commands are checked on Claude Code 2.1.323.

### B. CLI (headless / scripted)

```bash
claude -p "/plugin marketplace add stepbyjason-lab/second-opinion"
claude plugin install second-opinion@second-opinion
```

These commands are checked on Claude Code 2.1.323. `claude plugin install` is listed in
`claude plugin --help` (Claude Code 2.1.323). Useful when you can't open the
interactive `/plugin` dialog.

For non-Claude hosts, use the exact skill path supplied by that host's
available-skills catalog. Join its root alias and relative path literally;
repeated marketplace/plugin names in the cache are normal. Do not flatten the
path or reconstruct a version directory. On Windows PowerShell 5.1, verify the
exact path with `Test-Path -LiteralPath`; an empty
`rg --files ... | rg '...$'` result is not proof that the skill is absent.

### C. Manual copy (skill text only)

```bash
git clone https://github.com/stepbyjason-lab/second-opinion
cp -r second-opinion/plugins/second-opinion/skills/second-opinion ~/.claude/skills/
```

This copies only the skill instructions. The dispatcher (`plugins/second-opinion/scripts/dispatch.mjs`
and the modules beside it) is not in that folder, and the skill runs it as
`$CLAUDE_PLUGIN_ROOT/scripts/dispatch.mjs`, so a copied skill cannot dispatch by itself. Use A or B for
a working install, or keep the clone and run `node <clone>/plugins/second-opinion/scripts/dispatch.mjs`
yourself.

## Usage

In any Claude Code session after install:

```
Have Codex review this auth logic before I ship it.
```
```
Ask Gemini to review the spec I just wrote — focus on logical gaps.
```
```
This architecture decision is a big one. Get opinions from both Codex and
Antigravity, then show me where they disagree.
```
```
Have Grok review this too.
```
```
Have Devin review this at max effort.
```

For Madi's usual review pass, state the target, required evidence, and no-edit
rule together:

```
Run a Madi review of this change with Codex. Inspect the current worktree, report
numbered P0–P3 findings with file/line evidence, do not edit files, and return
the execution receipt.
```

For an independent second pass, keep the same brief and target, name a different
vendor, and ask to compare the two sets of findings only after both receipts are
available.

For a Grok or Antigravity review of the current diff in a linked Git worktree,
the brief must include the complete changed-file list and unified diff. Their
explicit review modes have no `git diff`; do not ask them to inspect `.git`, the
parent repository, or arbitrary scratch directories to reconstruct the target.

Triggers are natural language, not keywords — any language Claude understands works.

## Data boundary — read this

**Everything placed in the brief is sent, verbatim, to an external vendor
(OpenAI / Google / xAI / Cognition / Anthropic for the CLI vendors, or the provider you name on the
`--request-json` path, which receives the request's `system` and `user` fields).** A `--dry-run`, or a call that fails before the vendor starts, sends
nothing; AGY plan/review, image-generation options and Codex video input add the dispatcher's control text to the brief (image control text includes local absolute paths). The skill is instructed to keep secrets, credentials, and raw
repo dumps out of the brief, but the final responsibility is yours. On sensitive
codebases, check what's being excerpted before it goes out.

## Honest limitations

- Uses each vendor CLI's **local auth state** as-is. If your login expired, the
  call fails and the skill reports the failure as a failure — no fake success.
  And if you asked for a vendor **by name**, the skill walks you through
  install/login and offers to retry — it never silently swaps in a different
  reviewer (substitution only with your consent).

- Calls consume quota on your own subscription with each vendor.
- No session handoff or background-job orchestration. For that, install
  [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc)
  (OpenAI's plugin, Apache-2.0; codex-plugin-cc v1.0.6) alongside.
- Tested on Windows (Git Bash), including Codex, AGY (Nano Banana 3), and Grok image generation, and audio/video inspection.


### Codex permissions

For Codex text calls, the dispatcher does not set `sandbox_mode`: it is inherited from the user's `~/.codex/config.toml` (whereas `approval_policy` is overridden per invocation with `-c approval_policy="never"`, and `approvalPolicy: "never"` on `app-server` `thread/start`, without modifying `~/.codex/config.toml`, so headless calls never stall on interactive approval prompts). Explicit CLI options, profiles, or app session policy may change the actual call, so one config line does not prove its policy. Before dispatch, check the sandbox and approval lines in the actual stderr execution header; before an implementation loop, briefly write a file in the workspace to verify writing works. `danger-full-access` removes file access restrictions and is different from OS administrator privileges. Enable it only with user consent; neither the dispatcher nor installation enables it implicitly. To revert any `sandbox_mode` (or `approval_policy`) configuration change you made in `~/.codex/config.toml`, remove only the line(s) you added, or restore their original values if they already existed and you changed them.

### Reviewer shell safety

Claude `--mode plan|review` with a shell denies direct `git push/reset/clean/checkout/restore/switch/rm/commit/merge/rebase`, `git branch -d/-D/--delete`, mutating `git stash` (bare, option-led forms such as `-u`, push/save/pop/apply/drop/clear/branch), PowerShell `Remove-Item` and `rm/del/ri/erase/rd/rmdir`, and Bash `rm/rmdir`. The help and version forms of `git stash` (`-h`, `--help`, `--version`) are denied too — an intended cost of keeping the argv short; read help with `git help stash`. The rules cover `&` and pieces joined with `;` or a pipe; a denied line does not run, its command appears in `permission_denials`, and later commands may run. Git reads (`diff/log/status/show/rev-parse/blame/ls-files`, branch list, stash list/show, including `git -C` reads), PowerShell reads and pipelines, `node --test`, `node` and `node -e`, and file writes such as `Set-Content`, `Out-File`, redirection, `New-Item`, `Copy-Item`, and `Move-Item` still run without approval while the child honors `bypassPermissions` (a host setting can make it ignore the request; see the permission-mode check above). Nested `cmd`/PowerShell/Node calls, .NET deletion, and `git -C`/`git -c` before a mutating subcommand bypass these direct rules; the review brief's prohibition and observation below cover the rest. `--no-host-shell` removes the shell and permission mode.

For every vendor's live plan/review call, the dispatcher compares the cwd Git worktree at start and end. It counts created, modified, deleted and staging changed paths, plus HEAD and branch changes. Pre-existing dirty paths count only if they change again; this call's own `--out`/`--err` and receipt files, ignored files, and changes undone before exit do not count. Untracked nested Git repositories and submodule interiors are not observed or copied. Clean committed files are not copied before the call; if changed or deleted, Git rebuilds their contents from the commit at call start. Line-ending and filter conversion can make this preservation differ from the original working-tree bytes. Pre-existing uncommitted and untracked files are preserved byte for byte. A change says the tree changed during the call, without assigning it to the reviewer. Results are `unchanged`, `changed`, `unavailable` (cwd outside Git), and `failed` (with a reason). The raw receipt contains paths, kinds, HEAD/branch before and after, failure reason, and before-content locations for modified/deleted files, including pre-existing uncommitted contents. Failed observation also retains any before-content already copied. Whenever preservation remains, `~/.second-opinion/worktree-preservations.jsonl` appends its location and timestamp. A log write error is reported separately without erasing the observed paths. Only observed modified/deleted before-content remains after a completed observation, and it is never restored automatically. The portable receipt contains the result and changed path count only, without paths, preservation locations, or failure reason. `changed` emits one stderr line with the count and any HEAD/branch changes; `failed` emits one with the reason. When the child succeeds and nothing else takes over, `changed` exits 5 and `failed` exits 6 (a failed output check, exit 4, and a Claude permission-mode exit 7 come first); these are distinct from 0/2/3/4/124. Child failure or timeout retains its exit code; `changed` and `failed` still print their stderr line, and the dispatcher tries to write the result to each configured receipt. `--out` stays as written. Omitted mode and `--dry-run` have no observation result.

Ignored files, untracked nested Git repositories, submodule interiors, and files outside the cwd Git repository are not observed or preserved; their before contents cannot be recovered by this feature.

## License

[MIT](./LICENSE)
