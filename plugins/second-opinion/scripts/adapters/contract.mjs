import { parse as parsePath, resolve } from "node:path";

export function validateImageGenerateSpec(name, spec) {
  if (spec === undefined || spec === null) return;
  if (typeof spec !== "object" || Array.isArray(spec)) {
    throw new TypeError(`adapter ${name}: imageGenerate must be an object or null`);
  }
  if (!Array.isArray(spec.aspectRatios) || spec.aspectRatios.length === 0 || !spec.aspectRatios.every((item) => typeof item === "string" && item.trim())) {
    throw new TypeError(`adapter ${name}: imageGenerate.aspectRatios must be a non-empty string array`);
  }
  if (!Number.isInteger(spec.maxInputs) || spec.maxInputs < 1) {
    throw new TypeError(`adapter ${name}: imageGenerate.maxInputs must be a positive integer`);
  }
  if (typeof spec.supportsBackground !== "boolean") {
    throw new TypeError(`adapter ${name}: imageGenerate.supportsBackground must be a boolean`);
  }
  if (spec.allowedBackgrounds !== undefined && (!Array.isArray(spec.allowedBackgrounds) || !spec.allowedBackgrounds.every((item) => typeof item === "string" && item.trim()))) {
    throw new TypeError(`adapter ${name}: imageGenerate.allowedBackgrounds must be a string array`);
  }
  if (spec.inputExtensions !== undefined && (!Array.isArray(spec.inputExtensions) || spec.inputExtensions.length === 0 || !spec.inputExtensions.every((item) => typeof item === "string" && item.startsWith(".")))) {
    throw new TypeError(`adapter ${name}: imageGenerate.inputExtensions must be a non-empty extension array`);
  }
  if (!["sequential", "parallel-single-run"].includes(spec.countStrategy)) {
    throw new TypeError(`adapter ${name}: imageGenerate.countStrategy must be "sequential" or "parallel-single-run"`);
  }
  if (typeof spec.usesIsolatedPromptFile !== "boolean") {
    throw new TypeError(`adapter ${name}: imageGenerate.usesIsolatedPromptFile must be a boolean`);
  }
  if (spec.requiresCountMatch !== undefined && typeof spec.requiresCountMatch !== "boolean") {
    throw new TypeError(`adapter ${name}: imageGenerate.requiresCountMatch must be a boolean`);
  }
  if (typeof spec.composeControl !== "function") {
    throw new TypeError(`adapter ${name}: imageGenerate.composeControl must be a function`);
  }
  if (spec.validateOptions !== undefined && typeof spec.validateOptions !== "function") {
    throw new TypeError(`adapter ${name}: imageGenerate.validateOptions must be a function`);
  }
  if (spec.extractOutputText !== undefined && typeof spec.extractOutputText !== "function") {
    throw new TypeError(`adapter ${name}: imageGenerate.extractOutputText must be a function`);
  }
}

export function validateSubscriptionGenerationSpec(name, spec) {
  if (spec === undefined || spec === null) return;
  if (typeof spec !== "object" || Array.isArray(spec)) {
    throw new TypeError(`adapter ${name}: subscriptionGeneration must be an object or null`);
  }
  if (typeof spec.supported !== "boolean") {
    throw new TypeError(`adapter ${name}: subscriptionGeneration.supported must be a boolean`);
  }
  if (spec.listedInRemedy !== undefined && typeof spec.listedInRemedy !== "boolean") {
    throw new TypeError(`adapter ${name}: subscriptionGeneration.listedInRemedy must be a boolean`);
  }
  if (spec.effortEnvVar !== undefined && (typeof spec.effortEnvVar !== "string" || !spec.effortEnvVar.trim())) {
    throw new TypeError(`adapter ${name}: subscriptionGeneration.effortEnvVar must be a non-empty string`);
  }
  if (spec.streamMode !== undefined && !["live", "post-parse"].includes(spec.streamMode)) {
    throw new TypeError(`adapter ${name}: subscriptionGeneration.streamMode must be "live" or "post-parse"`);
  }
  if (spec.parseOutput !== undefined && typeof spec.parseOutput !== "function") {
    throw new TypeError(`adapter ${name}: subscriptionGeneration.parseOutput must be a function`);
  }
  if (spec.reason !== undefined && typeof spec.reason !== "string") {
    throw new TypeError(`adapter ${name}: subscriptionGeneration.reason must be a string`);
  }
  if (spec.remedy !== undefined && typeof spec.remedy !== "string") {
    throw new TypeError(`adapter ${name}: subscriptionGeneration.remedy must be a string`);
  }
}

// Validate optional API classifyHttpError and CLI diagnostics.classifyFailure hooks.
export function validateDiagnosticsSpec(name, spec) {
  if (spec === undefined || spec === null) return;
  if (typeof spec !== "object" || Array.isArray(spec)) {
    throw new TypeError(`adapter ${name}: diagnostics must be an object or null`);
  }
  if (spec.classifyFailure !== undefined && typeof spec.classifyFailure !== "function") {
    throw new TypeError(`adapter ${name}: diagnostics.classifyFailure must be a function`);
  }
}

export function validateApiProviderSpec(provider) {
  if (!provider || typeof provider !== "object" || Array.isArray(provider)) {
    throw new TypeError("api provider must be an object");
  }
  if (typeof provider.name !== "string" || !provider.name.trim()) {
    throw new TypeError("api provider.name must be a non-empty string");
  }
  if (typeof provider.kind !== "string" || !provider.kind.trim()) {
    throw new TypeError(`api provider ${provider.name}: kind must be a non-empty string`);
  }
  for (const field of ["credentialEnvName", "modelEnvName", "baseUrlEnvName", "defaultBaseUrl"]) {
    if (typeof provider[field] !== "string" || !provider[field].trim()) {
      throw new TypeError(`api provider ${provider.name}: ${field} must be a non-empty string`);
    }
  }
  let parsedBase;
  try { parsedBase = new URL(provider.defaultBaseUrl); } catch {
    throw new TypeError(`api provider ${provider.name}: defaultBaseUrl must be a valid HTTPS URL`);
  }
  if (parsedBase.protocol !== "https:") {
    throw new TypeError(`api provider ${provider.name}: defaultBaseUrl must use HTTPS`);
  }
  if (provider.listedInRemedy !== undefined && typeof provider.listedInRemedy !== "boolean") {
    throw new TypeError(`api provider ${provider.name}: listedInRemedy must be a boolean`);
  }
  if (provider.legacyDepKey !== undefined && provider.legacyDepKey !== null && (typeof provider.legacyDepKey !== "string" || !provider.legacyDepKey.trim())) {
    throw new TypeError(`api provider ${provider.name}: legacyDepKey must be a non-empty string or null`);
  }
  if (provider.preparePayload !== undefined && provider.preparePayload !== null && typeof provider.preparePayload !== "function") {
    throw new TypeError(`api provider ${provider.name}: preparePayload must be a function`);
  }
  if (provider.classifyHttpError !== undefined && provider.classifyHttpError !== null && typeof provider.classifyHttpError !== "function") {
    throw new TypeError(`api provider ${provider.name}: classifyHttpError must be a function`);
  }
  if (provider.listModels !== undefined && provider.listModels !== null && typeof provider.listModels !== "function") {
    throw new TypeError(`api provider ${provider.name}: listModels must be a function or null`);
  }
  if (provider.preferredFamilyPrefixes !== undefined && provider.preferredFamilyPrefixes !== null) {
    if (
      !Array.isArray(provider.preferredFamilyPrefixes)
      || provider.preferredFamilyPrefixes.length === 0
      || !provider.preferredFamilyPrefixes.every((v) => typeof v === "string" && v.length > 0 && v.trim() === v)
    ) {
      throw new TypeError(`api provider ${provider.name}: preferredFamilyPrefixes must be a non-empty array of trimmed non-empty strings or null`);
    }
  }
  if (provider.acceptedReportedModels !== undefined && provider.acceptedReportedModels !== null) {
    const map = provider.acceptedReportedModels;
    const proto = typeof map === "object" && !Array.isArray(map) ? Object.getPrototypeOf(map) : undefined;
    if (typeof map !== "object" || Array.isArray(map) || (proto !== Object.prototype && proto !== null)) {
      throw new TypeError(`api provider ${provider.name}: acceptedReportedModels must be a plain object or null`);
    }
    for (const [key, values] of Object.entries(map)) {
      if (typeof key !== "string" || !key.trim()) {
        throw new TypeError(`api provider ${provider.name}: acceptedReportedModels keys must be non-empty strings`);
      }
      if (!Array.isArray(values) || values.length === 0 || !values.every((v) => typeof v === "string" && v.trim())) {
        throw new TypeError(`api provider ${provider.name}: acceptedReportedModels[${key}] must be a non-empty string array`);
      }
    }
  }
  if (typeof provider.invoke !== "function") {
    throw new TypeError(`api provider ${provider.name}: invoke must be a function`);
  }
  return provider;
}

export function validateCliAdapter(adapter) {
  if (!adapter || typeof adapter !== "object") {
    throw new TypeError("adapter must be an object");
  }
  if (typeof adapter.name !== "string" || !adapter.name.trim()) {
    throw new TypeError("adapter.name must be a non-empty string");
  }
  if (!Array.isArray(adapter.aliases)) {
    throw new TypeError(`adapter ${adapter.name}: aliases must be an array`);
  }
  if (adapter.transport !== "cli") {
    throw new TypeError(`adapter ${adapter.name}: transport must be "cli"`);
  }
  if (!["local-per-call", "unified-cached", "direct-only"].includes(adapter.catalogMode)) {
    throw new TypeError(`adapter ${adapter.name}: invalid catalogMode ${String(adapter.catalogMode)}`);
  }
  if (!adapter.executable || typeof adapter.executable.binaryName !== "string" || !adapter.executable.binaryName.trim()) {
    throw new TypeError(`adapter ${adapter.name}: executable.binaryName is required`);
  }
  if (typeof adapter.executable.installerHint !== "string") {
    throw new TypeError(`adapter ${adapter.name}: executable.installerHint is required`);
  }
  if (!adapter.modes || typeof adapter.modes.effectiveMode !== "function" || typeof adapter.modes.inputProfile !== "function") {
    throw new TypeError(`adapter ${adapter.name}: modes.effectiveMode and modes.inputProfile are required`);
  }
  if (!adapter.isolation || typeof adapter.isolation.plan !== "function") {
    throw new TypeError(`adapter ${adapter.name}: isolation.plan is required`);
  }
  if (!adapter.invocation || typeof adapter.invocation.buildInvocation !== "function" || typeof adapter.invocation.stdinMode !== "function") {
    throw new TypeError(`adapter ${adapter.name}: invocation.buildInvocation and invocation.stdinMode are required`);
  }
  validateImageGenerateSpec(adapter.name, adapter.imageGenerate);
  validateSubscriptionGenerationSpec(adapter.name, adapter.subscriptionGeneration);
  validateDiagnosticsSpec(adapter.name, adapter.diagnostics);
  return adapter;
}

// Returns true when any image-generate CLI control flag is set.
// Without CLI flags, no control block is added (prompt enhancement is governed separately).
export function hasImageGenerateControls(options) {
  return options?.operation === "image-generate" && Boolean(
    (options.inputs?.length ?? 0) > 0
    || options.aspectRatio !== undefined
    || options.background !== undefined
    || options.imageOut !== undefined
    || options.count !== undefined,
  );
}

// Expand --image-out and --count (1..4) into final output file paths.
export function expandImageOutputPaths(imageOut, count = 1) {
  const resolved = resolve(imageOut);
  const total = count ?? 1;
  if (total <= 1) return [resolved];
  const parsed = parsePath(resolved);
  return Array.from({ length: total }, (_, index) => resolve(parsed.dir, `${parsed.name}-${index + 1}${parsed.ext}`));
}

// Sidecar backup path (<stem>.original<ext>) preserving the uncropped image before center-cropping.
export function originalImageBackupPath(targetPath) {
  const parsed = parsePath(resolve(targetPath));
  return resolve(parsed.dir, `${parsed.name}.original${parsed.ext}`);
}

export function isReadOnlyMode(options) {
  return options?.mode === "plan" || options?.mode === "review";
}

export function isolationBlocks(requested, options, skillsOpen = false) {
  if (requested === "allowed") return false;
  if (requested === "blocked") return true;
  return skillsOpen || options?.mode === "plan" || options?.mode === "review";
}

export function aspectOrientationHint(ratio) {
  if (!ratio || ratio === "auto") return "automatic framing";
  const match = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(ratio);
  if (!match) return ratio;
  const w = Number(match[1]);
  const h = Number(match[2]);
  if (Math.abs(w - h) < 1e-6) return "square (width equals height)";
  return w > h ? "landscape (wider than tall)" : "portrait (taller than wide)";
}

export function buildImageControlBuffers({ lines, targets = [], ratio, extraReminders = [] }) {
  const controlLines = ["<second-opinion-image-control>", ...lines, "</second-opinion-image-control>", ""];
  const prefix = Buffer.from(`${controlLines.join("\n")}\n<user-brief>\n`, "utf8");
  const reminderLines = [
    "",
    "</user-brief>",
    "",
    "<second-opinion-image-control-reminder>",
  ];
  if (ratio && ratio !== "auto") {
    reminderLines.push(`Enforce target aspect ratio "${ratio}" (${aspectOrientationHint(ratio)}). Do not let reference images override "${ratio}".`);
  }
  for (const line of extraReminders) reminderLines.push(line);
  if (targets.length > 0) {
    reminderLines.push(`Verify every required target file exists on disk before finishing: ${targets.join(", ")}`);
  }
  reminderLines.push("</second-opinion-image-control-reminder>", "");
  const suffix = Buffer.from(reminderLines.join("\n"), "utf8");
  return { prefix, suffix };
}

export function normalizeCachedCatalogRecord(value, { stripModelDecoration, normalizeModelKey, normalizeEffort, uniqueStrings }) {
  const canonical = stripModelDecoration(value.canonical);
  if (!canonical) return null;
  return {
    canonical,
    aliases: uniqueStrings([canonical, ...value.aliases]),
    efforts: uniqueStrings(value.efforts ?? []).map(normalizeEffort),
    ...(Array.isArray(value.inputModalities)
      ? { inputModalities: uniqueStrings(value.inputModalities).map((m) => m.toLowerCase()) }
      : Array.isArray(value.input_modalities)
        ? { inputModalities: uniqueStrings(value.input_modalities).map((m) => m.toLowerCase()) }
        : {}),
    family: value.family ? normalizeModelKey(value.family) : undefined,
    latestAlias: value.latestAlias ? normalizeModelKey(value.latestAlias) : null,
  };
}
