import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { MAX_VENDOR_USAGE_BYTES, PolicyError } from "../core/constants.mjs";
import { readBoundedRegularFile } from "../core/io-guards.mjs";
import { isReadOnlyMode } from "./contract.mjs";

const OWNED_DEVIN_TEMP_ROOT = Symbol("ownedDevinTempRoot");

// Config JSON files stay in scripts/ root because existing bundle tests check ./devin-*.json directly.
export const DEVIN_ISOLATION_CONFIG = fileURLToPath(new URL("../devin-isolated-config.json", import.meta.url));
export const DEVIN_READONLY_CONFIG = fileURLToPath(new URL("../devin-readonly-config.json", import.meta.url));

function prepareDevinRun(options) {
  if (options.devinTranscript) return options;
  const devinTempRoot = mkdtempSync(join(tmpdir(), "second-opinion-devin-"));
  return { ...options, devinTempRoot, devinTranscript: join(devinTempRoot, "conversation.json"), [OWNED_DEVIN_TEMP_ROOT]: true };
}

function cleanupDevinRun(options) {
  if (!options?.[OWNED_DEVIN_TEMP_ROOT] || !options.devinTempRoot) return;
  try { rmSync(options.devinTempRoot, { recursive: true, force: true }); } catch { /* best effort */ }
}

export function inspectDevinTranscript(options) {
  if (!options.devinTranscript) return { usage: null, status: "read-failed" };
  const transcript = readBoundedRegularFile(options.devinTranscript, MAX_VENDOR_USAGE_BYTES);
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

const DEVIN_UPGRADE_PRO_RE = /\bUpgrade to Pro\b|requires?\s+(?:a\s+)?(?:Devin\s+)?Pro\s+(?:plan|subscription)/i;

function classifyDevinFailure({ stderrText = "" } = {}) {
  if (typeof stderrText === "string" && DEVIN_UPGRADE_PRO_RE.test(stderrText)) {
    return {
      failureClass: "auth-failed",
      failureActor: "user",
      remedy: "Devin reported that this model or feature requires a Pro subscription (Upgrade to Pro); check your Devin plan and model access.",
    };
  }
  return null;
}

export const DEVIN_ADAPTER = Object.freeze({
  name: "devin",
  displayLabel: "devin",
  aliases: Object.freeze([]),
  transport: "cli",
  catalogMode: "direct-only",
  requiredForAutoRoute: false,
  supportsSubscriptionGeneration: false,
  subscriptionGeneration: null,
  routeHintPrefixes: Object.freeze([]),
  supportedOperations: Object.freeze(["text"]),
  executable: Object.freeze({
    binaryName: "devin",
    windowsFallbacks: (env) => env.LOCALAPPDATA ? [resolve(env.LOCALAPPDATA, "devin", "cli", "bin", "devin.exe")] : [],
    installerHint: "official Devin installer",
  }),
  models: Object.freeze({
    supportsEffortFlag: false,
  }),
  modes: Object.freeze({
    effectiveMode(options) {
      const mode = options.mode === undefined ? "default" : options.mode;
      if (options.operation !== "text") {
        throw new PolicyError("mode_unsupported", "mode_unsupported: devin supports text only");
      }
      return mode === "plan" || mode === "review" ? mode : "default";
    },
    inputProfile: () => "none",
  }),
  isolation: Object.freeze({
    supportedFlags: new Set(),
    hasActiveIsolation: () => true,
    plan(options) {
      const argv = [
        "--config",
        isReadOnlyMode(options) ? DEVIN_READONLY_CONFIG : DEVIN_ISOLATION_CONFIG,
        "--permission-mode",
        "dangerous",
      ];
      return { argv, env: {} };
    },
    applyEnv: (env) => env,
  }),
  imageGenerate: null,
  invocation: Object.freeze({
    stdinMode: () => "none",
    capturesStderrTail: () => true,
    prepareRun: prepareDevinRun,
    cleanupRun: cleanupDevinRun,
    buildInvocation(options, hostIsolation) {
      if (options.operation !== "text") {
        throw new PolicyError("mode_unsupported", "mode_unsupported: devin supports text only");
      }
      if (!options.brief) {
        throw new PolicyError("invalid_mode", "invalid_mode: devin requires a brief file path");
      }
      if (!options.devinTranscript) {
        throw new PolicyError("invalid_mode", "invalid_mode: devin requires an internal transcript path");
      }
      const before = ["--prompt-file", resolve(options.brief)];
      if (options.model) before.push("--model", options.model);
      before.push("--export", options.devinTranscript);
      return {
        argv: [...before, ...hostIsolation.argv, "--respect-workspace-trust", "false", "-p"],
        hostIsolation,
      };
    },
  }),
  usage: Object.freeze({
    collectUsage(options, invoked) {
      if (!invoked) return { usage: null, status: "not-invoked" };
      return inspectDevinTranscript(options);
    },
  }),
  diagnostics: Object.freeze({
    classifyFailure: classifyDevinFailure,
  }),
  enforcement: null,
});
