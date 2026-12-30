import { MAX_BRIEF_BYTES, MAX_VENDOR_USAGE_BYTES } from "../core/constants.mjs";
import {
  GenerationDispatchError,
  emptyResponseFailure,
  invalidResponseFailure,
  timeoutFailure,
} from "./errors.mjs";

export const MAX_ACCEPTED_RESPONSE_BYTES = 16 * 1024 * 1024;
export const MAX_MODEL_LIST_BYTES = 4 * 1024 * 1024;
export const MODEL_LIST_TIMEOUT_MS = 10_000;

function timeoutSignal(milliseconds, deps = {}) {
  const controller = new AbortController();
  let expired = false;
  const timer = (deps.setTimeout ?? setTimeout)(() => {
    expired = true;
    controller.abort();
  }, Math.max(1, milliseconds));
  timer.unref?.();
  return {
    signal: controller.signal,
    expired: () => expired,
    clear: () => (deps.clearTimeout ?? clearTimeout)(timer),
  };
}

function remainingMilliseconds(request, deps) {
  if (request.callerDeadlineMs === null) return Number.POSITIVE_INFINITY;
  return Math.max(0, request.callerDeadlineMs - (deps.now ?? Date.now)());
}

function timeoutBoundary(request, deps, phase, includeSilence = true) {
  const now = (deps.now ?? Date.now)();
  const silenceDeadlineMs = includeSilence ? request.timing.silenceDeadlineMs : Number.POSITIVE_INFINITY;
  const callerDeadlineMs = request.timing.callerDeadlineMs ?? Number.POSITIVE_INFINITY;
  const costDeadlineMs = request.timing.costDeadlineMs;
  const actor = silenceDeadlineMs <= callerDeadlineMs && silenceDeadlineMs <= costDeadlineMs
    ? "vendor"
    : callerDeadlineMs < costDeadlineMs ? "caller" : "dispatcher";
  const deadlineMs = actor === "vendor" ? silenceDeadlineMs : actor === "caller" ? callerDeadlineMs : costDeadlineMs;
  return {
    actor,
    deadlineMs,
    milliseconds: Math.max(0, deadlineMs - now),
    error: timeoutFailure(actor, phase),
  };
}

function resetSilenceClock(request, observedAtMs) {
  request.timing.lastPayloadAtMs = observedAtMs;
  request.timing.silenceDeadlineMs = observedAtMs + request.silenceTimeoutMs;
}

function isTransportHeartbeat(payload) {
  const marker = payload?.type ?? payload?.event ?? payload?.kind;
  return typeof marker === "string" && /^(?:heartbeat|ping|keep-?alive)$/i.test(marker.trim());
}

async function readStreamChunk(reader, request, deps, phase = "read") {
  let timer;
  try {
    const boundary = timeoutBoundary(request, deps, phase);
    if (boundary.milliseconds <= 0) throw boundary.error;
    return await Promise.race([
      reader.read(),
      new Promise((_, reject) => {
        timer = (deps.setTimeout ?? setTimeout)(
          () => reject(boundary.error),
          Math.max(1, boundary.milliseconds),
        );
        timer.unref?.();
      }),
    ]);
  } finally { if (timer) (deps.clearTimeout ?? clearTimeout)(timer); }
}

async function consumeSse(response, parseEvent, onChunk, request, deps) {
  if (!response.body?.getReader) throw new GenerationDispatchError("streaming response body is unavailable", { code: "streaming_unsupported" });
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let text = "";
  let finishReason = null;
  let model = null;
  let usage = null;
  let done = false;
  let totalBytes = 0;
  let incompleteFrameBytes = 0;
  let acceptedBytes = 0;
  let sawTextString = false;
  let failed = true;
  const providerStopSignals = { finish_reason: null, finishReason: null, incomplete_details: null };
  try {
    for (;;) {
      const part = await readStreamChunk(reader, request, deps);
      if (part.done) break;
      const bytes = part.value?.byteLength ?? 0;
      totalBytes += bytes;
      if (totalBytes > MAX_VENDOR_USAGE_BYTES) {
        throw new GenerationDispatchError("stream data exceeds the 64MB limit", {
          code: "oversized_response",
          failureClass: "oversized-response",
          failureActor: "vendor",
          remedy: "Reduce max_completion_tokens or request a smaller response; oversized responses are not retried.",
        });
      }
      let lastNewline = -1;
      for (let index = 0; index < bytes; index += 1) if (part.value[index] === 0x0a) lastNewline = index;
      incompleteFrameBytes = lastNewline >= 0 ? bytes - lastNewline - 1 : incompleteFrameBytes + bytes;
      if (incompleteFrameBytes > MAX_BRIEF_BYTES) {
        throw new GenerationDispatchError("stream frame exceeds the 8MB limit", {
          code: "oversized_response",
          failureClass: "oversized-response",
          failureActor: "vendor",
          remedy: "Request a smaller response; oversized frames are not retried.",
        });
      }
      buffer += decoder.decode(part.value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (payload === "[DONE]") { done = true; continue; }
        if (!payload) continue;
        let parsed;
        try { parsed = JSON.parse(payload); }
        catch {
          throw new GenerationDispatchError("invalid SSE JSON payload", {
            code: "invalid_response",
            failureClass: "invalid-response",
            failureActor: "vendor",
            remedy: "The provider returned malformed streaming data; inspect the provider status before retrying.",
          });
        }
        // A non-empty, non-heartbeat SSE payload is the liveness signal.
        // Content usefulness is deliberately not judged.
        if (!isTransportHeartbeat(parsed)) resetSilenceClock(request, (deps.now ?? Date.now)());
        const event = parseEvent(parsed);
        if (typeof event.text === "string") {
          sawTextString = true;
          acceptedBytes += Buffer.byteLength(event.text, "utf8");
          if (acceptedBytes > MAX_ACCEPTED_RESPONSE_BYTES) {
            throw new GenerationDispatchError("accepted response exceeds the 16MB buffer limit", {
              code: "oversized_response",
              failureClass: "oversized-response",
              failureActor: "vendor",
              remedy: "Reduce max_completion_tokens or request a smaller response; oversized responses are not retried.",
            });
          }
          text += event.text;
          onChunk?.(event.text);
        }
        finishReason = event.finishReason ?? finishReason;
        model = event.model ?? model;
        usage = event.usage ?? usage;
        if (event.providerStopSignals) {
          for (const key of Object.keys(providerStopSignals)) {
            if (event.providerStopSignals[key] !== null && event.providerStopSignals[key] !== undefined) {
              providerStopSignals[key] = event.providerStopSignals[key];
            }
          }
        }
        done ||= event.done === true;
      }
    }
    if (!sawTextString) throw invalidResponseFailure("stream response text is missing or is not a string");
    if (!text.trim()) throw emptyResponseFailure("stream returned no text");
    failed = false;
    const rawStopReason = providerStopSignals.finish_reason
      ?? providerStopSignals.finishReason
      ?? providerStopSignals.incomplete_details?.reason
      ?? finishReason;
    const normalizedStopReason = typeof rawStopReason === "string" ? rawStopReason.toLowerCase() : null;
    return {
      text,
      finishReason,
      model,
      usage,
      truncatedSuspected: providerStopSignals.incomplete_details !== null
        || normalizedStopReason === "length"
        || normalizedStopReason === "max_tokens"
        || (!done && !finishReason),
      providerStopSignals,
    };
  } finally {
    if (failed) {
      try { await reader.cancel(); } catch { /* the bounded stream failure remains primary */ }
    }
  }
}

async function readJsonResponse(response, request, deps) {
  if (!response.body?.getReader) {
    throw new GenerationDispatchError("response body is unavailable", {
      code: "invalid_response",
      failureClass: "invalid-response",
      failureActor: "vendor",
      remedy: "The provider returned an unreadable response body.",
    });
  }
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  let failed = true;
  try {
    for (;;) {
      const part = await readStreamChunk(reader, request, deps);
      if (part.done) break;
      const value = Buffer.from(part.value);
      bytes += value.length;
      if (bytes > MAX_ACCEPTED_RESPONSE_BYTES) {
        throw new GenerationDispatchError("response exceeds the 16MB buffer limit", {
          code: "oversized_response",
          failureClass: "oversized-response",
          failureActor: "vendor",
          remedy: "Reduce max_completion_tokens or request a smaller response; oversized responses are not retried.",
        });
      }
      chunks.push(value);
      // Non-streaming response bodies can still arrive incrementally.  Count
      // non-whitespace body bytes as the same meaningful liveness signal used
      // by streaming transports, without treating empty framing as progress.
      if (value.toString("utf8").trim()) resetSilenceClock(request, (deps.now ?? Date.now)());
    }
    let parsed;
    try { parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
    catch {
      throw new GenerationDispatchError("invalid JSON response", {
        code: "invalid_response",
        failureClass: "invalid-response",
        failureActor: "vendor",
        remedy: "The provider returned malformed JSON; inspect provider status before retrying.",
      });
    }
    failed = false;
    return parsed;
  } finally {
    if (failed) {
      try { await reader.cancel(); } catch { /* bounded failure remains primary */ }
    }
  }
}


async function fetchModelListJson(url, { headers = {}, request = null, timeoutMs = MODEL_LIST_TIMEOUT_MS, maxBytes = MAX_MODEL_LIST_BYTES } = {}, deps = {}) {
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new GenerationDispatchError("fetch is unavailable", { code: "adapter_unsupported" });
  }
  let budgetMs = timeoutMs;
  if (request?.timing) {
    budgetMs = Math.min(budgetMs, timeoutBoundary(request, deps, "connect", false).milliseconds);
  } else if (request && request.callerDeadlineMs !== undefined && request.callerDeadlineMs !== null) {
    budgetMs = Math.min(budgetMs, remainingMilliseconds(request, deps));
  }
  if (budgetMs <= 0) {
    throw new GenerationDispatchError("model list request timed out", { code: "connect_timeout" });
  }
  const timer = timeoutSignal(budgetMs, deps);
  let abortListener = null;
  const aborted = new Promise((_, reject) => {
    abortListener = () => reject(new GenerationDispatchError("model list request timed out", { code: "connect_timeout" }));
    if (timer.signal.aborted) abortListener();
    else timer.signal.addEventListener("abort", abortListener, { once: true });
  });
  let reader = null;
  let cancelNeeded = false;
  try {
    let response;
    try {
      response = await Promise.race([
        fetchImpl(url, { method: "GET", headers, signal: timer.signal, redirect: "error" }),
        aborted,
      ]);
    } catch (error) {
      if (error instanceof GenerationDispatchError) throw error;
      if (error?.name === "AbortError" && timer.expired()) {
        throw new GenerationDispatchError("model list request timed out", { code: "connect_timeout" });
      }
      throw new GenerationDispatchError(`model list network error: ${error?.name ?? "unknown"}`, { code: "network_error" });
    }
    if (!response?.ok) {
      throw new GenerationDispatchError(`model list HTTP ${response?.status ?? "error"}`, {
        statusCode: Number.isInteger(response?.status) ? response.status : null,
        code: "http_error",
      });
    }
    let text;
    if (response.body?.getReader) {
      reader = response.body.getReader();
      const chunks = [];
      let total = 0;
      for (;;) {
        const part = await Promise.race([reader.read(), aborted]);
        if (part?.done) break;
        const value = Buffer.isBuffer(part?.value) ? part.value : Buffer.from(part?.value ?? []);
        total += value.length;
        if (total > maxBytes) {
          cancelNeeded = true;
          throw new GenerationDispatchError("model list response exceeds byte limit", { code: "oversized_response" });
        }
        chunks.push(value);
      }
      text = Buffer.concat(chunks, total).toString("utf8");
    } else if (typeof response.text === "function") {
      text = String(await Promise.race([response.text(), aborted]));
      if (Buffer.byteLength(text, "utf8") > maxBytes) {
        throw new GenerationDispatchError("model list response exceeds byte limit", { code: "oversized_response" });
      }
    } else {
      throw new GenerationDispatchError("model list response body is unavailable", { code: "invalid_response" });
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new GenerationDispatchError("invalid model list JSON", { code: "invalid_response" });
    }
  } finally {
    if (abortListener) timer.signal.removeEventListener("abort", abortListener);
    timer.clear();
    if (cancelNeeded && reader) {
      try {
        const pending = reader.cancel();
        if (pending && typeof pending.catch === "function") pending.catch(() => {});
      } catch { /* ignore reader cancel errors */ }
    }
  }
}

export {
  consumeSse,
  fetchModelListJson,
  isTransportHeartbeat,
  readJsonResponse,
  readStreamChunk,
  remainingMilliseconds,
  resetSilenceClock,
  timeoutBoundary,
  timeoutSignal,
};
