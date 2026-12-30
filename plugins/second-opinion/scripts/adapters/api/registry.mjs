import { validateApiProviderSpec } from "../contract.mjs";
import { OPENAI_PROTOCOL_LEGACY_DEP_KEY, listOpenAiModels, openAiAdapter } from "./protocols/openai.mjs";
import { GEMINI_PROTOCOL_LEGACY_DEP_KEY, geminiAdapter, listGeminiModels } from "./protocols/gemini.mjs";

const NVIDIA_NIM_DISABLE_THINKING_MODELS = new Set([
  "qwen/qwen3.5-397b-a17b",
  "qwen/qwen3.5-122b-a10b",
]);

const GEMINI_RPD_RE = /(?:per[_\s-]?day|\bdaily\b|\brpd\b|requests[_\s-]+per[_\s-]+day|tokens[_\s-]+per[_\s-]+day)/i;
const GEMINI_RPM_RE = /(?:per[_\s-]?minute|\brpm\b|requests[_\s-]+per[_\s-]+minute|tokens[_\s-]+per[_\s-]+minute)/i;

function extractGeminiQuotaText(bodyText) {
  const text = String(bodyText ?? "");
  try {
    const parsed = JSON.parse(text);
    const parts = [];
    if (typeof parsed?.error?.message === "string") parts.push(parsed.error.message);
    const details = Array.isArray(parsed?.error?.details) ? parsed.error.details : [];
    for (const detail of details) {
      const violations = Array.isArray(detail?.violations) ? detail.violations : [];
      for (const violation of violations) {
        if (typeof violation?.quotaId === "string") parts.push(violation.quotaId);
        if (typeof violation?.quotaMetric === "string") parts.push(violation.quotaMetric);
        if (typeof violation?.description === "string") parts.push(violation.description);
      }
    }
    return parts.join("\n");
  } catch {
    // Non-JSON or truncated bodies fall back to raw text strictly for classification.
    return text;
  }
}

function normalizeApiProvider(raw) {
  validateApiProviderSpec(raw);
  const credentialEnvName = raw.credentialEnvName;
  const modelEnvName = raw.modelEnvName;
  const baseUrlEnvName = raw.baseUrlEnvName;
  const defaultBaseUrl = raw.defaultBaseUrl;
  let acceptedReportedModels = null;
  if (raw.acceptedReportedModels) {
    const frozenMap = Object.create(null);
    for (const [key, values] of Object.entries(raw.acceptedReportedModels)) {
      frozenMap[key] = Object.freeze([...values]);
    }
    acceptedReportedModels = Object.freeze(frozenMap);
  }
  return Object.freeze({
    name: raw.name,
    kind: raw.kind,
    credentialEnvName,
    modelEnvName,
    baseUrlEnvName,
    defaultBaseUrl,
    // Backward-compatibility aliases for callers reading legacy HTTP_PROVIDERS keys.
    key: credentialEnvName,
    model: modelEnvName,
    base: baseUrlEnvName,
    defaultBase: defaultBaseUrl,
    listedInRemedy: raw.listedInRemedy !== false,
    legacyDepKey: raw.legacyDepKey ?? null,
    preparePayload: raw.preparePayload ?? null,
    classifyHttpError: raw.classifyHttpError ?? null,
    listModels: raw.listModels ?? null,
    preferredFamilyPrefixes: Array.isArray(raw.preferredFamilyPrefixes)
      ? Object.freeze([...raw.preferredFamilyPrefixes])
      : Object.freeze([]),
    acceptedReportedModels,
    invoke: raw.invoke,
  });
}

export function createApiProviderRegistry(providers = []) {
  const byName = new Map();
  const list = [];
  for (const raw of providers) {
    const entry = normalizeApiProvider(raw);
    if (byName.has(entry.name)) {
      throw new Error(`duplicate api provider registration: ${entry.name}`);
    }
    byName.set(entry.name, entry);
    list.push(entry);
  }
  const names = Object.freeze(list.map((entry) => entry.name));
  const legacyMap = Object.freeze(Object.fromEntries(list.map((entry) => [entry.name, entry])));
  return Object.freeze({
    names,
    list: () => [...list],
    get: (name) => byName.get(name) ?? null,
    has: (name) => byName.has(name),
    remedyNames: () => list.filter((entry) => entry.listedInRemedy).map((entry) => entry.name),
    collectSecretValues: (env = {}) => list
      .map((entry) => String(env?.[entry.credentialEnvName] ?? "").trim())
      .filter(Boolean),
    toLegacyMap: () => legacyMap,
  });
}

export const DEFAULT_API_PROVIDER_REGISTRY = createApiProviderRegistry([
  {
    name: "openrouter",
    kind: "openai",
    credentialEnvName: "OPENROUTER_API_KEY",
    modelEnvName: "OPENROUTER_MODEL",
    baseUrlEnvName: "OPENROUTER_BASE_URL",
    defaultBaseUrl: "https://openrouter.ai/api/v1",
    listedInRemedy: true,
    legacyDepKey: OPENAI_PROTOCOL_LEGACY_DEP_KEY,
    listModels: listOpenAiModels,
    invoke: openAiAdapter,
  },
  {
    name: "nvidia_nim",
    kind: "openai",
    credentialEnvName: "NVIDIA_NIM_API_KEY",
    modelEnvName: "NVIDIA_NIM_MODEL",
    baseUrlEnvName: "NVIDIA_NIM_BASE_URL",
    defaultBaseUrl: "https://integrate.api.nvidia.com/v1",
    listedInRemedy: true,
    legacyDepKey: OPENAI_PROTOCOL_LEGACY_DEP_KEY,
    listModels: listOpenAiModels,
    preparePayload(payload, config) {
      if (NVIDIA_NIM_DISABLE_THINKING_MODELS.has(config.model)) {
        return { ...payload, chat_template_kwargs: { enable_thinking: false } };
      }
      return payload;
    },
    invoke: openAiAdapter,
  },
  {
    name: "gemini",
    kind: "gemini",
    credentialEnvName: "GEMINI_API_KEY",
    modelEnvName: "GEMINI_MODEL",
    baseUrlEnvName: "GEMINI_BASE_URL",
    defaultBaseUrl: "https://generativelanguage.googleapis.com/v1beta",
    listedInRemedy: true,
    legacyDepKey: GEMINI_PROTOCOL_LEGACY_DEP_KEY,
    listModels: listGeminiModels,
    classifyHttpError(response, bodyText) {
      if (response?.status !== 429) return null;
      const quotaText = extractGeminiQuotaText(bodyText);
      // Evaluate RPD before RPM so mixed quota hints fail closed without retry loops.
      if (GEMINI_RPD_RE.test(quotaText)) {
        return {
          code: "rate_limited",
          failureClass: "rate-limited",
          failureActor: "vendor",
          retryable: false,
          remedy: "Gemini reported a daily quota limit (RPD); stop retrying this model until the quota resets.",
        };
      }
      if (GEMINI_RPM_RE.test(quotaText)) {
        return {
          code: "rate_limited",
          failureClass: "rate-limited",
          failureActor: "vendor",
          retryable: true,
          remedy: "Gemini reported a per-minute rate limit (RPM); wait for the limit to recover, then retry.",
        };
      }
      return {
        code: "rate_limited",
        failureClass: "rate-limited",
        failureActor: "vendor",
        retryable: true,
        remedy: "Gemini reported a rate limit (HTTP 429); wait for the limit to recover, then retry.",
      };
    },
    // /v1beta/models omits modality metadata, so narrow ambiguous bare queries to gemini- first.
    // Falls back to all candidates when nothing matches and stays ambiguous if multiple gemini- lines remain.
    preferredFamilyPrefixes: Object.freeze(["gemini-"]),
    // Google REST API reports "gemini-helium" for requests to "gemini-4-helium".
    // Keep this mapping strictly exact-pair; never allow prefix or substring matching.
    acceptedReportedModels: Object.freeze({
      "gemini-4-helium": Object.freeze(["gemini-helium"]),
    }),
    invoke: geminiAdapter,
  },
  {
    name: "mistral",
    kind: "openai",
    credentialEnvName: "MISTRAL_API_KEY",
    modelEnvName: "MISTRAL_MODEL",
    baseUrlEnvName: "MISTRAL_BASE_URL",
    defaultBaseUrl: "https://api.mistral.ai/v1",
    listedInRemedy: true,
    legacyDepKey: OPENAI_PROTOCOL_LEGACY_DEP_KEY,
    listModels: listOpenAiModels,
    invoke: openAiAdapter,
  },
  {
    name: "github_models",
    kind: "openai",
    credentialEnvName: "GITHUB_MODELS_API_KEY",
    modelEnvName: "GITHUB_MODELS_MODEL",
    baseUrlEnvName: "GITHUB_MODELS_BASE_URL",
    defaultBaseUrl: "https://models.github.ai/inference",
    listedInRemedy: false,
    legacyDepKey: OPENAI_PROTOCOL_LEGACY_DEP_KEY,
    invoke: openAiAdapter,
  },
  {
    name: "zhipu",
    kind: "openai",
    credentialEnvName: "ZHIPU_API_KEY",
    modelEnvName: "ZHIPU_MODEL",
    baseUrlEnvName: "ZHIPU_BASE_URL",
    defaultBaseUrl: "https://api.z.ai/api/paas/v4",
    listedInRemedy: true,
    legacyDepKey: OPENAI_PROTOCOL_LEGACY_DEP_KEY,
    listModels: listOpenAiModels,
    classifyHttpError(response, bodyText) {
      if (response?.status !== 429) return null;
      const text = String(bodyText ?? "");
      let errorCode = null;
      try {
        const parsed = JSON.parse(text);
        const rawCode = parsed?.error?.code ?? parsed?.code;
        if (rawCode !== undefined && rawCode !== null) errorCode = String(rawCode).trim();
      } catch { /* Non-JSON or truncated body falls through to regex matching. */ }
      if (errorCode === "1113" || /"code"\s*:\s*"?1113"?\b/.test(text)) {
        return {
          code: "billing_required",
          failureClass: "auth-failed",
          failureActor: "user",
          retryable: false,
          remedy: "The provider reported insufficient balance or no active resource package (code 1113); recharge or check billing before retrying.",
        };
      }
      return null;
    },
    invoke: openAiAdapter,
  },
]);

export const HTTP_PROVIDERS = DEFAULT_API_PROVIDER_REGISTRY.toLegacyMap();
