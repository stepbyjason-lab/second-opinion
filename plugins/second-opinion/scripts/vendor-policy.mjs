import {
  DISPATCH_MODES,
  IMAGE_BACKGROUNDS,
  IMAGE_OUTPUT_EXTENSIONS,
  MAX_IMAGE_COUNT,
  MAX_IMAGE_GENERATE_INPUT_BYTES,
  MIN_IMAGE_COUNT,
  PolicyError,
} from "./core/constants.mjs";
import { createDirectInferenceDetector } from "./core/enforcement.mjs";
import { applyForcedIsolationEnv, resolveExecutableFromSpec } from "./core/executable.mjs";
import {
  expandImageOutputPaths,
  hasImageGenerateControls,
  originalImageBackupPath,
} from "./adapters/contract.mjs";
import { OPERATIONS, isAnalyzeOperation } from "./operations/registry.mjs";
import {
  AGY_NATIVE_READONLY_PROFILE,
} from "./adapters/agy.mjs";
import {
  CLAUDE_BYPASS_MODE,
  claudeRequestsBypass,
  claudeToolArgv,
  reviewerShellDenyRules,
} from "./adapters/claude.mjs";
import {
  CODEX_AUDIO_DISCLOSURE,
  CODEX_DIRECT_AUDIO_EXTENSIONS,
  CODEX_IMAGE_EXTENSIONS,
  CODEX_TRANSCODE_AUDIO_EXTENSIONS,
  CODEX_VIDEO_DISCLOSURE,
  CODEX_VIDEO_EXTENSIONS,
  classifyCodexMediaExtension,
  codexNeedsAppServer,
} from "./adapters/codex.mjs";
import {
  DEVIN_ISOLATION_CONFIG,
  DEVIN_READONLY_CONFIG,
} from "./adapters/devin.mjs";
import {
  GROK_HARNESS_ISOLATION_ENV,
  applyGrokHarnessIsolationEnv,
  grokNeedsHarnessIsolation,
} from "./adapters/grok.mjs";
import { DEFAULT_ADAPTER_REGISTRY, VENDORS } from "./adapters/registry.mjs";

const IMAGE_GENERATE_VENDORS = Object.freeze(
  DEFAULT_ADAPTER_REGISTRY.list().filter((adapter) => adapter.imageGenerate).map((adapter) => adapter.name),
);
const VENDOR_IMAGE_ASPECT_RATIOS = Object.freeze(
  Object.fromEntries(
    DEFAULT_ADAPTER_REGISTRY.list()
      .filter((adapter) => adapter.imageGenerate)
      .map((adapter) => [adapter.name, adapter.imageGenerate.aspectRatios]),
  ),
);
const VENDOR_IMAGE_MAX_INPUTS = Object.freeze(
  Object.fromEntries(
    DEFAULT_ADAPTER_REGISTRY.list()
      .filter((adapter) => adapter.imageGenerate)
      .map((adapter) => [adapter.name, adapter.imageGenerate.maxInputs]),
  ),
);

export {
  AGY_NATIVE_READONLY_PROFILE,
  CLAUDE_BYPASS_MODE,
  CODEX_AUDIO_DISCLOSURE,
  CODEX_DIRECT_AUDIO_EXTENSIONS,
  CODEX_IMAGE_EXTENSIONS,
  CODEX_TRANSCODE_AUDIO_EXTENSIONS,
  CODEX_VIDEO_DISCLOSURE,
  CODEX_VIDEO_EXTENSIONS,
  DEVIN_ISOLATION_CONFIG,
  DEVIN_READONLY_CONFIG,
  DISPATCH_MODES,
  GROK_HARNESS_ISOLATION_ENV,
  IMAGE_BACKGROUNDS,
  IMAGE_GENERATE_VENDORS,
  IMAGE_OUTPUT_EXTENSIONS,
  MAX_IMAGE_COUNT,
  MAX_IMAGE_GENERATE_INPUT_BYTES,
  MIN_IMAGE_COUNT,
  OPERATIONS,
  PolicyError,
  VENDORS,
  VENDOR_IMAGE_ASPECT_RATIOS,
  VENDOR_IMAGE_MAX_INPUTS,
  applyForcedIsolationEnv,
  applyGrokHarnessIsolationEnv,
  classifyCodexMediaExtension,
  claudeRequestsBypass,
  claudeToolArgv,
  codexNeedsAppServer,
  expandImageOutputPaths,
  grokNeedsHarnessIsolation,
  hasImageGenerateControls,
  isAnalyzeOperation,
  originalImageBackupPath,
  reviewerShellDenyRules,
};

export function normalizeVendor(value) {
  return DEFAULT_ADAPTER_REGISTRY.normalize(value);
}

export function effectiveVendorMode(options) {
  const vendor = normalizeVendor(options.vendor);
  const mode = options.mode === undefined ? "default" : options.mode;
  if (!DISPATCH_MODES.includes(mode)) {
    throw new PolicyError("invalid_mode", `invalid_mode: unsupported dispatch mode ${JSON.stringify(mode)}`);
  }
  const adapter = DEFAULT_ADAPTER_REGISTRY.get(vendor);
  if (!adapter) {
    throw new PolicyError("invalid_vendor", `invalid_vendor: unsupported vendor ${String(options.vendor)}`);
  }
  return adapter.modes.effectiveMode({ ...options, vendor, mode });
}

export function effectiveInputProfile(options) {
  const vendor = normalizeVendor(options.vendor);
  const mode = options.mode === undefined ? "default" : options.mode;
  if (!DISPATCH_MODES.includes(mode)) {
    throw new PolicyError("invalid_mode", `invalid_mode: unsupported dispatch mode ${JSON.stringify(mode)}`);
  }
  const adapter = DEFAULT_ADAPTER_REGISTRY.get(vendor);
  if (!adapter) {
    throw new PolicyError("invalid_vendor", `invalid_vendor: unsupported vendor ${String(options.vendor)}`);
  }
  return adapter.modes.inputProfile({ ...options, vendor, mode });
}

export function composeImageGenerateControl(options) {
  const vendor = normalizeVendor(options.vendor);
  const adapter = DEFAULT_ADAPTER_REGISTRY.get(vendor);
  if (adapter?.imageGenerate?.composeControl) {
    return adapter.imageGenerate.composeControl({ ...options, vendor });
  }
  return { prefix: Buffer.alloc(0), suffix: Buffer.alloc(0) };
}

export function composeVendorInput(options, brief) {
  const input = Buffer.isBuffer(brief) ? brief : Buffer.from(brief);
  const vendor = normalizeVendor(options.vendor);
  const adapter = DEFAULT_ADAPTER_REGISTRY.get(vendor);
  if (adapter?.modes?.composeInput) {
    const wrapped = adapter.modes.composeInput({ ...options, vendor }, input);
    if (wrapped !== input) return wrapped;
  }
  if (hasImageGenerateControls({ ...options, vendor })) {
    const { prefix, suffix } = composeImageGenerateControl({ ...options, vendor });
    if (prefix.length > 0 || suffix.length > 0) {
      return Buffer.concat([prefix, input, suffix]);
    }
  }
  return input;
}

export function executableName(vendor) {
  const normalized = normalizeVendor(vendor);
  const adapter = DEFAULT_ADAPTER_REGISTRY.get(normalized);
  return adapter ? adapter.executable.binaryName : "codex";
}

export function resolveExecutable(vendor, options = {}) {
  const normalized = normalizeVendor(vendor);
  const adapter = DEFAULT_ADAPTER_REGISTRY.get(normalized);
  if (!adapter) {
    throw new PolicyError("executable_not_found", `executable_not_found: unsupported vendor ${vendor}`);
  }
  return resolveExecutableFromSpec(adapter.executable, options);
}

export function hostIsolationPlan(options) {
  const vendor = normalizeVendor(options.vendor);
  const adapter = DEFAULT_ADAPTER_REGISTRY.get(vendor);
  if (!adapter) return { argv: [], env: {} };
  return adapter.isolation.plan({ ...options, vendor });
}

export function applyVendorHostIsolationEnv(env = {}, options = {}) {
  const vendor = normalizeVendor(options.vendor);
  const adapter = DEFAULT_ADAPTER_REGISTRY.get(vendor);
  if (!adapter) return env;
  return adapter.isolation.applyEnv(env, { ...options, vendor });
}

function hostIsolationFor(options, vendor = normalizeVendor(options.vendor)) {
  const adapter = DEFAULT_ADAPTER_REGISTRY.get(vendor);
  const plan = hostIsolationPlan({ ...options, vendor });
  const extraArgv = adapter?.isolation?.extraArgv?.({ ...options, vendor }) ?? [];
  return {
    argv: [...plan.argv, ...extraArgv],
    env: Object.entries(plan.env).map(([name, value]) => `${name}=${value}`),
  };
}

export function hostIsolationRecord(options) {
  const vendor = normalizeVendor(options.vendor);
  try {
    effectiveVendorMode({ ...options, vendor });
  } catch {
    return { argv: [], env: [] };
  }
  return hostIsolationFor({ ...options, vendor }, vendor);
}

export function buildVendorInvocation(options) {
  const vendor = normalizeVendor(options.vendor);
  const adapter = DEFAULT_ADAPTER_REGISTRY.get(vendor);
  if (!adapter) {
    throw new PolicyError("invalid_vendor", `invalid_vendor: unsupported vendor ${String(options.vendor)}`);
  }
  effectiveVendorMode({ ...options, vendor });
  const hostIsolation = hostIsolationFor({ ...options, vendor }, vendor);
  return adapter.invocation.buildInvocation({ ...options, vendor }, hostIsolation);
}

export function buildVendorArgv(options) {
  return buildVendorInvocation(options).argv;
}

export const detectDirectInference = createDirectInferenceDetector(() => DEFAULT_ADAPTER_REGISTRY.enforcementSpecs());
