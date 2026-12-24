// Vendor-ignorant dispatch orchestrator driven by adapter/operation registries and hooks.
import { spawn, spawnSync } from "node:child_process";
import {
  appendFileSync, closeSync, createWriteStream, existsSync, mkdirSync, mkdtempSync,
  openSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { finished } from "node:stream/promises";
import { TextDecoder } from "node:util";
import { listModels } from "../release-model-catalog.mjs";
import { MAX_EXPECT_TOTAL } from "../portable-receipt.mjs";
import { DEFAULT_ADAPTER_REGISTRY } from "../adapters/registry.mjs";
import { DEFAULT_OPERATION_REGISTRY } from "../operations/registry.mjs";
import {
  defaultImageGenerateReceipt as defaultImageGenReceipt,
  expandImageOutputPaths as defaultExpandImageOutputPaths,
  finalizeImageGenerateOutputs as defaultFinalizeImageGenerateOutputs,
  hasImageGenerateControls,
  originalImageBackupPath as defaultOriginalImageBackupPath,
  snapshotImageTargetState as defaultSnapshotImageTargetState,
  validateImageGenerateOptions as defaultValidateImageGenerateOptions,
} from "../operations/image-generate.mjs";
import {
  CliError,
  DISPATCH_MODES,
  MAX_VENDOR_USAGE_BYTES,
  MODEL_CATALOG_REFRESH_ARG,
  NO_ISOLATION_NOTICE,
  PolicyError,
} from "./constants.mjs";
import {
  absoluteFrom,
  createOutputConflicts,
  hasEnvKey,
  sameFileIdentity,
} from "./io-guards.mjs";
import {
  appendStderrTail,
  meaningfulCliPayload,
  terminateProcessTree as defaultForceKill,
} from "./process-runner.mjs";
import {
  redactArgv,
  redactEvidenceValue,
  redactNullable,
  resolveReceiptSinks,
  writeCliDispatchReceipts,
} from "./receipt.mjs";
import {
  appendWorktreePreservationLog,
  beginWorktreeObservation,
  finishWorktreeObservation,
} from "./worktree-observation.mjs";
import { resolveExecutableFromSpec } from "./executable.mjs";
import { createModelCatalogManager } from "./model-catalog.mjs";
import { createModelResolver } from "./resolve.mjs";
import { HELP_FLAGS, createCliParser } from "./cli-parser.mjs";
import { createOutputMarkerCheck } from "./output-checks.mjs";

export { createOutputConflicts };

const WORKTREE_CHANGED_EXIT = 5;
const WORKTREE_FAILED_EXIT = 6;
const PERMISSION_MODE_EXIT = 7;

function retainObservationFailure(error, snapshots) {
  return {
    status: "failed",
    reason: String(error?.message ?? error).replace(/[\r\n]+/g, " "),
    ...(snapshots ? { preservationRoot: snapshots } : {}),
  };
}

function isGitRepository(cwd) {
  const result = spawnSync("git", ["-C", cwd, "rev-parse", "--is-inside-work-tree"], {
    shell: false,
    encoding: "utf8",
    windowsHide: true,
  });
  return result.status === 0 && result.stdout.trim() === "true";
}

function receiptPath(env, sinks) {
  return (sinks ?? resolveReceiptSinks(env)).receipt;
}

function openOutput(path) {
  const fd = openSync(path, "w");
  try {
    return createWriteStream(path, { fd, autoClose: true });
  } catch (error) {
    try { closeSync(fd); } catch { /* best effort */ }
    throw error;
  }
}

function memoryWriterForSeq() {
  return { write() {} };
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
    localResolverVendor,
    readLocalCatalog: (vendor, env) => registry.get(vendor)?.models?.readLocalCatalog?.(env) ?? [],
  });

  return { catalogManager, modelResolver };
}

function defaultComposeVendorInput(options, brief, adapter) {
  const input = Buffer.isBuffer(brief) ? brief : Buffer.from(brief);
  if (adapter?.modes?.composeInput) {
    const wrapped = adapter.modes.composeInput(options, input);
    if (wrapped !== input) return wrapped;
  }
  if (hasImageGenerateControls(options) && adapter?.imageGenerate?.composeControl) {
    const { prefix, suffix } = adapter.imageGenerate.composeControl(options);
    if (prefix.length > 0 || suffix.length > 0) {
      return Buffer.concat([prefix, input, suffix]);
    }
  }
  return input;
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
  const { catalogManager, modelResolver } = createRegistryModelServices(defaultRegistry);
  const defaultParser = hooks.parseCli ?? createCliParser({
    registry: defaultRegistry,
    operations: hooks.operations ?? DEFAULT_OPERATION_REGISTRY,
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
    isAnalyzeOperation = (op, opRegistry) => opRegistry.isAnalyze(op),
    usageText = () => "",
    parseCli = defaultParser,
    refreshModelCatalogsInBackground = catalogManager.refreshModelCatalogsInBackground,
    resolveModelForRun = (_vendor, model, env, adapter) => (
      adapter?.catalogMode === "local-per-call" ? modelResolver.resolveLocalModelAlias(model, env) : model
    ),
    initialMediaInspection = (options, adapter) => adapter?.invocation?.initialMediaInspection?.(options) ?? null,
    validateImageGenerateOptions = defaultValidateImageGenerateOptions,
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
    composeVendorInput = defaultComposeVendorInput,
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
    snapshotImageTargetState = defaultSnapshotImageTargetState,
    finalizeImageGenerateOutputs = defaultFinalizeImageGenerateOutputs,
    defaultImageGenerateReceipt = defaultImageGenReceipt,
    resolveExecutableForRun = (_vendor, adapter) => resolveExecutableFromSpec(adapter?.executable),
    buildInvocationFallback = null,
    executeGenerationCli = null,
  } = hooks;

  const conflictHelpers = createOutputConflicts({ expandImageOutputPaths, originalImageBackupPath });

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
    const operationRegistry = deps.operations ?? hooks.operations ?? DEFAULT_OPERATION_REGISTRY;
    const env = deps.env ?? process.env;
    const resolvedReceiptSinks = deps.receiptSinks ?? resolveReceiptSinks(env, deps.receiptConfigPath);
    const normalizedVendor = registry.normalize(options.vendor);
    const adapter = registry.get(normalizedVendor);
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
    const onStdoutChunk = deps.onStdoutChunk;
    const startedAt = Date.now();
    let vendorObservation = null;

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
    let outputCheckStatus = expectedOutputTokens.length ? "not-evaluated" : "not-requested";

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

    if (!DISPATCH_MODES.includes(options.mode)) {
      parentStderr.write(`dispatch validation error: invalid_mode: unsupported dispatch mode ${JSON.stringify(options.mode)}\n`);
      writeDispatchReceipts(parentStderr, options, 2, startedAt, false, outputCheckStatus, env, undefined, receiptWriters, internalReceipt, resolvedReceiptSinks, registry);
      return 2;
    }

    const reqError = validateVendorRunRequirements(options, adapter);
    if (reqError) {
      parentStderr.write(`dispatch validation error: ${reqError}\n`);
      writeDispatchReceipts(parentStderr, options, 2, startedAt, false, outputCheckStatus, env, undefined, receiptWriters, internalReceipt, resolvedReceiptSinks, registry);
      return 2;
    }

    const isGitRepo = options.isGitRepo ?? isGitRepository(options.cwd);
    let invocation;
    try {
      validateImageGenerateOptions(options);
      if (isAnalyzeOperation(options.operation, operationRegistry)) {
        validateAnalyzeInputs(options, deps, adapter);
      }
      if (options.operation === "image-generate" && options.imageOut && !options.dryRun) {
        mkdirSync(dirname(options.imageOut), { recursive: true });
      }
      options = prepareVendorRun(options, deps, adapter);
      if (buildInvocationFallback && !deps.registry) {
        invocation = buildInvocationFallback({ ...options, isGitRepo });
      } else {
        invocation = buildAdapterInvocation(adapter, { ...options, isGitRepo });
      }
    } catch (error) {
      const code = (isPolicyError(error) || error instanceof CliError) ? 2 : 3;
      const detail = error.message ?? "vendor mode resolution failed";
      parentStderr.write(`dispatch validation error: ${detail}\n`);
      writeDispatchReceipts(parentStderr, options, code, startedAt, false, outputCheckStatus, env, undefined, receiptWriters, internalReceipt, resolvedReceiptSinks, registry);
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
      // --mode가 생략되고 호스트/호출자 격리 축이 하나도 활성화되지 않았을 때만 공시한다.
      isolationNotice: (modeOmitted && !hasActiveIsolation) ? NO_ISOLATION_NOTICE : undefined,
      receiptArgv: redactArgv(argv, env),
      receiptExecutable: binaryName,
      receiptModelRequested: redactNullable(options.modelRequested ?? options.model, env),
      receiptModel: redactNullable(options.model, env),
      receiptEffort: redactNullable(options.effort, env),
    };

    if (options.dryRun) {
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
      })}\n`);
      writeDispatchReceipts(parentStderr, options, 0, startedAt, false, outputCheckStatus, env, undefined, receiptWriters, internalReceipt, resolvedReceiptSinks, registry);
      cleanupVendorRun(options, adapter);
      return 0;
    }

    if (needsSequentialImageCount(options, adapter) && !options._sequentialIteration) {
      cleanupVendorRun(options, adapter);
      const total = options.count;
      const targets = options.imageOut ? expandImageOutputPaths(options.imageOut, total) : Array(total).fill(undefined);
      const seqTempRoot = mkdtempSync(join(resolve(deps.baseTmpDir ?? tmpdir()), "second-opinion-img-seq-"));
      const sharedDeadlineMs = options.timeoutDeadlineMs ?? (startedAt + (options.timeout * 1000));
      const collectedOutputs = [];
      const stdoutParts = [];
      let executedAttempts = 0;
      let totalPromptBytes = 0;
      let finalExit = 0;
      try {
        if (options.out) { mkdirSync(dirname(options.out), { recursive: true }); writeFileSync(options.out, ""); }
        if (options.err) { mkdirSync(dirname(options.err), { recursive: true }); writeFileSync(options.err, ""); }
        for (let idx = 0; idx < total; idx += 1) {
          const iterOut = join(seqTempRoot, `iter-${idx + 1}.out`);
          const iterErr = join(seqTempRoot, `iter-${idx + 1}.err`);
          let iterRecord = null;
          const iterCode = await run({
            ...options,
            _sequentialIteration: true,
            count: 1,
            imageOut: targets[idx],
            excludeRecoveredPaths: collectedOutputs.map((output) => output.path),
            imageSequenceIndex: idx + 1,
            imageSequenceTotal: total,
            out: iterOut,
            err: iterErr,
            expectOutput: undefined,
            expectOutputs: undefined,
            expectedTotal: null,
            timeoutDeadlineMs: sharedDeadlineMs,
          }, {
            ...deps,
            stdout: memoryWriterForSeq(),
            stderr: parentStderr,
            internalReceiptPath: undefined,
            receiptSinks: { receipt: undefined, portableReceipt: undefined },
            receiptWriters: {
              raw: (_s, resolvedOpts, _e, _st, iterInvoked) => { iterRecord = { resolvedOpts, iterInvoked }; },
              portable: () => {},
            },
          });
          if (iterRecord?.iterInvoked) executedAttempts += 1;
          if (Number.isFinite(iterRecord?.resolvedOpts?.promptBytes)) totalPromptBytes += iterRecord.resolvedOpts.promptBytes;
          if (existsSync(iterOut)) {
            const outBuf = readFileSync(iterOut);
            if (outBuf.length > 0) {
              stdoutParts.push(outBuf);
              if (options.out) appendFileSync(options.out, outBuf);
              else parentStdout.write(outBuf);
            }
          }
          if (existsSync(iterErr)) {
            const errBuf = readFileSync(iterErr);
            if (errBuf.length > 0 && options.err) appendFileSync(options.err, errBuf);
          }
          if (Array.isArray(iterRecord?.resolvedOpts?.imageGenerate?.outputs)) {
            collectedOutputs.push(...iterRecord.resolvedOpts.imageGenerate.outputs);
          }
          if (iterCode !== 0) {
            finalExit = iterCode;
            break;
          }
        }
      } finally {
        try { rmSync(seqTempRoot, { recursive: true, force: true }); } catch { /* best effort */ }
      }
      if (expectedOutputTokens.length > 0) {
        // 순차 반복마다 줄 끝을 닫아 앞 반복의 마지막 줄과 다음 반복의 첫 줄이 합쳐지지 않게 한다.
        const seqMarkerCheck = createOutputMarkerCheck(expectedOutputTokens);
        for (const part of stdoutParts) {
          seqMarkerCheck.push(part.toString("utf8"));
          seqMarkerCheck.end();
        }
        options.outputChecks = expectedOutputTokens.map((token, index) => ({
          token,
          status: seqMarkerCheck.matched[index] ? "matched" : "missing",
        }));
        if (finalExit === 0) {
          const missing = expectedOutputTokens.filter((_, index) => !seqMarkerCheck.matched[index]);
          outputCheckStatus = missing.length ? "missing" : "matched";
          if (missing.length) {
            parentStderr.write(`dispatch output check failed: missing token${missing.length === 1 ? "" : "s"}: ${missing.join(", ")}\n`);
            const mentionedOnly = expectedOutputTokens.filter((_, index) => !seqMarkerCheck.matched[index] && seqMarkerCheck.mentioned[index]);
            if (mentionedOnly.length) parentStderr.write(`dispatch output check failed: mentioned without marker line: ${mentionedOnly.join(", ")}\n`);
            finalExit = 4;
          }
        }
      }
      const anyInvoked = executedAttempts > 0;
      const seqOptions = {
        ...options,
        promptBytes: anyInvoked ? totalPromptBytes : 0,
        cliAttempts: anyInvoked ? executedAttempts : 0,
        cliAttemptWaitsMs: Array(anyInvoked ? executedAttempts : 0).fill(0),
        cliSuccessfulAttempt: anyInvoked && finalExit === 0 ? executedAttempts : null,
        imageGenerate: {
          aspectRatio: options.aspectRatio ?? null,
          background: options.background ?? null,
          count: total,
          inputCount: (options.inputs ?? []).length,
          imageOut: options.imageOut ?? null,
          outputs: collectedOutputs,
        },
      };
      writeDispatchReceipts(parentStderr, seqOptions, finalExit === 124 ? "timeout" : finalExit, startedAt, anyInvoked, outputCheckStatus, env, null, receiptWriters, internalReceipt, resolvedReceiptSinks, registry);
      return finalExit;
    }

    let brief;
    try { brief = composeVendorInput(options, readFileSync(options.brief), adapter); }
    catch (error) {
      parentStderr.write(`dispatch internal error: unable to read brief (${error.code ?? "read_failed"})\n`);
      writeDispatchReceipts(parentStderr, options, 3, startedAt, false, outputCheckStatus, env, undefined, receiptWriters, internalReceipt, resolvedReceiptSinks, registry);
      cleanupVendorRun(options, adapter);
      return 3;
    }
    options = { ...options, promptBytes: brief.byteLength };

    let executable;
    try { executable = spawnImpl === spawn ? resolveExecutableForRun(options.vendor, adapter) : binaryName; }
    catch (error) {
      const code = isPolicyError(error) ? 2 : 3;
      parentStderr.write(`${error.message ?? "dispatch executable resolution failed"}\n`);
      writeDispatchReceipts(parentStderr, options, code, startedAt, false, outputCheckStatus, env, undefined, receiptWriters, internalReceipt, resolvedReceiptSinks, registry);
      cleanupVendorRun(options, adapter);
      return code;
    }
    options = { ...options, receiptExecutable: redactEvidenceValue(executable, env) };

    let stdoutStream;
    let stderrStream;
    const preExistingImageTargets = options.operation === "image-generate" && options.imageOut
      ? snapshotImageTargetState(expandImageOutputPaths(options.imageOut, imageTargetCount(options, adapter)))
      : null;
    const worktreeObservation = beginWorktreeObservation(options, resolvedReceiptSinks);
    try {
      stdoutStream = options.out ? openOutput(options.out) : null;
      stderrStream = options.err ? openOutput(options.err) : null;
    } catch (error) {
      stdoutStream?.destroy();
      stderrStream?.destroy();
      if (worktreeObservation) options.worktreeObservation = appendWorktreePreservationLog(
        options, worktreeObservation.result ?? retainObservationFailure(error, worktreeObservation.snapshots),
      );
      parentStderr.write(`dispatch internal error: unable to open output file (${error.code ?? "open_failed"})\n`);
      writeDispatchReceipts(parentStderr, options, 3, startedAt, false, outputCheckStatus, env, undefined, receiptWriters, internalReceipt, resolvedReceiptSinks, registry);
      cleanupVendorRun(options, adapter);
      return 3;
    }

    return await new Promise((resolveRun) => {
      let settled = false;
      let timedOut = false;
      let invoked = false;
      let child;
      let timer, silenceTimer, escalateTimer, reapTimer, appServerCloseTimer;
      let timeoutDeadlineMs = null;
      let silenceDeadlineMs = null;
      const validateExplicitOutput = options.mode !== "default";
      const jsonStdoutVendor = usesJsonStdout(options, adapter);
      const appServerMode = usesAppServerMode(options, adapter);
      const captureImageGenStdout = options.operation === "image-generate";
      const captureStdout = Boolean(stdoutStream || expectedOutputTokens.length || jsonStdoutVendor || validateExplicitOutput || appServerMode || captureImageGenStdout);
      const imageGenStdoutChunks = [];
      let imageGenStdoutBytes = 0;
      const eventStream = usesEventStream(options, argv, adapter) ? createEventStreamReader(adapter) : null;
      let streamSettled = false;
      let appServerStreamSettled = false;
      let appServerForcedClose = false;
      let sessionIdLogged = false;
      let outputBytes = 0;
      let stderrTail = Buffer.alloc(0);
      let appServerStderrTail = Buffer.alloc(0);
      const jsonOutputChunks = [];
      let jsonOutputBytes = 0;
      let jsonOutputTooLarge = false;

      const appServerSession = appServerMode
        ? createAppServerSession({
          options,
          briefText: brief.toString("utf8"),
          sendLine: (line) => {
            try { if (child?.stdin && !child.stdin.destroyed && child.stdin.writable) child.stdin.write(line); }
            catch (error) { streamError(error); }
          },
          closeStdin: () => {
            try { child?.stdin?.end(); } catch { /* already closed */ }
          },
          onSessionId: (sessionId) => {
            vendorObservation = { sessionId };
            if (stderrStream && !sessionIdLogged) {
              sessionIdLogged = true;
              stderrStream.write(`session id: ${sessionId}\n`);
            }
          },
          onTurnDone: () => {
            if (appServerCloseTimer) clearTimeout(appServerCloseTimer);
            appServerCloseTimer = setTimeout(() => {
              if (settled) return;
              appServerForcedClose = true;
              try { child?.kill(); } catch { /* already gone */ }
            }, 1500);
          },
        }, adapter)
        : null;

      const settleStream = () => {
        if (appServerSession && !appServerStreamSettled) {
          appServerStreamSettled = true;
          appServerSession.end();
          const finalText = appServerSession.finalText();
          if (finalText.trim().length > 0) {
            const textWithNewline = finalText.endsWith("\n") ? finalText : `${finalText}\n`;
            const resultBuf = Buffer.from(textWithNewline, "utf8");
            outputBytes += resultBuf.length;
            if (stdoutStream) stdoutStream.write(resultBuf);
            else parentStdout.write(resultBuf);
            if (expectedOutputTokens.length) markerCheck.push(textWithNewline);
            if (meaningfulCliPayload(resultBuf)) armSilenceTimer();
            try { onStdoutChunk?.(resultBuf); } catch { /* observation must not break dispatch */ }
          }
        }
        if (!eventStream || streamSettled) return;
        streamSettled = true;
        eventStream.end();
        jsonOutputTooLarge = eventStream.resultTooLarge;
        if (!eventStream.resultLine) return;
        const result = Buffer.concat([eventStream.resultLine, Buffer.from("\n")]);
        jsonOutputChunks.push(result);
        stdoutStream?.write(result);
        if (meaningfulCliPayload(result)) armSilenceTimer();
        try { onStdoutChunk?.(result); } catch { /* observation must not break dispatch */ }
      };

      const markerCheck = createOutputMarkerCheck(expectedOutputTokens);
      const outputMatched = markerCheck.matched;
      const answerDecoder = new TextDecoder("utf-8");
      let markersSettled = false;
      const settleMarkers = () => {
        if (markersSettled || !expectedOutputTokens.length) return;
        markersSettled = true;
        if (jsonStdoutVendor) {
          vendorObservation ??= inspectJsonOutput(options, {
            data: Buffer.concat(jsonOutputChunks),
            tooLarge: jsonOutputTooLarge,
          }, adapter);
          if (vendorObservation.valid && typeof vendorObservation.authorText === "string") {
            markerCheck.push(vendorObservation.authorText);
          }
        } else if (!appServerSession) {
          markerCheck.push(answerDecoder.decode());
        }
        markerCheck.end();
      };
      const clearTimers = () => {
        for (const t of [timer, silenceTimer, escalateTimer, reapTimer, appServerCloseTimer]) if (t) clearTimeout(t);
      };

      const finish = async (code) => {
        if (settled) return;
        settled = true;
        clearTimers();
        settleStream();
        settleMarkers();
        try {
          await Promise.all([stdoutStream, stderrStream].filter(Boolean).map((stream) => {
            child?.stdout?.unpipe(stream);
            child?.stderr?.unpipe(stream);
            const completion = finished(stream, { cleanup: true });
            stream.end();
            return completion;
          }));
        } catch (error) {
          parentStderr.write(`dispatch internal error: output flush failed (${error.code ?? "flush_failed"})\n`);
          if (code === 0) code = 3;
        }
        if (expectedOutputTokens.length) {
          options.outputChecks = expectedOutputTokens.map((token, index) => ({ token, status: outputMatched[index] ? "matched" : "missing" }));
        }
        if (jsonStdoutVendor && !vendorObservation) {
          vendorObservation = inspectJsonOutput(options, {
            data: Buffer.concat(jsonOutputChunks),
            tooLarge: jsonOutputTooLarge,
          }, adapter);
        }
        if (options.operation === "image-generate") {
          if (code === 0) {
            try {
              options.imageGenerate = finalizeImageGenerateOutputs(options, {
                stdoutText: Buffer.concat(imageGenStdoutChunks).toString("utf8"),
                jsonEnvelopeBuf: usesJsonEnvelope(options, adapter) ? Buffer.concat(jsonOutputChunks) : null,
                startedAt,
                spawnSyncImpl: deps.spawnSync ?? spawnSync,
                preExistingTargets: preExistingImageTargets,
              });
            } catch (error) {
              options.imageGenerate = {
                ...defaultImageGenerateReceipt(options),
                outputs: Array.isArray(error?.partialOutputs) ? error.partialOutputs : [],
              };
              parentStderr.write(`dispatch image validation failed: ${error.message ?? "image output verification failed"}\n`);
              code = 4;
            }
          } else {
            options.imageGenerate ??= defaultImageGenerateReceipt(options);
          }
        }
        const modeNotice = eventStream ? permissionModeNotice(eventStream, code, adapter) : null;
        if (modeNotice) {
          options.permissionMode = modeNotice;
          parentStderr.write(modeNotice.status === "different"
            ? `dispatch permission mode differs: requested ${modeNotice.requested}, the child reported ${modeNotice.actual}; a host setting such as permissions.disableBypassPermissionsMode can make the child ignore the request\n`
            : `dispatch permission mode unconfirmed: requested ${modeNotice.requested}, the child's start event did not report a permission mode\n`);
        }
        const denial = capturesStderrTail(options, adapter) && captureStdout && outputBytes === 0 && !timedOut
          ? detectHeadlessDenial(stderrTail.toString("utf8"), options, adapter)
          : null;
        if (denial) {
          options.vendorDenial = denial;
          parentStderr.write(`dispatch ${options.vendor} permission denied: ${options.vendor} auto-denied ${denial.tool ? `the ${denial.tool} tool` : "a tool"} in headless mode and ended without output; plan/review read only inside --cwd, so put the needed files there or in the brief\n`);
        }
        options.worktreeObservation = appendWorktreePreservationLog(options, finishWorktreeObservation(worktreeObservation));
        if (options.worktreeObservation?.status === "changed") {
          parentStderr.write(`dispatch worktree changed: ${options.worktreeObservation.paths.length} path(s)${options.worktreeObservation.head ? ", HEAD changed" : ""}${options.worktreeObservation.branch ? ", branch changed" : ""}\n`);
        }
        if (options.worktreeObservation?.preservationLogError) {
          parentStderr.write(`dispatch worktree preservation log failed: ${options.worktreeObservation.preservationLogError}\n`);
        }
        if (options.worktreeObservation?.status === "failed") {
          parentStderr.write(`dispatch worktree observation failed: ${options.worktreeObservation.reason}\n`);
        }
        const finalCode = code === 0 && modeNotice ? PERMISSION_MODE_EXIT
          : code === 0 && options.worktreeObservation?.status === "changed" ? WORKTREE_CHANGED_EXIT
          : code === 0 && options.worktreeObservation?.status === "failed" ? WORKTREE_FAILED_EXIT : code;
        writeDispatchReceipts(parentStderr, options, finalCode === 124 ? "timeout" : finalCode, startedAt, invoked, outputCheckStatus, env, vendorObservation, receiptWriters, internalReceipt, resolvedReceiptSinks, registry);
        cleanupVendorRun(options, adapter);
        resolveRun(finalCode);
      };

      try {
        const spawnOptions = {
          cwd: options.cwd,
          shell: false,
          stdio: ["pipe", captureStdout ? "pipe" : "inherit", (stderrStream || appServerMode) ? "pipe" : "inherit"],
          windowsHide: true,
        };
        const rawReceiptConfigured = Boolean(receiptPath(env, resolvedReceiptSinks));
        const hasRawReceiptEnv = Object.keys(env ?? {}).some((k) => k.toUpperCase() === "SECOND_OPINION_RECEIPT" && String(env[k] ?? "").trim() !== "");
        const hasPortableReceiptEnv = hasEnvKey(env, "SECOND_OPINION_PORTABLE_RECEIPT");
        const stripRawReceipt = rawReceiptConfigured || hasRawReceiptEnv;
        const isolateVendor = needsHostIsolationEnv(options, adapter);
        const stripEnvRaw = stripVendorEnv(options, adapter);
        const stripEnvKeys = Array.isArray(stripEnvRaw)
          ? stripEnvRaw.map((k) => String(k).toUpperCase())
          : (typeof stripEnvRaw === "string" && stripEnvRaw ? [stripEnvRaw.toUpperCase()] : []);
        const hasStripEnv = stripEnvKeys.length > 0;
        if (stripRawReceipt || hasPortableReceiptEnv || hasStripEnv || isolateVendor) {
          spawnOptions.env = isolateVendor ? applyHostIsolationEnv(env, options, adapter) : { ...env };
          spawnOptions.env = applyVendorHostIsolationEnv(spawnOptions.env, options, adapter);
          for (const key of Object.keys(spawnOptions.env)) {
            const upper = key.toUpperCase();
            if (upper === "SECOND_OPINION_PORTABLE_RECEIPT"
              || (stripRawReceipt && upper === "SECOND_OPINION_RECEIPT")
              || stripEnvKeys.includes(upper)) {
              delete spawnOptions.env[key];
            }
          }
        }
        child = spawnImpl(executable, argv, spawnOptions);
      } catch (error) {
        stdoutStream?.destroy();
        stderrStream?.destroy();
        parentStderr.write(`dispatch internal error: spawn failed (${error.code ?? "spawn_failed"})\n`);
        finish(3);
        return;
      }

      const graceMs = options.killGraceMs ?? 5000;
      const reapMs = options.reapMs ?? 3000;
      const forceKill = options.forceKill ?? defaultForceKill;

      const finishOutputCheck = () => {
        settleMarkers();
        const missing = expectedOutputTokens.filter((_token, index) => !outputMatched[index]);
        outputCheckStatus = missing.length ? "missing" : "matched";
        if (missing.length) parentStderr.write(`dispatch output check failed: missing token${missing.length === 1 ? "" : "s"}: ${missing.join(", ")}\n`);
        const mentionedOnly = expectedOutputTokens.filter((_token, index) => !outputMatched[index] && markerCheck.mentioned[index]);
        if (mentionedOnly.length) parentStderr.write(`dispatch output check failed: mentioned without marker line: ${mentionedOnly.join(", ")}\n`);
        return missing.length ? 4 : 0;
      };

      const triggerTimeout = () => {
        if (settled || timedOut) return;
        const kind = silenceDeadlineMs !== null
          && (timeoutDeadlineMs === null || silenceDeadlineMs <= timeoutDeadlineMs)
          ? "silence"
          : "backstop";
        timedOut = true;
        try { deps.onTimeout?.(kind); } catch { /* timeout attribution must not change termination */ }
        if (timer) clearTimeout(timer);
        if (silenceTimer) clearTimeout(silenceTimer);
        try { child.kill(); } catch { /* already gone */ }
        escalateTimer = setTimeout(() => {
          try { forceKill(child); } catch { /* best effort */ }
          reapTimer = setTimeout(() => finish(124), reapMs);
        }, graceMs);
      };

      const armSilenceTimer = (originMs = Date.now(), recordPayload = true) => {
        if (settled || timedOut) return;
        if (!Number.isFinite(options.silenceTimeout) || options.silenceTimeout <= 0) return;
        if (silenceTimer) clearTimeout(silenceTimer);
        silenceDeadlineMs = originMs + (options.silenceTimeout * 1000);
        if (recordPayload) {
          try { deps.onSilenceDeadline?.(originMs, silenceDeadlineMs); } catch { /* observation must not change termination */ }
        }
        silenceTimer = setTimeout(triggerTimeout, Math.max(1, silenceDeadlineMs - Date.now()));
      };

      child.once("spawn", () => { invoked = true; });
      const timerStartedAt = Date.now();
      timeoutDeadlineMs = options.timeoutDeadlineMs ?? timerStartedAt + (options.timeout * 1000);
      timer = setTimeout(triggerTimeout, Math.max(1, timeoutDeadlineMs - timerStartedAt));
      armSilenceTimer(options.silenceOriginMs ?? timerStartedAt, false);

      const streamError = (error) => {
        if (settled) return;
        parentStderr.write(`dispatch internal error: stdio failed (${error.code ?? "stdio_failed"})\n`);
        child.kill();
        finish(3);
      };

      child.once("error", (error) => {
        parentStderr.write(`dispatch internal error: spawn failed (${error.code ?? "spawn_failed"})\n`);
        finish(3);
      });

      child.once("close", (code, signal) => {
        settleStream();
        if (timedOut) finish(124);
        else if (appServerSession) {
          const omission = appServerSession.omissionWarning ?? detectMediaOmission(appServerStderrTail.toString("utf8"), adapter);
          const label = jsonVendorLabel(options.vendor, adapter);
          if (omission) {
            parentStderr.write(`dispatch ${label} media validation failed: ${omission}\n`);
            finish(4);
          } else if (appServerSession.protocolError) {
            parentStderr.write(`dispatch ${label} app-server error: ${appServerSession.protocolError}\n`);
            finish(code && code !== 0 ? code : 1);
          } else if (!appServerSession.turnCompleted) {
            if (code !== null && code !== 0 && !appServerForcedClose) finish(code);
            else {
              parentStderr.write(`dispatch ${label} app-server protocol failed: connection closed before turn/completed\n`);
              finish(3);
            }
          } else if (appServerSession.turnStatus !== "completed") {
            parentStderr.write(`dispatch ${label} turn ${appServerSession.turnStatus}: ${appServerSession.turnErrorMessage ?? "turn failed"}\n`);
            finish(code && code !== 0 ? code : 1);
          } else if ((signal || code === null) && !appServerForcedClose) {
            finish(3);
          } else if (code !== 0 && code !== null && !appServerForcedClose) {
            finish(code);
          } else if (outputBytes === 0) {
            parentStderr.write(`dispatch ${label} output validation failed: empty-result\n`);
            finish(4);
          } else if (expectedOutputTokens.length) finish(finishOutputCheck());
          else finish(0);
        } else if (signal || code === null) finish(3);
        else if (code === 0 && jsonStdoutVendor) {
          vendorObservation = inspectJsonOutput(options, {
            data: Buffer.concat(jsonOutputChunks),
            tooLarge: jsonOutputTooLarge,
          }, adapter);
          if (!vendorObservation.valid) {
            parentStderr.write(`dispatch ${jsonVendorLabel(options.vendor, adapter)} output validation failed: ${vendorObservation.status}\n`);
            finish(4);
          } else if (expectedOutputTokens.length) finish(finishOutputCheck());
          else finish(0);
        } else if (code === 0 && expectedOutputTokens.length) finish(finishOutputCheck());
        else if (code === 0 && validateExplicitOutput && outputBytes === 0) {
          parentStderr.write("dispatch output validation failed: explicit mode returned empty output\n");
          finish(4);
        } else finish(code);
      });

      child.stdin.once("error", streamError);
      stdoutStream?.once("error", streamError);
      stderrStream?.once("error", streamError);

      // JSON 출력 벤더는 검증된 저자 본문만 검사해 래퍼·도구 결과·중간 이벤트를 배제한다.
      // 일반 CLI 벤더는 stdout 본문을 스트리밍 디코딩해 줄 단위로 검사한다.
      if (expectedOutputTokens.length && !jsonStdoutVendor && !appServerSession) {
        child.stdout.on("data", (chunk) => {
          markerCheck.push(answerDecoder.decode(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk), { stream: true }));
        });
      }
      if (captureStdout) {
        child.stdout.on("data", (chunk) => {
          if (appServerSession) {
            if (meaningfulCliPayload(chunk)) armSilenceTimer();
            appServerSession.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
            return;
          }
          outputBytes += chunk.length;
          if (captureImageGenStdout && imageGenStdoutBytes < 1024 * 1024) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            imageGenStdoutChunks.push(buf);
            imageGenStdoutBytes += buf.length;
          }
          if (eventStream) return;
          if (meaningfulCliPayload(chunk)) armSilenceTimer();
          try { onStdoutChunk?.(chunk); } catch { /* observation must not break dispatch */ }
        });
      }
      if (eventStream) child.stdout.on("data", (chunk) => eventStream.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      else if (jsonStdoutVendor) {
        child.stdout.on("data", (chunk) => {
          if (jsonOutputTooLarge) return;
          const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          jsonOutputBytes += data.length;
          if (jsonOutputBytes > MAX_VENDOR_USAGE_BYTES) {
            jsonOutputTooLarge = true;
            jsonOutputChunks.length = 0;
          } else jsonOutputChunks.push(data);
        });
      }
      if (!appServerSession) {
        if (stdoutStream) { if (!eventStream) child.stdout.pipe(stdoutStream); }
        else if (captureStdout) child.stdout.pipe(parentStdout, { end: false });
      }
      if (stderrStream) {
        child.stderr.on("data", (chunk) => {
          if (meaningfulCliPayload(chunk)) armSilenceTimer();
          if (capturesStderrTail(options, adapter)) stderrTail = appendStderrTail(stderrTail, chunk);
          if (appServerSession) appServerStderrTail = appendStderrTail(appServerStderrTail, chunk);
        });
        child.stderr.pipe(stderrStream);
      } else if (appServerSession) {
        child.stderr.on("data", (chunk) => {
          if (meaningfulCliPayload(chunk)) armSilenceTimer();
          appServerStderrTail = appendStderrTail(appServerStderrTail, chunk);
        });
        child.stderr.pipe(parentStderr, { end: false });
      }
      try {
        if (appServerSession) appServerSession.start();
        else if (closesStdinEmpty(options, adapter)) child.stdin.end();
        else child.stdin.end(brief);
      } catch (error) { streamError(error); }
    });
  }

  async function executeCli(argv, deps = {}) {
    if (argv[0] === "--list-models") {
      if (argv.length !== 1) { (deps.stderr ?? process.stderr).write("--list-models takes no arguments\n"); return 2; }
      const report = listModels({ env: deps.env ?? process.env, home: deps.home, releasePath: deps.releasePath, cachePath: deps.cachePath });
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
