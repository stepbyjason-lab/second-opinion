import { accessSync, constants, statSync } from "node:fs";
import { resolve } from "node:path";
import { PolicyError } from "./constants.mjs";

function regularFile(filePath) {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function posixExecutable(filePath) {
  if (!regularFile(filePath)) return false;
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveExecutableFromSpec(spec, options = {}) {
  const name = spec.binaryName;
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const pathValue = options.pathValue ?? env.PATH ?? "";
  const separator = platform === "win32" ? ";" : ":";
  let foundChannelMixing = false;
  let foundNonExecutable = false;

  for (const entry of pathValue.split(separator).filter(Boolean)) {
    let directory;
    try {
      directory = resolve(entry.replace(/^"|"$/g, ""));
      if (!statSync(directory).isDirectory()) continue;
    } catch {
      continue;
    }
    if (platform === "win32") {
      const executable = resolve(directory, `${name}.exe`);
      if (regularFile(executable)) return executable;
      if (regularFile(resolve(directory, `${name}.cmd`)) || regularFile(resolve(directory, `${name}.bat`))) {
        foundChannelMixing = true;
      }
    } else {
      const executable = resolve(directory, name);
      if (posixExecutable(executable)) return executable;
      if (regularFile(executable)) foundNonExecutable = true;
      if (regularFile(resolve(directory, `${name}.cmd`)) || regularFile(resolve(directory, `${name}.bat`))) {
        foundChannelMixing = true;
      }
    }
  }

  if (platform === "win32" && typeof spec.windowsFallbacks === "function") {
    for (const fallback of spec.windowsFallbacks(env)) {
      if (fallback && regularFile(fallback)) return fallback;
    }
  }

  if (foundChannelMixing) {
    throw new PolicyError(
      "channel_mixing",
      `channel_mixing: only .cmd/.bat was found for ${name}; reinstall with the ${spec.installerHint}`,
    );
  }
  if (foundNonExecutable) {
    throw new PolicyError("not_executable", `not_executable: ${name} exists but is not executable`);
  }
  throw new PolicyError("executable_not_found", `executable_not_found: canonical ${name} executable was not found`);
}

// Forcing an isolation variable means dropping whatever the caller already had
// under that name, not writing on top of it: Windows resolves environment names
// case-insensitively, so a caller's lowercase variant left in place would hand
// the child both spellings. `names` says which variables this dispatcher owns;
// `forced` says what they become, and may be empty when an axis stays open.
export function applyForcedIsolationEnv(env, names, forced = {}) {
  const isolated = { ...env };
  const owned = new Set(names.map((key) => key.toUpperCase()));
  for (const key of Object.keys(isolated)) {
    if (owned.has(key.toUpperCase())) delete isolated[key];
  }
  return { ...isolated, ...forced };
}
