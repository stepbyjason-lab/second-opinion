import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { MAX_EXPECT_TOTAL } from "../portable-receipt.mjs";
import { DEFAULT_ADAPTER_REGISTRY } from "../adapters/registry.mjs";
import {
  expandImageOutputPaths as defaultExpandImageOutputPaths,
  hasImageGenerateControls,
  originalImageBackupPath as defaultOriginalImageBackupPath,
} from "../adapters/contract.mjs";
import { DEFAULT_OPERATION_REGISTRY } from "../operations/registry.mjs";
import {
  CliError,
  DISPATCH_MODES,
  MODEL_CATALOG_REFRESH_ARG,
  NO_ISOLATION_NOTICE,
  PolicyError,
} from "./constants.mjs";
import {
  absoluteFrom,
  createOutputConflicts,
  readUserConfig,
  sameFileIdentity,
} from "./io-guards.mjs";
import {
  redactArgv,
  redactEvidenceValue,
  redactNullable,
  resolveReceiptSinks,
  writeCliDispatchReceipts,
} from "./receipt.mjs";
import { resolveExecutableFromSpec } from "./executable.mjs";
import { createModelCatalogManager } from "./model-catalog.mjs";
import { createModelResolver } from "./resolve.mjs";
import { HELP_FLAGS, createCliParser, validateFileEditTools, validateKeepSession } from "./cli-parser.mjs";
import { createOutputMarkerCheck } from "./output-checks.mjs";
import { executeChildInvocation } from "./cli-executor.mjs";

export { createOutputConflicts };

function isGitRepository(cwd) {
  const result = spawnSync("git", ["-C", cwd, "rev-parse", "--is-inside-work-tree"], {
    shell: false,
    encoding: "utf8",
    windowsHide: true,
  });
  return result.status === 0 && result.stdout.trim() === "true";
}

export function createRegistryModelServices(registry = DEFAULT_ADAPTER_REGISTRY) {
  const adapters = registry.list();
  const catalogVendors = registry.catalogVendors();
  const localCatalogVendors = adapters
    .filter((adapter) => adapter.catalogMode === "local-per-call")
    .map((adapter) => adapter.name);
  const optionalRoutingVendors = adapters
    .filter((adapter) => adapter.catalogMode !== "direct-only" && adapter.requiredForAutoRoute === false)
    .map((adapter) => adapter.name);
  const directOnlyVendors = adapters
    .filter((adapter) => adapter.catalogMode === "direct-only")
    .map((adapter) => adapter.name);
  const vendorPrefixes = adapters.flatMap((adapter) => (adapter.routeHintPrefixes ?? []).map((prefix) => [prefix, adapter.name]));
  const defaultModelByVendor = Object.fromEntries(
    adapters.filter((adapter) => adapter.models?.defaultModel).map((adapter) => [adapter.name, adapter.models.defaultModel]),
  );
  const stripEffortTailVendors = adapters
    .filter((adapter) => adapter.models?.stripEffortTail)
    .map((adapter) => adapter.name);
  const autoRouteExcludeBareByVendor = Object.fromEntries(
    adapters
      .filter((adapter) => Array.isArray(adapter.models?.autoRouteExcludeBareTokens) && adapter.models.autoRouteExcludeBareTokens.length > 0)
      .map((adapter) => [adapter.name, adapter.models.autoRouteExcludeBareTokens]),
  );
  const localResolverVendor = localCatalogVendors[0] ?? null;

  const catalogManager = createModelCatalogManager({
    catalogVendors,
    localCatalogVendors,
    normalizeRecord: (vendor, value) => {
      const normalizer = registry.get(vendor)?.models?.normalizeCatalogRecord;
      return normalizer ? normalizer(value) : value;
    },
    readLocalCatalog: (vendor, env) => registry.get(vendor)?.models?.readLocalCatalog?.(env) ?? [],
    liveCatalogs: (deps) => Object.fromEntries(
      catalogVendors.map((vendor) => [
        vendor,
        registry.get(vendor)?.models?.liveCatalog?.(deps) ?? { available: false, models: [] },
      ]),
    ),
  });

  const modelResolver = createModelResolver({
    catalogVendors,
    optionalRoutingVendors,
    directOnlyVendors,
    vendorPrefixes,
    availableVendorCatalog: catalogManager.availableVendorCatalog,
    discoverModelCatalogs: catalogManager.discoverModelCatalogs,
    defaultModelByVendor,
    familySlugMatch: (vendor, record, key) => registry.get(vendor)?.models?.familySlugMatch?.(record, key) ?? null,
    stripEffortTailVendors,
    autoRouteExcludeBareByVendor,
    localResolverVendor,
    localResolverVendors: localCatalogVendors,
    readLocalCatalog: (vendor, env) => registry.get(vendor)?.models?.readLocalCatalog?.(env) ?? [],
  });

  return { catalogManager, modelResolver };
}

// Single prompt composition point: raw brief bytes -> enhancer hook (identity by default) ->
// adapter input / image control wrapping. Both stdin and temp-file vendors consume the same Buffer.
const USER_BRIEF_OPEN = Buffer.from("<user-brief>\n", "utf8");

function defaultPromptEnhancer(briefBytes) {
  return briefBytes;
}

function defaultComposeVendorInput(options, brief, adapter, promptEnhancer = defaultPromptEnhancer, enhanceContext = {}) {
  const raw = Buffer.isBuffer(brief) ? brief : Buffer.from(brief);
  const enhanced = promptEnhancer(raw, { options, adapter, ...enhanceContext });
  const isStructured = Boolean(enhanced && typeof enhanced === "object" && !Buffer.isBuffer(enhanced) && Buffer.isBuffer(enhanced.brief));
  const input = isStructured ? enhanced.brief : (Buffer.isBuffer(enhanced) ? enhanced : Buffer.from(enhanced));
  const imageEnhance = isStructured ? enhanced.imageEnhance : undefined;
  const wrapBrief = isStructured && Boolean(enhanced.wrapBrief);
  const enhanceHeader = isStructured && Buffer.isBuffer(enhanced.header) ? enhanced.header : Buffer.alloc(0);
  const enhanceRawBrief = isStructured && Buffer.isBuffer(enhanced.rawBrief) ? enhanced.rawBrief : raw;
  if (adapter?.modes?.composeInput) {
    const wrapped = adapter.modes.composeInput(options, input);
    if (wrapped !== input) return isStructured ? { brief: wrapped, imageEnhance } : wrapped;
  }
  if (hasImageGenerateControls(options) && adapter?.imageGenerate?.composeControl) {
    const { prefix, suffix } = adapter.imageGenerate.composeControl(options);
    if (wrapBrief && prefix.length >= USER_BRIEF_OPEN.length && prefix.subarray(prefix.length - USER_BRIEF_OPEN.length).equals(USER_BRIEF_OPEN)) {
      const prefixHead = prefix.subarray(0, prefix.length - USER_BRIEF_OPEN.length);
      return { brief: Buffer.concat([prefixHead, enhanceHeader, USER_BRIEF_OPEN, enhanceRawBrief, suffix]), imageEnhance };
    }
    if (prefix.length > 0 || suffix.length > 0) {
      const combined = Buffer.concat([prefix, input, suffix]);
      return isStructured ? { brief: combined, imageEnhance } : combined;
    }
  }
  return isStructured ? { brief: input, imageEnhance } : input;
}

function resolveValidatedEffectiveMode(adapter, options) {
  const mode = options?.mode === undefined ? "default" : options.mode;
  if (!DISPATCH_MODES.includes(mode)) {
    throw new PolicyError("invalid_mode", `invalid_mode: unsupported dispatch mode ${JSON.stringify(mode)}`);
  }
  if (!adapter?.modes?.effectiveMode) return mode;
  return adapter.modes.effectiveMode({ ...options, mode });
}

function resolveValidatedInputProfile(adapter, options) {
  const mode = options?.mode === undefined ? "default" : options.mode;
  if (!DISPATCH_MODES.includes(mode)) {
    throw new PolicyError("invalid_mode", `invalid_mode: unsupported dispatch mode ${JSON.stringify(mode)}`);
  }
  if (!adapter?.modes?.inputProfile) return "none";
  return adapter.modes.inputProfile({ ...options, mode });
}

function buildAdapterInvocation(adapter, options) {
  if (!adapter?.invocation?.buildInvocation) {
    throw new CliError(`unknown vendor: ${options.vendor}`);
  }
  resolveValidatedEffectiveMode(adapter, options);
  const plan = adapter.isolation?.plan?.(options) ?? { argv: [], env: {} };
  const extraArgv = adapter.isolation?.extraArgv?.(options) ?? [];
  const hostIsolation = {
    argv: [...(plan.argv ?? []), ...extraArgv],
    env: Object.entries(plan.env ?? {}).map(([name, value]) => `${name}=${value}`),
  };
  return adapter.invocation.buildInvocation(options, hostIsolation);
}

export function createOrchestrator(hooks = {}) {
  const defaultRegistry = hooks.registry ?? DEFAULT_ADAPTER_REGISTRY;
  const defaultOperations = hooks.operations ?? DEFAULT_OPERATION_REGISTRY;
  const { catalogManager, modelResolver } = createRegistryModelServices(defaultRegistry);
  const defaultParser = hooks.parseCli ?? createCliParser({
    registry: defaultRegistry,
    operations: defaultOperations,
    usageText: hooks.usageText,
    availableVendorCatalog: catalogManager.availableVendorCatalog,
    rankedCatalogMatches: modelResolver.rankedCatalogMatches,
    winningMatches: modelResolver.winningMatches,
    resolveVendorModelAlias: modelResolver.resolveVendorModelAlias,
    resolveModelRouteDetailed: modelResolver.resolveModelRouteDetailed,
  });

  const {
    expandImageOutputPaths = defaultExpandImageOutputPaths,
    originalImageBackupPath = defaultOriginalImageBackupPath,
    isPolicyError = (error) => error instanceof PolicyError || error?.name === "PolicyError",
    isAnalyzeOperation = (opName, opRegistry) => opRegistry.isAnalyze(opName),
    usageText = () => "",
    parseCli = defaultParser,
    refreshModelCatalogsInBackground = catalogManager.refreshModelCatalogsInBackground,
    resolveModelForRun = (_vendor, model, env, adapter) => (
      adapter?.catalogMode === "local-per-call" ? modelResolver.resolveLocalModelAlias(model, env, adapter.name) : model
    ),
    initialMediaInspection = (options, adapter) => adapter?.invocation?.initialMediaInspection?.(options) ?? null,
    validateAnalyzeInputs = (options, deps, adapter) => {
      adapter?.validation?.validateAnalyzeInputs?.(options, deps, {
        availableVendorCatalog: catalogManager.availableVendorCatalog,
        rankedCatalogMatches: modelResolver.rankedCatalogMatches,
        winningMatches: modelResolver.winningMatches,
      });
    },
    validateVendorRunRequirements = (options, adapter) => adapter?.validation?.validateRunRequirements?.(options) ?? null,
    prepareVendorRun = (options, deps, adapter) => adapter?.invocation?.prepareRun?.(options, deps) ?? options,
    cleanupVendorRun = (options, adapter) => adapter?.invocation?.cleanupRun?.(options),
    promptEnhancer = defaultPromptEnhancer,
    composeVendorInput = (options, brief, adapter, enhanceContext) => defaultComposeVendorInput(options, brief, adapter, promptEnhancer, enhanceContext),
    collectVendorUsage = (options, invoked, env, observation, registry) => {
      if (!invoked) return { usage: null, status: "not-invoked" };
      const target = (registry ?? defaultRegistry).get(options.vendor);
      if (target?.usage?.collectUsage) {
        return target.usage.collectUsage(options, invoked, env, observation);
      }
      return { usage: null, status: "unsupported-vendor" };
    },
    needsSequentialImageCount = (options, adapter) => adapter?.invocation?.needsSequentialImageCount?.(options) ?? false,
    usesJsonStdout = (options, adapter) => adapter?.invocation?.usesJsonStdout?.(options) ?? false,
    usesJsonEnvelope = (options, adapter) => adapter?.invocation?.usesJsonEnvelope?.(options) ?? false,
    usesAppServerMode = (options, adapter) => adapter?.invocation?.usesAppServerMode?.(options) ?? false,
    usesEventStream = (options, argv, adapter) => adapter?.invocation?.usesEventStream?.(options, argv) ?? false,
    createEventStreamReader = (adapter) => adapter?.invocation?.createEventStreamReader?.() ?? null,
    permissionModeNotice = (reader, code, adapter) => adapter?.invocation?.permissionModeNotice?.(reader, code) ?? null,
    createAppServerSession = (params, adapter) => adapter?.invocation?.createAppServerSession?.(params) ?? null,
    detectMediaOmission = (text, adapter) => adapter?.invocation?.detectMediaOmission?.(text) ?? null,
    inspectJsonOutput = (options, captured, adapter) => adapter?.invocation?.inspectJsonOutput?.(options, captured) ?? { valid: true, status: "ok" },
    jsonVendorLabel = (vendor, adapter) => adapter?.displayLabel ?? vendor,
    detectHeadlessDenial = (text, _options, adapter) => adapter?.invocation?.detectStderrDenial?.(text) ?? null,
    capturesStderrTail = (options, adapter) => adapter?.invocation?.capturesStderrTail?.(options) ?? false,
    closesStdinEmpty = (options, adapter) => adapter?.invocation?.stdinMode?.(options) !== "brief-file",
    stripVendorEnv = (_options, adapter) => adapter?.isolation?.extraChildEnvStripKeys ?? [],
    needsHostIsolationEnv = (options, adapter) => adapter?.isolation?.needsHarnessEnv?.(options) ?? false,
    applyHostIsolationEnv = (env, _options, adapter) => adapter?.isolation?.applyHarnessEnv?.(env) ?? { ...env },
    applyVendorHostIsolationEnv = (env, options, adapter) => adapter?.isolation?.applyEnv?.(env, options) ?? env,
    imageTargetCount = (options, adapter) => adapter?.invocation?.imageTargetCount?.(options) ?? 1,
    defaultImageGenerateReceipt = (options) => defaultOperations.get(options.operation)?.defaultReceipt?.(options) ?? null,
    resolveExecutableForRun = (_vendor, adapter) => resolveExecutableFromSpec(adapter?.executable),
    buildInvocationFallback = null,
    executeGenerationCli = null,
    listModels = null,
  } = hooks;

  const conflictHelpers = createOutputConflicts({ expandImageOutputPaths, originalImageBackupPath });
  const executorHooks = {
    cleanupVendorRun,
    usesJsonStdout,
    usesJsonEnvelope,
    usesAppServerMode,
    usesEventStream,
    createEventStreamReader,
    permissionModeNotice,
    createAppServerSession,
    detectMediaOmission,
    inspectJsonOutput,
    jsonVendorLabel,
    detectHeadlessDenial,
    capturesStderrTail,
    closesStdinEmpty,
    stripVendorEnv,
    needsHostIsolationEnv,
    applyHostIsolationEnv,
    applyVendorHostIsolationEnv,
    imageTargetCount,
  };

  function writeDispatchReceipts(stderr, options, exit, startedAt, invoked, outputCheckStatus, env, vendorObservation, writers, internalReceipt, sinks, registry) {
    if (hooks.writeDispatchReceipts) {
      return hooks.writeDispatchReceipts(stderr, options, exit, startedAt, invoked, outputCheckStatus, env, vendorObservation, writers, internalReceipt, sinks, registry);
    }
    const activeRegistry = registry ?? defaultRegistry;
    const adapter = activeRegistry?.get?.(options.vendor);
    return writeCliDispatchReceipts({
      options,
      exit,
      startedAt,
      invoked,
      outputCheckStatus,
      env,
      vendorObservation,
      writers,
      internalReceipt,
      collectUsage: (opts, inv, envObj, obs) => collectVendorUsage(opts, inv, envObj, obs, activeRegistry),
      resolveEffectiveMode: (opts) => resolveValidatedEffectiveMode(adapter, opts),
      resolveInputProfile: (opts) => resolveValidatedInputProfile(adapter, opts),
      resolveExecutableLabel: (vendor) => activeRegistry?.get?.(vendor)?.executable?.binaryName ?? vendor,
      defaultImageGenerateReceipt,
      callerFilesList: conflictHelpers.callerFiles,
      sameFileFn: sameFileIdentity,
    }, sinks, stderr);
  }

  async function run(options, deps = { spawn }) {
    const registry = deps.registry ?? defaultRegistry;
    const operationRegistry = deps.operations ?? defaultOperations;
    const env = deps.env ?? process.env;
    const configPath = deps.configPath ?? deps.receiptConfigPath;
    const resolvedReceiptSinks = deps.receiptSinks ?? resolveReceiptSinks(env, configPath);
    const userConfig = readUserConfig(configPath);
    const normalizedVendor = registry.normalize(options.vendor);
    const adapter = registry.get(normalizedVendor);
    const op = operationRegistry.get(options.operation);
    const modelRequested = options.modelRequested ?? options.model;
    const modeOmitted = options.mode === undefined || (options.mode === "default" && options.modeOmitted === true);
    const normalizedMode = options.mode === undefined ? "default" : options.mode;
    options = {
      ...options,
      vendor: normalizedVendor,
      mode: normalizedMode,
      isolationNotice: undefined,
      modelRequested,
      model: resolveModelForRun(normalizedVendor, options.model, env, adapter),
      brief: absoluteFrom(process.cwd(), options.brief),
      inputs: (options.inputs ?? []).map((input) => absoluteFrom(process.cwd(), input)),
      expectOutputFile: options.expectOutputFile ? absoluteFrom(process.cwd(), options.expectOutputFile) : undefined,
      out: options.out ? absoluteFrom(process.cwd(), options.out) : undefined,
      err: options.err ? absoluteFrom(process.cwd(), options.err) : undefined,
      imageOut: options.imageOut ? absoluteFrom(process.cwd(), options.imageOut) : undefined,
    };
    const spawnImpl = deps.spawn ?? spawn;
    const parentStdout = deps.stdout ?? process.stdout;
    const parentStderr = deps.stderr ?? process.stderr;
    const receiptWriters = deps.receiptWriters;
    const internalReceipt = deps.internalReceiptPath ? absoluteFrom(process.cwd(), deps.internalReceiptPath) : undefined;
    const startedAt = Date.now();

    if ((options.expectOutputs !== undefined && !Array.isArray(options.expectOutputs))
      || (options.expectOutput !== undefined && (!Array.isArray(options.expectOutputs) || options.expectOutput !== options.expectOutputs[0]))) {
      parentStderr.write("dispatch validation error: run() accepts expectOutputs; expectOutput must match its first token\n");
      return 2;
    }
    if (options.expectedTotal !== undefined && options.expectedTotal !== null) {
      const declared = options.expectedTotal;
      const registered = Array.isArray(options.expectOutputs) ? options.expectOutputs.length : 0;
      const reason = !Number.isInteger(declared) || declared < 1 || declared > MAX_EXPECT_TOTAL
        ? `must be an integer from 1 to ${MAX_EXPECT_TOTAL}`
        : registered === 0
          ? "requires at least one expectOutputs token"
          : declared < registered
            ? "must be at least the number of expectOutputs tokens"
            : null;
      if (reason) {
        parentStderr.write(`dispatch validation error: run() expectedTotal ${reason}\n`);
        return 2;
      }
    }

    const expectedOutputTokens = options.expectOutputs ?? [];
    const mediaInspection = initialMediaInspection(options, adapter);
    options = {
      ...options,
      ...(mediaInspection ? { mediaInspection: options.mediaInspection ?? mediaInspection } : {}),
      outputChecks: expectedOutputTokens.length
        ? expectedOutputTokens.map((token) => ({ token, status: "missing" }))
        : null,
    };
    const outputCheckStatus = expectedOutputTokens.length ? "not-evaluated" : "not-requested";

    const conflicts = conflictHelpers.outputConflicts(options);
    if (conflicts.brief) {
      parentStderr.write("dispatch validation error: --out/--err/--image-out must not equal --brief\n");
      return 2;
    }
    if (conflicts.input) {
      parentStderr.write("dispatch validation error: --out/--err/--image-out must not equal --input\n");
      return 2;
    }
    if (conflicts.expectOutputFile) {
      parentStderr.write("dispatch validation error: --out/--err/--image-out must not equal --expect-output-file\n");
      return 2;
    }
    if (conflicts.outAndErr) {
      parentStderr.write("dispatch validation error: --out and --err must not refer to the same file\n");
      return 2;
    }
    if (conflicts.imageOutConflict) {
      parentStderr.write("dispatch validation error: --image-out must not refer to the same file as --out or --err\n");
      return 2;
    }
    if (conflictHelpers.receiptConflicts(options, env, resolvedReceiptSinks)) {
      parentStderr.write("dispatch validation error: --out/--err/--image-out must not equal SECOND_OPINION_RECEIPT\n");
      return 2;
    }
    const portableError = conflictHelpers.portableConfigError(options, env, resolvedReceiptSinks);
    if (portableError) {
      parentStderr.write(`dispatch validation error: ${portableError}\n`);
      return 2;
    }

    const withFailure = (opts, failureClass, failureActor, remedy, portableRemedy = remedy) => ({
      ...opts,
      failureClass,
      failureActor,
      remedy,
      portableRemedy,
    });
    const classifyCatchFailure = (error, code, detail) => {
      if (isPolicyError(error) && ["channel_mixing", "not_executable", "executable_not_found"].includes(error?.classification)) {
        return {
          failureClass: "executable-not-found",
          failureActor: "user",
          remedy: detail,
          portableRemedy: "Canonical vendor executable not found or not executable; verify installation and PATH.",
        };
      }
      if (code === 2) {
        return {
          failureClass: "bad-invocation",
          failureActor: "caller",
          remedy: detail,
          portableRemedy: "Validation failed for CLI arguments or inputs; inspect stderr.",
        };
      }
      return {
        failureClass: "unclassified",
        failureActor: "dispatcher",
        remedy: detail,
        portableRemedy: "Internal preparation failed; inspect stderr.",
      };
    };

    if (options.imageEnhance !== undefined && typeof options.imageEnhance !== "boolean") {
      parentStderr.write("dispatch validation error: run() imageEnhance must be a boolean\n");
      writeDispatchReceipts(parentStderr, withFailure(options, "bad-invocation", "caller", "Pass a boolean value for imageEnhance."), 2, startedAt, false, outputCheckStatus, env, undefined, receiptWriters, internalReceipt, resolvedReceiptSinks, registry);
      return 2;
    }
    if (options.imageEnhance === false && options.operation !== "image-generate") {
      parentStderr.write(`dispatch validation error: --no-image-enhance requires --operation image-generate (current: ${options.operation})\n`);
      writeDispatchReceipts(parentStderr, withFailure(options, "bad-invocation", "caller", "Use --no-image-enhance only with --operation image-generate."), 2, startedAt, false, outputCheckStatus, env, undefined, receiptWriters, internalReceipt, resolvedReceiptSinks, registry);
      return 2;
    }
    if (options.operation === "image-generate" && typeof promptEnhancer?.resolveSetting === "function") {
      const enhanceSetting = promptEnhancer.resolveSetting(options, userConfig);
      options = {
        ...options,
        imageEnhanceMeta: {
          enabled: enhanceSetting.enabled,
          applied: false,
          reason: enhanceSetting.reason,
          template: null,
          templateSha256: null,
        },
      };
    }

    if (!DISPATCH_MODES.includes(options.mode)) {
      parentStderr.write(`dispatch validation error: invalid_mode: unsupported dispatch mode ${JSON.stringify(options.mode)}\n`);
      writeDispatchReceipts(parentStderr, withFailure(options, "bad-invocation", "caller", "Omit --mode or pass --mode plan or --mode review."), 2, startedAt, false, outputCheckStatus, env, undefined, receiptWriters, internalReceipt, resolvedReceiptSinks, registry);
      return 2;
    }

    const reqError = validateVendorRunRequirements(options, adapter);
    if (reqError) {
      parentStderr.write(`dispatch validation error: ${reqError}\n`);
      writeDispatchReceipts(parentStderr, withFailure(options, "bad-invocation", "caller", reqError), 2, startedAt, false, outputCheckStatus, env, undefined, receiptWriters, internalReceipt, resolvedReceiptSinks, registry);
      return 2;
    }

    const isGitRepo = options.isGitRepo ?? isGitRepository(options.cwd);
    const willRunSequentialOuter = needsSequentialImageCount(options, adapter)
      && !options._sequentialIteration
      && typeof op?.runSequence === "function";
    let brief = null;
    let invocation;
    try {
      resolveValidatedEffectiveMode(adapter, options);
      validateKeepSession({ keepSession: options.keepSession, adapter, registry });
      validateFileEditTools({ fileEditTools: options.fileEditTools, mode: options.mode, adapter, registry });
      if (typeof hooks.validateImageGenerateOptions === "function") {
        hooks.validateImageGenerateOptions(options, { adapter, registry, deps });
      } else if (op && !op.isAnalyze && typeof op.validateOptions === "function") {
        op.validateOptions(options, { adapter, registry, deps });
      }
      if (isAnalyzeOperation(options.operation, operationRegistry)) {
        if (op?.allowsImageFlags === false && (
          options.aspectRatio !== undefined
          || options.background !== undefined
          || options.imageOut !== undefined
          || options.count !== undefined
        )) {
          throw new CliError("image generation options require --operation image-generate");
        }
        validateAnalyzeInputs(options, deps, adapter);
      }
      op?.prepareOutputDirs?.(options);
    } catch (error) {
      const code = (isPolicyError(error) || error instanceof CliError) ? 2 : 3;
      const detail = error.message ?? "vendor mode resolution failed";
      const failure = classifyCatchFailure(error, code, detail);
      parentStderr.write(`dispatch validation error: ${detail}\n`);
      writeDispatchReceipts(parentStderr, withFailure(options, failure.failureClass, failure.failureActor, failure.remedy, failure.portableRemedy), code, startedAt, false, outputCheckStatus, env, undefined, receiptWriters, internalReceipt, resolvedReceiptSinks, registry);
      cleanupVendorRun(options, adapter);
      return code;
    }

    if (!options.dryRun && !willRunSequentialOuter) {
      let rawBrief;
      try {
        rawBrief = readFileSync(options.brief);
      } catch (error) {
        parentStderr.write(`dispatch internal error: unable to read brief (${error.code ?? "read_failed"})\n`);
        writeDispatchReceipts(parentStderr, withFailure(options, "bad-invocation", "caller", "Unable to read the --brief file; verify the path and file permissions."), 3, startedAt, false, outputCheckStatus, env, undefined, receiptWriters, internalReceipt, resolvedReceiptSinks, registry);
        cleanupVendorRun(options, adapter);
        return 3;
      }
      if (options.operation === "image-generate" && !options.imageArtifactName) {
        options = {
          ...options,
          imageArtifactName: `generated_output_${options.imageSequenceIndex ?? 1}_${randomBytes(4).toString("hex")}`,
        };
      }
      let nextEnhanceMeta;
      try {
        const composed = composeVendorInput(options, rawBrief, adapter, {
          config: userConfig,
          templatePath: deps.imageEnhanceTemplatePath,
          dryRun: false,
        });
        const isComposedObj = Boolean(composed && typeof composed === "object" && !Buffer.isBuffer(composed) && Buffer.isBuffer(composed.brief));
        brief = isComposedObj ? composed.brief : (Buffer.isBuffer(composed) ? composed : Buffer.from(composed));
        if (isComposedObj && composed.imageEnhance) nextEnhanceMeta = composed.imageEnhance;
      } catch (error) {
        const code = (isPolicyError(error) || error instanceof CliError) ? 2 : 3;
        const prefix = code === 2 ? "dispatch validation error" : "dispatch internal error";
        const detail = error.message ?? "vendor input composition failed";
        const failure = classifyCatchFailure(error, code, detail);
        parentStderr.write(`${prefix}: ${detail}\n`);
        writeDispatchReceipts(parentStderr, withFailure(options, failure.failureClass, failure.failureActor, failure.remedy, failure.portableRemedy), code, startedAt, false, outputCheckStatus, env, undefined, receiptWriters, internalReceipt, resolvedReceiptSinks, registry);
        cleanupVendorRun(options, adapter);
        return code;
      }
      const composedBriefModified = Buffer.compare(rawBrief, brief) !== 0;
      options = {
        ...options,
        composedBrief: brief,
        promptBytes: brief.byteLength,
        ...(composedBriefModified ? { composedBriefModified: true } : {}),
        ...(nextEnhanceMeta ? { imageEnhanceMeta: nextEnhanceMeta } : {}),
      };
    }

    try {
      options = prepareVendorRun(options, deps, adapter);
      if (buildInvocationFallback && !deps.registry) {
        invocation = buildInvocationFallback({ ...options, isGitRepo });
      } else {
        invocation = buildAdapterInvocation(adapter, { ...options, isGitRepo });
      }
    } catch (error) {
      const code = (isPolicyError(error) || error instanceof CliError) ? 2 : 3;
      const detail = error.message ?? "vendor mode resolution failed";
      const failure = classifyCatchFailure(error, code, detail);
      parentStderr.write(`dispatch validation error: ${detail}\n`);
      writeDispatchReceipts(parentStderr, withFailure(options, failure.failureClass, failure.failureActor, failure.remedy, failure.portableRemedy), code, startedAt, false, outputCheckStatus, env, undefined, receiptWriters, internalReceipt, resolvedReceiptSinks, registry);
      cleanupVendorRun(options, adapter);
      return code;
    }

    const { argv, hostIsolation } = invocation;
    const hasActiveIsolation = typeof adapter?.isolation?.hasActiveIsolation === "function"
      ? Boolean(adapter.isolation.hasActiveIsolation(options, hostIsolation))
      : ((hostIsolation?.argv?.length ?? 0) > 0 || (hostIsolation?.env?.length ?? 0) > 0);
    const binaryName = adapter?.executable?.binaryName ?? options.vendor;
    options = {
      ...options,
      hostIsolation,
      // Notice emitted only when --mode is omitted and no host/caller isolation axis is active.
      isolationNotice: (modeOmitted && !hasActiveIsolation) ? NO_ISOLATION_NOTICE : undefined,
      receiptArgv: redactArgv(argv, env),
      receiptExecutable: binaryName,
      receiptModelRequested: redactNullable(options.modelRequested ?? options.model, env),
      receiptModel: redactNullable(options.model, env),
      receiptEffort: redactNullable(options.effort, env),
    };

    if (options.dryRun) {
      if (options.operation === "image-generate" && typeof promptEnhancer?.resolveSetting === "function") {
        let rawBrief;
        try {
          rawBrief = readFileSync(options.brief);
        } catch (error) {
          parentStderr.write(`dispatch internal error: unable to read brief (${error.code ?? "read_failed"})\n`);
          writeDispatchReceipts(parentStderr, withFailure(options, "bad-invocation", "caller", "Unable to read the --brief file; verify the path and file permissions."), 3, startedAt, false, outputCheckStatus, env, undefined, receiptWriters, internalReceipt, resolvedReceiptSinks, registry);
          cleanupVendorRun(options, adapter);
          return 3;
        }
        try {
          const planned = promptEnhancer(rawBrief, {
            options,
            adapter,
            config: userConfig,
            templatePath: deps.imageEnhanceTemplatePath,
            dryRun: true,
          });
          if (planned && typeof planned === "object" && !Buffer.isBuffer(planned) && planned.imageEnhance) {
            options = { ...options, imageEnhanceMeta: planned.imageEnhance };
          }
        } catch (error) {
          const code = (isPolicyError(error) || error instanceof CliError) ? 2 : 3;
          const prefix = code === 2 ? "dispatch validation error" : "dispatch internal error";
          const detail = error.message ?? "vendor input composition failed";
          const failure = classifyCatchFailure(error, code, detail);
          parentStderr.write(`${prefix}: ${detail}\n`);
          writeDispatchReceipts(parentStderr, withFailure(options, failure.failureClass, failure.failureActor, failure.remedy, failure.portableRemedy), code, startedAt, false, outputCheckStatus, env, undefined, receiptWriters, internalReceipt, resolvedReceiptSinks, registry);
          cleanupVendorRun(options, adapter);
          return code;
        }
      }
      const effectiveMode = resolveValidatedEffectiveMode(adapter, options);
      const inputProfile = resolveValidatedInputProfile(adapter, options);
      parentStdout.write(`${JSON.stringify({
        vendor: options.vendor,
        operation: options.operation,
        requestedMode: options.mode,
        effectiveMode,
        inputProfile,
        modelRequested: options.receiptModelRequested,
        model: options.receiptModel,
        executable: options.receiptExecutable,
        argv: options.receiptArgv,
        stdinMode: adapter?.invocation?.stdinMode?.(options) ?? "brief-file",
        cwd: options.cwd,
        ...(options.imageEnhanceMeta ? { imageEnhance: options.imageEnhanceMeta } : {}),
      })}\n`);
      writeDispatchReceipts(parentStderr, options, 0, startedAt, false, outputCheckStatus, env, undefined, receiptWriters, internalReceipt, resolvedReceiptSinks, registry);
      cleanupVendorRun(options, adapter);
      return 0;
    }

    if (willRunSequentialOuter) {
      cleanupVendorRun(options, adapter);
      return await op.runSequence(options, deps, run, {
        startedAt,
        parentStdout,
        parentStderr,
        expectedOutputTokens,
        outputCheckStatus,
        env,
        receiptWriters,
        internalReceipt,
        resolvedReceiptSinks,
        registry,
        writeDispatchReceipts,
        createOutputMarkerCheck,
      });
    }

    let executable;
    try { executable = spawnImpl === spawn ? resolveExecutableForRun(options.vendor, adapter) : binaryName; }
    catch (error) {
      const code = isPolicyError(error) ? 2 : 3;
      const detail = error.message ?? "dispatch executable resolution failed";
      const failure = isPolicyError(error)
        ? {
          failureClass: "executable-not-found",
          failureActor: "user",
          remedy: detail,
          portableRemedy: "Canonical vendor executable not found or not executable; verify installation and PATH.",
        }
        : {
          failureClass: "unclassified",
          failureActor: "dispatcher",
          remedy: detail,
          portableRemedy: "Executable resolution failed; inspect stderr.",
        };
      parentStderr.write(`${detail}\n`);
      writeDispatchReceipts(parentStderr, withFailure(options, failure.failureClass, failure.failureActor, failure.remedy, failure.portableRemedy), code, startedAt, false, outputCheckStatus, env, undefined, receiptWriters, internalReceipt, resolvedReceiptSinks, registry);
      cleanupVendorRun(options, adapter);
      return code;
    }
    options = { ...options, receiptExecutable: redactEvidenceValue(executable, env) };

    return await executeChildInvocation({
      options,
      executable,
      argv,
      brief,
      adapter,
      op,
      deps,
      spawnImpl,
      parentStdout,
      parentStderr,
      onStdoutChunk: deps.onStdoutChunk,
      env,
      resolvedReceiptSinks,
      receiptWriters,
      internalReceipt,
      registry,
      startedAt,
      expectedOutputTokens,
      outputCheckStatus,
      hooks: executorHooks,
      writeDispatchReceipts,
    });
  }

  async function executeCli(argv, deps = {}) {
    if (argv[0] === "--list-models") {
      if (argv.length !== 1) { (deps.stderr ?? process.stderr).write("--list-models takes no arguments\n"); return 2; }
      const listModelsFn = deps.listModels ?? listModels;
      if (typeof listModelsFn !== "function") {
        (deps.stderr ?? process.stderr).write("dispatch validation error: listModels delegate is not configured\n");
        return 2;
      }
      const report = listModelsFn({ env: deps.env ?? process.env, home: deps.home, releasePath: deps.releasePath, cachePath: deps.cachePath });
      (deps.stdout ?? process.stdout).write(`${JSON.stringify(report, null, 2)}\n`);
      return report.release.status === "ok" && Object.values(report.execution).every((x) => x.status === "ok" || x.status === "direct-only") ? 0 : 1;
    }
    if (argv[0] === "--request-json") {
      const runGenerationCli = deps.executeGenerationCli ?? executeGenerationCli;
      if (typeof runGenerationCli !== "function") {
        (deps.stderr ?? process.stderr).write("dispatch validation error: generation CLI delegate is not configured\n");
        return 2;
      }
      return await runGenerationCli(argv, {
        ...deps,
        runSubscription: deps.runSubscription ?? (async (options, runDeps) => await run(options, {
          spawn: deps.spawn ?? spawn,
          ...(deps.spawnSync ? { spawnSync: deps.spawnSync } : {}),
          ...(deps.modelCatalogs ? { modelCatalogs: deps.modelCatalogs } : {}),
          ...(deps.providerRegistry?.adapterRegistry ? { registry: deps.providerRegistry.adapterRegistry } : {}),
          ...runDeps,
        })),
      });
    }
    if (argv[0] === MODEL_CATALOG_REFRESH_ARG) {
      if (argv.length !== 2 || !isAbsolute(argv[1])) return 2;
      refreshModelCatalogsInBackground(argv[1], deps);
      return 0;
    }
    const stderr = deps.stderr ?? process.stderr;
    if (argv.length === 0 || HELP_FLAGS.has(argv[0])) {
      (deps.stdout ?? process.stdout).write(`${usageText()}\n`);
      return 0;
    }
    let options;
    try {
      options = parseCli(argv, deps.cwd ?? process.cwd(), {
        env: deps.env,
        spawnSync: deps.spawnSync,
        modelCatalogs: deps.modelCatalogs,
        cachePath: deps.cachePath,
        now: deps.now,
        launchCatalogRefresh: deps.launchCatalogRefresh,
        registry: deps.registry,
        operations: deps.operations,
      });
    } catch (error) {
      stderr.write(`dispatch validation error: ${error.message}\n`);
      return 2;
    }
    return await run(options, {
      spawn: deps.spawn ?? spawn,
      spawnSync: deps.spawnSync,
      modelCatalogs: deps.modelCatalogs,
      baseTmpDir: deps.baseTmpDir,
      stdout: deps.stdout,
      stderr,
      env: deps.env,
      onStdoutChunk: deps.onStdoutChunk,
      registry: deps.registry,
      operations: deps.operations,
      ...(deps.configPath !== undefined ? { configPath: deps.configPath } : {}),
      ...(deps.receiptConfigPath !== undefined ? { receiptConfigPath: deps.receiptConfigPath } : {}),
      ...(deps.imageEnhanceTemplatePath !== undefined ? { imageEnhanceTemplatePath: deps.imageEnhanceTemplatePath } : {}),
    });
  }

  return {
    run,
    executeCli,
    parseCli,
    catalogManager,
    modelResolver,
    outputConflicts: conflictHelpers.outputConflicts,
    receiptConflicts: conflictHelpers.receiptConflicts,
    portableConfigError: conflictHelpers.portableConfigError,
  };
}

export const defaultOrchestrator = createOrchestrator();
export const run = defaultOrchestrator.run;
export const executeCli = defaultOrchestrator.executeCli;
