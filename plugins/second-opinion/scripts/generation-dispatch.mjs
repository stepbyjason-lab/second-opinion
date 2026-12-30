// Unified text-generation dispatcher used by consumer projects.
//
// Owns HTTP and subscription adapters plus bounded, same-provider retry. Callers
// name one provider; cross-provider routing and budgets remain caller concerns.
// Run `node dispatch.mjs --help` for --request-json response, error, and receipt contracts.
import {
  mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  isMainModule,
} from "./core/constants.mjs";
import { generationPathConfigError } from "./core/io-guards.mjs";
import { run as defaultSubscriptionRun } from "./core/orchestrator.mjs";
import { resolveReceiptSinks, writeApiDispatchReceipts } from "./core/receipt.mjs";
import {
  FAILURE_CLASSES,
  GenerationDispatchError,
  MAX_BACKOFF_MS,
  MAX_TIMEOUT_SECONDS,
  classifyHttpFailure,
  closedValue,
  emptyResponseFailure,
  invalidResponseFailure,
  redactSecrets,
  sanitizedFailure,
  timeoutFailure,
} from "./generation/errors.mjs";
import {
  MAX_ACCEPTED_RESPONSE_BYTES,
  remainingMilliseconds,
  timeoutBoundary,
} from "./generation/stream.mjs";
import {
  HTTP_PROVIDERS,
  loadProviderEnvironment,
  normalizeUsage,
  providerConfig,
  resolveApiModel,
} from "./generation/providers.mjs";
import {
  DEFAULT_PROVIDER_REGISTRY,
} from "./generation/provider-registry.mjs";
import {
  createSubscriptionAdapter,
} from "./generation/subscription-bridge.mjs";

export {
  GenerationDispatchError,
  HTTP_PROVIDERS,
  MAX_ACCEPTED_RESPONSE_BYTES,
  createSubscriptionAdapter,
  loadProviderEnvironment,
};

// Closed failure vocabulary surface kept aligned with generation/errors.mjs
// for source-level contract checks (detailed classification lives in generation/errors.mjs;
// unsupported-capability is reserved in the closed 13-class vocabulary).
const GENERATION_FAILURE_SURFACE = Object.freeze([
  { failureClass: "attribution-unavailable", failureActor: "vendor" },
  { failureClass: "auth-failed", failureActor: "user" },
  { failureClass: "bad-invocation", failureActor: "caller" },
  { failureClass: "invalid-response", failureActor: "vendor" },
  { failureClass: "model-unavailable", failureActor: "vendor" },
  { failureClass: "no-output-timeout", failureActor: "vendor" },
  { failureClass: "no-output-timeout", failureActor: "caller" },
  { failureClass: "no-output-timeout", failureActor: "dispatcher" },
  { failureClass: "oversized-response", failureActor: "vendor" },
  { failureClass: "payload-incompatible", failureActor: "dispatcher" },
  { failureClass: "rate-limited", failureActor: "vendor" },
  { failureClass: "unclassified", failureActor: "caller" },
  { failureClass: "unknown-vendor", failureActor: "caller" },
  { failureClass: "unsupported-capability", failureActor: "caller" },
  { failureClass: "vendor-error", failureActor: "vendor" },
]);
void GENERATION_FAILURE_SURFACE;

const SCHEMA_VERSION = 1;
const DEFAULT_MAX_COMPLETION_TOKENS = 4096;
const DEFAULT_SILENCE_TIMEOUT_SECONDS = 600;
const DEFAULT_MAX_RETRIES = 5;
const MAX_RETRIES = 16;
const INITIAL_BACKOFF_MS = 2_000;
const BACKOFF_MULTIPLIER = 2;

function boundedInteger(value, fallback, minimum, maximum, label) {
  const candidate = value === undefined ? fallback : Number(value);
  if (!Number.isInteger(candidate) || candidate < minimum || candidate > maximum) {
    throw new GenerationDispatchError(`${label} must be an integer from ${minimum} to ${maximum}`, {
      code: "invalid_request", failureClass: "bad-invocation", failureActor: "caller",
      remedy: `Set ${label} to an integer from ${minimum} to ${maximum}.`,
    });
  }
  return candidate;
}

function requiredString(value, label) {
  if (typeof value !== "string" || value.trim() === "" || /[\0]/.test(value)) {
    throw new GenerationDispatchError(`${label} must be a non-empty string`, {
      code: "invalid_request", failureClass: "bad-invocation", failureActor: "caller",
      remedy: `Provide a non-empty ${label} value.`,
    });
  }
  return value;
}


function validateRequest(raw, providerRegistry = DEFAULT_PROVIDER_REGISTRY) {
  const invalidRequest = (message) => new GenerationDispatchError(message, {
    code: "invalid_request",
    failureClass: "bad-invocation",
    failureActor: "caller",
    remedy: "Correct the request JSON using the documented generation schema.",
  });
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw invalidRequest("request must be an object");
  if (raw.schema_version !== SCHEMA_VERSION) throw invalidRequest(`schema_version must be ${SCHEMA_VERSION}`);
  if (raw.operation !== "generate") throw invalidRequest("operation must be generate");
  const entry = typeof raw.provider === "string" ? providerRegistry.get(raw.provider) : null;
  if (entry?.transport === "subscription" && entry.spec.supported === false) {
    throw new GenerationDispatchError(`provider ${raw.provider} is not supported yet on --request-json`, {
      code: "unsupported_capability",
      failureClass: "unsupported-capability",
      failureActor: "caller",
      remedy: entry.spec.remedy ?? `Call dispatch.mjs --vendor ${raw.provider} instead.`,
    });
  }
  if (Object.hasOwn(raw, "budget")) throw invalidRequest("budget is not supported; callers own cross-provider budgets and may set max_retries for this provider");
  let lensId = null;
  if (raw.lens_id !== undefined && raw.lens_id !== null) {
    if (typeof raw.lens_id !== "string" || raw.lens_id.length < 1 || raw.lens_id.length > 64 || /[\x00-\x1f\x7f]/.test(raw.lens_id)) {
      throw invalidRequest("lens_id must be a string of 1 to 64 characters without control characters");
    }
    lensId = raw.lens_id;
  }
  const timeoutSeconds = raw.timeout_seconds === undefined
    ? null
    : boundedInteger(raw.timeout_seconds, null, 1, MAX_TIMEOUT_SECONDS, "timeout_seconds");
  let silenceTimeoutSeconds;
  if (raw.silence_timeout_seconds !== undefined) {
    silenceTimeoutSeconds = boundedInteger(raw.silence_timeout_seconds, null, 1, MAX_TIMEOUT_SECONDS, "silence_timeout_seconds");
  } else {
    const legacySilenceTimeouts = [];
    if (raw.connect_timeout_seconds !== undefined) {
      legacySilenceTimeouts.push(boundedInteger(raw.connect_timeout_seconds, null, 1, MAX_TIMEOUT_SECONDS, "connect_timeout_seconds"));
    }
    if (raw.read_timeout_seconds !== undefined) {
      legacySilenceTimeouts.push(boundedInteger(raw.read_timeout_seconds, null, 1, MAX_TIMEOUT_SECONDS, "read_timeout_seconds"));
    }
    silenceTimeoutSeconds = legacySilenceTimeouts.length > 0
      ? Math.max(...legacySilenceTimeouts)
      : DEFAULT_SILENCE_TIMEOUT_SECONDS;
  }
  return {
    provider: requiredString(raw.provider, "provider"),
    model: requiredString(raw.model, "model"),
    system: raw.system == null ? "" : String(raw.system),
    user: requiredString(raw.user, "user"),
    stream: raw.stream === true,
    envFile: raw.env_file ? String(raw.env_file) : null,
    timeoutSeconds,
    silenceTimeoutMs: silenceTimeoutSeconds * 1000,
    maxCompletionTokens: boundedInteger(raw.max_completion_tokens, DEFAULT_MAX_COMPLETION_TOKENS, 1, 1_000_000, "max_completion_tokens"),
    maxRetries: boundedInteger(raw.max_retries, DEFAULT_MAX_RETRIES, 0, MAX_RETRIES, "max_retries"),
    lensId,
    promptSource: raw.prompt_source == null ? null : requiredString(raw.prompt_source, "prompt_source"),
    promptBytes: Buffer.byteLength(`${raw.system == null ? "" : String(raw.system)}${requiredString(raw.user, "user")}`, "utf8"),
    planWarningRequested: Object.hasOwn(raw, "timeout_seconds")
      || Object.hasOwn(raw, "silence_timeout_seconds")
      || Object.hasOwn(raw, "connect_timeout_seconds")
      || Object.hasOwn(raw, "read_timeout_seconds")
      || Object.hasOwn(raw, "max_retries"),
  };
}

function backoffMilliseconds(retryNumber) {
  return Math.min(MAX_BACKOFF_MS, INITIAL_BACKOFF_MS * (BACKOFF_MULTIPLIER ** (retryNumber - 1)));
}

function retryWaitMilliseconds(retryNumber, error, random = Math.random) {
  const planned = backoffMilliseconds(retryNumber);
  // Retry-After is remote-controlled input.  Preserve the contract's accepted
  // 3,600-second value while preventing an unbounded header from owning the
  // local process for days between otherwise bounded attempts.
  const retryAfter = Math.min(
    MAX_TIMEOUT_SECONDS * 1000,
    Math.max(0, Number(error?.retryAfterMs) || 0),
  );
  const hasRetryAfter = retryAfter > 0
    || (error?.retryAfter?.observed === true && error.retryAfter.value !== null);
  const lower = hasRetryAfter ? retryAfter : 0;
  const upper = hasRetryAfter ? Math.max(planned, retryAfter) : planned;
  if (lower === upper) return lower;
  const sample = Math.min(1, Math.max(0, Number(random()) || 0));
  return lower + Math.floor((upper - lower) * sample);
}

function defaultSleep(milliseconds) {
  return new Promise((resolveSleep) => {
    setTimeout(resolveSleep, milliseconds);
  });
}

async function withinWallClockDeadline(promise, boundary, enabled) {
  if (!enabled) return await promise;
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(boundary.error), Math.max(1, boundary.milliseconds));
      }),
    ]);
  } finally { if (timer) clearTimeout(timer); }
}

function classifiedError(error) {
  if (error instanceof GenerationDispatchError) return error;
  const status = Number(error?.statusCode);
  if (status === 401 || status === 402 || status === 403) return classifyHttpFailure({ status }, Date.now());
  if (status === 429 || (status >= 500 && status <= 599)) return classifyHttpFailure({ status }, Date.now());
  // No truncation here: this site has no secret list, so dispatchGeneration's final
  // sanitizedFailure(..., secretValues) (via safeError) redacts and truncates the raw message.
  return new GenerationDispatchError(String(error?.message ?? error?.code ?? "provider failure"), {
    code: "unclassified",
    failureClass: "unclassified",
    failureActor: "caller",
    remedy: "Inspect the configured stderr sink; no diagnosis was inferred.",
  });
}

function retryableFailure(error) {
  if (error?.code === "billing_required") return false;
  if (error?.statusCode === 429 && error?.retryable === false) return false;
  return error?.statusCode === 429
    || (error?.statusCode >= 500 && error?.statusCode <= 599)
    || new Set(["network_error", "connect_timeout", "read_timeout", "vendor_error"]).has(error?.code);
}

function warningForPlan(request) {
  const maximumPlanMs = (request.maxRetries + 1) * request.silenceTimeoutMs;
  return request.timeoutSeconds !== null && request.planWarningRequested && maximumPlanMs > request.timeoutSeconds * 1000
    ? `dispatch generation warning: retry plan worst-case ${Math.ceil(maximumPlanMs / 1000)}s exceeds timeout_seconds=${request.timeoutSeconds}s; the absolute deadline will stop later retries\n`
    : null;
}

function attemptTiming(request, paidStartedAtMs, paidElapsedMs) {
  const costRemainingMs = Math.max(0, (MAX_TIMEOUT_SECONDS * 1000) - paidElapsedMs);
  return {
    callerStartedAtMs: request.startedAtMs,
    callerDeadlineMs: request.callerDeadlineMs,
    paidStartedAtMs,
    costDeadlineMs: paidStartedAtMs + costRemainingMs,
    lastPayloadAtMs: paidStartedAtMs,
    silenceDeadlineMs: paidStartedAtMs + request.silenceTimeoutMs,
  };
}

function paidDurationMs(timing, observedAtMs, error = null) {
  const paidUntilMs = error?.failureClass === "no-output-timeout" && error?.failureActor === "vendor"
    ? Math.min(observedAtMs, timing.silenceDeadlineMs)
    : observedAtMs;
  return Math.max(0, paidUntilMs - timing.paidStartedAtMs);
}

function resolveSubscriptionAdapter(deps, providerRegistry = DEFAULT_PROVIDER_REGISTRY) {
  if (typeof deps.subscriptionAdapter === "function") return deps.subscriptionAdapter;
  const runner = typeof deps.runSubscription === "function"
    ? deps.runSubscription
    : (options, runDeps) => defaultSubscriptionRun(options, {
      ...(deps.spawn ? { spawn: deps.spawn } : {}),
      ...(deps.spawnSync ? { spawnSync: deps.spawnSync } : {}),
      ...(deps.modelCatalogs ? { modelCatalogs: deps.modelCatalogs } : {}),
      ...(deps.providerRegistry?.adapterRegistry ? { registry: deps.providerRegistry.adapterRegistry } : {}),
      ...runDeps,
    });
  return createSubscriptionAdapter(runner, { adapterRegistry: providerRegistry.adapterRegistry });
}

export async function dispatchGeneration(rawRequest, deps = {}) {
  const providerRegistry = deps.providerRegistry ?? DEFAULT_PROVIDER_REGISTRY;
  const request = validateRequest(rawRequest, providerRegistry);
  const env = deps.providerEnvironment ?? loadProviderEnvironment(request.envFile, deps.env ?? process.env);
  const config = providerConfig(request.provider, request.model, env, providerRegistry);
  if (!config.active) {
    const credentialName = config.credentialEnvName ?? "provider credential";
    throw new GenerationDispatchError(`credential environment variable is unavailable: ${credentialName}`, {
      code: "auth_failed",
      failureClass: "auth-failed",
      failureActor: "user",
      remedy: `Set ${config.credentialEnvName ?? "the documented provider credential"} in the selected environment file or process environment.`,
    });
  }
  const stderr = deps.stderr ?? process.stderr;
  const warning = warningForPlan(request);
  if (warning) {
    try { stderr.write(warning); } catch { /* warnings never change dispatch */ }
  }
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? defaultSleep;
  const random = deps.random ?? Math.random;
  const startedAt = now();
  request.startedAtMs = startedAt;
  request.callerDeadlineMs = request.timeoutSeconds === null ? null : startedAt + (request.timeoutSeconds * 1000);
  const secretValues = providerRegistry.collectSecretValues(env);
  let effectiveConfig = config;
  if (config.kind !== "subscription") {
    const lookupTiming = attemptTiming(request, startedAt, 0);
    const resolved = await resolveApiModel(config, request.model, {
      ...deps,
      stderr,
      secretValues,
      request: { ...request, timing: lookupTiming },
    });
    effectiveConfig = resolved.resolvedModel === config.model
      ? config
      : { ...config, model: resolved.resolvedModel };
  }
  const attemptLog = [];
  let waitBeforeMs = 0;
  let lastError = null;
  let paidElapsedMs = 0;
  const maximumAttempts = 1 + request.maxRetries;

  for (let attempt = 1; attempt <= maximumAttempts; attempt += 1) {
    let waitedMs = 0;
    if (waitBeforeMs > 0) {
      const remaining = remainingMilliseconds(request, { now });
      if (request.callerDeadlineMs !== null && remaining < waitBeforeMs) break;
      const waitStartedAt = now();
      await sleep(waitBeforeMs);
      waitedMs = Math.max(0, now() - waitStartedAt);
      if (request.callerDeadlineMs !== null && now() >= request.callerDeadlineMs) break;
    }
    const row = { attempt, waitedMs, outcome: "started", failureClass: null };
    attemptLog.push(row);
    // The first paid attempt shares the request origin so equal caller and
    // silence durations are a real tie, not a race between two Date.now calls.
    const paidStartedAt = attempt === 1 && waitedMs === 0 ? startedAt : now();
    const timing = attemptTiming(request, paidStartedAt, paidElapsedMs);
    let paidRecorded = false;
    try {
      const attemptRequest = {
        ...request,
        timing,
      };
      const hardBoundary = timeoutBoundary(attemptRequest, { now }, "read", false);
      if (hardBoundary.milliseconds <= 0) throw hardBoundary.error;
      attemptRequest.timeoutSeconds = Math.max(1, Math.floor((hardBoundary.deadlineMs - timing.paidStartedAtMs) / 1000));
      attemptRequest.executionTimeoutActor = hardBoundary.actor;
      const attemptChunks = [];
      let bufferedBytes = 0;
      const adapterDeps = {
        ...deps,
        now,
        onChunk: (chunk) => {
          const value = String(chunk);
          bufferedBytes += Buffer.byteLength(value, "utf8");
          if (bufferedBytes > MAX_ACCEPTED_RESPONSE_BYTES) {
            throw new GenerationDispatchError("accepted response exceeds the 16MB buffer limit", {
              code: "oversized_response",
              failureClass: "oversized-response",
              failureActor: "vendor",
              remedy: "Reduce max_completion_tokens or request a smaller response; oversized responses are not retried.",
            });
          }
          attemptChunks.push(value);
        },
      };
      const protocolAdapter = effectiveConfig.kind === "subscription"
        ? resolveSubscriptionAdapter(deps, providerRegistry)
        : (
          deps.protocolAdapters?.[effectiveConfig.kind]
          ?? (effectiveConfig.legacyDepKey ? deps[effectiveConfig.legacyDepKey] : undefined)
          ?? deps[`${effectiveConfig.kind}Adapter`]
          ?? effectiveConfig.invoke
        );
      const pendingResult = protocolAdapter(effectiveConfig, attemptRequest, adapterDeps);
      // Adapters already enforce silence together with caller/cost deadlines.
      // A second wall-clock timer is only needed when a hard deadline is
      // strictly earlier.  Registering it for an exact silence tie lets the
      // wrapper race the adapter and can overwrite the required vendor actor.
      const needsWallClockDeadline = deps.now === undefined && hardBoundary.deadlineMs < timing.silenceDeadlineMs;
      const result = await withinWallClockDeadline(pendingResult, hardBoundary, needsWallClockDeadline);
      paidElapsedMs += paidDurationMs(timing, now());
      paidRecorded = true;
      if (paidElapsedMs >= MAX_TIMEOUT_SECONDS * 1000) throw timeoutFailure("dispatcher", "read");
      if (!result || typeof result.text !== "string") {
        throw invalidResponseFailure("adapter response text is missing or is not a string");
      }
      if (!result.text.trim()) {
        throw emptyResponseFailure("adapter returned no text");
      }
      if (Buffer.byteLength(result.text, "utf8") > MAX_ACCEPTED_RESPONSE_BYTES) {
        throw new GenerationDispatchError("response exceeds the 16MB buffer limit", {
          code: "oversized_response", failureClass: "oversized-response", failureActor: "vendor",
          remedy: "Reduce max_completion_tokens or request a smaller response; oversized responses are not retried.",
        });
      }
      const usage = normalizeUsage(result.usage);
      if (config.kind === "subscription" && (!usage || ![usage.prompt_tokens, usage.completion_tokens, usage.total_tokens].every((value) => Number.isFinite(value) && value >= 0))) {
        throw new GenerationDispatchError("normalized usage is unavailable", {
          code: "attribution_unavailable", failureClass: "attribution-unavailable", failureActor: "vendor",
          remedy: "Use a subscription execution that reports enough model evidence to attribute the response.",
        });
      }
      const reportedModel = typeof result.model === "string" && result.model.trim() ? result.model.trim() : null;
      const acceptedAliases = effectiveConfig.acceptedReportedModels && Object.hasOwn(effectiveConfig.acceptedReportedModels, effectiveConfig.model)
        ? effectiveConfig.acceptedReportedModels[effectiveConfig.model]
        : null;
      const matchesRequestedModel = reportedModel === effectiveConfig.model
        || (reportedModel !== null && Array.isArray(acceptedAliases) && acceptedAliases.includes(reportedModel));
      if (effectiveConfig.kind !== "subscription" && !matchesRequestedModel) {
        const mismatchError = new GenerationDispatchError("provider-reported model does not match the requested model", {
          code: "model_mismatch", failureClass: "vendor-error", failureActor: "vendor",
          remedy: "Use an endpoint that binds and reports the exact requested model; silent substitution is rejected.",
        });
        mismatchError.reportedModel = reportedModel;
        throw mismatchError;
      }
      row.outcome = "success";
      for (const chunk of attemptChunks) deps.onChunk?.(chunk);
      const response = {
        schema_version: SCHEMA_VERSION,
        text: result.text,
        provider: request.provider,
        model: effectiveConfig.model,
        model_reported: reportedModel ? "observed" : "none",
        requested_provider: request.provider,
        requested_model: request.model,
        reported_model: reportedModel,
        finish_reason: result.finishReason ?? null,
        finishReason: result.providerStopSignals?.finishReason ?? null,
        incomplete_details: result.providerStopSignals?.incomplete_details ?? null,
        truncated_suspected: result.truncatedSuspected === true,
        usage,
        attempts: attempt,
      };
      Object.defineProperty(response, "receiptMeta", {
        enumerable: false,
        value: {
          attemptLog,
          successfulAttempt: attempt,
          lensId: request.lensId,
          maxCompletionTokens: request.maxCompletionTokens,
          modelReported: reportedModel ? "observed" : "none",
          model: effectiveConfig.model,
          requestedModel: request.model,
          reportedModel,
          truncatedSuspected: result.truncatedSuspected === true,
          providerStopSignals: result.providerStopSignals ?? { finish_reason: null, finishReason: null, incomplete_details: null },
          promptSource: request.promptSource,
          promptBytes: request.promptBytes,
        },
      });
      return response;
    } catch (caught) {
      const classified = classifiedError(caught);
      if (!paidRecorded) {
        // A vendor silence attempt stops accruing paid execution at its
        // adapter-updated absolute silence deadline. Abort/error propagation
        // after that deadline is dispatcher overhead.
        paidElapsedMs += paidDurationMs(timing, now(), classified);
      }
      const error = paidElapsedMs >= MAX_TIMEOUT_SECONDS * 1000 && classified.failureActor !== "vendor"
        ? timeoutFailure("dispatcher", "read")
        : classified;
      row.outcome = "failure";
      row.failureClass = closedValue(error.failureClass, FAILURE_CLASSES, "unclassified");
      lastError = error;
      if (!retryableFailure(error) || attempt >= maximumAttempts) break;
      waitBeforeMs = retryWaitMilliseconds(attempt, error, random);
      if (request.callerDeadlineMs !== null && remainingMilliseconds(request, { now }) < waitBeforeMs) break;
    }
  }

  const error = lastError ?? (request.callerDeadlineMs !== null
    ? timeoutFailure("caller", "read")
    : timeoutFailure("dispatcher", "read"));
  throw sanitizedFailure(error, secretValues, {
    attempts: Math.max(1, attemptLog.length),
    attemptLog,
    lensId: request.lensId,
    maxCompletionTokens: request.maxCompletionTokens,
    resolvedModel: effectiveConfig.model,
  });
}


export async function executeGenerationCli(argv, deps = {}) {
  const startedAt = Date.now();
  const stderr = deps.stderr ?? process.stderr;
  const validationFailure = (message, responsePath = null) => {
    const payload = {
      error: "invalid_request",
      message,
      failureClass: "bad-invocation",
      failureActor: "caller",
      remedy: "Correct the generation CLI paths or request JSON and retry.",
      stderr: null,
      attempts: 1,
      retryAfter: { observed: false, value: null },
    };
    if (responsePath) {
      try { writeResponseAtomically(responsePath, `${JSON.stringify(payload)}\n`); } catch { /* stderr remains authoritative */ }
    }
    stderr.write(`dispatch validation error: ${message} class=${payload.failureClass} actor=${payload.failureActor} remedy=${payload.remedy}\n`);
    return 2;
  };
  if (argv.length !== 4 || argv[0] !== "--request-json" || argv[2] !== "--response-json") {
    return validationFailure("generation mode requires --request-json <file> --response-json <file>");
  }
  const requestPath = resolve(argv[1]);
  const responsePath = resolve(argv[3]);
  const env = deps.env ?? process.env;
  const receiptSinks = deps.receiptSinks ?? resolveReceiptSinks(env, deps.receiptConfigPath);
  const preliminaryPathError = generationPathConfigError({ requestPath, responsePath }, env, receiptSinks);
  if (preliminaryPathError) {
    return validationFailure(preliminaryPathError);
  }
  let request;
  try { request = JSON.parse(readFileSync(requestPath, "utf8")); }
  catch (error) {
    return validationFailure(`unable to read request JSON (${error.code ?? "invalid_json"})`, responsePath);
  }
  const pathError = generationPathConfigError({
    requestPath,
    responsePath,
    envFile: request?.env_file ? resolve(String(request.env_file)) : undefined,
  }, env, receiptSinks);
  if (pathError) {
    return validationFailure(pathError);
  }
  let loaded = env;
  const providerRegistry = deps.providerRegistry ?? DEFAULT_PROVIDER_REGISTRY;
  const isApiProvider = () => providerRegistry.get(request?.provider)?.transport === "api";
  try {
    loaded = loadProviderEnvironment(request?.env_file ? String(request.env_file) : null, env);
    const result = await dispatchGeneration(request, {
      ...deps,
      providerRegistry,
      providerEnvironment: loaded,
      receiptSinks,
      subscriptionAdapter: resolveSubscriptionAdapter(deps, providerRegistry),
      onChunk: request?.stream === true ? (chunk) => (deps.stdout ?? process.stdout).write(`${JSON.stringify({ type: "chunk", text: chunk })}\n`) : undefined,
    });
    writeResponseAtomically(responsePath, `${JSON.stringify(result)}\n`);
    if (isApiProvider()) {
      const resolvedModel = result.receiptMeta?.model ?? result.model ?? request.model;
      writeApiDispatchReceipts(stderr, {
        provider: request.provider,
        model: resolvedModel,
        requestedModel: result.receiptMeta?.requestedModel ?? request.model,
        reportedModel: result.receiptMeta?.reportedModel ?? result.reported_model ?? null,
        lensId: result.receiptMeta?.lensId ?? null,
        attempts: result.attempts,
        attemptLog: result.receiptMeta?.attemptLog ?? [],
        successfulAttempt: result.receiptMeta?.successfulAttempt ?? result.attempts,
        maxCompletionTokens: result.receiptMeta?.maxCompletionTokens ?? request.max_completion_tokens ?? DEFAULT_MAX_COMPLETION_TOKENS,
        responsePath,
        usage: result.usage,
        modelReported: result.receiptMeta?.modelReported ?? result.model_reported,
        truncatedSuspected: result.receiptMeta?.truncatedSuspected ?? result.truncated_suspected,
        providerStopSignals: result.receiptMeta?.providerStopSignals,
        promptSource: result.receiptMeta?.promptSource ?? request.prompt_source ?? null,
        promptBytes: result.receiptMeta?.promptBytes ?? null,
        retryAfter: { observed: false, value: null },
      }, 0, startedAt, loaded, receiptSinks);
    }
    return 0;
  } catch (caught) {
    const secrets = providerRegistry.collectSecretValues(loaded);
    // Errors raised outside dispatchGeneration reach here too, so the response file,
    // the stderr line and both receipts are built only from this sanitized copy.
    const error = sanitizedFailure(caught, secrets);
    const retryAfter = error.retryAfter;
    const requestedModel = typeof request?.model === "string" ? redactSecrets(request.model, secrets) : null;
    const resolvedModel = error.resolvedModel ?? requestedModel;
    const payload = {
      error: error.code,
      message: error.message,
      failureClass: error.failureClass,
      failureActor: error.failureActor,
      remedy: error.remedy,
      stderr: error.failureClass === "unclassified" ? "process-stderr" : null,
      attempts: error.attempts,
      statusCode: error.statusCode,
      retryAfter,
      requested_model: requestedModel,
      model: resolvedModel,
      reported_model: error.reportedModel ?? null,
    };
    try { writeResponseAtomically(responsePath, `${JSON.stringify(payload)}\n`); } catch { /* primary error wins */ }
    stderr.write(`dispatch generation failed: ${payload.error}: ${payload.message} class=${payload.failureClass} actor=${payload.failureActor} remedy=${payload.remedy}\n`);
    const exit = error?.code === "invalid_request" ? 2 : 4;
    if (isApiProvider()) {
      writeApiDispatchReceipts(stderr, {
        provider: request.provider,
        model: resolvedModel,
        requestedModel,
        reportedModel: error.reportedModel ?? null,
        lensId: error?.lensId ?? request?.lens_id ?? null,
        attempts: payload.attempts,
        attemptLog: error?.attemptLog ?? [],
        successfulAttempt: null,
        maxCompletionTokens: error?.maxCompletionTokens ?? request?.max_completion_tokens ?? DEFAULT_MAX_COMPLETION_TOKENS,
        responsePath,
        usage: null,
        failureClass: payload.failureClass,
        failureActor: payload.failureActor,
        remedy: payload.remedy,
        modelReported: "none",
        truncatedSuspected: null,
        providerStopSignals: { finish_reason: null, finishReason: null, incomplete_details: null },
        promptSource: request?.prompt_source ?? null,
        promptBytes: request && typeof request.user === "string"
          ? Buffer.byteLength(`${request.system == null ? "" : String(request.system)}${request.user}`, "utf8")
          : null,
        retryAfter,
      }, exit, startedAt, loaded, receiptSinks);
    }
    return exit;
  }
}

function writeResponseAtomically(target, data) {
  const temporaryRoot = mkdtempSync(join(dirname(target), ".second-opinion-generation-response-"));
  const temporary = join(temporaryRoot, "response.json");
  try {
    writeFileSync(temporary, data, "utf8");
    renameSync(temporary, target);
  } finally {
    try { rmSync(temporaryRoot, { recursive: true, force: true }); } catch { /* atomic replacement already won or failed */ }
  }
}

function generationUsageText() {
  return [
    "second-opinion generation dispatcher — single-provider HTTP/subscription text generation.",
    "",
    "  node generation-dispatch.mjs --request-json <file> --response-json <file>",
    "  node generation-dispatch.mjs --help",
  ].join("\n");
}

if (isMainModule(import.meta.url)) {
  const cliArgs = process.argv.slice(2);
  if (cliArgs.length === 1 && (cliArgs[0] === "--help" || cliArgs[0] === "-h" || cliArgs[0] === "help")) {
    process.stdout.write(`${generationUsageText()}\n`);
  } else {
    executeGenerationCli(cliArgs)
      .then((code) => { process.exitCode = code; })
      .catch((error) => { process.exitCode = 1; console.error(error); });
  }
}
