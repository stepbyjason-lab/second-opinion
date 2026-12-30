import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { openAiAdapter } from "../adapters/api/protocols/openai.mjs";
import { uniqueStrings } from "../core/model-catalog.mjs";
import { sanitizeDiagnosticText } from "../core/redact.mjs";
import { isBareModelQuery, resolveLatestBareModel } from "../core/resolve.mjs";
import { GenerationDispatchError } from "./errors.mjs";
import { DEFAULT_PROVIDER_REGISTRY } from "./provider-registry.mjs";
import { normalizeUsage } from "./usage.mjs";

const API_CATALOG_CACHE_FILENAME = "api-model-catalog-v1.json";
const API_CATALOG_CACHE_SCHEMA = 1;
const MAX_WARNING_LENGTH = 1024;

export const HTTP_PROVIDERS = DEFAULT_PROVIDER_REGISTRY.toLegacyHttpProvidersMap();
const SUBSCRIPTION_PROVIDERS = new Set(DEFAULT_PROVIDER_REGISTRY.subscriptionProviderNames);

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

function providerConfig(provider, model, env, providerRegistry = DEFAULT_PROVIDER_REGISTRY) {
  const resolved = providerRegistry.get(provider);
  if (resolved?.transport === "subscription" && resolved.spec.supported === true) {
    return { provider, model, kind: "subscription", active: true, subscriptionSpec: resolved.spec };
  }
  const definition = resolved?.transport === "api" ? resolved.entry : null;
  if (!definition) {
    throw new GenerationDispatchError(`unsupported provider: ${provider}`, {
      code: "unsupported_provider",
      failureClass: "unknown-vendor",
      failureActor: "caller",
      remedy: `Choose one provider from: ${providerRegistry.remedyNames().join(", ")}.`,
    });
  }
  const apiKey = String(env[definition.credentialEnvName] ?? "").trim();
  const configuredBase = String(env[definition.baseUrlEnvName] || definition.defaultBaseUrl);
  let baseUrl;
  try {
    const candidate = new URL(configuredBase);
    const trusted = new URL(definition.defaultBaseUrl);
    if (candidate.protocol !== "https:" || candidate.origin !== trusted.origin || candidate.username || candidate.password || candidate.search || candidate.hash) throw new Error();
    baseUrl = candidate.href.replace(/\/$/, "");
  } catch {
    throw new GenerationDispatchError(`${definition.baseUrlEnvName} base URL must use the provider's trusted HTTPS origin`, {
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
    credentialEnvName: definition.credentialEnvName,
    legacyDepKey: definition.legacyDepKey ?? null,
    preparePayload: definition.preparePayload ?? null,
    classifyHttpError: definition.classifyHttpError ?? null,
    listModels: definition.listModels ?? null,
    preferredFamilyPrefixes: definition.preferredFamilyPrefixes ?? Object.freeze([]),
    acceptedReportedModels: definition.acceptedReportedModels ?? null,
    invoke: definition.invoke,
  };
}

function normalizeApiCatalogEntries(entries) {
  if (!Array.isArray(entries)) return [];
  const seen = new Set();
  const normalized = [];
  for (const entry of entries) {
    const rawId = typeof entry === "string" ? entry : entry?.canonical;
    if (typeof rawId !== "string") continue;
    const id = rawId.trim();
    if (!id || /[\s\x00-\x1f\x7f]/.test(id) || seen.has(id)) continue;
    seen.add(id);
    const aliases = Array.isArray(entry?.aliases)
      ? uniqueStrings([id, ...entry.aliases.filter((item) => typeof item === "string" && !/[\s\x00-\x1f\x7f]/.test(item))])
      : [id];
    normalized.push({ canonical: id, aliases, efforts: [] });
  }
  return normalized;
}

function readApiCatalogCacheObject(cachePath) {
  try {
    if (!statSync(cachePath, { throwIfNoEntry: false })?.isFile()) return null;
    const parsed = JSON.parse(readFileSync(cachePath, "utf8"));
    if (parsed?.schemaVersion !== API_CATALOG_CACHE_SCHEMA) return null;
    if (!parsed.providers || typeof parsed.providers !== "object" || Array.isArray(parsed.providers)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function readApiCatalogCache(cachePath, cacheKey) {
  const payload = readApiCatalogCacheObject(cachePath);
  if (!payload || !Object.hasOwn(payload.providers, cacheKey)) return null;
  const entry = payload.providers[cacheKey];
  if (!entry || typeof entry !== "object" || !Number.isFinite(entry.checkedAt)) return null;
  const models = normalizeApiCatalogEntries(entry.models);
  return models.length > 0 ? { checkedAt: entry.checkedAt, models } : null;
}

function writeApiCatalogCache(cachePath, cacheKey, models, checkedAt) {
  const existing = readApiCatalogCacheObject(cachePath);
  const providers = existing ? { ...existing.providers } : {};
  providers[cacheKey] = { checkedAt, models };
  const temp = `${cachePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    mkdirSync(dirname(cachePath), { recursive: true });
    writeFileSync(temp, `${JSON.stringify({ schemaVersion: API_CATALOG_CACHE_SCHEMA, providers }, null, 2)}\n`, "utf8");
    renameSync(temp, cachePath);
  } catch {
    try { rmSync(temp, { force: true }); } catch { /* cache write is fail-open */ }
  }
}

function warnApiModelResolution(stderr, message, secretValues = []) {
  try {
    const safeMessage = sanitizeDiagnosticText(message, secretValues, MAX_WARNING_LENGTH);
    stderr?.write?.(`dispatch generation warning: ${safeMessage}\n`);
  } catch { /* warnings never alter dispatch */ }
}

// Resolve bare family names via dynamic provider model lists (never for exact full model IDs).
// Order: injected apiModelCatalogs -> live listModels (+ disk cache update) -> disk cache fallback -> passthrough.
async function resolveApiModel(config, requestedModel, deps = {}) {
  if (!isBareModelQuery(requestedModel) || typeof config?.listModels !== "function") {
    return { resolvedModel: requestedModel, resolutionSource: "exact" };
  }
  const stderr = deps.stderr;
  const secretValues = [
    ...(Array.isArray(deps.secretValues) ? deps.secretValues : []),
    ...(config?.apiKey ? [config.apiKey] : []),
  ];
  const now = deps.now ?? Date.now;
  const cacheKey = `${config.provider}@${config.baseUrl}`;
  const cachePath = deps.apiCatalogCachePath ?? join(homedir(), ".second-opinion", API_CATALOG_CACHE_FILENAME);
  // Skip disk cache when a test injects fetch without an explicit cache path.
  const useDiskCache = deps.apiCatalogCachePath !== undefined || deps.fetch === undefined;
  const applyCatalog = (models, source) => {
    const latest = resolveLatestBareModel(config.provider, requestedModel, models, {
      preferredFamilyPrefixes: config.preferredFamilyPrefixes,
    });
    if (latest?.model) {
      return { resolvedModel: latest.model, resolutionSource: source };
    }
    if (latest && latest.model === undefined) {
      warnApiModelResolution(stderr, `ambiguous bare model "${requestedModel}" for provider ${config.provider}; forwarding unchanged`, secretValues);
    } else {
      warnApiModelResolution(stderr, `no catalog match for bare model "${requestedModel}" on provider ${config.provider}; forwarding unchanged`, secretValues);
    }
    return { resolvedModel: requestedModel, resolutionSource: "passthrough" };
  };

  if (deps.apiModelCatalogs && Object.hasOwn(deps.apiModelCatalogs, config.provider)) {
    const injected = normalizeApiCatalogEntries(deps.apiModelCatalogs[config.provider]);
    if (injected.length === 0) {
      warnApiModelResolution(stderr, `injected model catalog is empty for provider ${config.provider}; forwarding unchanged`, secretValues);
      return { resolvedModel: requestedModel, resolutionSource: "passthrough" };
    }
    return applyCatalog(injected, "injected");
  }

  let failureReason = null;
  try {
    const rawModels = await config.listModels(config, deps);
    const models = normalizeApiCatalogEntries(rawModels);
    if (models.length > 0) {
      if (useDiskCache) {
        writeApiCatalogCache(cachePath, cacheKey, models, now());
      }
      return applyCatalog(models, "live");
    }
    failureReason = "empty_list";
  } catch (error) {
    const rawCode = error?.code ?? error?.name ?? "lookup_failed";
    failureReason = /^[a-z0-9_-]{1,64}$/i.test(String(rawCode)) ? String(rawCode) : "lookup_failed";
  }

  if (useDiskCache) {
    const cached = readApiCatalogCache(cachePath, cacheKey);
    if (cached) {
      warnApiModelResolution(stderr, `model catalog lookup failed for provider ${config.provider} (${failureReason}); using cached catalog`, secretValues);
      return applyCatalog(cached.models, "cache");
    }
  }
  warnApiModelResolution(stderr, `model catalog unavailable for provider ${config.provider} (${failureReason}); forwarding "${requestedModel}" unchanged`, secretValues);
  return { resolvedModel: requestedModel, resolutionSource: "passthrough" };
}

export {
  API_CATALOG_CACHE_FILENAME,
  SUBSCRIPTION_PROVIDERS,
  normalizeUsage,
  openAiAdapter,
  parseEnvText,
  providerConfig,
  resolveApiModel,
};
