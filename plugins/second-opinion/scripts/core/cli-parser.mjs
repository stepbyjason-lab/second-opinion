import { statSync } from "node:fs";
import { MAX_EXPECT_OUTPUTS, MAX_EXPECT_TOTAL, MAX_FREE_STRING } from "../portable-receipt.mjs";
import { DEFAULT_ADAPTER_REGISTRY } from "../adapters/registry.mjs";
import { expandImageOutputPaths, originalImageBackupPath } from "../adapters/contract.mjs";
import { DEFAULT_OPERATION_REGISTRY } from "../operations/registry.mjs";
import {
  CliError,
  DISPATCH_MODES,
  MAX_BRIEF_BYTES,
  MAX_IMAGE_COUNT,
  MIN_IMAGE_COUNT,
  PolicyError,
} from "./constants.mjs";
import { absoluteFrom, assertDirectory, assertRegularFile, createOutputConflicts } from "./io-guards.mjs";
import { normalizeEffort } from "./model-catalog.mjs";
import { loadExpectOutputFile } from "./output-checks.mjs";
import { splitModelEffort } from "./resolve.mjs";

export const SINGLE_OPTIONS = new Set([
  "--vendor", "--operation", "--brief", "--cwd", "--model", "--effort", "--mode", "--timeout",
  "--out", "--err", "--lens-id", "--expect-output-file", "--expect-total",
  "--aspect-ratio", "--background", "--image-out", "--count", "--no-image-enhance", "--dry-run",
  "--host-hooks", "--no-host-hooks", "--host-docs", "--no-host-docs",
  "--host-mcp", "--no-host-mcp", "--host-skills", "--host-shell", "--no-host-shell",
  "--keep-session",
  "--file-edit-tools",
]);

export const BOOLEAN_OPTIONS = new Set([
  "--no-image-enhance",
  "--dry-run", "--host-hooks", "--no-host-hooks", "--host-docs", "--no-host-docs",
  "--host-mcp", "--no-host-mcp", "--host-skills", "--host-shell", "--no-host-shell",
  "--keep-session",
  "--file-edit-tools",
]);

export const HELP_FLAGS = new Set(["--help", "-h", "help"]);

export function validateModelValue(model) {
  if (model !== undefined && (model.length === 0 || model.startsWith("-") || /[\x00-\x1f\x7f]/.test(model))) {
    throw new CliError("--model must be non-empty, must not start with '-', and must not contain control characters");
  }
}

export function hostIsolationSwitch(raw, allowFlag, blockFlag) {
  const allow = raw[allowFlag] === true;
  const block = raw[blockFlag] === true;
  if (allow && block) throw new CliError(`--${allowFlag} and --${blockFlag} cannot both be given`);
  if (allow) return "allowed";
  if (block) return "blocked";
  return undefined;
}

function formatVendorList(names) {
  if (names.length <= 1) return names[0] ?? "";
  if (names.length === 2) return `${names[0]} or ${names[1]}`;
  return `${names.slice(0, -1).join(", ")}, or ${names.at(-1)}`;
}

export function validateKeepSession({ keepSession, adapter, registry }) {
  if (keepSession !== undefined && typeof keepSession !== "boolean") {
    throw new CliError("keepSession must be a boolean");
  }
  if (keepSession === true && !adapter?.invocation?.supportsKeepSession) {
    const allowed = registry.list().filter((item) => item.invocation?.supportsKeepSession).map((item) => item.name);
    throw new CliError(`--keep-session is supported only for ${formatVendorList(allowed)}`);
  }
}

export function validateFileEditTools({ fileEditTools, mode, adapter, registry }) {
  if (fileEditTools !== undefined && typeof fileEditTools !== "boolean") {
    throw new CliError("fileEditTools must be a boolean");
  }
  if (fileEditTools === true && !adapter?.invocation?.supportsFileEditTools) {
    const allowed = registry.list().filter((item) => item.invocation?.supportsFileEditTools).map((item) => item.name);
    throw new CliError(`--file-edit-tools is supported only for ${formatVendorList(allowed)}`);
  }
  if (fileEditTools === true && mode !== "default") {
    throw new CliError("--file-edit-tools cannot be used with --mode plan or --mode review (omit --mode)");
  }
}

function defaultValidateHostIsolation({ vendor, mode, hostHooks, hostDocs, hostMcp, hostSkills, hostShell, adapter, registry }) {
  const adapters = registry.list();
  const vendorsForFlag = (flag) => adapters.filter((item) => item.isolation?.supportedFlags?.has?.(flag)).map((item) => item.name);
  const supports = (flag) => Boolean(adapter?.isolation?.supportedFlags?.has?.(flag));
  if (hostShell !== undefined && !supports("shell")) {
    throw new CliError(`--host-shell/--no-host-shell is supported only for ${formatVendorList(vendorsForFlag("shell"))}`);
  }
  if (hostShell !== undefined && mode !== "plan" && mode !== "review") {
    throw new CliError("--host-shell/--no-host-shell requires --mode plan or --mode review");
  }
  if ((hostHooks !== undefined || hostDocs !== undefined) && !supports("hooks") && !supports("docs")) {
    const hint = adapter?.isolation?.unsupportedHostFlagHint;
    throw new CliError(`--host-hooks/--no-host-hooks and --host-docs/--no-host-docs are supported only for ${formatVendorList(vendorsForFlag("hooks"))}${hint ? `. ${hint}` : ""}`);
  }
  if (hostMcp !== undefined && !supports("mcp")) {
    throw new CliError(`--host-mcp/--no-host-mcp is supported only for ${formatVendorList(vendorsForFlag("mcp"))}`);
  }
  if (hostSkills !== undefined && !supports("skills")) {
    throw new CliError(`--host-skills is supported only for ${formatVendorList(vendorsForFlag("skills"))}`);
  }
  adapter?.validation?.validateHostIsolation?.({ vendor, mode, hostHooks, hostDocs, hostMcp, hostSkills, hostShell });
}

function defaultValidateEffort({ vendor, effort, route, adapter, registry }) {
  if (!adapter?.models?.supportsEffortFlag) {
    const allowed = registry.list().filter((item) => item.models?.supportsEffortFlag).map((item) => item.name);
    throw new CliError(`--effort is supported only for ${formatVendorList(allowed)}`);
  }
  const allowedEffort = route.efforts.length > 0
    ? route.efforts
    : (adapter.models.defaultEfforts ?? ["low", "medium", "high", "xhigh", "max", "ultra"]);
  if (!allowedEffort.includes(effort)) {
    throw new CliError(`invalid --effort: ${effort} (${vendor} accepts ${allowedEffort.join(", ")})`);
  }
}

export function createCliParser(hooks = {}) {
  const defaultConflicts = createOutputConflicts({ expandImageOutputPaths, originalImageBackupPath });
  const {
    dispatchModes = DISPATCH_MODES,
    minImageCount = MIN_IMAGE_COUNT,
    maxImageCount = MAX_IMAGE_COUNT,
    isPolicyError = (error) => error instanceof PolicyError || error?.name === "PolicyError",
    usageText = () => "",
    availableVendorCatalog,
    rankedCatalogMatches,
    winningMatches,
    resolvePreRoute = ({ pinnedVendor, model, effort, deps, registry }) => {
      const candidates = pinnedVendor
        ? [registry.get(pinnedVendor)].filter(Boolean)
        : registry.list();
      for (const candidate of candidates) {
        const hit = candidate.models?.preRoute?.({ pinnedVendor, model, effort, deps, availableVendorCatalog });
        if (hit) return hit;
      }
      return null;
    },
    resolveVendorModelAlias = (_vendor, model) => model,
    resolveModelRouteDetailed = (model) => {
      throw new CliError(`unknown model for automatic vendor routing: ${model}`);
    },
    postRouteModelEffort = ({ preRoute, vendor, model, effort, deps, registry }) => {
      const target = registry.get(vendor);
      return target?.models?.postRoute
        ? target.models.postRoute({ preRoute, vendor, model, effort, deps, availableVendorCatalog })
        : { model, effort };
    },
    validateEffort = defaultValidateEffort,
    validateAnalyzeInputs = (options, deps, adapter) => {
      adapter?.validation?.validateAnalyzeInputs?.(options, deps, {
        availableVendorCatalog,
        rankedCatalogMatches,
        winningMatches,
      });
    },
    validateImageGenerateOptions = null,
    validateVendorRequirements = ({ vendor, operation, model, effort, out, err, mode, adapter }) => {
      adapter?.validation?.validateCliRequirements?.({ vendor, operation, model, effort, out, err, mode });
    },
    validateHostIsolation = defaultValidateHostIsolation,
    outputConflicts = defaultConflicts.outputConflicts,
    receiptConflicts = defaultConflicts.receiptConflicts,
  } = hooks;

  return function parseCli(argv, startCwd = process.cwd(), deps = {}) {
    const registry = deps.registry ?? hooks.registry ?? DEFAULT_ADAPTER_REGISTRY;
    const operationRegistry = deps.operations ?? hooks.operations ?? DEFAULT_OPERATION_REGISTRY;
    const vendorInputs = registry.acceptedInputs;
    const operations = operationRegistry.names;
    const raw = { inputs: [] };
    const seen = new Set();

    for (let index = 0; index < argv.length; index += 1) {
      const flag = argv[index];
      if (flag === "--input") {
        if (index + 1 >= argv.length || argv[index + 1].startsWith("--")) throw new CliError("--input requires a value");
        raw.inputs.push(argv[++index]);
        continue;
      }
      if (flag === "--expect-output") {
        if (index + 1 >= argv.length || argv[index + 1].startsWith("--")) throw new CliError("--expect-output requires a value");
        (raw.expectOutputs ??= []).push(argv[++index]);
        continue;
      }
      if (!SINGLE_OPTIONS.has(flag)) {
        throw new CliError(`unknown argument: ${flag}\n${usageText({ registry, operationRegistry })}`);
      }
      if (seen.has(flag)) throw new CliError(`duplicate option: ${flag}`);
      seen.add(flag);
      if (BOOLEAN_OPTIONS.has(flag)) {
        if (flag === "--dry-run") raw.dryRun = true;
        else raw[flag.slice(2)] = true;
      } else {
        if (index + 1 >= argv.length || argv[index + 1].startsWith("--")) throw new CliError(`${flag} requires a value`);
        raw[flag.slice(2)] = argv[++index];
      }
    }

    const modelRequested = raw.model;
    const shorthand = splitModelEffort(raw.model, raw.effort);
    let model = shorthand.model;
    const effortRequested = shorthand.effort;
    let effort = shorthand.effort === undefined ? undefined : normalizeEffort(shorthand.effort);
    validateModelValue(model);

    if (raw.vendor !== undefined && !vendorInputs.includes(raw.vendor)) {
      throw new CliError(`--vendor must be one of: ${vendorInputs.join(", ")}`);
    }
    if (!raw.vendor && !model) throw new CliError("--vendor is required when --model is omitted");

    const pinnedVendor = raw.vendor ? registry.normalize(raw.vendor) : undefined;
    const preRoute = resolvePreRoute({ pinnedVendor, model, effort, deps, registry });
    let route;
    if (preRoute) {
      route = preRoute.route;
    } else if (pinnedVendor) {
      const adapter = registry.get(pinnedVendor);
      const resolvedModel = adapter?.catalogMode === "direct-only"
        ? model
        : resolveVendorModelAlias(pinnedVendor, model, deps);
      route = { vendor: pinnedVendor, model: resolvedModel, efforts: [] };
    } else {
      route = resolveModelRouteDetailed(model, deps);
    }

    const vendor = route.vendor;
    model = route.model;
    ({ model, effort } = postRouteModelEffort({ preRoute, vendor, model, effort, deps, registry }));
    validateModelValue(model);

    const operation = raw.operation ?? "text";
    if (!operations.includes(operation)) {
      throw new CliError(`--operation must be one of: ${operations.join(", ")}`);
    }
    const explicitModes = dispatchModes.filter((value) => value !== "default");
    if (raw.mode !== undefined && !explicitModes.includes(raw.mode)) {
      throw new CliError(`--mode must be one of: ${explicitModes.join(", ")} (omit --mode for the full-access default call)`);
    }
    const mode = raw.mode ?? "default";
    const adapter = registry.get(vendor);
    try {
      if (adapter?.modes?.effectiveMode) {
        adapter.modes.effectiveMode({ vendor, operation, mode });
      }
    } catch (error) {
      if (isPolicyError(error)) throw new CliError(error.message);
      throw error;
    }

    if (!raw.brief) throw new CliError("--brief is required");
    const brief = absoluteFrom(startCwd, raw.brief);
    const cwd = absoluteFrom(startCwd, raw.cwd ?? startCwd);
    const inputs = raw.inputs.map((value) => absoluteFrom(startCwd, value));
    const out = raw.out ? absoluteFrom(startCwd, raw.out) : undefined;
    const err = raw.err ? absoluteFrom(startCwd, raw.err) : undefined;
    const imageOut = raw["image-out"] === undefined ? undefined : absoluteFrom(startCwd, raw["image-out"]);
    const aspectRatio = raw["aspect-ratio"];
    const background = raw.background;
    const imageEnhance = raw["no-image-enhance"] === true ? false : undefined;

    let count;
    if (raw.count !== undefined) {
      const rawCountStr = String(raw.count).trim();
      const parsedCount = /^\d+$/.test(rawCountStr) ? Number(rawCountStr) : NaN;
      if (!Number.isInteger(parsedCount) || parsedCount < minImageCount || parsedCount > maxImageCount) {
        throw new CliError(`--count must be an integer from ${minImageCount} to ${maxImageCount}`);
      }
      count = parsedCount;
    }

    const expectOutputFile = raw["expect-output-file"] === undefined ? undefined : absoluteFrom(startCwd, raw["expect-output-file"]);
    if (raw.expectOutputs !== undefined && expectOutputFile !== undefined) {
      throw new CliError("--expect-output and --expect-output-file cannot both be given");
    }
    const expectOutputs = expectOutputFile === undefined ? (raw.expectOutputs ?? []) : loadExpectOutputFile(expectOutputFile);
    const expectOutput = expectOutputs[0];
    const lensId = raw["lens-id"] ?? null;
    if (lensId !== null && (lensId.length < 1 || lensId.length > 64 || /[\x00-\x1f\x7f]/.test(lensId))) {
      throw new CliError("--lens-id must be 1 to 64 characters without control characters");
    }

    assertRegularFile(brief, "brief");
    if (statSync(brief).size > MAX_BRIEF_BYTES) throw new CliError("brief exceeds 8MB");
    assertDirectory(cwd, "cwd");

    if (effort !== undefined) {
      validateEffort({ vendor, effort, route, adapter, registry });
    }

    const op = operationRegistry.get(operation);
    if (op && op.allowsImageFlags === false) {
      const misplaced = [
        aspectRatio !== undefined ? "--aspect-ratio" : null,
        background !== undefined ? "--background" : null,
        imageOut !== undefined ? "--image-out" : null,
        count !== undefined ? "--count" : null,
        imageEnhance === false ? "--no-image-enhance" : null,
      ].filter(Boolean);
      if (misplaced.length > 0) {
        throw new CliError(`${misplaced.join(", ")} require${misplaced.length === 1 ? "s" : ""} --operation image-generate (current: ${operation})`);
      }
    }

    if (op?.isAnalyze) {
      if (inputs.length === 0) throw new CliError(`${operation} requires at least one --input`);
      for (const input of inputs) assertRegularFile(input, "input");
      validateAnalyzeInputs({ vendor, operation, model, inputs }, deps, adapter);
    } else if (op && op.allowsImageFlags === true && typeof validateImageGenerateOptions === "function") {
      validateImageGenerateOptions({ vendor, operation, aspectRatio, background, imageOut, count, inputs }, { adapter, registry, deps });
    } else if (op && typeof op.validateOptions === "function") {
      op.validateOptions({ vendor, operation, mode, model, effort, inputs, aspectRatio, background, imageOut, count }, { adapter, registry, deps });
    } else if (inputs.length > 0) {
      throw new CliError("--input is supported only for image-analyze, media-analyze, or image-generate");
    }

    const tokenSource = expectOutputFile === undefined ? "--expect-output" : "--expect-output-file";
    if (expectOutputs.length > MAX_EXPECT_OUTPUTS) {
      throw new CliError(expectOutputFile === undefined
        ? `--expect-output may be repeated at most ${MAX_EXPECT_OUTPUTS} times`
        : `--expect-output-file may contain at most ${MAX_EXPECT_OUTPUTS} tokens (found ${expectOutputs.length})`);
    }
    if (expectOutput !== undefined) {
      if (!out) throw new CliError(`${tokenSource} requires --out`);
      const invalidIndex = expectOutputs.findIndex((value) => value.length > MAX_FREE_STRING || !/^[\x21-\x7e]+$/.test(value));
      if (invalidIndex >= 0) {
        const preview = JSON.stringify(expectOutputs[invalidIndex].length > 40 ? `${expectOutputs[invalidIndex].slice(0, 40)}…` : expectOutputs[invalidIndex]);
        throw new CliError(`${tokenSource} token ${invalidIndex + 1} ${preview} must be a 1 to ${MAX_FREE_STRING} character ASCII token without whitespace`);
      }
    }

    const expectedTotal = raw["expect-total"] === undefined ? null : Number(raw["expect-total"]);
    if (expectedTotal !== null) {
      if (!Number.isInteger(expectedTotal) || expectedTotal < 1 || expectedTotal > MAX_EXPECT_TOTAL) {
        throw new CliError(`--expect-total must be an integer from 1 to ${MAX_EXPECT_TOTAL}`);
      }
      if (expectOutputs.length === 0) throw new CliError("--expect-total requires at least one --expect-output");
      if (expectedTotal < expectOutputs.length) {
        throw new CliError("--expect-total must be at least the number of --expect-output tokens");
      }
    }

    validateVendorRequirements({ vendor, operation, model, effort, out, err, mode, adapter });

    const hostHooks = hostIsolationSwitch(raw, "host-hooks", "no-host-hooks");
    const hostDocs = hostIsolationSwitch(raw, "host-docs", "no-host-docs");
    const hostMcp = hostIsolationSwitch(raw, "host-mcp", "no-host-mcp");
    const hostSkills = raw["host-skills"] === true ? "enabled" : undefined;
    const hostShellSwitch = hostIsolationSwitch(raw, "host-shell", "no-host-shell");
    const hostShell = hostShellSwitch === undefined ? undefined : (hostShellSwitch === "allowed" ? "open" : "closed");
    validateHostIsolation({ vendor, mode, hostHooks, hostDocs, hostMcp, hostSkills, hostShell, adapter, registry });
    const keepSession = raw["keep-session"] === true ? true : undefined;
    if (keepSession === true) {
      validateKeepSession({ keepSession, adapter, registry });
    }
    const fileEditTools = raw["file-edit-tools"] === true ? true : undefined;
    if (fileEditTools === true) {
      validateFileEditTools({ fileEditTools, mode, adapter, registry });
    }

    const timeout = raw.timeout === undefined ? 3600 : Number(raw.timeout);
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > 3600) {
      throw new CliError("--timeout must be an integer from 1 to 3600");
    }

    const conflicts = outputConflicts({ brief, inputs, expectOutputFile, out, err, imageOut, count });
    if (conflicts.brief) throw new CliError("--out/--err/--image-out must not equal --brief");
    if (conflicts.input) throw new CliError("--out/--err/--image-out must not equal --input");
    if (conflicts.expectOutputFile) throw new CliError("--out/--err/--image-out must not equal --expect-output-file");
    if (conflicts.outAndErr) throw new CliError("--out and --err must not refer to the same file");
    if (conflicts.imageOutConflict) throw new CliError("--image-out must not refer to the same file as --out or --err");
    if (receiptConflicts({ brief, inputs, expectOutputFile, out, err, imageOut, count }, deps.env ?? process.env)) {
      throw new CliError("--out/--err/--image-out must not equal the resolved raw receipt sink");
    }

    return {
      vendor, operation, mode, ...(raw.mode === undefined ? { modeOmitted: true } : {}),
      brief, cwd, modelRequested, model, effortRequested, effort, inputs, timeout, out, err,
      ...(aspectRatio !== undefined ? { aspectRatio } : {}),
      ...(background !== undefined ? { background } : {}),
      ...(imageOut !== undefined ? { imageOut } : {}),
      ...(count !== undefined ? { count } : {}),
      ...(imageEnhance === false ? { imageEnhance: false } : {}),
      expectOutputFile, expectOutput, ...(expectOutputs.length ? { expectOutputs } : {}), expectedTotal, lensId,
      dryRun: raw.dryRun ?? false,
      hostHooks, hostDocs, hostMcp, hostSkills, hostShell,
      ...(keepSession === true ? { keepSession: true } : {}),
      ...(fileEditTools === true ? { fileEditTools: true } : {}),
    };
  };
}
