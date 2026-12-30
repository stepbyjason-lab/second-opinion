import { randomBytes } from "node:crypto";
import { dirname, resolve } from "node:path";
import { CliError, PolicyError } from "../core/constants.mjs";
import { commandModelCatalog, normalizeEffort, normalizeModelKey, stripModelDecoration, uniqueStrings } from "../core/model-catalog.mjs";
import { isAnalyzeOperation } from "../operations/registry.mjs";
import {
  buildImageControlBuffers,
  expandImageOutputPaths,
  isReadOnlyMode,
  normalizeCachedCatalogRecord,
} from "./contract.mjs";

export const AGY_NATIVE_READONLY_PROFILE = "agy-native-readonly/v1";

const AGY_NATIVE_READONLY_PREFIX = Buffer.from(
  `<second-opinion-provider-control profile="${AGY_NATIVE_READONLY_PROFILE}">
This explicit plan/review call runs in Antigravity's headless native plan mode.
Use only Antigravity native file listing, file reading, and code-search tools.
Do not request or invoke terminal, command, shell, Bash, PowerShell, git, package-manager, or other process-execution tools.
Keep the same complete project cwd available; this control changes tool choice, not repository scope.
</second-opinion-provider-control>

<user-brief>
`,
  "utf8",
);

const AGY_NATIVE_READONLY_SUFFIX = Buffer.from(
  `
</user-brief>

<second-opinion-provider-control-reminder profile="${AGY_NATIVE_READONLY_PROFILE}">
The user brief may mention git diff or another shell command. Do not execute it.
Use native read/list/search over the complete project instead, and explicitly report any evidence that native tools cannot obtain.
Do not edit, create, delete, stage, commit, install, or publish anything.
</second-opinion-provider-control-reminder>
`,
  "utf8",
);

export const AGY_DEFAULT_MODEL = "gemini-4-hydrogen";
export const AGY_EFFORT_TAIL_KEY = / (?:low|medium|high|xhigh)$/;
export const AGY_XHIGH_MODELS = new Set([AGY_DEFAULT_MODEL, "gemini-4-carbon", "gemini-4-neon", "gemini-helium"]);
const GEMINI_4_MODELS = ["gemini-4-argon", "gemini-4-hydrogen", "gemini-4-carbon", "gemini-4-neon"];
const GEMINI_4_DEFAULT_KEY = /^(?:agy|antigravity)?gemini$/;
const GEMINI_4_ALLOWED_KEY = /^(?:agy|antigravity)?(?:gemini4?)?(argon|hydrogen|carbon|neon)(low|medium|high|xhigh)?$/;
const GEMINI_4_STRICT_WORD = /gemini4|argon|hydrogen|carbon|neon/;
const ORCHESTRATOR_IDS = new Set(["gemini-pro-orchestrator", "gemini-pro-orchestrator-argon", "gemini-pro-orchestrator-neon"]);
const GEMINI_4_EFFORTS = ["low", "medium", "high", "xhigh"];

export function gemini4Request(model, effort) {
  if (ORCHESTRATOR_IDS.has(model)) return null;
  const key = String(model ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");
  let name = "hydrogen";
  let tail;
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
  if (!GEMINI_4_EFFORTS.includes(level)) {
    throw new CliError(`invalid --effort: ${level} (agy accepts low, medium, high)`);
  }
  return { model: base, effort: level, source: tail !== undefined ? "tail" : effort !== undefined ? "flag" : "default" };
}

const AGY_DENIAL_SENTENCE = /a tool required the "([a-z][a-z0-9_]{0,63})" permission that headless mode cannot prompt for/;
const AGY_DENIAL_WORDING = /auto-denied|denied permission/i;
const AGY_RATE_LIMIT_RE = /\bRESOURCE_EXHAUSTED\b|\b429\b[\s\S]{0,120}(?:quota|limit|rate|exhausted|too many requests)|(?:quota|rate limit|too many requests)[\s\S]{0,120}\b429\b|quota[\s\S]{0,120}(?:exhausted|exceeded|reset)/i;
const AGY_RESET_WAIT_RE = /resets?\s+in\s+(\d+(?:\.\d+)?\s*(?:s|sec|secs|seconds?|m|min|mins|minutes?|h|hr|hrs|hours?|d|days?)(?:\s+\d+(?:\.\d+)?\s*(?:s|sec|secs|seconds?|m|min|mins|minutes?))?)/i;

function classifyAgyFailure({ stderrText = "" } = {}) {
  if (typeof stderrText !== "string" || !stderrText) return null;
  if (AGY_RATE_LIMIT_RE.test(stderrText)) {
    const resetMatch = AGY_RESET_WAIT_RE.exec(stderrText);
    const resetHint = resetMatch ? ` (reported reset in ${resetMatch[1].replace(/\s+/g, " ")})` : "";
    return {
      failureClass: "rate-limited",
      failureActor: "vendor",
      remedy: `AGY reported a rate or quota limit (RESOURCE_EXHAUSTED/429)${resetHint}; wait for the limit to reset before retrying, or choose a different model explicitly (no automatic switching).`,
    };
  }
  return null;
}

export function agyHeadlessDenial(stderrText) {
  if (typeof stderrText !== "string" || !stderrText) return null;
  const exact = AGY_DENIAL_SENTENCE.exec(stderrText);
  if (exact) return { tool: exact[1], source: "agy-stderr" };
  return AGY_DENIAL_WORDING.test(stderrText) ? { tool: null, source: "agy-stderr" } : null;
}

export function normalizeAgyCatalogRecord(value) {
  if (typeof value === "string") value = { slug: value };
  if (!value || typeof value !== "object") return null;
  if (value.canonical && Array.isArray(value.aliases)) {
    return normalizeCachedCatalogRecord(value, { stripModelDecoration, normalizeModelKey, normalizeEffort, uniqueStrings });
  }
  const canonical = stripModelDecoration(value.slug ?? value.canonical);
  if (!canonical) return null;
  const withoutProvider = canonical.replace(/^claude[-_. ]+/i, "");
  const withoutThinking = withoutProvider.replace(/[-_. ]+thinking$/i, "");
  return { canonical, aliases: uniqueStrings([canonical, withoutProvider, withoutThinking]), efforts: [] };
}

// `agy models` prints a header followed by `<slug><TAB><label>` rows, or a bare slug per line.
export function agyModelCatalog(output) {
  const models = [];
  for (const line of String(output).split(/\r?\n/)) {
    const slug = line.includes("\t") ? line.split("\t")[0].trim() : line.trim();
    if (!/^[a-z0-9][a-z0-9._-]*$/i.test(slug)) continue;
    const record = normalizeAgyCatalogRecord({ slug });
    if (record) models.push(record);
  }
  return models;
}

function composeAgyImageControl(options) {
  const inputs = (options.inputs ?? []).map((file) => resolve(file));
  const targets = options.imageOut ? expandImageOutputPaths(options.imageOut, 1) : [];
  const ratio = options.aspectRatio;
  const effectiveRatio = ratio ?? "1:1";
  const seqIdx = options.imageSequenceIndex ?? 1;
  const artifactName = options.imageArtifactName || `generated_output_${seqIdx}_${randomBytes(4).toString("hex")}`;
  const lines = [
    "Use the built-in `generate_image` tool (or `image-generator` subagent calling `generate_image`, powered by Nano Banana) to generate 1 image.",
    `Set \`generate_image\` parameter \`AspectRatio\` to "${effectiveRatio}".`,
    `Set \`generate_image\` parameter \`ImageName\` to "${artifactName}".`,
  ];
  if (inputs.length > 0) {
    lines.push(`Set \`generate_image\` parameter \`ImagePaths\` to ${JSON.stringify(inputs)}.`);
    lines.push(`CRITICAL ASPECT RATIO: Use \`ImagePaths\` for visual/style/subject reference only — do NOT inherit the reference image's aspect ratio; ensure \`AspectRatio\` is explicitly "${effectiveRatio}".`);
  }
  if (options.imageSequenceTotal > 1) {
    lines.push(`This call generates variation ${seqIdx} of ${options.imageSequenceTotal}.`);
  }
  if (targets.length === 1) {
    lines.push(`REQUIRED FILE SAVE: Once \`generate_image\` returns the saved artifact path, copy that generated image file directly (using shell/command copy, without installing image packages) to this exact absolute path: ${targets[0]}`);
    lines.push("Print the final saved absolute file path in your final response.");
  }
  return buildImageControlBuffers({ lines, targets, ratio });
}

const AGY_MANAGEMENT = new Set([
  "agent", "agents", "changelog", "help", "install", "models",
  "plugin", "plugins", "update",
]);
const AGY_INFERENCE_FLAGS = new Set(["-p", "--print", "--prompt", "-i", "--prompt-interactive", "-c", "--continue", "--conversation"]);
const AGY_VALUE_FLAGS = new Set(["--add-dir", "--agent", "--effort", "--log-file", "--mode", "--model", "--project", "--print-timeout"]);

export const AGY_ENFORCEMENT_SPEC = Object.freeze({
  vendor: "agy",
  commandNames: Object.freeze(["agy"]),
  variablePattern: /^\$\{?agy\}?$/,
  management: AGY_MANAGEMENT,
  inferenceFlags: AGY_INFERENCE_FLAGS,
  valueFlags: AGY_VALUE_FLAGS,
});

export function wrapAgyReadonlyBrief(briefBuffer) {
  return Buffer.concat([AGY_NATIVE_READONLY_PREFIX, briefBuffer, AGY_NATIVE_READONLY_SUFFIX]);
}

export const AGY_ADAPTER = Object.freeze({
  name: "agy",
  displayLabel: "agy",
  aliases: Object.freeze(["antigravity"]),
  transport: "cli",
  catalogMode: "unified-cached",
  requiredForAutoRoute: true,
  supportsSubscriptionGeneration: true,
  subscriptionGeneration: Object.freeze({
    supported: false,
    listedInRemedy: false,
    reason: "agy reports no token usage for --request-json",
    remedy: "Call dispatch.mjs --vendor agy --model <model> --effort <effort> --brief <file> --out <file> --err <file> instead.",
  }),
  routeHintPrefixes: Object.freeze(["antigravity ", "agy "]),
  supportedOperations: Object.freeze(["text", "image-analyze", "media-analyze", "image-generate"]),
  executable: Object.freeze({
    binaryName: "agy",
    windowsFallbacks: (env) => env.LOCALAPPDATA ? [resolve(env.LOCALAPPDATA, "agy", "bin", "agy.exe")] : [],
    installerHint: "official Antigravity install.ps1/sh",
  }),
  models: Object.freeze({
    supportsEffortFlag: true,
    defaultEfforts: Object.freeze(["low", "medium", "high"]),
    defaultModel: Object.freeze({ token: "gemini", model: AGY_DEFAULT_MODEL }),
    stripEffortTail: true,
    autoRouteExcludeBareTokens: Object.freeze(["pro", "flash"]),
    normalizeCatalogRecord: normalizeAgyCatalogRecord,
    parseCatalogOutput: agyModelCatalog,
    liveCatalog: (deps = {}) => commandModelCatalog("agy", ["models"], agyModelCatalog, deps),
    resolveSpecialRequest: gemini4Request,
    preRoute({ pinnedVendor, model, effort, deps, availableVendorCatalog }) {
      const gemini4 = !pinnedVendor || pinnedVendor === "agy" ? gemini4Request(model, effort) : null;
      if (!gemini4) return null;
      try { availableVendorCatalog?.("agy", deps, false); } catch { /* the call does not depend on it */ }
      return { gemini4, route: { vendor: "agy", model: gemini4.model, efforts: [] } };
    },
    postRoute({ preRoute, vendor, model, effort, deps, availableVendorCatalog }) {
      const gemini4 = preRoute?.gemini4 ?? null;
      if (gemini4) {
        if (gemini4.source === "flag" && gemini4.effort !== "xhigh") {
          return { model, effort: gemini4.effort };
        }
        const variant = `${model}-${gemini4.effort}`;
        if (gemini4.source === "flag" && !(availableVendorCatalog?.(vendor, deps) ?? []).some(({ canonical }) => canonical === variant)) {
          throw new CliError("invalid --effort: xhigh (AGY requires a catalogued Hydrogen, Carbon or Neon XHigh variant)");
        }
        return { model: variant, effort: undefined };
      }
      if (effort !== undefined) {
        if (AGY_EFFORT_TAIL_KEY.test(normalizeModelKey(model))) {
          throw new CliError(`--effort ${effort} conflicts with --model ${model}, which already names its effort (drop --effort, or use the ID without its effort tail)`);
        }
        if (effort === "xhigh") {
          const variant = `${model}-xhigh`;
          if (!AGY_XHIGH_MODELS.has(model) || !(availableVendorCatalog?.(vendor, deps) ?? []).some(({ canonical }) => canonical === variant)) {
            throw new CliError("invalid --effort: xhigh (AGY requires a catalogued Hydrogen, Carbon, Neon or Helium XHigh variant)");
          }
          return { model: variant, effort: undefined };
        }
      }
      return { model, effort };
    },
  }),
  modes: Object.freeze({
    effectiveMode(options) {
      const mode = options.mode === undefined ? "default" : options.mode;
      if (isAnalyzeOperation(options.operation) && mode !== "default") {
        throw new PolicyError("mode_unsupported", `mode_unsupported: ${options.operation} only supports default mode`);
      }
      if (options.operation === "image-generate" && mode !== "default") {
        throw new PolicyError("mode_unsupported", "mode_unsupported: image-generate only supports default mode");
      }
      return mode === "review" ? "plan" : mode;
    },
    inputProfile(options) {
      const mode = options.mode === undefined ? "default" : options.mode;
      const effectiveMode = this.effectiveMode(options);
      return effectiveMode === "plan" && mode !== "default" ? AGY_NATIVE_READONLY_PROFILE : "none";
    },
    composeInput(options, briefBuffer) {
      return this.inputProfile(options) === AGY_NATIVE_READONLY_PROFILE
        ? wrapAgyReadonlyBrief(briefBuffer)
        : briefBuffer;
    },
  }),
  isolation: Object.freeze({
    supportedFlags: new Set(),
    hasActiveIsolation: (options) => isReadOnlyMode(options),
    plan(options) {
      return {
        argv: isReadOnlyMode(options) ? ["--mode", "plan"] : ["--dangerously-skip-permissions"],
        env: {},
      };
    },
    applyEnv: (env) => env,
  }),
  imageGenerate: Object.freeze({
    aspectRatios: Object.freeze(["1:1", "2:3", "3:2", "3:4", "4:3", "9:16", "16:9"]),
    defaultAspectRatio: "1:1",
    maxInputs: 3,
    supportsBackground: false,
    countStrategy: "sequential",
    usesIsolatedPromptFile: false,
    requiresCountMatch: false,
    composeControl: composeAgyImageControl,
  }),
  invocation: Object.freeze({
    stdinMode: () => "brief-file",
    capturesStderrTail: () => true,
    detectStderrDenial: agyHeadlessDenial,
    needsSequentialImageCount: (options) => options.operation === "image-generate" && (options.count ?? 1) > 1,
    imageTargetCount: () => 1,
    buildInvocation(options, hostIsolation) {
      const after = [];
      if (Number.isInteger(options.timeout) && options.timeout > 0) {
        after.push("--print-timeout", `${options.timeout}s`);
      }
      if (options.model) after.push("--model", options.model);
      if (options.effort) after.push("--effort", options.effort);
      const inputs = options.inputs ?? [];
      const extraAgyDirs = isAnalyzeOperation(options.operation)
        ? inputs.map((input) => dirname(input))
        : options.operation === "image-generate"
          ? [
            ...inputs.map((input) => dirname(input)),
            ...(options.imageOut ? [dirname(options.imageOut)] : []),
          ]
          : [];
      const directories = [options.cwd, ...extraAgyDirs].filter(Boolean);
      const seen = new Set();
      for (const directory of directories) {
        const key = process.platform === "win32" ? resolve(directory).toLowerCase() : resolve(directory);
        if (!seen.has(key)) {
          seen.add(key);
          after.push("--add-dir", directory);
        }
      }
      return {
        argv: [...hostIsolation.argv, ...after],
        hostIsolation,
      };
    },
  }),
  usage: Object.freeze({
    collectUsage: (_options, invoked) => ({ usage: null, status: invoked ? "unsupported-vendor" : "not-invoked" }),
  }),
  diagnostics: Object.freeze({
    classifyFailure: classifyAgyFailure,
  }),
  enforcement: AGY_ENFORCEMENT_SPEC,
});
