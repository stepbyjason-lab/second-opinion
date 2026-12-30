import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { CliError, MAX_RECEIPT_CONFIG_BYTES, RECEIPT_CONFIG_FILENAME } from "./constants.mjs";

export function absoluteFrom(base, value) {
  return isAbsolute(value) ? resolve(value) : resolve(base, value);
}

export function normalizeComparablePath(filePath, platform = process.platform) {
  return platform === "win32" ? String(filePath).toLowerCase() : String(filePath);
}

export function samePath(left, right, platform = process.platform) {
  return normalizeComparablePath(left, platform) === normalizeComparablePath(right, platform);
}

export function sameFileIdentity(left, right, platform = process.platform) {
  try {
    // bigint: NTFS file IDs exceed 2^53, where Number rounding can conflate distinct files.
    const leftInfo = statSync(left, { bigint: true });
    const rightInfo = statSync(right, { bigint: true });
    return leftInfo.dev === rightInfo.dev && leftInfo.ino === rightInfo.ino;
  } catch {
    return samePath(left, right, platform);
  }
}

export function assertRegularFile(filePath, label) {
  try {
    if (!statSync(filePath).isFile()) throw new Error();
  } catch {
    throw new CliError(`${label} must be an existing regular file: ${filePath}`);
  }
}

export function assertDirectory(dirPath, label) {
  try {
    if (!statSync(dirPath).isDirectory()) throw new Error();
  } catch {
    throw new CliError(`${label} must be an existing directory: ${dirPath}`);
  }
}

export function hasEnvKey(env, expected) {
  const upper = String(expected).toUpperCase();
  return Object.keys(env).some((key) => key.toUpperCase() === upper);
}

export function readReceiptConfig(configPath = join(homedir(), ".second-opinion", RECEIPT_CONFIG_FILENAME)) {
  try {
    const info = statSync(configPath);
    if (!info.isFile() || info.size > MAX_RECEIPT_CONFIG_BYTES) return {};
    const parsed = JSON.parse(readFileSync(configPath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export const readUserConfig = readReceiptConfig;

export function resolveReceiptSinksFromEnv(env = process.env, configPath) {
  const config = readReceiptConfig(configPath);
  const rawEnv = typeof env.SECOND_OPINION_RECEIPT === "string" ? env.SECOND_OPINION_RECEIPT.trim() : "";
  const portableEnv = typeof env.SECOND_OPINION_PORTABLE_RECEIPT === "string" ? env.SECOND_OPINION_PORTABLE_RECEIPT.trim() : "";
  const rawConfig = typeof config.receipt === "string" ? config.receipt.trim() : "";
  const portableConfig = typeof config.portableReceipt === "string" ? config.portableReceipt.trim() : "";
  return {
    receipt: rawEnv || rawConfig ? absoluteFrom(process.cwd(), rawEnv || rawConfig) : undefined,
    portableReceipt: portableEnv || portableConfig ? absoluteFrom(process.cwd(), portableEnv || portableConfig) : undefined,
  };
}

function receiptPathFromSinks(env, sinks) {
  return sinks ? sinks.receipt : resolveReceiptSinksFromEnv(env).receipt;
}

function portableReceiptPathFromSinks(env, sinks) {
  return sinks ? sinks.portableReceipt : resolveReceiptSinksFromEnv(env).portableReceipt;
}

export function readBoundedRegularFile(filePath, maxBytes, tooLargeStatus = "file-too-large") {
  try {
    const info = statSync(filePath);
    if (!info.isFile()) return { status: "not-regular-file" };
    if (info.size > maxBytes) return { status: tooLargeStatus };
    return { data: readFileSync(filePath, "utf8") };
  } catch {
    return { status: "read-failed" };
  }
}

export function createOutputConflicts({
  expandImageOutputPaths = (p) => [p],
  originalImageBackupPath = null,
} = {}) {
  function imageOutputCandidateFiles(options) {
    if (!options?.imageOut) return [];
    const expanded = expandImageOutputPaths(options.imageOut, options.count ?? 1);
    const backups = originalImageBackupPath ? expanded.map((target) => originalImageBackupPath(target)) : [];
    const unique = [];
    for (const candidate of [options.imageOut, ...expanded, ...backups]) {
      if (!unique.some((existing) => samePath(existing, candidate))) unique.push(candidate);
    }
    return unique;
  }

  function callerFiles(options) {
    return [
      options.brief,
      ...(options.inputs ?? []),
      options.expectOutputFile,
      options.out,
      options.err,
      ...imageOutputCandidateFiles(options),
    ].filter(Boolean);
  }

  function outputConflicts(options) {
    const imageTargets = imageOutputCandidateFiles(options);
    const outputs = [options.out, options.err, ...imageTargets].filter(Boolean);
    const textOutputs = [options.out, options.err].filter(Boolean);
    const crossImageConflict = textOutputs.some((textOut) => imageTargets.some((imgTarget) => sameFileIdentity(textOut, imgTarget)));
    const outAndErr = Boolean(options.out && options.err && sameFileIdentity(options.out, options.err));
    return {
      brief: outputs.some((output) => sameFileIdentity(output, options.brief)),
      input: (options.inputs ?? []).some((input) => outputs.some((output) => sameFileIdentity(output, input))),
      expectOutputFile: Boolean(options.expectOutputFile && outputs.some((output) => sameFileIdentity(output, options.expectOutputFile))),
      outAndErr,
      imageOutConflict: crossImageConflict,
      outputs: outAndErr || crossImageConflict,
    };
  }

  function receiptConflicts(options, env, sinks) {
    const receipt = receiptPathFromSinks(env, sinks);
    if (!receipt) return false;
    return callerFiles(options).some((value) => sameFileIdentity(receipt, value));
  }

  function portableConfigError(options, env, sinks) {
    const portable = portableReceiptPathFromSinks(env, sinks);
    if (!portable) return null;
    const raw = receiptPathFromSinks(env, sinks);
    if (raw && sameFileIdentity(raw, portable)) {
      return "SECOND_OPINION_RECEIPT and SECOND_OPINION_PORTABLE_RECEIPT must not refer to the same file";
    }
    if (callerFiles(options).some((value) => sameFileIdentity(portable, value))) {
      return "SECOND_OPINION_PORTABLE_RECEIPT must not refer to an input or output file";
    }
    return null;
  }

  return {
    imageOutputCandidateFiles,
    callerFiles,
    outputConflicts,
    receiptConflicts,
    portableConfigError,
  };
}

export function validateCliPathConflicts(options, expandImageTargets, backupPathFn) {
  const helpers = createOutputConflicts({
    expandImageOutputPaths: expandImageTargets,
    originalImageBackupPath: backupPathFn,
  });
  return {
    ...helpers.outputConflicts(options),
    imageTargets: helpers.imageOutputCandidateFiles(options),
  };
}

export function generationPathConfigError({ requestPath, responsePath, envFile }, env = process.env, sinks) {
  const inputs = [requestPath, envFile].filter(Boolean);
  const raw = receiptPathFromSinks(env, sinks);
  const portable = portableReceiptPathFromSinks(env, sinks);
  if (inputs.some((input) => sameFileIdentity(responsePath, input))) return "--response-json must not refer to the request or provider env file";
  if (raw && sameFileIdentity(responsePath, raw)) return "--response-json must not refer to SECOND_OPINION_RECEIPT";
  if (portable && sameFileIdentity(responsePath, portable)) return "--response-json must not refer to SECOND_OPINION_PORTABLE_RECEIPT";
  if (raw && portable && sameFileIdentity(raw, portable)) return "SECOND_OPINION_RECEIPT and SECOND_OPINION_PORTABLE_RECEIPT must not refer to the same file";
  if (raw && inputs.some((input) => sameFileIdentity(raw, input))) return "SECOND_OPINION_RECEIPT must not refer to a generation input file";
  if (portable && inputs.some((input) => sameFileIdentity(portable, input))) return "SECOND_OPINION_PORTABLE_RECEIPT must not refer to a generation input file";
  return null;
}

export function stripChildEnvKeys(env, matcher) {
  const result = { ...env };
  const predicate = typeof matcher === "function"
    ? matcher
    : (() => {
      const set = new Set(Array.from(matcher, (name) => String(name).toUpperCase()));
      return (key) => set.has(key.toUpperCase());
    })();
  for (const key of Object.keys(result)) {
    if (predicate(key)) delete result[key];
  }
  return result;
}

export function stripReceiptAndHostSessionEnv(env, extraStripKeys = []) {
  const extras = new Set(extraStripKeys.map((key) => String(key).toUpperCase()));
  return stripChildEnvKeys(env, (key) => {
    const normalized = key.trim().toUpperCase();
    return normalized === "SECOND_OPINION_RECEIPT"
      || normalized === "SECOND_OPINION_PORTABLE_RECEIPT"
      || extras.has(normalized);
  });
}
