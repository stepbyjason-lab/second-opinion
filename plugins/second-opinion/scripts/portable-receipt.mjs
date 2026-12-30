// Portable receipts are assembled only from the closed, typed arguments below.
// They are not derived by copying or filtering the private receipt. Dispatcher-
// owned locator fields therefore have no input seam here. hostIsolation keeps
// typed posture flags while replacing dispatcher-owned config paths and the
// validated Claude deny-rule vector with stable bundled labels. Free-form vendor vocabulary can still contain sensitive text
// and needs review before sharing.
import { appendFileSync, closeSync, mkdirSync, openSync, readSync, statSync } from "node:fs";
import { basename, dirname } from "node:path";
import { AGY_NATIVE_READONLY_PROFILE, CODEX_AUDIO_DISCLOSURE, CODEX_VIDEO_DISCLOSURE, DISPATCH_MODES, OPERATIONS, VENDORS, reviewerShellDenyRules } from "./vendor-policy.mjs";
import { NO_ISOLATION_NOTICE } from "./core/constants.mjs";

// Shared parser/help/portable boundary prevents divergent acceptance. The token
// length limit is exported for the same reason the count is: the parser rejects
// what exceeds it, so a divergent copy would silently drop whole portable rows.
export const MAX_FREE_STRING = 1024;
export const MAX_EXPECT_OUTPUTS = 12;
// The declared section count may exceed the registration ceiling: declaring more
// than were registered is exactly the partial-registration case this records.
export const MAX_EXPECT_TOTAL = 1000;
const MODES = new Set([...DISPATCH_MODES, "invalid"]);
const PROFILES = new Set(["none", AGY_NATIVE_READONLY_PROFILE, "invalid"]);
const TRANSPORTS = new Set(["cli", "api"]);
const USAGE_SOURCES = new Set(["codex-rollout", "claude-result-json", "grok-result-json", "devin-transcript-json", "api-response"]);
const USAGE_STATUSES = new Set([
  "not-invoked", "ok", "unsupported-vendor", "no-err-file", "no-session-id", "read-failed", "not-regular-file", "file-too-large",
  "no-rollout-file", "ambiguous-rollout-file", "no-token-count", "invalid-token-fields", "output-too-large", "empty-output", "invalid-json",
  "vendor-reported-error", "not-reported", "empty-result", "missing-model-usage", "model-mismatch",
]);
const OUTPUT_STATUSES = new Set(["not-requested", "not-evaluated", "matched", "missing"]);
export const FAILURE_CLASSES = new Set([
  "bad-invocation", "unknown-vendor", "vendor-discovery-unavailable", "vendor-unknown", "vendor-ambiguous",
  "unsupported-capability", "model-unknown", "model-ambiguous", "auth-failed", "executable-not-found",
  "vendor-state-corrupt", "rate-limited", "vendor-error", "no-output-timeout", "vendor-internal-timeout",
  "oversized-response", "invalid-response", "usage-unavailable", "attribution-unavailable",
  "model-unavailable", "payload-incompatible", "unclassified",
]);
export const FAILURE_ACTORS = new Set(["dispatcher", "caller", "user", "vendor"]);
const COMPLETION_STATUSES = new Set(["not-applicable-cli", "applied-unchanged"]);
const USAGE_KEYS = new Set([
  "source", "actualModels", "sessionId", "inputTokens", "cachedInputTokens", "cacheCreationInputTokens", "cacheReadInputTokens", "outputTokens",
  "reasoningOutputTokens", "totalTokens", "totalCostUsd", "contextWindow", "quotaUsedPercent",
]);

export class PortableReceiptError extends Error {
  constructor(code) {
    super("portable receipt unavailable");
    this.name = "PortableReceiptError";
    this.code = code;
  }
}

function invalid() { throw new PortableReceiptError("INVALID_RECORD"); }
function expectedTotalValue(value) {
  if (value === null || value === undefined) return null;
  if (!Number.isInteger(value) || value < 1 || value > MAX_EXPECT_TOTAL) invalid();
  return value;
}
// The invocation vector used to keep caller configuration out or to select the
// vendor's permission/tool posture. Portable rows retain the flags and env but
// replace dispatcher-owned config paths and the validated Claude deny vector
// with stable bundled labels. A valid
// dry-run carries its planned vector. Other pre-spawn failures carry two empty
// arrays. This records dispatcher inputs, not claims about child enforcement.
const MAX_HOST_ISOLATION_ENTRIES = 32;
const MAX_HOST_ISOLATION_ENTRY_BYTES = 512;
function hostIsolationValue(value, vendor) {
  if (value === null || value === undefined) return { argv: [], env: [] };
  if (typeof value !== "object" || Array.isArray(value)) invalid();
  for (const key of Object.keys(value)) if (key !== "argv" && key !== "env") invalid();
  const rawArgv = value.argv;
  if (!Array.isArray(rawArgv)) invalid();
  const projectedArgv = [...rawArgv];
  if (vendor === "claude") {
    const flag = projectedArgv.indexOf("--disallowed-tools");
    if (flag !== -1) {
      if (projectedArgv[flag + 1] !== reviewerShellDenyRules().join(",")) invalid();
      projectedArgv[flag + 1] = "bundled:reviewer-shell-deny-rules";
    }
  }
  const argv = hostIsolationList(projectedArgv);
  if (vendor === "devin") {
    const labels = new Map([
      ["devin-isolated-config.json", "bundled:devin-isolated-config.json"],
      ["devin-readonly-config.json", "bundled:devin-readonly-config.json"],
    ]);
    for (let index = 0; index < argv.length; index += 1) {
      if (argv[index] !== "--config") continue;
      const label = labels.get(basename(argv[index + 1] ?? ""));
      if (!label) invalid();
      argv[index + 1] = label;
    }
  }
  return { argv, env: hostIsolationList(value.env) };
}
function hostIsolationList(value) {
  if (!Array.isArray(value) || value.length > MAX_HOST_ISOLATION_ENTRIES) invalid();
  // Flags and NAME=value pairs are short. The cap only bounds each entry; the
  // dispatcher builds these vectors itself, and nothing here checks their shape.
  return value.map((entry) => string(entry, { max: MAX_HOST_ISOLATION_ENTRY_BYTES }));
}
function string(value, { nullable = false, max = MAX_FREE_STRING } = {}) {
  if (nullable && (value === null || value === undefined)) return null;
  if (typeof value !== "string" || value.length === 0 || value.length > max || /[\x00-\x1f\x7f]/.test(value)) invalid();
  return value;
}
function label(value, allowed) {
  const result = string(value, { max: 64 });
  if (!allowed.has(result)) invalid();
  return result;
}
function finite(value, { nullable = false, maximum = Number.MAX_VALUE } = {}) {
  if (nullable && (value === null || value === undefined)) return null;
  if (!Number.isFinite(value) || value < 0 || value > maximum) invalid();
  return value;
}
function boolean(value) {
  if (typeof value !== "boolean") invalid();
  return value;
}
function integer(value, { nullable = false, maximum = 0xffff_ffff } = {}) {
  if (nullable && (value === null || value === undefined)) return null;
  if (!Number.isInteger(value) || value < 0 || value > maximum) invalid();
  return value;
}
function providerLabel(value) {
  const result = string(value, { max: 64 });
  if (!/^[a-z0-9_]+$/.test(result)) invalid();
  return result;
}
function completionLimit(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  if (Object.keys(value).some((key) => !new Set(["requested", "status"]).has(key))) invalid();
  return {
    requested: finite(value.requested, { nullable: true, maximum: 1_000_000 }),
    status: label(value.status, COMPLETION_STATUSES),
  };
}
// Requested and reported permission mode of a call whose child did not confirm the
// requested one (different, or unconfirmed when no valid mode was reported). The
// reported value is a short mode name or null (none reported, or one that failed the name check);
// nothing else from the child's start event has a place here.
function permissionModeRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  if (Object.keys(value).some((key) => !["requested", "actual", "status"].includes(key))) invalid();
  const actual = string(value.actual, { nullable: true, max: 32 });
  if (actual !== null && !/^[A-Za-z][A-Za-z0-9_-]*$/.test(actual)) invalid();
  return {
    requested: string(value.requested, { max: 32 }),
    actual,
    status: label(value.status, new Set(["different", "unconfirmed"])),
  };
}
// A tool the vendor's stderr reports as auto-denied in headless mode before the
// turn ended without output (detected from the stderr wording). Only the tool
// name is kept; the stderr message names the tool, not the target.
function vendorDenialRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  if (Object.keys(value).some((key) => !["tool", "source"].includes(key))) invalid();
  const tool = string(value.tool, { nullable: true, max: 64 });
  if (tool !== null && !/^[a-z][a-z0-9_]*$/.test(tool)) invalid();
  return { tool, source: label(value.source, new Set(["agy-stderr"])) };
}

const MEDIA_INSPECTION_MODES = new Set(["video-keyframes-audio", "native-audio"]);
const MEDIA_INSPECTION_DISCLOSURES = new Set([CODEX_VIDEO_DISCLOSURE, CODEX_AUDIO_DISCLOSURE]);
const ISOLATION_NOTICES = new Set([NO_ISOLATION_NOTICE]);
const IMAGE_ENHANCE_REASONS = new Set(["default", "cli-flag", "config", "already-wrapped"]);
const IMAGE_ENHANCE_KEYS = new Set(["enabled", "applied", "reason", "template", "templateSha256"]);
function imageEnhanceRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  const keys = Object.keys(value);
  if (keys.length !== IMAGE_ENHANCE_KEYS.size || keys.some((key) => !IMAGE_ENHANCE_KEYS.has(key))) invalid();
  const enabled = boolean(value.enabled);
  const applied = boolean(value.applied);
  const reason = label(value.reason, IMAGE_ENHANCE_REASONS);
  const template = string(value.template, { nullable: true, max: 64 });
  const templateSha256 = string(value.templateSha256, { nullable: true, max: 64 });
  if (template !== null && !/^[a-z0-9-]+@[0-9a-f]{12}$/.test(template)) invalid();
  if (templateSha256 !== null && !/^[0-9a-f]{64}$/.test(templateSha256)) invalid();
  if ((template === null) !== (templateSha256 === null)) invalid();
  if (applied && (!enabled || template === null || templateSha256 === null)) invalid();
  if (!applied && (template !== null || templateSha256 !== null)) invalid();
  if (applied && reason !== "default") invalid();
  if (!enabled && reason !== "cli-flag" && reason !== "config") invalid();
  if (enabled && reason !== "default" && reason !== "already-wrapped") invalid();
  if (template !== null && !template.endsWith(`@${templateSha256.slice(0, 12)}`)) invalid();
  return { enabled, applied, reason, template, templateSha256 };
}
function mediaInspectionRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  if (Object.keys(value).some((key) => !["mode", "disclosure", "keyframesExtracted", "audioAttached"].includes(key))) invalid();
  const mode = label(value.mode, MEDIA_INSPECTION_MODES);
  const disclosure = label(value.disclosure, MEDIA_INSPECTION_DISCLOSURES);
  if ((mode === "video-keyframes-audio") !== (disclosure === CODEX_VIDEO_DISCLOSURE)) invalid();
  return {
    mode,
    disclosure,
    keyframesExtracted: integer(value.keyframesExtracted, { maximum: 64 }),
    audioAttached: boolean(value.audioAttached),
  };
}

function usageRecord(value) {
  if (value === null) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  if (Object.keys(value).some((key) => !USAGE_KEYS.has(key))) invalid();
  const actualModels = value.actualModels === undefined || value.actualModels === null ? null : value.actualModels;
  if (actualModels !== null && (!Array.isArray(actualModels) || actualModels.length === 0 || actualModels.length > 16)) invalid();
  return {
    source: label(value.source, USAGE_SOURCES),
    actualModels: actualModels === null ? null : actualModels.map((model) => string(model)),
    ...(Object.hasOwn(value, "sessionId") ? { sessionId: string(value.sessionId, { max: 128 }) } : {}),
    inputTokens: finite(value.inputTokens, { nullable: true }),
    cachedInputTokens: finite(value.cachedInputTokens, { nullable: true }),
    cacheCreationInputTokens: finite(value.cacheCreationInputTokens, { nullable: true }),
    cacheReadInputTokens: finite(value.cacheReadInputTokens, { nullable: true }),
    outputTokens: finite(value.outputTokens, { nullable: true }),
    reasoningOutputTokens: finite(value.reasoningOutputTokens, { nullable: true }),
    totalTokens: finite(value.totalTokens, { nullable: true }),
    totalCostUsd: finite(value.totalCostUsd, { nullable: true }),
    contextWindow: finite(value.contextWindow, { nullable: true }),
    quotaUsedPercent: finite(value.quotaUsedPercent, { nullable: true }),
  };
}

function outputChecks(value) {
  if (value === null || value === undefined) return null;
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_EXPECT_OUTPUTS) invalid();
  return value.map((check) => {
    if (!check || typeof check !== "object" || Array.isArray(check) || Object.keys(check).some((key) => !["token", "status"].includes(key))) invalid();
    return { token: string(check.token), status: label(check.status, new Set(["matched", "missing"])) };
  });
}

function executionEvidence(value = {}) {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  const allowed = new Set([
    "modelReported", "requestedModel", "reportedModel", "effortRequested", "truncatedSuspected", "promptSource", "promptBytes",
    "finish_reason", "finishReason", "incomplete_details",
  ]);
  if (Object.keys(value).some((key) => !allowed.has(key))) invalid();
  const modelReported = label(value.modelReported ?? "none", new Set(["observed", "none"]));
  const incomplete = value.incomplete_details;
  if (incomplete !== null && incomplete !== undefined) {
    if (!incomplete || typeof incomplete !== "object" || Array.isArray(incomplete)
      || Object.keys(incomplete).some((key) => key !== "reason")) invalid();
  }
  return {
    modelReported,
    ...(Object.hasOwn(value, "requestedModel") ? { requestedModel: string(value.requestedModel, { nullable: true }) } : {}),
    reportedModel: string(value.reportedModel ?? null, { nullable: true }),
    effortRequested: string(value.effortRequested, { nullable: true, max: 64 }),
    truncatedSuspected: value.truncatedSuspected === null || value.truncatedSuspected === undefined
      ? null
      : boolean(value.truncatedSuspected),
    promptSource: string(value.promptSource, { nullable: true }),
    promptBytes: integer(value.promptBytes, { nullable: true }),
    finish_reason: string(value.finish_reason, { nullable: true, max: 128 }),
    finishReason: string(value.finishReason, { nullable: true, max: 128 }),
    incomplete_details: incomplete == null ? null : { reason: string(incomplete.reason, { max: 128 }) },
  };
}

export function preparePortableUsage(value, status) {
  try {
    return { usage: usageRecord(value), status: label(status, USAGE_STATUSES) };
  } catch (error) {
    if (error instanceof PortableReceiptError) return { usage: null, status: "invalid-token-fields" };
    throw error;
  }
}

/**
 * Closed portable receipt emitter. Positional inputs keep the accepted argument
 * set explicit; the returned object is reconstructed key by key.
 */
export function buildPortableReceipt(
  ts,
  vendor,
  operation,
  requestedMode,
  effectiveMode,
  inputProfile,
  modelRequested,
  model,
  effort,
  exit,
  durationSec,
  invoked,
  stdoutDeclared,
  stderrDeclared,
  vendorUsage,
  vendorUsageStatus,
  outputCheckStatus,
  transport = "cli",
  provider = null,
  lensId = null,
  attempts = invoked ? 1 : 0,
  successfulAttempt = invoked && exit === 0 ? 1 : null,
  attemptWaitsMs = invoked ? [0] : [],
  completionTokenLimit = { requested: null, status: "not-applicable-cli" },
  failureClass = null,
  failureActor = null,
  remedy = null,
  evidence = {},
  outputChecksValue = null,
  expectedTotal = null,
  hostIsolation = null,
  worktreeObservation = null,
  permissionMode = null,
  vendorDenial = null,
  mediaInspection = null,
  isolationNotice = null,
  imageEnhance = null,
) {
  const timestamp = string(ts, { max: 32 });
  try { if (new Date(timestamp).toISOString() !== timestamp) invalid(); } catch { invalid(); }
  const exitValue = exit === "timeout" ? "timeout" : exit;
  if (exitValue !== "timeout" && (!Number.isInteger(exitValue) || exitValue < 0 || exitValue > 0xffff_ffff)) invalid();
  const transportValue = label(transport, TRANSPORTS);
  const vendorValue = transportValue === "cli" ? label(vendor, new Set(VENDORS)) : null;
  const providerValue = transportValue === "api" ? providerLabel(provider) : null;
  const operationValue = transportValue === "api" ? label(operation, new Set(["generate"])) : label(operation, new Set(OPERATIONS));
  const attemptsValue = integer(attempts, { maximum: 17 });
  const successfulAttemptValue = integer(successfulAttempt, { nullable: true, maximum: 17 });
  if (successfulAttemptValue !== null && (successfulAttemptValue < 1 || successfulAttemptValue > attemptsValue)) invalid();
  if (!Array.isArray(attemptWaitsMs) || attemptWaitsMs.length !== attemptsValue) invalid();
  const waitValues = attemptWaitsMs.map((value) => finite(value, { maximum: 3_600_000 }));
  if ((failureClass === null) !== (failureActor === null) || (failureClass === null) !== (remedy === null)) invalid();
  const observed = executionEvidence(evidence);
  return {
    schemaVersion: 2,
    receiptKind: "portable",
    ts: timestamp,
    transport: transportValue,
    vendor: vendorValue,
    provider: providerValue,
    operation: operationValue,
    requestedMode: label(requestedMode, MODES),
    effectiveMode: label(effectiveMode, MODES),
    inputProfile: label(inputProfile, PROFILES),
    modelRequested: string(modelRequested, { nullable: true }),
    model: string(model, { nullable: true }),
    effort: string(effort, { nullable: true, max: 64 }),
    ...observed,
    lensId: string(lensId, { nullable: true, max: 64 }),
    exit: exitValue,
    durationSec: finite(durationSec),
    invoked: boolean(invoked),
    outputDeclared: { stdout: boolean(stdoutDeclared), stderr: boolean(stderrDeclared) },
    vendorUsage: usageRecord(vendorUsage),
    vendorUsageStatus: label(vendorUsageStatus, USAGE_STATUSES),
    outputCheckStatus: label(outputCheckStatus, OUTPUT_STATUSES),
    outputChecks: outputChecks(outputChecksValue),
    expectedTotal: expectedTotalValue(expectedTotal),
    hostIsolation: hostIsolationValue(hostIsolation, vendorValue),
    ...(worktreeObservation ? { worktreeObservation: {
      status: label(worktreeObservation.status, new Set(["unchanged", "changed", "unavailable", "failed"])),
      ...(worktreeObservation.status === "changed" ? { pathCount: integer(worktreeObservation.pathCount) } : {}),
    } } : {}),
    ...(permissionMode ? { permissionMode: permissionModeRecord(permissionMode) } : {}),
    ...(vendorDenial ? { vendorDenial: vendorDenialRecord(vendorDenial) } : {}),
    ...(mediaInspection ? { mediaInspection: mediaInspectionRecord(mediaInspection) } : {}),
    ...(isolationNotice ? { isolationNotice: label(isolationNotice, ISOLATION_NOTICES) } : {}),
    ...(imageEnhance ? { imageEnhance: imageEnhanceRecord(imageEnhance) } : {}),
    attempts: attemptsValue,
    attemptWaitsMs: waitValues,
    successfulAttempt: successfulAttemptValue,
    completionTokenLimit: completionLimit(completionTokenLimit),
    failureClass: failureClass === null ? null : label(failureClass, FAILURE_CLASSES),
    failureActor: failureActor === null ? null : label(failureActor, FAILURE_ACTORS),
    remedy: string(remedy, { nullable: true }),
  };
}

export function appendPortableReceipt(target, record) {
  try {
    const serialized = JSON.stringify(record);
    JSON.parse(serialized);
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
    appendFileSync(target, `${separator}${serialized}\n`);
  } catch {
    throw new PortableReceiptError("WRITE_FAILED");
  }
}
