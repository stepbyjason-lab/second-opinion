import { redactDeep, redactSecrets, sanitizeDiagnosticText } from "../core/redact.mjs";

export const MAX_TIMEOUT_SECONDS = 3600;
export const MAX_BACKOFF_MS = 60_000;
export const MAX_HTTP_ERROR_BODY_BYTES = 16 * 1024;
export const MAX_HTTP_ERROR_BODY_TIMEOUT_MS = 5000;
const HTTP_ERROR_BODY_TIMEOUT = Symbol("http_error_body_timeout");
const MAX_REMEDY_LENGTH = 1024;
const BILLING_BODY_RE = /\b(?:insufficient[_\s-]+(?:balance|funds|credits?|quota)|payment[_\s-]+required|billing[_\s-]+(?:required|hard[_\s-]+limit|limit[_\s-]+reached)|exceeded your current quota|out of credits|no remaining credits|credit balance is too low|top up your balance)\b/i;

export class GenerationDispatchError extends Error {
  constructor(message, {
    statusCode = null,
    retryable = false,
    code = "provider_error",
    failureClass = "unclassified",
    failureActor = "caller",
    remedy = "Inspect the configured stderr sink; no diagnosis was inferred.",
    retryAfterMs = 0,
    retryAfter = { observed: false, value: null },
    attempts = 1,
    attemptLog = [],
  } = {}) {
    super(message);
    this.name = "GenerationDispatchError";
    this.statusCode = statusCode;
    this.retryable = retryable;
    this.code = code;
    this.failureClass = failureClass;
    this.failureActor = failureActor;
    this.remedy = remedy;
    this.retryAfterMs = retryAfterMs;
    this.retryAfter = retryAfter;
    this.attempts = attempts;
    this.attemptLog = attemptLog;
  }
}

function emptyResponseFailure(message, remedy = "The provider returned no usable text; retry the same provider after backoff.") {
  return new GenerationDispatchError(message, {
    retryable: true,
    code: "vendor_error",
    failureClass: "vendor-error",
    failureActor: "vendor",
    remedy,
  });
}

function invalidResponseFailure(message, remedy = "The provider response did not contain a text string; inspect the provider response shape before retrying.") {
  return new GenerationDispatchError(message, {
    code: "invalid_response",
    failureClass: "invalid-response",
    failureActor: "vendor",
    remedy,
  });
}


function observeRetryAfter(response, now = Date.now()) {
  const getHeader = response?.headers?.get;
  if (typeof getHeader !== "function") return { observed: false, value: null, milliseconds: 0 };
  let value;
  try { value = getHeader.call(response.headers, "retry-after"); }
  catch { return { observed: false, value: null, milliseconds: 0 }; }
  if (value === null) return { observed: true, value: null, milliseconds: 0 };
  const raw = String(value);
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return { observed: true, value: raw, milliseconds: Math.ceil(seconds * 1000) };
  }
  const date = Date.parse(raw);
  return {
    observed: true,
    value: raw,
    milliseconds: Number.isFinite(date) ? Math.max(0, date - now) : 0,
  };
}

function billingFailure(status, retryAfter, remedy) {
  return new GenerationDispatchError(`HTTP ${status}`, {
    statusCode: status,
    retryable: false,
    code: "billing_required",
    failureClass: "auth-failed",
    failureActor: "user",
    remedy,
    retryAfter,
  });
}

function cancelReaderBestEffort(reader) {
  try {
    const pending = reader?.cancel?.();
    if (pending && typeof pending.catch === "function") pending.catch(() => {});
  } catch { /* Do not block error classification. */ }
}

// Read an error response body up to `limit` bytes (default 16 KiB) and `timeoutMs` (default 5000ms)
// strictly for classification; never copy raw body text into message, remedy, stderr, or receipts.
async function readBoundedErrorBody(response, limit = MAX_HTTP_ERROR_BODY_BYTES, options = {}) {
  if (!response || typeof response !== "object") return "";
  const rawTimeoutMs = options?.timeoutMs;
  const budgetMs = Number.isFinite(rawTimeoutMs) ? rawTimeoutMs : MAX_HTTP_ERROR_BODY_TIMEOUT_MS;
  const setTimeoutFn = options?.setTimeout ?? setTimeout;
  const clearTimeoutFn = options?.clearTimeout ?? clearTimeout;
  let timer;
  let reader = null;
  let timedOut = false;
  let cancelNeeded = false;
  let settled = false;
  const deadline = new Promise((resolve) => {
    if (budgetMs <= 0) {
      timedOut = true;
      resolve(HTTP_ERROR_BODY_TIMEOUT);
      return;
    }
    timer = setTimeoutFn(() => {
      if (settled) return;
      timedOut = true;
      cancelNeeded = true;
      resolve(HTTP_ERROR_BODY_TIMEOUT);
    }, Math.max(1, budgetMs));
    timer?.unref?.();
  });
  const race = (promise) => Promise.race([promise, deadline]);
  try {
    reader = response.body?.getReader?.() ?? null;
    if (budgetMs <= 0) {
      if (reader) cancelNeeded = true;
      return "";
    }
    if (reader) {
      const chunks = [];
      let total = 0;
      for (;;) {
        const part = await race(reader.read());
        if (part === HTTP_ERROR_BODY_TIMEOUT || timedOut) {
          cancelNeeded = true;
          return "";
        }
        if (part?.done) break;
        const value = Buffer.isBuffer(part?.value) ? part.value : Buffer.from(part?.value ?? []);
        const remaining = limit - total;
        if (remaining <= 0) {
          cancelNeeded = true;
          break;
        }
        if (value.length > remaining) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
          cancelNeeded = true;
          break;
        }
        chunks.push(value);
        total += value.length;
      }
      return Buffer.concat(chunks, total).toString("utf8");
    }
    if (typeof response.text === "function") {
      const raw = await race(response.text());
      if (raw === HTTP_ERROR_BODY_TIMEOUT || timedOut) return "";
      return Buffer.from(String(raw), "utf8").subarray(0, limit).toString("utf8");
    }
  } catch { /* Fall back to HTTP status code alone when body read fails. */ }
  finally {
    settled = true;
    if (timer !== undefined) clearTimeoutFn(timer);
    if (cancelNeeded && reader) cancelReaderBestEffort(reader);
  }
  return "";
}

function classifyHttpFailure(response, now, { bodyText = "", classifyProviderError = null } = {}) {
  const status = response.status;
  const retryAfter = observeRetryAfter(response, now);
  if (typeof classifyProviderError === "function") {
    let custom = null;
    try { custom = classifyProviderError(response, bodyText, retryAfter); } catch { custom = null; }
    if (custom && typeof custom === "object") {
      const retryable = custom.retryable === true;
      const remedyText = typeof custom.remedy === "string"
        ? sanitizeDiagnosticText(custom.remedy, [], MAX_REMEDY_LENGTH)
        : "";
      return new GenerationDispatchError(`HTTP ${status}`, {
        statusCode: status,
        retryable,
        retryAfterMs: retryable ? retryAfter.milliseconds : 0,
        retryAfter,
        code: closedValue(custom.code, FAILURE_CODES, "http_error"),
        failureClass: closedValue(custom.failureClass, FAILURE_CLASSES, "unclassified"),
        failureActor: closedValue(custom.failureActor, FAILURE_ACTORS, "caller"),
        remedy: remedyText || "Inspect process stderr; no diagnosis was inferred.",
      });
    }
  }
  if (status === 402) {
    return billingFailure(
      status,
      retryAfter,
      "The provider requires payment or an active subscription; check billing and plan status before retrying.",
    );
  }
  if (status === 401 || status === 403) {
    return new GenerationDispatchError(`HTTP ${status}`, {
      statusCode: status,
      code: "auth_failed",
      failureClass: "auth-failed",
      failureActor: "user",
      remedy: "The provider credential is missing, expired, or unauthorized; verify the documented environment variable and reissue it if needed.",
      retryAfter,
    });
  }
  if (status === 429) {
    if (typeof bodyText === "string" && BILLING_BODY_RE.test(bodyText)) {
      return billingFailure(
        status,
        retryAfter,
        "The provider reported insufficient balance or credits; recharge or check billing before retrying.",
      );
    }
    return new GenerationDispatchError("HTTP 429", {
      statusCode: status,
      retryable: true,
      retryAfterMs: retryAfter.milliseconds,
      retryAfter,
      code: "rate_limited",
      failureClass: "rate-limited",
      failureActor: "vendor",
      remedy: "Wait for the provider limit to recover, then retry the same provider.",
    });
  }
  if (status >= 500 && status <= 599) {
    return new GenerationDispatchError(`HTTP ${status}`, {
      statusCode: status,
      retryable: true,
      retryAfterMs: retryAfter.milliseconds,
      retryAfter,
      code: "vendor_error",
      failureClass: "vendor-error",
      failureActor: "vendor",
      remedy: "The provider returned a transient server error; retry the same provider after backoff.",
    });
  }
  if (status === 404 || status === 410) {
    return new GenerationDispatchError(`HTTP ${status}`, {
      statusCode: status,
      code: "model_unavailable",
      failureClass: "model-unavailable",
      failureActor: "vendor",
      remedy: "The requested provider model is unavailable or retired; verify that exact model with the provider before retrying.",
      retryAfter,
    });
  }
  if (status === 400 || status === 422) {
    return new GenerationDispatchError(`HTTP ${status}`, {
      statusCode: status,
      code: "payload_incompatible",
      failureClass: "payload-incompatible",
      failureActor: "dispatcher",
      remedy: "The provider rejected this adapter payload shape; update the provider adapter before retrying the unchanged request.",
      retryAfter,
    });
  }
  return new GenerationDispatchError(`HTTP ${status}`, {
    statusCode: status,
    code: "http_error",
    failureClass: "bad-invocation",
    failureActor: "caller",
    remedy: "Correct the request parameters for this provider before retrying.",
    retryAfter,
  });
}


// Redact before normalizing whitespace and truncating: a key cut by the
// 300-character limit would no longer match and would survive as a prefix.
// Normalizing after redaction cannot rebuild a key: any whitespace variant of a
// key was already found in the normalized view.
function safeError(error, secrets = []) {
  return redactSecrets(error?.message ?? error?.code ?? "provider failure", secrets).replace(/[\x00-\x1f\x7f\s]+/g, " ").slice(0, 300);
}

// Structured failure fields come from a closed vocabulary. They are checked, never
// redacted: a value outside the list becomes the fallback, so no provider text (or a
// non-string such as an object whose property names carry a key) can ride in them,
// and redaction cannot rewrite a real code such as invalid_request.
const FAILURE_CODES = new Set([
  "unsupported_capability", "adapter_unsupported", "attribution_unavailable", "auth_failed", "billing_required", "connect_timeout", "dispatch_failed",
  "env_file_error", "http_error", "invalid_request", "invalid_response", "model_mismatch", "model_unavailable",
  "network_error", "oversized_response", "payload_incompatible", "provider_error", "rate_limited", "read_timeout",
  "streaming_unsupported", "subscription_failed", "timeout", "unclassified", "unsupported_provider", "vendor_error",
]);
const FAILURE_CLASSES = new Set([
  "attribution-unavailable", "auth-failed", "bad-invocation", "invalid-response", "model-unavailable",
  "no-output-timeout", "oversized-response", "payload-incompatible", "rate-limited", "unclassified",
  "unknown-vendor", "unsupported-capability", "vendor-error",
]);
const FAILURE_ACTORS = new Set(["caller", "dispatcher", "user", "vendor"]);
function closedValue(value, allowed, fallback) {
  return typeof value === "string" && allowed.has(value) ? value : fallback;
}

// The one exit for failures (thrown error, response file, stderr, both receipts). It reads the caught
// error without changing it and builds a fresh error: structured fields are checked
// against their closed vocabulary, and only the three free-text fields (message,
// remedy, Retry-After value) go through redaction. The stack is recreated from the
// redacted message. `overrides` carries values the dispatcher adds at the exit.
function sanitizedFailure(error, secrets = [], overrides = {}) {
  const source = { ...overrides };
  const pick = (key) => (key in source ? source[key] : error?.[key]);
  const failure = new GenerationDispatchError(safeError(error, secrets), {
    statusCode: Number.isInteger(error?.statusCode) ? error.statusCode : null,
    retryable: error?.retryable === true,
    code: closedValue(error?.code, FAILURE_CODES, "dispatch_failed"),
    failureClass: closedValue(error?.failureClass, FAILURE_CLASSES, "unclassified"),
    failureActor: closedValue(error?.failureActor, FAILURE_ACTORS, "caller"),
    remedy: sanitizeDiagnosticText(
      typeof error?.remedy === "string" ? error.remedy : "Inspect process stderr; no diagnosis was inferred.",
      secrets,
      MAX_REMEDY_LENGTH,
    ) || "Inspect process stderr; no diagnosis was inferred.",
    retryAfterMs: Number(error?.retryAfterMs) || 0,
    retryAfter: safeRetryAfter(error?.retryAfter, secrets),
    attempts: Math.max(1, Number(pick("attempts")) || 1),
    attemptLog: Array.isArray(pick("attemptLog"))
      ? pick("attemptLog").map((row) => ({ ...redactDeep(row, secrets), failureClass: row?.failureClass == null ? null : closedValue(row.failureClass, FAILURE_CLASSES, "unclassified") }))
      : [],
  });
  const lensId = pick("lensId");
  if (lensId !== undefined) failure.lensId = typeof lensId === "string" ? redactSecrets(lensId, secrets) : null;
  const reportedModel = pick("reportedModel");
  if (reportedModel !== undefined) {
    failure.reportedModel = typeof reportedModel === "string" && reportedModel.trim()
      ? (sanitizeDiagnosticText(reportedModel.trim(), secrets, MAX_REMEDY_LENGTH) || null)
      : null;
  }
  const resolvedModel = pick("resolvedModel");
  if (resolvedModel !== undefined) {
    failure.resolvedModel = typeof resolvedModel === "string" && resolvedModel.trim()
      ? (sanitizeDiagnosticText(resolvedModel.trim(), secrets, MAX_REMEDY_LENGTH) || null)
      : null;
  }
  const maxCompletionTokens = pick("maxCompletionTokens");
  if (maxCompletionTokens !== undefined) failure.maxCompletionTokens = Number(maxCompletionTokens);
  return failure;
}

function safeRetryAfter(retryAfter, secrets = []) {
  const observed = retryAfter?.observed === true;
  const value = observed && retryAfter?.value !== null && retryAfter?.value !== undefined
    ? redactSecrets(retryAfter.value, secrets)
    : null;
  return { observed, value };
}


export {
  FAILURE_ACTORS,
  FAILURE_CLASSES,
  FAILURE_CODES,
  classifyHttpFailure,
  closedValue,
  emptyResponseFailure,
  invalidResponseFailure,
  observeRetryAfter,
  readBoundedErrorBody,
  redactDeep,
  redactSecrets,
  safeError,
  safeRetryAfter,
  sanitizedFailure,
};

export function timeoutFailure(actor, phase) {
  if (actor === "caller") {
    return new GenerationDispatchError("generation deadline expired", {
      retryable: false,
      code: "timeout",
      failureClass: "no-output-timeout",
      failureActor: "caller",
      remedy: "Increase timeout_seconds or split the request into smaller work.",
    });
  }
  if (actor === "dispatcher") {
    return new GenerationDispatchError("generation cost backstop reached", {
      retryable: false,
      code: "timeout",
      failureClass: "no-output-timeout",
      failureActor: "dispatcher",
      remedy: "Split the work into smaller requests or ask for a shorter response before retrying.",
    });
  }
  return new GenerationDispatchError(phase === "connect" ? "first response payload timed out" : "response payload fell silent", {
    retryable: true,
    code: phase === "connect" ? "connect_timeout" : "read_timeout",
    failureClass: "no-output-timeout",
    failureActor: "vendor",
    remedy: "Increase silence_timeout_seconds or retry the same provider after the silence clears.",
  });
}
