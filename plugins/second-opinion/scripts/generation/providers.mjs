import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  GenerationDispatchError,
  classifyHttpFailure,
  emptyResponseFailure,
  invalidResponseFailure,
} from "./errors.mjs";
import {
  consumeSse,
  readJsonResponse,
  timeoutBoundary,
  timeoutSignal,
} from "./stream.mjs";

export const HTTP_PROVIDERS = Object.freeze({
  openrouter: { kind: "openai", key: "OPENROUTER_API_KEY", model: "OPENROUTER_MODEL", base: "OPENROUTER_BASE_URL", defaultBase: "https://openrouter.ai/api/v1" },
  nvidia_nim: { kind: "openai", key: "NVIDIA_NIM_API_KEY", model: "NVIDIA_NIM_MODEL", base: "NVIDIA_NIM_BASE_URL", defaultBase: "https://integrate.api.nvidia.com/v1" },
  gemini: { kind: "gemini", key: "GEMINI_API_KEY", model: "GEMINI_MODEL", base: "GEMINI_BASE_URL", defaultBase: "https://generativelanguage.googleapis.com/v1beta" },
  mistral: { kind: "openai", key: "MISTRAL_API_KEY", model: "MISTRAL_MODEL", base: "MISTRAL_BASE_URL", defaultBase: "https://api.mistral.ai/v1" },
  github_models: { kind: "openai", key: "GITHUB_MODELS_API_KEY", model: "GITHUB_MODELS_MODEL", base: "GITHUB_MODELS_BASE_URL", defaultBase: "https://models.github.ai/inference" },
  zhipu: { kind: "openai", key: "ZHIPU_API_KEY", model: "ZHIPU_MODEL", base: "ZHIPU_BASE_URL", defaultBase: "https://api.z.ai/api/paas/v4" },
});

const SUBSCRIPTION_PROVIDERS = new Set(["codex", "agy", "claude", "grok"]);


function parseEnvText(text) {
  const parsed = {};
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || !line.includes("=")) continue;
    const separator = line.indexOf("=");
    const key = line.slice(0, separator).trim();
    let value = line.slice(separator + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    else value = value.replace(/\s+#.*$/, "").trim();
    if (key) parsed[key] = value;
  }
  return parsed;
}

export function loadProviderEnvironment(envFile, inherited = process.env) {
  let fromFile = {};
  if (envFile) {
    try { fromFile = parseEnvText(readFileSync(resolve(envFile), "utf8")); }
    catch (error) {
      throw new GenerationDispatchError(`unable to read provider env file (${error.code ?? "read_failed"})`, {
        code: "env_file_error", failureClass: "bad-invocation", failureActor: "caller",
        remedy: "Provide a readable env_file path containing only the documented provider environment names.",
      });
    }
  }
  // Explicit process environment wins, matching ordinary dotenv semantics.
  return { ...fromFile, ...inherited };
}
function providerConfig(provider, model, env) {
  if (SUBSCRIPTION_PROVIDERS.has(provider)) return { provider, model, kind: "subscription", active: true };
  const definition = HTTP_PROVIDERS[provider];
  if (!definition) {
    throw new GenerationDispatchError(`unsupported provider: ${provider}`, {
      code: "unsupported_provider",
      failureClass: "unknown-vendor",
      failureActor: "caller",
      remedy: `Choose one provider from: ${[...Object.keys(HTTP_PROVIDERS), ...SUBSCRIPTION_PROVIDERS].filter((name) => name !== "github_models" && name !== "claude" && name !== "agy").join(", ")}.`,
    });
  }
  const apiKey = String(env[definition.key] ?? "").trim();
  const configuredBase = String(env[definition.base] || definition.defaultBase);
  let baseUrl;
  try {
    const candidate = new URL(configuredBase);
    const trusted = new URL(definition.defaultBase);
    if (candidate.protocol !== "https:" || candidate.origin !== trusted.origin || candidate.username || candidate.password || candidate.search || candidate.hash) throw new Error();
    baseUrl = candidate.href.replace(/\/$/, "");
  } catch {
    throw new GenerationDispatchError(`${definition.base} base URL must use the provider's trusted HTTPS origin`, {
      code: "invalid_request", failureClass: "bad-invocation", failureActor: "caller",
      remedy: `Use the trusted HTTPS origin declared for ${provider}; redirects and credentials in the URL are not accepted.`,
    });
  }
  return {
    provider,
    model,
    kind: definition.kind,
    active: Boolean(apiKey && model),
    reason: apiKey ? null : "missing-api-key",
    apiKey,
    baseUrl,
  };
}

function normalizeUsage(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const prompt = raw.prompt_tokens ?? raw.input_tokens ?? raw.inputTokens ?? raw.promptTokenCount;
  const completion = raw.completion_tokens ?? raw.output_tokens ?? raw.outputTokens ?? raw.candidatesTokenCount;
  const total = raw.total_tokens ?? raw.totalTokens ?? raw.totalTokenCount;
  const normalized = {};
  if (Number.isFinite(prompt)) normalized.prompt_tokens = prompt;
  if (Number.isFinite(completion)) normalized.completion_tokens = completion;
  if (Number.isFinite(total)) normalized.total_tokens = total;
  else if (Number.isFinite(prompt) && Number.isFinite(completion)) normalized.total_tokens = prompt + completion;
  return Object.keys(normalized).length ? normalized : null;
}


async function openAiAdapter(config, request, deps) {
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") throw new GenerationDispatchError("fetch is unavailable", { code: "adapter_unsupported" });
  const payload = {
    model: config.model,
    messages: [
      ...(request.system ? [{ role: "system", content: request.system }] : []),
      { role: "user", content: request.user },
    ],
    max_tokens: request.maxCompletionTokens,
    stream: request.stream,
  };
  if (config.provider === "nvidia_nim" && new Set(["qwen/qwen3.5-397b-a17b", "qwen/qwen3.5-122b-a10b"]).has(config.model)) {
    payload.chat_template_kwargs = { enable_thinking: false };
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
  if (!response.ok) throw classifyHttpFailure(response, (deps.now ?? Date.now)());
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

function geminiEvent(event) {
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

async function geminiAdapter(config, request, deps) {
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") throw new GenerationDispatchError("fetch is unavailable", { code: "adapter_unsupported" });
  const payload = {
    ...(request.system ? { system_instruction: { parts: [{ text: request.system }] } } : {}),
    contents: [{ role: "user", parts: [{ text: request.user }] }],
    generationConfig: { maxOutputTokens: request.maxCompletionTokens },
  };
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
  if (!response.ok) throw classifyHttpFailure(response, (deps.now ?? Date.now)());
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


export {
  SUBSCRIPTION_PROVIDERS,
  geminiAdapter,
  geminiEvent,
  normalizeUsage,
  openAiAdapter,
  parseEnvText,
  providerConfig,
};
