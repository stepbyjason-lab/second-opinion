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

export const GEMINI_PROTOCOL_LEGACY_DEP_KEY = "geminiAdapter";

const MAX_MODEL_LIST_PAGES = 10;

export function parseGeminiModelList(data) {
  const entries = Array.isArray(data?.models) ? data.models : null;
  if (!entries) {
    throw new GenerationDispatchError("invalid model list payload", { code: "invalid_response" });
  }
  const seen = new Set();
  const models = [];
  for (const entry of entries) {
    if (!Array.isArray(entry?.supportedGenerationMethods) || !entry.supportedGenerationMethods.includes("generateContent")) {
      continue;
    }
    if (typeof entry?.name !== "string") continue;
    const id = entry.name.replace(/^models\//, "");
    if (!id || /[\s\x00-\x1f\x7f]/.test(id) || seen.has(id)) continue;
    seen.add(id);
    models.push({ canonical: id, aliases: [id], efforts: [] });
  }
  return models;
}

export async function listGeminiModels(config, deps = {}) {
  const seen = new Set();
  const seenTokens = new Set();
  const models = [];
  let pageToken = null;
  for (let page = 0; page < MAX_MODEL_LIST_PAGES; page += 1) {
    const query = pageToken
      ? `pageSize=200&pageToken=${encodeURIComponent(pageToken)}`
      : "pageSize=200";
    const data = await fetchModelListJson(
      `${config.baseUrl}/models?${query}`,
      {
        headers: { "x-goog-api-key": config.apiKey },
        request: deps.request ?? null,
      },
      deps,
    );
    for (const record of parseGeminiModelList(data)) {
      if (seen.has(record.canonical)) continue;
      seen.add(record.canonical);
      models.push(record);
    }
    const nextToken = typeof data?.nextPageToken === "string" && data.nextPageToken.trim()
      ? data.nextPageToken.trim()
      : null;
    if (!nextToken || seenTokens.has(nextToken)) break;
    seenTokens.add(nextToken);
    pageToken = nextToken;
  }
  return models;
}

export function geminiEvent(event) {
  const candidate = event?.candidates?.[0];
  const parts = candidate?.content?.parts;
  return {
    // Parts marked `thought: true` carry the model's reasoning, not the answer.
    // `thoughtSignature` is not that mark.
    text: Array.isArray(parts)
      ? parts.map((part) => typeof part?.text === "string" && !part.thought ? part.text : "").join("")
      : undefined,
    finishReason: candidate?.finishReason ? String(candidate.finishReason).toLowerCase() : null,
    model: event?.modelVersion ?? null,
    usage: normalizeUsage(event?.usageMetadata),
    done: Boolean(candidate?.finishReason),
    providerStopSignals: {
      finish_reason: null,
      finishReason: candidate?.finishReason ?? null,
      incomplete_details: null,
    },
  };
}

export async function geminiAdapter(config, request, deps) {
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") throw new GenerationDispatchError("fetch is unavailable", { code: "adapter_unsupported" });
  let payload = {
    ...(request.system ? { system_instruction: { parts: [{ text: request.system }] } } : {}),
    contents: [{ role: "user", parts: [{ text: request.user }] }],
    generationConfig: { maxOutputTokens: request.maxCompletionTokens },
  };
  if (typeof config.preparePayload === "function") {
    const next = config.preparePayload(payload, config, request);
    if (next && typeof next === "object") payload = next;
  }
  const method = request.stream ? "streamGenerateContent?alt=sse" : "generateContent";
  const boundary = timeoutBoundary(request, deps, "connect");
  if (boundary.milliseconds <= 0) throw boundary.error;
  const timer = timeoutSignal(boundary.milliseconds, deps);
  let response;
  try {
    response = await fetchImpl(`${config.baseUrl}/models/${encodeURIComponent(config.model)}:${method}`, {
      method: "POST",
      headers: { "x-goog-api-key": config.apiKey, "Content-Type": "application/json" },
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
  if (request.stream) return await consumeSse(response, geminiEvent, deps.onChunk, request, deps);
  const data = await readJsonResponse(response, request, deps);
  const event = geminiEvent(data);
  if (typeof event.text !== "string") throw invalidResponseFailure("response text is missing or is not a string");
  if (!event.text.trim()) throw emptyResponseFailure("response returned no text");
  return {
    text: event.text,
    model: event.model,
    usage: event.usage,
    finishReason: event.finishReason,
    truncatedSuspected: event.finishReason === "max_tokens" || event.finishReason === "length",
    providerStopSignals: event.providerStopSignals,
  };
}
