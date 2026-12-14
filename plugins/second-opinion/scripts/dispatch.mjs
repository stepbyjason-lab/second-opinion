// second-opinion dispatcher — the one canonical way to call an external vendor.
//
// Run `node dispatch.mjs --help` first — it lists the flags, the per-combination
// requirements, and the two path bases. The flag/vendor/operation names there are
// printed from the same constants the parser enforces; the conditional rules are
// prose and must be kept in step by hand when validation changes.
// This header is a shortcut for someone who already has the file open — the
// hard part is usually finding the file at all, so start here:
//
//   FINDING THIS FILE — never hardcode a version directory. That is how a caller
//   silently pins an old build: one stayed on 0.8.2 and kept hitting agy's
//   5-minute internal timeout long after 0.8.3 fixed it.
//     Claude Code : "$CLAUDE_PLUGIN_ROOT/scripts/dispatch.mjs"
//                   or read plugins["second-opinion@second-opinion"][0].installPath
//                   from ~/.claude/plugins/installed_plugins.json
//     other hosts : use the exact path from that host's available-skills
//                   catalog. Join its root alias and relative path literally;
//                   repeated marketplace/plugin names are normal and must not
//                   be flattened. Codex, for example, installs under
//                   <CODEX_HOME>/plugins/cache/second-opinion/second-opinion/<version>.
//                   Only if the host provides no catalog or manifest should a
//                   caller discover the current version in that host's own cache.
//
//   CALLING IT (brief is a file; Codex/AGY/Claude receive its contents on stdin,
//   while Grok/Devin receive the file path.
//   --operation is omitted below because omitting it means text; image-analyze,
//   media-analyze and image-generate have to be named.)
//     node <dispatch> --vendor codex  --brief b.txt --cwd <dir> --out o.txt --err e.txt
//     node <dispatch> --vendor agy    --brief b.txt --cwd <dir> --model gemini --effort medium --out o.txt --err e.txt
//     node <dispatch> --vendor claude --brief b.txt --cwd <dir> --model sonnet --effort low --out o.txt --err e.txt
//     node <dispatch> --vendor grok   --brief b.txt --cwd <dir> --model grok --effort medium --out o.txt --err e.txt
//     node <dispatch> --vendor devin  --brief b.txt --cwd <dir> --model swe-2-max --out o.txt --err e.txt
//
//   RECEIPTS — SECOND_OPINION_RECEIPT remains private and keeps its raw v1
//   locators. SECOND_OPINION_PORTABLE_RECEIPT is an independent, optional JSONL
//   sink. Its closed emitter excludes dispatcher-owned locator fields, but free-
//   form vendor vocabulary can still contain sensitive text, so review portable
//   content before public sharing. A non-empty environment variable wins over the
//   matching `receipt`/`portableReceipt` key in ~/.second-opinion/config.json (an
//   empty or whitespace-only one falls back to the config value); malformed or
//   absent config is ignored, and no default path is invented. Each sink is attempted independently
//   after a dispatch; receipt I/O remains fail-open. The base exit set remains
//   0, 2, 3, 4, 124 (a failed vendor child keeps its own code, for example 1); plan/review worktree observation additionally uses
//   exits 5 (changed) and 6 (observation failed) after child success. A claude call
//   that requested bypassPermissions exits 7 after child success when the permission
//   mode the child reported differs or was not reported; 7 comes before 5 and 6.
//   `ts` is only a timestamp, not a correlation key. A dispatch
//   is not guaranteed to write two rows.
//
//   --help lists the main per-vendor rules in prose; validation is authoritative
//   and names what is missing when a call is wrong. Every prose copy of a rule
//   must be kept in step with the checks by hand.
import { listModels } from "./release-model-catalog.mjs";
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, closeSync, copyFileSync, createWriteStream, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readlinkSync, readSync, readdirSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, parse as parsePath, relative, resolve, sep } from "node:path";
import { TextDecoder } from "node:util";
import { finished } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { CLAUDE_BYPASS_MODE, CODEX_AUDIO_DISCLOSURE, CODEX_DIRECT_AUDIO_EXTENSIONS, CODEX_IMAGE_EXTENSIONS, CODEX_TRANSCODE_AUDIO_EXTENSIONS, CODEX_VIDEO_DISCLOSURE, CODEX_VIDEO_EXTENSIONS, DISPATCH_MODES, IMAGE_BACKGROUNDS, IMAGE_GENERATE_VENDORS, IMAGE_OUTPUT_EXTENSIONS, MAX_IMAGE_COUNT, MAX_IMAGE_GENERATE_INPUT_BYTES, MIN_IMAGE_COUNT, OPERATIONS, PolicyError, VENDORS, VENDOR_IMAGE_ASPECT_RATIOS, VENDOR_IMAGE_MAX_INPUTS, applyGrokHarnessIsolationEnv, applyVendorHostIsolationEnv, buildVendorInvocation, classifyCodexMediaExtension, claudeRequestsBypass, codexNeedsAppServer, composeVendorInput, effectiveInputProfile, effectiveVendorMode, executableName, expandImageOutputPaths, grokNeedsHarnessIsolation, hasImageGenerateControls, hostIsolationRecord, isAnalyzeOperation, normalizeVendor, originalImageBackupPath, resolveExecutable } from "./vendor-policy.mjs";
import { appendPortableReceipt, buildPortableReceipt, MAX_EXPECT_OUTPUTS, MAX_EXPECT_TOTAL, MAX_FREE_STRING, preparePortableUsage } from "./portable-receipt.mjs";

export const MAX_BRIEF_BYTES = 8 * 1024 * 1024;
export const MAX_VENDOR_USAGE_BYTES = 64 * 1024 * 1024;
export const MAX_CODEX_INLINE_MEDIA_BYTES = 20 * 1024 * 1024;
export const MAX_CODEX_MEDIA_SOURCE_BYTES = 512 * 1024 * 1024;
export const MAX_CODEX_VIDEO_KEYFRAMES = 8;
export const MAX_CODEX_MEDIA_IMAGES = 16;
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MODEL_SHORTHAND_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max", "ultra"]);
const MODEL_CATALOG_SCHEMA = 1;
const MODEL_CATALOG_TTL_MS = 24 * 60 * 60 * 1000;
// A background refresh runs three listings under a 20s timeout each, so a lock
// this old is presumed to belong to a refresh that died without releasing it
// (age is the only test; whether that process is still alive is not checked).
const MODEL_CATALOG_LOCK_STALE_MS = 10 * 60 * 1000;
const MODEL_CATALOG_TAKEOVER_STALE_MS = 60 * 1000;
const MODEL_CATALOG_FILENAME = "model-catalog-v1.json";
// argv[0] of the detached child that refreshes the catalog. It is not a caller
// flag: help lists none of it, and the parser never sees it.
const MODEL_CATALOG_REFRESH_ARG = "--internal-refresh-model-catalog";
// Tails that name how a model runs, not which model it is. A catalog name that
// ends in one of these is the same version as the name without it.
const MODEL_EFFORT_TAILS = Object.freeze(["none", "low", "medium", "high", "xhigh", "max", "ultra"]);
const MODEL_VARIANT_TAILS = new Set([...MODEL_EFFORT_TAILS, "fast", "priority"]);
const RECEIPT_CONFIG_FILENAME = "config.json";
const MAX_RECEIPT_CONFIG_BYTES = 1024 * 1024;
const MODEL_CATALOG_VENDORS = Object.freeze(VENDORS.filter((vendor) => vendor !== "devin"));
const SINGLE_OPTIONS = new Set(["--vendor", "--operation", "--brief", "--cwd", "--model", "--effort", "--mode", "--timeout", "--out", "--err", "--lens-id", "--expect-output-file", "--expect-total", "--aspect-ratio", "--background", "--image-out", "--count", "--dry-run", "--host-hooks", "--no-host-hooks", "--host-docs", "--no-host-docs", "--host-mcp", "--no-host-mcp", "--host-skills", "--host-shell", "--no-host-shell"]);
// Flags that stand alone instead of taking a value. They still live in
// SINGLE_OPTIONS so the unknown-argument and duplicate checks cover them.
const BOOLEAN_OPTIONS = new Set(["--dry-run", "--host-hooks", "--no-host-hooks", "--host-docs", "--no-host-docs", "--host-mcp", "--no-host-mcp", "--host-skills", "--host-shell", "--no-host-shell"]);
// Accepted --vendor spellings: the canonical set plus the "antigravity" alias
// normalizeVendor() folds into "agy". Kept next to VENDORS so a new vendor is
// one edit, and so usage text and validation cannot disagree.
const VENDOR_INPUTS = Object.freeze([...VENDORS, "antigravity"]);
const HELP_FLAGS = new Set(["--help", "-h", "help"]);

export class CliError extends Error {
  constructor(message) { super(message); this.name = "CliError"; }
}

function absoluteFrom(base, value) { return isAbsolute(value) ? resolve(value) : resolve(base, value); }
function samePath(left, right) { return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right; }
function assertRegularFile(path, label) {
  try { if (!statSync(path).isFile()) throw new Error(); }
  catch { throw new CliError(`${label} must be an existing regular file: ${path}`); }
}
function assertDirectory(path, label) {
  try { if (!statSync(path).isDirectory()) throw new Error(); }
  catch { throw new CliError(`${label} must be an existing directory: ${path}`); }
}
// One token per line, because the producer is a composer writing an array and the
// consumer was a human retyping it — that retyping is what this flag removes, so
// the format has to survive whatever wrote the file. A Windows producer adds a BOM
// and CRLF, and an editor leaves trailing spaces; all three would otherwise die in
// the "no whitespace" check below with the file looking correct to the caller.
// Trimming each line makes "ignore blank lines" a special case of one rule rather
// than a second rule. Zero tokens is refused rather than treated as "no check
// requested": the caller named a file, so an empty one is a mistake, not a choice.
function expectedOutputsFromFile(path) {
  assertRegularFile(path, "--expect-output-file");
  let text;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path)); }
  catch { throw new CliError(`--expect-output-file must be a readable UTF-8 file: ${path}`); }
  const tokens = text.split("\n").map((line) => line.trim()).filter(Boolean);
  if (tokens.length === 0) throw new CliError(`--expect-output-file contains no tokens: ${path}`);
  return tokens;
}

// Single-value flags and vendor/operation names come from the parser constants, so
// a new one shows up here without a second edit; repeatable flags (--input,
// --expect-output) and --request-json/--response-json are listed by hand. A caller that guessed
// wrong should never have to read this source to recover — the unknown-argument
// error below prints the same list.
// Keep the prose short. An earlier draft restated the whole call contract — which
// flags each vendor needs, which modes apply where — and review found a fresh
// batch of inaccuracies every pass, because hand-written rules duplicate
// validation logic and drift from it silently. The lists come from the same
// constants the parser enforces; the conditional prose is hand-maintained and the
// validation errors, generated by the checks themselves, are the authority: they
// name the missing flag, the unsupported combination, or the rejected value at
// the moment it matters.
export function usageText() {
  const flags = [...SINGLE_OPTIONS, "--input", "--expect-output"].sort().join(" ");
  return [
    "second-opinion dispatcher — call an external vendor through one audited path.",
    "",
    "  node dispatch.mjs [--vendor <v>] [--model <m>] [--operation <op>] --brief <file> [options]",
    "    (give --vendor, --model or both; leaving out both is refused)",
    "  node dispatch.mjs --request-json <file> --response-json <file>",
    "",
    `  vendors    : ${VENDOR_INPUTS.join(", ")}`,
    `  operations : ${OPERATIONS.join(", ")}`,
    `  flags      : ${flags}`,
    `  help       : ${[...HELP_FLAGS].join(" ")}  (first argument only)`,
    "",
    "  MADI GATE EXAMPLE — the author gate and the review gate send the same call. Only the brief,",
    "    the completion tokens and --expect-total (the count of those sections) differ, so this one shape covers both:",
    "    node dispatch.mjs --vendor codex --model terra --effort high --brief <gate-brief.txt>",
    "      --cwd <target> --out <gate.out> --err <gate.err> --no-host-hooks --no-host-docs",
    "      --expect-output-file <tokens.txt> --expect-total 7",
    "    (--model terra is a bare family name. Check which ID it resolved to with --dry-run (modelRequested -> model)",
    "    and the receipt's model; the MODEL NAMES points below say what to rely on.)",
    "  Tokens: an author gate registers one per stage — build, the artifact's own check, the two scope",
    "    edges, repair, rerun, and the revision check from the second round on, so six or seven. A",
    "    review gate registers one per lens, usually one to three, where repeating --expect-output is",
    "    simpler than a file. Either way a run counts as finished only when every registered token appears",
    "    (a missing one exits 4 when the vendor itself exits 0; see --expect-output below); a stage with no token is not checked, and --expect-total stays the caller's",
    "    own declaration of how many sections there were.",
    "  No --mode on codex: its native review workflow replaces the brief's report format with its own",
    "    and narrows no permissions, so the isolation a mode would have given is passed explicitly",
    "    instead. A Claude reviewer takes --mode review, which blocks host configuration by itself.",
    "  Independent second pass: keep the same brief and --cwd, change only --vendor, that vendor's",
    "    --model/--effort, its mode rule above, the host-isolation flags it accepts (--no-host-hooks/--no-host-docs",
    "    are codex/claude only), and the output paths. Reviewers must not edit.",
    "  Grok review baseline: add --model grok --effort medium; the dispatcher",
    "    forwards the --effort value to the Grok CLI, changed only by the effort-label normalization below.",
    "  agy 1.0.15 or later is required (earlier versions drop output in Windows non-TTY contexts).",
    "  On agy 1.1.26 or later, reasoning effort is its own axis: use --effort low|medium|high",
    "    with a base model ID. AGY defaults to Gemini 4 Hydrogen; omit --model with --vendor agy,",
    "    or use --model gemini. The default without --effort uses gemini-4-hydrogen-high.",
    "    --effort xhigh selects the exact catalogued Hydrogen, Carbon or Neon XHigh model ID.",
    "    If that variant is absent from the catalog, the --effort xhigh call is rejected. With an explicit suffixed ID,",
    "    omit --effort.",
    "    Two spellings of effort are both live on AGY. A base ID (gemini-4-hydrogen) takes --effort low|medium|high; a",
    "    tailed ID (gemini-4-hydrogen-high, or another catalog ID ending in low, medium or high) carries its effort in the",
    "    name and takes no --effort. A model that resolves to an ID ending in low, medium, high or xhigh, given together",
    "    with --effort, is refused (exit 2) before agy is called. Apart from rebuilding a Gemini 4 name the caller wrote",
    "    with its own effort word (hydrogen-low becomes gemini-4-hydrogen-low), the dispatcher adds a tail in two places",
    "    only: a Gemini 4 base ID without --effort (gemini, an omitted model, argon, hydrogen,",
    "    carbon, neon, or an exact base ID such as gemini-4-argon) becomes ...-high whatever the catalog lists, and",
    "    --effort xhigh becomes the catalogued ...-xhigh ID (xhigh with an already tailed ID is rejected, exit 2).",
    "    These names carry a version because agy accepts only the full Gemini 4 IDs.",
    "    Gemini 4 has four models: Argon (early premium), Hydrogen (later, value), Carbon (later premium) and Neon. Only",
    "    Hydrogen is ever chosen without being named; Argon, Carbon and Neon run only when you name them (argon, carbon, neon,",
    "    an exact ID such as gemini-4-argon, or another name your catalog gives them), and a bare gemini never moves to any of them. Gemini 4",
    "    without a model name (gemini-4, Gemini 4, gemini-4-high) is refused, exit 2, listing the four IDs.",
    "    A name holding gemini4, argon, hydrogen, carbon or neon anywhere, other than an exact Orchestrator ID, is read lowercased with all but letters",
    "    and digits removed, and must be: an optional agy or antigravity prefix, an optional gemini or",
    "    gemini 4, one of argon, hydrogen, carbon or neon, and an optional single effort word (low, medium, high;",
    "    xhigh only for hydrogen, carbon or neon). Anything else (gemini4, gemini-4.0-hydrogen, hydrogen-max) is",
    "    refused. A model name without the 4 (hydrogen,",
    "    gemini-hydrogen) is that Gemini 4 model too. A Gemini 4 model may be missing from the account's",
    "    catalog; without it the call fails at agy. Call an Orchestrator by its exact ID:",
    "    gemini-pro-orchestrator, gemini-pro-orchestrator-argon or gemini-pro-orchestrator-neon. A display name such as Orchestrator (Argon) is refused.",
    "    These Gemini 4 rules apply with --vendor agy or with no --vendor. Another --vendor is not checked",
    "    against them (--vendor codex --model gemini-4 is not refused).",
    "  Linked-worktree Grok/AGY review: Grok's explicit modes pass a read-only tool list with no shell; AGY's run",
    "    agy's own plan mode, and a brief prefix tells it to use only file listing, reading and search (an",
    "    instruction, not a tool list the dispatcher enforces). Do not count on either running git. Put",
    "    the exact diff and changed-file list in the brief; never ask them to discover .git.",
    "",
    "  --brief is a FILE; Codex/AGY/Claude receive it on stdin (Codex audio/video app-server calls send it in turn/start), Grok/Devin via --prompt-file.",
    "  Omit --operation for a text call; image-analyze, media-analyze and image-generate must be explicit.",
    "  Codex audio/video --input (media-analyze or image-analyze) runs codex app-server --stdio (localImage + localAudio)",
    "  and requires an explicit --model whose catalog entry advertises audio input_modalities (for example --model astra).",
    `  Codex has no native video input: video inspection is ${CODEX_VIDEO_DISCLOSURE} (ffprobe/ffmpeg extracts up to`,
    "  8 scene-change keyframes, supplementing with uniform frames only when fewer than 2 scenes appear, plus a 64 kbps",
    "  mono MP3 audio track into an isolated temporary folder removed on exit), recorded as mediaInspection in both receipts",
    `  (pure audio inputs record ${CODEX_AUDIO_DISCLOSURE}). Static-image-only Codex calls keep codex exec -i.`,
    "  Grok image-generate works when --mode is omitted (explicit --mode, image-analyze and media-analyze are rejected); verify the output file.",
    "  IMAGE GENERATION (--operation image-generate on codex, agy, grok; omit --mode; claude and devin exit 2):",
    `    --aspect-ratio <r> : agy accepts ${VENDOR_IMAGE_ASPECT_RATIOS.agy.join(", ")} (default 1:1);`,
    `                         grok accepts ${VENDOR_IMAGE_ASPECT_RATIOS.grok.join(", ")} (default auto);`,
    `                         codex accepts ${VENDOR_IMAGE_ASPECT_RATIOS.codex.join(", ")} (default auto).`,
    "                         Unsupported values exit 2 before spawn with the vendor's allowed list.",
    `    --background <m>   : codex only (${IMAGE_BACKGROUNDS.join(", ")}); grok and agy exit 2 before spawn.`,
    "    --input <file>     : reference/edit image(s) (.png/.jpg/.jpeg/.webp/.gif, <=50MB; max 5 on codex, max 3 on grok/agy).",
    "                         Grok single-image edit locks output to the input ratio: 1 --input with a different",
    "                         --aspect-ratio exits 2 before spawn (pass 2+ --input images, or use codex or agy).",
    "    --image-out <file> : destination path (.png/.jpg/.jpeg/.webp). With --count 2..4 writes <stem>-1<ext>..<stem>-N<ext>.",
    "    --count <1..4>     : image count (grok runs parallel built-in tool calls in one run; codex and agy run sequential calls).",
    "    Exact ratio check  : when an explicit non-auto --aspect-ratio differs from the generated pixel ratio (>0.5%),",
    "                         the original is kept at <stem>.original<ext> and local ffmpeg center-crops the final file.",
    "                         Raw receipts record imageGenerate metadata and measured width x height.",
    "  Omission is never read as an image or media call: an omitted operation with --input is rejected, not inferred.",
    // The sibling above taught its own omission and this one did not, so a caller who
    // read that line reached for --mode default and got a validation error instead.
    // What each mode does per vendor is further down; this is only what omitting means.
    "  Omit --mode for the full-access default call: no plan/review narrowing. The dispatcher still adds what is",
    "  described below for a call with no --mode — claude runs with --safe-mode (skills, plugins, hooks, MCP and",
    "  CLAUDE.md off) unless --host-skills, Devin gets its bundled config, and --no-host-hooks, --no-host-docs and",
    "  --no-host-mcp add their blocks (--no-host-shell needs --mode plan or review and is refused here) —",
    "  and codex image-generate always runs with -s workspace-write; the vendor's own settings, such as Codex's",
    "  sandbox_mode, still apply. plan and review are the only values --mode takes,",
    "  and `--mode default` is rejected rather than treated as the omission it looks like.",
    "  THE NEXT BLOCK IS ABOUT --request-json. A --vendor call has no same-provider retry and no",
    "  payload-silence detection, and its time limit is --timeout (see below): elapsed time from spawn, 3600s",
    "  by default. --request-json's 3600s backstop counts paid execution only and leaves out retry sleeps. The",
    "  two share receipt evidence. Skip to \"Codex token usage is read back\" for --vendor calls.",
    "  --request-json selects one named HTTP/subscription provider with same-provider retry,",
    "  payload-silence detection, an optional caller deadline, and provider attribution.",
    "  Cross-provider routing and budgets belong to the caller; budget is rejected.",
    "  Retry defaults: max_retries=5, full-jitter exponential backoff capped at 60s.",
    "  Silence defaults to 600s via silence_timeout_seconds; legacy connect/read fields are absorbed.",
    "  timeout_seconds is an optional caller deadline; without it there is no total elapsed-time cap.",
    "  Paid execution retains a 3600s dispatcher cost backstop; retry sleeps do not count.",
    "  Retry-After scheduling is capped at 3600s. When the call ends in an HTTP failure, the final attempt's raw",
    "  Retry-After value is recorded (secrets redacted); a call that later succeeds records none.",
    "  Among parsed response bodies only a present empty string is transient; missing/non-string text and malformed",
    "  JSON/SSE are permanent (a Gemini part whose text is not a string counts as empty). HTTP 429/5xx, network",
    "  errors and connect/read timeouts are retried as well. In a stream, once text has arrived a later part whose",
    "  text is not a string is skipped, and a final SSE fragment with no line end is ignored.",
    "  A string holding only whitespace counts as empty here.",
    "  The Gemini provider drops parts marked `thought: true` (the model's reasoning) from the answer, in non-stream",
    "  and stream text alike; a response that holds only thought parts counts as empty and is retried.",
    "  --response-json cannot alias request/env/receipt files and is replaced atomically.",
    "  Subscription generation honors receipt sinks; HTTP generation records them too.",
    "  HTTP generation receipts record the requested model and whether the provider reported a matching one (not",
    "  the reported ID itself), stop signals, prompt bytes, and the",
    "  attempt count and waits (effort is null there). A subscription generation leaves one ordinary CLI receipt",
    "  per attempt and no aggregate attempt record.",
    "  Codex token usage is read back from Codex's own rollout log and is not always there in time.",
    "  `vendorUsage: null` is therefore not evidence that the vendor did not run — read",
    "  `vendorUsageStatus` to tell the two apart.",
    "  Run provider-probe.mjs explicitly for a one-shot status/duration/failure-class table.",
    "  Without --vendor, --model is matched against a cache-first provider catalog, except gemini and",
    "  the Gemini 4 names: the rules above send an accepted one to agy without a catalog name lookup",
    "  (only --effort xhigh checks the catalog, for its exact XHigh ID, and is refused when it is absent)",
    "  and refuse the rest with exit 2.",
    "  --list-models: offline read-only JSON of the release snapshot and local execution sources.",
    "  Source status: ok, empty, missing, corrupt, unavailable or direct-only; connectivity is unknown.",
    "  Exit 0 when all sources are ok (or Devin direct-only), otherwise 1; extra arguments exit 2.",
    "  Catalog metadata is cached at ~/.second-opinion/model-catalog-v1.json, and the dispatcher refreshes it on",
    "  its own schedule, so a later call can see a different catalog. Codex re-reads its own local cache every call,",
    "  --vendor devin never reads the catalog, and --request-json is outside it: no newest-model mapping and no refresh.",
    "  MODEL NAMES. A --vendor you give is never changed. The contract is these four points; SKILL.md, section",
    "  \"영수증 필드와 버전 없는 모델 이름 규칙 (정본)\" (receipt fields and bare model names), holds the same four.",
    "  1. A bare family name (sol, luna, terra, astra, opus, sonnet, fable, haiku, grok) is meant to resolve to that",
    "     family's newest catalog model, but depending on the catalog it can resolve to another ID or be passed as written.",
    "  2. Check which ID a name resolved to with --dry-run (modelRequested -> model) before the call, and with the",
    "     receipt's model after it.",
    "  3. When a call must be reproducible, pass the full model ID.",
    "  4. With --vendor omitted, a name that matches no catalog model is rejected (exit 2).",
    "  A Gemini 4 name on agy is decided by the Gemini 4 rules above, and a devin slug is forwarded as given.",
    "  Effort labels (light, very-high, maximum) are normalized to low, xhigh, max.",
    "  Nothing is ever resolved or routed to an opencodex entry. Codex's model cache also lists opencodex's proxy",
    "  routes (provider-namespaced slugs such as anthropic/…, described as \"Routed via opencodex\"); they are not Codex",
    "  models, so they are left out of the Codex catalog and are not candidates for automatic routing.",
    "  Devin is explicit-vendor only: it is excluded from model-catalog discovery, refresh, and automatic routing,",
    "  and its model slug is forwarded as given (a recognized effort word after @ in the slug is split off and refused",
    "  like --effort). Devin rejects --effort and both image operations.",
    "  Devin has no effort argument: the effort is the slug suffix, so its slugs carry a version. SWE-2 slugs: swe-2-high,",
    "  swe-2-medium, swe-2-max (Free, 262K); the alias swe runs as SWE-2 High. Refresh the list with `devin models list`.",
    "  The receipt's vendorUsage.actualModels is a reference value: it is kept only when the vendor reports a model",
    "  name, and is null when none is reported or it cannot be read (vendorUsageStatus says why when vendorUsage is null).",
    "  Do not rely on one receipt alone to decide whether the model changed.",
    "  --cwd is the vendor's workspace; omitted, it is this process's directory.",
    "  --brief/--input/--expect-output-file/--out/--err resolve from THIS process's directory, not --cwd.",
    "  Vendor-native flags (agy --add-dir, codex -s) are assembled internally.",
    "  Default --timeout is a 3600s cost backstop, not a review deadline. Never give a",
    "  review a short timeout (for example 300s): run it in background, observe liveness/--err, then require a receipt.",
    "  In Claude Code also pass the Bash tool timeout 7200000: a background job has the tool's own time limit,",
    "  and reaching it kills the dispatcher and the vendor CLI together.",
    "  --timeout is also the ONLY stop the dispatcher applies to a vendor that is merely slow: a --vendor call",
    "  has no silence detection, so a vendor that stalls burns the whole timeout (an hour by default) before the",
    "  dispatcher interrupts it (it also stops the child, exit 3, when a stdio stream fails). A growing --err",
    "  file is the usual liveness signal, though a vendor may write progress only to stdout (--out); the",
    "  dispatcher itself cannot tell a stall from long work. Long work is normal here, so judge by the output",
    "  files, not elapsed time.",
    "  --dry-run prints the argv without running the vendor.",
    "  Claude plan/review with a shell denies direct git push/reset/clean/checkout/restore/switch/rm/commit/merge/rebase,",
    "  branch -d/-D/--delete, bare or option-led stash and stash push/save/pop/apply/drop/clear/branch, plus PowerShell",
    "  Remove-Item/rm/del/ri/erase/rd/rmdir or Bash rm/rmdir. git stash -h/--help/--version are denied too",
    "  (an intended cost of a short argv; use git help stash),",
    "  including & and ;/pipe command pieces. The denied command reaches permission_denials; later commands run.",
    "  Git reads (including merge-base/merge-tree), PowerShell reads, node --test/node/node -e,",
    "  and file writes such as Set-Content,",
    "  Out-File, redirection, New-Item, Copy-Item and Move-Item still run without approval while the child honors",
    "  bypassPermissions (see the permission-mode check below). Nested programs, .NET deletion and git -C/-c",
    "  before a mutating subcommand bypass this direct rule: the brief asks the reviewer",
    "  not to, and post-call observation reports what it can see (limits below). --no-host-shell removes the",
    "  shell and permission mode.",
    "  Every vendor's live --mode plan|review compares the git worktree before/after the call. It counts",
    "  created, modified, deleted and staged paths plus HEAD/branch changes; pre-existing dirty paths count",
    "  only when they change again. This call's own --out/--err and receipt files, ignored files and changes undone",
    "  before exit do not count. Nested untracked Git repositories and submodule interiors are not",
    "  observed or copied. Ignored files, those interiors and files outside the cwd Git repository",
    "  are not observed or preserved; their before contents cannot be recovered. Clean committed files",
    "  are not copied before the call;",
    "  Git rebuilds their contents from the commit at call start if changed or deleted. This says",
    "  the tree changed during the call, not who changed it. Results: unchanged, changed, unavailable",
    "  (cwd is not a git repo), or failed with a reason. Raw receipts carry paths, kinds, HEAD/branch values,",
    "  failure reason and before-content paths for modified/deleted files. Failed observation retains copies",
    "  already made. Clean-file preservation may differ from before working-tree bytes due to line-ending",
    "  and filter conversion; dirty and untracked before-content is preserved byte for byte. Whenever copies remain, ~/.second-opinion/worktree-preservations.jsonl appends their",
    "  location and timestamp. A log write error is reported separately without replacing changed paths.",
    "  Portable receipts carry only status and changed path count. Changed/failed",
    "  emit one stderr warning. Completed observation retains only observed modified/deleted before-content",
    "  and never restores it automatically. A call that would otherwise exit 0 maps",
    "  changed to exit 5 and failed to exit 6 (a blocked or unconfirmed claude permission mode, exit 7, comes before",
    "  both); child failure/timeout keeps its own exit (for example 1, 124), and so does a failed output check (4)",
    "  while receipts and stderr still report observation. --out remains intact. Default mode and dry-run",
    "  carry no observation result.",
    `  --expect-output <token: printable ASCII 0x21-0x7e, no spaces, max ${MAX_FREE_STRING} chars> may be repeated up to ${MAX_EXPECT_OUTPUTS} times with --out; every token`,
    "  must occur literally in stdout (for a claude call that requested bypassPermissions, in its final result",
    "  line, not in the intermediate stream events). When the vendor exits 0 and a token is missing, the dispatcher exits 4",
    "  and names every missing token on stderr (a claude/grok result that fails its format check exits 4 first,",
    "  without the list); a vendor that fails keeps its own exit code.",
    "  --expect-output-file <path> reads those tokens from a file instead — one per UTF-8 line (optional BOM;",
    "  LF or CRLF), line edges trimmed, blank lines ignored, at least one token required, same validation.",
    "  It cannot be combined with --expect-output: one call takes its tokens from one source, so the order a",
    "  composer wrote cannot be interleaved with an order someone typed.",
    "  A malformed token is rejected naming the flag you actually passed and the failing token's position and value (a long value is",
    "  shown shortened; too many tokens are rejected by count alone), so a",
    "  twelve-line file does not have to be bisected by hand.",
    "  Choose tokens that are not substrings of one another; literal matching does not infer token boundaries.",
    "  --brief/--input/--expect-output-file must not name the same file as --out/--err or a receipt sink;",
    "  the dispatcher exits 2 before opening any output, so an input file is never truncated by its own call.",
    `  --expect-total <n> declares how many sections existed (1..${MAX_EXPECT_TOTAL}); it requires expected output tokens and is`,
    "  recorded as expectedTotal without changing exit codes. Compare it with outputChecks.length: equal means the",
    "  caller registered as many tokens as sections it declared (the dispatcher does not check that the tokens",
    "  differ), greater means fewer tokens were registered than declared; a total below the",
    "  registered count is rejected, so those two readings are the only ones a receipt can carry.",
    "  Host isolation (codex, claude): in --mode plan/review the caller's lifecycle hooks and the instruction",
    "  files the vendor CLI reads on its own (AGENTS.md, CLAUDE.md) are blocked by default, so a reviewer sees",
    "  the brief instead of the caller's own progress state. --host-hooks / --host-docs re-allow one axis (on claude only with --host-skills) and",
    "  --no-host-hooks / --no-host-docs block it in a call with no --mode too. A codex home AGENTS.md is NOT covered.",
    "  On claude, skills and plugins stay off by default (codex runs its own skills and plugins; only its hooks and project docs are blocked). --host-skills (claude only) enables them; the call then runs",
    "  without --safe-mode, and hooks/docs stay blocked by default in every mode through their own switches. A claude reviewer",
    "  also gets a shell so it can read git history and run tests. Its permission mode is bypassPermissions,",
    "  so ordinary shell commands do not require approval. Built-in Write/Edit/Agent tools are absent.",
    "  Direct destructive shapes are denied by",
    "  --disallowed-tools; the shell can still write: the brief forbids other writes, and post-call observation reports the changes it can see (limits above).",
    "  --no-host-shell removes Bash/PowerShell and the permission mode, leaving Read,Glob,Grep",
    "  by default; Skill remains if --host-skills was also set.",
    "  A host Claude setting can block bypassPermissions (permissions.disableBypassPermissionsMode). The child then",
    "  ignores the request and runs in that setting's defaultMode, so its shell can be denied while the call still",
    "  exits 0. For every claude call that requests",
    "  bypassPermissions (plan/review with the shell open, and a call with no --mode) the dispatcher reads the",
    "  permission mode the child reports in its start event and compares it with the request. Same: nothing changes",
    "  for the caller, and --out is still the one-line result object. Different: stderr says `permission mode differs`",
    "  (requested and actual), both receipts add permissionMode {requested, actual, status} with status different,",
    "  and a call that would otherwise exit 0 exits 7. No mode reported: only on a call that would otherwise exit 0,",
    "  which then exits 7; stderr says `permission mode unconfirmed` (requested only) and the receipts' permissionMode",
    "  has status unconfirmed and actual null. A failed child, and exit 4, keep their own",
    "  exit; 7 comes before 5 and 6. --no-host-shell requests no bypass and is not checked. The rest of the start",
    "  event is never stored.",
    "  With --host-skills the host's permissions.deny also applies to the reviewer shell and adds to the dispatcher's",
    "  deny rules. Those rules and bypassPermissions otherwise behave as in the default branch, unless a host",
    "  setting blocks bypass.",
    "  A claude child gets none of the caller's MCP servers by default. --host-mcp (claude only, alongside",
    "  --host-skills) enables them. In plan/review with the shell open, caller MCP tools also run without",
    "  approval. --no-host-mcp blocks them in a call with no --mode too. codex has no per-call equivalent.",
    "  Devin always receives the bundled config that disables imported agent/editor catalogs. Its default call",
    "  uses permission-mode dangerous so headless work never waits for approval. Plan/review add a PreToolUse hook",
    "  that blocks the write tools and returns the reason to the child while exec stays open, so the reviewer",
    "  runs git and tests itself. A running shell can still write; the brief prohibits writes and post-call",
    "  worktree observation reports changes without identifying who made them.",
    "  Always-on instructions remain.",
    "  Both receipts record hostIsolation {argv, env}: the isolation arguments only, not the whole argv (only the",
    "  raw receipt keeps the whole argv, in its own field, with values of environment variables named *API_KEY,",
    "  *TOKEN, *SECRET or *PASSWORD redacted). Raw rows keep the exact isolation vector; portable",
    "  rows replace dispatcher-owned config paths and the claude deny-rule list with stable bundled labels. A valid dry-run records the",
    "  planned vector; every other",
    "  pre-spawn failure that writes a receipt records empty arrays (errors in the command line itself and input/output",
    "  path conflicts exit before any receipt is written). AGY/Grok permission and tool controls, and Grok's harness",
    "  isolation variables, are included. The field does not claim that the child enforced those inputs.",
    "",
    "  Only the main per-vendor rules are listed here; validation enforces all of",
    "  them — run the call and the error names exactly what is missing or",
    "  unsupported.",
    "",
    // Stated here because no error can teach it: a Codex --mode review call
    // succeeds and looks restricted while running at whatever sandbox_mode its
    // own config sets, which is full access under a full-access config.
    "  --mode plan|review narrows permissions on Claude, AGY, and Grok. Codex has no",
    "  tool allowlist — its review runs at whatever sandbox_mode its own config",
    "  sets, so the brief forbids edits and post-call observation reports changes. It also",
    "  costs something: codex's native review workflow returns its own report shape,",
    "  so a brief that specifies the findings format loses to it. Give codex no --mode",
    "  when the brief owns the output, and pass --no-host-hooks/--no-host-docs directly.",
    "  Devin plan/review is separately narrowed by the bundled PreToolUse hook described above.",
    "  AGY plan/review reads only inside --cwd. A read outside it is auto-denied and agy ends the turn (agy 1.3.1)",
    "  with no output. When --err is given, stdout is empty and the call did not time out, the last 16 KB of",
    "  stderr holding agy's denial sentence (or the words auto-denied / denied permission) makes the dispatcher print `agy permission",
    "  denied` with the tool, and both receipts add vendorDenial {tool, source} (tool null when the wording is not",
    "  the exact sentence; agy 1.3.1's message names no target; other wording is not detected). The exit stays 4",
    "  when agy itself exits 0; a nonzero agy exit keeps its own code. Put the files the review needs inside --cwd",
    "  or in the brief.",
    "",
    "LOCATING THIS FILE — never hardcode a version directory:",
    "  Claude Code : \"$CLAUDE_PLUGIN_ROOT/scripts/dispatch.mjs\", or installPath from",
    "                ~/.claude/plugins/installed_plugins.json",
    "                (plugins[\"second-opinion@second-opinion\"][0].installPath)",
    "  other hosts : use the exact path from YOUR host's available-skills catalog;",
    "                join its root alias and relative path literally. Do not flatten",
    "                repeated marketplace/plugin names. Codex installs under",
    "                <CODEX_HOME>/plugins/cache/second-opinion/second-opinion/<version>.",
    "                If no catalog or manifest exists, only then discover the current",
    "                version in that same host's cache. Never use another host's copy.",
    "                On Windows PowerShell 5.1, verify catalog paths directly; an empty",
    "                rg --files ... | rg '...$' result is not proof of absence.",
    "",
    "  Set SECOND_OPINION_RECEIPT to a path to record private calls as JSON lines;",
    "  its locator-rich raw receipt must stay outside any repository.",
    "  Set SECOND_OPINION_PORTABLE_RECEIPT independently for cumulative portable JSONL.",
    "  A non-empty env value wins over receipt/portableReceipt in ~/.second-opinion/config.json; broken",
    "  config is ignored, no default path is created, and drive policy is not enforced.",
    "  Rows identify transport=cli|api; vendor is CLI-only and provider is API-only.",
    "  Its closed emitter excludes dispatcher-owned locator fields. Free-form vendor",
    "  vocabulary can still contain sensitive text, so review content before sharing.",
    "  Raw and portable appends are independent and fail-open; the base exit set remains",
    "  0, 2, 3, 4, 124 (a failed vendor child keeps its own code, for example 1), with 5 and 6 added for successful plan/review children when changed/failed, and 7 for a",
    "  claude call that would otherwise exit 0 and whose child did not report the requested bypassPermissions mode.",
    "  A configured sink may have no row after an I/O failure, and one",
    "  dispatch is not guaranteed to produce two rows. `ts` is only a timestamp,",
    "  not a correlation key. Keep raw receipts outside repositories.",
  ].join("\n");
}

export function splitModelEffort(model, effort) {
  if (model === undefined || effort !== undefined) return { model, effort };
  const separator = model.lastIndexOf("@");
  if (separator <= 0) return { model, effort };
  const candidate = model.slice(separator + 1).toLowerCase();
  const normalized = normalizeEffort(candidate);
  if (!MODEL_SHORTHAND_EFFORTS.has(normalized)) return { model, effort };
  return { model: model.slice(0, separator), effort: normalized };
}

// A call that pins --vendor still gets its model name resolved through that
// vendor's catalog, so `--vendor agy --model opus` reaches agy as the slug
// agy publishes (when the catalog gives one answer; otherwise as written)
// instead of a string it will reject at the far end. A name that matches exactly
// one catalog model is respelled as that model's own slug; a Gemini 4 request
// never gets here, because gemini4Request decides it first.
//
// A bare family name (`sol`, `opus`, `gemini`) is the one case that is moved to
// a different model on purpose: the vendors reject it outright (codex "not supported", agy "not
// recognized", grok "unknown model id"), so forwarding it can only fail, and the
// caller who wrote no version normally gets the newest one. AGY Gemini is
// pinned to Hydrogen so a new premium tier cannot silently change the default.
//
// Every other name keeps the rule that resolution never makes a call worse than
// the caller wrote it: anything short of exactly one winning model returns the
// caller's own string. Forwarding a name the vendor rejects costs one clear vendor
// error; renaming a model the caller got right sends the call somewhere nobody
// asked for, and the receipt would name the substitute as if it had been
// requested. So a "variant" boundary match — the catalog name is the caller's name
// plus trailing tokens the caller did not write (a version, an effort, or any
// other word) — is dropped before the winners are picked, not merely outranked:
// it is the one match kind whose extra tokens can name a different model than the
// one that was asked for.
const AGY_DEFAULT_MODEL = "gemini-4-hydrogen";
const AGY_XHIGH_MODELS = new Set([AGY_DEFAULT_MODEL, "gemini-4-carbon", "gemini-4-neon"]);
// Gemini 4 is four models under one version number: Argon (early premium),
// Hydrogen (late value), Carbon (late premium) and Neon. A Gemini 4 request without the
// model name is refused rather than guessed, so leaving the name out can never
// reach a premium model; `gemini` alone, or no model under --vendor agy (a call
// with neither --vendor nor --model is refused), is Hydrogen.
const GEMINI_4_MODELS = ["gemini-4-argon", "gemini-4-hydrogen", "gemini-4-carbon", "gemini-4-neon"];
// Every Gemini 4 request on a call with --vendor agy or no --vendor (another pinned
// vendor never reaches this function) is decided by gemini4Request below, on one key: the input
// lowercased with everything but letters and digits dropped. The key is matched
// against an allow list, not a list of spellings to block.
const GEMINI_4_DEFAULT_KEY = /^(?:agy|antigravity)?gemini$/;
// A model name written without the 4 (hydrogen, gemini-hydrogen) is still Gemini 4: agy's
// catalog has no such name, so passing it on could only fail at agy.
const GEMINI_4_ALLOWED_KEY = /^(?:agy|antigravity)?(?:gemini4?)?(argon|hydrogen|carbon|neon)(low|medium|high|xhigh)?$/;
// A key holding any of these words, anywhere, is decided by the allow list alone and
// never falls through to routing, so no other spelling can carry a Gemini 4 name past it
// on those two paths.
const GEMINI_4_STRICT_WORD = /gemini4|argon|hydrogen|carbon|neon/;
// The Orchestrators are separate models whose exact IDs can end in a Gemini 4 model word.
// Only these exact strings skip the rule above; a display name does not.
const ORCHESTRATOR_IDS = new Set(["gemini-pro-orchestrator", "gemini-pro-orchestrator-argon", "gemini-pro-orchestrator-neon"]);
const GEMINI_4_EFFORTS = ["low", "medium", "high", "xhigh"];
// Other AGY models whose routing key already ends in an effort word
// (<family>-<version>-<variant>-medium); pairing one with --effort is refused here.
const AGY_EFFORT_TAIL_KEY = / (?:low|medium|high|xhigh)$/;

// Returns null for a model that is not Gemini 4, an exact Orchestrator ID included (it then routes as before), or
// { model: base ID, effort, source: "tail" | "flag" | "default" }. A key holding
// `gemini4`, `argon`, `hydrogen`, `carbon` or `neon` that is not exactly one named model
// plus an optional effort word is refused, so no spelling can leave the name out and reach a premium model.
// `gemini` alone, or no model under --vendor agy, is Hydrogen. With no effort word in
// the name and no `effort`, the four IDs get High whatever the catalog lists. An
// effort word in the name is used as is, under the same xhigh rule as `effort` (xhigh
// only for Hydrogen, Carbon or Neon; argon-xhigh is refused), and one given together with
// `effort` is refused. `effort` is
// the --effort (or `model@effort`) value.
export function gemini4Request(model, effort) {
  if (ORCHESTRATOR_IDS.has(model)) return null;
  // The only normalization: nothing is stripped first, so no other rule can turn a refused key into an allowed one.
  const key = String(model ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");
  let name = "hydrogen", tail;
  if (model !== undefined && !GEMINI_4_DEFAULT_KEY.test(key)) {
    const match = GEMINI_4_ALLOWED_KEY.exec(key);
    if (!match) {
      if (!GEMINI_4_STRICT_WORD.test(key)) return null;
      throw new CliError(`invalid --model: ${model} (Gemini 4 needs its model name: ${GEMINI_4_MODELS.join(", ")}, optionally with one effort; a model name holding Argon, Hydrogen, Carbon or Neon takes only these Gemini 4 forms, so call any other model by its exact catalog ID; --model gemini selects ${AGY_DEFAULT_MODEL})`);
    }
    [, name, tail] = match;
  }
  const base = `gemini-4-${name}`;
  if (tail !== undefined && effort !== undefined) {
    throw new CliError(`--effort ${effort} conflicts with --model ${model}, which already names its effort (drop --effort, or use the ID without its effort tail)`);
  }
  const level = tail ?? effort ?? "high";
  if (level === "xhigh" && !AGY_XHIGH_MODELS.has(base)) {
    throw new CliError("invalid --effort: xhigh (AGY requires a catalogued Hydrogen, Carbon or Neon XHigh variant)");
  }
  if (!GEMINI_4_EFFORTS.includes(level)) throw new CliError(`invalid --effort: ${level} (agy accepts low, medium, high)`);
  return { model: base, effort: level, source: tail !== undefined ? "tail" : effort !== undefined ? "flag" : "default" };
}

export function resolveVendorModelAlias(vendor, model, deps = {}) {
  // Devin is never resolved: its effort lives in the slug (swe-2-high|medium|max)
  // and the slug table is in --help and references/adapter-devin.md. It never
  // reaches the catalog either, so a Devin call cannot start a refresh.
  if (vendor === "devin") return model;
  const hint = requestedRouteHint(model);
  const agyDefault = vendor === "agy" && (model == null || ((!hint.vendor || hint.vendor === vendor) && hint.model === "gemini"));
  try {
    // Every other pinned call keeps the catalog on the daily schedule, --model or
    // not; only a call with a name to resolve reads it.
    const catalog = availableVendorCatalog(vendor, deps, Boolean(model) && !agyDefault);
    if (agyDefault) return AGY_DEFAULT_MODEL;
    if (!model) return model;
    const latest = latestBareModel(vendor, model, catalog);
    if (latest) return latest.model ?? model;
    return uniqueCatalogModel(vendor, model, catalog);
  } catch {
    return agyDefault ? AGY_DEFAULT_MODEL : model;
  }
}

function uniqueCatalogModel(vendor, model, catalog) {
  const matches = rankedCatalogMatches(model, vendor, catalog)
    .filter((match) => match.boundary !== "variant");
  const resolved = [...new Set(winningMatches(matches).map((match) => match.model))];
  return resolved.length === 1 ? resolved[0] : model;
}

// Codex's catalog is a file under the active CODEX_HOME, so it is read live for
// that home — the unified cache deliberately never reuses a Codex row written
// under a different one. Neither a codex call nor a call without --model reads a
// unified row, so neither waits for a missing cache; both still keep it current
// in the background, like every other call.
function availableVendorCatalog(vendor, deps = {}, readsCatalog = true) {
  if (deps.modelCatalogs) return normalizeCatalog(vendor, deps.modelCatalogs[vendor]).models;
  const unified = unifiedCatalogForCall(deps, readsCatalog && vendor !== "codex");
  if (!readsCatalog) return [];
  if (vendor === "codex") return codexModelCatalog(deps.env ?? process.env);
  const cached = unified?.catalogs?.[vendor];
  return cached?.available === true ? cached.models : [];
}

// Catalogs carry no release order: a Codex row has no date, its `priority` number
// does not follow release order, and a retired model can still describe itself as
// the latest. So the version is read from the name. Every vendor spells it
// differently, and the split below covers all of them: numeric tokens are the
// version, an eight-digit token is a release date and not a version, trailing effort
// or speed words are how the model runs rather than which model it is, and whatever
// is left names the line. A provider namespace (`anthropic/`) is not part of the
// line. A last four-digit part shaped like a month and day (<line>-0813) is treated
// as a release date as well, whether or not it is a real calendar day: read as
// version 813, it outranked every real version on another line that shared a word
// with it.
//
// Effort has two spellings on AGY and both are live: a tail in the name, or the
// separate --effort flag. The tail stripped here is only for comparing versions.
// Where the dispatcher adds, keeps or removes a tail is decided in withoutEffortTail,
// gemini4Request and parseCli; --help lists the rules a caller can rely on.
function modelLineage(canonical) {
  const tokens = normalizeModelKey(String(canonical).replace(/^.*\//, "")).split(" ").filter(Boolean);
  const tail = [];
  while (tokens.length > 1 && MODEL_VARIANT_TAILS.has(tokens.at(-1))) tail.unshift(tokens.pop());
  if (tokens.length > 1 && /^(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/.test(tokens.at(-1))) tokens.pop();
  const line = [];
  const version = [];
  for (const token of tokens) {
    if (/^\d{8}$/.test(token)) continue;
    if (/^\d+$/.test(token)) version.push(Number(token));
    else line.push(token);
  }
  return { line, version, tail };
}

function compareVersions(left, right) {
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

// agy 1.1.26 takes effort as its own --effort and exits 1 when a slug that
// already ends in one is paired with it, and agy's catalog lists slugs with an
// effort tail beside slugs without one. The bare name therefore resolves to the slug without that tail, and the
// caller's --effort — or its absence, which agy rejects on its own — rides beside it.
function withoutEffortTail(canonical) {
  return canonical.replace(new RegExp(`(?:[-_. ]+(?:${MODEL_EFFORT_TAILS.join("|")}))+$`, "i"), "");
}

// Returns null when the name is not a bare family name, when it already exactly
// matches one catalog model (its name or short alias), or when no catalog name carries
// it, so the ordinary resolution below decides. Otherwise returns the newest model.
// Among the newest version's candidates the shortest line wins, and within it a name
// without an effort or speed tail wins (agy instead keeps every candidate and drops
// only the effort tail, so a speed tail stays). { model: undefined } means
// two different shortest lines remain, or more than one name is still left.
function latestBareModel(vendor, requested, catalog) {
  const hint = requestedRouteHint(requested);
  if ((hint.vendor && hint.vendor !== vendor) || !/^[a-z]+$/.test(hint.model)) return null;
  // The version comparison is for a name that several versions answer to
  // (two versions of one family both answer to `sol`); it must not move a name that
  // already is one model's own name onto another line that happens to carry a
  // higher number.
  const exact = new Set(rankedCatalogMatches(requested, vendor, catalog).filter((match) => match.rank === 100).map((match) => match.model));
  if (exact.size === 1) return null;
  const candidates = catalog
    .map((record) => ({ record, ...modelLineage(record.canonical) }))
    .filter((candidate) => candidate.line.includes(hint.model));
  if (candidates.length === 0) return null;
  const newest = candidates.reduce((best, candidate) => compareVersions(candidate.version, best) > 0 ? candidate.version : best, candidates[0].version);
  const current = candidates.filter((candidate) => compareVersions(candidate.version, newest) === 0);
  // A family's own model and a longer-named line of the same version; the line
  // with nothing added to the family name is the family's own model.
  const shortest = Math.min(...current.map((candidate) => candidate.line.length));
  const lines = current.filter((candidate) => candidate.line.length === shortest);
  if (new Set(lines.map((candidate) => candidate.line.join(" "))).size !== 1) return { model: undefined };
  const plain = lines.filter((candidate) => candidate.tail.length === 0);
  const chosen = vendor === "agy" || plain.length === 0 ? lines : plain;
  const names = [...new Set(chosen.map((candidate) => vendor === "agy" ? withoutEffortTail(candidate.record.canonical) : candidate.record.canonical))];
  if (names.length !== 1) return { model: undefined };
  return { model: names[0], efforts: uniqueStrings(chosen.flatMap((candidate) => candidate.record.efforts ?? [])).map(normalizeEffort) };
}

// run() resolves a codex model once more because the --request-json subscription
// path reaches it without parseCli. That path is outside the latest-name mapping
// and the daily refresh, so this is the older resolution against the local Codex
// cache as it stands; on the CLI path the name is already a catalog slug, or was
// forwarded as written because the catalog gave no single answer, and resolves to
// itself. Both read the same Codex catalog, which never holds an
// opencodex entry, so neither path can turn a name forwarded as written into one.
export function resolveCodexModelAlias(model, env = process.env) {
  if (!model) return model;
  try {
    return uniqueCatalogModel("codex", model, codexModelCatalog(env));
  } catch {
    return model;
  }
}

function codexModelCatalog(env = process.env) {
  const root = env.CODEX_HOME?.trim() || join(homedir(), ".codex");
  const payload = JSON.parse(readFileSync(join(root, "models_cache.json"), "utf8"));
  return Array.isArray(payload?.models)
    ? payload.models.map((entry) => catalogRecord("codex", entry)).filter(Boolean)
    : [];
}

function normalizeEffort(value) {
  const normalized = String(value).trim().toLowerCase().replace(/[\s_-]+/g, " ");
  return ({ light: "low", "very high": "xhigh", maximum: "max" })[normalized] ?? normalized.replace(/ /g, "");
}

function stripModelDecoration(value) {
  return String(value ?? "").replace(/(?:\x1b\[[0-9;]*m|\[[0-9;]*m\])/g, "").trim();
}

function normalizeModelKey(value) {
  return stripModelDecoration(value).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().replace(/\s+/g, " ");
}

function uniqueStrings(values) {
  return [...new Set(values.map(stripModelDecoration).filter(Boolean))];
}

// opencodex, a proxy that fronts other providers through Codex, writes its routes
// into Codex's own model cache — most of its entries, each a
// provider-namespaced slug (`anthropic/<model>`, `xai/<model>`) described
// as "Routed via opencodex → <provider>". None of them is a Codex model and the
// dispatcher never picks one as a route, so they never enter the Codex catalog: no name,
// pinned or routed, bare or versioned, resolves to one, and a name only they
// answered is forwarded as the caller wrote it under an explicit --vendor codex
// (automatic routing rejects it as unknown). Codex's own slugs carry no
// namespace, so the slug decides on its own wherever a row has no description — a
// row read back from the unified cache, a string fixture.
function isOpencodexEntry(value) {
  const slug = typeof value === "string" ? value : value?.slug ?? value?.canonical;
  if (typeof slug === "string" && slug.includes("/")) return true;
  return typeof value?.description === "string" && /^\s*Routed via opencodex\b/i.test(value.description);
}

function catalogRecord(vendor, value) {
  if (vendor === "codex" && isOpencodexEntry(value)) return null;
  if (typeof value === "string") value = vendor === "claude" ? { value, resolvedModel: value } : { slug: value };
  if (!value || typeof value !== "object") return null;
  if (value.canonical && Array.isArray(value.aliases)) {
    // 0.9.3 development caches created before provider-advertised aliases were
    // distinguished from display-derived families are unsafe to reuse: refresh
    // those Claude rows instead of guessing whether a bare token is executable.
    if (vendor === "claude" && !Object.hasOwn(value, "latestAlias")) return null;
    const canonical = stripModelDecoration(value.canonical);
    if (!canonical) return null;
    return {
      canonical,
      aliases: uniqueStrings([canonical, ...value.aliases]),
      efforts: uniqueStrings(value.efforts ?? []).map(normalizeEffort),
      ...(Array.isArray(value.inputModalities)
        ? { inputModalities: uniqueStrings(value.inputModalities).map((m) => m.toLowerCase()) }
        : Array.isArray(value.input_modalities)
          ? { inputModalities: uniqueStrings(value.input_modalities).map((m) => m.toLowerCase()) }
          : {}),
      family: value.family ? normalizeModelKey(value.family) : undefined,
      latestAlias: value.latestAlias ? normalizeModelKey(value.latestAlias) : null,
    };
  }
  if (vendor === "codex") {
    const canonical = stripModelDecoration(value.slug);
    if (!canonical) return null;
    const withoutProvider = canonical.replace(/^gpt[-_. ]+/i, "");
    const lastPart = normalizeModelKey(withoutProvider).split(" ").at(-1);
    return {
      canonical,
      aliases: uniqueStrings([canonical, value.display_name, withoutProvider, lastPart && !/^\d+$/.test(lastPart) ? lastPart : ""]),
      efforts: uniqueStrings((value.supported_reasoning_levels ?? []).map((row) => row?.effort)).map(normalizeEffort),
      ...(Array.isArray(value.input_modalities)
        ? { inputModalities: uniqueStrings(value.input_modalities).map((m) => m.toLowerCase()) }
        : {}),
    };
  }
  if (vendor === "agy") {
    const canonical = stripModelDecoration(value.slug ?? value.canonical);
    if (!canonical) return null;
    const withoutProvider = canonical.replace(/^claude[-_. ]+/i, "");
    const withoutThinking = withoutProvider.replace(/[-_. ]+thinking$/i, "");
    return { canonical, aliases: uniqueStrings([canonical, withoutProvider, withoutThinking]), efforts: [] };
  }
  if (vendor === "grok") {
    const canonical = stripModelDecoration(value.slug ?? value.canonical);
    if (!canonical) return null;
    const withoutBuild = canonical.replace(/[-_. ]+build$/i, "");
    return { canonical, aliases: uniqueStrings([canonical, withoutBuild]), efforts: [] };
  }
  const canonical = stripModelDecoration(value.resolvedModel ?? value.value ?? value.canonical);
  if (!canonical) return null;
  const shortValue = stripModelDecoration(value.value);
  const display = stripModelDecoration(value.displayName).replace(/\s*\([^)]*\)\s*$/, "");
  const withoutProvider = canonical.replace(/^claude[-_. ]+/i, "");
  const shortKey = normalizeModelKey(shortValue);
  const latestAlias = shortKey !== "default" && /^[a-z]+$/.test(shortKey) ? shortKey : undefined;
  const familyCandidate = shortKey === "default"
    ? undefined
    : (/^[a-z]+$/.test(shortKey) ? shortKey : normalizeModelKey(display || withoutProvider).split(" ")[0]);
  const family = familyCandidate && familyCandidate !== "default" && /^[a-z]+$/.test(familyCandidate) ? familyCandidate : undefined;
  return {
    canonical,
    aliases: uniqueStrings([canonical, withoutProvider, shortValue !== "default" ? shortValue : "", display, family]),
    efforts: uniqueStrings(value.supportedEffortLevels ?? []).map(normalizeEffort),
    family,
    latestAlias: latestAlias ?? null,
  };
}

function normalizeCatalog(vendor, catalog) {
  const source = Array.isArray(catalog) ? catalog : catalog?.models;
  const models = Array.isArray(source) ? source.map((value) => catalogRecord(vendor, value)).filter(Boolean) : [];
  return { available: (Array.isArray(catalog) || catalog?.available === true) && models.length > 0, models };
}

function claudeModelCatalog(output) {
  for (const line of String(output).split(/\r?\n/)) {
    try {
      const event = JSON.parse(line);
      const models = event?.type === "control_response" ? event?.response?.response?.models : undefined;
      if (Array.isArray(models)) return models.map((value) => catalogRecord("claude", value)).filter(Boolean);
    } catch { /* ignore non-protocol stderr and partial lines */ }
  }
  return [];
}

function commandModelCatalog(command, args, parse, deps, input) {
  try {
    const result = (deps.spawnSync ?? spawnSync)(command, args, {
      shell: false,
      encoding: "utf8",
      windowsHide: true,
      env: deps.env ?? process.env,
      input,
      timeout: deps.catalogTimeoutMs ?? 20_000,
      killSignal: "SIGKILL",
      maxBuffer: 8 * 1024 * 1024,
    });
    if (result.error?.code === "ENOENT") return { available: false, models: [], absent: true };
    if (result.status !== 0 || result.error || result.signal) return { available: false, models: [] };
    // A listing that ran and named nothing is a failed listing, not an empty catalog.
    const models = parse(`${result.stdout ?? ""}\n${result.stderr ?? ""}`);
    return { available: models.length > 0, models };
  } catch { return { available: false, models: [] }; }
}

function liveModelCatalogs(deps = {}) {
  const env = deps.env ?? process.env;
  let codex = { available: false, models: [] };
  try {
    const models = codexModelCatalog(env);
    codex = { available: models.length > 0, models };
  } catch { /* unavailable vendor catalog */ }
  const agy = commandModelCatalog("agy", ["models"], agyModelCatalog, deps);
  // Claude's supportedModels metadata is returned by the initialize control
  // request. Cache only the model rows: the full response also carries account
  // metadata that must never be persisted by second-opinion. This exact
  // non-print protocol (intentionally no -p) is field-verified on Claude Code
  // 2.1.220; adding -p would switch away from the control session being queried.
  const request = `${JSON.stringify({ request_id: "second-opinion-catalog", type: "control_request", request: { subtype: "initialize" } })}\n`;
  const claude = commandModelCatalog("claude", ["--output-format", "stream-json", "--verbose", "--input-format", "stream-json", "--tools", "", "--no-session-persistence", "--safe-mode", "--disable-slash-commands"], claudeModelCatalog, deps, request);
  let grok = { available: false, models: [], absent: true };
  try {
    const grokExe = resolveExecutable("grok", { env, platform: process.platform });
    grok = commandModelCatalog(grokExe, ["models"], grokModelCatalog, deps);
  } catch { /* grok is not installed */ }
  return { codex, agy, claude, grok };
}

// `agy models` prints a `Fetching available models...` line and then one
// `<slug><TAB><label>` row per model. Older builds printed the slug alone on its
// line. Reading only whole-line slugs parsed today's output as zero models, so
// every refresh failed and agy kept a list from months earlier.
function agyModelCatalog(output) {
  const models = [];
  for (const line of String(output).split(/\r?\n/)) {
    const slug = line.includes("\t") ? line.split("\t")[0].trim() : line.trim();
    if (!/^[a-z0-9][a-z0-9._-]*$/i.test(slug)) continue;
    const record = catalogRecord("agy", { slug });
    if (record) models.push(record);
  }
  return models;
}

function grokModelCatalog(output) {
  const models = [];
  for (const line of String(output).split(/\r?\n/)) {
    const match = line.match(/^\s*[*\-]\s+(grok-[a-z0-9][a-z0-9.-]*)/i);
    if (match) {
      const record = catalogRecord("grok", { slug: match[1] });
      if (record) models.push(record);
    }
  }
  return models;
}

function modelCatalogCachePath(deps = {}) {
  return deps.cachePath ?? join(homedir(), ".second-opinion", MODEL_CATALOG_FILENAME);
}

function readCatalogCache(deps = {}) {
  try {
    const payload = JSON.parse(readFileSync(modelCatalogCachePath(deps), "utf8"));
    if (payload?.schemaVersion !== MODEL_CATALOG_SCHEMA || !Number.isFinite(payload.checkedAt)) return null;
    const catalogs = Object.fromEntries(MODEL_CATALOG_VENDORS.map((vendor) => [vendor, normalizeCatalog(vendor, payload.vendors?.[vendor])]));
    const invalid = MODEL_CATALOG_VENDORS.some((vendor) => payload.vendors?.[vendor]?.available === true && catalogs[vendor].available !== true);
    return { checkedAt: payload.checkedAt, degraded: payload.degraded === true, invalid, catalogs };
  } catch { return null; }
}

function writeCatalogCache(catalogs, now, degraded, deps = {}) {
  const path = modelCatalogCachePath(deps);
  const temp = `${path}.${process.pid}.tmp`;
  const vendors = Object.fromEntries(MODEL_CATALOG_VENDORS.map((vendor) => [vendor, {
    available: catalogs[vendor]?.available === true,
    models: catalogs[vendor]?.models ?? [],
  }]));
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(temp, `${JSON.stringify({ schemaVersion: MODEL_CATALOG_SCHEMA, checkedAt: now, degraded, vendors }, null, 2)}\n`, "utf8");
    renameSync(temp, path);
  } catch {
    try { rmSync(temp, { force: true }); } catch { /* cache failure must not block routing */ }
  }
}

// A vendor whose listing fails or comes back empty keeps the last list that
// succeeded, and the cache is marked degraded so the next call tries again instead
// of trusting it for a day. Two failures are not retried that way: Codex, whose
// unified row is never read back because every call reads its local cache, and a
// vendor CLI that is not installed, which no retry would fix before the next day.
function refreshModelCatalogs(deps = {}) {
  const lastGood = readCatalogCache(deps)?.catalogs;
  const live = liveModelCatalogs(deps);
  let degraded = false;
  const catalogs = Object.fromEntries(MODEL_CATALOG_VENDORS.map((vendor) => {
    if (live[vendor]?.available) return [vendor, live[vendor]];
    if (vendor !== "codex" && live[vendor]?.absent !== true) degraded = true;
    // Codex's source is already a local cache and may vary with CODEX_HOME.
    // Never reuse a unified-cache Codex row when the active local source failed.
    if (vendor !== "codex" && lastGood?.[vendor]?.available) return [vendor, lastGood[vendor]];
    return [vendor, { available: false, models: [] }];
  }));
  const checkedAt = deps.now?.() ?? Date.now();
  writeCatalogCache(catalogs, checkedAt, degraded, deps);
  return { checkedAt, degraded, invalid: false, catalogs };
}

// The one freshness rule for every CLI dispatch except Devin's. The age is this
// dispatcher's own last refresh of the unified cache, never a vendor's timestamp
// (Codex's cache records fetched_at as 2000-01-01). A cache that is a day old, or
// whose last refresh failed for a vendor, is still used for this call while one
// detached refresh replaces it for the next. Only a missing cache is refreshed in
// the call, and only when the call reads it (`waitIfMissing`): a codex call reads
// its own local cache and a call without --model reads nothing, so neither waits.
function unifiedCatalogForCall(deps = {}, waitIfMissing = true) {
  const cached = readCatalogCache(deps);
  if (!cached) {
    if (waitIfMissing) return refreshModelCatalogs(deps);
    launchCatalogRefresh(deps);
    return null;
  }
  const age = (deps.now?.() ?? Date.now()) - cached.checkedAt;
  if (cached.degraded || cached.invalid || !(age >= 0 && age < MODEL_CATALOG_TTL_MS)) launchCatalogRefresh(deps);
  return cached;
}

function modelCatalogLockPath(deps = {}) {
  return `${modelCatalogCachePath(deps)}.lock`;
}

// Parallel dispatch is routine, so the refresh is claimed before it is started by
// creating the lock directory, which exactly one caller can do: of any number of
// calls that find the cache out of date at once, or while a refresh is still
// running, one starts it. A lock left by a refresh that died is taken over once it
// is older than any refresh can run.
function launchCatalogRefresh(deps = {}) {
  const lockPath = modelCatalogLockPath(deps);
  if (!claimCatalogRefresh(lockPath)) return false;
  try {
    (deps.launchCatalogRefresh ?? spawnCatalogRefresh)({ cachePath: modelCatalogCachePath(deps), lockPath, env: deps.env ?? process.env });
    return true;
  } catch {
    // Left in place, the lock would read as "a refresh is running" for ten minutes.
    releaseCatalogRefresh(lockPath);
    return false;
  }
}

function claimCatalogRefresh(lockPath) {
  try { mkdirSync(dirname(lockPath), { recursive: true }); } catch { return false; }
  try {
    mkdirSync(lockPath);
    return true;
  } catch (error) {
    if (error?.code !== "EEXIST") return false;
  }
  // Taking over a dead refresh's lock is itself claimed: only the caller that
  // creates the takeover directory may remove the lock, and it checks the lock's
  // age again first, so a lock re-created before that check is not removed (the
  // window between the check and the removal is not closed).
  // A takeover lasts milliseconds; one left behind by a crash is cleared once it is a
  // minute old, by a later caller that finds the main lock stale.
  if (!pathOlderThan(lockPath, MODEL_CATALOG_LOCK_STALE_MS)) return false;
  const takeover = `${lockPath}.takeover`;
  if (pathOlderThan(takeover, MODEL_CATALOG_TAKEOVER_STALE_MS)) releaseCatalogRefresh(takeover);
  try { mkdirSync(takeover); } catch { return false; }
  try {
    if (!pathOlderThan(lockPath, MODEL_CATALOG_LOCK_STALE_MS)) return false;
    rmSync(lockPath, { recursive: true, force: true });
    mkdirSync(lockPath);
    return true;
  } catch {
    return false;
  } finally {
    releaseCatalogRefresh(takeover);
  }
}

function pathOlderThan(path, ageMs) {
  try { return Date.now() - statSync(path).mtimeMs >= ageMs; } catch { return false; }
}

function releaseCatalogRefresh(lockPath) {
  try { rmSync(lockPath, { recursive: true, force: true }); } catch { /* a stale lock expires on its own */ }
}

// Detached with no stdio, so the vendor call that triggered it never waits on it,
// and the refresh outlives a dispatch that finishes first. It runs in the cache's
// own folder, which claiming the lock has just created, and the listings it starts
// inherit that: on Windows a folder that is a live process's cwd cannot be
// deleted, and a caller that removes its temporary workspace right after the
// dispatch returns would otherwise fail for as long as the refresh runs.
function spawnCatalogRefresh({ cachePath, lockPath, env }) {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), MODEL_CATALOG_REFRESH_ARG, cachePath], {
    cwd: dirname(cachePath),
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    shell: false,
    env,
  });
  child.once("error", () => releaseCatalogRefresh(lockPath));
  child.unref();
}

function refreshModelCatalogsInBackground(cachePath, deps = {}) {
  const refreshDeps = { env: deps.env, spawnSync: deps.spawnSync, now: deps.now, cachePath };
  try { refreshModelCatalogs(refreshDeps); }
  finally { releaseCatalogRefresh(modelCatalogLockPath(refreshDeps)); }
}

function currentCodexCatalog(deps = {}) {
  try {
    const models = codexModelCatalog(deps.env ?? process.env);
    return { available: models.length > 0, models };
  } catch { return { available: false, models: [] }; }
}

function discoverModelCatalogs(deps = {}) {
  if (deps.modelCatalogs) {
    return Object.fromEntries(MODEL_CATALOG_VENDORS.map((vendor) => [vendor, normalizeCatalog(vendor, deps.modelCatalogs[vendor])]));
  }
  return { ...unifiedCatalogForCall(deps, true).catalogs, codex: currentCodexCatalog(deps) };
}

function requestedRouteHint(model) {
  const source = stripModelDecoration(model).toLowerCase();
  for (const [prefix, vendor] of [["claude code ", "claude"], ["codex ", "codex"], ["antigravity ", "agy"], ["agy ", "agy"]]) {
    if (source.startsWith(prefix)) return { vendor, model: normalizeModelKey(source.slice(prefix.length)) };
  }
  return { vendor: undefined, model: normalizeModelKey(source) };
}

function rankedCatalogMatches(requested, vendor, catalog) {
  const hint = requestedRouteHint(requested);
  if (hint.vendor && hint.vendor !== vendor) return [];
  const key = hint.model;
  if (!key) return [];
  const matches = [];
  for (const record of catalog) {
    const aliases = record.aliases.map(normalizeModelKey);
    if (aliases.includes(key)) {
      matches.push({ vendor, model: record.canonical, rank: 100, record });
      continue;
    }
    if (vendor === "claude" && record.family && new RegExp(`^${record.family} \\d+(?: \\d+)*(?: [a-z0-9]+)*$`).test(key)) {
      matches.push({ vendor, model: `claude-${key.replace(/ /g, "-")}`, rank: 70, record });
      continue;
    }
    // Both of these are the same rank, but they are not the same kind of guess,
    // and a caller who pinned --vendor needs them told apart. "namespace": the
    // catalog name carries leading tokens the caller left off, so `<model>` and
    // `anthropic/<model>` would be the same model. "variant": the catalog
    // name carries TRAILING tokens the caller did not write, and those tokens are
    // what distinguishes one model from another — `<model>-4` would become
    // `<model>-4-6`.
    // Ranking is unchanged so automatic routing, where the caller has delegated
    // the name outright, still weighs the two the same way it always has.
    const namespace = aliases.some((alias) => alias.endsWith(` ${key}`));
    if (namespace || aliases.some((alias) => alias.startsWith(`${key} `))) {
      matches.push({ vendor, model: record.canonical, rank: 40, record, boundary: namespace ? "namespace" : "variant" });
    }
  }
  return matches;
}

function winningMatches(matches) {
  const rank = Math.max(-1, ...matches.map((match) => match.rank));
  return matches.filter((match) => match.rank === rank);
}

function modelNameMatches(requested, available) {
  const alias = normalizeModelKey(requested);
  const candidate = normalizeModelKey(available);
  if (!alias || !candidate) return false;
  if (candidate === alias || candidate.endsWith(` ${alias}`) || candidate.startsWith(`${alias} `)) return true;
  const firstSeparator = candidate.indexOf(" ");
  return firstSeparator >= 0 && candidate.slice(firstSeparator + 1).startsWith(`${alias} `);
}

function matchModelRoute(model, catalogs) {
  const requiredVendors = MODEL_CATALOG_VENDORS.filter((vendor) => vendor !== "grok");
  const unavailable = requiredVendors.filter((vendor) => catalogs[vendor]?.available !== true);
  if (unavailable.length > 0) {
    throw new CliError(`model catalog unavailable for automatic vendor routing: ${unavailable.join(", ")} (pass --vendor explicitly)`);
  }
  const routingVendors = MODEL_CATALOG_VENDORS.filter((vendor) => catalogs[vendor]?.available === true);
  const matches = winningMatches(routingVendors.flatMap((vendor) => rankedCatalogMatches(model, vendor, catalogs[vendor].models)));
  const vendors = [...new Set(matches.map((match) => match.vendor))];
  if (vendors.length === 1) {
    if (vendors[0] === "agy" && requestedRouteHint(model).model === "gemini") {
      return { vendor: "agy", model: AGY_DEFAULT_MODEL, efforts: [] };
    }
    // The ranking above decides which vendor owns the name; for a bare family name
    // the model is then that vendor's newest, the same answer --vendor gets. Without
    // this, `sol` matched two versions of its family and stopped as ambiguous.
    const latest = latestBareModel(vendors[0], model, catalogs[vendors[0]].models);
    if (latest?.model) return { vendor: vendors[0], model: latest.model, efforts: latest.efforts };
    const sameVendor = matches.filter((match) => match.vendor === vendors[0]);
    const models = [...new Set(sameVendor.map((match) => match.model))];
    if (models.length === 1) {
      return {
        vendor: vendors[0],
        model: models[0],
        efforts: uniqueStrings(sameVendor.flatMap((match) => match.record.efforts ?? [])).map(normalizeEffort),
      };
    }
  }
  if (matches.length === 0) return null;
  throw new CliError(`ambiguous model for automatic vendor routing: ${model} (${matches.map((match) => `${match.vendor}:${match.model}`).join(", ")})`);
}

function resolveModelRouteDetailed(model, deps = {}) {
  const route = matchModelRoute(model, discoverModelCatalogs(deps));
  if (!route) throw new CliError(`unknown model for automatic vendor routing: ${model}`);
  return route;
}

export function resolveModelRoute(model, deps = {}) {
  const { vendor, model: routedModel } = resolveModelRouteDetailed(model, deps);
  return { vendor, model: routedModel };
}

export function resolveVendorForModel(model, deps = {}) {
  return resolveModelRouteDetailed(model, deps).vendor;
}

function validateModelValue(model) {
  if (model !== undefined && (model.length === 0 || model.startsWith("-") || /[\x00-\x1f\x7f]/.test(model))) {
    throw new CliError("--model must be non-empty, must not start with '-', and must not contain control characters");
  }
}

const SUPPORTED_CODEX_ANALYZE_EXTENSIONS = Object.freeze([
  ...CODEX_IMAGE_EXTENSIONS,
  ...CODEX_DIRECT_AUDIO_EXTENSIONS,
  ...CODEX_TRANSCODE_AUDIO_EXTENSIONS,
  ...CODEX_VIDEO_EXTENSIONS,
]);

function assertCodexAudioModality(model, deps = {}) {
  if (!model) {
    throw new CliError("codex audio/video inspection requires an explicit --model whose catalog entry advertises audio input_modalities (for example --model astra)");
  }
  let catalog = [];
  try { catalog = availableVendorCatalog("codex", deps, true); } catch { catalog = []; }
  if (catalog.length === 0) {
    throw new CliError(`codex model catalog is unavailable to verify audio input_modalities for --model ${model}`);
  }
  const lowered = model.toLowerCase();
  let matched = catalog.find((record) => record.canonical.toLowerCase() === lowered);
  if (!matched) {
    const winners = winningMatches(rankedCatalogMatches(model, "codex", catalog).filter((m) => m.boundary !== "variant"));
    const uniqueCanonicals = [...new Set(winners.map((m) => m.model))];
    if (uniqueCanonicals.length === 1) matched = winners[0].record;
  }
  if (!matched || !Array.isArray(matched.inputModalities) || !matched.inputModalities.includes("audio")) {
    const advertised = matched && Array.isArray(matched.inputModalities)
      ? `${matched.canonical} advertises [${matched.inputModalities.join(", ")}]`
      : `${model} has no catalogued audio input_modalities`;
    throw new CliError(`codex audio/video inspection requires a model with audio input_modalities; ${advertised} (try --model astra)`);
  }
}

function validateCodexAnalyzeInputs(options, deps = {}) {
  const inputs = options.inputs ?? [];
  if (inputs.length === 0) throw new CliError(`${options.operation} requires at least one --input`);
  if (inputs.length > MAX_CODEX_MEDIA_IMAGES) {
    throw new CliError(`codex ${options.operation} accepts at most ${MAX_CODEX_MEDIA_IMAGES} --input files`);
  }
  const needsAppServer = codexNeedsAppServer(options);
  for (const input of inputs) {
    assertRegularFile(input, "input");
    const kind = classifyCodexMediaExtension(input);
    if (!kind) {
      throw new CliError(`unsupported codex ${options.operation} --input extension for ${basename(input)} (supported: ${SUPPORTED_CODEX_ANALYZE_EXTENSIONS.join(", ")})`);
    }
    const size = statSync(input).size;
    if (kind === "image") {
      if (needsAppServer && size <= 0) throw new CliError(`input must not be empty: ${input}`);
      if (size > MAX_CODEX_INLINE_MEDIA_BYTES) {
        throw new CliError(`image --input exceeds 20MB inline limit: ${basename(input)}`);
      }
    } else {
      if (size <= 0) throw new CliError(`media --input must not be empty: ${input}`);
      if (size > MAX_CODEX_MEDIA_SOURCE_BYTES) {
        throw new CliError(`media --input exceeds 512MB source limit: ${basename(input)}`);
      }
    }
  }
  if (needsAppServer) assertCodexAudioModality(options.model, deps);
}

export function parseCli(argv, startCwd = process.cwd(), deps = {}) {
  const raw = { inputs: [] };
  const seen = new Set();
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === "--input") {
      if (index + 1 >= argv.length || argv[index + 1].startsWith("--")) throw new CliError("--input requires a value");
      raw.inputs.push(argv[++index]);
      continue;
    }
    if (flag === "--expect-output") {
      if (index + 1 >= argv.length || argv[index + 1].startsWith("--")) throw new CliError("--expect-output requires a value");
      (raw.expectOutputs ??= []).push(argv[++index]);
      continue;
    }
    if (!SINGLE_OPTIONS.has(flag)) {
      throw new CliError(`unknown argument: ${flag}\n${usageText()}`);
    }
    if (seen.has(flag)) throw new CliError(`duplicate option: ${flag}`);
    seen.add(flag);
    if (BOOLEAN_OPTIONS.has(flag)) {
      if (flag === "--dry-run") raw.dryRun = true;
      else raw[flag.slice(2)] = true;
    } else {
      if (index + 1 >= argv.length || argv[index + 1].startsWith("--")) throw new CliError(`${flag} requires a value`);
      raw[flag.slice(2)] = argv[++index];
    }
  }
  const modelRequested = raw.model;
  const shorthand = splitModelEffort(raw.model, raw.effort);
  let model = shorthand.model;
  const effortRequested = shorthand.effort;
  let effort = shorthand.effort === undefined ? undefined : normalizeEffort(shorthand.effort);
  validateModelValue(model);
  if (raw.vendor !== undefined && !VENDOR_INPUTS.includes(raw.vendor)) throw new CliError(`--vendor must be one of: ${VENDOR_INPUTS.join(", ")}`);
  if (!raw.vendor && !model) throw new CliError("--vendor is required when --model is omitted");
  // A pinned vendor keeps its own effort rules: the catalog is consulted for the
  // model name only (AGY's --effort xhigh also needs its exact -xhigh ID in the
  // catalog, checked below), and `efforts` stays empty so the per-vendor list below still
  // governs. Binding the matched record's efforts here would let a cache decide
  // which efforts a pinned vendor accepts — a different promise than this one.
  const pinnedVendor = raw.vendor ? normalizeVendor(raw.vendor) : undefined;
  // Gemini 4 is decided in one place before any routing; another pinned vendor keeps its own names.
  const gemini4 = !pinnedVendor || pinnedVendor === "agy" ? gemini4Request(model, effort) : null;
  let route;
  if (gemini4) {
    // The name settles the vendor and the ID. The catalog is still touched without a
    // name lookup, as the `gemini` default always did, so its daily schedule is kept.
    try { availableVendorCatalog("agy", deps, false); } catch { /* the call does not depend on it */ }
    route = { vendor: "agy", model: gemini4.model, efforts: [] };
  } else {
    route = pinnedVendor
      ? { vendor: pinnedVendor, model: resolveVendorModelAlias(pinnedVendor, model, deps), efforts: [] }
      : resolveModelRouteDetailed(model, deps);
  }
  const vendor = route.vendor;
  model = route.model;
  if (gemini4) {
    // Low, medium and high from --effort go beside the base ID. Everything else is
    // written as the ID's tail: an effort from the name, the High default, and an
    // XHigh flag, which needs its exact variant in the catalog.
    if (gemini4.source === "flag" && gemini4.effort !== "xhigh") {
      effort = gemini4.effort;
    } else {
      const variant = `${model}-${gemini4.effort}`;
      if (gemini4.source === "flag" && !availableVendorCatalog(vendor, deps).some(({ canonical }) => canonical === variant)) {
        throw new CliError("invalid --effort: xhigh (AGY requires a catalogued Hydrogen, Carbon or Neon XHigh variant)");
      }
      model = variant;
      effort = undefined;
    }
  } else if (vendor === "agy" && effort !== undefined) {
    if (AGY_EFFORT_TAIL_KEY.test(normalizeModelKey(model))) {
      throw new CliError(`--effort ${effort} conflicts with --model ${model}, which already names its effort (drop --effort, or use the ID without its effort tail)`);
    }
    if (effort === "xhigh") {
      const variant = `${model}-xhigh`;
      if (!AGY_XHIGH_MODELS.has(model) || !availableVendorCatalog(vendor, deps).some(({ canonical }) => canonical === variant)) {
        throw new CliError("invalid --effort: xhigh (AGY requires a catalogued Hydrogen, Carbon or Neon XHigh variant)");
      }
      // Select the exact variant without combining an effort flag with a suffixed slug.
      model = variant;
      effort = undefined;
    }
  }
  validateModelValue(model);
  // Accepted values come from the constant, not a hand-typed copy of it — the
  // same drift that made the prose usage wrong applies to error strings.
  const operation = raw.operation ?? "text";
  if (!OPERATIONS.includes(operation)) throw new CliError(`--operation must be one of: ${OPERATIONS.join(", ")}`);
  if (raw.mode !== undefined && !DISPATCH_MODES.filter((mode) => mode !== "default").includes(raw.mode)) {
    // "default" is not a value this flag takes — it is what a call without the
    // flag already is. Callers have read the help's "in --mode default too" as
    // an invocation and lost a dispatch to it, so the refusal says the remedy.
    throw new CliError(`--mode must be one of: ${DISPATCH_MODES.filter((mode) => mode !== "default").join(", ")} (omit --mode for the full-access default call)`);
  }
  const mode = raw.mode ?? "default";
  try { effectiveVendorMode({ vendor, operation, mode }); }
  catch (error) {
    if (error instanceof PolicyError) throw new CliError(error.message);
    throw error;
  }
  if (!raw.brief) throw new CliError("--brief is required");
  const brief = absoluteFrom(startCwd, raw.brief);
  const cwd = absoluteFrom(startCwd, raw.cwd ?? startCwd);
  const inputs = raw.inputs.map((value) => absoluteFrom(startCwd, value));
  const out = raw.out ? absoluteFrom(startCwd, raw.out) : undefined;
  const err = raw.err ? absoluteFrom(startCwd, raw.err) : undefined;
  const imageOut = raw["image-out"] === undefined ? undefined : absoluteFrom(startCwd, raw["image-out"]);
  const aspectRatio = raw["aspect-ratio"];
  const background = raw.background;
  let count;
  if (raw.count !== undefined) {
    const rawCountStr = String(raw.count).trim();
    const parsedCount = /^\d+$/.test(rawCountStr) ? Number(rawCountStr) : NaN;
    if (!Number.isInteger(parsedCount) || parsedCount < MIN_IMAGE_COUNT || parsedCount > MAX_IMAGE_COUNT) {
      throw new CliError(`--count must be an integer from ${MIN_IMAGE_COUNT} to ${MAX_IMAGE_COUNT}`);
    }
    count = parsedCount;
  }
  const expectOutputFile = raw["expect-output-file"] === undefined ? undefined : absoluteFrom(startCwd, raw["expect-output-file"]);
  if (raw.expectOutputs !== undefined && expectOutputFile !== undefined) {
    throw new CliError("--expect-output and --expect-output-file cannot both be given");
  }
  const expectOutputs = expectOutputFile === undefined ? (raw.expectOutputs ?? []) : expectedOutputsFromFile(expectOutputFile);
  const expectOutput = expectOutputs[0];
  const lensId = raw["lens-id"] ?? null;
  if (lensId !== null && (lensId.length < 1 || lensId.length > 64 || /[\x00-\x1f\x7f]/.test(lensId))) {
    throw new CliError("--lens-id must be 1 to 64 characters without control characters");
  }
  assertRegularFile(brief, "brief");
  if (statSync(brief).size > MAX_BRIEF_BYTES) throw new CliError("brief exceeds 8MB");
  assertDirectory(cwd, "cwd");
  if (effort !== undefined) {
    if (!["codex", "claude", "grok", "agy"].includes(vendor)) throw new CliError("--effort is supported only for codex, claude, grok, or agy");
    const allowedEffort = route.efforts.length > 0
      ? route.efforts
      : vendor === "claude" ? ["low", "medium", "high", "xhigh", "max"]
        : vendor === "agy" ? ["low", "medium", "high"]
          : ["low", "medium", "high", "xhigh", "max", "ultra"];
    // Name the accepted values, not just the rejection. Usage lists only the
    // main per-vendor rules, so this error is the caller's route to a working
    // call — "invalid --effort" alone leaves them guessing, and the accepted set
    // differs by vendor. AGY XHigh is resolved above to a model ID.
    if (!allowedEffort.includes(effort)) {
      throw new CliError(`invalid --effort: ${effort} (${vendor} accepts ${allowedEffort.join(", ")})`);
    }
  }
  if (operation !== "image-generate") {
    const misplaced = [
      aspectRatio !== undefined ? "--aspect-ratio" : null,
      background !== undefined ? "--background" : null,
      imageOut !== undefined ? "--image-out" : null,
      count !== undefined ? "--count" : null,
    ].filter(Boolean);
    if (misplaced.length > 0) {
      throw new CliError(`${misplaced.join(", ")} require${misplaced.length === 1 ? "s" : ""} --operation image-generate (current: ${operation})`);
    }
  }
  if (isAnalyzeOperation(operation)) {
    if (inputs.length === 0) throw new CliError(`${operation} requires at least one --input`);
    for (const input of inputs) assertRegularFile(input, "input");
    if (vendor === "codex") validateCodexAnalyzeInputs({ vendor, operation, model, inputs }, deps);
  } else if (operation === "image-generate") {
    validateImageGenerateOptions({ vendor, operation, aspectRatio, background, imageOut, count, inputs });
  } else if (inputs.length > 0) {
    throw new CliError("--input is supported only for image-analyze, media-analyze, or image-generate");
  }
  // The rejection names the flag the caller actually used and the token that
  // failed: a twelve-line token file gives the caller nothing to bisect by, and
  // this error adds only the flag, position and value (usage describes the token format).
  const tokenSource = expectOutputFile === undefined ? "--expect-output" : "--expect-output-file";
  if (expectOutputs.length > MAX_EXPECT_OUTPUTS) {
    throw new CliError(expectOutputFile === undefined
      ? `--expect-output may be repeated at most ${MAX_EXPECT_OUTPUTS} times`
      : `--expect-output-file may contain at most ${MAX_EXPECT_OUTPUTS} tokens (found ${expectOutputs.length})`);
  }
  if (expectOutput !== undefined) {
    if (!out) throw new CliError(`${tokenSource} requires --out`);
    const invalidIndex = expectOutputs.findIndex((value) => value.length > MAX_FREE_STRING || !/^[\x21-\x7e]+$/.test(value));
    if (invalidIndex >= 0) {
      const preview = JSON.stringify(expectOutputs[invalidIndex].length > 40 ? `${expectOutputs[invalidIndex].slice(0, 40)}…` : expectOutputs[invalidIndex]);
      throw new CliError(`${tokenSource} token ${invalidIndex + 1} ${preview} must be a 1 to ${MAX_FREE_STRING} character ASCII token without whitespace`);
    }
  }
  const expectedTotal = raw["expect-total"] === undefined ? null : Number(raw["expect-total"]);
  if (expectedTotal !== null) {
    if (!Number.isInteger(expectedTotal) || expectedTotal < 1 || expectedTotal > MAX_EXPECT_TOTAL) {
      throw new CliError(`--expect-total must be an integer from 1 to ${MAX_EXPECT_TOTAL}`);
    }
    // A declared total with no registered token would leave outputChecks null, and
    // `total > null?.length` reads false, so a partial registration would look full.
    if (expectOutputs.length === 0) throw new CliError("--expect-total requires at least one --expect-output");
    // Fewer declared than registered is a fourth state the documented reading rule
    // (null / equal / greater) does not define, so it is rejected rather than recorded.
    if (expectedTotal < expectOutputs.length) {
      throw new CliError("--expect-total must be at least the number of --expect-output tokens");
    }
  }
  if (vendor === "claude") {
    if (operation !== "text") throw new CliError("claude supports only --operation text");
    if (!model) throw new CliError("claude requires --model");
    if (!effort) throw new CliError("claude requires --effort");
    if (!out) throw new CliError("claude requires --out to preserve and validate the result JSON");
    if (!err) throw new CliError("claude requires --err to preserve vendor stderr");
  }
  // Hooks and documents have per-call switches for codex and claude. Claude
  // also has MCP, skills, and shell switches. The permission effect of opening
  // MCP with --host-skills depends on the shell's mode assembled downstream.
  const hostHooks = hostIsolationSwitch(raw, "host-hooks", "no-host-hooks");
  const hostDocs = hostIsolationSwitch(raw, "host-docs", "no-host-docs");
  const hostMcp = hostIsolationSwitch(raw, "host-mcp", "no-host-mcp");
  const hostSkills = raw["host-skills"] === true ? "enabled" : undefined;
  // "open"/"closed" rather than allowed/blocked: this axis says whether the
  // reviewer was handed a shell at all, not whether host config reached it.
  const hostShellSwitch = hostIsolationSwitch(raw, "host-shell", "no-host-shell");
  const hostShell = hostShellSwitch === undefined ? undefined : (hostShellSwitch === "allowed" ? "open" : "closed");
  if (hostShell !== undefined && vendor !== "claude") {
    throw new CliError("--host-shell/--no-host-shell is supported only for claude");
  }
  // Without --mode (the default mode, which the flag itself rejects) the full
  // built-in tool set is always shipped, so a shell request there could not be honoured. Rejecting it beats accepting a flag and then
  // recording a state the argv contradicts.
  if (hostShell !== undefined && mode !== "plan" && mode !== "review") {
    throw new CliError("--host-shell/--no-host-shell requires --mode plan or --mode review");
  }
  if ((hostHooks !== undefined || hostDocs !== undefined) && vendor !== "codex" && vendor !== "claude") {
    throw new CliError("--host-hooks/--no-host-hooks and --host-docs/--no-host-docs are supported only for codex or claude");
  }
  // codex has no per-call way to keep its MCP servers out of a child, so taking
  // the flag there would record a state the argv never produced.
  if (hostMcp !== undefined && vendor !== "claude") {
    throw new CliError("--host-mcp/--no-host-mcp is supported only for claude");
  }
  // Without --host-skills the claude child keeps --safe-mode, which blocks hooks,
  // CLAUDE.md and MCP by itself and cannot be told to let one of them through.
  // The blocking direction still matches what happens, so only the re-allowing
  // form is refused.
  if (vendor === "claude" && hostSkills === undefined && (hostHooks === "allowed" || hostDocs === "allowed" || hostMcp === "allowed")) {
    throw new CliError("--host-hooks/--host-docs/--host-mcp re-allow host configuration only with --host-skills; without it the claude child keeps a switch that blocks all three");
  }
  if (hostSkills !== undefined && vendor !== "claude") {
    throw new CliError("--host-skills is supported only for claude");
  }
  // Default is the dispatcher cost backstop, NOT a caller work limit. A short fixed timeout
  // kills legitimate heavy reasoning (codex high/xhigh reading several files) and
  // the child is SIGTERM'd before its final message reaches stdout — the recurring
  // "exit 124, empty out, reasoning stranded in stderr" failure. At one hour the
  // dispatcher starts terminating the child. By policy, not by check (any whole number
  // of seconds from 1 to 3600 is accepted), a caller passes --timeout only for a declared hard
  // deadline outside a review; ordinary reviews run in the background and are
  // observed rather than cut off by a short limit such as 300 seconds.
  const timeout = raw.timeout === undefined ? 3600 : Number(raw.timeout);
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 3600) throw new CliError("--timeout must be an integer from 1 to 3600");
  const conflicts = outputConflicts({ brief, inputs, expectOutputFile, out, err, imageOut, count });
  if (conflicts.brief) throw new CliError("--out/--err/--image-out must not equal --brief");
  if (conflicts.input) throw new CliError("--out/--err/--image-out must not equal --input");
  if (conflicts.expectOutputFile) throw new CliError("--out/--err/--image-out must not equal --expect-output-file");
  if (conflicts.outAndErr) throw new CliError("--out and --err must not refer to the same file");
  if (conflicts.imageOutConflict) throw new CliError("--image-out must not refer to the same file as --out or --err");
  if (receiptConflicts({ brief, inputs, expectOutputFile, out, err, imageOut, count }, deps.env ?? process.env)) throw new CliError("--out/--err/--image-out must not equal the resolved raw receipt sink");
  return {
    vendor, operation, mode, brief, cwd, modelRequested, model, effortRequested, effort, inputs, timeout, out, err,
    ...(aspectRatio !== undefined ? { aspectRatio } : {}),
    ...(background !== undefined ? { background } : {}),
    ...(imageOut !== undefined ? { imageOut } : {}),
    ...(count !== undefined ? { count } : {}),
    expectOutputFile, expectOutput, ...(expectOutputs.length ? { expectOutputs } : {}), expectedTotal, lensId, dryRun: raw.dryRun ?? false,
    hostHooks, hostDocs, hostMcp, hostSkills, hostShell,
  };
}

// Returns undefined when neither form was given, so the isolation plan can
// tell "caller said nothing" from "caller asked for the default value".
function hostIsolationSwitch(raw, allowFlag, blockFlag) {
  const allow = raw[allowFlag] === true;
  const block = raw[blockFlag] === true;
  if (allow && block) throw new CliError(`--${allowFlag} and --${blockFlag} cannot both be given`);
  if (allow) return "allowed";
  if (block) return "blocked";
  return undefined;
}

function isGitRepository(cwd) {
  const result = spawnSync("git", ["-C", cwd, "rev-parse", "--is-inside-work-tree"], { shell: false, encoding: "utf8", windowsHide: true });
  return result.status === 0 && typeof result.stdout === "string" && result.stdout.trim() === "true";
}
function receiptConfig(configPath = join(homedir(), ".second-opinion", RECEIPT_CONFIG_FILENAME)) {
  try {
    const info = statSync(configPath);
    if (!info.isFile() || info.size > MAX_RECEIPT_CONFIG_BYTES) return {};
    const parsed = JSON.parse(readFileSync(configPath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch { return {}; }
}

export function resolveReceiptSinks(env = process.env, configPath) {
  const config = receiptConfig(configPath);
  const rawEnv = typeof env.SECOND_OPINION_RECEIPT === "string" ? env.SECOND_OPINION_RECEIPT.trim() : "";
  const portableEnv = typeof env.SECOND_OPINION_PORTABLE_RECEIPT === "string" ? env.SECOND_OPINION_PORTABLE_RECEIPT.trim() : "";
  const rawConfig = typeof config.receipt === "string" ? config.receipt.trim() : "";
  const portableConfig = typeof config.portableReceipt === "string" ? config.portableReceipt.trim() : "";
  return {
    receipt: rawEnv || rawConfig ? absoluteFrom(process.cwd(), rawEnv || rawConfig) : undefined,
    portableReceipt: portableEnv || portableConfig ? absoluteFrom(process.cwd(), portableEnv || portableConfig) : undefined,
  };
}

function receiptPath(env, sinks) {
  return sinks ? sinks.receipt : resolveReceiptSinks(env).receipt;
}
function portableReceiptPath(env, sinks) {
  return sinks ? sinks.portableReceipt : resolveReceiptSinks(env).portableReceipt;
}
function hasEnvKey(env, expected) {
  return Object.keys(env).some((key) => key.toUpperCase() === expected);
}
function sameFile(left, right) {
  try {
    const leftInfo = statSync(left);
    const rightInfo = statSync(right);
    return leftInfo.dev === rightInfo.dev && leftInfo.ino === rightInfo.ino;
  } catch {
    return samePath(left, right);
  }
}
// Every file the caller hands this dispatcher and every file it writes. The
// receipt sinks must not alias any of them, and the outputs must not alias any
// input. Receipt-sink checks share this list; the output-vs-input checks list their
// files in outputConflicts(), so a new caller-supplied file (the expected-output
// token file was the first) must be added there too.
function imageOutputCandidateFiles(options) {
  if (!options?.imageOut) return [];
  const expanded = expandImageOutputPaths(options.imageOut, options.count ?? 1);
  const backups = expanded.map((target) => originalImageBackupPath(target));
  const unique = [];
  for (const candidate of [options.imageOut, ...expanded, ...backups]) {
    if (!unique.some((existing) => samePath(existing, candidate))) unique.push(candidate);
  }
  return unique;
}
function callerFiles(options) {
  return [options.brief, ...(options.inputs ?? []), options.expectOutputFile, options.out, options.err, ...imageOutputCandidateFiles(options)].filter(Boolean);
}
function outputConflicts(options) {
  const imageTargets = imageOutputCandidateFiles(options);
  const outputs = [options.out, options.err, ...imageTargets].filter(Boolean);
  const textOutputs = [options.out, options.err].filter(Boolean);
  const crossImageConflict = textOutputs.some((textOut) => imageTargets.some((imgTarget) => sameFile(textOut, imgTarget)));
  const outAndErr = Boolean(options.out && options.err && sameFile(options.out, options.err));
  return {
    brief: outputs.some((output) => sameFile(output, options.brief)),
    input: (options.inputs ?? []).some((input) => outputs.some((output) => sameFile(output, input))),
    expectOutputFile: Boolean(options.expectOutputFile && outputs.some((output) => sameFile(output, options.expectOutputFile))),
    outAndErr,
    imageOutConflict: crossImageConflict,
    outputs: outAndErr || crossImageConflict,
  };
}
function receiptConflicts(options, env, sinks) {
  const receipt = receiptPath(env, sinks);
  if (!receipt) return false;
  return callerFiles(options).some((value) => sameFile(receipt, value));
}
function portableConfigError(options, env, sinks) {
  const portable = portableReceiptPath(env, sinks);
  if (!portable) return null;
  const raw = receiptPath(env, sinks);
  if (raw && sameFile(raw, portable)) return "SECOND_OPINION_RECEIPT and SECOND_OPINION_PORTABLE_RECEIPT must not refer to the same file";
  if (callerFiles(options).some((value) => sameFile(portable, value))) {
    return "SECOND_OPINION_PORTABLE_RECEIPT must not refer to an input or output file";
  }
  return null;
}
export function generationPathConfigError({ requestPath, responsePath, envFile }, env = process.env, sinks) {
  const inputs = [requestPath, envFile].filter(Boolean);
  const raw = receiptPath(env, sinks);
  const portable = portableReceiptPath(env, sinks);
  if (inputs.some((input) => sameFile(responsePath, input))) return "--response-json must not refer to the request or provider env file";
  if (raw && sameFile(responsePath, raw)) return "--response-json must not refer to SECOND_OPINION_RECEIPT";
  if (portable && sameFile(responsePath, portable)) return "--response-json must not refer to SECOND_OPINION_PORTABLE_RECEIPT";
  if (raw && portable && sameFile(raw, portable)) return "SECOND_OPINION_RECEIPT and SECOND_OPINION_PORTABLE_RECEIPT must not refer to the same file";
  if (raw && inputs.some((input) => sameFile(raw, input))) return "SECOND_OPINION_RECEIPT must not refer to a generation input file";
  if (portable && inputs.some((input) => sameFile(portable, input))) return "SECOND_OPINION_PORTABLE_RECEIPT must not refer to a generation input file";
  return null;
}
function readBoundedRegularFile(path, tooLargeStatus = "file-too-large") {
  try {
    const info = statSync(path);
    if (!info.isFile()) return { status: "not-regular-file" };
    if (info.size > MAX_VENDOR_USAGE_BYTES) return { status: tooLargeStatus };
    return { data: readFileSync(path, "utf8") };
  } catch { return { status: "read-failed" }; }
}
function allSessionIds(stderr) {
  const ids = [];
  for (const match of stderr.matchAll(/^session id:\s*(.*?)\s*$/gim)) {
    const value = match[1]?.trim();
    if (value && SESSION_ID.test(value) && !ids.includes(value)) ids.push(value);
  }
  return ids;
}
function rolloutFiles(root, sessionId) {
  const found = [];
  const name = new RegExp(`^rollout-.*-${sessionId}\\.jsonl$`, "i");
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (name.test(entry.name)) found.push(path);
        else walk(path);
      } else if (name.test(entry.name)) found.push(path);
    }
  };
  try { walk(join(root, "sessions")); return { files: found }; }
  catch (error) { return error?.code === "ENOENT" ? { files: found } : { status: "read-failed" }; }
}
function lastTokenCount(data) {
  let last = null;
  for (const line of data.split(/\r?\n/)) {
    try {
      const event = JSON.parse(line);
      if (event?.payload?.type === "token_count") last = event.payload;
    } catch { /* A partially flushed JSONL line must not hide an earlier valid event. */ }
  }
  return last;
}
function rolloutObservedModels(data) {
  const models = [];
  for (const line of data.split(/\r?\n/)) {
    try {
      const event = JSON.parse(line);
      const raw = event?.type === "token_usage_record" && typeof event?.payload?.model === "string"
        ? stripModelDecoration(event.payload.model)
        : "";
      if (raw && !/[\x00-\x1f\x7f]/.test(raw) && !models.includes(raw) && models.length < 16) models.push(raw);
    } catch { /* Ignore partial JSONL lines. */ }
  }
  return models;
}
function usageFromTokenCount(payload, actualModels = []) {
  const usage = payload?.info?.total_token_usage;
  const values = [usage?.input_tokens, usage?.cached_input_tokens, usage?.output_tokens, usage?.reasoning_output_tokens, usage?.total_tokens];
  if (!values.every(Number.isFinite)) return null;
  const optionalNumber = (value) => Number.isFinite(value) ? value : null;
  return {
    source: "codex-rollout",
    ...(actualModels.length > 0 ? { actualModels } : {}),
    inputTokens: usage.input_tokens,
    cachedInputTokens: usage.cached_input_tokens,
    outputTokens: usage.output_tokens,
    reasoningOutputTokens: usage.reasoning_output_tokens,
    totalTokens: usage.total_tokens,
    contextWindow: optionalNumber(payload.info.model_context_window),
    quotaUsedPercent: optionalNumber(payload.rate_limits?.primary?.used_percent),
  };
}
function normalizeClaudeModel(value) {
  return String(value).replace(/(?:\x1b\[[0-9;]*m|\[[0-9;]*m\])/g, "");
}
function claudeModelMatches(requested, actualModels) {
  const expected = normalizeClaudeModel(requested ?? "").toLowerCase();
  if (!expected || actualModels.length === 0) return false;
  return actualModels.every((model) => modelNameMatches(expected, normalizeClaudeModel(model)));
}
function inspectClaudeOutput(options, capturedOutput) {
  if (capturedOutput?.tooLarge) return { usage: null, status: "output-too-large", valid: false };
  const data = capturedOutput?.data;
  if (!Buffer.isBuffer(data) || data.length === 0) return { usage: null, status: "empty-output", valid: false };
  let payload;
  try { payload = JSON.parse(data.toString("utf8")); }
  catch { return { usage: null, status: "invalid-json", valid: false }; }
  if (payload?.type !== "result" || payload?.subtype !== "success" || payload?.is_error === true) {
    return { usage: null, status: "vendor-reported-error", valid: false };
  }
  if (typeof payload.result !== "string" || payload.result.trim() === "") {
    return { usage: null, status: "empty-result", valid: false };
  }
  if (!payload.modelUsage || typeof payload.modelUsage !== "object" || Array.isArray(payload.modelUsage)) {
    return { usage: null, status: "missing-model-usage", valid: false };
  }
  const modelEntries = Object.entries(payload.modelUsage).map(([model, row]) => ({
    model: normalizeClaudeModel(model),
    outputTokens: row?.outputTokens,
  }));
  const actualModels = modelEntries.map((entry) => entry.model);
  const outputModels = modelEntries.filter((entry) => Number.isFinite(entry.outputTokens) && entry.outputTokens > 0);
  const maxOutputTokens = outputModels.length > 0
    ? Math.max(...outputModels.map((entry) => entry.outputTokens))
    : null;
  const modelsToBind = maxOutputTokens === null
    ? actualModels
    : outputModels.filter((entry) => entry.outputTokens === maxOutputTokens).map((entry) => entry.model);
  if (!claudeModelMatches(options.model, modelsToBind)) {
    return { usage: null, status: "model-mismatch", valid: false };
  }
  const usage = payload.usage;
  const modelRows = Object.values(payload.modelUsage);
  const contextWindows = modelRows.map((row) => row?.contextWindow).filter(Number.isFinite);
  const optionalNumber = (value) => value === undefined || value === null ? 0 : (Number.isFinite(value) ? value : null);
  const cacheCreationInputTokens = optionalNumber(usage?.cache_creation_input_tokens);
  const cacheReadInputTokens = optionalNumber(usage?.cache_read_input_tokens);
  const required = [
    usage?.input_tokens,
    usage?.output_tokens,
    payload.total_cost_usd,
  ];
  if (!required.every(Number.isFinite) || cacheCreationInputTokens === null || cacheReadInputTokens === null) {
    return { usage: null, status: "invalid-token-fields", valid: false };
  }
  return {
    valid: true,
    status: "ok",
    usage: {
      source: "claude-result-json",
      actualModels,
      inputTokens: usage.input_tokens,
      cacheCreationInputTokens,
      cacheReadInputTokens,
      outputTokens: usage.output_tokens,
      totalCostUsd: payload.total_cost_usd,
      contextWindow: contextWindows.length > 0 ? Math.max(...contextWindows) : null,
    },
  };
}
function inspectGrokOutput(options, capturedOutput) {
  if (capturedOutput?.tooLarge) return { usage: null, status: "output-too-large", valid: false };
  const data = capturedOutput?.data;
  if (!Buffer.isBuffer(data) || data.length === 0) return { usage: null, status: "empty-output", valid: false };
  let text = data.toString("utf8");
  if (data[0] === 0xff && data[1] === 0xfe) text = data.toString("utf16le");
  else if (data[0] === 0xfe && data[1] === 0xff) text = data.subarray(2).toString("utf16le");
  let payload;
  try { payload = JSON.parse(text.trim()); }
  catch { return { usage: null, status: "invalid-json", valid: false }; }
  if (typeof payload?.text !== "string" || payload.text.trim() === "") {
    return { usage: null, status: "empty-result", valid: false };
  }
  const modelUsage = payload.modelUsage && typeof payload.modelUsage === "object" && !Array.isArray(payload.modelUsage)
    ? payload.modelUsage
    : {};
  const actualModels = Object.keys(modelUsage);
  if (actualModels.length === 0) {
    return { usage: null, status: "missing-model-usage", valid: false };
  }
  const requested = String(options.model ?? "").trim();
  if (requested && !actualModels.some((model) => modelNameMatches(requested, model))) {
    return { usage: null, status: "model-mismatch", valid: false };
  }
  const usage = payload.usage;
  const required = [usage?.input_tokens, usage?.output_tokens, usage?.total_tokens];
  if (!required.every(Number.isFinite)) {
    return { usage: null, status: "invalid-token-fields", valid: false };
  }
  const optionalNumber = (value) => value === undefined || value === null ? 0 : (Number.isFinite(value) ? value : null);
  return {
    valid: true,
    status: "ok",
    usage: {
      source: "grok-result-json",
      actualModels,
      inputTokens: usage.input_tokens,
      cacheCreationInputTokens: optionalNumber(usage.cache_creation_input_tokens),
      cacheReadInputTokens: optionalNumber(usage.cache_read_input_tokens),
      outputTokens: usage.output_tokens,
      totalTokens: usage.total_tokens,
      totalCostUsd: Number.isFinite(payload.total_cost_usd) ? payload.total_cost_usd : null,
    },
  };
}
function inspectDevinTranscript(options) {
  if (!options.devinTranscript) return { usage: null, status: "read-failed" };
  const transcript = readBoundedRegularFile(options.devinTranscript);
  if (transcript.status) return { usage: null, status: transcript.status };
  let payload;
  try { payload = JSON.parse(transcript.data); }
  catch { return { usage: null, status: "invalid-json" }; }
  const sessionId = typeof payload?.session_id === "string" ? payload.session_id.trim() : "";
  if (!sessionId) return { usage: null, status: "no-session-id" };
  const metrics = payload?.final_metrics;
  const inputTokens = metrics?.total_prompt_tokens;
  const outputTokens = metrics?.total_completion_tokens;
  const cachedInputTokens = metrics?.total_cached_tokens;
  if (![inputTokens, outputTokens, cachedInputTokens].every((value) => Number.isFinite(value) && value >= 0)) {
    return { usage: null, status: "invalid-token-fields" };
  }
  const model = typeof payload?.agent?.model_name === "string" ? payload.agent.model_name.trim() : "";
  return {
    status: "ok",
    usage: {
      source: "devin-transcript-json",
      actualModels: model ? [model] : null,
      sessionId,
      inputTokens,
      cachedInputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
    },
  };
}
function waitForRollout() { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50); }
function collectVendorUsage(options, invoked, env, observation) {
  if (!invoked) return { usage: null, status: "not-invoked" };
  if (options.vendor === "claude") {
    const inspected = observation ?? inspectClaudeOutput(options, null);
    return { usage: inspected.usage, status: inspected.status };
  }
  if (options.vendor === "grok") {
    const inspected = observation ?? inspectGrokOutput(options, null);
    return { usage: inspected.usage, status: inspected.status };
  }
  if (options.vendor === "devin") return inspectDevinTranscript(options);
  if (options.vendor !== "codex") return { usage: null, status: "unsupported-vendor" };
  const explicitSessionId = observation?.sessionId && SESSION_ID.test(observation.sessionId) ? observation.sessionId : null;
  if (!explicitSessionId && !options.err) return { usage: null, status: "no-err-file" };
  let result = { usage: null, status: "no-session-id", retry: true };
  for (let attempt = 0; attempt < 4; attempt += 1) {
    let sessionIds = explicitSessionId ? [explicitSessionId] : [];
    if (sessionIds.length === 0) {
      const stderr = readBoundedRegularFile(options.err);
      if (stderr.status) return { usage: null, status: stderr.status };
      sessionIds = allSessionIds(stderr.data);
    }
    if (sessionIds.length === 0) result = { usage: null, status: "no-session-id", retry: true };
    else {
      const root = env.CODEX_HOME?.trim() || join(homedir(), ".codex");
      const collected = [];
      let terminalError = null;
      let needsRetry = false;
      for (const sessionId of sessionIds) {
        const matches = rolloutFiles(root, sessionId);
        if (matches.status) { terminalError = { usage: null, status: matches.status }; break; }
        if (matches.files.length === 0) { result = { usage: null, status: "no-rollout-file", retry: true }; needsRetry = true; break; }
        if (matches.files.length > 1) { terminalError = { usage: null, status: "ambiguous-rollout-file" }; break; }
        const rollout = readBoundedRegularFile(matches.files[0]);
        if (rollout.status) { terminalError = { usage: null, status: rollout.status }; break; }
        const tokenCount = lastTokenCount(rollout.data);
        if (!tokenCount) { result = { usage: null, status: "no-token-count", retry: true }; needsRetry = true; break; }
        const usage = usageFromTokenCount(tokenCount, rolloutObservedModels(rollout.data));
        if (!usage) { terminalError = { usage: null, status: "invalid-token-fields" }; break; }
        collected.push(usage);
      }
      if (terminalError) return terminalError;
      if (!needsRetry && collected.length === sessionIds.length) {
        if (collected.length === 1) return { usage: collected[0], status: "ok" };
        const mergedModels = [];
        for (const item of collected) {
          for (const m of item.actualModels ?? []) {
            if (!mergedModels.includes(m) && mergedModels.length < 16) mergedModels.push(m);
          }
        }
        const last = collected.at(-1);
        return {
          status: "ok",
          usage: {
            source: "codex-rollout",
            ...(mergedModels.length > 0 ? { actualModels: mergedModels } : {}),
            inputTokens: collected.reduce((sum, item) => sum + item.inputTokens, 0),
            cachedInputTokens: collected.reduce((sum, item) => sum + item.cachedInputTokens, 0),
            outputTokens: collected.reduce((sum, item) => sum + item.outputTokens, 0),
            reasoningOutputTokens: collected.reduce((sum, item) => sum + item.reasoningOutputTokens, 0),
            totalTokens: collected.reduce((sum, item) => sum + item.totalTokens, 0),
            contextWindow: last.contextWindow,
            quotaUsedPercent: last.quotaUsedPercent,
          },
        };
      }
    }
    if (attempt < 3) waitForRollout();
  }
  return { usage: null, status: result.status };
}
function credentialValues(env) {
  return Object.entries(env ?? {})
    .filter(([key, value]) => /(?:API_KEY|TOKEN|SECRET|PASSWORD)$/i.test(key) && typeof value === "string" && value.length > 0)
    .map(([, value]) => value);
}
function redactEvidenceValue(value, env) {
  let result = String(value);
  for (const secret of credentialValues(env)) result = result.split(secret).join("[REDACTED]");
  return result;
}
function redactArgv(argv, env) {
  return argv.map((value) => redactEvidenceValue(value, env));
}
function redactNullable(value, env) {
  return value === null || value === undefined ? null : redactEvidenceValue(value, env);
}
function receiptEvidence(options, invoked, vendorUsage, env = {}) {
  const stop = options.providerStopSignals ?? {};
  return {
    modelReported: options.modelReported === "observed" || vendorUsage?.actualModels?.length ? "observed" : "none",
    effortRequested: redactNullable(options.effortRequested, env),
    truncatedSuspected: typeof options.truncatedSuspected === "boolean" ? options.truncatedSuspected : null,
    promptSource: redactNullable(options.promptSource, env),
    promptBytes: invoked ? (options.promptBytes ?? null) : 0,
    finish_reason: redactNullable(stop.finish_reason, env),
    finishReason: redactNullable(stop.finishReason, env),
    incomplete_details: stop.incomplete_details?.reason == null
      ? null
      : { reason: redactEvidenceValue(stop.incomplete_details.reason, env) },
  };
}
function writeReceipt(stderr, options, exit, startedAt, invoked, outputCheckStatus, env = process.env, vendorObservation = null, sinks = null) {
  const duration = ((Date.now() - startedAt) / 1000).toFixed(3);
  const requestedMode = options.mode ?? "default";
  let effectiveMode = "invalid";
  let inputProfile = "invalid";
  try { effectiveMode = effectiveVendorMode({ ...options, mode: requestedMode }); }
  catch { /* Validation errors still need a receipt with an explicit invalid mode. */ }
  try { inputProfile = effectiveInputProfile({ ...options, mode: requestedMode }); }
  catch { /* Validation errors still need a receipt with an explicit invalid profile. */ }
  const mediaSuffix = options.mediaInspection?.disclosure ? ` media=${JSON.stringify(options.mediaInspection.disclosure)}` : "";
  stderr.write(`[dispatch] vendor=${options.vendor} op=${options.operation} mode=${requestedMode}/${effectiveMode} model=${redactNullable(options.model, env) ?? "-"} exit=${exit} duration=${duration}s${mediaSuffix}\n`);
  try {
    const receipt = receiptPath(env, sinks);
    if (!receipt) return;
    if (callerFiles(options).some((value) => sameFile(receipt, value))) return;
    mkdirSync(dirname(receipt), { recursive: true });
    const existing = statSync(receipt, { throwIfNoEntry: false });
    let separator = "";
    if (existing?.size) {
      const fd = openSync(receipt, "r");
      try {
        const lastByte = Buffer.alloc(1);
        readSync(fd, lastByte, 0, 1, existing.size - 1);
        if (lastByte[0] !== 0x0a) separator = "\n";
      } finally { closeSync(fd); }
    }
    let vendorUsage = { usage: null, status: "read-failed" };
    try { vendorUsage = collectVendorUsage(options, invoked, env, vendorObservation); }
    catch { /* Usage is additive; its own failure must not suppress the receipt. */ }
    const evidence = receiptEvidence(options, invoked, vendorUsage.usage, env);
    appendFileSync(receipt, `${separator}${JSON.stringify({
      schemaVersion: 1,
      ts: new Date().toISOString(),
      transport: "cli",
      vendor: options.vendor,
      provider: null,
      operation: options.operation,
      requestedMode,
      effectiveMode,
      inputProfile,
      modelRequested: redactNullable(options.modelRequested ?? options.model, env),
      model: redactNullable(options.model, env),
      effort: redactNullable(options.effort, env),
      ...evidence,
      lensId: options.lensId ?? null,
      exit,
      durationSec: Number(duration),
      invoked,
      cwd: options.cwd,
      outPath: options.out ?? null,
      errPath: options.err ?? null,
      pid: process.pid,
      argv: options.receiptArgv ?? [],
      executable: options.receiptExecutable ?? executableName(options.vendor),
      vendorUsage: vendorUsage.usage,
      vendorUsageStatus: vendorUsage.status,
      outputCheckStatus,
      outputChecks: options.outputChecks ?? null,
      expectedTotal: options.expectedTotal ?? null,
      hostIsolation: options.hostIsolation,
      ...(options.worktreeObservation ? { worktreeObservation: options.worktreeObservation } : {}),
      ...(options.permissionMode ? { permissionMode: options.permissionMode } : {}),
      ...(options.vendorDenial ? { vendorDenial: options.vendorDenial } : {}),
      ...(options.mediaInspection ? { mediaInspection: options.mediaInspection } : {}),
      ...(options.operation === "image-generate" ? {
        imageGenerate: options.imageGenerate ?? defaultImageGenerateReceipt(options),
      } : {}),
      attempts: options.cliAttempts ?? (invoked ? 1 : 0),
      attemptWaitsMs: options.cliAttemptWaitsMs ?? (invoked ? [0] : []),
      successfulAttempt: options.cliSuccessfulAttempt !== undefined ? options.cliSuccessfulAttempt : (invoked && exit === 0 ? 1 : null),
      completionTokenLimit: options.completionTokenLimit ?? { requested: null, status: "not-applicable-cli" },
      failureClass: null,
      failureActor: null,
      remedy: null,
    })}\n`);
  } catch { /* Receipt recording must not affect dispatch. */ }
}

function writePortableReceipt(stderr, options, exit, startedAt, invoked, outputCheckStatus, env = process.env, vendorObservation = null, sinks = null) {
  try {
    const target = portableReceiptPath(env, sinks);
    if (!target) return;
    const duration = Number(((Date.now() - startedAt) / 1000).toFixed(3));
    const requestedMode = options.mode ?? "default";
    let effectiveMode = "invalid";
    let inputProfile = "invalid";
    try { effectiveMode = effectiveVendorMode({ ...options, mode: requestedMode }); } catch { /* closed invalid marker */ }
    try { inputProfile = effectiveInputProfile({ ...options, mode: requestedMode }); } catch { /* closed invalid marker */ }
    let observedUsage = { usage: null, status: "read-failed" };
    try { observedUsage = collectVendorUsage(options, invoked, env, vendorObservation); } catch { /* degraded below */ }
    const preparedUsage = preparePortableUsage(observedUsage.usage, observedUsage.status);
    const evidence = receiptEvidence(options, invoked, observedUsage.usage, env);
    const record = buildPortableReceipt(
      new Date().toISOString(),
      options.vendor,
      options.operation,
      requestedMode,
      effectiveMode,
      inputProfile,
      portableVocabulary(redactNullable(options.modelRequested ?? options.model, env), MAX_FREE_STRING),
      portableVocabulary(redactNullable(options.model, env), MAX_FREE_STRING),
      portableVocabulary(redactNullable(options.effort, env), 64),
      exit,
      duration,
      invoked,
      Boolean(options.out),
      Boolean(options.err),
      preparedUsage.usage,
      preparedUsage.status,
      outputCheckStatus,
      "cli",
      null,
      options.lensId ?? null,
      options.cliAttempts ?? (invoked ? 1 : 0),
      options.cliSuccessfulAttempt !== undefined ? options.cliSuccessfulAttempt : (invoked && exit === 0 ? 1 : null),
      options.cliAttemptWaitsMs ?? (invoked ? [0] : []),
      options.completionTokenLimit ?? { requested: null, status: "not-applicable-cli" },
      null,
      null,
      null,
      evidence,
      options.outputChecks ?? null,
      options.expectedTotal ?? null,
      options.hostIsolation,
      options.worktreeObservation ? {
        status: options.worktreeObservation.status,
        ...(options.worktreeObservation.status === "changed" ? { pathCount: options.worktreeObservation.paths.length } : {}),
      } : null,
      options.permissionMode ?? null,
      options.vendorDenial ?? null,
      options.mediaInspection ?? null,
    );
    appendPortableReceipt(target, record);
  } catch {
    warnPortableReceiptFailure(stderr);
  }
}

function portableVocabulary(value, maximum) {
  if (value === undefined || value === null) return null;
  return typeof value === "string" && value.length > 0 && value.length <= maximum && !/[\x00-\x1f\x7f]/.test(value)
    ? value
    : null;
}

function warnPortableReceiptFailure(stderr) {
  try { stderr.write("dispatch portable receipt write failed\n"); } catch { /* Warning delivery is fail-open too. */ }
}

function writeDispatchReceipts(stderr, options, exit, startedAt, invoked, outputCheckStatus, env, vendorObservation, writers, internalReceipt, sinks) {
  // Raw spawned rows record the vector actually handed to the child. The closed
  // portable emitter replaces dispatcher-owned config paths with stable bundled
  // labels. A valid dry-run records the corresponding plan; every other pre-spawn
  // failure records an empty isolation vector, even when argv assembly itself had succeeded.
  const hostIsolation = options.hostIsolation && (invoked || options.dryRun)
    ? options.hostIsolation
    : { argv: [], env: [] };
  const resolved = { ...options, hostIsolation };
  try {
    (writers?.raw ?? writeReceipt)(stderr, resolved, exit, startedAt, invoked, outputCheckStatus, env, vendorObservation, sinks);
  } catch { /* An unexpected raw sink failure cannot affect dispatch or its sibling. */ }
  try {
    (writers?.portable ?? writePortableReceipt)(stderr, resolved, exit, startedAt, invoked, outputCheckStatus, env, vendorObservation, sinks);
  } catch {
    warnPortableReceiptFailure(stderr);
  }
  if (internalReceipt) {
    try {
      const internalEnv = {
        ...env,
        SECOND_OPINION_RECEIPT: internalReceipt,
        SECOND_OPINION_PORTABLE_RECEIPT: "",
      };
      (writers?.raw ?? writeReceipt)({ write: () => true }, resolved, exit, startedAt, invoked, outputCheckStatus, internalEnv, vendorObservation, {
        receipt: internalReceipt,
        portableReceipt: undefined,
      });
    } catch { /* A private usage receipt cannot affect the caller's configured sinks. */ }
  }
}

function appendRawReceiptRecord(target, record) {
  mkdirSync(dirname(target), { recursive: true });
  const existing = statSync(target, { throwIfNoEntry: false });
  let separator = "";
  if (existing?.size) {
    const descriptor = openSync(target, "r");
    try {
      const lastByte = Buffer.alloc(1);
      readSync(descriptor, lastByte, 0, 1, existing.size - 1);
      if (lastByte[0] !== 0x0a) separator = "\n";
    } finally { closeSync(descriptor); }
  }
  appendFileSync(target, `${separator}${JSON.stringify(record)}\n`);
}

function apiPortableUsage(usage) {
  if (!usage || typeof usage !== "object") return null;
  return {
    source: "api-response",
    actualModels: null,
    inputTokens: Number.isFinite(usage.prompt_tokens) ? usage.prompt_tokens : null,
    cachedInputTokens: null,
    cacheCreationInputTokens: null,
    cacheReadInputTokens: null,
    outputTokens: Number.isFinite(usage.completion_tokens) ? usage.completion_tokens : null,
    reasoningOutputTokens: null,
    totalTokens: Number.isFinite(usage.total_tokens) ? usage.total_tokens : null,
    totalCostUsd: null,
    contextWindow: null,
    quotaUsedPercent: null,
  };
}

export function writeApiDispatchReceipts(stderr, options, exit, startedAt, env = process.env, sinks = null) {
  const durationSec = Number(((Date.now() - startedAt) / 1000).toFixed(3));
  const invoked = Array.isArray(options.attemptLog) && options.attemptLog.length > 0;
  const actualAttempts = Math.max(0, Number.isInteger(options.attempts) ? options.attempts : 0);
  const attemptWaitsMs = Array.from({ length: actualAttempts }, (_, index) => {
    const waitedMs = options.attemptLog?.[index]?.waitedMs;
    return Number.isFinite(waitedMs) ? Math.max(0, waitedMs) : 0;
  });
  const evidence = receiptEvidence(options, invoked, null, env);
  try {
    stderr.write(`[dispatch] provider=${options.provider} op=generate model=${redactNullable(options.model, env) ?? "-"} exit=${exit} duration=${durationSec.toFixed(3)}s attempts=${options.attempts}\n`);
  } catch { /* summary delivery never changes generation */ }
  try {
    const target = receiptPath(env, sinks);
    if (target) {
      appendRawReceiptRecord(target, {
        schemaVersion: 1,
        ts: new Date().toISOString(),
        transport: "api",
        vendor: null,
        provider: options.provider,
        operation: "generate",
        requestedMode: "default",
        effectiveMode: "default",
        inputProfile: "none",
        modelRequested: redactNullable(options.model, env),
        model: redactNullable(options.model, env),
        effort: null,
        ...evidence,
        lensId: options.lensId ?? null,
        exit,
        durationSec,
        invoked,
        cwd: null,
        outPath: options.responsePath ?? null,
        errPath: null,
        pid: null,
        argv: null,
        executable: null,
        vendorUsage: apiPortableUsage(options.usage),
        vendorUsageStatus: options.usage ? "ok" : (exit === 0 ? "not-reported" : "vendor-reported-error"),
        outputCheckStatus: "not-requested",
        outputChecks: null,
        expectedTotal: null,
        // The API transport spawns no CLI child, so nothing was handed over.
        // This policy query deliberately returns an empty CLI isolation record for a
        // call with no vendor; CLI invocations use buildVendorInvocation instead.
        hostIsolation: hostIsolationRecord({}),
        attempts: actualAttempts,
        attemptWaitsMs,
        successfulAttempt: options.successfulAttempt ?? null,
        completionTokenLimit: { requested: options.maxCompletionTokens, status: "applied-unchanged" },
        failureClass: options.failureClass ?? null,
        failureActor: options.failureActor ?? null,
        remedy: options.remedy ?? null,
        retryAfter: options.retryAfter ?? { observed: false, value: null },
      });
    }
  } catch { /* Raw receipt recording remains fail-open. */ }
  try {
    const target = portableReceiptPath(env, sinks);
    if (!target) return;
    const prepared = preparePortableUsage(apiPortableUsage(options.usage), options.usage ? "ok" : (exit === 0 ? "not-reported" : "vendor-reported-error"));
    const record = buildPortableReceipt(
      new Date().toISOString(),
      null,
      "generate",
      "default",
      "default",
      "none",
      portableVocabulary(redactNullable(options.model, env), MAX_FREE_STRING),
      portableVocabulary(redactNullable(options.model, env), MAX_FREE_STRING),
      null,
      exit,
      durationSec,
      invoked,
      Boolean(options.responsePath),
      false,
      prepared.usage,
      prepared.status,
      "not-requested",
      "api",
      options.provider,
      options.lensId ?? null,
      actualAttempts,
      options.successfulAttempt ?? null,
      attemptWaitsMs,
      { requested: options.maxCompletionTokens, status: "applied-unchanged" },
      options.failureClass ?? null,
      options.failureActor ?? null,
      options.remedy ?? null,
      evidence,
      null,
      null,
    );
    appendPortableReceipt(target, record);
  } catch { warnPortableReceiptFailure(stderr); }
}
function openOutput(path) {
  const fd = openSync(path, "w");
  try { return createWriteStream(path, { fd, autoClose: true }); }
  catch (error) { closeSync(fd); throw error; }
}

function meaningfulCliPayload(chunk) {
  const text = (Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk)).trim();
  if (!text) return false;
  const lines = text.split(/\r?\n/).filter(Boolean);
  return lines.some((line) => {
    try {
      const parsed = JSON.parse(line);
      const marker = parsed?.type ?? parsed?.event ?? parsed?.kind;
      return !(typeof marker === "string" && /^(?:heartbeat|ping|keep-?alive)$/i.test(marker.trim()));
    } catch { return true; }
  });
}

// Bounded termination: on Windows taskkill /T /F is asked to kill the tree (best
// effort: a taskkill failure is ignored), on POSIX SIGKILL goes to the direct child
// only. The wait then ends with exit 124 when the child closes or the reap timer
// fires, whichever comes first, so a descendant that survives is left running, not reaped. child.kill()
// signals only the direct process — on Windows it does not touch the tree at all — so
// a vendor that ignores SIGTERM, or leaves a descendant holding a stdio pipe, would
// keep the dispatcher waiting on `close` forever. With agy now running full-access,
// that stranded descendant also keeps running. This is the forced-kill escalation.
function defaultForceKill(child) {
  const pid = child?.pid;
  if (process.platform === "win32") {
    if (Number.isInteger(pid) && pid > 0) {
      try { spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { shell: false, windowsHide: true }); } catch { /* best effort */ }
    }
  } else {
    try { child.kill("SIGKILL"); } catch { /* already gone */ }
  }
}

const OWNED_DEVIN_TEMP_ROOT = Symbol("ownedDevinTempRoot");
const OWNED_CODEX_MEDIA_TEMP_ROOT = Symbol("ownedCodexMediaTempRoot");
const OWNED_GROK_PROMPT_TEMP_ROOT = Symbol("ownedGrokPromptTempRoot");
const CODEX_MEDIA_TEMP_PREFIX = "second-opinion-codex-media-";
const CODEX_MEDIA_OWNER = "second-opinion";
const CODEX_MEDIA_OMISSION_RE = /\b(?:audio|image) content omitted\b|could not read the local (?:audio|image)|cannot attach audio/i;
const ASPECT_RATIO_TOLERANCE = 0.005;
const GROK_SINGLE_INPUT_RATIO_TOLERANCE = 0.01;

class ImageValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = "ImageValidationError";
  }
}

function defaultImageGenerateReceipt(options) {
  return {
    aspectRatio: options.aspectRatio ?? null,
    background: options.background ?? null,
    count: options.count ?? 1,
    inputCount: (options.inputs ?? []).length,
    imageOut: options.imageOut ?? null,
    outputs: [],
  };
}

export function parseAspectRatio(ratio) {
  if (ratio === undefined || ratio === null || ratio === "auto") return null;
  const match = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(String(ratio).trim());
  if (!match) return null;
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
  return { label: String(ratio).trim(), width, height, value: width / height };
}

// 외부 의존성 없이 PNG, JPEG, GIF, WebP 바이너리 헤더에서 픽셀 크기와 알파 채널 유무를 판독한다.
export function inspectImageHeader(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 10) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A + IHDR
  if (
    buffer.length >= 26
    && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47
    && buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a
    && buffer.subarray(12, 16).toString("ascii") === "IHDR"
  ) {
    const width = buffer.readUInt32BE(16);
    const height = buffer.readUInt32BE(20);
    const colorType = buffer[25];
    if (width <= 0 || height <= 0) return null;
    let hasAlpha = colorType === 4 || colorType === 6;
    if (!hasAlpha) {
      let offset = 8;
      while (offset + 12 <= buffer.length) {
        const chunkLen = buffer.readUInt32BE(offset);
        const chunkType = buffer.subarray(offset + 4, offset + 8).toString("ascii");
        if (chunkType === "tRNS") { hasAlpha = true; break; }
        if (chunkType === "IDAT" || chunkType === "IEND") break;
        const next = offset + 12 + chunkLen;
        if (!Number.isFinite(next) || next <= offset) break;
        offset = next;
      }
    }
    return { format: "png", width, height, hasAlpha };
  }
  // GIF: GIF87a / GIF89a
  const gifSig = buffer.subarray(0, 6).toString("ascii");
  if ((gifSig === "GIF87a" || gifSig === "GIF89a") && buffer.length >= 10) {
    const width = buffer.readUInt16LE(6);
    const height = buffer.readUInt16LE(8);
    if (width <= 0 || height <= 0) return null;
    return { format: "gif", width, height, hasAlpha: false };
  }
  // WebP: RIFF....WEBP
  if (
    buffer.length >= 30
    && buffer.subarray(0, 4).toString("ascii") === "RIFF"
    && buffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    const chunk = buffer.subarray(12, 16).toString("ascii");
    if (chunk === "VP8 " && buffer[23] === 0x9d && buffer[24] === 0x01 && buffer[25] === 0x2a) {
      const width = buffer.readUInt16LE(26) & 0x3fff;
      const height = buffer.readUInt16LE(28) & 0x3fff;
      if (width > 0 && height > 0) return { format: "webp", width, height, hasAlpha: false };
    } else if (chunk === "VP8L" && buffer[20] === 0x2f) {
      const bits = buffer.readUInt32LE(21);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >>> 14) & 0x3fff) + 1;
      const hasAlpha = Boolean((bits >>> 28) & 1);
      if (width > 0 && height > 0) return { format: "webp", width, height, hasAlpha };
    } else if (chunk === "VP8X") {
      const flags = buffer[20];
      const hasAlpha = Boolean(flags & 0x10);
      const width = 1 + buffer.readUIntLE(24, 3);
      const height = 1 + buffer.readUIntLE(27, 3);
      if (width > 0 && height > 0) return { format: "webp", width, height, hasAlpha };
    }
    return null;
  }
  // JPEG: FF D8 ... SOFn
  if (buffer[0] === 0xff && buffer[1] === 0xd8) {
    let offset = 2;
    while (offset + 4 <= buffer.length) {
      if (buffer[offset] !== 0xff) { offset += 1; continue; }
      while (offset < buffer.length && buffer[offset] === 0xff) offset += 1;
      if (offset >= buffer.length) break;
      const marker = buffer[offset];
      offset += 1;
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (marker === 0xd9 || marker === 0xda) break;
      if (offset + 2 > buffer.length) break;
      const segLen = buffer.readUInt16BE(offset);
      if (segLen < 2 || offset + segLen > buffer.length) break;
      const isSof = (
        (marker >= 0xc0 && marker <= 0xc3)
        || (marker >= 0xc5 && marker <= 0xc7)
        || (marker >= 0xc9 && marker <= 0xcb)
        || (marker >= 0xcd && marker <= 0xcf)
      );
      if (isSof) {
        if (segLen < 7 || offset + 7 > buffer.length) return null;
        const height = buffer.readUInt16BE(offset + 3);
        const width = buffer.readUInt16BE(offset + 5);
        if (width <= 0 || height <= 0) return null;
        return { format: "jpeg", width, height, hasAlpha: false };
      }
      offset += segLen;
    }
  }
  return null;
}

export function inspectImageFile(filePath) {
  try {
    const info = statSync(filePath);
    if (!info.isFile() || info.size < 10) return null;
    return inspectImageHeader(readFileSync(filePath));
  } catch {
    return null;
  }
}

export function computeCenterCrop(width, height, targetRatio) {
  const currentRatio = width / height;
  let cropW = width;
  let cropH = height;
  if (currentRatio > targetRatio) {
    cropW = Math.max(1, Math.min(width, Math.round(height * targetRatio)));
  } else {
    cropH = Math.max(1, Math.min(height, Math.round(width / targetRatio)));
  }
  const x = Math.max(0, Math.floor((width - cropW) / 2));
  const y = Math.max(0, Math.floor((height - cropH) / 2));
  return { cropW, cropH, x, y };
}

function validateImageGenerateOptions(options) {
  const vendor = normalizeVendor(options.vendor);
  if (options.operation !== "image-generate") {
    const misplaced = [
      options.aspectRatio !== undefined ? "--aspect-ratio" : null,
      options.background !== undefined ? "--background" : null,
      options.imageOut !== undefined ? "--image-out" : null,
      options.count !== undefined ? "--count" : null,
    ].filter(Boolean);
    if (misplaced.length > 0) {
      throw new CliError(`${misplaced.join(", ")} require${misplaced.length === 1 ? "s" : ""} --operation image-generate (current: ${options.operation})`);
    }
    return;
  }
  if (!IMAGE_GENERATE_VENDORS.includes(vendor)) {
    throw new CliError(`${vendor} does not support --operation image-generate (supported vendors: ${IMAGE_GENERATE_VENDORS.join(", ")})`);
  }
  if (options.aspectRatio !== undefined) {
    const allowedRatios = VENDOR_IMAGE_ASPECT_RATIOS[vendor] ?? [];
    if (!allowedRatios.includes(options.aspectRatio)) {
      throw new CliError(`invalid --aspect-ratio: ${options.aspectRatio} (${vendor} accepts ${allowedRatios.join(", ")})`);
    }
  }
  if (options.background !== undefined) {
    if (vendor !== "codex") {
      throw new CliError(`--background is supported only for codex (codex accepts ${IMAGE_BACKGROUNDS.join(", ")}; ${vendor} image-generate accepts --aspect-ratio, --input, --image-out, --count)`);
    }
    if (!IMAGE_BACKGROUNDS.includes(options.background)) {
      throw new CliError(`invalid --background: ${options.background} (codex accepts ${IMAGE_BACKGROUNDS.join(", ")})`);
    }
  }
  if (options.count !== undefined) {
    if (!Number.isInteger(options.count) || options.count < MIN_IMAGE_COUNT || options.count > MAX_IMAGE_COUNT) {
      throw new CliError(`--count must be an integer from ${MIN_IMAGE_COUNT} to ${MAX_IMAGE_COUNT}`);
    }
  }
  if (options.imageOut !== undefined) {
    const outExt = extname(String(options.imageOut)).toLowerCase();
    if (!IMAGE_OUTPUT_EXTENSIONS.includes(outExt)) {
      throw new CliError(`unsupported --image-out extension ${outExt || "<none>"} (accepted: ${IMAGE_OUTPUT_EXTENSIONS.join(", ")})`);
    }
    if (options.background === "transparent" && (outExt === ".jpg" || outExt === ".jpeg")) {
      throw new CliError(`--background transparent cannot be saved to JPEG (--image-out ${basename(options.imageOut)}); use .png or .webp`);
    }
  }
  const inputs = options.inputs ?? [];
  if (inputs.length > 0) {
    const maxInputs = VENDOR_IMAGE_MAX_INPUTS[vendor] ?? 3;
    if (inputs.length > maxInputs) {
      throw new CliError(`${vendor} --operation image-generate accepts at most ${maxInputs} --input reference images (got ${inputs.length})`);
    }
    const inputHeaders = [];
    for (const input of inputs) {
      assertRegularFile(input, "input");
      const ext = extname(input).toLowerCase();
      if (!CODEX_IMAGE_EXTENSIONS.includes(ext)) {
        throw new CliError(`unsupported image-generate --input extension ${ext || "<none>"} for ${basename(input)} (accepted: ${CODEX_IMAGE_EXTENSIONS.join(", ")})`);
      }
      const size = statSync(input).size;
      if (size <= 0) throw new CliError(`image-generate --input must not be empty: ${basename(input)}`);
      if (size > MAX_IMAGE_GENERATE_INPUT_BYTES) {
        throw new CliError(`image-generate --input exceeds 50MB limit: ${basename(input)}`);
      }
      const header = inspectImageFile(input);
      if (!header) {
        throw new CliError(`image-generate --input must be a valid PNG, JPEG, GIF, or WebP image: ${basename(input)}`);
      }
      inputHeaders.push(header);
    }
    if (vendor === "grok" && inputs.length === 1 && options.aspectRatio !== undefined && options.aspectRatio !== "auto") {
      const target = parseAspectRatio(options.aspectRatio);
      const source = inputHeaders[0];
      if (target && source) {
        const inputRatio = source.width / source.height;
        const diff = Math.abs(inputRatio - target.value) / target.value;
        if (diff > GROK_SINGLE_INPUT_RATIO_TOLERANCE) {
          throw new CliError(
            `grok single-image edit locks output to the input image's aspect ratio (${source.width}x${source.height}, requested --aspect-ratio ${options.aspectRatio}). `
            + "Pass 2 or more --input images, or use --vendor codex or --vendor agy (2+ input images, or use codex / antigravity; 입력 그림 2장 이상, 또는 Codex/AGY 사용)",
          );
        }
      }
    }
  }
}

function pathLookupKey(filePath) {
  const resolved = resolve(filePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

// spawn 직전 목표 파일들의 기존 상태(mtimeMs, size, sha256)를 기록해 미갱신 stale 파일 거짓 통과를 차단한다.
function snapshotImageTargetState(targetPaths) {
  const map = new Map();
  for (const filePath of targetPaths) {
    const resolved = resolve(filePath);
    const key = pathLookupKey(resolved);
    try {
      const info = statSync(resolved);
      if (info.isFile()) {
        const sha256 = createHash("sha256").update(readFileSync(resolved)).digest("hex");
        map.set(key, { exists: true, mtimeMs: info.mtimeMs, size: info.size, sha256 });
        continue;
      }
    } catch { /* 호출 전 미존재 또는 비정규 항목 */ }
    map.set(key, { exists: false, mtimeMs: 0, size: 0, sha256: null });
  }
  return map;
}

function isStalePreExistingImageTarget(filePath, preSnapshots) {
  if (!existsSync(filePath) || !preSnapshots) return false;
  const resolved = resolve(filePath);
  const pre = preSnapshots.get(pathLookupKey(resolved));
  if (!pre?.exists) return false;
  try {
    const info = statSync(resolved);
    if (!info.isFile()) return true;
    if (info.mtimeMs > pre.mtimeMs) return false;
    if (info.size !== pre.size) return false;
    const sha256 = createHash("sha256").update(readFileSync(resolved)).digest("hex");
    return sha256 === pre.sha256;
  } catch {
    return true;
  }
}

function recoverSavedImagePathsFromOutput(text, options, startedAt, excludedPaths = []) {
  if (typeof text !== "string" || !text.trim()) return [];
  const excludedSet = new Set([
    ...(options.inputs ?? []),
    ...(options.excludeRecoveredPaths ?? []),
    ...excludedPaths,
  ].map((f) => pathLookupKey(f)));
  const candidates = [];
  const pattern = /(?:[A-Za-z]:[\\/][^\s"'`<>|*?]+|\/[^\s"'`<>|*?]+|[A-Za-z0-9_./\\-][^\s"'`<>|*?:]*)\.(?:png|jpe?g|webp)/gi;
  let match;
  while ((match = pattern.exec(text)) !== null) {
    const rawCandidate = match[0].replace(/[.,;:)\]]+$/, "");
    const resolved = isAbsolute(rawCandidate) ? resolve(rawCandidate) : resolve(options.cwd, rawCandidate);
    const key = pathLookupKey(resolved);
    if (excludedSet.has(key)) continue;
    if (candidates.some((c) => samePath(c, resolved))) continue;
    try {
      const info = statSync(resolved);
      if (info.isFile() && info.size >= 10 && info.mtimeMs >= startedAt - 50) {
        candidates.push(resolved);
      }
    } catch { /* ignore non-existent path tokens */ }
  }
  return candidates;
}

function expectedFormatForExtension(ext) {
  if (ext === ".jpg" || ext === ".jpeg") return "jpeg";
  if (ext === ".webp") return "webp";
  if (ext === ".gif") return "gif";
  return "png";
}

function processSingleGeneratedImage(filePath, options, spawnSyncImpl) {
  if (!existsSync(filePath)) {
    throw new ImageValidationError(`expected generated image was not created: ${filePath}`);
  }
  const origHeader = inspectImageFile(filePath);
  if (!origHeader) {
    throw new ImageValidationError(`generated image is empty or unreadable header: ${filePath}`);
  }
  const targetRatio = options.aspectRatio ? parseAspectRatio(options.aspectRatio) : null;
  const origRatio = origHeader.width / origHeader.height;
  const ratioDiff = targetRatio ? Math.abs(origRatio - targetRatio.value) / targetRatio.value : 0;
  const needsCrop = Boolean(targetRatio && ratioDiff > ASPECT_RATIO_TOLERANCE);
  const ext = extname(filePath).toLowerCase();
  const expectedFormat = expectedFormatForExtension(ext);
  const needsFormatConvert = Boolean(ext && origHeader.format !== expectedFormat);

  let backupPath = null;
  if (needsCrop) {
    backupPath = originalImageBackupPath(filePath);
    copyFileSync(filePath, backupPath);
    const { cropW, cropH, x, y } = computeCenterCrop(origHeader.width, origHeader.height, targetRatio.value);
    const tmpPath = join(dirname(filePath), `.tmp-crop-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}${ext || ".png"}`);
    try {
      const ffArgs = ["-hide_banner", "-nostdin", "-y", "-i", backupPath, "-vf", `crop=${cropW}:${cropH}:${x}:${y}`, "-frames:v", "1"];
      if (expectedFormat === "jpeg") ffArgs.push("-q:v", "2");
      else if (expectedFormat === "png" && (origHeader.hasAlpha || options.background === "transparent")) ffArgs.push("-pix_fmt", "rgba");
      else if (expectedFormat === "webp") ffArgs.push("-lossless", "1");
      ffArgs.push(tmpPath);
      runMediaTool(spawnSyncImpl, "ffmpeg", ffArgs, `center-cropping ${basename(filePath)} to ${options.aspectRatio}`, "image post-processing");
      renameSync(tmpPath, filePath);
    } finally {
      try { if (existsSync(tmpPath)) unlinkSync(tmpPath); } catch { /* ignore */ }
    }
  } else if (needsFormatConvert) {
    const tmpPath = join(dirname(filePath), `.tmp-conv-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}${ext}`);
    try {
      const ffArgs = ["-hide_banner", "-nostdin", "-y", "-i", filePath, "-frames:v", "1"];
      if (expectedFormat === "jpeg") ffArgs.push("-q:v", "2");
      else if (expectedFormat === "png" && (origHeader.hasAlpha || options.background === "transparent")) ffArgs.push("-pix_fmt", "rgba");
      else if (expectedFormat === "webp") ffArgs.push("-lossless", "1");
      ffArgs.push(tmpPath);
      runMediaTool(spawnSyncImpl, "ffmpeg", ffArgs, `converting ${basename(filePath)} to ${expectedFormat}`, "image post-processing");
      renameSync(tmpPath, filePath);
    } finally {
      try { if (existsSync(tmpPath)) unlinkSync(tmpPath); } catch { /* ignore */ }
    }
  }

  const finalHeader = inspectImageFile(filePath);
  if (!finalHeader) {
    throw new ImageValidationError(`final image failed binary header verification: ${filePath}`);
  }
  if (targetRatio) {
    const finalDiff = Math.abs((finalHeader.width / finalHeader.height) - targetRatio.value) / targetRatio.value;
    const pixelFloor = 2 / Math.max(1, Math.min(finalHeader.width, finalHeader.height));
    if (finalDiff > Math.max(ASPECT_RATIO_TOLERANCE, pixelFloor)) {
      throw new ImageValidationError(`final image ${finalHeader.width}x${finalHeader.height} does not match requested --aspect-ratio ${options.aspectRatio}`);
    }
  }
  if (options.background === "transparent" && !finalHeader.hasAlpha) {
    throw new ImageValidationError(`--background transparent output lacks an alpha channel: ${filePath}`);
  }
  return {
    path: filePath,
    format: finalHeader.format,
    width: finalHeader.width,
    height: finalHeader.height,
    hasAlpha: finalHeader.hasAlpha,
    cropped: needsCrop,
    originalPath: needsCrop ? backupPath : null,
    ...(needsCrop ? { originalWidth: origHeader.width, originalHeight: origHeader.height } : {}),
  };
}

function finalizeImageGenerateOutputs(options, { stdoutText, grokEnvelopeBuf, startedAt, spawnSyncImpl, preExistingTargets = null }) {
  const count = options.vendor === "grok" ? (options.count ?? 1) : 1;
  let textToScan = stdoutText ?? "";
  if (options.vendor === "grok" && Buffer.isBuffer(grokEnvelopeBuf) && grokEnvelopeBuf.length > 0) {
    try {
      const parsed = JSON.parse(grokEnvelopeBuf.toString("utf8").trim());
      if (typeof parsed?.text === "string") textToScan = parsed.text;
    } catch { /* ignore */ }
  }
  let targetPaths;
  if (options.imageOut) {
    targetPaths = expandImageOutputPaths(options.imageOut, count);
    const isUnfulfilled = (target) => !existsSync(target) || isStalePreExistingImageTarget(target, preExistingTargets);
    const unfulfilledTargets = targetPaths.filter(isUnfulfilled);
    if (unfulfilledTargets.length > 0) {
      // 에이전트가 내장 도구로 세션 폴더에 이미지를 생성하고 응답에 경로만 출력한 채 복사를 생략한 경우,
      // stale target 자신과 백업 경로는 제외한 신선한 세션 산출물만 회수 복사한다.
      const excludedForRecovery = [
        ...targetPaths,
        ...targetPaths.map((target) => originalImageBackupPath(target)),
      ];
      const recovered = recoverSavedImagePathsFromOutput(textToScan, options, startedAt, excludedForRecovery);
      if (recovered.length >= unfulfilledTargets.length) {
        for (let idx = 0; idx < unfulfilledTargets.length; idx += 1) {
          mkdirSync(dirname(unfulfilledTargets[idx]), { recursive: true });
          copyFileSync(recovered[idx], unfulfilledTargets[idx]);
        }
      }
    }
  } else {
    targetPaths = recoverSavedImagePathsFromOutput(textToScan, options, startedAt);
    if (options.vendor === "grok" && count > 1 && targetPaths.length < count) {
      throw new ImageValidationError(`expected ${count} generated images for --count ${count}, found ${targetPaths.length}`);
    }
  }
  const outputs = [];
  for (const filePath of targetPaths) {
    try {
      if (options.imageOut && isStalePreExistingImageTarget(filePath, preExistingTargets)) {
        throw new ImageValidationError(`expected generated image was not updated (pre-existing stale file): ${filePath}`);
      }
      outputs.push(processSingleGeneratedImage(filePath, options, spawnSyncImpl));
    } catch (error) {
      error.partialOutputs = outputs;
      throw error;
    }
  }
  return {
    aspectRatio: options.aspectRatio ?? null,
    background: options.background ?? null,
    count: options.count ?? 1,
    inputCount: (options.inputs ?? []).length,
    imageOut: options.imageOut ?? null,
    outputs,
  };
}

function initialCodexMediaInspection(options) {
  if (!codexNeedsAppServer(options)) return undefined;
  const hasVideo = (options.inputs ?? []).some((input) => classifyCodexMediaExtension(input) === "video");
  return hasVideo
    ? { mode: "video-keyframes-audio", disclosure: CODEX_VIDEO_DISCLOSURE, keyframesExtracted: 0, audioAttached: false }
    : { mode: "native-audio", disclosure: CODEX_AUDIO_DISCLOSURE, keyframesExtracted: 0, audioAttached: false };
}

// 임시 미디어 추출 폴더 삭제 가드: baseTmpDir 직계 자식이면서 접두사와 .owner 표식이
// 모두 일치하는 실제 디렉터리만 제거하고, 경계 밖 경로는 0개 삭제한 채 즉시 거부한다.
export function cleanupCodexMediaTempRoot(targetDir, baseTmpDir = tmpdir()) {
  if (typeof targetDir !== "string" || !targetDir.trim() || !isAbsolute(targetDir)) {
    return { removed: false, reason: "non-absolute-target" };
  }
  if (targetDir.split(/[\\/]+/).includes("..")) {
    return { removed: false, reason: "traversal-segment" };
  }
  if (typeof baseTmpDir !== "string" || !baseTmpDir.trim() || !isAbsolute(baseTmpDir)) {
    return { removed: false, reason: "invalid-base-tmpdir" };
  }
  const resolvedBase = resolve(baseTmpDir);
  const resolvedTarget = resolve(targetDir);
  const rootPath = parsePath(resolvedTarget).root;
  if (
    samePath(resolvedTarget, rootPath)
    || samePath(resolvedTarget, resolvedBase)
    || samePath(resolvedTarget, resolve(homedir()))
    || samePath(resolvedTarget, resolve(process.cwd()))
  ) {
    return { removed: false, reason: "protected-root" };
  }
  if (!samePath(dirname(resolvedTarget), resolvedBase)) {
    return { removed: false, reason: "outside-base-tmpdir" };
  }
  const folderName = basename(resolvedTarget);
  if (!folderName.startsWith(CODEX_MEDIA_TEMP_PREFIX) || folderName.length <= CODEX_MEDIA_TEMP_PREFIX.length) {
    return { removed: false, reason: "prefix-mismatch" };
  }
  const stat = lstatSync(resolvedTarget, { throwIfNoEntry: false });
  if (!stat) return { removed: false, reason: "missing" };
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    return { removed: false, reason: "not-real-directory" };
  }
  const ownerFile = join(resolvedTarget, ".owner");
  const ownerStat = lstatSync(ownerFile, { throwIfNoEntry: false });
  if (!ownerStat || ownerStat.isSymbolicLink() || !ownerStat.isFile() || ownerStat.size > 256) {
    return { removed: false, reason: "missing-owner" };
  }
  let firstLine = "";
  try { firstLine = readFileSync(ownerFile, "utf8").split(/\r?\n/)[0].trim(); } catch { return { removed: false, reason: "unreadable-owner" }; }
  if (firstLine !== CODEX_MEDIA_OWNER) {
    return { removed: false, reason: "owner-mismatch" };
  }
  rmSync(resolvedTarget, { recursive: true, force: true });
  return { removed: true };
}

function runMediaTool(spawnSyncImpl, tool, args, actionLabel, purposeLabel = "Codex video/transcoded-audio analysis") {
  const result = spawnSyncImpl(tool, args, {
    shell: false,
    windowsHide: true,
    encoding: "utf8",
    timeout: 120_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result?.error) {
    if (result.error.code === "ENOENT") {
      throw new PolicyError("executable_not_found", `executable_not_found: ${tool} is required for ${purposeLabel}`);
    }
    throw new PolicyError("invalid_media", `invalid_media: ${tool} failed during ${actionLabel} (${result.error.code ?? result.error.message})`);
  }
  if (result?.status !== 0) {
    const firstErr = String(result?.stderr ?? "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean).at(-1) ?? `exit ${result?.status}`;
    throw new PolicyError("invalid_media", `invalid_media: ${tool} failed during ${actionLabel} (${firstErr.slice(0, 160)})`);
  }
  return result;
}

function probeMediaStreams(spawnSyncImpl, inputPath) {
  const result = runMediaTool(spawnSyncImpl, "ffprobe", [
    "-v", "error",
    "-show_entries", "stream=codec_type",
    "-show_entries", "format=duration",
    "-of", "json",
    inputPath,
  ], `probing ${basename(inputPath)}`);
  let payload;
  try { payload = JSON.parse(String(result.stdout ?? "{}")); }
  catch { throw new PolicyError("invalid_media", `invalid_media: ffprobe returned invalid JSON for ${basename(inputPath)}`); }
  const streams = Array.isArray(payload?.streams) ? payload.streams : [];
  const hasVideo = streams.some((stream) => stream?.codec_type === "video");
  const hasAudio = streams.some((stream) => stream?.codec_type === "audio");
  const rawDuration = Number(payload?.format?.duration);
  const durationSec = Number.isFinite(rawDuration) && rawDuration > 0 ? rawDuration : 0;
  if (!hasVideo && !hasAudio) {
    throw new PolicyError("invalid_media", `invalid_media: ${basename(inputPath)} contains neither video nor audio streams`);
  }
  return { hasVideo, hasAudio, durationSec };
}

function parseShowinfoTimestamps(stderrText) {
  const times = [];
  const pattern = /pts_time:([0-9]+(?:\.[0-9]+)?)/g;
  let match;
  while ((match = pattern.exec(String(stderrText ?? ""))) !== null) {
    const value = Number(match[1]);
    if (Number.isFinite(value) && value >= 0) times.push(value);
  }
  return times;
}

function listExtractedFrames(dir, prefix) {
  return readdirSync(dir)
    .filter((name) => name.startsWith(prefix) && name.endsWith(".jpg"))
    .sort()
    .map((name) => join(dir, name));
}

function prepareCodexMediaRun(options, deps = {}) {
  const initialInspection = initialCodexMediaInspection(options);
  if (!initialInspection) return options;
  if (options.dryRun) return { ...options, mediaInspection: initialInspection };
  const spawnSyncImpl = deps.spawnSync ?? spawnSync;
  const baseTmpDir = resolve(deps.baseTmpDir ?? tmpdir());
  let mediaTempRoot = null;
  const ensureMediaTempRoot = () => {
    if (!mediaTempRoot) {
      mkdirSync(baseTmpDir, { recursive: true });
      mediaTempRoot = mkdtempSync(join(baseTmpDir, CODEX_MEDIA_TEMP_PREFIX));
      writeFileSync(join(mediaTempRoot, ".owner"), `${CODEX_MEDIA_OWNER}\n`, "utf8");
    }
    return mediaTempRoot;
  };
  try {
    const codexTurnInputs = [];
    const manifestLines = [];
    let totalImages = 0;
    let totalKeyframes = 0;
    let audioAttached = false;
    let sawVideoStream = false;

    for (let index = 0; index < options.inputs.length; index += 1) {
      const inputPath = options.inputs[index];
      const kind = classifyCodexMediaExtension(inputPath);
      const size = statSync(inputPath).size;

      if (kind === "image") {
        if (size <= 0 || size > MAX_CODEX_INLINE_MEDIA_BYTES) {
          throw new PolicyError("invalid_media", `invalid_media: image ${basename(inputPath)} must be between 1B and 20MB`);
        }
        totalImages += 1;
        if (totalImages > MAX_CODEX_MEDIA_IMAGES) {
          throw new PolicyError("invalid_media", `invalid_media: total attached images/keyframes cannot exceed ${MAX_CODEX_MEDIA_IMAGES}`);
        }
        codexTurnInputs.push({ type: "localImage", path: inputPath });
        continue;
      }

      if (kind === "direct-audio" && size <= MAX_CODEX_INLINE_MEDIA_BYTES) {
        if (size <= 0) throw new PolicyError("invalid_media", `invalid_media: audio ${basename(inputPath)} is empty`);
        codexTurnInputs.push({ type: "localAudio", path: inputPath });
        audioAttached = true;
        continue;
      }

      if (kind === "transcode-audio" || (kind === "direct-audio" && size > MAX_CODEX_INLINE_MEDIA_BYTES)) {
        const dir = ensureMediaTempRoot();
        const outAudio = join(dir, `a${index}-audio.mp3`);
        runMediaTool(spawnSyncImpl, "ffmpeg", [
          "-hide_banner", "-nostdin", "-y", "-i", inputPath,
          "-vn", "-ac", "1", "-ar", "24000", "-c:a", "libmp3lame", "-b:a", "64k",
          outAudio,
        ], `transcoding audio ${basename(inputPath)}`);
        const outSize = statSync(outAudio, { throwIfNoEntry: false })?.size ?? 0;
        if (outSize <= 0) throw new PolicyError("invalid_media", `invalid_media: transcoded audio is empty for ${basename(inputPath)}`);
        if (outSize > MAX_CODEX_INLINE_MEDIA_BYTES) {
          throw new PolicyError("invalid_media", `invalid_media: transcoded audio exceeds 20MB limit for ${basename(inputPath)}`);
        }
        codexTurnInputs.push({ type: "localAudio", path: outAudio });
        audioAttached = true;
        continue;
      }

      // kind === "video" (.mp4/.mov/.mkv/.webm/.avi/.m4v)
      const { hasVideo, hasAudio, durationSec } = probeMediaStreams(spawnSyncImpl, inputPath);
      if (!hasVideo && hasAudio) {
        if (inputPath.toLowerCase().endsWith(".webm") && size <= MAX_CODEX_INLINE_MEDIA_BYTES) {
          codexTurnInputs.push({ type: "localAudio", path: inputPath });
        } else {
          const dir = ensureMediaTempRoot();
          const outAudio = join(dir, `a${index}-audio.mp3`);
          runMediaTool(spawnSyncImpl, "ffmpeg", [
            "-hide_banner", "-nostdin", "-y", "-i", inputPath,
            "-vn", "-ac", "1", "-ar", "24000", "-c:a", "libmp3lame", "-b:a", "64k",
            outAudio,
          ], `extracting audio ${basename(inputPath)}`);
          const outSize = statSync(outAudio, { throwIfNoEntry: false })?.size ?? 0;
          if (outSize <= 0 || outSize > MAX_CODEX_INLINE_MEDIA_BYTES) {
            throw new PolicyError("invalid_media", `invalid_media: extracted audio out of bounds for ${basename(inputPath)}`);
          }
          codexTurnInputs.push({ type: "localAudio", path: outAudio });
        }
        audioAttached = true;
        continue;
      }

      sawVideoStream = true;
      const dir = ensureMediaTempRoot();
      const maxFrames = Math.min(MAX_CODEX_VIDEO_KEYFRAMES, MAX_CODEX_MEDIA_IMAGES - totalImages);
      if (maxFrames < 1) {
        throw new PolicyError("invalid_media", `invalid_media: total attached images/keyframes cannot exceed ${MAX_CODEX_MEDIA_IMAGES}`);
      }

      // 1차: 장면 전환 우선 추출 (첫 프레임 + scene > 0.25, 최대 8장)
      const scenePrefix = `v${index}-scene-`;
      const sceneResult = runMediaTool(spawnSyncImpl, "ffmpeg", [
        "-hide_banner", "-nostdin", "-y", "-i", inputPath, "-an",
        "-vf", "select='eq(n\\,0)+gt(scene\\,0.25)',scale='min(1280\\,iw)':-2,showinfo",
        "-fps_mode", "vfr", "-frames:v", String(maxFrames), "-q:v", "3",
        join(dir, `${scenePrefix}%02d.jpg`),
      ], `extracting scene keyframes from ${basename(inputPath)}`);
      let frames = listExtractedFrames(dir, scenePrefix);
      let timestamps = parseShowinfoTimestamps(sceneResult.stderr);

      // 2차: 장면 전환 프레임이 2장 미만인 정적/완만 클립에서만 균등 간격 프레임으로 보충 (최대 8장)
      if (frames.length < 2 && maxFrames >= 2) {
        const uniformPrefix = `v${index}-uniform-`;
        const fps = durationSec > 0 ? Math.min(4, maxFrames / Math.max(durationSec, 0.25)) : 1;
        const uniformResult = runMediaTool(spawnSyncImpl, "ffmpeg", [
          "-hide_banner", "-nostdin", "-y", "-i", inputPath, "-an",
          "-vf", `fps=${fps.toFixed(6)},scale='min(1280\\,iw)':-2,showinfo`,
          "-frames:v", String(maxFrames), "-q:v", "3",
          join(dir, `${uniformPrefix}%02d.jpg`),
        ], `extracting uniform keyframes from ${basename(inputPath)}`);
        const uniformFrames = listExtractedFrames(dir, uniformPrefix);
        if (uniformFrames.length >= frames.length && uniformFrames.length > 0) {
          for (const oldFrame of frames) { try { unlinkSync(oldFrame); } catch { /* ignore */ } }
          frames = uniformFrames;
          timestamps = parseShowinfoTimestamps(uniformResult.stderr);
        } else {
          for (const unused of uniformFrames) { try { unlinkSync(unused); } catch { /* ignore */ } }
        }
      }

      if (frames.length === 0) {
        const singlePath = join(dir, `v${index}-fallback-01.jpg`);
        runMediaTool(spawnSyncImpl, "ffmpeg", [
          "-hide_banner", "-nostdin", "-y", "-i", inputPath, "-an",
          "-vf", "scale='min(1280\\,iw)':-2", "-frames:v", "1", "-q:v", "3",
          singlePath,
        ], `extracting first frame from ${basename(inputPath)}`);
        if (statSync(singlePath, { throwIfNoEntry: false })?.size > 0) {
          frames = [singlePath];
          timestamps = [0];
        }
      }
      if (frames.length === 0) {
        throw new PolicyError("invalid_media", `invalid_media: ffmpeg extracted 0 keyframes from ${basename(inputPath)}`);
      }
      for (const framePath of frames) {
        const frameSize = statSync(framePath, { throwIfNoEntry: false })?.size ?? 0;
        if (frameSize <= 0 || frameSize > MAX_CODEX_INLINE_MEDIA_BYTES) {
          throw new PolicyError("invalid_media", `invalid_media: extracted keyframe size out of bounds for ${basename(inputPath)}`);
        }
        codexTurnInputs.push({ type: "localImage", path: framePath });
      }
      totalImages += frames.length;
      totalKeyframes += frames.length;

      if (hasAudio) {
        const outAudio = join(dir, `v${index}-audio.mp3`);
        runMediaTool(spawnSyncImpl, "ffmpeg", [
          "-hide_banner", "-nostdin", "-y", "-i", inputPath,
          "-vn", "-ac", "1", "-ar", "24000", "-c:a", "libmp3lame", "-b:a", "64k",
          outAudio,
        ], `extracting audio track from ${basename(inputPath)}`);
        const outSize = statSync(outAudio, { throwIfNoEntry: false })?.size ?? 0;
        if (outSize <= 0) throw new PolicyError("invalid_media", `invalid_media: extracted audio track is empty for ${basename(inputPath)}`);
        if (outSize > MAX_CODEX_INLINE_MEDIA_BYTES) {
          throw new PolicyError("invalid_media", `invalid_media: extracted audio track exceeds 20MB limit for ${basename(inputPath)}`);
        }
        codexTurnInputs.push({ type: "localAudio", path: outAudio });
        audioAttached = true;
      }

      const timeLabels = frames.map((_, idx) => Number.isFinite(timestamps[idx]) ? `~${timestamps[idx].toFixed(2)}s` : `#${idx + 1}`).join(", ");
      const durationLabel = durationSec > 0 ? `, duration ${durationSec.toFixed(2)}s` : "";
      const audioLabel = hasAudio ? "extracted audio track attached (mono 24kHz 64kbps MP3)" : "audio: none (silent video)";
      manifestLines.push(`- input #${index + 1} (${basename(inputPath)}${durationLabel}): ${frames.length} keyframe(s) [${timeLabels}], ${audioLabel}`);
    }

    const mediaInspection = sawVideoStream
      ? { mode: "video-keyframes-audio", disclosure: CODEX_VIDEO_DISCLOSURE, keyframesExtracted: totalKeyframes, audioAttached }
      : { mode: "native-audio", disclosure: CODEX_AUDIO_DISCLOSURE, keyframesExtracted: 0, audioAttached };
    const codexMediaManifest = sawVideoStream
      ? `[${CODEX_VIDEO_DISCLOSURE}]\nMedia attachment manifest:\n${manifestLines.join("\n")}`
      : null;

    return {
      ...options,
      mediaInspection,
      codexTurnInputs,
      codexMediaManifest,
      ...(mediaTempRoot ? { codexMediaTempRoot: mediaTempRoot, codexMediaBaseTmpDir: baseTmpDir, [OWNED_CODEX_MEDIA_TEMP_ROOT]: true } : {}),
    };
  } catch (error) {
    if (mediaTempRoot) cleanupCodexMediaTempRoot(mediaTempRoot, baseTmpDir);
    throw error;
  }
}

function detectCodexMediaOmission(text) {
  if (typeof text !== "string" || !text) return null;
  const match = CODEX_MEDIA_OMISSION_RE.exec(text);
  return match ? match[0] : null;
}

// codex app-server --stdio 비대화형 단일 턴 JSON-RPC 클라이언트.
function createCodexAppServerSession({ options, briefText, sendLine, closeStdin, onSessionId, onTurnDone }) {
  let pending = [];
  let pendingBytes = 0;
  let skipping = false;
  let lastServerError = null;
  const finalAnswerTexts = [];
  const allAgentTexts = [];
  const deltaChunks = [];
  const session = {
    threadId: null,
    turnCompleted: false,
    turnStatus: null,
    turnErrorMessage: null,
    omissionWarning: null,
    protocolError: null,
    start,
    push,
    end,
    finalText,
  };

  function sendJson(payload) {
    sendLine(`${JSON.stringify(payload)}\n`);
  }

  function failProtocol(message) {
    if (!session.protocolError) session.protocolError = message;
    closeStdin();
    onTurnDone?.();
  }

  function recordOmissionCandidate(text) {
    if (session.omissionWarning) return;
    const hit = detectCodexMediaOmission(text);
    if (hit) session.omissionWarning = hit;
  }

  function start() {
    sendJson({
      id: 1,
      method: "initialize",
      params: {
        clientInfo: { name: "second-opinion", version: "0.9.30" },
        capabilities: { experimentalApi: false },
      },
    });
  }

  function handleServerRequest(msg) {
    const method = msg.method;
    if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval") {
      sendJson({ id: msg.id, result: { decision: "decline" } });
    } else if (method === "item/tool/requestUserInput") {
      sendJson({ id: msg.id, result: { answers: {} } });
    } else if (method === "execCommandApproval" || method === "applyPatchApproval") {
      sendJson({ id: msg.id, result: { decision: "denied" } });
    } else {
      sendJson({ id: msg.id, error: { code: -32000, message: "headless media dispatch declines interactive server requests" } });
    }
  }

  function extractItemTexts(items) {
    if (!Array.isArray(items)) return [];
    const texts = [];
    for (const item of items) {
      if (item?.type === "agentMessage" && typeof item.text === "string" && item.text.length > 0) {
        texts.push(item.text);
      }
    }
    return texts;
  }

  let turnItemsFallback = [];

  function handleLine(lineBuf) {
    let msg;
    try { msg = JSON.parse(lineBuf.toString("utf8")); }
    catch { return; }
    if (!msg || typeof msg !== "object") return;

    // 양방향 ServerRequest (method + id 모두 존재)
    if (typeof msg.method === "string" && Object.hasOwn(msg, "id") && msg.id !== undefined) {
      handleServerRequest(msg);
      return;
    }

    // 클라이언트 요청(id 1, 2, 3)에 대한 응답
    if (Object.hasOwn(msg, "id") && typeof msg.method !== "string") {
      if (msg.error) {
        failProtocol(`${msg.error.message ?? `rpc error ${msg.error.code ?? ""}`}`.trim());
        return;
      }
      if (msg.id === 1) {
        sendJson({ method: "initialized" });
        const blockDocs = options.hostDocs === "blocked"
          || (Array.isArray(options.hostIsolation?.argv) && options.hostIsolation.argv.includes("project_doc_max_bytes=0"));
        sendJson({
          id: 2,
          method: "thread/start",
          params: {
            cwd: options.cwd,
            ...(options.model ? { model: options.model } : {}),
            ...(blockDocs ? { config: { project_doc_max_bytes: 0 } } : {}),
            ephemeral: false,
          },
        });
        return;
      }
      if (msg.id === 2) {
        const tid = typeof msg.result?.thread?.id === "string" ? msg.result.thread.id.trim() : "";
        if (!tid) {
          failProtocol("thread/start returned no thread.id");
          return;
        }
        session.threadId = tid;
        onSessionId?.(tid);
        const promptText = options.codexMediaManifest
          ? `${options.codexMediaManifest}\n\n${briefText}`
          : briefText;
        sendJson({
          id: 3,
          method: "turn/start",
          params: {
            threadId: tid,
            cwd: options.cwd,
            ...(options.model ? { model: options.model } : {}),
            ...(options.effort ? { effort: options.effort } : {}),
            input: [...(options.codexTurnInputs ?? []), { type: "text", text: promptText }],
          },
        });
        return;
      }
      if (msg.id === 3) return;
    }

    // 서버 알림 (method만 존재)
    if (typeof msg.method !== "string") return;
    const method = msg.method;
    const params = msg.params;

    if (method === "warning" || method === "configWarning" || method === "error") {
      const candidate = typeof params?.message === "string" ? params.message
        : typeof params?.warning === "string" ? params.warning
          : typeof params?.error?.message === "string" ? params.error.message
            : JSON.stringify(params ?? "");
      recordOmissionCandidate(candidate);
    }

    if (method === "error" && params?.willRetry !== true) {
      const errText = params?.error?.message ?? params?.message;
      if (typeof errText === "string" && errText.trim()) lastServerError = errText.trim();
      return;
    }
    if (method === "item/agentMessage/delta") {
      if (typeof params?.delta === "string") deltaChunks.push(params.delta);
      return;
    }
    if (method === "item/completed") {
      const item = params?.item;
      if (item?.type === "agentMessage" && typeof item.text === "string" && item.text.length > 0) {
        allAgentTexts.push(item.text);
        if (item.phase === "final_answer") finalAnswerTexts.push(item.text);
      }
      return;
    }
    if (method === "turn/completed") {
      session.turnCompleted = true;
      session.turnStatus = typeof params?.turn?.status === "string" ? params.turn.status : "completed";
      const turnErr = params?.turn?.error?.message;
      if (typeof turnErr === "string" && turnErr.trim()) {
        recordOmissionCandidate(turnErr);
        session.turnErrorMessage = turnErr.trim();
      } else {
        session.turnErrorMessage = lastServerError;
      }
      turnItemsFallback = extractItemTexts(params?.turn?.items);
      closeStdin();
      onTurnDone?.();
    }
  }

  function push(chunk) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    let offset = 0;
    while (offset < buf.length) {
      const newline = buf.indexOf(0x0a, offset);
      const endIndex = newline === -1 ? buf.length : newline;
      const slice = buf.subarray(offset, endIndex);
      if (!skipping) {
        if (pendingBytes + slice.length > MAX_VENDOR_USAGE_BYTES) {
          pending = [];
          pendingBytes = 0;
          skipping = true;
          session.protocolError ??= "app-server JSON-RPC line exceeded size limit";
        } else if (slice.length > 0) {
          pending.push(slice);
          pendingBytes += slice.length;
        }
      }
      if (newline === -1) break;
      if (skipping) skipping = false;
      else {
        const line = pending.length === 1 ? pending[0] : Buffer.concat(pending, pendingBytes);
        pending = [];
        pendingBytes = 0;
        handleLine(line);
      }
      offset = newline + 1;
    }
  }

  function end() {
    if (!skipping && pendingBytes > 0) {
      const line = pending.length === 1 ? pending[0] : Buffer.concat(pending, pendingBytes);
      pending = [];
      pendingBytes = 0;
      handleLine(line);
    }
  }

  function finalText() {
    if (finalAnswerTexts.length > 0) return finalAnswerTexts.join("\n\n");
    if (allAgentTexts.length > 0) return allAgentTexts.join("\n\n");
    if (turnItemsFallback.length > 0) return turnItemsFallback.join("\n\n");
    return deltaChunks.join("");
  }

  return session;
}

function prepareVendorRun(options, deps = {}) {
  if (codexNeedsAppServer(options)) return prepareCodexMediaRun(options, deps);
  if (options.vendor === "grok" && hasImageGenerateControls(options) && !options.dryRun && !options.grokPromptFile) {
    const baseTmpDir = resolve(deps.baseTmpDir ?? tmpdir());
    mkdirSync(baseTmpDir, { recursive: true });
    const grokPromptTempRoot = mkdtempSync(join(baseTmpDir, "second-opinion-grok-prompt-"));
    const grokPromptFile = join(grokPromptTempRoot, "prompt.md");
    const composed = composeVendorInput(options, readFileSync(options.brief));
    writeFileSync(grokPromptFile, composed);
    return { ...options, grokPromptTempRoot, grokPromptFile, [OWNED_GROK_PROMPT_TEMP_ROOT]: true };
  }
  if (options.vendor !== "devin" || options.devinTranscript) return options;
  const devinTempRoot = mkdtempSync(join(tmpdir(), "second-opinion-devin-"));
  return { ...options, devinTempRoot, devinTranscript: join(devinTempRoot, "conversation.json"), [OWNED_DEVIN_TEMP_ROOT]: true };
}

function memoryWriterForSeq() {
  return { write: () => true };
}

function cleanupVendorRun(options) {
  if (options?.[OWNED_CODEX_MEDIA_TEMP_ROOT] && options.codexMediaTempRoot) {
    try { cleanupCodexMediaTempRoot(options.codexMediaTempRoot, options.codexMediaBaseTmpDir ?? tmpdir()); } catch { /* best effort */ }
  }
  if (options?.[OWNED_GROK_PROMPT_TEMP_ROOT] && options.grokPromptTempRoot) {
    try { rmSync(options.grokPromptTempRoot, { recursive: true, force: true }); } catch { /* best effort */ }
  }
  if (!options?.[OWNED_DEVIN_TEMP_ROOT] || !options.devinTempRoot) return;
  try { rmSync(options.devinTempRoot, { recursive: true, force: true }); } catch { /* best effort */ }
}

const WORKTREE_CHANGED_EXIT = 5;
const WORKTREE_FAILED_EXIT = 6;
// A claude call that asked for bypassPermissions ended with a different permission
// mode, or with none reported. It outranks 5 and 6 and never replaces a failure.
const PERMISSION_MODE_EXIT = 7;
const PERMISSION_MODE_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;

// Reads the stream-json stdout of a claude call that requested bypassPermissions.
// It keeps two things only: the permission mode the child's start event reports
// and the final result line. Every other event may carry account and path details,
// so it is held only until its line ends (a line over the size limit is dropped
// unparsed), parsed, and dropped; it is never kept afterwards or forwarded.
function createClaudeStreamReader() {
  let pending = [];
  let pendingBytes = 0;
  let skipping = false;
  let initSeen = false;
  const reader = { permissionMode: null, resultLine: null, resultTooLarge: false, push, end };
  const handle = (line) => {
    let event;
    try { event = JSON.parse(line.toString("utf8")); } catch { return; }
    if (event?.type === "result") reader.resultLine = line;
    else if (event?.type === "system" && event.subtype === "init" && !initSeen) {
      initSeen = true;
      if (typeof event.permissionMode === "string" && PERMISSION_MODE_NAME.test(event.permissionMode)) reader.permissionMode = event.permissionMode;
    }
  };
  const endLine = () => {
    if (skipping) skipping = false;
    else if (pendingBytes > 0) handle(Buffer.concat(pending));
    pending = [];
    pendingBytes = 0;
  };
  function push(chunk) {
    let start = 0;
    for (;;) {
      const newline = chunk.indexOf(0x0a, start);
      const stop = newline === -1 ? chunk.length : newline;
      if (!skipping) {
        pending.push(chunk.subarray(start, stop));
        pendingBytes += stop - start;
        if (pendingBytes > MAX_VENDOR_USAGE_BYTES) {
          // A line this large cannot be held. It matters if it is the result, or the first init event (the
          // permission mode then reads as not reported unless a later init event carries it).
          if (Buffer.concat(pending).subarray(0, 64).includes('"type":"result"')) reader.resultTooLarge = true;
          pending = [];
          pendingBytes = 0;
          skipping = true;
        }
      }
      if (newline === -1) return;
      endLine();
      start = newline + 1;
    }
  }
  function end() { endLine(); }
  return reader;
}

// Null when the child reported the requested mode. Otherwise the record that goes
// to stderr and both receipts. "Not reported" only counts when the call otherwise
// succeeded: a call that failed anyway keeps its own failure and says nothing new.
function permissionModeNotice(reader, code) {
  if (reader.permissionMode === CLAUDE_BYPASS_MODE) return null;
  if (reader.permissionMode) return { requested: CLAUDE_BYPASS_MODE, actual: reader.permissionMode, status: "different" };
  return code === 0 ? { requested: CLAUDE_BYPASS_MODE, actual: null, status: "unconfirmed" } : null;
}

// agy ends a headless turn without output when it auto-denies a tool it cannot
// ask about — agy 1.3.1 does this for a read outside --cwd. In 1.3.1 the
// structured `denied_actions` appears only under --output-format json, which would
// change every AGY stdout contract, so the stderr sentence is the signal. The
// exact sentence yields the tool name; one containing "auto-denied" or "denied permission" still counts as a denial
// rather than falling back to a plain empty output. agy 1.3.1's message does not
// name the target.
const AGY_DENIAL_SENTENCE = /a tool required the "([a-z][a-z0-9_]{0,63})" permission that headless mode cannot prompt for/;
const AGY_DENIAL_WORDING = /auto-denied|denied permission/i;
export function agyHeadlessDenial(stderrText) {
  if (typeof stderrText !== "string" || !stderrText) return null;
  const exact = AGY_DENIAL_SENTENCE.exec(stderrText);
  if (exact) return { tool: exact[1], source: "agy-stderr" };
  return AGY_DENIAL_WORDING.test(stderrText) ? { tool: null, source: "agy-stderr" } : null;
}
const AGY_STDERR_TAIL_BYTES = 16 * 1024;
// Keeps only the last AGY_STDERR_TAIL_BYTES in an allocation of its own: a
// subarray of a larger concat would pin that whole backing buffer, and
// Buffer.from/concat may land in the shared pool (64KB on Node 24).
export function appendStderrTail(tail, chunk) {
  const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
  const fromData = Math.min(data.length, AGY_STDERR_TAIL_BYTES);
  const fromTail = Math.min(tail.length, AGY_STDERR_TAIL_BYTES - fromData);
  const kept = Buffer.allocUnsafeSlow(fromTail + fromData);
  tail.copy(kept, 0, tail.length - fromTail);
  data.copy(kept, fromTail, data.length - fromData);
  return kept;
}
const WORKTREE_PRESERVATION_LOG = "worktree-preservations.jsonl";
function gitObservation(cwd, args, { optional = false } = {}) {
  const result = spawnSync("git", args, { cwd, encoding: "buffer", shell: false, windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  if (result.error) throw new Error(`git ${args[0]}: ${result.error.message}`);
  if (result.status !== 0 && !optional) throw new Error(`git ${args[0]}: ${result.stderr?.toString("utf8").trim() ?? result.status}`);
  if (result.status !== 0 && args[1] === "--show-toplevel" && !/not a git repository/i.test(result.stderr?.toString("utf8") ?? "")) {
    throw new Error(`git ${args[0]}: ${result.stderr?.toString("utf8").trim() ?? result.status}`);
  }
  return result.status === 0 ? result.stdout : null;
}
function observationError(error) {
  return { status: "failed", reason: String(error?.message ?? error).replace(/[\r\n]+/g, " ") };
}
function retainObservationFailure(error, snapshots) {
  return { ...observationError(error), ...(snapshots ? { preservationRoot: snapshots } : {}) };
}
function appendWorktreePreservationLog(options, observation) {
  const snapshots = observation?.status === "changed"
    ? observation.paths.filter((row) => row.beforePath).map((row) => row.beforePath)
    : observation?.status === "failed" && observation.preservationRoot
      ? [observation.preservationRoot]
      : [];
  if (!snapshots.length) return observation;
  const logPath = join(homedir(), ".second-opinion", WORKTREE_PRESERVATION_LOG);
  try {
    mkdirSync(dirname(logPath), { recursive: true });
    appendFileSync(logPath, `${JSON.stringify({ ts: new Date().toISOString(), cwd: options.cwd, status: observation.status, snapshots })}\n`);
    return { ...observation, preservationLog: logPath };
  } catch (error) {
    return { ...observation, preservationLogError: String(error?.message ?? error).replace(/[\r\n]+/g, " ") };
  }
}
function worktreeBytes(root, name) {
  const path = resolve(root, name);
  try {
    const stat = lstatSync(path);
    if (stat.isFile()) return readFileSync(path);
    if (stat.isSymbolicLink()) return Buffer.from(readlinkSync(path));
    // A directory has no file bytes to preserve: it is a nested repository or
    // submodule boundary, or a path that used to be a file.
    if (stat.isDirectory()) return null;
    throw new Error(`unsupported worktree entry: ${name}`);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}
function observationPathKey(name) {
  return process.platform === "win32" ? name.toLowerCase() : name;
}
function worktreeState(root, snapshots = null, excluded = () => false) {
  const status = new Map();
  for (const line of gitObservation(root, ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"])
    .toString("utf8").split("\0").filter(Boolean)) {
    const name = line.slice(3);
    if (!excluded(name) && !name.endsWith("/")) status.set(name, line.slice(0, 2));
  }
  const index = new Map();
  for (const line of gitObservation(root, ["ls-files", "-s", "-z"]).toString("utf8").split("\0").filter(Boolean)) {
    const separator = line.indexOf("\t");
    const name = line.slice(separator + 1);
    if (!excluded(name)) {
      // A conflicted path has multiple index stages. Preserve all of them so a
      // change to an earlier stage cannot disappear behind the last stage.
      const entry = line.slice(0, separator);
      index.set(name, index.has(name) ? `${index.get(name)}\0${entry}` : entry);
    }
  }
  // Git can report a submodule's dirty interior as a status row. Its contents
  // belong to another repository; only a changed gitlink in the index counts.
  for (const name of status.keys()) {
    const path = resolve(root, name);
    try {
      if (lstatSync(path).isDirectory() || index.get(name)?.startsWith("160000 ")) status.delete(name);
    } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  const files = new Map();
  if (snapshots) for (const name of new Set([...status.keys(), ...index.keys()])) {
    const indexEntry = index.get(name);
    if (!status.has(name) && indexEntry && !indexEntry.startsWith("160000 ")) {
      // A clean tracked file can be rebuilt from its committed blob on demand.
      // Do not copy thousands of unchanged files before the child starts.
      const bytes = worktreeBytes(root, name);
      files.set(name, bytes ? { blob: indexEntry.split(" ")[1], sha256: createHash("sha256").update(bytes).digest("hex") } : null);
      continue;
    }
    if (indexEntry?.startsWith("160000 ")) continue;
    const bytes = worktreeBytes(root, name);
    if (!bytes) { files.set(name, null); continue; }
    const snapshot = join(snapshots, `${files.size}.bin`);
    writeFileSync(snapshot, bytes);
    files.set(name, { sha256: createHash("sha256").update(bytes).digest("hex"), snapshot });
  }
  return {
    files, index, status,
    head: gitObservation(root, ["rev-parse", "HEAD"], { optional: true })?.toString("utf8").trim() ?? null,
    branch: gitObservation(root, ["symbolic-ref", "--quiet", "--short", "HEAD"], { optional: true })?.toString("utf8").trim() ?? null,
  };
}
function startWorktreeObservation(options, receiptSinks) {
  if (options.dryRun || !["plan", "review"].includes(options.mode)) return null;
  let snapshots;
  try {
    const rootBuffer = gitObservation(options.cwd, ["rev-parse", "--show-toplevel"], { optional: true });
    if (!rootBuffer) return { result: { status: "unavailable" } };
    const root = rootBuffer.toString("utf8").trim();
    const sinkPaths = [options.out, options.err, receiptSinks?.receipt, receiptSinks?.portableReceipt].filter(Boolean);
    const excludedNames = new Set();
    const excludedIdentities = new Set();
    for (const path of sinkPaths) {
      const absolute = resolve(path);
      // Resolve the nearest existing parent too: a not-yet-created output can
      // still be reached through an existing junction or symlink directory.
      let ancestor = absolute;
      while (true) {
        try {
          const canonical = resolve(realpathSync(ancestor), relative(ancestor, absolute));
          for (const candidate of [absolute, canonical]) {
            const name = relative(root, candidate);
            if (name && !name.startsWith("..") && !isAbsolute(name)) excludedNames.add(observationPathKey(name.replaceAll("\\", "/")));
          }
          break;
        } catch (error) {
          if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
          const parent = dirname(ancestor);
          if (parent === ancestor) throw error;
          ancestor = parent;
        }
      }
      try {
        const info = statSync(absolute);
        excludedIdentities.add(`${info.dev}:${info.ino}`);
      } catch (error) { if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error; }
    }
    const excluded = (name) => {
      if (excludedNames.has(observationPathKey(name))) return true;
      if (!excludedIdentities.size) return false;
      try {
        const info = statSync(resolve(root, name));
        return excludedIdentities.has(`${info.dev}:${info.ino}`);
      } catch (error) {
        if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
        throw error;
      }
    };
    snapshots = mkdtempSync(join(tmpdir(), "second-opinion-worktree-"));
    return { root, snapshots, excluded, before: worktreeState(root, snapshots, excluded) };
  } catch (error) {
    return { result: retainObservationFailure(error, snapshots) };
  }
}
function finishWorktreeObservation(observation) {
  if (!observation) return null;
  if (observation.result) return observation.result;
  const { root, snapshots, excluded, before } = observation;
  try {
    const after = worktreeState(root, null, excluded);
    const paths = [];
    const candidates = new Set([...before.files.keys(), ...before.status.keys(), ...after.status.keys()]);
    for (const name of new Set([...before.index.keys(), ...after.index.keys()])) {
      if (before.index.get(name) !== after.index.get(name)) candidates.add(name);
    }
    if (before.head !== after.head && after.head) {
      const delta = before.head
        ? gitObservation(root, ["diff", "--name-only", "--no-renames", "-z", before.head, after.head, "--"])
        : gitObservation(root, ["ls-tree", "-r", "--name-only", "-z", after.head]);
      for (const name of delta.toString("utf8").split("\0").filter(Boolean)) if (!excluded(name)) candidates.add(name);
    }
    for (const name of candidates) {
      let previous = before.files.get(name) ?? null;
      const currentBytes = worktreeBytes(root, name);
      const current = currentBytes ? { sha256: createHash("sha256").update(currentBytes).digest("hex") } : null;
      const kinds = [];
      if (!previous && current) kinds.push("created");
      else if (previous && !current) kinds.push("deleted");
      else if (previous && current && previous.sha256 !== current.sha256) kinds.push("modified");
      if (before.index.get(name) !== after.index.get(name)) kinds.push("staged");
      if (previous?.blob && kinds.some((kind) => kind === "modified" || kind === "deleted")) {
        // Preservation is reconstructed from the initial committed blob; Git's
        // filters may differ from the original working-tree bytes. Never use
        // the reconstruction as the before-content comparison hash.
        const bytes = gitObservation(root, ["cat-file", "--filters", `--path=${name}`, previous.blob]);
        previous.snapshot = join(snapshots, `commit-${createHash("sha256").update(name).digest("hex")}.bin`);
        writeFileSync(previous.snapshot, bytes);
      }
      if (kinds.length) paths.push({ path: name, kinds, ...(previous?.snapshot && kinds.some((kind) => kind === "modified" || kind === "deleted") ? { beforePath: previous.snapshot } : {}) });
    }
    const changed = paths.length || before.head !== after.head || before.branch !== after.branch;
    const retained = new Set(paths.map((row) => row.beforePath).filter(Boolean));
    if (!retained.size) rmSync(snapshots, { recursive: true, force: true });
    else for (const file of before.files.values()) if (file?.snapshot && !retained.has(file.snapshot)) unlinkSync(file.snapshot);
    return changed ? {
      status: "changed", paths,
      head: before.head === after.head ? null : { before: before.head, after: after.head },
      branch: before.branch === after.branch ? null : { before: before.branch, after: after.branch },
    } : { status: "unchanged" };
  } catch (error) {
    return retainObservationFailure(error, snapshots);
  }
}

export async function run(options, deps = { spawn }) {
  const env = deps.env ?? process.env;
  const resolvedReceiptSinks = deps.receiptSinks ?? resolveReceiptSinks(env, deps.receiptConfigPath);
  const modelRequested = options.modelRequested ?? options.model;
  options = {
    ...options,
    vendor: normalizeVendor(options.vendor),
    mode: options.mode ?? "default",
    modelRequested,
    model: normalizeVendor(options.vendor) === "codex" ? resolveCodexModelAlias(options.model, env) : options.model,
    brief: absoluteFrom(process.cwd(), options.brief),
    inputs: (options.inputs ?? []).map((input) => absoluteFrom(process.cwd(), input)),
    expectOutputFile: options.expectOutputFile ? absoluteFrom(process.cwd(), options.expectOutputFile) : undefined,
    out: options.out ? absoluteFrom(process.cwd(), options.out) : undefined,
    err: options.err ? absoluteFrom(process.cwd(), options.err) : undefined,
    imageOut: options.imageOut ? absoluteFrom(process.cwd(), options.imageOut) : undefined,
  };
  const spawnImpl = deps.spawn;
  const parentStdout = deps.stdout ?? process.stdout;
  const parentStderr = deps.stderr ?? process.stderr;
  const receiptWriters = deps.receiptWriters;
  const internalReceipt = deps.internalReceiptPath ? absoluteFrom(process.cwd(), deps.internalReceiptPath) : undefined;
  const onStdoutChunk = deps.onStdoutChunk;
  const startedAt = Date.now();
  let vendorObservation = null;
  if ((options.expectOutputs !== undefined && !Array.isArray(options.expectOutputs))
    || (options.expectOutput !== undefined && (!Array.isArray(options.expectOutputs) || options.expectOutput !== options.expectOutputs[0]))) {
    parentStderr.write("dispatch validation error: run() accepts expectOutputs; expectOutput must match its first token\n");
    return 2;
  }
  if (options.expectedTotal !== undefined && options.expectedTotal !== null) {
    const declared = options.expectedTotal;
    const registered = Array.isArray(options.expectOutputs) ? options.expectOutputs.length : 0;
    // parseCli enforces this contract; run() is a separate entry point, and an
    // unchecked value here either reads as full registration (registered 0, so
    // `declared > outputChecks?.length` is false) or throws inside the portable
    // emitter, where the catch drops the entire row.
    const reason = !Number.isInteger(declared) || declared < 1 || declared > MAX_EXPECT_TOTAL
      ? `must be an integer from 1 to ${MAX_EXPECT_TOTAL}`
      : registered === 0
        ? "requires at least one expectOutputs token"
        : declared < registered
          ? "must be at least the number of expectOutputs tokens"
          : null;
    if (reason) {
      parentStderr.write(`dispatch validation error: run() expectedTotal ${reason}\n`);
      return 2;
    }
  }
  const expectedOutputTokens = options.expectOutputs ?? [];
  const initialMediaInspection = initialCodexMediaInspection(options);
  options = {
    ...options,
    ...(initialMediaInspection ? { mediaInspection: options.mediaInspection ?? initialMediaInspection } : {}),
    outputChecks: expectedOutputTokens.length
      ? expectedOutputTokens.map((token) => ({ token, status: "missing" }))
      : null,
  };
  let outputCheckStatus = expectedOutputTokens.length ? "not-evaluated" : "not-requested";
  const conflicts = outputConflicts(options);
  if (conflicts.brief) {
    parentStderr.write("dispatch validation error: --out/--err/--image-out must not equal --brief\n");
    return 2;
  }
  if (conflicts.input) {
    parentStderr.write("dispatch validation error: --out/--err/--image-out must not equal --input\n");
    return 2;
  }
  if (conflicts.expectOutputFile) {
    parentStderr.write("dispatch validation error: --out/--err/--image-out must not equal --expect-output-file\n");
    return 2;
  }
  if (conflicts.outAndErr) {
    parentStderr.write("dispatch validation error: --out and --err must not refer to the same file\n");
    return 2;
  }
  if (conflicts.imageOutConflict) {
    parentStderr.write("dispatch validation error: --image-out must not refer to the same file as --out or --err\n");
    return 2;
  }
  if (receiptConflicts(options, env, resolvedReceiptSinks)) {
    parentStderr.write("dispatch validation error: --out/--err/--image-out must not equal SECOND_OPINION_RECEIPT\n");
    return 2;
  }
  const portableError = portableConfigError(options, env, resolvedReceiptSinks);
  if (portableError) {
    parentStderr.write(`dispatch validation error: ${portableError}\n`);
    return 2;
  }
  if (options.vendor === "claude" && (!options.model || !options.effort || !options.out || !options.err)) {
    parentStderr.write("dispatch validation error: Claude requires model, effort, out, and err\n");
    writeDispatchReceipts(parentStderr, options, 2, startedAt, false, outputCheckStatus, env, undefined, receiptWriters, internalReceipt, resolvedReceiptSinks);
    return 2;
  }
  if (options.vendor === "grok" && (!options.model || !options.out || !options.err)) {
    parentStderr.write("dispatch validation error: Grok requires model, out, and err\n");
    writeDispatchReceipts(parentStderr, options, 2, startedAt, false, outputCheckStatus, env, undefined, receiptWriters, internalReceipt, resolvedReceiptSinks);
    return 2;
  }
  const isGitRepo = options.isGitRepo ?? isGitRepository(options.cwd);
  let invocation;
  try {
    validateImageGenerateOptions(options);
    if (options.vendor === "codex" && isAnalyzeOperation(options.operation)) {
      validateCodexAnalyzeInputs(options, deps);
    }
    if (options.operation === "image-generate" && options.imageOut && !options.dryRun) {
      mkdirSync(dirname(options.imageOut), { recursive: true });
    }
    options = prepareVendorRun(options, deps);
    invocation = buildVendorInvocation({ ...options, isGitRepo });
  }
  catch (error) {
    const code = (error instanceof PolicyError || error instanceof CliError) ? 2 : 3;
    const detail = error.message ?? "vendor mode resolution failed";
    parentStderr.write(`dispatch validation error: ${detail}\n`);
    writeDispatchReceipts(parentStderr, options, code, startedAt, false, outputCheckStatus, env, undefined, receiptWriters, internalReceipt, resolvedReceiptSinks);
    cleanupVendorRun(options);
    return code;
  }
  const { argv, hostIsolation } = invocation;
  options = {
    ...options,
    hostIsolation,
    receiptArgv: redactArgv(argv, env),
    receiptExecutable: executableName(options.vendor),
    receiptModelRequested: redactNullable(options.modelRequested ?? options.model, env),
    receiptModel: redactNullable(options.model, env),
    receiptEffort: redactNullable(options.effort, env),
  };
  if (options.dryRun) {
    parentStdout.write(`${JSON.stringify({ vendor: options.vendor, operation: options.operation, requestedMode: options.mode, effectiveMode: effectiveVendorMode(options), inputProfile: effectiveInputProfile(options), modelRequested: options.receiptModelRequested, model: options.receiptModel, executable: options.receiptExecutable, argv: options.receiptArgv, stdinMode: "brief-file", cwd: options.cwd })}\n`);
    writeDispatchReceipts(parentStderr, options, 0, startedAt, false, outputCheckStatus, env, undefined, receiptWriters, internalReceipt, resolvedReceiptSinks);
    cleanupVendorRun(options);
    return 0;
  }
  // Codex와 AGY는 내장 도구 1회 호출이 1장 고정이므로 --count 2..4 요청을 순차 반복 호출(1..N)로 수행한다.
  if ((options.vendor === "codex" || options.vendor === "agy") && options.operation === "image-generate" && (options.count ?? 1) > 1 && !options._sequentialIteration) {
    cleanupVendorRun(options);
    const total = options.count;
    const targets = options.imageOut ? expandImageOutputPaths(options.imageOut, total) : Array(total).fill(undefined);
    const seqTempRoot = mkdtempSync(join(resolve(deps.baseTmpDir ?? tmpdir()), "second-opinion-img-seq-"));
    const sharedDeadlineMs = options.timeoutDeadlineMs ?? (startedAt + (options.timeout * 1000));
    const collectedOutputs = [];
    const stdoutParts = [];
    let executedAttempts = 0;
    let totalPromptBytes = 0;
    let finalExit = 0;
    try {
      if (options.out) { mkdirSync(dirname(options.out), { recursive: true }); writeFileSync(options.out, ""); }
      if (options.err) { mkdirSync(dirname(options.err), { recursive: true }); writeFileSync(options.err, ""); }
      for (let idx = 0; idx < total; idx += 1) {
        const iterOut = join(seqTempRoot, `iter-${idx + 1}.out`);
        const iterErr = join(seqTempRoot, `iter-${idx + 1}.err`);
        let iterRecord = null;
        const iterCode = await run({
          ...options,
          _sequentialIteration: true,
          count: 1,
          imageOut: targets[idx],
          excludeRecoveredPaths: collectedOutputs.map((output) => output.path),
          imageSequenceIndex: idx + 1,
          imageSequenceTotal: total,
          out: iterOut,
          err: iterErr,
          expectOutput: undefined,
          expectOutputs: undefined,
          expectedTotal: null,
          timeoutDeadlineMs: sharedDeadlineMs,
        }, {
          ...deps,
          stdout: memoryWriterForSeq(),
          stderr: parentStderr,
          internalReceiptPath: undefined,
          receiptSinks: { receipt: undefined, portableReceipt: undefined },
          receiptWriters: {
            raw: (_s, resolvedOpts, _e, _st, iterInvoked) => { iterRecord = { resolvedOpts, iterInvoked }; },
            portable: () => {},
          },
        });
        if (iterRecord?.iterInvoked) executedAttempts += 1;
        if (Number.isFinite(iterRecord?.resolvedOpts?.promptBytes)) totalPromptBytes += iterRecord.resolvedOpts.promptBytes;
        if (existsSync(iterOut)) {
          const outBuf = readFileSync(iterOut);
          if (outBuf.length > 0) {
            stdoutParts.push(outBuf);
            if (options.out) appendFileSync(options.out, outBuf);
            else parentStdout.write(outBuf);
          }
        }
        if (existsSync(iterErr)) {
          const errBuf = readFileSync(iterErr);
          if (errBuf.length > 0 && options.err) appendFileSync(options.err, errBuf);
        }
        if (Array.isArray(iterRecord?.resolvedOpts?.imageGenerate?.outputs)) {
          collectedOutputs.push(...iterRecord.resolvedOpts.imageGenerate.outputs);
        }
        if (iterCode !== 0) {
          finalExit = iterCode;
          break;
        }
      }
    } finally {
      try { rmSync(seqTempRoot, { recursive: true, force: true }); } catch { /* best effort */ }
    }
    const combinedStdout = Buffer.concat(stdoutParts);
    if (expectedOutputTokens.length > 0) {
      const matchedFlags = expectedOutputTokens.map((token) => combinedStdout.includes(Buffer.from(token, "ascii")));
      options.outputChecks = expectedOutputTokens.map((token, index) => ({ token, status: matchedFlags[index] ? "matched" : "missing" }));
      if (finalExit === 0) {
        const missing = expectedOutputTokens.filter((_, index) => !matchedFlags[index]);
        outputCheckStatus = missing.length ? "missing" : "matched";
        if (missing.length) {
          parentStderr.write(`dispatch output check failed: missing token${missing.length === 1 ? "" : "s"}: ${missing.join(", ")}\n`);
          finalExit = 4;
        }
      }
    }
    const anyInvoked = executedAttempts > 0;
    const seqOptions = {
      ...options,
      promptBytes: anyInvoked ? totalPromptBytes : 0,
      cliAttempts: anyInvoked ? executedAttempts : 0,
      cliAttemptWaitsMs: Array(anyInvoked ? executedAttempts : 0).fill(0),
      cliSuccessfulAttempt: anyInvoked && finalExit === 0 ? executedAttempts : null,
      imageGenerate: {
        aspectRatio: options.aspectRatio ?? null,
        background: options.background ?? null,
        count: total,
        inputCount: (options.inputs ?? []).length,
        imageOut: options.imageOut ?? null,
        outputs: collectedOutputs,
      },
    };
    writeDispatchReceipts(parentStderr, seqOptions, finalExit === 124 ? "timeout" : finalExit, startedAt, anyInvoked, outputCheckStatus, env, null, receiptWriters, internalReceipt, resolvedReceiptSinks);
    return finalExit;
  }
  let brief;
  try { brief = composeVendorInput(options, readFileSync(options.brief)); }
  catch (error) {
    parentStderr.write(`dispatch internal error: unable to read brief (${error.code ?? "read_failed"})\n`);
    writeDispatchReceipts(parentStderr, options, 3, startedAt, false, outputCheckStatus, env, undefined, receiptWriters, internalReceipt, resolvedReceiptSinks);
    cleanupVendorRun(options);
    return 3;
  }
  options = { ...options, promptBytes: brief.byteLength };
  let executable;
  try { executable = spawnImpl === spawn ? resolveExecutable(options.vendor) : executableName(options.vendor); }
  catch (error) {
    const code = error instanceof PolicyError ? 2 : 3;
    parentStderr.write(`${error.message ?? "dispatch executable resolution failed"}\n`);
    writeDispatchReceipts(parentStderr, options, code, startedAt, false, outputCheckStatus, env, undefined, receiptWriters, internalReceipt, resolvedReceiptSinks);
    cleanupVendorRun(options);
    return code;
  }
  options = { ...options, receiptExecutable: redactEvidenceValue(executable, env) };
  let stdoutStream;
  let stderrStream;
  const preExistingImageTargets = options.operation === "image-generate" && options.imageOut
    ? snapshotImageTargetState(expandImageOutputPaths(options.imageOut, options.vendor === "grok" ? (options.count ?? 1) : 1))
    : null;
  const worktreeObservation = startWorktreeObservation(options, resolvedReceiptSinks);
  try {
    stdoutStream = options.out ? openOutput(options.out) : null;
    stderrStream = options.err ? openOutput(options.err) : null;
  } catch (error) {
    stdoutStream?.destroy();
    stderrStream?.destroy();
    if (worktreeObservation) options.worktreeObservation = appendWorktreePreservationLog(
      options, worktreeObservation.result ?? retainObservationFailure(error, worktreeObservation.snapshots),
    );
    parentStderr.write(`dispatch internal error: unable to open output file (${error.code ?? "open_failed"})\n`);
    writeDispatchReceipts(parentStderr, options, 3, startedAt, false, outputCheckStatus, env, undefined, receiptWriters, internalReceipt, resolvedReceiptSinks);
    cleanupVendorRun(options);
    return 3;
  }
  return await new Promise((resolveRun) => {
    let settled = false;
    let timedOut = false;
    let invoked = false;
    let child;
    let timer, silenceTimer, escalateTimer, reapTimer, appServerCloseTimer;
    let timeoutDeadlineMs = null;
    let silenceDeadlineMs = null;
    const validateExplicitOutput = options.mode !== "default";
    const jsonStdoutVendor = options.vendor === "claude" || options.vendor === "grok";
    const codexAppServerMode = codexNeedsAppServer(options);
    const captureImageGenStdout = options.operation === "image-generate";
    const captureStdout = Boolean(stdoutStream || expectedOutputTokens.length || jsonStdoutVendor || validateExplicitOutput || codexAppServerMode || captureImageGenStdout);
    const imageGenStdoutChunks = [];
    let imageGenStdoutBytes = 0;
    // A claude call that asked for bypassPermissions writes an event stream. The
    // reader keeps the start event's permission mode and the result line; the rest
    // of this function sees that result line as the child's whole stdout.
    const claudeStream = options.vendor === "claude" && claudeRequestsBypass(argv) ? createClaudeStreamReader() : null;
    let streamSettled = false;
    let codexStreamSettled = false;
    let appServerForcedClose = false;
    let sessionIdLogged = false;
    let outputBytes = 0;
    let agyStderrTail = Buffer.alloc(0);
    let codexStderrTail = Buffer.alloc(0);
    const claudeOutputChunks = [];
    let claudeOutputBytes = 0;
    let claudeOutputTooLarge = false;
    const codexSession = codexAppServerMode
      ? createCodexAppServerSession({
        options,
        briefText: brief.toString("utf8"),
        sendLine: (line) => {
          try { if (child?.stdin && !child.stdin.destroyed && child.stdin.writable) child.stdin.write(line); }
          catch (error) { streamError(error); }
        },
        closeStdin: () => {
          try { child?.stdin?.end(); } catch { /* already closed */ }
        },
        onSessionId: (sessionId) => {
          vendorObservation = { sessionId };
          if (stderrStream && !sessionIdLogged) {
            sessionIdLogged = true;
            stderrStream.write(`session id: ${sessionId}\n`);
          }
        },
        onTurnDone: () => {
          if (appServerCloseTimer) clearTimeout(appServerCloseTimer);
          appServerCloseTimer = setTimeout(() => {
            if (settled) return;
            appServerForcedClose = true;
            try { child?.kill(); } catch { /* already gone */ }
          }, 1500);
        },
      })
      : null;
    const settleStream = () => {
      if (codexSession && !codexStreamSettled) {
        codexStreamSettled = true;
        codexSession.end();
        const finalText = codexSession.finalText();
        if (finalText.trim().length > 0) {
          const textWithNewline = finalText.endsWith("\n") ? finalText : `${finalText}\n`;
          const resultBuf = Buffer.from(textWithNewline, "utf8");
          outputBytes += resultBuf.length;
          if (stdoutStream) stdoutStream.write(resultBuf);
          else parentStdout.write(resultBuf);
          matchTokens(resultBuf);
          if (meaningfulCliPayload(resultBuf)) armSilenceTimer();
          try { onStdoutChunk?.(resultBuf); } catch { /* observation must not break dispatch */ }
        }
      }
      if (!claudeStream || streamSettled) return;
      streamSettled = true;
      claudeStream.end();
      claudeOutputTooLarge = claudeStream.resultTooLarge;
      if (!claudeStream.resultLine) return;
      // The result object on one line plus a newline: the shape json mode prints
      // (byte equality with a real json-mode run is not checked here).
      const result = Buffer.concat([claudeStream.resultLine, Buffer.from("\n")]);
      claudeOutputChunks.push(result);
      stdoutStream?.write(result);
      matchTokens(result);
      if (meaningfulCliPayload(result)) armSilenceTimer();
      try { onStdoutChunk?.(result); } catch { /* observation must not break dispatch */ }
    };
    const outputMatched = expectedOutputTokens.map(() => false);
    const clearTimers = () => { for (const t of [timer, silenceTimer, escalateTimer, reapTimer, appServerCloseTimer]) if (t) clearTimeout(t); };
    const finish = async (code) => {
      if (settled) return;
      settled = true;
      clearTimers();
      settleStream();
      // Child close does not imply the destination files have finished writing.
      // Detach and end our sinks even on forced timeout; waiting on the child's
      // readable pipes would hang when a descendant keeps them open.
      try {
        await Promise.all([stdoutStream, stderrStream].filter(Boolean).map((stream) => {
          child?.stdout?.unpipe(stream);
          child?.stderr?.unpipe(stream);
          const completion = finished(stream, { cleanup: true });
          stream.end();
          return completion;
        }));
      } catch (error) {
        parentStderr.write(`dispatch internal error: output flush failed (${error.code ?? "flush_failed"})\n`);
        if (code === 0) code = 3;
      }
      // Individual checks describe the bytes actually observed even when the
      // vendor itself exits unsuccessfully. The aggregate status keeps its
      // established not-evaluated meaning outside a successful vendor exit.
      if (expectedOutputTokens.length) options.outputChecks = expectedOutputTokens.map((token, index) => ({ token, status: outputMatched[index] ? "matched" : "missing" }));
      if (jsonStdoutVendor && !vendorObservation) {
        vendorObservation = (options.vendor === "grok" ? inspectGrokOutput : inspectClaudeOutput)(options, {
          data: Buffer.concat(claudeOutputChunks),
          tooLarge: claudeOutputTooLarge,
        });
      }
      if (options.operation === "image-generate") {
        if (code === 0) {
          try {
            options.imageGenerate = finalizeImageGenerateOutputs(options, {
              stdoutText: Buffer.concat(imageGenStdoutChunks).toString("utf8"),
              grokEnvelopeBuf: options.vendor === "grok" ? Buffer.concat(claudeOutputChunks) : null,
              startedAt,
              spawnSyncImpl: deps.spawnSync ?? spawnSync,
              preExistingTargets: preExistingImageTargets,
            });
          } catch (error) {
            options.imageGenerate = {
              ...defaultImageGenerateReceipt(options),
              outputs: Array.isArray(error?.partialOutputs) ? error.partialOutputs : [],
            };
            parentStderr.write(`dispatch image validation failed: ${error.message ?? "image output verification failed"}\n`);
            code = 4;
          }
        } else {
          options.imageGenerate ??= defaultImageGenerateReceipt(options);
        }
      }
      const modeNotice = claudeStream ? permissionModeNotice(claudeStream, code) : null;
      if (modeNotice) {
        options.permissionMode = modeNotice;
        parentStderr.write(modeNotice.status === "different"
          ? `dispatch permission mode differs: requested ${modeNotice.requested}, the child reported ${modeNotice.actual}; a host setting such as permissions.disableBypassPermissionsMode can make the child ignore the request\n`
          : `dispatch permission mode unconfirmed: requested ${modeNotice.requested}, the child's start event did not report a permission mode\n`);
      }
      const denial = options.vendor === "agy" && captureStdout && outputBytes === 0 && !timedOut
        ? agyHeadlessDenial(agyStderrTail.toString("utf8")) : null;
      if (denial) {
        options.vendorDenial = denial;
        parentStderr.write(`dispatch agy permission denied: agy auto-denied ${denial.tool ? `the ${denial.tool} tool` : "a tool"} in headless mode and ended without output; plan/review read only inside --cwd, so put the needed files there or in the brief\n`);
      }
      options.worktreeObservation = appendWorktreePreservationLog(options, finishWorktreeObservation(worktreeObservation));
      if (options.worktreeObservation?.status === "changed") parentStderr.write(`dispatch worktree changed: ${options.worktreeObservation.paths.length} path(s)${options.worktreeObservation.head ? ", HEAD changed" : ""}${options.worktreeObservation.branch ? ", branch changed" : ""}\n`);
      if (options.worktreeObservation?.preservationLogError) parentStderr.write(`dispatch worktree preservation log failed: ${options.worktreeObservation.preservationLogError}\n`);
      if (options.worktreeObservation?.status === "failed") parentStderr.write(`dispatch worktree observation failed: ${options.worktreeObservation.reason}\n`);
      const finalCode = code === 0 && modeNotice ? PERMISSION_MODE_EXIT
        : code === 0 && options.worktreeObservation?.status === "changed" ? WORKTREE_CHANGED_EXIT
        : code === 0 && options.worktreeObservation?.status === "failed" ? WORKTREE_FAILED_EXIT : code;
      writeDispatchReceipts(parentStderr, options, finalCode === 124 ? "timeout" : finalCode, startedAt, invoked, outputCheckStatus, env, vendorObservation, receiptWriters, internalReceipt, resolvedReceiptSinks);
      cleanupVendorRun(options);
      resolveRun(finalCode);
    };
    try {
      const spawnOptions = { cwd: options.cwd, shell: false, stdio: ["pipe", captureStdout ? "pipe" : "inherit", (stderrStream || codexAppServerMode) ? "pipe" : "inherit"], windowsHide: true };
      const rawReceiptConfigured = Boolean(receiptPath(env, resolvedReceiptSinks));
      const isolateGrok = grokNeedsHarnessIsolation(options);
      if (rawReceiptConfigured || hasEnvKey(env, "SECOND_OPINION_PORTABLE_RECEIPT") || options.vendor === "claude" || isolateGrok) {
        spawnOptions.env = isolateGrok ? applyGrokHarnessIsolationEnv(env) : { ...env };
        spawnOptions.env = applyVendorHostIsolationEnv(spawnOptions.env, options);
        for (const key of Object.keys(spawnOptions.env)) {
          const upper = key.toUpperCase();
          if (upper === "SECOND_OPINION_PORTABLE_RECEIPT"
            || (rawReceiptConfigured && upper === "SECOND_OPINION_RECEIPT")
            || (options.vendor === "claude" && upper === "CLAUDECODE")) {
            delete spawnOptions.env[key];
          }
        }
      }
      child = spawnImpl(executable, argv, spawnOptions);
    } catch (error) {
      stdoutStream?.destroy();
      stderrStream?.destroy();
      parentStderr.write(`dispatch internal error: spawn failed (${error.code ?? "spawn_failed"})\n`);
      finish(3);
      return;
    }
    const graceMs = options.killGraceMs ?? 5000;
    const reapMs = options.reapMs ?? 3000;
    const forceKill = options.forceKill ?? defaultForceKill;
    const expected = expectedOutputTokens.map((token) => Buffer.from(token, "ascii"));
    let outputTail = Buffer.alloc(0);
    const matchTokens = (chunk) => {
      if (outputMatched.every(Boolean)) return;
      const combined = Buffer.concat([outputTail, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
      for (let index = 0; index < expected.length; index += 1) {
        if (!outputMatched[index] && combined.includes(expected[index])) outputMatched[index] = true;
      }
      const maxExpectedBytes = Math.max(...expected.map((token) => token.length));
      if (!outputMatched.every(Boolean)) outputTail = combined.subarray(Math.max(0, combined.length - maxExpectedBytes + 1));
    };
    const finishOutputCheck = () => {
      const missing = expectedOutputTokens.filter((_token, index) => !outputMatched[index]);
      outputCheckStatus = missing.length ? "missing" : "matched";
      if (missing.length) parentStderr.write(`dispatch output check failed: missing token${missing.length === 1 ? "" : "s"}: ${missing.join(", ")}\n`);
      return missing.length ? 4 : 0;
    };
    const triggerTimeout = () => {
      if (settled || timedOut) return;
      // Resolve by absolute deadlines instead of callback insertion order.
      // Silence wins an exact tie; a later meaningful payload moves only the
      // silence deadline and leaves the caller/cost deadline intact.
      const kind = silenceDeadlineMs !== null
        && (timeoutDeadlineMs === null || silenceDeadlineMs <= timeoutDeadlineMs)
        ? "silence"
        : "backstop";
      timedOut = true;
      try { deps.onTimeout?.(kind); } catch { /* timeout attribution must not change termination */ }
      if (timer) clearTimeout(timer);
      if (silenceTimer) clearTimeout(silenceTimer);
      try { child.kill(); } catch { /* already gone */ }
      escalateTimer = setTimeout(() => {
        try { forceKill(child); } catch { /* best effort */ }
        reapTimer = setTimeout(() => finish(124), reapMs);
      }, graceMs);
    };
    const armSilenceTimer = (originMs = Date.now(), recordPayload = true) => {
      if (settled || timedOut) return;
      if (!Number.isFinite(options.silenceTimeout) || options.silenceTimeout <= 0) return;
      if (silenceTimer) clearTimeout(silenceTimer);
      silenceDeadlineMs = originMs + (options.silenceTimeout * 1000);
      if (recordPayload) {
        try { deps.onSilenceDeadline?.(originMs, silenceDeadlineMs); } catch { /* observation must not change termination */ }
      }
      silenceTimer = setTimeout(triggerTimeout, Math.max(1, silenceDeadlineMs - Date.now()));
    };
    child.once("spawn", () => { invoked = true; });
    const timerStartedAt = Date.now();
    timeoutDeadlineMs = options.timeoutDeadlineMs ?? timerStartedAt + (options.timeout * 1000);
    timer = setTimeout(triggerTimeout, Math.max(1, timeoutDeadlineMs - timerStartedAt));
    armSilenceTimer(options.silenceOriginMs ?? timerStartedAt, false);
    const streamError = (error) => {
      if (settled) return; // finish() owns destination errors during its flush.
      parentStderr.write(`dispatch internal error: stdio failed (${error.code ?? "stdio_failed"})\n`);
      child.kill();
      finish(3);
    };
    child.once("error", (error) => {
      parentStderr.write(`dispatch internal error: spawn failed (${error.code ?? "spawn_failed"})\n`);
      finish(3);
    });
    child.once("close", (code, signal) => {
      settleStream();
      if (timedOut) finish(124);
      else if (codexSession) {
        const omission = codexSession.omissionWarning ?? detectCodexMediaOmission(codexStderrTail.toString("utf8"));
        if (omission) {
          parentStderr.write(`dispatch Codex media validation failed: ${omission}\n`);
          finish(4);
        } else if (codexSession.protocolError) {
          parentStderr.write(`dispatch Codex app-server error: ${codexSession.protocolError}\n`);
          finish(code && code !== 0 ? code : 1);
        } else if (!codexSession.turnCompleted) {
          if (code !== null && code !== 0 && !appServerForcedClose) finish(code);
          else {
            parentStderr.write("dispatch Codex app-server protocol failed: connection closed before turn/completed\n");
            finish(3);
          }
        } else if (codexSession.turnStatus !== "completed") {
          parentStderr.write(`dispatch Codex turn ${codexSession.turnStatus}: ${codexSession.turnErrorMessage ?? "turn failed"}\n`);
          finish(code && code !== 0 ? code : 1);
        } else if ((signal || code === null) && !appServerForcedClose) {
          finish(3);
        } else if (code !== 0 && code !== null && !appServerForcedClose) {
          finish(code);
        } else if (outputBytes === 0) {
          parentStderr.write("dispatch Codex output validation failed: empty-result\n");
          finish(4);
        } else if (expected.length) finish(finishOutputCheck());
        else finish(0);
      }
      else if (signal || code === null) finish(3);
      else if (code === 0 && jsonStdoutVendor) {
        vendorObservation = (options.vendor === "grok" ? inspectGrokOutput : inspectClaudeOutput)(options, {
          data: Buffer.concat(claudeOutputChunks),
          tooLarge: claudeOutputTooLarge,
        });
        if (!vendorObservation.valid) {
          const vendorLabel = options.vendor === "claude" ? "Claude" : options.vendor === "grok" ? "Grok" : options.vendor;
          parentStderr.write(`dispatch ${vendorLabel} output validation failed: ${vendorObservation.status}\n`);
          finish(4);
        } else if (expected.length) finish(finishOutputCheck());
        else finish(0);
      }
      else if (code === 0 && expected.length) finish(finishOutputCheck());
      else if (code === 0 && validateExplicitOutput && outputBytes === 0) {
        parentStderr.write("dispatch output validation failed: explicit mode returned empty output\n");
        finish(4);
      } else finish(code);
    });
    child.stdin.once("error", streamError);
    stdoutStream?.once("error", streamError);
    stderrStream?.once("error", streamError);
    // In stream mode, on stdout, the tokens, the silence clock and the chunk listener
    // see the result line only (see settleStream), never the intermediate events;
    // when --err is captured, a stderr chunk that is a meaningful payload still
    // re-arms the silence clock.
    if (expected.length && !claudeStream && !codexSession) child.stdout.on("data", matchTokens);
    if (captureStdout) {
      child.stdout.on("data", (chunk) => {
        if (codexSession) {
          if (meaningfulCliPayload(chunk)) armSilenceTimer();
          codexSession.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          return;
        }
        outputBytes += chunk.length;
        if (captureImageGenStdout && imageGenStdoutBytes < 1024 * 1024) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          imageGenStdoutChunks.push(buf);
          imageGenStdoutBytes += buf.length;
        }
        if (claudeStream) return;
        if (meaningfulCliPayload(chunk)) armSilenceTimer();
        try { onStdoutChunk?.(chunk); } catch { /* observation must not break dispatch */ }
      });
    }
    if (claudeStream) child.stdout.on("data", (chunk) => claudeStream.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    else if (jsonStdoutVendor) {
      child.stdout.on("data", (chunk) => {
        if (claudeOutputTooLarge) return;
        const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        claudeOutputBytes += data.length;
        if (claudeOutputBytes > MAX_VENDOR_USAGE_BYTES) {
          claudeOutputTooLarge = true;
          claudeOutputChunks.length = 0;
        } else claudeOutputChunks.push(data);
      });
    }
    if (!codexSession) {
      if (stdoutStream) { if (!claudeStream) child.stdout.pipe(stdoutStream); }
      else if (captureStdout) child.stdout.pipe(parentStdout, { end: false });
    }
    if (stderrStream) {
      child.stderr.on("data", (chunk) => {
        if (meaningfulCliPayload(chunk)) armSilenceTimer();
        if (options.vendor === "agy") agyStderrTail = appendStderrTail(agyStderrTail, chunk);
        if (codexSession) codexStderrTail = appendStderrTail(codexStderrTail, chunk);
      });
      child.stderr.pipe(stderrStream);
    } else if (codexSession) {
      child.stderr.on("data", (chunk) => {
        if (meaningfulCliPayload(chunk)) armSilenceTimer();
        codexStderrTail = appendStderrTail(codexStderrTail, chunk);
      });
      child.stderr.pipe(parentStderr, { end: false });
    }
    try {
      // Grok/Devin already have the brief as --prompt-file. Writing it to stdin too
      // duplicates the prompt or can stall waiting on stdin.
      if (codexSession) codexSession.start();
      else if (options.vendor === "grok" || options.vendor === "devin") child.stdin.end();
      else child.stdin.end(brief);
    } catch (error) { streamError(error); }
  });
}

async function main() {
  process.exitCode = await executeCli(process.argv.slice(2));
}

export async function executeCli(argv, deps = {}) {
  if (argv[0] === "--list-models") {
    if (argv.length !== 1) { (deps.stderr ?? process.stderr).write("--list-models takes no arguments\n"); return 2; }
    const report = listModels({ env: deps.env ?? process.env, home: deps.home, releasePath: deps.releasePath, cachePath: deps.cachePath });
    (deps.stdout ?? process.stdout).write(`${JSON.stringify(report, null, 2)}\n`);
    return report.release.status === "ok" && Object.values(report.execution).every(x => x.status === "ok" || x.status === "direct-only") ? 0 : 1;
  }
  if (argv[0] === "--request-json") {
    const { executeGenerationCli } = await import("./generation-dispatch.mjs");
    return await executeGenerationCli(argv, {
      ...deps,
      runSubscription: async (options, runDeps) => await run(options, { spawn, ...runDeps }),
    });
  }
  // The detached child a stale catalog starts. It takes the one cache path it was
  // given, refreshes that file, and releases the lock the parent claimed for it.
  if (argv[0] === MODEL_CATALOG_REFRESH_ARG) {
    if (argv.length !== 2 || !isAbsolute(argv[1])) return 2;
    refreshModelCatalogsInBackground(argv[1], deps);
    return 0;
  }
  let options;
  const stderr = deps.stderr ?? process.stderr;
  // Help is answered before parsing so it works with no other arguments, and it
  // goes to stdout with exit 0 — a caller piping usage into a log should not
  // have to treat success as an error.
  //
  // Only the FIRST argument counts. Scanning the whole argv would swallow real
  // calls whose *values* happen to be "help"/"-h" (`--model help`, `--out -h`)
  // and exit 0 without ever reaching the vendor — a silent skip is worse than a
  // missing convenience. A value can never occupy argv[0], so this position is
  // unambiguous. `--vendor x --help` still reaches the parser and prints the
  // same usage through the unknown-argument path, just with exit 2.
  if (argv.length === 0 || HELP_FLAGS.has(argv[0])) {
    (deps.stdout ?? process.stdout).write(`${usageText()}\n`);
    return 0;
  }
  try {
    options = parseCli(argv, deps.cwd ?? process.cwd(), {
      env: deps.env,
      spawnSync: deps.spawnSync,
      modelCatalogs: deps.modelCatalogs,
      cachePath: deps.cachePath,
      now: deps.now,
      launchCatalogRefresh: deps.launchCatalogRefresh,
    });
  }
  catch (error) {
    stderr.write(`dispatch validation error: ${error.message}\n`);
    return 2;
  }
  const runDeps = {
    spawn: deps.spawn ?? spawn,
    spawnSync: deps.spawnSync,
    modelCatalogs: deps.modelCatalogs,
    baseTmpDir: deps.baseTmpDir,
    stdout: deps.stdout,
    stderr,
    env: deps.env,
    onStdoutChunk: deps.onStdoutChunk,
  };
  return await run(options, runDeps);
}

// Compare real paths so junction/symlink invocation still reaches main().
function invokedAsMain() {
  try {
    return !!process.argv[1] &&
      realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]));
  } catch {
    try {
      const a = fileURLToPath(import.meta.url), b = resolve(process.argv[1]);
      const norm = (s) => (process.platform === "win32" || process.platform === "darwin") ? s.toLowerCase() : s;
      return !!process.argv[1] && norm(a) === norm(b);
    } catch { return false; }
  }
}
// Let this module finish evaluating before generation-dispatch imports it back.
// The catch keeps a rejected main() fatal on its own terms: `void` would route the
// rejection through --unhandled-rejections policy, where `warn` turns a failed
// dispatch into a silent exit 0.
if (invokedAsMain()) main().catch((error) => { process.exitCode = 1; console.error(error); });
