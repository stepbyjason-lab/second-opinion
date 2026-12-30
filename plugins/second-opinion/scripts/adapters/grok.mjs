import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse as parsePath, resolve } from "node:path";
import { CliError, PolicyError } from "../core/constants.mjs";
import { invalidResponseFailure } from "../generation/errors.mjs";
import { applyForcedIsolationEnv, resolveExecutableFromSpec } from "../core/executable.mjs";
import { commandModelCatalog, normalizeEffort, normalizeModelKey, stripModelDecoration, uniqueStrings } from "../core/model-catalog.mjs";
import { modelNameMatches } from "../core/resolve.mjs";
import { isAnalyzeOperation } from "../operations/registry.mjs";
import {
  aspectOrientationHint,
  buildImageControlBuffers,
  expandImageOutputPaths,
  hasImageGenerateControls,
  isReadOnlyMode,
  normalizeCachedCatalogRecord,
} from "./contract.mjs";

const OWNED_GROK_PROMPT_TEMP_ROOT = Symbol("ownedGrokPromptTempRoot");
const GROK_SINGLE_INPUT_RATIO_TOLERANCE = 0.01;
const GROK_JSON_EXCERPT_LIMIT_BYTES = 1024 * 1024;
const GROK_SPENDING_LIMIT_RE = /personal-team-blocked\s*:\s*spending-limit|\bspending[-_\s]?limit\b[\s\S]{0,120}(?:403|blocked|exceeded|credit|billing)|\b403\b[\s\S]{0,120}(?:spending[-_\s]?limit|personal-team-blocked|out of credits|insufficient credit|billing)/i;

// Decode UTF-16LE/BE BOM buffers safely; reject odd-length or truncated buffers without throwing.
export function decodeGrokBuffer(data) {
  if (!Buffer.isBuffer(data) || data.length === 0) return { ok: false, text: "" };
  if (data.length >= 2 && data[0] === 0xff && data[1] === 0xfe) {
    const payload = data.subarray(2);
    if (payload.length % 2 !== 0) return { ok: false, text: "" };
    return { ok: true, text: payload.toString("utf16le") };
  }
  if (data.length >= 2 && data[0] === 0xfe && data[1] === 0xff) {
    const payload = data.subarray(2);
    if (payload.length % 2 !== 0) return { ok: false, text: "" };
    const swapped = Buffer.from(payload);
    swapped.swap16();
    return { ok: true, text: swapped.toString("utf16le") };
  }
  return { ok: true, text: data.toString("utf8") };
}

// Skip inspecting JSON bodies above 1 MiB and check only the stderr tail.
function classifyGrokFailure({ vendorObservation, jsonBuffer, jsonTooLarge = false, stderrText = "" } = {}) {
  const candidates = [];
  if (!jsonTooLarge) {
    if (typeof vendorObservation?.authorText === "string"
      && Buffer.byteLength(vendorObservation.authorText, "utf8") <= GROK_JSON_EXCERPT_LIMIT_BYTES) {
      candidates.push(vendorObservation.authorText);
    } else if (Buffer.isBuffer(jsonBuffer) && jsonBuffer.length > 0 && jsonBuffer.length <= GROK_JSON_EXCERPT_LIMIT_BYTES) {
      const decoded = decodeGrokBuffer(jsonBuffer);
      if (decoded.ok) {
        let extracted = decoded.text;
        try {
          const parsed = JSON.parse(decoded.text.trim());
          if (typeof parsed?.text === "string") extracted = parsed.text;
        } catch { /* Inspect non-JSON error text as decoded. */ }
        candidates.push(extracted);
      }
    }
  }
  if (typeof stderrText === "string" && stderrText) candidates.push(stderrText);
  if (candidates.some((text) => GROK_SPENDING_LIMIT_RE.test(text))) {
    return {
      failureClass: "auth-failed",
      failureActor: "user",
      remedy: "Grok rejected the request due to a spending limit or credit exhaustion (HTTP 403 / personal-team-blocked:spending-limit); check account credits and billing before retrying.",
    };
  }
  return null;
}

export const GROK_HARNESS_ISOLATION_ENV = Object.freeze({
  GROK_CLAUDE_SKILLS_ENABLED: "false",
  GROK_CLAUDE_RULES_ENABLED: "false",
  GROK_CLAUDE_AGENTS_ENABLED: "false",
  GROK_CLAUDE_MCPS_ENABLED: "false",
  GROK_CLAUDE_HOOKS_ENABLED: "false",
  GROK_CLAUDE_SESSIONS_ENABLED: "false",
  GROK_CURSOR_SKILLS_ENABLED: "false",
  GROK_CURSOR_RULES_ENABLED: "false",
  GROK_CURSOR_AGENTS_ENABLED: "false",
  GROK_CURSOR_MCPS_ENABLED: "false",
  GROK_CURSOR_HOOKS_ENABLED: "false",
  GROK_CURSOR_SESSIONS_ENABLED: "false",
  GROK_CODEX_SESSIONS_ENABLED: "false",
});

export function grokNeedsHarnessIsolation(options) {
  const vendor = options?.vendor === "antigravity" ? "agy" : options?.vendor;
  return vendor === "grok" && (options.mode === "plan" || options.mode === "review");
}

export function applyGrokHarnessIsolationEnv(env = {}) {
  return applyForcedIsolationEnv(env, Object.keys(GROK_HARNESS_ISOLATION_ENV), GROK_HARNESS_ISOLATION_ENV);
}

export function normalizeGrokCatalogRecord(value) {
  if (typeof value === "string") value = { slug: value };
  if (!value || typeof value !== "object") return null;
  if (value.canonical && Array.isArray(value.aliases)) {
    return normalizeCachedCatalogRecord(value, { stripModelDecoration, normalizeModelKey, normalizeEffort, uniqueStrings });
  }
  const canonical = stripModelDecoration(value.slug ?? value.canonical);
  if (!canonical) return null;
  const withoutBuild = canonical.replace(/[-_. ]+build$/i, "");
  return { canonical, aliases: uniqueStrings([canonical, withoutBuild]), efforts: [] };
}

export function grokModelCatalog(output) {
  const models = [];
  for (const line of String(output).split(/\r?\n/)) {
    const match = line.match(/^\s*[*\-]\s+(grok-[a-z0-9][a-z0-9.-]*)/i);
    if (match) {
      const record = normalizeGrokCatalogRecord({ slug: match[1] });
      if (record) models.push(record);
    }
  }
  return models;
}

function composeGrokImageControl(options) {
  const inputs = (options.inputs ?? []).map((file) => resolve(file));
  const count = options.count ?? 1;
  const targets = options.imageOut ? expandImageOutputPaths(options.imageOut, count) : [];
  const ratio = options.aspectRatio;
  const useEdit = inputs.length > 0;
  const toolName = useEdit ? "image_edit" : "image_gen";
  const lines = [
    `Use ONLY the built-in \`${toolName}\` tool in this subscription session. Do NOT call external paid HTTP APIs or install packages.`,
  ];
  if (useEdit) {
    lines.push(`Pass these exact local reference image path(s) in \`image\`: ${JSON.stringify(inputs)}.`);
  }
  if (ratio) {
    lines.push(`Set \`${toolName}\` argument \`aspect_ratio\` to "${ratio}".`);
    if (useEdit && ratio !== "auto") {
      lines.push(`Compose the output strictly in ${ratio} (${aspectOrientationHint(ratio)}) aspect ratio rather than inheriting any single reference image's framing.`);
    }
  }
  if (count > 1) {
    lines.push(`Emit ${count} parallel \`${toolName}\` tool calls in one step (give each \`image_gen\` call a distinct plain \`filename\` such as "gen_1.jpg".."gen_${count}.jpg").`);
    if (targets.length === count) {
      lines.push(`REQUIRED FILE SAVE: After all ${count} tool calls return their saved file paths, copy each generated image file directly in order to these exact ${count} absolute paths:`);
      targets.forEach((target, idx) => lines.push(`  ${idx + 1}. ${target}`));
      lines.push("Print all saved target paths in your final response.");
    }
  } else {
    lines.push(`Emit 1 \`${toolName}\` tool call.`);
    if (targets.length === 1) {
      if (!useEdit) lines.push(`Pass a plain filename (no directory) such as "${parsePath(targets[0]).name}.jpg" to \`filename\`.`);
      lines.push(`REQUIRED FILE SAVE: Copy the generated image file returned by \`${toolName}\` directly to this exact absolute path (overwrite if present): ${targets[0]}`);
      lines.push("Print the saved absolute file path in your final response.");
    }
  }
  return buildImageControlBuffers({ lines, targets, ratio });
}

export function inspectGrokOutput(options, capturedOutput) {
  if (capturedOutput?.tooLarge) return { usage: null, status: "output-too-large", valid: false };
  const data = capturedOutput?.data;
  if (!Buffer.isBuffer(data) || data.length === 0) return { usage: null, status: "empty-output", valid: false };
  const decoded = decodeGrokBuffer(data);
  if (!decoded.ok) return { usage: null, status: "invalid-json", valid: false };
  let payload;
  try { payload = JSON.parse(decoded.text.trim()); }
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
    authorText: payload.text,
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

function validateGrokImageOptions({ options, inputHeaders, parseAspectRatio }) {
  if (inputHeaders.length !== 1 || options.aspectRatio === undefined || options.aspectRatio === "auto") return;
  const target = parseAspectRatio(options.aspectRatio);
  const source = inputHeaders[0];
  if (!target || !source) return;
  const inputRatio = source.width / source.height;
  const diff = Math.abs(inputRatio - target.value) / target.value;
  if (diff > GROK_SINGLE_INPUT_RATIO_TOLERANCE) {
    throw new CliError(
      `grok single-image edit locks output to the input image's aspect ratio (${source.width}x${source.height}, requested --aspect-ratio ${options.aspectRatio}). `
      + "Pass 2 or more --input images, or use --vendor codex or --vendor agy (2+ input images, or use codex / antigravity; 입력 그림 2장 이상, 또는 Codex/AGY 사용)",
    );
  }
}

function extractGrokImageOutputText({ envelopeBuf, stdoutText }) {
  if (Buffer.isBuffer(envelopeBuf) && envelopeBuf.length > 0) {
    const decoded = decodeGrokBuffer(envelopeBuf);
    if (decoded.ok) {
      try {
        const parsed = JSON.parse(decoded.text.trim());
        if (typeof parsed?.text === "string") return parsed.text;
      } catch { /* ignore */ }
    }
  }
  return stdoutText ?? "";
}

function parseGrokSubscriptionOutput(raw) {
  let payload;
  try { payload = JSON.parse(String(raw).trim()); }
  catch {
    throw invalidResponseFailure(
      "grok adapter returned non-JSON output",
      "Grok subscription output must be JSON with a string text field.",
    );
  }
  if (typeof payload?.text !== "string") {
    throw invalidResponseFailure(
      "grok adapter returned JSON without a text string",
      "Grok subscription output must include a string text field.",
    );
  }
  return payload.text;
}

function prepareGrokRun(options, deps = {}) {
  if ((!hasImageGenerateControls(options) && !options.composedBriefModified) || options.dryRun || options.grokPromptFile) return options;
  const baseTmpDir = resolve(deps.baseTmpDir ?? tmpdir());
  mkdirSync(baseTmpDir, { recursive: true });
  const grokPromptTempRoot = mkdtempSync(join(baseTmpDir, "second-opinion-grok-prompt-"));
  const grokPromptFile = join(grokPromptTempRoot, "prompt.md");
  // Write the exact composedBrief buffer assembled once by the orchestrator before prepareRun.
  const composed = Buffer.isBuffer(options.composedBrief)
    ? options.composedBrief
    : readFileSync(options.brief);
  writeFileSync(grokPromptFile, composed);
  return { ...options, grokPromptTempRoot, grokPromptFile, [OWNED_GROK_PROMPT_TEMP_ROOT]: true };
}

function cleanupGrokRun(options) {
  if (options?.[OWNED_GROK_PROMPT_TEMP_ROOT] && options.grokPromptTempRoot) {
    try { rmSync(options.grokPromptTempRoot, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

const GROK_MANAGEMENT = new Set([
  "login", "logout", "models", "version", "v", "help", "dashboard", "update",
]);
const GROK_INFERENCE_FLAGS = new Set(["-p", "--single", "--prompt-file", "--prompt-json"]);
const GROK_VALUE_FLAGS = new Set([
  "-m", "--model", "--cwd", "--output-format", "--prompt-file", "--prompt-json",
  "--tools", "--disallowed-tools", "--permission-mode", "--effort",
  "--reasoning-effort", "--max-turns", "--sandbox", "--allow", "--deny",
  "-s", "--session-id", "-r", "--resume",
]);

export const GROK_ENFORCEMENT_SPEC = Object.freeze({
  vendor: "grok",
  commandNames: Object.freeze(["grok"]),
  variablePattern: /^\$\{?grok\}?$/,
  management: GROK_MANAGEMENT,
  inferenceFlags: GROK_INFERENCE_FLAGS,
  valueFlags: GROK_VALUE_FLAGS,
});

const GROK_EXECUTABLE_SPEC = Object.freeze({
  binaryName: "grok",
  windowsFallbacks: (env) => {
    const home = env.USERPROFILE || env.HOME;
    return home ? [resolve(home, ".grok", "bin", "grok.exe")] : [];
  },
  installerHint: "official Grok install.ps1 (irm https://x.ai/cli/install.ps1 | iex)",
});

export const GROK_ADAPTER = Object.freeze({
  name: "grok",
  displayLabel: "Grok",
  aliases: Object.freeze([]),
  transport: "cli",
  catalogMode: "unified-cached",
  requiredForAutoRoute: false,
  supportsSubscriptionGeneration: true,
  subscriptionGeneration: Object.freeze({
    supported: true,
    listedInRemedy: true,
    streamMode: "post-parse",
    parseOutput: parseGrokSubscriptionOutput,
  }),
  routeHintPrefixes: Object.freeze([]),
  supportedOperations: Object.freeze(["text", "image-generate"]),
  executable: GROK_EXECUTABLE_SPEC,
  models: Object.freeze({
    supportsEffortFlag: true,
    defaultEfforts: Object.freeze(["low", "medium", "high", "xhigh", "max", "ultra"]),
    normalizeCatalogRecord: normalizeGrokCatalogRecord,
    parseCatalogOutput: grokModelCatalog,
    liveCatalog(deps = {}) {
      const env = deps.env ?? process.env;
      try {
        const grokExe = resolveExecutableFromSpec(GROK_EXECUTABLE_SPEC, { env, platform: process.platform });
        return commandModelCatalog(grokExe, ["models"], grokModelCatalog, deps);
      } catch {
        return { available: false, models: [], absent: true };
      }
    },
  }),
  validation: Object.freeze({
    validateRunRequirements(options) {
      if (!options.model || !options.out || !options.err) {
        return "Grok requires model, out, and err";
      }
      return null;
    },
  }),
  modes: Object.freeze({
    effectiveMode(options) {
      const mode = options.mode === undefined ? "default" : options.mode;
      if (isAnalyzeOperation(options.operation)) {
        throw new PolicyError("mode_unsupported", `mode_unsupported: grok does not support ${options.operation}`);
      }
      if (options.operation === "image-generate" && mode !== "default") {
        throw new PolicyError("mode_unsupported", "mode_unsupported: grok image-generate supports default mode only");
      }
      return mode;
    },
    inputProfile: () => "none",
  }),
  isolation: Object.freeze({
    supportedFlags: new Set(),
    // Appended to the hook/document flag refusal. Only the hooks imported from Claude and
    // Cursor are turned off (GROK_HARNESS_ISOLATION_ENV); do not widen this to all hooks.
    unsupportedHostFlagHint: "Drop these flags for grok: --mode plan|review already turns off the Claude and Cursor hooks grok imports, while Grok's own hooks and the project CLAUDE.md/AGENTS.md cannot be blocked",
    needsHarnessEnv: grokNeedsHarnessIsolation,
    applyHarnessEnv: applyGrokHarnessIsolationEnv,
    hasActiveIsolation: (options) => isReadOnlyMode(options),
    plan(options) {
      const readOnly = isReadOnlyMode(options);
      const argv = ["--permission-mode", readOnly ? "plan" : "bypassPermissions"];
      const env = {};
      if (readOnly) argv.push("--tools", "read_file,grep,list_dir", "--no-subagents");
      if (readOnly) Object.assign(env, GROK_HARNESS_ISOLATION_ENV);
      return { argv, env };
    },
    applyEnv: (env) => env,
  }),
  imageGenerate: Object.freeze({
    aspectRatios: Object.freeze(["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3", "2:1", "1:2", "19.5:9", "9:19.5", "20:9", "9:20", "auto"]),
    defaultAspectRatio: "auto",
    maxInputs: 3,
    supportsBackground: false,
    countStrategy: "parallel-single-run",
    usesIsolatedPromptFile: true,
    requiresCountMatch: true,
    composeControl: composeGrokImageControl,
    validateOptions: validateGrokImageOptions,
    extractOutputText: extractGrokImageOutputText,
  }),
  invocation: Object.freeze({
    stdinMode: () => "none",
    capturesStderrTail: () => true,
    usesJsonStdout: () => true,
    usesJsonEnvelope: () => true,
    inspectJsonOutput: inspectGrokOutput,
    prepareRun: prepareGrokRun,
    cleanupRun: cleanupGrokRun,
    imageTargetCount: (options) => options.count ?? 1,
    buildInvocation(options, hostIsolation) {
      if (isAnalyzeOperation(options.operation)) {
        throw new PolicyError("mode_unsupported", `mode_unsupported: grok does not support ${options.operation}`);
      }
      if (!options.brief) {
        throw new PolicyError("invalid_mode", "invalid_mode: grok requires a brief file path");
      }
      const promptPath = resolve(options.grokPromptFile ?? options.brief);
      const before = ["--prompt-file", promptPath, "--output-format", "json"];
      if (options.model) before.push("-m", options.model);
      if (options.effort) before.push("--effort", options.effort);
      if (options.cwd) before.push("--cwd", options.cwd);
      return {
        argv: [...before, ...hostIsolation.argv],
        hostIsolation,
      };
    },
  }),
  usage: Object.freeze({
    collectUsage(options, invoked, _env, observation) {
      if (!invoked) return { usage: null, status: "not-invoked" };
      const inspected = observation ?? inspectGrokOutput(options, null);
      return { usage: inspected.usage, status: inspected.status };
    },
  }),
  diagnostics: Object.freeze({
    classifyFailure: classifyGrokFailure,
  }),
  enforcement: GROK_ENFORCEMENT_SPEC,
});
