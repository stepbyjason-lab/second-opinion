import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

import * as dispatch from "./dispatch.mjs";
import * as vendorPolicy from "./vendor-policy.mjs";
import * as generationDispatch from "./generation-dispatch.mjs";
import * as portableReceipt from "./portable-receipt.mjs";
import * as releaseCatalog from "./release-model-catalog.mjs";
import * as providerProbe from "./provider-probe.mjs";
import { DEFAULT_ADAPTER_REGISTRY, createAdapterRegistry } from "./adapters/registry.mjs";
import { validateApiProviderSpec, validateCliAdapter } from "./adapters/contract.mjs";
import { createApiProviderRegistry } from "./adapters/api/registry.mjs";
import { GROK_ADAPTER } from "./adapters/grok.mjs";
import { createProviderRegistry } from "./generation/provider-registry.mjs";
import { DEFAULT_OPERATION_REGISTRY, createOperationRegistry } from "./operations/registry.mjs";
import { validateOperation } from "./operations/contract.mjs";
import { createCliParser } from "./core/cli-parser.mjs";
import { CliError, PolicyError } from "./core/constants.mjs";
import { createOrchestrator } from "./core/orchestrator.mjs";
import { createModelResolver } from "./core/resolve.mjs";

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));

function listNonTestMjsFiles(dir) {
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listNonTestMjsFiles(full));
    } else if (entry.name.endsWith(".mjs") && !entry.name.endsWith(".test.mjs")) {
      results.push(full);
    }
  }
  return results.sort();
}

function extractRelativeImports(source) {
  const specs = new Set();
  const staticRe = /(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?["'](\.[^"']+)["']/g;
  const dynamicRe = /import\(\s*["'](\.[^"']+)["']\s*\)/g;
  for (const re of [staticRe, dynamicRe]) {
    let match;
    while ((match = re.exec(source)) !== null) specs.add(match[1]);
  }
  return [...specs];
}

function extractComments(source) {
  const comments = [];
  const re = /\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g;
  let match;
  while ((match = re.exec(source)) !== null) comments.push(match[0]);
  return comments.join("\n");
}

test("T1: scripts/ module import graph is acyclic and generation layer cannot reach dispatch.mjs", () => {
  const files = listNonTestMjsFiles(SCRIPTS_DIR);
  const fileSet = new Set(files.map((f) => resolve(f)));
  const graph = new Map();
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    const deps = extractRelativeImports(source)
      .map((spec) => resolve(dirname(file), spec))
      .filter((target) => fileSet.has(target));
    graph.set(resolve(file), deps);
  }

  const visited = new Set();
  const inStack = new Set();
  const cycles = [];
  function dfs(node, stack) {
    visited.add(node);
    inStack.add(node);
    for (const next of graph.get(node) ?? []) {
      if (inStack.has(next)) {
        const start = stack.indexOf(next);
        cycles.push([...stack.slice(start), next]);
      } else if (!visited.has(next)) {
        dfs(next, [...stack, next]);
      }
    }
    inStack.delete(node);
  }
  for (const node of graph.keys()) {
    if (!visited.has(node)) dfs(node, [node]);
  }
  assert.deepEqual(cycles, [], `cyclic imports detected: ${JSON.stringify(cycles)}`);

  const dispatchPath = resolve(SCRIPTS_DIR, "dispatch.mjs");
  const orchestratorPath = resolve(SCRIPTS_DIR, "core", "orchestrator.mjs");
  const genEntry = resolve(SCRIPTS_DIR, "generation-dispatch.mjs");
  const orchestratorDeps = graph.get(orchestratorPath) ?? [];
  assert.equal(
    orchestratorDeps.includes(genEntry),
    false,
    "Layer 4 core/orchestrator.mjs must not import Layer 5 generation-dispatch.mjs",
  );
  const genDirFiles = files.filter((f) => f.includes(`${join("scripts", "generation")}`)).map((f) => resolve(f));
  const starts = [genEntry, ...genDirFiles];
  const seen = new Set();
  const queue = [...starts];
  while (queue.length > 0) {
    const cur = queue.shift();
    if (seen.has(cur)) continue;
    seen.add(cur);
    assert.notEqual(cur, dispatchPath, `generation layer must not reach dispatch.mjs (from ${starts[0]})`);
    for (const next of graph.get(cur) ?? []) {
      if (!seen.has(next)) queue.push(next);
    }
  }
});

test("T2: core/, operations/, generation/, and generation-dispatch.mjs contain zero hardcoded vendor or provider identifiers", () => {
  const targets = [
    ...listNonTestMjsFiles(join(SCRIPTS_DIR, "core")),
    ...listNonTestMjsFiles(join(SCRIPTS_DIR, "operations")),
    ...listNonTestMjsFiles(join(SCRIPTS_DIR, "generation")),
    resolve(SCRIPTS_DIR, "generation-dispatch.mjs"),
  ];
  assert.ok(targets.length >= 20, `expected at least 20 vendor-ignorant modules, got ${targets.length}`);
  const forbidden = /(?:codex|agy|antigravity|claude|grok|devin|openrouter|nvidia_nim|gemini|mistral|github_models|zhipu|opencodex)/i;
  for (const file of targets) {
    const source = readFileSync(file, "utf8");
    const match = source.match(forbidden);
    assert.equal(match, null, `vendor-ignorant module ${file} contains vendor/provider identifier: ${match?.[0]}`);
  }
});

test("T3: all shipped non-test .mjs comments satisfy D05 hygiene", () => {
  const files = listNonTestMjsFiles(SCRIPTS_DIR);
  const forbidden = /\bR0\d\d\b|\bH\d{2}\b|\b20\d\d-\d\d-\d\d\b|In measurement|field-tested|실측에서는/i;
  for (const file of files) {
    const comments = extractComments(readFileSync(file, "utf8"));
    const match = comments.match(forbidden);
    assert.equal(match, null, `comment hygiene violation in ${file}: ${match?.[0]}`);
  }
});

test("T4: default adapter and operation registries satisfy contracts and reject invalid declarations", () => {
  assert.deepEqual([...DEFAULT_ADAPTER_REGISTRY.names], ["codex", "agy", "claude", "grok", "devin"]);
  assert.deepEqual([...DEFAULT_OPERATION_REGISTRY.names], ["text", "image-analyze", "media-analyze", "image-generate"]);
  for (const adapter of DEFAULT_ADAPTER_REGISTRY.list()) {
    assert.equal(validateCliAdapter(adapter), adapter);
  }
  for (const op of DEFAULT_OPERATION_REGISTRY.list()) {
    assert.equal(validateOperation(op), op);
  }
  assert.throws(() => validateCliAdapter({ name: "broken" }), TypeError);
  assert.throws(() => validateOperation({ name: "broken-op" }), TypeError);
  const minimalValidAdapter = {
    name: "minimal",
    aliases: [],
    transport: "cli",
    catalogMode: "direct-only",
    executable: { binaryName: "minimal", installerHint: "none" },
    modes: { effectiveMode: ({ mode }) => mode, inputProfile: () => "none" },
    isolation: { plan: () => ({ argv: [], env: {} }) },
    invocation: { stdinMode: () => "none", buildInvocation: () => ({ argv: [], hostIsolation: { argv: [], env: [] } }) },
  };
  assert.throws(() => validateCliAdapter({ ...minimalValidAdapter, imageGenerate: { aspectRatios: [] } }), TypeError);
  assert.throws(() => validateCliAdapter({ ...minimalValidAdapter, subscriptionGeneration: { supported: "yes" } }), TypeError);
  assert.throws(() => validateApiProviderSpec({
    name: "insecure-api",
    kind: "custom",
    credentialEnvName: "FAKE_KEY",
    modelEnvName: "FAKE_MODEL",
    baseUrlEnvName: "FAKE_BASE",
    defaultBaseUrl: "http://insecure.example.com/v1",
    invoke: async () => ({}),
  }), TypeError);
});

test("T5: core parser and orchestrator run a synthetic adapter and operation without modifying core/", async () => {
  const temp = mkdtempSync(join(tmpdir(), "second-opinion-arch-synth-"));
  const briefPath = join(temp, "brief.txt");
  const outPath = join(temp, "out.txt");
  const errPath = join(temp, "err.txt");
  const receiptPath = join(temp, "receipt.jsonl");
  writeFileSync(briefPath, "synthetic brief\n", "utf8");

  try {
    const syntheticAdapter = {
      name: "syntheticvendor",
      aliases: ["sv"],
      transport: "cli",
      catalogMode: "direct-only",
      executable: { binaryName: "syntheticvendor", installerHint: "none" },
      modes: {
        effectiveMode: ({ mode }) => mode,
        inputProfile: () => "none",
      },
      isolation: {
        plan: () => ({ argv: [], label: "synthetic", env: {} }),
      },
      invocation: {
        stdinMode: () => "brief-file",
        buildInvocation: (opts) => ({
          argv: ["--synthetic-op", opts.operation, "--mode", opts.mode, "--model", opts.model ?? "default"],
          hostIsolation: { hooks: "not-applicable", docs: "not-applicable", mcp: "not-applicable", skills: "not-applicable", shell: "not-applicable", argv: [] },
        }),
      },
    };
    const syntheticOp = {
      name: "synthetic-op",
      isAnalyze: false,
      allowsMode: () => true,
      validateOptions: () => {},
    };
    const registry = createAdapterRegistry([syntheticAdapter]);
    const operations = createOperationRegistry([syntheticOp]);
    const parser = createCliParser({ registry, operations });
    const orch = createOrchestrator({ registry, operations, parseCli: parser });

    const parsed = parser([
      "--vendor", "sv",
      "--operation", "synthetic-op",
      "--model", "synth-1",
      "--brief", briefPath,
      "--cwd", temp,
      "--out", outPath,
      "--err", errPath,
      "--dry-run",
    ], temp, { env: {} });
    assert.equal(parsed.vendor, "syntheticvendor");
    assert.equal(parsed.operation, "synthetic-op");
    assert.equal(parsed.dryRun, true);

    const dryChunks = [];
    const dryExit = await orch.run(parsed, {
      env: { SECOND_OPINION_RECEIPT: receiptPath },
      stdout: { write: (s) => dryChunks.push(String(s)) },
      stderr: { write: () => {} },
      registry,
      operations,
    });
    assert.equal(dryExit, 0);
    const dryJson = JSON.parse(dryChunks.join(""));
    assert.equal(dryJson.vendor, "syntheticvendor");
    assert.deepEqual(dryJson.argv, ["--synthetic-op", "synthetic-op", "--mode", "default", "--model", "synth-1"]);

    const fakeSpawn = () => {
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => {};
      process.nextTick(() => {
        child.emit("spawn");
        child.stdout.write("SYNTHETIC_OK\n");
        child.stdout.end();
        child.stderr.end();
        child.emit("close", 0, null);
      });
      return child;
    };

    const runExit = await orch.run({ ...parsed, dryRun: false }, {
      spawn: fakeSpawn,
      env: { SECOND_OPINION_RECEIPT: receiptPath },
      receiptSinks: { receipt: receiptPath, portableReceipt: undefined },
      stdout: { write: () => {} },
      stderr: { write: (s) => dryChunks.push(String(s)) },
      registry,
      operations,
    });
    assert.equal(runExit, 0);
    assert.equal(readFileSync(outPath, "utf8"), "SYNTHETIC_OK\n");
    const rows = readFileSync(receiptPath, "utf8").trim().split(/\r?\n/).map((line) => JSON.parse(line));
    assert.equal(rows.length, 2);
    assert.equal(rows[0].vendor, "syntheticvendor");
    assert.equal(rows[0].invoked, false);
    assert.equal(rows[1].vendor, "syntheticvendor");
    assert.equal(rows[1].operation, "synthetic-op");
    assert.equal(rows[1].exit, 0);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("T6: backward-compatible named export surfaces are preserved with expected types", () => {
  const expected = [
    ["dispatch.mjs", dispatch, {
      CliError: "function",
      MAX_BRIEF_BYTES: "number",
      MAX_CODEX_INLINE_MEDIA_BYTES: "number",
      MAX_CODEX_MEDIA_IMAGES: "number",
      MAX_CODEX_MEDIA_SOURCE_BYTES: "number",
      MAX_VENDOR_USAGE_BYTES: "number",
      MAX_CODEX_VIDEO_KEYFRAMES: "number",
      generationPathConfigError: "function",
      resolveReceiptSinks: "function",
      appendStderrTail: "function",
      computeCenterCrop: "function",
      inspectImageFile: "function",
      inspectImageHeader: "function",
      parseAspectRatio: "function",
      agyHeadlessDenial: "function",
      cleanupCodexMediaTempRoot: "function",
      gemini4Request: "function",
      writeApiDispatchReceipts: "function",
      usageText: "function",
      splitModelEffort: "function",
      resolveVendorModelAlias: "function",
      resolveCodexModelAlias: "function",
      resolveModelRoute: "function",
      resolveVendorForModel: "function",
      parseCli: "function",
      run: "function",
      executeCli: "function",
    }],
    ["vendor-policy.mjs", vendorPolicy, {
      AGY_NATIVE_READONLY_PROFILE: "string",
      CLAUDE_BYPASS_MODE: "string",
      CODEX_AUDIO_DISCLOSURE: "string",
      CODEX_DIRECT_AUDIO_EXTENSIONS: "object",
      CODEX_IMAGE_EXTENSIONS: "object",
      CODEX_TRANSCODE_AUDIO_EXTENSIONS: "object",
      CODEX_VIDEO_DISCLOSURE: "string",
      CODEX_VIDEO_EXTENSIONS: "object",
      DEVIN_ISOLATION_CONFIG: "string",
      DEVIN_READONLY_CONFIG: "string",
      DISPATCH_MODES: "object",
      GROK_HARNESS_ISOLATION_ENV: "object",
      IMAGE_BACKGROUNDS: "object",
      IMAGE_GENERATE_VENDORS: "object",
      IMAGE_OUTPUT_EXTENSIONS: "object",
      MAX_IMAGE_COUNT: "number",
      MAX_IMAGE_GENERATE_INPUT_BYTES: "number",
      MIN_IMAGE_COUNT: "number",
      OPERATIONS: "object",
      PolicyError: "function",
      VENDORS: "object",
      VENDOR_IMAGE_ASPECT_RATIOS: "object",
      VENDOR_IMAGE_MAX_INPUTS: "object",
      applyForcedIsolationEnv: "function",
      applyGrokHarnessIsolationEnv: "function",
      applyVendorHostIsolationEnv: "function",
      buildVendorArgv: "function",
      buildVendorInvocation: "function",
      classifyCodexMediaExtension: "function",
      claudeRequestsBypass: "function",
      claudeToolArgv: "function",
      codexNeedsAppServer: "function",
      composeImageGenerateControl: "function",
      composeVendorInput: "function",
      detectDirectInference: "function",
      effectiveInputProfile: "function",
      effectiveVendorMode: "function",
      executableName: "function",
      expandImageOutputPaths: "function",
      grokNeedsHarnessIsolation: "function",
      hasImageGenerateControls: "function",
      hostIsolationPlan: "function",
      hostIsolationRecord: "function",
      isAnalyzeOperation: "function",
      normalizeVendor: "function",
      originalImageBackupPath: "function",
      resolveExecutable: "function",
      reviewerShellDenyRules: "function",
    }],
    ["generation-dispatch.mjs", generationDispatch, {
      GenerationDispatchError: "function",
      HTTP_PROVIDERS: "object",
      MAX_ACCEPTED_RESPONSE_BYTES: "number",
      createSubscriptionAdapter: "function",
      loadProviderEnvironment: "function",
      dispatchGeneration: "function",
      executeGenerationCli: "function",
    }],
    ["portable-receipt.mjs", portableReceipt, {
      MAX_FREE_STRING: "number",
      MAX_EXPECT_OUTPUTS: "number",
      MAX_EXPECT_TOTAL: "number",
      PortableReceiptError: "function",
      preparePortableUsage: "function",
      buildPortableReceipt: "function",
      appendPortableReceipt: "function",
    }],
    ["release-model-catalog.mjs", releaseCatalog, {
      VENDORS: "object",
      snapshotPath: "string",
      buildSnapshot: "function",
      validateSnapshot: "function",
      renderTable: "function",
      listModels: "function",
      writeSnapshot: "function",
    }],
    ["provider-probe.mjs", providerProbe, {
      validateProbeConfig: "function",
      runProviderProbe: "function",
      formatProbeTable: "function",
    }],
  ];
  for (const [label, mod, entries] of expected) {
    for (const [name, expectedType] of Object.entries(entries)) {
      assert.ok(Object.hasOwn(mod, name), `${label}: missing export ${name}`);
      assert.equal(typeof mod[name], expectedType, `${label}: export ${name} expected typeof ${expectedType}, got ${typeof mod[name]}`);
    }
  }
});

test("T7: vendor-policy facade, adapter registry, and orchestrator dry-run match golden 0.9.30 argv fixtures", async () => {
  const temp = mkdtempSync(join(tmpdir(), "second-opinion-arch-t7-"));
  const briefPath = join(temp, "brief.txt");
  const outPath = join(temp, "out.json");
  const errPath = join(temp, "err.txt");
  const receiptConfigPath = join(temp, "missing-config.json");
  writeFileSync(briefPath, "fixture brief\n", "utf8");
  try {
    const cases = [
      {
        input: { vendor: "codex", operation: "text", mode: "default", model: "gpt-6.3-sol", isGitRepo: true, cwd: temp, brief: briefPath },
        expectedArgv: ["exec", "-c", "approval_policy=\"never\"", "-m", "gpt-6.3-sol", "-"],
      },
      {
        input: { vendor: "codex", operation: "text", mode: "review", model: "gpt-6.3-sol", isGitRepo: true, cwd: temp, brief: briefPath },
        expectedArgv: ["exec", "review", "-c", "approval_policy=\"never\"", "--disable", "hooks", "-c", "project_doc_max_bytes=0", "-m", "gpt-6.3-sol", "-"],
      },
      {
        input: { vendor: "agy", operation: "text", mode: "review", model: "gemini-4-hydrogen-high", timeout: 1200, cwd: temp, brief: briefPath },
        expectedArgv: ["--mode", "plan", "--print-timeout", "1200s", "--model", "gemini-4-hydrogen-high", "--add-dir", temp],
      },
      {
        input: { vendor: "claude", operation: "text", mode: "review", model: "sonnet", effort: "low", out: outPath, err: errPath, hostShell: "closed", cwd: temp, brief: briefPath },
        expectedArgv: [
          "-p", "--model", "sonnet", "--effort", "low", "--output-format", "json", "--no-session-persistence",
          "--safe-mode", "--disable-slash-commands", "--tools=Read,Glob,Grep",
        ],
      },
      {
        input: { vendor: "grok", operation: "text", mode: "default", model: "grok-4", out: outPath, err: errPath, cwd: temp, brief: briefPath },
        expectedArgv: ["--prompt-file", briefPath, "--output-format", "json", "-m", "grok-4", "--cwd", temp, "--permission-mode", "bypassPermissions"],
      },
      {
        input: { vendor: "grok", operation: "text", mode: "review", model: "grok-4", out: outPath, err: errPath, cwd: temp, brief: briefPath },
        expectedArgv: ["--prompt-file", briefPath, "--output-format", "json", "-m", "grok-4", "--cwd", temp, "--permission-mode", "plan", "--tools", "read_file,grep,list_dir", "--no-subagents"],
      },
      {
        input: { vendor: "devin", operation: "text", mode: "default", model: "swe-2-max", cwd: temp, brief: briefPath, devinTranscript: "t.jsonl" },
        expectedArgv: ["--prompt-file", briefPath, "--model", "swe-2-max", "--export", "t.jsonl", "--config", vendorPolicy.DEVIN_ISOLATION_CONFIG, "--permission-mode", "dangerous", "--respect-workspace-trust", "false", "-p"],
        skipDryRun: true,
      },
      {
        input: { vendor: "devin", operation: "text", mode: "review", model: "swe-2-max", cwd: temp, brief: briefPath, devinTranscript: "t.jsonl" },
        expectedArgv: ["--prompt-file", briefPath, "--model", "swe-2-max", "--export", "t.jsonl", "--config", vendorPolicy.DEVIN_READONLY_CONFIG, "--permission-mode", "dangerous", "--respect-workspace-trust", "false", "-p"],
        skipDryRun: true,
      },
    ];
    for (const { input, expectedArgv, skipDryRun } of cases) {
      const facade = vendorPolicy.buildVendorInvocation(input);
      assert.deepEqual(facade.argv, expectedArgv, `facade argv mismatch for ${input.vendor}/${input.mode}`);
      const adapter = DEFAULT_ADAPTER_REGISTRY.get(input.vendor);
      const direct = adapter.invocation.buildInvocation(input, facade.hostIsolation);
      assert.deepEqual(direct.argv, expectedArgv, `adapter argv mismatch for ${input.vendor}/${input.mode}`);
      if (!skipDryRun) {
        const dryChunks = [];
        const exit = await dispatch.run({ ...input, dryRun: true, inputs: [] }, {
          env: {},
          receiptConfigPath,
          stdout: { write: (s) => dryChunks.push(String(s)) },
          stderr: { write: () => {} },
        });
        assert.equal(exit, 0, `dryRun failed for ${input.vendor}/${input.mode}`);
        const dry = JSON.parse(dryChunks.join(""));
        assert.deepEqual(dry.argv, expectedArgv, `orchestrator dry-run argv mismatch for ${input.vendor}/${input.mode}`);
      }
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("T13: direct run() rejects invalid mode values with exit 2 and zero spawns instead of falling back to full access", async () => {
  const temp = mkdtempSync(join(tmpdir(), "second-opinion-arch-t13-"));
  const briefPath = join(temp, "brief.txt");
  const outPath = join(temp, "out.json");
  const errPath = join(temp, "err.txt");
  const rawReceipt = join(temp, "raw.jsonl");
  const portableReceipt = join(temp, "portable.jsonl");
  const receiptConfigPath = join(temp, "missing-config.json");
  writeFileSync(briefPath, "mode validation brief\n", "utf8");
  try {
    for (const vendor of ["claude", "codex"]) {
      let spawned = 0;
      const stderrChunks = [];
      const exit = await dispatch.run({
        vendor,
        operation: "text",
        mode: "Review",
        model: vendor === "claude" ? "sonnet" : "gpt-6.3-sol",
        effort: "low",
        brief: briefPath,
        cwd: temp,
        out: outPath,
        err: errPath,
        inputs: [],
        dryRun: false,
      }, {
        spawn: () => { spawned += 1; throw new Error("must not spawn on invalid mode"); },
        env: { SECOND_OPINION_RECEIPT: rawReceipt, SECOND_OPINION_PORTABLE_RECEIPT: portableReceipt },
        receiptConfigPath,
        stdout: { write: () => {} },
        stderr: { write: (s) => stderrChunks.push(String(s)) },
      });
      assert.equal(exit, 2, `${vendor}: invalid mode must exit 2`);
      assert.equal(spawned, 0, `${vendor}: invalid mode must never spawn child`);
      assert.match(stderrChunks.join(""), /invalid_mode/);
    }
    const rawRows = readFileSync(rawReceipt, "utf8").trim().split(/\r?\n/).map((line) => JSON.parse(line));
    assert.equal(rawRows.length, 2);
    for (const row of rawRows) {
      assert.equal(row.requestedMode, "Review");
      assert.equal(row.effectiveMode, "invalid");
      assert.equal(row.inputProfile, "invalid");
      assert.equal(row.invoked, false);
      assert.equal(row.exit, 2);
    }
    // Portable emitter maps out-of-vocabulary requestedMode ("Review") to closed "invalid" without leaking the raw value.
    const portableRows = readFileSync(portableReceipt, "utf8").trim().split(/\r?\n/).map((line) => JSON.parse(line));
    assert.equal(portableRows.length, 2);
    for (const row of portableRows) {
      assert.equal(row.requestedMode, "invalid");
      assert.equal(row.effectiveMode, "invalid");
      assert.equal(row.inputProfile, "invalid");
      assert.equal(row.invoked, false);
      assert.equal(row.exit, 2);
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("T14: sequential image-generate (--count >= 2) strips SECOND_OPINION_RECEIPT from every child env", async () => {
  const temp = mkdtempSync(join(tmpdir(), "second-opinion-arch-t14-"));
  const briefPath = join(temp, "brief.txt");
  const outPath = join(temp, "out.txt");
  const errPath = join(temp, "err.txt");
  const rawReceipt = join(temp, "raw.jsonl");
  const receiptConfigPath = join(temp, "missing-config.json");
  writeFileSync(briefPath, "draw a square\n", "utf8");
  try {
    const seenChildEnvs = [];
    const fakeSpawn = (_exe, _argv, spawnOpts) => {
      seenChildEnvs.push(spawnOpts?.env ?? null);
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => {};
      process.nextTick(() => {
        child.emit("spawn");
        child.stdout.write("DONE\n");
        child.stdout.end();
        child.stderr.end();
        child.emit("close", 0, null);
      });
      return child;
    };
    const exit = await dispatch.run({
      vendor: "codex",
      operation: "image-generate",
      mode: "default",
      model: "gpt-6.3-luna",
      count: 2,
      brief: briefPath,
      cwd: temp,
      out: outPath,
      err: errPath,
      inputs: [],
      timeout: 60,
      dryRun: false,
      isGitRepo: false,
    }, {
      spawn: fakeSpawn,
      env: { PATH: process.env.PATH ?? "", SECOND_OPINION_RECEIPT: rawReceipt },
      receiptConfigPath,
      stdout: { write: () => {} },
      stderr: { write: () => {} },
    });
    assert.equal(exit, 0);
    assert.equal(seenChildEnvs.length, 2);
    for (const childEnv of seenChildEnvs) {
      assert.ok(childEnv && typeof childEnv === "object", "child must receive an isolated env object");
      assert.equal(Object.keys(childEnv).some((k) => k.toUpperCase() === "SECOND_OPINION_RECEIPT"), false);
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

function buildMinimalPngBuffer(width, height, colorType = 2) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8;
  ihdrData[9] = colorType;
  const len = Buffer.alloc(4);
  len.writeUInt32BE(13, 0);
  const type = Buffer.from("IHDR", "ascii");
  const crc = Buffer.alloc(4);
  return Buffer.concat([sig, len, type, ihdrData, crc]);
}

function makeSimpleFakeSpawn(onInvoke) {
  return (exe, argv, spawnOpts) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {};
    let stdinBuf = Buffer.alloc(0);
    child.stdin.on("data", (chunk) => { stdinBuf = Buffer.concat([stdinBuf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]); });
    child.stdin.on("end", () => {
      const outcome = onInvoke({ exe, argv, spawnOpts, stdinBuf }) ?? {};
      child.emit("spawn");
      if (outcome.stdout !== undefined) child.stdout.write(outcome.stdout);
      child.stdout.end();
      if (outcome.stderr !== undefined) child.stderr.write(outcome.stderr);
      child.stderr.end();
      child.emit("close", outcome.exit ?? 0, null);
    });
    return child;
  };
}

test("fake image adapter registers in 1 line and runs validation, single prompt hook, count=2 sequence, recovery, and receipts", async () => {
  const temp = mkdtempSync(join(tmpdir(), "second-opinion-h1-fake-img-"));
  const adapterFile = join(temp, "fake-image-adapter.mjs");
  const briefPath = join(temp, "brief.txt");
  const refA = join(temp, "ref-a.png");
  const refB = join(temp, "ref-b.png");
  const imageOutBase = join(temp, "out", "panel.png");
  const rawReceipt = join(temp, "raw.jsonl");
  const receiptConfigPath = join(temp, "missing-config.json");
  writeFileSync(briefPath, "draw a minimalist cube", "utf8");
  writeFileSync(refA, buildMinimalPngBuffer(128, 128));
  writeFileSync(refB, buildMinimalPngBuffer(128, 128));
  writeFileSync(adapterFile, `
export const composeCalls = [];
export const FAKE_IMAGE_ADAPTER = Object.freeze({
  name: "synthimg",
  aliases: ["si"],
  transport: "cli",
  catalogMode: "direct-only",
  executable: { binaryName: "synthimg", installerHint: "none" },
  modes: { effectiveMode: ({ mode }) => mode, inputProfile: () => "none" },
  isolation: { plan: () => ({ argv: [], env: {} }) },
  imageGenerate: Object.freeze({
    aspectRatios: Object.freeze(["1:1", "16:9"]),
    maxInputs: 1,
    supportsBackground: false,
    countStrategy: "sequential",
    usesIsolatedPromptFile: false,
    requiresCountMatch: false,
    composeControl(options) {
      composeCalls.push(options.imageSequenceIndex ?? 1);
      return {
        prefix: Buffer.from("<fake-control:" + (options.imageSequenceIndex ?? 1) + ">\\n", "utf8"),
        suffix: Buffer.from("\\n</fake-control>", "utf8"),
      };
    },
  }),
  invocation: Object.freeze({
    stdinMode: () => "brief-file",
    needsSequentialImageCount: (options) => options.operation === "image-generate" && (options.count ?? 1) > 1,
    imageTargetCount: () => 1,
    buildInvocation: (options) => ({
      argv: ["--op", options.operation, "--seq", String(options.imageSequenceIndex ?? 1)],
      hostIsolation: { argv: [], env: [] },
    }),
  }),
});
`, "utf8");

  try {
    const { FAKE_IMAGE_ADAPTER, composeCalls } = await import(pathToFileURL(adapterFile).href);
    const registry = createAdapterRegistry([FAKE_IMAGE_ADAPTER]);
    const parser = createCliParser({ registry, operations: DEFAULT_OPERATION_REGISTRY });
    const orch = createOrchestrator({
      registry,
      operations: DEFAULT_OPERATION_REGISTRY,
      parseCli: parser,
      promptEnhancer: (buf) => Buffer.from(`${buf.toString("utf8")} [ENHANCED]`, "utf8"),
    });

    assert.throws(() => parser([
      "--vendor", "si", "--operation", "image-generate", "--brief", briefPath, "--cwd", temp, "--aspect-ratio", "9:16",
    ], temp, { env: {} }), /synthimg accepts 1:1, 16:9/);
    assert.throws(() => parser([
      "--vendor", "si", "--operation", "image-generate", "--brief", briefPath, "--cwd", temp, "--background", "transparent",
    ], temp, { env: {} }), /--background is supported only for/);
    assert.throws(() => parser([
      "--vendor", "si", "--operation", "image-generate", "--brief", briefPath, "--cwd", temp, "--input", refA, "--input", refB,
    ], temp, { env: {} }), /at most 1 --input/);

    const parsed = parser([
      "--vendor", "si", "--operation", "image-generate", "--brief", briefPath, "--cwd", temp,
      "--input", refA, "--aspect-ratio", "1:1", "--count", "2", "--image-out", imageOutBase,
    ], temp, { env: {} });

    const seenPrompts = [];
    const exit = await orch.run(parsed, {
      env: { SECOND_OPINION_RECEIPT: rawReceipt },
      receiptConfigPath,
      stdout: { write: () => {} },
      stderr: { write: () => {} },
      spawn: makeSimpleFakeSpawn(({ argv, stdinBuf }) => {
        seenPrompts.push(stdinBuf.toString("utf8"));
        const seq = Number(argv[argv.indexOf("--seq") + 1]);
        const target = join(temp, "out", `panel-${seq}.png`);
        writeFileSync(target, buildMinimalPngBuffer(512, 512));
        return { stdout: `Saved ${target}\n`, exit: 0 };
      }),
    });

    assert.equal(exit, 0);
    assert.deepEqual(composeCalls, [1, 2], "composeControl must run exactly once per image iteration");
    assert.equal(seenPrompts.length, 2);
    assert.match(seenPrompts[0], /<fake-control:1>\ndraw a minimalist cube \[ENHANCED\]\n<\/fake-control>/);
    assert.match(seenPrompts[1], /<fake-control:2>\ndraw a minimalist cube \[ENHANCED\]\n<\/fake-control>/);
    const rows = readFileSync(rawReceipt, "utf8").trim().split(/\r?\n/).map((line) => JSON.parse(line));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].vendor, "synthimg");
    assert.equal(rows[0].imageGenerate.count, 2);
    assert.equal(rows[0].imageGenerate.outputs.length, 2);
    assert.equal(rows[0].imageGenerate.outputs[0].width, 512);
    assert.equal(rows[0].imageGenerate.outputs[1].width, 512);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("single prompt composition runs once for isolated prompt-file adapter and passes enhanced bytes", async () => {
  const temp = mkdtempSync(join(tmpdir(), "second-opinion-h1-single-prompt-"));
  const briefPath = join(temp, "brief.txt");
  const outPath = join(temp, "out.json");
  const errPath = join(temp, "err.txt");
  const imgTarget = join(temp, "out.jpg");
  writeFileSync(briefPath, "draw a pine tree", "utf8");

  let composeCount = 0;
  const wrappedGrok = Object.freeze({
    ...GROK_ADAPTER,
    imageGenerate: Object.freeze({
      ...GROK_ADAPTER.imageGenerate,
      composeControl(options) {
        composeCount += 1;
        return GROK_ADAPTER.imageGenerate.composeControl(options);
      },
    }),
  });
  const registry = createAdapterRegistry([wrappedGrok]);
  const orch = createOrchestrator({
    registry,
    operations: DEFAULT_OPERATION_REGISTRY,
    promptEnhancer: (buf) => Buffer.from(`${buf.toString("utf8")} ::PROMPT_ENHANCED_ONCE::`, "utf8"),
  });

  try {
    let seenPromptFileContent = "";
    const exit = await orch.run({
      vendor: "grok",
      operation: "image-generate",
      mode: "default",
      model: "grok-4",
      brief: briefPath,
      cwd: temp,
      out: outPath,
      err: errPath,
      imageOut: imgTarget,
      aspectRatio: "1:1",
      count: 1,
      inputs: [],
      timeout: 60,
      dryRun: false,
    }, {
      env: {},
      baseTmpDir: temp,
      receiptConfigPath: join(temp, "missing-config.json"),
      stdout: { write: () => {} },
      stderr: { write: () => {} },
      spawn: makeSimpleFakeSpawn(({ argv }) => {
        const pf = argv[argv.indexOf("--prompt-file") + 1];
        seenPromptFileContent = readFileSync(pf, "utf8");
        const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x02, 0x00, 0x02, 0x00, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9]);
        writeFileSync(imgTarget, jpeg);
        return {
          stdout: JSON.stringify({
            text: `Saved ${imgTarget}`,
            modelUsage: { "grok-4": { input_tokens: 5, output_tokens: 3 } },
            usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 },
          }),
          exit: 0,
        };
      }),
    });
    assert.equal(exit, 0);
    assert.equal(composeCount, 1, "isolated prompt-file adapter must not call composeControl twice");
    assert.match(seenPromptFileContent, /draw a pine tree ::PROMPT_ENHANCED_ONCE::/);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("fake subscription adapters (supported and unsupported) register in 1 line without modifying generation/", async () => {
  const temp = mkdtempSync(join(tmpdir(), "second-opinion-h1-fake-sub-"));
  const adapterFile = join(temp, "fake-sub-adapter.mjs");
  const reqSupported = join(temp, "req-ok.json");
  const resSupported = join(temp, "res-ok.json");
  const resViaCli = join(temp, "res-cli.json");
  const reqLeak = join(temp, "req-leak.json");
  const resLeak = join(temp, "res-leak.json");
  const rawReceipt = join(temp, "raw.jsonl");
  const rawReceiptLeak = join(temp, "raw-leak.jsonl");
  const reqUnsupported = join(temp, "req-no.json");
  const resUnsupported = join(temp, "res-no.json");
  const receiptConfigPath = join(temp, "missing-config.json");
  writeFileSync(adapterFile, `
export const FAKE_SUB_OK = Object.freeze({
  name: "synthsub",
  aliases: [],
  transport: "cli",
  catalogMode: "direct-only",
  subscriptionGeneration: Object.freeze({
    supported: true,
    listedInRemedy: true,
    effortEnvVar: "SYNTHSUB_EFFORT",
    streamMode: "post-parse",
    parseOutput: (raw) => {
      const payload = JSON.parse(String(raw).trim());
      if (payload.failMsg) throw new Error(payload.failMsg);
      return payload.body;
    },
  }),
  executable: { binaryName: "synthsub", installerHint: "none" },
  modes: { effectiveMode: ({ mode }) => mode, inputProfile: () => "none" },
  isolation: { plan: () => ({ argv: [], env: {} }) },
  invocation: Object.freeze({
    stdinMode: () => "none",
    usesJsonStdout: () => true,
    inspectJsonOutput: (_opts, captured) => {
      const payload = JSON.parse(captured.data.toString("utf8"));
      return {
        valid: true,
        status: "ok",
        authorText: payload.body,
        usage: { source: "synthsub-json", inputTokens: 7, outputTokens: 3, totalTokens: 10 },
      };
    },
    buildInvocation: (options) => ({
      argv: ["--model", options.model ?? "m", "--effort", options.effort ?? "none"],
      hostIsolation: { argv: [], env: [] },
    }),
  }),
  usage: Object.freeze({
    collectUsage: (_opts, invoked, _env, obs) => (invoked ? { usage: obs?.usage ?? null, status: obs?.status ?? "missing" } : { usage: null, status: "not-invoked" }),
  }),
});

export const FAKE_SUB_NO = Object.freeze({
  name: "synthsuboff",
  aliases: [],
  transport: "cli",
  catalogMode: "direct-only",
  subscriptionGeneration: Object.freeze({
    supported: false,
    listedInRemedy: false,
    reason: "disabled in fixture",
    remedy: "Call dispatch.mjs --vendor synthsuboff instead.",
  }),
  executable: { binaryName: "synthsuboff", installerHint: "none" },
  modes: { effectiveMode: ({ mode }) => mode, inputProfile: () => "none" },
  isolation: { plan: () => ({ argv: [], env: {} }) },
  invocation: { stdinMode: () => "none", buildInvocation: () => ({ argv: [], hostIsolation: { argv: [], env: [] } }) },
});
`, "utf8");

  try {
    const { FAKE_SUB_OK, FAKE_SUB_NO } = await import(pathToFileURL(adapterFile).href);
    const providerRegistry = createProviderRegistry({ adapterRegistry: createAdapterRegistry([FAKE_SUB_OK, FAKE_SUB_NO]) });

    writeFileSync(reqSupported, JSON.stringify({
      schema_version: 1, operation: "generate", provider: "synthsub", model: "sub-1", system: "sys", user: "usr", stream: true,
    }), "utf8");
    const chunks = [];
    let seenEffort = "";
    const okExit = await generationDispatch.executeGenerationCli(
      ["--request-json", reqSupported, "--response-json", resSupported],
      {
        providerRegistry,
        env: { SYNTHSUB_EFFORT: "high", SECOND_OPINION_RECEIPT: rawReceipt },
        receiptConfigPath,
        stdout: { write: (s) => chunks.push(String(s)) },
        stderr: { write: () => {} },
        spawn: makeSimpleFakeSpawn(({ argv }) => {
          seenEffort = argv[argv.indexOf("--effort") + 1];
          return { stdout: JSON.stringify({ body: "SYNTHSUB_REPLY" }), exit: 0 };
        }),
      },
    );
    assert.equal(okExit, 0);
    assert.equal(seenEffort, "high");
    const okBody = JSON.parse(readFileSync(resSupported, "utf8"));
    assert.equal(okBody.text, "SYNTHSUB_REPLY");
    assert.deepEqual(okBody.usage, { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 });
    assert.deepEqual(chunks.map((line) => JSON.parse(line).text), ["SYNTHSUB_REPLY"]);
    const rawRows = readFileSync(rawReceipt, "utf8").trim().split(/\r?\n/).map((line) => JSON.parse(line));
    assert.equal(rawRows.length, 1);
    assert.equal(rawRows[0].vendor, "synthsub");
    assert.deepEqual(rawRows[0].vendorUsage, { source: "synthsub-json", inputTokens: 7, outputTokens: 3, totalTokens: 10 });

    const orchForCli = createOrchestrator({ executeGenerationCli: generationDispatch.executeGenerationCli });
    const cliExit = await orchForCli.executeCli(
      ["--request-json", reqSupported, "--response-json", resViaCli],
      {
        providerRegistry,
        env: { SYNTHSUB_EFFORT: "low" },
        receiptConfigPath,
        stdout: { write: () => {} },
        stderr: { write: () => {} },
        spawn: makeSimpleFakeSpawn(() => ({ stdout: JSON.stringify({ body: "SYNTHSUB_VIA_ORCH" }), exit: 0 })),
      },
    );
    assert.equal(cliExit, 0);
    assert.equal(JSON.parse(readFileSync(resViaCli, "utf8")).text, "SYNTHSUB_VIA_ORCH");

    const subSecret = "synthsub-dummy-cred-987654";
    const apiSecret = "dummy-api-cred-redaction-112233";
    writeFileSync(reqLeak, JSON.stringify({
      schema_version: 1, operation: "generate", provider: "synthsub", model: `sub-${subSecret}`, user: "usr", max_retries: 0,
    }), "utf8");
    const leakStderr = [];
    const leakExit = await generationDispatch.executeGenerationCli(
      ["--request-json", reqLeak, "--response-json", resLeak],
      {
        providerRegistry,
        env: {
          SYNTHSUB_API_KEY: subSecret,
          OPENROUTER_API_KEY: apiSecret,
          SECOND_OPINION_RECEIPT: rawReceiptLeak,
        },
        receiptConfigPath,
        stderr: { write: (s) => leakStderr.push(String(s)) },
        spawn: makeSimpleFakeSpawn(() => ({
          stdout: JSON.stringify({ body: "ok", failMsg: `sub boom ${apiSecret}` }),
          exit: 0,
        })),
      },
    );
    assert.equal(leakExit, 4);
    const leakResText = readFileSync(resLeak, "utf8");
    const leakRawReceipt = readFileSync(rawReceiptLeak, "utf8");
    assert.equal(leakResText.includes(apiSecret), false);
    assert.equal(leakStderr.join("").includes(apiSecret), false);
    assert.match(leakResText, /\[REDACTED\]/);
    assert.match(leakStderr.join(""), /\[REDACTED\]/);
    assert.equal(leakRawReceipt.includes(subSecret), false);
    assert.match(leakRawReceipt, /\[REDACTED\]/);

    writeFileSync(reqUnsupported, JSON.stringify({
      schema_version: 1, operation: "generate", provider: "synthsuboff", model: "sub-0", user: "usr",
    }), "utf8");
    const noExit = await generationDispatch.executeGenerationCli(
      ["--request-json", reqUnsupported, "--response-json", resUnsupported],
      {
        providerRegistry,
        env: {},
        receiptConfigPath,
        stderr: { write: () => {} },
        spawn: () => assert.fail("unsupported subscription adapter must not spawn"),
      },
    );
    assert.equal(noExit, 4);
    const noBody = JSON.parse(readFileSync(resUnsupported, "utf8"));
    assert.equal(noBody.error, "unsupported_capability");
    assert.equal(noBody.failureClass, "unsupported-capability");
    assert.match(noBody.remedy, /--vendor synthsuboff/);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("fake API provider registers in 1 line and runs origin check, missing key, preparePayload, secret redaction, and API receipts", async () => {
  const temp = mkdtempSync(join(tmpdir(), "second-opinion-h1-fake-api-"));
  const providerFile = join(temp, "fake-api-provider.mjs");
  const reqPath = join(temp, "req.json");
  const resPath = join(temp, "res.json");
  const rawReceipt = join(temp, "raw.jsonl");
  const portableReceipt = join(temp, "portable.jsonl");
  const receiptConfigPath = join(temp, "missing-config.json");
  writeFileSync(providerFile, `
export const FAKE_API_PROVIDER = Object.freeze({
  name: "synthapi",
  kind: "synthproto",
  credentialEnvName: "SYNTHAPI_KEY",
  modelEnvName: "SYNTHAPI_MODEL",
  baseUrlEnvName: "SYNTHAPI_BASE_URL",
  defaultBaseUrl: "https://synth.example.test/v1",
  listedInRemedy: true,
  preparePayload: (payload) => ({ ...payload, customTag: "h1-hook" }),
  async invoke(config, request, deps) {
    const body = config.preparePayload({ model: config.model, prompt: request.user });
    const response = await deps.fetch(config.baseUrl + "/generate", {
      method: "POST",
      headers: { Authorization: "Bearer " + config.apiKey },
      body: JSON.stringify(body),
    });
    const data = await response.json();
    return {
      text: data.output,
      model: data.model,
      usage: data.usage,
      finishReason: "stop",
      truncatedSuspected: false,
      providerStopSignals: { finish_reason: "stop", finishReason: null, incomplete_details: null },
    };
  },
});
`, "utf8");

  try {
    const { FAKE_API_PROVIDER } = await import(pathToFileURL(providerFile).href);
    const providerRegistry = createProviderRegistry({ apiRegistry: createApiProviderRegistry([FAKE_API_PROVIDER]) });
    const secret = "sk-fake-api-sentinel-123456";
    writeFileSync(reqPath, JSON.stringify({
      schema_version: 1, operation: "generate", provider: "synthapi", model: "synth-m1", user: "hello", max_retries: 0,
    }), "utf8");

    const badOriginExit = await generationDispatch.executeGenerationCli(
      ["--request-json", reqPath, "--response-json", resPath],
      {
        providerRegistry,
        env: { SYNTHAPI_KEY: secret, SYNTHAPI_BASE_URL: "https://evil.example.test/v1" },
        receiptConfigPath,
        stderr: { write: () => {} },
      },
    );
    assert.equal(badOriginExit, 2);
    assert.match(readFileSync(resPath, "utf8"), /trusted HTTPS origin/i);

    const missingKeyExit = await generationDispatch.executeGenerationCli(
      ["--request-json", reqPath, "--response-json", resPath],
      {
        providerRegistry,
        env: {},
        receiptConfigPath,
        stderr: { write: () => {} },
      },
    );
    assert.equal(missingKeyExit, 4);
    assert.equal(JSON.parse(readFileSync(resPath, "utf8")).failureClass, "auth-failed");

    let seenBody = null;
    const okExit = await generationDispatch.executeGenerationCli(
      ["--request-json", reqPath, "--response-json", resPath],
      {
        providerRegistry,
        env: { SYNTHAPI_KEY: secret, SECOND_OPINION_RECEIPT: rawReceipt, SECOND_OPINION_PORTABLE_RECEIPT: portableReceipt },
        receiptConfigPath,
        stderr: { write: () => {} },
        fetch: async (_url, init) => {
          seenBody = JSON.parse(init.body);
          return new Response(JSON.stringify({
            output: "SYNTHAPI_OK",
            model: "synth-m1",
            usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
          }), { status: 200, headers: { "content-type": "application/json" } });
        },
      },
    );
    assert.equal(okExit, 0);
    assert.equal(seenBody.customTag, "h1-hook");
    assert.equal(JSON.parse(readFileSync(resPath, "utf8")).text, "SYNTHAPI_OK");
    assert.equal(JSON.parse(readFileSync(rawReceipt, "utf8").trim()).provider, "synthapi");
    assert.equal(JSON.parse(readFileSync(portableReceipt, "utf8").trim()).provider, "synthapi");

    const leakStderr = [];
    const leakExit = await generationDispatch.executeGenerationCli(
      ["--request-json", reqPath, "--response-json", resPath],
      {
        providerRegistry,
        env: { SYNTHAPI_KEY: secret, SECOND_OPINION_RECEIPT: rawReceipt, SECOND_OPINION_PORTABLE_RECEIPT: portableReceipt },
        receiptConfigPath,
        stderr: { write: (s) => leakStderr.push(String(s)) },
        fetch: async () => { throw new Error(`upstream boom ${secret}`); },
      },
    );
    assert.equal(leakExit, 4);
    assert.equal(readFileSync(resPath, "utf8").includes(secret), false);
    assert.equal(leakStderr.join("").includes(secret), false);
    assert.equal(readFileSync(rawReceipt, "utf8").includes(secret), false);
    assert.equal(readFileSync(portableReceipt, "utf8").includes(secret), false);
    assert.match(readFileSync(resPath, "utf8"), /\[REDACTED\]/);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("F1/F3: direct run() validates effectiveMode before prepareOutputDirs/brief read, separates read vs compose errors, and rejects misplaced analyze image flags", async () => {
  const temp = mkdtempSync(join(tmpdir(), "second-opinion-h1-f1f3-"));
  const briefPath = join(temp, "brief.txt");
  const missingBrief = join(temp, "does-not-exist.txt");
  const inputPng = join(temp, "in.png");
  const neverDir = join(temp, "never-created-dir");
  const neverImg = join(neverDir, "out.png");
  writeFileSync(briefPath, "hello brief", "utf8");
  writeFileSync(inputPng, buildMinimalPngBuffer(32, 32));
  const orch = createOrchestrator();
  const receiptConfigPath = join(temp, "missing-config.json");

  try {
    // F1: agy review mode on image-analyze / media-analyze / image-generate (count omitted and count=1) exits 2 with 0 spawn and no imageOut dir creation.
    for (const cfg of [
      { operation: "image-analyze", inputs: [inputPng] },
      { operation: "media-analyze", inputs: [inputPng] },
      { operation: "image-generate", inputs: [], imageOut: neverImg },
      { operation: "image-generate", inputs: [], count: 1, imageOut: neverImg },
    ]) {
      let spawned = false;
      const errLines = [];
      const code = await orch.run({
        vendor: "agy",
        mode: "review",
        model: "gemini-4-hydrogen",
        brief: cfg.operation === "image-generate" ? briefPath : missingBrief,
        cwd: temp,
        timeout: 60,
        dryRun: false,
        ...cfg,
      }, {
        env: {},
        receiptConfigPath,
        stdout: { write: () => {} },
        stderr: { write: (s) => errLines.push(String(s)) },
        spawn: () => { spawned = true; assert.fail("invalid mode must not spawn"); },
      });
      assert.equal(code, 2, `expected exit 2 for agy ${cfg.operation} review`);
      assert.equal(spawned, false);
      assert.equal(existsSync(neverDir), false, "prepareOutputDirs must not run before effectiveMode validation");
      assert.equal(errLines.join("").includes("unable to read brief"), false);
      assert.match(errLines.join(""), /mode_unsupported/);
    }

    // F1: codex plan mode with missing brief still exits 2 before brief read.
    {
      let spawned = false;
      const errLines = [];
      const code = await orch.run({
        vendor: "codex",
        operation: "text",
        mode: "plan",
        brief: missingBrief,
        cwd: temp,
        timeout: 60,
        dryRun: false,
      }, {
        env: {},
        receiptConfigPath,
        stdout: { write: () => {} },
        stderr: { write: (s) => errLines.push(String(s)) },
        spawn: () => { spawned = true; assert.fail("codex plan mode must not spawn"); },
      });
      assert.equal(code, 2);
      assert.equal(spawned, false);
      assert.match(errLines.join(""), /mode_unsupported/);
    }

    // F1: brief read failure stays exit 3 (unable to read brief); composeVendorInput PolicyError/CliError exits 2; generic error exits 3.
    {
      const errLines = [];
      const code = await orch.run({
        vendor: "agy",
        operation: "text",
        mode: "default",
        model: "gemini-4-hydrogen",
        brief: missingBrief,
        cwd: temp,
        timeout: 60,
        dryRun: false,
      }, {
        env: {},
        receiptConfigPath,
        stdout: { write: () => {} },
        stderr: { write: (s) => errLines.push(String(s)) },
        spawn: () => assert.fail("missing brief must not spawn"),
      });
      assert.equal(code, 3);
      assert.match(errLines.join(""), /unable to read brief/);
    }
    for (const [thrown, expectedCode, expectedPattern] of [
      [new PolicyError("policy_boom", "policy_boom: denied"), 2, /dispatch validation error: policy_boom/],
      [new CliError("cli_boom"), 2, /dispatch validation error: cli_boom/],
      [new Error("compose_boom"), 3, /dispatch internal error: compose_boom/],
    ]) {
      const customOrch = createOrchestrator({
        composeVendorInput: () => { throw thrown; },
      });
      const errLines = [];
      const code = await customOrch.run({
        vendor: "agy",
        operation: "text",
        mode: "default",
        model: "gemini-4-hydrogen",
        brief: briefPath,
        cwd: temp,
        timeout: 60,
        dryRun: false,
      }, {
        env: {},
        receiptConfigPath,
        stdout: { write: () => {} },
        stderr: { write: (s) => errLines.push(String(s)) },
        spawn: () => assert.fail("compose error must not spawn"),
      });
      assert.equal(code, expectedCode);
      assert.equal(errLines.join("").includes("unable to read brief"), false);
      assert.match(errLines.join(""), expectedPattern);
    }

    // F3: direct run() rejects image flags mixed into image-analyze / media-analyze with exit 2 and 0 spawn.
    for (const vendor of ["agy", "codex"]) {
      for (const operation of ["image-analyze", "media-analyze"]) {
        for (const extra of [
          { aspectRatio: "16:9" },
          { count: 2 },
          { background: "transparent" },
          { imageOut: neverImg },
        ]) {
          let spawned = false;
          const errLines = [];
          const code = await orch.run({
            vendor,
            operation,
            mode: "default",
            model: vendor === "agy" ? "gemini-4-hydrogen" : "gpt-5.4",
            brief: briefPath,
            cwd: temp,
            inputs: [inputPng],
            timeout: 60,
            dryRun: false,
            ...extra,
          }, {
            env: {},
            receiptConfigPath,
            stdout: { write: () => {} },
            stderr: { write: (s) => errLines.push(String(s)) },
            spawn: () => { spawned = true; assert.fail("misplaced image flag must not spawn"); },
          });
          assert.equal(code, 2, `expected exit 2 for ${vendor}/${operation}/${JSON.stringify(extra)}`);
          assert.equal(spawned, false);
          assert.equal(existsSync(neverDir), false);
          assert.match(errLines.join(""), /image generation options require --operation image-generate/);
        }
      }
    }

    // F3: mode_unsupported keeps priority over misplaced image flags.
    {
      let spawned = false;
      const errLines = [];
      const code = await orch.run({
        vendor: "agy",
        operation: "image-analyze",
        mode: "review",
        model: "gemini-4-hydrogen",
        brief: briefPath,
        cwd: temp,
        inputs: [inputPng],
        aspectRatio: "16:9",
        timeout: 60,
        dryRun: false,
      }, {
        env: {},
        receiptConfigPath,
        stdout: { write: () => {} },
        stderr: { write: (s) => errLines.push(String(s)) },
        spawn: () => { spawned = true; assert.fail("mode_unsupported must not spawn"); },
      });
      assert.equal(code, 2);
      assert.equal(spawned, false);
      assert.match(errLines.join(""), /mode_unsupported/);
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("F2: grok image-generate without optional image flags writes enhanced prompt temp file and keeps pass-through brief path", async () => {
  const temp = mkdtempSync(join(tmpdir(), "second-opinion-h1-f2-"));
  const briefPath = join(temp, "brief.txt");
  const outPath = join(temp, "out.json");
  const errPath = join(temp, "err.txt");
  const enhancedReceipt = join(temp, "enhanced.jsonl");
  const passthroughReceipt = join(temp, "passthrough.jsonl");
  const receiptConfigPath = join(temp, "missing-config.json");
  const originalBytes = Buffer.from("draw a calm lake", "utf8");
  const enhancedBytes = Buffer.from("draw a calm lake ::ENHANCED_NO_FLAGS::", "utf8");
  writeFileSync(briefPath, originalBytes);

  try {
    // Enhanced prompt with all 5 optional image flags omitted.
    const enhancedOrch = createOrchestrator({
      promptEnhancer: () => enhancedBytes,
    });
    let seenEnhancedPf = "";
    let seenEnhancedContent = null;
    const enhancedExit = await enhancedOrch.run({
      vendor: "grok",
      operation: "image-generate",
      mode: "default",
      model: "grok-4",
      brief: briefPath,
      cwd: temp,
      out: outPath,
      err: errPath,
      inputs: [],
      timeout: 60,
      dryRun: false,
    }, {
      env: { SECOND_OPINION_RECEIPT: enhancedReceipt },
      baseTmpDir: temp,
      receiptConfigPath,
      stdout: { write: () => {} },
      stderr: { write: () => {} },
      spawn: makeSimpleFakeSpawn(({ argv }) => {
        seenEnhancedPf = argv[argv.indexOf("--prompt-file") + 1];
        seenEnhancedContent = readFileSync(seenEnhancedPf);
        const imgPath = join(temp, "enhanced.jpg");
        const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x02, 0x00, 0x02, 0x00, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9]);
        writeFileSync(imgPath, jpeg);
        return {
          stdout: JSON.stringify({
            text: `Saved ${imgPath}`,
            modelUsage: { "grok-4": { input_tokens: 4, output_tokens: 2 } },
            usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 },
          }),
          exit: 0,
        };
      }),
    });
    assert.equal(enhancedExit, 0);
    assert.notEqual(resolve(seenEnhancedPf), resolve(briefPath));
    assert.deepEqual(seenEnhancedContent, enhancedBytes);
    assert.equal(existsSync(seenEnhancedPf), false, "temporary grok prompt file must be cleaned up");
    const enhancedRow = JSON.parse(readFileSync(enhancedReceipt, "utf8").trim());
    assert.equal(enhancedRow.promptBytes, enhancedBytes.byteLength);
    assert.equal(Object.hasOwn(enhancedRow, "composedBriefModified"), false);
    assert.equal(Object.hasOwn(enhancedRow, "composedBrief"), false);

    // Pass-through prompt with all 5 optional image flags omitted keeps original brief path.
    const passthroughOrch = createOrchestrator();
    let seenPassthroughPf = "";
    const passthroughExit = await passthroughOrch.run({
      vendor: "grok",
      operation: "image-generate",
      mode: "default",
      model: "grok-4",
      brief: briefPath,
      cwd: temp,
      out: outPath,
      err: errPath,
      inputs: [],
      timeout: 60,
      dryRun: false,
    }, {
      env: { SECOND_OPINION_RECEIPT: passthroughReceipt },
      baseTmpDir: temp,
      receiptConfigPath,
      stdout: { write: () => {} },
      stderr: { write: () => {} },
      spawn: makeSimpleFakeSpawn(({ argv }) => {
        seenPassthroughPf = argv[argv.indexOf("--prompt-file") + 1];
        const imgPath = join(temp, "passthrough.jpg");
        const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x02, 0x00, 0x02, 0x00, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9]);
        writeFileSync(imgPath, jpeg);
        return {
          stdout: JSON.stringify({
            text: `Saved ${imgPath}`,
            modelUsage: { "grok-4": { input_tokens: 4, output_tokens: 2 } },
            usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 },
          }),
          exit: 0,
        };
      }),
    });
    assert.equal(passthroughExit, 0);
    assert.equal(resolve(seenPassthroughPf), resolve(briefPath));
    const passthroughRow = JSON.parse(readFileSync(passthroughReceipt, "utf8").trim());
    assert.equal(passthroughRow.promptBytes, originalBytes.byteLength);
    assert.equal(Object.hasOwn(passthroughRow, "composedBriefModified"), false);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("F6: resolveLocalModelAlias ignores unregistered explicit vendor while preserving 2-arg fallback", () => {
  const seenVendors = [];
  const resolver = createModelResolver({
    localResolverVendors: ["codex"],
    readLocalCatalog: (vendor) => {
      seenVendors.push(vendor);
      return vendor === "codex" ? [{ canonical: "gpt-9-local", aliases: ["gpt-9-local", "nine"] }] : [];
    },
  });
  assert.equal(resolver.resolveLocalModelAlias("nine", {}, "otherlocal"), "nine");
  assert.deepEqual(seenVendors, [], "unregistered explicit vendor must not read another vendor's local catalog");
  assert.equal(resolver.resolveLocalModelAlias("nine", {}), "gpt-9-local");
  assert.deepEqual(seenVendors, ["codex"], "omitted vendor keeps 2-arg fallback to first local resolver vendor");
});
