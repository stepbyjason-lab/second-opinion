import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import test from "node:test";

import * as dispatch from "./dispatch.mjs";
import * as vendorPolicy from "./vendor-policy.mjs";
import * as generationDispatch from "./generation-dispatch.mjs";
import * as portableReceipt from "./portable-receipt.mjs";
import * as releaseCatalog from "./release-model-catalog.mjs";
import * as providerProbe from "./provider-probe.mjs";
import { DEFAULT_ADAPTER_REGISTRY, createAdapterRegistry } from "./adapters/registry.mjs";
import { validateCliAdapter } from "./adapters/contract.mjs";
import { DEFAULT_OPERATION_REGISTRY, createOperationRegistry } from "./operations/registry.mjs";
import { validateOperation } from "./operations/contract.mjs";
import { createCliParser } from "./core/cli-parser.mjs";
import { createOrchestrator } from "./core/orchestrator.mjs";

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

test("R034 T1: scripts/ module import graph is acyclic and generation layer cannot reach dispatch.mjs", () => {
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

test("R034 T2: core/*.mjs contains zero hardcoded vendor or provider identifiers", () => {
  const coreFiles = listNonTestMjsFiles(join(SCRIPTS_DIR, "core"));
  assert.ok(coreFiles.length >= 12, `expected at least 12 core modules, got ${coreFiles.length}`);
  const forbidden = /(?:codex|agy|antigravity|claude|grok|devin|openrouter|nvidia_nim|gemini|mistral|github_models|zhipu|opencodex)/i;
  for (const file of coreFiles) {
    const source = readFileSync(file, "utf8");
    const match = source.match(forbidden);
    assert.equal(match, null, `core module ${file} contains vendor/provider identifier: ${match?.[0]}`);
  }
});

test("R034 T3: all shipped non-test .mjs comments satisfy D05 hygiene", () => {
  const files = listNonTestMjsFiles(SCRIPTS_DIR);
  const forbidden = /\bR0\d\d\b|\bH\d{2}\b|\b20\d\d-\d\d-\d\d\b|In measurement|field-tested|실측에서는/i;
  for (const file of files) {
    const comments = extractComments(readFileSync(file, "utf8"));
    const match = comments.match(forbidden);
    assert.equal(match, null, `comment hygiene violation in ${file}: ${match?.[0]}`);
  }
});

test("R034 T4: default adapter and operation registries satisfy contracts and reject invalid declarations", () => {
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
});

test("R034 T5: core parser and orchestrator run a synthetic adapter and operation without modifying core/", async () => {
  const temp = mkdtempSync(join(tmpdir(), "second-opinion-r034-synth-"));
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

test("R034 T6: backward-compatible named export surfaces are preserved with expected types", () => {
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

test("R034 T7: vendor-policy facade, adapter registry, and orchestrator dry-run match golden 0.9.30 argv fixtures", async () => {
  const temp = mkdtempSync(join(tmpdir(), "second-opinion-r034-t7-"));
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

test("R034 T13: direct run() rejects invalid mode values with exit 2 and zero spawns instead of falling back to full access", async () => {
  const temp = mkdtempSync(join(tmpdir(), "second-opinion-r034-t13-"));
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

test("R034 T14: sequential image-generate (--count >= 2) strips SECOND_OPINION_RECEIPT from every child env", async () => {
  const temp = mkdtempSync(join(tmpdir(), "second-opinion-r034-t14-"));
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
