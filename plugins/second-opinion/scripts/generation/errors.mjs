export const MAX_TIMEOUT_SECONDS = 3600;
export const MAX_BACKOFF_MS = 60_000;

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

function classifyHttpFailure(response, now) {
  const status = response.status;
  const retryAfter = observeRetryAfter(response, now);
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


function redactSecrets(text, secrets = []) {
  const value = String(text);
  let view = "";
  const from = [];
  const to = [];
  for (let index = 0; index < value.length;) {
    let next = index + 1;
    if (/\s/.test(value[index])) {
      while (next < value.length && /\s/.test(value[next])) next += 1;
      view += " ";
    } else {
      view += value[index];
    }
    from.push(index);
    to.push(next);
    index = next;
  }
  const needles = new Set();
  for (const secret of secrets) {
    if (secret) needles.add(String(secret).replace(/\s+/g, " "));
  }
  const spans = [];
  for (const needle of needles) {
    if (!needle) continue;
    for (let at = view.indexOf(needle); at !== -1; at = view.indexOf(needle, at + 1)) spans.push([at, at + needle.length]);
  }
  if (spans.length === 0) return value;
  spans.sort((left, right) => left[0] - right[0]);
  const merged = [];
  for (const [start, end] of spans) {
    const last = merged.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  let result = "";
  let cursor = 0;
  for (const [start, end] of merged) {
    result += `${value.slice(cursor, from[start])}[REDACTED]`;
    cursor = to[end - 1];
  }
  return `${result}${value.slice(cursor)}`;
}

function redactDeep(value, secrets) {
  if (typeof value === "string") return redactSecrets(value, secrets);
  if (Array.isArray(value)) return value.map((item) => redactDeep(item, secrets));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactDeep(item, secrets)]));
  }
  return value;
}

// Redact before normalizing whitespace and truncating: a key cut by the
// 300-character limit would no longer match and would survive as a prefix.
// Normalizing after redaction cannot rebuild a key: any whitespace variant of a
// key was already found in the normalized view.
function safeError(error, secrets = []) {
  return redactSecrets(error?.message ?? error?.code ?? "provider failure", secrets).replace(/\s+/g, " ").slice(0, 300);
}

// Structured failure fields come from a closed vocabulary. They are checked, never
// redacted: a value outside the list becomes the fallback, so no provider text (or a
// non-string such as an object whose property names carry a key) can ride in them,
// and redaction cannot rewrite a real code such as invalid_request.
const FAILURE_CODES = new Set([
  "unsupported_capability", "adapter_unsupported", "attribution_unavailable", "auth_failed", "connect_timeout", "dispatch_failed",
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
    remedy: redactSecrets(typeof error?.remedy === "string" ? error.remedy : "Inspect process stderr; no diagnosis was inferred.", secrets),
    retryAfterMs: Number(error?.retryAfterMs) || 0,
    retryAfter: safeRetryAfter(error?.retryAfter, secrets),
    attempts: Math.max(1, Number(pick("attempts")) || 1),
    attemptLog: Array.isArray(pick("attemptLog"))
      ? pick("attemptLog").map((row) => ({ ...redactDeep(row, secrets), failureClass: row?.failureClass == null ? null : closedValue(row.failureClass, FAILURE_CLASSES, "unclassified") }))
      : [],
  });
  const lensId = pick("lensId");
  if (lensId !== undefined) failure.lensId = typeof lensId === "string" ? redactSecrets(lensId, secrets) : null;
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
