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
  return adapter;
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
