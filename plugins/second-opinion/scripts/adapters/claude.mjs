import { CliError, MAX_VENDOR_USAGE_BYTES, PolicyError } from "../core/constants.mjs";
import { applyForcedIsolationEnv } from "../core/executable.mjs";
import { commandModelCatalog, normalizeEffort, normalizeModelKey, stripModelDecoration, uniqueStrings } from "../core/model-catalog.mjs";
import { modelNameMatches } from "../core/resolve.mjs";
import { isReadOnlyMode, isolationBlocks, normalizeCachedCatalogRecord } from "./contract.mjs";

export const CLAUDE_DOC_ISOLATION_VAR = "CLAUDE_CODE_DISABLE_CLAUDE_MDS";
export const CLAUDE_BYPASS_MODE = "bypassPermissions";
export const CLAUDE_FILE_EDIT_TOOLS = "Read,Edit,Write,Glob,Grep,Bash,PowerShell";
const PERMISSION_MODE_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;

export function claudeRequestsBypass(argv) {
  return argv.includes("--dangerously-skip-permissions")
    || argv.some((value, index) => value === "--permission-mode" && argv[index + 1] === CLAUDE_BYPASS_MODE);
}

const REVIEW_DENIED_GIT = ["push", "reset", "clean", "checkout", "restore", "switch", "rm", "commit", "merge", "rebase"];
const REVIEW_DENIED_DELETE = ["Remove-Item", "rm", "del", "ri", "erase", "rd", "rmdir"];

export function reviewerShellDenyRules() {
  const rules = [];
  const commands = [
    ...REVIEW_DENIED_GIT.map((word) => `git ${word}`),
    "git branch -d", "git branch -D", "git stash push", "git stash pop",
    "git stash apply", "git stash drop", "git stash clear",
    "git stash -", "git stash save", "git stash branch", "git branch --delete",
  ];
  const prefixes = ["", "& ", "&", "*; ", "*;", "*| ", "*|", "*; & ", "*;&", "*| & ", "*|&"];
  for (const tool of ["PowerShell", "Bash"]) {
    for (const command of commands) {
      for (const prefix of prefixes) {
        if (command === "git merge" || command === "git commit") {
          for (const suffix of ["", " *", ";*", "|*"]) rules.push(`${tool}(${prefix}${command}${suffix})`);
        } else {
          rules.push(`${tool}(${prefix}${command}*)`);
        }
      }
    }
    for (const prefix of prefixes) rules.push(`${tool}(${prefix}git stash)`);
    for (const command of REVIEW_DENIED_DELETE) {
      if (tool === "Bash" && !["rm", "rmdir"].includes(command)) continue;
      for (const prefix of prefixes) rules.push(`${tool}(${prefix}${command}*)`);
    }
  }
  return rules;
}

export function claudeToolArgv(options) {
  if (!isReadOnlyMode(options)) {
    const tools = options.fileEditTools === true ? CLAUDE_FILE_EDIT_TOOLS : "default";
    return ["--dangerously-skip-permissions", `--tools=${tools}`];
  }
  const shell = options.hostShell ?? "open";
  const tools = ["Read", "Glob", "Grep"];
  if (shell === "open") tools.push("Bash", "PowerShell");
  if (options.hostSkills === "enabled") tools.push("Skill");
  const argv = [`--tools=${tools.join(",")}`];
  if (shell === "open") argv.push("--permission-mode", CLAUDE_BYPASS_MODE);
  if (shell === "open") argv.push("--disallowed-tools", reviewerShellDenyRules().join(","));
  return argv;
}

export function normalizeClaudeCatalogRecord(value) {
  if (typeof value === "string") value = { value, resolvedModel: value };
  if (!value || typeof value !== "object") return null;
  if (value.canonical && Array.isArray(value.aliases)) {
    // Reject cached rows without latestAlias so provider-advertised aliases stay
    // distinct from display-derived family names.
    if (!Object.hasOwn(value, "latestAlias")) return null;
    return normalizeCachedCatalogRecord(value, { stripModelDecoration, normalizeModelKey, normalizeEffort, uniqueStrings });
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

export function claudeModelCatalog(output) {
  for (const line of String(output).split(/\r?\n/)) {
    try {
      const event = JSON.parse(line);
      const models = event?.type === "control_response" ? event?.response?.response?.models : undefined;
      if (Array.isArray(models)) return models.map((value) => normalizeClaudeCatalogRecord(value)).filter(Boolean);
    } catch { /* ignore non-protocol stderr and partial lines */ }
  }
  return [];
}

function liveClaudeCatalog(deps = {}) {
  // Claude's supportedModels metadata is returned by the initialize control
  // request. Cache only the model rows: the full response also carries account
  // metadata that must never be persisted by second-opinion.
  const request = `${JSON.stringify({ request_id: "second-opinion-catalog", type: "control_request", request: { subtype: "initialize" } })}\n`;
  return commandModelCatalog(
    "claude",
    ["--output-format", "stream-json", "--verbose", "--input-format", "stream-json", "--tools", "", "--no-session-persistence", "--safe-mode", "--disable-slash-commands"],
    claudeModelCatalog,
    deps,
    request,
  );
}

function normalizeClaudeModel(value) {
  return String(value).replace(/(?:\x1b\[[0-9;]*m|\[[0-9;]*m\])/g, "");
}

function claudeModelMatches(requested, actualModels) {
  const expected = normalizeClaudeModel(requested ?? "").toLowerCase();
  if (!expected || actualModels.length === 0) return false;
  return actualModels.every((model) => modelNameMatches(expected, normalizeClaudeModel(model)));
}

export function inspectClaudeOutput(options, capturedOutput) {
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
    authorText: payload.result,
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

// Reads the stream-json stdout of a claude call that requested bypassPermissions.
// Keeps only the permission mode from the first init event and the final result line.
export function createClaudeStreamReader() {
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

export function permissionModeNotice(reader, code) {
  if (reader.permissionMode === CLAUDE_BYPASS_MODE) return null;
  if (reader.permissionMode) return { requested: CLAUDE_BYPASS_MODE, actual: reader.permissionMode, status: "different" };
  return code === 0 ? { requested: CLAUDE_BYPASS_MODE, actual: null, status: "unconfirmed" } : null;
}

function classifyClaudeFailure({ vendorObservation } = {}) {
  if (vendorObservation?.status === "vendor-reported-error") {
    return {
      failureClass: "vendor-error",
      failureActor: "vendor",
      remedy: "Claude reported an execution error in its result JSON; inspect --out and --err before retrying.",
    };
  }
  return null;
}

export const CLAUDE_ADAPTER = Object.freeze({
  name: "claude",
  displayLabel: "Claude",
  aliases: Object.freeze([]),
  transport: "cli",
  catalogMode: "unified-cached",
  requiredForAutoRoute: true,
  supportsSubscriptionGeneration: true,
  subscriptionGeneration: Object.freeze({
    supported: false,
    listedInRemedy: false,
    reason: "claude reports no compatible --request-json usage and answer extraction path",
    remedy: "Call dispatch.mjs --vendor claude --model <model> --effort <effort> --brief <file> --out <file> --err <file> instead.",
  }),
  routeHintPrefixes: Object.freeze(["claude code "]),
  supportedOperations: Object.freeze(["text", "image-analyze", "media-analyze"]),
  executable: Object.freeze({
    binaryName: "claude",
    installerHint: "official Claude native installer",
  }),
  models: Object.freeze({
    supportsEffortFlag: true,
    defaultEfforts: Object.freeze(["low", "medium", "high", "xhigh", "max"]),
    normalizeCatalogRecord: normalizeClaudeCatalogRecord,
    parseCatalogOutput: claudeModelCatalog,
    liveCatalog: liveClaudeCatalog,
    familySlugMatch: (record, key) => (
      record.family && new RegExp(`^${record.family} \\d+(?: \\d+)*(?: [a-z0-9]+)*$`).test(key)
        ? `claude-${key.replace(/ /g, "-")}`
        : null
    ),
  }),
  validation: Object.freeze({
    validateCliRequirements({ operation, model, effort, out, err }) {
      if (operation !== "text") throw new CliError("claude supports only --operation text");
      if (!model) throw new CliError("claude requires --model");
      if (!effort) throw new CliError("claude requires --effort");
      if (!out) throw new CliError("claude requires --out to preserve and validate the result JSON");
      if (!err) throw new CliError("claude requires --err to preserve vendor stderr");
    },
    validateRunRequirements(options) {
      if (!options.model || !options.effort || !options.out || !options.err) {
        return "Claude requires model, effort, out, and err";
      }
      return null;
    },
    validateHostIsolation({ hostHooks, hostDocs, hostMcp, hostSkills }) {
      if (hostSkills === undefined && (hostHooks === "allowed" || hostDocs === "allowed" || hostMcp === "allowed")) {
        throw new CliError("--host-hooks/--host-docs/--host-mcp re-allow host configuration only with --host-skills; without it the claude child keeps a switch that blocks all three");
      }
    },
  }),
  modes: Object.freeze({
    effectiveMode(options) {
      const mode = options.mode === undefined ? "default" : options.mode;
      if (options.operation === "image-generate") {
        throw new PolicyError("mode_unsupported", "mode_unsupported: claude does not support image-generate");
      }
      if ((options.operation === "image-analyze" || options.operation === "media-analyze") && mode !== "default") {
        throw new PolicyError("mode_unsupported", `mode_unsupported: ${options.operation} only supports default mode`);
      }
      return mode;
    },
    inputProfile: () => "none",
  }),
  isolation: Object.freeze({
    supportedFlags: new Set(["hooks", "docs", "mcp", "skills", "shell"]),
    extraChildEnvStripKeys: Object.freeze(["CLAUDECODE"]),
    extraArgv: claudeToolArgv,
    hasActiveIsolation(options) {
      const plan = this.plan(options);
      return plan.argv.length > 0 || Object.keys(plan.env).length > 0;
    },
    plan(options) {
      const argv = [];
      const env = {};
      if (options.hostSkills !== "enabled") {
        argv.push("--safe-mode", "--disable-slash-commands");
        env[CLAUDE_DOC_ISOLATION_VAR] = "1";
        return { argv, env };
      }
      if (isolationBlocks(options.hostHooks, options, true)) argv.push("--settings", '{"disableAllHooks":true}');
      if (isolationBlocks(options.hostMcp, options, true)) argv.push("--strict-mcp-config");
      if (isolationBlocks(options.hostDocs, options, true)) env[CLAUDE_DOC_ISOLATION_VAR] = "1";
      return { argv, env };
    },
    applyEnv(env, options) {
      return applyForcedIsolationEnv(env, [CLAUDE_DOC_ISOLATION_VAR], this.plan(options).env);
    },
  }),
  imageGenerate: null,
  invocation: Object.freeze({
    stdinMode: () => "brief-file",
    supportsKeepSession: true,
    supportsFileEditTools: true,
    usesJsonStdout: () => true,
    usesEventStream: (_options, argv) => claudeRequestsBypass(argv),
    createEventStreamReader: createClaudeStreamReader,
    permissionModeNotice,
    permissionModeDiffHint: "a host setting such as permissions.disableBypassPermissionsMode can make the child ignore the request",
    inspectJsonOutput: inspectClaudeOutput,
    buildInvocation(options, hostIsolation) {
      const stream = claudeRequestsBypass(hostIsolation.argv);
      return {
        argv: [
          "-p",
          "--model", options.model,
          "--effort", options.effort,
          "--output-format", stream ? "stream-json" : "json",
          ...(stream ? ["--verbose"] : []),
          ...(options.keepSession === true ? [] : ["--no-session-persistence"]),
          ...hostIsolation.argv,
        ],
        hostIsolation,
      };
    },
  }),
  usage: Object.freeze({
    collectUsage(options, invoked, _env, observation) {
      if (!invoked) return { usage: null, status: "not-invoked" };
      const inspected = observation ?? inspectClaudeOutput(options, null);
      return { usage: inspected.usage, status: inspected.status };
    },
  }),
  diagnostics: Object.freeze({
    classifyFailure: classifyClaudeFailure,
  }),
  enforcement: null,
});
