import {
  GenerationDispatchError,
  MAX_HTTP_ERROR_BODY_BYTES,
  MAX_HTTP_ERROR_BODY_TIMEOUT_MS,
  classifyHttpFailure,
  emptyResponseFailure,
  invalidResponseFailure,
  readBoundedErrorBody,
} from "../../../generation/errors.mjs";
import {
  consumeSse,
  fetchModelListJson,
  readJsonResponse,
  timeoutBoundary,
  timeoutSignal,
} from "../../../generation/stream.mjs";
import { normalizeUsage } from "../../../generation/usage.mjs";

export const OPENAI_PROTOCOL_LEGACY_DEP_KEY = "openAiAdapter";

export function parseOpenAiModelList(data) {
  const entries = Array.isArray(data?.data) ? data.data : null;
  if (!entries) {
    throw new GenerationDispatchError("invalid model list payload", { code: "invalid_response" });
  }
  const seen = new Set();
  const models = [];
  for (const entry of entries) {
    if (typeof entry?.id !== "string") continue;
    const id = entry.id;
    if (!id || /[\s\x00-\x1f\x7f]/.test(id) || seen.has(id)) continue;
    seen.add(id);
    models.push({ canonical: id, aliases: [id], efforts: [] });
  }
  return models;
}

export async function listOpenAiModels(config, deps = {}) {
  const data = await fetchModelListJson(
    `${config.baseUrl}/models`,
    {
      headers: { Authorization: `Bearer ${config.apiKey}` },
      request: deps.request ?? null,
    },
    deps,
  );
  return parseOpenAiModelList(data);
}

export async function openAiAdapter(config, request, deps) {
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") throw new GenerationDispatchError("fetch is unavailable", { code: "adapter_unsupported" });
  let payload = {
    model: config.model,
    messages: [
      ...(request.system ? [{ role: "system", content: request.system }] : []),
      { role: "user", content: request.user },
    ],
    max_tokens: request.maxCompletionTokens,
    stream: request.stream,
  };
  if (typeof config.preparePayload === "function") {
    const next = config.preparePayload(payload, config, request);
    if (next && typeof next === "object") payload = next;
  }
  if (request.stream) payload.stream_options = { include_usage: true };
  const boundary = timeoutBoundary(request, deps, "connect");
  if (boundary.milliseconds <= 0) throw boundary.error;
  const timer = timeoutSignal(boundary.milliseconds, deps);
  let response;
  try {
    response = await fetchImpl(`${config.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${config.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: timer.signal,
      redirect: "error",
    });
  } catch (error) {
    const timedOut = error?.name === "AbortError" && timer.expired();
    if (timedOut) throw boundary.error;
    throw new GenerationDispatchError(`network error: ${error?.name ?? "unknown"}`, {
      retryable: true,
      code: "network_error",
      failureClass: "vendor-error",
      failureActor: "vendor",
      remedy: "The provider connection failed; retry the same provider after backoff.",
    });
  } finally { timer.clear(); }
  if (!response.ok) {
    const errorBoundary = timeoutBoundary(request, deps, "read");
    const bodyText = await readBoundedErrorBody(response, MAX_HTTP_ERROR_BODY_BYTES, {
      timeoutMs: Math.min(errorBoundary.milliseconds, MAX_HTTP_ERROR_BODY_TIMEOUT_MS),
      setTimeout: deps.setTimeout,
      clearTimeout: deps.clearTimeout,
    });
    throw classifyHttpFailure(response, (deps.now ?? Date.now)(), {
      bodyText,
      classifyProviderError: config.classifyHttpError,
    });
  }
  if (request.stream) {
    return await consumeSse(response, (event) => ({
      text: event?.choices?.[0]?.delta?.content,
      finishReason: event?.choices?.[0]?.finish_reason ?? null,
      model: event?.model ?? null,
      usage: normalizeUsage(event?.usage),
      done: Boolean(event?.choices?.[0]?.finish_reason),
      providerStopSignals: {
        finish_reason: event?.choices?.[0]?.finish_reason ?? null,
        finishReason: null,
        incomplete_details: event?.incomplete_details?.reason == null ? null : { reason: event.incomplete_details.reason },
      },
    }), deps.onChunk, request, deps);
  }
  const data = await readJsonResponse(response, request, deps);
  const text = data?.choices?.[0]?.message?.content;
  if (typeof text !== "string") throw invalidResponseFailure("response text is missing or is not a string");
  if (!text.trim()) throw emptyResponseFailure("response returned no text");
  const finishReason = data?.choices?.[0]?.finish_reason ?? null;
  return {
    text,
    model: data.model ?? null,
    usage: normalizeUsage(data.usage),
    finishReason,
    truncatedSuspected: finishReason === "length" || data?.incomplete_details?.reason != null,
    providerStopSignals: {
      finish_reason: finishReason,
      finishReason: null,
      incomplete_details: data?.incomplete_details?.reason == null ? null : { reason: data.incomplete_details.reason },
    },
  };
}
