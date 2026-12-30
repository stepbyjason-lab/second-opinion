import { appendFileSync, closeSync, mkdirSync, openSync, readSync, statSync } from "node:fs";
import { dirname } from "node:path";
import {
  appendPortableReceipt,
  buildPortableReceipt,
  FAILURE_ACTORS,
  FAILURE_CLASSES,
  MAX_FREE_STRING,
  preparePortableUsage,
} from "../portable-receipt.mjs";
import { DISPATCH_MODES, PORTABLE_UNCLASSIFIED_REMEDY } from "./constants.mjs";
import { resolveReceiptSinksFromEnv } from "./io-guards.mjs";
import { redactSecrets, sanitizeDiagnosticText } from "./redact.mjs";

export function resolveReceiptSinks(env = process.env, configPath) {
  return resolveReceiptSinksFromEnv(env, configPath);
}

export function credentialValues(env) {
  return Object.entries(env ?? {})
    .filter(([key, value]) => /(?:API_KEY|TOKEN|SECRET|PASSWORD)$/i.test(key) && typeof value === "string" && value.length > 0)
    .map(([, value]) => value);
}

export function redactEvidenceValue(value, env) {
  return redactSecrets(value, credentialValues(env));
}

export function redactArgv(argv, env) {
  return argv.map((value) => redactEvidenceValue(value, env));
}

export function redactNullable(value, env) {
  return value === null || value === undefined ? null : redactEvidenceValue(value, env);
}

const EXCERPT_SPACE_RUN = /[\s\x00-\x1f\x7f-\x9f]+/g;
const EXCERPT_MARK = " [...] ";

// Redact before the 1024-code-point cap so a cut secret cannot leave fragments, then
// collapse whitespace and control characters (including C1) to single spaces. Callers
// must pass the full un-truncated text; capped captures use a fixed notice instead.
export function answerExcerpt(value, env) {
  const redacted = redactSecrets(value ?? "", credentialValues(env));
  const text = [...redacted.replace(EXCERPT_SPACE_RUN, " ").trim()];
  if (text.length <= MAX_FREE_STRING) return text.join("");
  const headRoom = Math.floor((MAX_FREE_STRING - EXCERPT_MARK.length) / 2);
  const tailRoom = MAX_FREE_STRING - EXCERPT_MARK.length - headRoom;
  return `${text.slice(0, headRoom).join("")}${EXCERPT_MARK}${text.slice(-tailRoom).join("")}`;
}

export function portableVocabulary(value, maximum) {
  if (value === undefined || value === null) return null;
  return typeof value === "string" && value.length > 0 && value.length <= maximum && !/[\x00-\x1f\x7f]/.test(value)
    ? value
    : null;
}

export function warnPortableReceiptFailure(stderr) {
  try {
    stderr.write("dispatch portable receipt write failed\n");
  } catch { /* Warning delivery is fail-open too. */ }
}

export function appendRawReceipt(target, record) {
  mkdirSync(dirname(target), { recursive: true });
  const existing = statSync(target, { throwIfNoEntry: false });
  let separator = "";
  if (existing?.size) {
    const descriptor = openSync(target, "r");
    try {
      const lastByte = Buffer.alloc(1);
      readSync(descriptor, lastByte, 0, 1, existing.size - 1);
      if (lastByte[0] !== 0x0a) separator = "\n";
    } finally {
      closeSync(descriptor);
    }
  }
  appendFileSync(target, `${separator}${JSON.stringify(record)}\n`);
}

export function singleReportedModel(vendorUsage) {
  const models = vendorUsage?.actualModels;
  if (!Array.isArray(models) || models.length !== 1) return null;
  return typeof models[0] === "string" && models[0].trim() ? models[0].trim() : null;
}

export function receiptEvidence(options, invoked, vendorUsage, env = {}) {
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
  const modelRequested = redactNullable(options.requestedModel ?? options.model, env);
  const modelResolved = redactNullable(options.model, env);
  const reportedModel = redactNullable(options.reportedModel ?? null, env);
  const resolvedSinks = sinks ?? resolveReceiptSinks(env);
  try {
    stderr.write(`[dispatch] provider=${options.provider} op=generate model=${modelResolved ?? "-"} exit=${exit} duration=${durationSec.toFixed(3)}s attempts=${options.attempts}\n`);
  } catch { /* summary delivery never changes generation */ }
  try {
    const target = resolvedSinks.receipt;
    if (target) {
      appendRawReceipt(target, {
        schemaVersion: 1,
        ts: new Date().toISOString(),
        transport: "api",
        vendor: null,
        provider: options.provider,
        operation: "generate",
        requestedMode: "default",
        effectiveMode: "default",
        inputProfile: "none",
        modelRequested,
        model: modelResolved,
        requestedModel: modelRequested,
        reportedModel,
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
        // API transport spawns no CLI child, so no host isolation vector applies.
        hostIsolation: { argv: [], env: [] },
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
    const target = resolvedSinks.portableReceipt;
    if (!target) return;
    const prepared = preparePortableUsage(apiPortableUsage(options.usage), options.usage ? "ok" : (exit === 0 ? "not-reported" : "vendor-reported-error"));
    const apiEvidence = {
      ...evidence,
      requestedModel: portableVocabulary(modelRequested, MAX_FREE_STRING),
      reportedModel: portableVocabulary(reportedModel, MAX_FREE_STRING),
    };
    const record = buildPortableReceipt(
      new Date().toISOString(),
      null,
      "generate",
      "default",
      "default",
      "none",
      portableVocabulary(modelRequested, MAX_FREE_STRING),
      portableVocabulary(modelResolved, MAX_FREE_STRING),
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
      apiEvidence,
      null,
      null,
    );
    appendPortableReceipt(target, record);
  } catch {
    warnPortableReceiptFailure(stderr);
  }
}

export function writeCliDispatchReceipts(context, sinks, stderr) {
  const {
    options,
    exit,
    startedAt,
    invoked,
    outputCheckStatus,
    env = process.env,
    vendorObservation = null,
    writers = null,
    internalReceipt = null,
    collectUsage,
    resolveEffectiveMode,
    resolveInputProfile,
    resolveExecutableLabel,
    defaultImageGenerateReceipt,
    callerFilesList,
    sameFileFn,
  } = context;

  const hostIsolation = options.hostIsolation && (invoked || options.dryRun)
    ? options.hostIsolation
    : { argv: [], env: [] };
  const resolved = { ...options, hostIsolation };

  const resolveFailureFields = (opts, code, targetEnv) => {
    if (code === 0) return { failureClass: null, failureActor: null, rawRemedy: null, portableRemedy: null };
    const failureClass = FAILURE_CLASSES.has(opts.failureClass) ? opts.failureClass : "unclassified";
    const failureActor = FAILURE_ACTORS.has(opts.failureActor) ? opts.failureActor : "caller";
    const secrets = credentialValues(targetEnv);
    const portableFallback = PORTABLE_UNCLASSIFIED_REMEDY;
    const rawFallback = opts.err
      ? `Inspect --err (${opts.err}); no diagnosis was inferred.`
      : "No --err file was specified; inspect process stderr; no diagnosis was inferred.";
    const rawRemedy = sanitizeDiagnosticText(opts.remedy ?? rawFallback, secrets, MAX_FREE_STRING) || portableFallback;
    const portableRemedy = sanitizeDiagnosticText(opts.portableRemedy ?? opts.remedy ?? portableFallback, secrets, MAX_FREE_STRING) || portableFallback;
    return { failureClass, failureActor, rawRemedy, portableRemedy };
  };

  const writeRaw = (targetStderr, opts, code, start, didInvoke, checkStatus, targetEnv, obs, targetSinks) => {
    const duration = ((Date.now() - start) / 1000).toFixed(3);
    const rawMode = opts.mode === undefined ? "default" : opts.mode;
    const requestedMode = typeof rawMode === "string" ? rawMode : String(rawMode);
    let effectiveMode = "invalid";
    let inputProfile = "invalid";
    try { effectiveMode = resolveEffectiveMode({ ...opts, mode: rawMode }); } catch { /* Validation errors still need an explicit invalid mode. */ }
    try { inputProfile = resolveInputProfile({ ...opts, mode: rawMode }); } catch { /* Validation errors still need an explicit invalid profile. */ }
    const failure = resolveFailureFields(opts, code, targetEnv);
    const mediaSuffix = opts.mediaInspection?.disclosure ? ` media=${JSON.stringify(opts.mediaInspection.disclosure)}` : "";
    const failureSuffix = code !== 0 ? ` class=${failure.failureClass} actor=${failure.failureActor} remedy=${failure.rawRemedy}` : "";
    targetStderr.write(`[dispatch] vendor=${opts.vendor} op=${opts.operation} mode=${requestedMode}/${effectiveMode} model=${redactNullable(opts.model, targetEnv) ?? "-"} exit=${code} duration=${duration}s${mediaSuffix}${failureSuffix}\n`);
    if (opts.isolationNotice) {
      targetStderr.write(`[dispatch] ${opts.isolationNotice}\n`);
    }
    try {
      const receipt = targetSinks ? targetSinks.receipt : resolveReceiptSinks(targetEnv).receipt;
      if (!receipt) return;
      const files = callerFilesList ? callerFilesList(opts) : [];
      if (sameFileFn && files.some((value) => sameFileFn(receipt, value))) return;
      let vendorUsage = { usage: null, status: "read-failed" };
      try { vendorUsage = collectUsage(opts, didInvoke, targetEnv, obs); } catch { /* Usage is additive; its failure must not suppress the receipt. */ }
      const evidence = receiptEvidence(opts, didInvoke, vendorUsage.usage, targetEnv);
      appendRawReceipt(receipt, {
        schemaVersion: 1,
        ts: new Date().toISOString(),
        transport: "cli",
        vendor: opts.vendor,
        provider: null,
        operation: opts.operation,
        requestedMode,
        effectiveMode,
        inputProfile,
        modelRequested: redactNullable(opts.modelRequested ?? opts.model, targetEnv),
        model: redactNullable(opts.model, targetEnv),
        reportedModel: redactNullable(opts.reportedModel ?? singleReportedModel(vendorUsage.usage), targetEnv),
        effort: redactNullable(opts.effort, targetEnv),
        ...evidence,
        lensId: opts.lensId ?? null,
        exit: code,
        durationSec: Number(duration),
        invoked: didInvoke,
        cwd: opts.cwd,
        outPath: opts.out ?? null,
        errPath: opts.err ?? null,
        pid: process.pid,
        argv: opts.receiptArgv ?? [],
        executable: opts.receiptExecutable ?? resolveExecutableLabel(opts.vendor),
        vendorUsage: vendorUsage.usage,
        vendorUsageStatus: vendorUsage.status,
        outputCheckStatus: checkStatus,
        outputChecks: opts.outputChecks ?? null,
        expectedTotal: opts.expectedTotal ?? null,
        hostIsolation: opts.hostIsolation,
        ...(opts.worktreeObservation ? { worktreeObservation: opts.worktreeObservation } : {}),
        ...(opts.permissionMode ? { permissionMode: opts.permissionMode } : {}),
        ...(opts.vendorDenial ? { vendorDenial: opts.vendorDenial } : {}),
        ...(opts.mediaInspection ? { mediaInspection: opts.mediaInspection } : {}),
        ...(opts.isolationNotice ? { isolationNotice: opts.isolationNotice } : {}),
        ...(opts.operation === "image-generate" ? {
          imageGenerate: opts.imageGenerate ?? (defaultImageGenerateReceipt ? defaultImageGenerateReceipt(opts) : undefined),
          ...(opts.imageEnhanceMeta ? { imageEnhance: opts.imageEnhanceMeta } : {}),
        } : {}),
        attempts: opts.cliAttempts ?? (didInvoke ? 1 : 0),
        attemptWaitsMs: opts.cliAttemptWaitsMs ?? (didInvoke ? [0] : []),
        successfulAttempt: opts.cliSuccessfulAttempt !== undefined ? opts.cliSuccessfulAttempt : (didInvoke && code === 0 ? 1 : null),
        completionTokenLimit: opts.completionTokenLimit ?? { requested: null, status: "not-applicable-cli" },
        failureClass: failure.failureClass,
        failureActor: failure.failureActor,
        remedy: failure.rawRemedy,
      });
    } catch { /* Receipt recording must not affect dispatch. */ }
  };

  const writePortable = (targetStderr, opts, code, start, didInvoke, checkStatus, targetEnv, obs, targetSinks) => {
    try {
      const target = targetSinks ? targetSinks.portableReceipt : resolveReceiptSinks(targetEnv).portableReceipt;
      if (!target) return;
      const duration = Number(((Date.now() - start) / 1000).toFixed(3));
      const rawMode = opts.mode === undefined ? "default" : opts.mode;
      const requestedMode = DISPATCH_MODES.includes(rawMode) ? rawMode : "invalid";
      let effectiveMode = "invalid";
      let inputProfile = "invalid";
      try { effectiveMode = resolveEffectiveMode({ ...opts, mode: rawMode }); } catch { /* closed invalid marker */ }
      try { inputProfile = resolveInputProfile({ ...opts, mode: rawMode }); } catch { /* closed invalid marker */ }
      let observedUsage = { usage: null, status: "read-failed" };
      try { observedUsage = collectUsage(opts, didInvoke, targetEnv, obs); } catch { /* degraded below */ }
      const preparedUsage = preparePortableUsage(observedUsage.usage, observedUsage.status);
      const evidence = {
        ...receiptEvidence(opts, didInvoke, observedUsage.usage, targetEnv),
        reportedModel: portableVocabulary(redactNullable(opts.reportedModel ?? singleReportedModel(observedUsage.usage), targetEnv), MAX_FREE_STRING),
      };
      const failure = resolveFailureFields(opts, code, targetEnv);
      const record = buildPortableReceipt(
        new Date().toISOString(),
        opts.vendor,
        opts.operation,
        requestedMode,
        effectiveMode,
        inputProfile,
        portableVocabulary(redactNullable(opts.modelRequested ?? opts.model, targetEnv), MAX_FREE_STRING),
        portableVocabulary(redactNullable(opts.model, targetEnv), MAX_FREE_STRING),
        portableVocabulary(redactNullable(opts.effort, targetEnv), 64),
        code,
        duration,
        didInvoke,
        Boolean(opts.out),
        Boolean(opts.err),
        preparedUsage.usage,
        preparedUsage.status,
        checkStatus,
        "cli",
        null,
        opts.lensId ?? null,
        opts.cliAttempts ?? (didInvoke ? 1 : 0),
        opts.cliSuccessfulAttempt !== undefined ? opts.cliSuccessfulAttempt : (didInvoke && code === 0 ? 1 : null),
        opts.cliAttemptWaitsMs ?? (didInvoke ? [0] : []),
        opts.completionTokenLimit ?? { requested: null, status: "not-applicable-cli" },
        failure.failureClass,
        failure.failureActor,
        failure.portableRemedy,
        evidence,
        opts.outputChecks ?? null,
        opts.expectedTotal ?? null,
        opts.hostIsolation,
        opts.worktreeObservation ? {
          status: opts.worktreeObservation.status,
          ...(opts.worktreeObservation.status === "changed" ? { pathCount: opts.worktreeObservation.paths.length } : {}),
        } : null,
        opts.permissionMode ?? null,
        opts.vendorDenial ?? null,
        opts.mediaInspection ?? null,
        opts.isolationNotice ?? null,
        opts.operation === "image-generate" && opts.imageEnhanceMeta ? opts.imageEnhanceMeta : null,
      );
      appendPortableReceipt(target, record);
    } catch {
      warnPortableReceiptFailure(targetStderr);
    }
  };

  try {
    (writers?.raw ?? writeRaw)(stderr, resolved, exit, startedAt, invoked, outputCheckStatus, env, vendorObservation, sinks);
  } catch { /* An unexpected raw sink failure cannot affect dispatch or its sibling. */ }
  try {
    (writers?.portable ?? writePortable)(stderr, resolved, exit, startedAt, invoked, outputCheckStatus, env, vendorObservation, sinks);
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
      (writers?.raw ?? writeRaw)({ write: () => true }, resolved, exit, startedAt, invoked, outputCheckStatus, internalEnv, vendorObservation, {
        receipt: internalReceipt,
        portableReceipt: undefined,
      });
    } catch { /* A private usage receipt cannot affect the caller's configured sinks. */ }
  }
}
