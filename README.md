# second-opinion

**English** | [한국어](./README.ko.md)

![License: MIT](https://img.shields.io/badge/license-MIT-green) ![Claude Code plugin](https://img.shields.io/badge/Claude_Code-plugin-blue) ![Version](https://img.shields.io/badge/version-0.9.27-informational)

**Use other AI vendors from inside Claude Code — in plain language.**
Second opinions, task offloading, and vendor capabilities like image generation.
Subscription vendors: Codex, Antigravity, Claude, Grok (SuperGrok OAuth), and Devin.

> "Have Codex review this auth logic."
> "Ask Gemini to poke holes in this plan."
> "Have Codex generate an image of the logo concept."
> "I'm low on Claude quota — offload this translation to Gemini."

No slash commands to memorize. No context switching. You say it, Claude routes it.

Three ways people use it:

1. **Opinions** — cross-vendor reviews that break through shared blind spots (the flagship use, and the origin of the name)
2. **Capacity** — offload work to a vendor's quota when you choose to (the skill never decides this for you)
3. **Capabilities** — vendor-specific features; image generation works on Codex and AGY

## Why cross-vendor?

Stack ten reviewers from the same vendor and they still share the same blind spots.
A model reviewing its own vendor's output systematically under-reports defects.
Switching vendors is a different *axis* of verification than adding more lenses —
and this skill opens that axis with one sentence.

## What you get

### Unified generation API

Consumer projects can call `dispatch.mjs --request-json <file> --response-json <file>`.
That request keeps `system` and `user` in separate JSON fields and names only the
requested provider/model. The dispatcher never changes provider: it applies bounded
same-provider retries only (`max_retries` defaults to 5, range 0–16), with 2-second
exponential backoff capped at 60 seconds and full jitter. Without `Retry-After`, each
wait is sampled from zero through the planned backoff; with it, the scheduling value
(capped at 3600 seconds) is the lower bound and the upper bound is the larger of the
plan and that lower bound. The received header string is still recorded unchanged.
`silence_timeout_seconds` is the payload-silence threshold (default 600, range 1–3600).
Transport heartbeats, SSE comments, empty `data:` fields, and whitespace do not reset it;
any other non-empty payload does. Legacy `connect_timeout_seconds` and
`read_timeout_seconds` remain accepted as silence-threshold aliases, with the larger
value used when both are present. An explicit `silence_timeout_seconds` takes precedence.
`timeout_seconds` is optional: when supplied it is the caller's total elapsed-time
deadline, and when omitted there is no caller total-time cap. The dispatcher retains a
60-minute (3600-second) cost backstop, excluding retry sleeps from that cost clock.
Only successfully parsed JSON/SSE whose text exists as a string but is empty is a
transient vendor failure and is retried. Missing or non-string text (including
`content: null`) and malformed JSON/SSE remain permanent invalid responses (a Gemini part
whose text is not a string counts as empty).
The Gemini provider drops parts marked `thought: true` (the model's reasoning) from the
answer, in non-stream and stream text alike; a response that holds only thought parts
counts as empty and is retried.
Cross-provider routing and budgets belong to the caller; a request containing `budget`
is rejected. Every API attempt receives the unchanged `max_completion_tokens` value.
The response reports the requested `provider`/`model`, `model_reported`, normalized
`usage`, raw provider stop signals, and `attempts`; there is no `fallback_chain`.
HTTP responses may succeed with `usage: null` when their reported model supplies
attribution; subscription adapters still fail closed when usage is their only
attribution channel. An HTTP-reported model must exactly match the request.
Streaming publishes only the accepted attempt and caps accepted pre-publication content
at 16 MiB (with the existing 8 MiB incomplete-frame and 64 MiB total-stream guards).
Provider base overrides must stay on the provider's trusted HTTPS origin and redirects
are rejected. The response target is atomically replaced and cannot alias the request,
provider env file, or either receipt sink. Both HTTP and subscription generation write
configured raw and closed-portable receipts. HTTP failure responses and raw receipts
record `retryAfter` as `{ observed, value }`: `value` preserves the received
`Retry-After` string, `null` with `observed: true` means the header was absent, and
`observed: false` means no response headers were observed.

In the failure vocabulary, payload-silence failures report `failureActor: "vendor"`; only an
explicit caller deadline reports `"caller"`, while the 3600-second cost backstop reports
`"dispatcher"`. Retry waits are also intentionally different from call to call.

A very low `max_completion_tokens` can leave no text and exhaust same-provider retries. A
subscription empty-output retry launches the CLI again, for up to `1 + max_retries` processes
(six with the default), so lower `max_retries` when repeated CLI launches are not worth that
diagnostic cost.

- **Natural-language triggers** — "review this with Codex", "ask Gemini",
  "get a second opinion", "cross-check this with another AI". Korean triggers work too.
- **Automatic vendor routing** when you don't name one:

| Task | Routed to | Why |
|---|---|---|
| Code review, technical audit, "find what I missed" | **Codex** (GPT) | strongest at thorough audits |
| Fast multi-angle checks, document review, high-volume calls | **Antigravity** (Gemini) | cheap, parallelizable |
| Decisions that really matter | **both in parallel**, then compared | cross-confirmation |

- **Known gotchas, handled.** The skill routes around every row below so you don't
  have to:

| Gotcha | How the skill handles it |
|---|---|
| `agy -p "<text>"` **hangs forever** if stdin isn't closed, and argv caps the brief at **30,000 chars** | feeds the brief via stdin (`-p - < brief.txt`) — no hang, no argv cap |
| An AGY model is omitted or unversioned | With `--vendor agy`, an omitted model selects Gemini 4 Hydrogen, as does `gemini` when routed to AGY. Receipt `model` records the dispatched ID, not independent backend confirmation. |
| AGY can keep using a previous host project even when the subprocess and receipt use a temporary `cwd` | binds every AGY call to the requested workspace with `--add-dir`; callers can add `--expect-output` for a hidden-token read check |
| AGY headless plan auto-denies shell commands, so a review brief asking for `git diff` can return exit 0 with no review | explicit AGY plan/review automatically composes the `agy-native-readonly/v1` input profile, using native read/list/search; empty output still fails closed |
| Codex needs a canonical model slug | pass `terra` or `sol` (today `gpt-6.1-terra` and `gpt-6.1-sol`), optionally with effort shorthand such as `sol@ultra`; the dispatcher resolves its live Codex cache and verifies advertised effort levels. Receipt `model` records the actual slug |
| Codex's model cache also holds opencodex's proxy routes (provider-namespaced slugs such as `anthropic/…` or `xai/…`, described as "Routed via opencodex"), and no call should be routed through that proxy | **no name is ever resolved or routed to an opencodex entry** — pinned or automatic, bare or versioned. The entries are recognized by the `/` in the slug or that description and left out of the Codex catalog. A name only they answered is forwarded as written with `--vendor codex` (`claude-opus-4-6` stays `claude-opus-4-6`, `pro` stays `pro`) and is not a Codex candidate for automatic routing. The `--request-json` path's Codex name matching reads the same catalog |
| Model versions move fast, and the vendors reject a name without one (codex `-m sol`, agy `--model gemini`, grok `-m grok` all exit 1) | a bare family name becomes that family's newest model in the catalog, with or without `--vendor`: `sol` → latest catalog slug (`gpt-6.1-sol`), `terra` → latest catalog slug (`gpt-6.1-terra`), `opus` → latest catalog slug (`claude-opus-5-5`), AGY `gemini` → fixed Gemini 4 Hydrogen (`gemini-4-hydrogen`, the exception), `grok` → latest catalog slug (`grok-4.7`). The version is read from the name as a number (`3.10` beats `3.8`, an eight-digit date or a four-digit month-day at the end of a name such as `-0813` is not a version, effort/speed tails such as `-high`/`-fast` are not new versions). A bare name that is already exactly one catalog model's own name keeps that model instead of being compared across lines. A name that carries a version is never moved to another one, and a bare name with no candidate is forwarded as written. The receipt keeps `modelRequested` and the dispatched ID as `model`; backend confirmation is separate |
| The caller knows `opus` or `fable` but not which vendor owns it | compares cache-first Codex, AGY, and Claude metadata. Bare `opus` and `fable` become Claude's newest slugs (`claude-opus-5-5` and `claude-fable-5-2`), like every other vendor's bare names; versioned families come from current metadata rather than a fixed list |
| The same family can occur in multiple catalogs | exact catalog entries win over inferred family/version routes. To select Claude explicitly, use `--vendor claude --model opus`; a pinned vendor never changes |
| A pinned `--vendor` should not let an unpublished `--model` string reach the vendor unresolved | resolves `--model` through that one vendor's catalog too (`--vendor agy --model opus` → latest catalog slug), under the same daily refresh as automatic routing. Except for AGY Gemini, a bare family name becomes that family's newest model even when several versions match; any other name that is not enough to name one model is forwarded as the caller wrote it, so a correct name is never renamed |
| Provider catalog checks on every call would waste startup and network time, but a catalog that is never refreshed misses new models | caches model-only metadata at `~/.second-opinion/model-catalog-v1.json` and refreshes it once a day, timed from the dispatcher's own last refresh. Under 24 hours nothing is refreshed. Past 24 hours, or after a refresh in which the claude, agy or grok listing failed (a vendor CLI that is not installed does not count, and Codex is never retried this way because every call re-reads its local cache), any call except `--vendor devin` (with or without `--model`) starts one detached background refresh and goes on with the catalog it has; the next call uses the result. Parallel calls start one refresh between them, including while one is still running. A vendor whose listing errors or returns nothing keeps its last good list, and the next call retries instead of waiting a day. Only a missing cache is refreshed inside the call, by automatic routing and by `--vendor claude\|agy\|grok` calls that pass `--model`; `--vendor codex` and calls without `--model` never wait, `--vendor devin` never touches the catalog, and `--request-json` does neither the mapping nor the refresh. The already-local Codex cache is re-read for the active `CODEX_HOME` |
| Codex sandbox **can't read files on Windows** | excerpts content into the brief instead of asking it to read files |
| Image generation: agy **ignores where you asked it to save** (uses its own scratch dir), codex needs a **write-enabled sandbox** and its Windows copy step can fail | knows each vendor's real artifact location, verifies the file actually exists, and moves it where you wanted — a vendor saying "saved" is not treated as success |
| "No issues found" is a weak signal (Gemini especially leans false-negative) | always relayed as "didn't find problems ≠ no problems" |
| Grok `--tools` with every name unknown fail-open; Grok also loads Claude/Cursor harness config by default | plan/review use `--permission-mode plan` as a floor and force isolation env: Claude 6 + Cursor 6 + `GROK_CODEX_SESSIONS_ENABLED`. Project-root `CLAUDE.md` can still load |
| AGY reasoning effort | The default selection without an effort uses `gemini-4-hydrogen-high`; a named Gemini 4 model with no effort in its name and no `--effort` (`argon`, `hydrogen`, `carbon`, or a base ID such as `gemini-4-argon`) also gets the High tail, whatever the AGY catalog lists. `--effort xhigh` selects the exact Hydrogen or Carbon variant only when listed in the AGY catalog. Omit the effort flag with an explicit suffixed ID. |
| Gemini 4 comes as three models: Argon (early premium), Hydrogen (later, value), Carbon (later premium) | only Gemini 4 Hydrogen is ever chosen without being named. Argon and Carbon run only when you name them (`argon`, `carbon`, or an exact ID such as `gemini-4-argon`); a bare `gemini` never moves to either, even when the catalog lists them. Gemini 4 without a model name (`gemini-4`, `Gemini 4`, `gemini-4-high`) is refused with exit 2; the message lists the three IDs. A name holding Gemini 4, Argon, Hydrogen or Carbon (anywhere in it) is checked against an allow list: lowercased with everything but letters and digits removed, it must be an optional `agy` or `antigravity` prefix, an optional `gemini` or `gemini 4`, one of Argon, Hydrogen or Carbon, and an optional single effort word (low, medium, high; xhigh only for Hydrogen or Carbon), and anything else (`gemini4`, `gemini-4.0-hydrogen`, `hydrogen-max`) is refused. A model name without the 4 (`hydrogen`, `gemini-hydrogen`) is that Gemini 4 model too. Gemini 4 Carbon may be missing depending on the account and catalog; without it the call fails at agy. Call the Orchestrator by its exact ID `gemini-pro-orchestrator-g1-pro`: its display name `Orchestrator (Argon)` holds Argon and is refused. These rules apply with `--vendor agy` or without `--vendor`; another `--vendor` is not checked against them |
| AGY takes effort in two spellings at once: a base ID (`gemini-4-hydrogen`) with `--effort low\|medium\|high`, or a tailed ID (`gemini-4-hydrogen-high`, `gemini-3.8-flash-medium`) with no `--effort` | a tailed ID plus `--effort` is refused by the dispatcher with exit 2. It adds a tail in two places only: a Gemini 4 base ID without `--effort` (`gemini`, an omitted model, or a named Argon, Hydrogen or Carbon) gets `-high`, and `--effort xhigh` becomes the catalogued `-xhigh` ID (Hydrogen or Carbon only; xhigh with an already tailed ID is rejected, exit 2) |
| AGY's account default may move | the dispatcher explicitly selects Gemini 4 Hydrogen High when its AGY model is omitted, so the account default does not choose that call's model |
| Grok review examples that omit reasoning effort silently use the vendor default | the standard review example explicitly uses `--effort medium` for cost/quality balance; dispatch forwards it unchanged and the receipt retains `effortRequested` |
| A review must inspect the exact current diff, or run the suite, to judge | Claude plan/review includes Bash/PowerShell with `--permission-mode bypassPermissions`, so the reviewer can run `git diff`, history commands and `node --test` itself; `--no-host-shell` removes the shell. Devin plan/review leaves `exec` open for the same commands. Grok/AGY explicit modes still have no git shell, so linked-worktree reviews must put the changed-file list and full unified diff in the brief and state any suite result the caller measured |
| Devin can import the caller's agent/editor skills and MCP configuration | every Devin call receives a bundled config with all eight `read_config_from` sources disabled; default is unrestricted, while plan/review add a PreToolUse hook that blocks the write tools and returns the reason to the child so execution continues — `exec` stays open, so a running shell can still write; the brief forbids it and post-call observation reports changes |

What the family names resolve to, in the catalogs this release was checked against (a changed
catalog changes the result; the receipt's `model` is the authority):

| Vendor | Input | Resolves to | Effort |
|---|---|---|---|
| Codex | `sol` / `terra` / `luna` / `astra` | `gpt-6.1-sol` / `gpt-6.1-terra` / `gpt-6-luna` / `gpt-6-astra` | low, medium, high, xhigh, max (plus ultra, except luna) |
| Claude | `opus` / `sonnet` / `fable` / `haiku` | `claude-opus-5-5` / `claude-sonnet-5-5` / `claude-fable-5-2` / `claude-haiku-5-5` | low, medium, high, xhigh, max |
| Grok | `grok` | `grok-4.7` | `--effort` is forwarded unchanged |
| AGY | `gemini`, or no model | `gemini-4-hydrogen` (`gemini-4-hydrogen-high` without `--effort`) | low, medium, high; xhigh when `gemini-4-hydrogen-xhigh` is listed |
| Devin | `swe` (alias) | `swe-2-high` | set by the slug: `swe-2-high`, `swe-2-medium`, `swe-2-max` |

- **Execution receipts** — after every vendor call the skill states what was
  actually observed: the vendor and model requested, the real backend if known,
  exit/timeout status, and any rejected substitution. Requesting a model is not
  the same as running it, and a silently-ignored model label shows up here.

  For callers that need this machine-readable, set `SECOND_OPINION_RECEIPT` to a
  file path and each dispatch appends one JSON line — vendor, operation,
  `modelRequested`, normalized `model`,
  effort, exit code, duration, and whether the process actually spawned. Codex
  calls also carry measured token usage read from Codex's own session log
  (input, cached input, output, reasoning, total, context window, quota used).
  Devin calls carry the exported conversation's session ID and step-total prompt,
  completion, and cached token counts. These are totals across steps, not one prompt's size.
  Optional `--expect-output <ASCII token, max 1024 chars>` may be repeated up to twelve times.
  `--expect-output-file <path>` supplies the same tokens from a file instead — one per UTF-8
  line (optional BOM, LF or CRLF, line edges trimmed, blank lines ignored, at least one token
  required), so a generator's ordered list is handed over as a file rather than retyped into
  repeated flags. The two forms cannot be combined: tokens come from one source per call, so a
  written order is never interleaved with a typed one. A rejected token names the flag you
  passed and the failing token's position and value.
  Every token is checked literally in stdout; any missing token returns exit 4,
  names every missing token on stderr (a claude/grok result that fails its format check exits `4`
  first, without the list), and preserves the raw output file.
  `outputCheckStatus` remains the aggregate compatibility value. Both receipts
  always include `outputChecks`: ordered `{ token, status }` records for requested
  tokens, or `null` when no output check was requested.
  Because those records retain literal tokens, never place either receipt sink under
  a vendor-readable `--cwd` or reuse it as a later vendor input: a replay could falsely satisfy a check.
  Optional `--expect-total <n>` declares how many sections existed (1..1000; it requires expected
  output tokens, from either form, and is never derived from the file's line count — deriving it
  would make full and partial registration indistinguishable, which is the one thing it exists to
  tell apart). It is recorded as `expectedTotal` and never used in judgement, so exit codes are
  unchanged. Read it three ways: `null` means unreported, so partial registration cannot be ruled out;
  equal to `outputChecks.length` is a full registration — every section was registered; greater means the caller registered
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
  and `provider` only for API. Raw CLI rows record the measured, credential-redacted
  `argv` and resolved `executable`; API rows use `null` because no process exists.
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
  boundary. The base exit set remains `0`, `2`, `3`, `4`, and `124` (a failed vendor child keeps its own code, for example `1`); live plan/review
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
  own time limit (30 minutes by default before Claude Code 2.1.288), and reaching it kills the
  dispatcher and the vendor CLI together, leaving no receipt.
  Claude result JSON binds the observed model
  family, token usage, and cost into `vendorUsage`; empty, malformed, or
  wrong-model output returns exit 4. Two separate paths carry the caller's own
  configuration into a vendor child — lifecycle hooks, and the instruction files
  the CLI reads by itself (`AGENTS.md`, `CLAUDE.md`) — and in `--mode plan|review`
  both are blocked by default for codex and claude, so a reviewer sees the brief
  instead of the caller's progress state. `--host-hooks`/`--host-docs` re-allow
  one path (on claude only together with `--host-skills`), `--no-host-hooks`/`--no-host-docs` block it in a call with no `--mode` too,
  and every call records `hostIsolation` in both receipts — a raw invoked row has
  the exact flags and environment variables handed to the child, while portable rows replace
  dispatcher-owned config paths and the validated Claude deny-rule vector with stable bundled labels; a valid dry-run
  has its planned vector, and every other pre-spawn failure has empty arrays.
  What the child then enforced is not recorded:
  passing a flag and the flag taking effect are different things. An `AGENTS.md` in the
  codex home is NOT covered by the document switch. `--host-skills` (claude only)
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
  A host Claude setting can block `bypassPermissions` (`permissions.disableBypassPermissionsMode`); the
  child then runs in that setting's `defaultMode`, so shell commands can be denied while the call still
  exits 0. For every Claude call that requests
  `bypassPermissions` (plan/review with the shell open, and a call with no `--mode`) the dispatcher reads
  the permission mode the child reports in its start event and compares it with the request. When they
  match, nothing changes for the caller: `--out` is still the one-line result object, and exit, stderr and
  receipt fields are the same (the raw receipt's `argv` and dry-run show the stream output flags). When they differ, or the child reports no mode, the call exits `7` — stderr says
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

  Callers may explicitly add `--mode plan` or `--mode review` to text dispatches.
  These modes keep the same real project cwd; they do not create a sandbox,
  separate review worktree, execution snapshot, or reduced review packet. For Claude, plan/review identities
  remain distinct in the receipt and both use `Read,Glob,Grep,Bash,PowerShell` plus
  `--permission-mode bypassPermissions` by default, without native
  plan workflow. Skills and plugins stay off unless `--host-skills` adds the `Skill`
  tool; `--no-host-shell` removes Bash/PowerShell and the permission mode instead.

  **How much a mode actually restricts depends on the vendor, and for Codex it
  restricts nothing.** Claude removes the built-in Write/Edit tools through its
  `--tools` allowlist but retains a shell by default; AGY uses native plan plus a
  read-only input profile. The
  Codex CLI has no such layer — its only way to narrow permissions is the sandbox
  (`-s read-only`), which this project does not use. Codex's `exec review` selects
  a review workflow, not a permission level (`codex exec review --help` offers only
  target selectors like `--uncommitted` and `--base`). A `--mode review`
  Codex call's sandbox value comes from
  `~/.codex/config.toml`, not from the mode. For Codex reviews, prohibit writes
  in the brief and inspect the post-call worktree observation; it reports
  changes but does not identify who made them. Do not count `--mode review`
  as a permission restriction.
  Grok plan/review is stronger than Codex: `--permission-mode plan` plus a closed
  `--tools` allowlist. Unknown tool names fail-open, so `plan` is the floor.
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
  fail closed with exit 4 on empty output. AGY explicit plan/review automatically
  applies the `agy-native-readonly/v1` input profile so an ordinary brief that mentions
  `git diff` is handled with native read/list/search instead of a headless shell command.
  AGY plan/review reads only inside `--cwd`: a read outside it is auto-denied and agy ends
  the turn with no output. With `--err`, the dispatcher then prints `agy permission denied`
  naming the denied tool and both receipts add `vendorDenial` (the exit stays 4). Put the
  files a review needs inside `--cwd` or in the brief.

  Comparing model cost from a **CLI receipt**? Use
  `(inputTokens - cachedInputTokens) + outputTokens`. Do not add
  `reasoningOutputTokens` — it is already part of `outputTokens`. API providers do not
  report cached-input usage (`cachedInputTokens` is absent in raw usage or `null` in the
  portable shape), so do not copy this formula there or cached input may be charged twice.

## Requirements

- **Claude Code** (the host that runs the skill)
- **Codex CLI** — `npm install -g @openai/codex`, then `codex login`
  (ChatGPT account or API key)
- **Antigravity CLI (`agy`)** — Windows PowerShell:
  `irm https://antigravity.google/cli/install.ps1 | iex`
  (macOS/Linux: `curl -fsSL https://antigravity.google/cli/install.sh | bash` /
  Windows CMD: `curl -fsSL https://antigravity.google/cli/install.cmd -o install.cmd && install.cmd && del install.cmd`),
  then sign in with a Google account.
  **v1.0.15 or later required** — earlier versions silently drop output in
  non-TTY contexts on Windows (fixed upstream). Passing `--effort` separately with a base
  model ID needs 1.1.26 or later, where agy took reasoning effort as its own axis.
- **Grok CLI** — Windows PowerShell: `irm https://x.ai/cli/install.ps1 | iex`,
  then `grok login` (SuperGrok OAuth). Text only; image operations are rejected.
- **Devin CLI** — install and sign in with Devin OAuth. Text only; call it explicitly
  with `--vendor devin`. Windows fallback: `%LOCALAPPDATA%\devin\cli\bin\devin.exe`.
  Devin has no `--effort`; pick the effort in the slug — SWE-2 is `swe-2-high`, `swe-2-medium`,
  or `swe-2-max` (Free, 262K), and the alias `swe` runs as SWE-2 High. The receipt's
  `vendorUsage.actualModels` shows the model that ran; `devin models list` shows the current list.

Any CLI vendor is optional; installed and authenticated vendors work independently.

### API providers (generation path only) — optional

The CLI vendors above need no keys; each CLI carries its own auth. Keys matter only
for the **API transport** of `--request-json`, which contacts one HTTP provider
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
It sends one 64-token, zero-retry request per listed provider through the existing
`--request-json` path and prints provider, model, status, duration, and `failureClass`.
It does not cache results or select a replacement model; ordinary configured receipts
are the only durable evidence.

```bash
cp .env.local.sample .env.local   # then fill in only the providers you use
```

**The dispatcher never reads `.env.local` on its own.** You pass the path as
`env_file` inside the request JSON, and it is read at that moment. Key *values* never
appear in argv, receipts, logs, errors, or documentation — adapters declare variable
*names* only. `.env.local` is git-ignored by the shipped `.gitignore`; only the
`.sample` template is tracked.

Fill in only what you need. Naming a provider whose key is absent fails with
`auth-failed`/`user` — the dispatcher does not fall back to another provider, by design.

## Install

### A. As a plugin (recommended)

```
/plugin marketplace add stepbyjason-lab/second-opinion
/plugin install second-opinion@second-opinion
```

### B. CLI (headless / scripted)

```bash
claude -p "/plugin marketplace add stepbyjason-lab/second-opinion"
claude plugin install second-opinion@second-opinion
```

`claude plugin install` doesn't appear in `claude plugin --help`, but it works.
Useful when you can't open the
interactive `/plugin` dialog.

For non-Claude hosts, use the exact skill path supplied by that host's
available-skills catalog. Join its root alias and relative path literally;
repeated marketplace/plugin names in the cache are normal. Do not flatten the
path or reconstruct a version directory. On Windows PowerShell 5.1, verify the
exact path with `Test-Path -LiteralPath`; an empty
`rg --files ... | rg '...$'` result is not proof that the skill is absent.

### C. Manual copy

```bash
git clone https://github.com/stepbyjason-lab/second-opinion
cp -r second-opinion/plugins/second-opinion/skills/second-opinion ~/.claude/skills/
```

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
Have Devin review this with swe-2-max.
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
(OpenAI / Google / xAI / Cognition).** The skill is instructed to keep secrets, credentials, and raw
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
  (official, Apache-2.0) alongside — the two don't conflict.
- Tested on Windows (Git Bash), including image generation. macOS/Linux
  use the same command structure but are untested.

### Codex permissions

For Codex text calls, the dispatcher does not set sandbox or approval: they are inherited from the user's `~/.codex/config.toml` (`sandbox_mode` and `approval_policy`). Explicit CLI options, profiles, or app session policy may change the actual call, so one config line does not prove its policy. Before dispatch, check the sandbox and approval lines in the actual stderr execution header; before an implementation loop, briefly write a file in the workspace to verify writing works. `danger-full-access` removes file access restrictions and is different from OS administrator privileges. Enable it only with user consent; neither the dispatcher nor installation enables it implicitly. To revert this configuration change, remove only the two added `sandbox_mode` and `approval_policy` lines.

### Reviewer shell safety

Claude `--mode plan|review` with a shell denies direct `git push/reset/clean/checkout/restore/switch/rm/commit/merge/rebase`, `git branch -d/-D/--delete`, mutating `git stash` (bare, option-led forms such as `-u`, push/save/pop/apply/drop/clear/branch), PowerShell `Remove-Item` and `rm/del/ri/erase/rd/rmdir`, and Bash `rm/rmdir`. The help and version forms of `git stash` (`-h`, `--help`, `--version`) are denied too — an intended cost of keeping the argv short; read help with `git help stash`. The rules cover `&` and pieces joined with `;` or a pipe; a denied line does not run, its command appears in `permission_denials`, and later commands may run. Git reads (`diff/log/status/show/rev-parse/blame/ls-files`, branch list, stash list/show, including `git -C` reads), PowerShell reads and pipelines, `node --test`, `node` and `node -e`, and file writes such as `Set-Content`, `Out-File`, redirection, `New-Item`, `Copy-Item`, and `Move-Item` still run without approval. Nested `cmd`/PowerShell/Node calls, .NET deletion, and `git -C`/`git -c` before a mutating subcommand bypass these direct rules; the review brief's prohibition and observation below cover the rest. `--no-host-shell` removes the shell and permission mode.

For every vendor's live plan/review call, the dispatcher compares the cwd Git worktree at start and end. It counts created, modified, deleted and staging changed paths, plus HEAD and branch changes. Pre-existing dirty paths count only if they change again; this call's own `--out`/`--err` and receipt files, ignored files, and changes undone before exit do not count. Untracked nested Git repositories and submodule interiors are not observed or copied. Clean committed files are not copied before the call; if changed or deleted, Git rebuilds their contents from the commit at call start. Line-ending and filter conversion can make this preservation differ from the original working-tree bytes. Pre-existing uncommitted and untracked files are preserved byte for byte. A change says the tree changed during the call, without assigning it to the reviewer. Results are `unchanged`, `changed`, `unavailable` (cwd outside Git), and `failed` (with a reason). The raw receipt contains paths, kinds, HEAD/branch before and after, failure reason, and before-content locations for modified/deleted files, including pre-existing uncommitted contents. Failed observation also retains any before-content already copied. Whenever preservation remains, `~/.second-opinion/worktree-preservations.jsonl` appends its location and timestamp. A log write error is reported separately without erasing the observed paths. Only observed modified/deleted before-content remains after a completed observation, and it is never restored automatically. The portable receipt contains the result and changed path count only, without paths, preservation locations, or failure reason. `changed` emits one stderr line with the count and any HEAD/branch changes; `failed` emits one with the reason. When the child succeeds, `changed` exits 5 and `failed` exits 6; these are distinct from 0/2/3/4/124. Child failure or timeout retains its exit code, with the observation in stderr and receipts. `--out` stays as written. Omitted mode and `--dry-run` have no observation result.

Ignored files, untracked nested Git repositories, submodule interiors, and files outside the cwd Git repository are not observed or preserved; their before contents cannot be recovered by this feature.

## License

[MIT](./LICENSE)
