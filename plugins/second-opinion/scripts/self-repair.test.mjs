import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import { executeCli, run } from "./dispatch.mjs";
import { dispatchGeneration, executeGenerationCli } from "./generation-dispatch.mjs";
import {
  FAILURE_ACTORS as HTTP_FAILURE_ACTORS,
  FAILURE_CLASSES as HTTP_FAILURE_CLASSES,
  FAILURE_CODES,
  GenerationDispatchError,
  MAX_HTTP_ERROR_BODY_TIMEOUT_MS,
  readBoundedErrorBody,
} from "./generation/errors.mjs";
import { FAILURE_ACTORS as PORTABLE_FAILURE_ACTORS, FAILURE_CLASSES as PORTABLE_FAILURE_CLASSES, MAX_FREE_STRING } from "./portable-receipt.mjs";
import { PORTABLE_UNCLASSIFIED_REMEDY } from "./core/constants.mjs";
import { redactSecrets, sanitizeDiagnosticText } from "./core/redact.mjs";
import { claimCatalogRefresh, createModelCatalogManager, modelCatalogLockPath } from "./core/model-catalog.mjs";
import { validateApiProviderSpec, validateCliAdapter } from "./adapters/contract.mjs";
import { decodeGrokBuffer, inspectGrokOutput } from "./adapters/grok.mjs";
import { DEFAULT_ADAPTER_REGISTRY } from "./adapters/registry.mjs";
import { DEFAULT_API_PROVIDER_REGISTRY } from "./adapters/api/registry.mjs";
import { PolicyError } from "./core/constants.mjs";
import { createOrchestrator } from "./core/orchestrator.mjs";

function makeTemp(prefix = "second-opinion-repair-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

function memoryWriter() {
  const chunks = [];
  return {
    stream: { write: (chunk) => chunks.push(String(chunk)) },
    value: () => chunks.join(""),
  };
}

function readJsonl(filePath) {
  return readFileSync(filePath, "utf8")
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function makeFakeSpawn(handler) {
  return (exe, argv, spawnOpts) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {};
    let stdinBuf = Buffer.alloc(0);
    child.stdin.on("data", (chunk) => {
      stdinBuf = Buffer.concat([stdinBuf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
    });
    const emitOutcome = () => {
      const outcome = handler({ exe, argv, spawnOpts, stdinBuf, child }) ?? {};
      if (outcome.manual) return;
      child.emit("spawn");
      if (outcome.error) {
        child.emit("error", outcome.error);
        return;
      }
      if (outcome.stderr !== undefined) child.stderr.write(outcome.stderr);
      child.stderr.end();
      if (outcome.stdout !== undefined) child.stdout.write(outcome.stdout);
      child.stdout.end();
      child.emit("close", outcome.exit ?? 0, outcome.signal ?? null);
    };
    child.stdin.on("end", emitOutcome);
    child.stdin.on("finish", () => {
      // app-server 모드 등 stdin을 즉시 닫지 않는 경로를 지원한다.
    });
    if (handler.immediate) {
      process.nextTick(() => {
        child.emit("spawn");
        handler({ exe, argv, spawnOpts, stdinBuf, child });
      });
    }
    return child;
  };
}

test("① HTTP 402 is billing_required/auth-failed/user/non-retryable with zero body leakage", async () => {
  const secret = "sk-billing-secret-402-xyz987";
  const body = JSON.stringify({ error: { message: `payment required for account ${secret}` } });
  const root = makeTemp();
  try {
    for (const [provider, envKey] of [["mistral", "MISTRAL_API_KEY"], ["gemini", "GEMINI_API_KEY"]]) {
      let calls = 0;
      const reqPath = join(root, `${provider}-req.json`);
      const resPath = join(root, `${provider}-res.json`);
      const rawPath = join(root, `${provider}-raw.jsonl`);
      const portPath = join(root, `${provider}-port.jsonl`);
      writeFileSync(reqPath, JSON.stringify({
        schema_version: 1,
        operation: "generate",
        provider,
        model: "fixture-model",
        user: "ping",
        max_retries: 5,
      }), "utf8");
      const stderr = memoryWriter();
      const exit = await executeGenerationCli(["--request-json", reqPath, "--response-json", resPath], {
        env: { [envKey]: secret, SECOND_OPINION_RECEIPT: rawPath, SECOND_OPINION_PORTABLE_RECEIPT: portPath },
        receiptConfigPath: join(root, "missing-config.json"),
        stderr: stderr.stream,
        sleep: async () => {},
        fetch: async () => {
          calls += 1;
          return new Response(body, { status: 402, headers: { "content-type": "application/json" } });
        },
      });
      assert.equal(exit, 4);
      assert.equal(calls, 1, `${provider} 402 must not retry`);
      const res = JSON.parse(readFileSync(resPath, "utf8"));
      assert.equal(res.error, "billing_required");
      assert.equal(res.failureClass, "auth-failed");
      assert.equal(res.failureActor, "user");
      assert.equal(res.statusCode, 402);
      assert.equal(res.attempts, 1);
      assert.match(res.remedy, /payment|subscription|billing/i);
      const rawRow = readJsonl(rawPath)[0];
      const portRow = readJsonl(portPath)[0];
      assert.equal(rawRow.failureClass, "auth-failed");
      assert.equal(rawRow.failureActor, "user");
      assert.equal(portRow.failureClass, "auth-failed");
      assert.equal(portRow.failureActor, "user");
      for (const surface of [res.message, res.remedy, stderr.value(), readFileSync(rawPath, "utf8"), readFileSync(portPath, "utf8")]) {
        assert.equal(surface.includes(secret), false, `${provider} 402 leaked secret`);
        assert.equal(surface.includes("payment required for account"), false, `${provider} 402 leaked raw body`);
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("②③ HTTP 429 billing exhaustion stops immediately (zhipu 1113 and generic balance text) while transient 429 still retries", async () => {
  const secret = "sk-zhipu-429-secret-1113-abcdef";
  const cases = [
    {
      label: "zhipu-1113",
      provider: "zhipu",
      envKey: "ZHIPU_API_KEY",
      body: JSON.stringify({ error: { code: "1113", message: `余额不足 ${secret}` } }),
      expectedAttempts: 1,
      expectedCode: "billing_required",
    },
    {
      label: "zhipu-1113-truncated-16k",
      provider: "zhipu",
      envKey: "ZHIPU_API_KEY",
      body: `{"error":{"code":"1113","pad":"${"a".repeat(20 * 1024)}","tail":"${secret}"}}`,
      expectedAttempts: 1,
      expectedCode: "billing_required",
    },
    {
      label: "openrouter-insufficient-balance",
      provider: "openrouter",
      envKey: "OPENROUTER_API_KEY",
      body: JSON.stringify({ error: { message: `Insufficient balance: top up ${secret}` } }),
      expectedAttempts: 1,
      expectedCode: "billing_required",
    },
    {
      label: "gemini-exceeded-current-quota",
      provider: "gemini",
      envKey: "GEMINI_API_KEY",
      body: JSON.stringify({ error: { status: "RESOURCE_EXHAUSTED", message: `You exceeded your current quota, please check your plan and billing details. ${secret}` } }),
      expectedAttempts: 3,
      expectedCode: "rate_limited",
    },
    {
      label: "transient-429-retries",
      provider: "openrouter",
      envKey: "OPENROUTER_API_KEY",
      body: JSON.stringify({ error: { message: `Rate limit exceeded, slow down ${secret}` } }),
      expectedAttempts: 3,
      expectedCode: "rate_limited",
    },
    {
      label: "gemini-transient-rpm-429-retries",
      provider: "gemini",
      envKey: "GEMINI_API_KEY",
      body: JSON.stringify({ error: { status: "RESOURCE_EXHAUSTED", message: `Quota exceeded for metric requests_per_minute ${secret}` } }),
      expectedAttempts: 3,
      expectedCode: "rate_limited",
    },
  ];
  for (const item of cases) {
    let calls = 0;
    let thrown;
    await assert.rejects(
      dispatchGeneration({
        schema_version: 1,
        operation: "generate",
        provider: item.provider,
        model: "fixture-model",
        user: "ping",
        max_retries: 2,
      }, {
        env: { [item.envKey]: secret },
        sleep: async () => {},
        stderr: memoryWriter().stream,
        fetch: async () => {
          calls += 1;
          return new Response(item.body, {
            status: 429,
            headers: { "content-type": "application/json", "retry-after": "1" },
          });
        },
      }),
      (error) => { thrown = error; return true; },
    );
    assert.equal(calls, item.expectedAttempts, `${item.label}: calls mismatch`);
    assert.equal(thrown.attempts, item.expectedAttempts, `${item.label}: attempts mismatch`);
    assert.equal(thrown.code, item.expectedCode, `${item.label}: code mismatch`);
    if (item.expectedCode === "billing_required") {
      assert.equal(thrown.failureClass, "auth-failed");
      assert.equal(thrown.failureActor, "user");
      assert.equal(thrown.retryable, false);
    } else {
      assert.equal(thrown.failureClass, "rate-limited");
      assert.equal(thrown.failureActor, "vendor");
      assert.equal(thrown.retryable, true);
    }
    assert.equal(thrown.message.includes(secret), false, `${item.label}: leaked secret in message`);
    assert.equal(thrown.remedy.includes(secret), false, `${item.label}: leaked secret in remedy`);
    assert.equal(thrown.remedy.includes("余额不足"), false, `${item.label}: leaked body text`);
  }

  // retryableFailure는 statusCode===429라도 retryable===false이면 즉시 중단해야 한다.
  let directCalls = 0;
  await assert.rejects(
    dispatchGeneration({
      schema_version: 1,
      operation: "generate",
      provider: "openrouter",
      model: "fixture-model",
      user: "ping",
      max_retries: 5,
    }, {
      env: { OPENROUTER_API_KEY: "fixture-key" },
      sleep: async () => {},
      stderr: memoryWriter().stream,
      openAiAdapter: async () => {
        directCalls += 1;
        throw new GenerationDispatchError("HTTP 429", {
          statusCode: 429,
          retryable: false,
          code: "rate_limited",
          failureClass: "rate-limited",
          failureActor: "vendor",
          remedy: "Stop immediately.",
        });
      },
    }),
    (error) => error.attempts === 1,
  );
  assert.equal(directCalls, 1);

  // readBoundedErrorBody가 상한(16 KiB)까지만 읽는지 확인한다.
  const hugeBody = new Response("x".repeat(40 * 1024), { status: 429 });
  const capped = await readBoundedErrorBody(hugeBody);
  assert.equal(Buffer.byteLength(capped, "utf8"), 16 * 1024);
  assert.equal(await readBoundedErrorBody({ ok: false, status: 429 }), "");
});

test("④ CLI 5-vendor diagnostics matrix populates stderr summary, raw receipt, and portable receipt", async () => {
  const root = makeTemp();
  const brief = join(root, "brief.txt");
  writeFileSync(brief, "diagnostic brief\n", "utf8");
  const missingConfig = join(root, "missing-config.json");
  try {
    const runCase = async (label, options, spawnHandler, extraEnv = {}, extraDeps = {}) => {
      const outPath = join(root, `${label}.out`);
      const errPath = join(root, `${label}.err`);
      const rawPath = join(root, `${label}-raw.jsonl`);
      const portPath = join(root, `${label}-port.jsonl`);
      const stderr = memoryWriter();
      const exit = await run({
        operation: "text",
        mode: "default",
        brief,
        cwd: root,
        out: outPath,
        err: errPath,
        inputs: [],
        timeout: 30,
        dryRun: false,
        isGitRepo: false,
        ...options,
      }, {
        env: { SECOND_OPINION_RECEIPT: rawPath, SECOND_OPINION_PORTABLE_RECEIPT: portPath, ...extraEnv },
        receiptConfigPath: missingConfig,
        stdout: memoryWriter().stream,
        stderr: stderr.stream,
        spawn: makeFakeSpawn(spawnHandler),
        ...extraDeps,
      });
      return {
        exit,
        stderr: stderr.value(),
        errPath,
        raw: readJsonl(rawPath)[0],
        portable: readJsonl(portPath)[0],
      };
    };

    // Codex input_too_large (stderrTail)
    const codexLarge = await runCase("codex-large", { vendor: "codex", model: "gpt-6.3-sol" }, () => ({
      exit: 1,
      stderr: "Error: input_too_large: input exceeds model limit\n",
    }));
    assert.equal(codexLarge.exit, 1);
    assert.equal(codexLarge.raw.failureClass, "bad-invocation");
    assert.equal(codexLarge.raw.failureActor, "caller");
    assert.match(codexLarge.raw.remedy, /input_too_large/);
    assert.equal(codexLarge.portable.failureClass, "bad-invocation");
    assert.equal(codexLarge.portable.failureActor, "caller");
    assert.match(codexLarge.stderr, /class=bad-invocation actor=caller remedy=.*input_too_large/);

    // Codex models_cache.json corruption (안내만 — 파일 자동 삭제/수정 없음)
    const fakeCodexHome = join(root, "codex-home");
    mkdirSync(fakeCodexHome, { recursive: true });
    const cacheFile = join(fakeCodexHome, "models_cache.json");
    writeFileSync(cacheFile, "{\"bad\":true}", "utf8");
    const codexCache = await runCase("codex-cache", { vendor: "codex", model: "gpt-6.3-sol" }, () => ({
      exit: 1,
      stderr: "failed to deserialize models_cache.json: missing field `supports_reasoning_summaries`\n",
    }), { CODEX_HOME: fakeCodexHome });
    assert.equal(codexCache.exit, 1);
    assert.equal(codexCache.raw.failureClass, "vendor-state-corrupt");
    assert.equal(codexCache.raw.failureActor, "dispatcher");
    assert.match(codexCache.raw.remedy, /models_cache\.json/);
    assert.match(codexCache.raw.remedy, /Move-Item/);
    assert.equal(readFileSync(cacheFile, "utf8"), "{\"bad\":true}", "A-plan must not modify vendor cache");

    // Codex app-server turnErrorMessage input_too_large
    const audioFile = join(root, "clip.wav");
    writeFileSync(audioFile, Buffer.alloc(64, 1));
    const appServerLarge = await runCase(
      "codex-app-large",
      { vendor: "codex", operation: "media-analyze", model: "astra", inputs: [audioFile] },
      () => ({ manual: true }),
      {},
      {
        modelCatalogs: { codex: [{ canonical: "gpt-6.3-astra", aliases: ["astra"], efforts: ["low"], inputModalities: ["text", "audio"] }] },
        spawn: () => {
          const child = new EventEmitter();
          child.stdin = new PassThrough();
          child.stdout = new PassThrough();
          child.stderr = new PassThrough();
          child.kill = () => {};
          process.nextTick(() => {
            child.emit("spawn");
            child.stdin.on("data", (chunk) => {
              for (const line of chunk.toString("utf8").split(/\r?\n/).filter(Boolean)) {
                const msg = JSON.parse(line);
                if (msg.id === 1) child.stdout.write(`${JSON.stringify({ id: 1, result: {} })}\n`);
                if (msg.id === 2) child.stdout.write(`${JSON.stringify({ id: 2, result: { thread: { id: "11111111-1111-4111-8111-111111111111" } } })}\n`);
                if (msg.id === 3) {
                  child.stdout.write(`${JSON.stringify({ id: 3, result: {} })}\n`);
                  child.stdout.write(`${JSON.stringify({ method: "turn/completed", params: { turn: { status: "failed", error: { message: "input_too_large" } } } })}\n`);
                  child.stdout.end();
                  child.stderr.end();
                  child.emit("close", 1, null);
                }
              }
            });
          });
          return child;
        },
      },
    );
    assert.equal(appServerLarge.exit, 1);
    assert.equal(appServerLarge.raw.failureClass, "bad-invocation");
    assert.equal(appServerLarge.raw.failureActor, "caller");

    // AGY RESOURCE_EXHAUSTED / 429 (reset 시간 포함)
    const agyRate = await runCase("agy-429", { vendor: "agy", model: "gemini-4-hydrogen-high" }, () => ({
      exit: 3,
      stderr: "Error 429 RESOURCE_EXHAUSTED: quota exceeded, resets in 4h 12m\n",
    }));
    assert.equal(agyRate.exit, 3);
    assert.equal(agyRate.raw.failureClass, "rate-limited");
    assert.equal(agyRate.raw.failureActor, "vendor");
    assert.match(agyRate.raw.remedy, /4h 12m/);
    assert.match(agyRate.raw.remedy, /no automatic switching/i);

    // AGY H28 vendorDenial (exit=4 유지 + auth-failed/caller)
    const agyDenial = await runCase("agy-denial", { vendor: "agy", model: "gemini-4-hydrogen-high", mode: "review" }, () => ({
      exit: 4,
      stderr: 'a tool required the "read_file" permission that headless mode cannot prompt for\n',
    }));
    assert.equal(agyDenial.exit, 4);
    assert.deepEqual(agyDenial.raw.vendorDenial, { tool: "read_file", source: "agy-stderr" });
    assert.equal(agyDenial.raw.failureClass, "auth-failed");
    assert.equal(agyDenial.raw.failureActor, "caller");
    assert.equal(agyDenial.portable.failureClass, "auth-failed");
    assert.equal(agyDenial.portable.failureActor, "caller");

    // Devin Upgrade to Pro (exit=1 유지)
    const devinPro = await runCase("devin-pro", { vendor: "devin", model: "swe-2-max" }, () => ({
      exit: 1,
      stderr: "Error: Upgrade to Pro to use this model\n",
    }));
    assert.equal(devinPro.exit, 1);
    assert.equal(devinPro.raw.failureClass, "auth-failed");
    assert.equal(devinPro.raw.failureActor, "user");
    assert.match(devinPro.raw.remedy, /Pro/);

    // Grok HTTP 403 spending-limit in UTF-16BE JSON envelope failing schema -> exit=4
    const grokJson = JSON.stringify({ text: "HTTP 403 personal-team-blocked:spending-limit" });
    const utf16Be = Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(grokJson, "utf16le").swap16()]);
    const grokSpend = await runCase("grok-spend", { vendor: "grok", model: "grok-4" }, () => ({
      exit: 0,
      stdout: utf16Be,
    }));
    assert.equal(grokSpend.exit, 4);
    assert.equal(grokSpend.raw.failureClass, "auth-failed");
    assert.equal(grokSpend.raw.failureActor, "user");
    assert.match(grokSpend.raw.remedy, /spending-limit/);
    assert.equal(grokSpend.portable.failureClass, "auth-failed");
    assert.equal(grokSpend.portable.failureActor, "user");

    // Grok > 1 MiB JSON output은 본문 검사를 건너뛰고 미분류로 둔다(절단 본문 미출력).
    const bigPad = "a".repeat(1024 * 1024 + 128);
    const grokBig = await runCase("grok-big", { vendor: "grok", model: "grok-4" }, () => ({
      exit: 1,
      stdout: `personal-team-blocked:spending-limit ${bigPad}`,
    }));
    assert.equal(grokBig.exit, 1);
    assert.equal(grokBig.raw.failureClass, "unclassified");
    assert.equal(grokBig.raw.failureActor, "caller");
    assert.equal(grokBig.raw.remedy.includes("spending-limit"), false);

    // Claude H27 exit=7 (different) & vendor-reported-error (exit=4)
    const claudeH27 = await runCase("claude-h27", { vendor: "claude", model: "sonnet", effort: "low" }, () => ({
      exit: 0,
      stdout: `${JSON.stringify({ type: "system", subtype: "init", permissionMode: "default" })}\n${JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "ok",
        modelUsage: { sonnet: { inputTokens: 1, outputTokens: 1, contextWindow: 1000 } },
        usage: { input_tokens: 1, output_tokens: 1 },
        total_cost_usd: 0.01,
      })}\n`,
    }));
    assert.equal(claudeH27.exit, 7);
    assert.equal(claudeH27.raw.failureClass, "auth-failed");
    assert.equal(claudeH27.raw.failureActor, "user");
    assert.match(claudeH27.raw.remedy, /disableBypassPermissionsMode/);

    const claudeErr = await runCase("claude-err", { vendor: "claude", model: "sonnet", effort: "low" }, () => ({
      exit: 0,
      stdout: `${JSON.stringify({ type: "system", subtype: "init", permissionMode: "bypassPermissions" })}\n${JSON.stringify({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        result: "boom",
      })}\n`,
    }));
    assert.equal(claudeErr.exit, 4);
    assert.equal(claudeErr.raw.failureClass, "vendor-error");
    assert.equal(claudeErr.raw.failureActor, "vendor");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("⑤⑥⑦ dedicated exits, unclassified portable path safety, pre-spawn exit=2/3, and redaction/truncation", async () => {
  const root = makeTemp();
  const brief = join(root, "brief.txt");
  writeFileSync(brief, "brief text\n", "utf8");
  const missingConfig = join(root, "missing-config.json");
  try {
    // ⑤ Missing --expect-output token -> exit=4, invalid-response/vendor naming token
    const tokenRaw = join(root, "tok-raw.jsonl");
    const tokenPort = join(root, "tok-port.jsonl");
    const tokErr = memoryWriter();
    const tokExit = await run({
      vendor: "codex",
      operation: "text",
      mode: "default",
      model: "gpt-6.3-sol",
      brief,
      cwd: root,
      out: join(root, "tok.out"),
      err: join(root, "tok.err"),
      inputs: [],
      expectOutputs: ["ALPHA_MARKER"],
      timeout: 30,
      dryRun: false,
      isGitRepo: false,
    }, {
      env: { SECOND_OPINION_RECEIPT: tokenRaw, SECOND_OPINION_PORTABLE_RECEIPT: tokenPort },
      receiptConfigPath: missingConfig,
      stdout: memoryWriter().stream,
      stderr: tokErr.stream,
      spawn: makeFakeSpawn(() => ({ exit: 0, stdout: "no marker here\n" })),
    });
    assert.equal(tokExit, 4);
    assert.equal(readJsonl(tokenRaw)[0].failureClass, "invalid-response");
    assert.equal(readJsonl(tokenRaw)[0].failureActor, "vendor");
    assert.match(readJsonl(tokenRaw)[0].remedy, /ALPHA_MARKER/);
    assert.equal(readJsonl(tokenPort)[0].failureClass, "invalid-response");

    // ⑤ Timeout exit=124 -> exit:"timeout", no-output-timeout/caller
    const toRaw = join(root, "to-raw.jsonl");
    const toPort = join(root, "to-port.jsonl");
    const toExit = await run({
      vendor: "codex",
      operation: "text",
      mode: "default",
      model: "gpt-6.3-sol",
      brief,
      cwd: root,
      out: join(root, "to.out"),
      err: join(root, "to.err"),
      inputs: [],
      timeout: 0.05,
      killGraceMs: 10,
      reapMs: 10,
      dryRun: false,
      isGitRepo: false,
    }, {
      env: { SECOND_OPINION_RECEIPT: toRaw, SECOND_OPINION_PORTABLE_RECEIPT: toPort },
      receiptConfigPath: missingConfig,
      stdout: memoryWriter().stream,
      stderr: memoryWriter().stream,
      spawn: makeFakeSpawn(() => ({ manual: true })),
    });
    assert.equal(toExit, 124);
    assert.equal(readJsonl(toRaw)[0].exit, "timeout");
    assert.equal(readJsonl(toRaw)[0].failureClass, "no-output-timeout");
    assert.equal(readJsonl(toRaw)[0].failureActor, "caller");
    assert.equal(readJsonl(toPort)[0].exit, "timeout");
    assert.equal(readJsonl(toPort)[0].failureClass, "no-output-timeout");

    // ⑤ Pre-spawn exit=2 invalid mode & exit=3 unreadable brief
    const preRaw = join(root, "pre-raw.jsonl");
    const prePort = join(root, "pre-port.jsonl");
    const invalidExit = await run({
      vendor: "claude",
      operation: "text",
      mode: "bogus",
      model: "sonnet",
      effort: "low",
      brief,
      cwd: root,
      out: join(root, "pre.out"),
      err: join(root, "pre.err"),
      inputs: [],
      dryRun: false,
    }, {
      env: { SECOND_OPINION_RECEIPT: preRaw, SECOND_OPINION_PORTABLE_RECEIPT: prePort },
      receiptConfigPath: missingConfig,
      stdout: memoryWriter().stream,
      stderr: memoryWriter().stream,
      spawn: () => assert.fail("must not spawn"),
    });
    assert.equal(invalidExit, 2);
    assert.equal(readJsonl(preRaw)[0].failureClass, "bad-invocation");
    assert.equal(readJsonl(preRaw)[0].failureActor, "caller");
    assert.equal(readJsonl(prePort)[0].failureClass, "bad-invocation");

    const missingBriefExit = await run({
      vendor: "codex",
      operation: "text",
      mode: "default",
      model: "gpt-6.3-sol",
      brief: join(root, "does-not-exist.txt"),
      cwd: root,
      out: join(root, "mb.out"),
      err: join(root, "mb.err"),
      inputs: [],
      dryRun: false,
      isGitRepo: false,
    }, {
      env: { SECOND_OPINION_RECEIPT: preRaw, SECOND_OPINION_PORTABLE_RECEIPT: prePort },
      receiptConfigPath: missingConfig,
      stdout: memoryWriter().stream,
      stderr: memoryWriter().stream,
      spawn: () => assert.fail("must not spawn"),
    });
    assert.equal(missingBriefExit, 3);
    assert.equal(readJsonl(preRaw)[1].failureClass, "bad-invocation");
    assert.equal(readJsonl(prePort)[1].remedy.includes("does-not-exist.txt"), false);

    // ⑤ exit=0 dry-run keeps 3 fields null
    const okRaw = join(root, "ok-raw.jsonl");
    const okPort = join(root, "ok-port.jsonl");
    const dryExit = await run({
      vendor: "codex",
      operation: "text",
      mode: "default",
      model: "gpt-6.3-sol",
      brief,
      cwd: root,
      inputs: [],
      dryRun: true,
      isGitRepo: false,
    }, {
      env: { SECOND_OPINION_RECEIPT: okRaw, SECOND_OPINION_PORTABLE_RECEIPT: okPort },
      receiptConfigPath: missingConfig,
      stdout: memoryWriter().stream,
      stderr: memoryWriter().stream,
    });
    assert.equal(dryExit, 0);
    for (const row of [readJsonl(okRaw)[0], readJsonl(okPort)[0]]) {
      assert.equal(row.failureClass, null);
      assert.equal(row.failureActor, null);
      assert.equal(row.remedy, null);
    }

    // ⑥ Unclassified with --err and without --err: portable never exposes local path
    const uncErrPath = join(root, "local-secret-folder", "vendor.err");
    mkdirSync(join(root, "local-secret-folder"), { recursive: true });
    const uncRaw = join(root, "unc-raw.jsonl");
    const uncPort = join(root, "unc-port.jsonl");
    const uncStderr = memoryWriter();
    const uncExit = await run({
      vendor: "codex",
      operation: "text",
      mode: "default",
      model: "gpt-6.3-sol",
      brief,
      cwd: root,
      out: join(root, "unc.out"),
      err: uncErrPath,
      inputs: [],
      timeout: 30,
      dryRun: false,
      isGitRepo: false,
    }, {
      env: { SECOND_OPINION_RECEIPT: uncRaw, SECOND_OPINION_PORTABLE_RECEIPT: uncPort },
      receiptConfigPath: missingConfig,
      stdout: memoryWriter().stream,
      stderr: uncStderr.stream,
      spawn: makeFakeSpawn(() => ({ exit: 9, stderr: "opaque unknown error\n" })),
    });
    assert.equal(uncExit, 9);
    assert.equal(readJsonl(uncRaw)[0].failureClass, "unclassified");
    assert.equal(readJsonl(uncRaw)[0].failureActor, "caller");
    assert.ok(readJsonl(uncRaw)[0].remedy.includes(uncErrPath));
    assert.ok(uncStderr.value().includes(uncErrPath));
    assert.equal(readJsonl(uncPort)[0].remedy, "Inspect the configured --err file or process stderr; no diagnosis was inferred.");
    assert.equal(readJsonl(uncPort)[0].remedy.includes(uncErrPath), false);

    const noErrExit = await run({
      vendor: "codex",
      operation: "text",
      mode: "default",
      model: "gpt-6.3-sol",
      brief,
      cwd: root,
      out: join(root, "noerr.out"),
      inputs: [],
      timeout: 30,
      dryRun: false,
      isGitRepo: false,
    }, {
      env: { SECOND_OPINION_RECEIPT: uncRaw, SECOND_OPINION_PORTABLE_RECEIPT: uncPort },
      receiptConfigPath: missingConfig,
      stdout: memoryWriter().stream,
      stderr: uncStderr.stream,
      spawn: makeFakeSpawn(() => ({ exit: 9 })),
    });
    assert.equal(noErrExit, 9);
    assert.match(readJsonl(uncRaw)[1].remedy, /No --err file was specified/);
    assert.equal(readJsonl(uncPort)[1].remedy, "Inspect the configured --err file or process stderr; no diagnosis was inferred.");

    // ⑦ redactSecrets + sanitizeDiagnosticText: 공백·겹침 키 가림, 제어문자 치환, 1024자 절단 선행 가림
    const keyLong = "SYNTHETIC ALPHA BETA KEY";
    const keyInner = "ALPHA BETA";
    const boundarySecret = "BOUNDARY_SECRET_123456";
    const sample = `err\x00\n\t ${keyLong.replace(" ", "  \t ")} ${"x".repeat(1010)}${boundarySecret}tail`;
    const cleaned = sanitizeDiagnosticText(sample, [keyLong, keyInner, boundarySecret], MAX_FREE_STRING);
    assert.ok(cleaned.length <= MAX_FREE_STRING);
    assert.equal(/[\x00-\x1f\x7f]/.test(cleaned), false);
    assert.equal(cleaned.includes("SYNTHETIC"), false);
    assert.equal(cleaned.includes("ALPHA"), false);
    assert.equal(cleaned.includes("BOUNDARY"), false);
    assert.match(redactSecrets("a\tb  c", ["a b c"]), /^\[REDACTED\]$/);
    // 1024자 경계에 걸친 비밀값은 가림이 절단보다 먼저 실행되므로 앞부분 조각이 남지 않는다.
    const edgeSample = `${"z".repeat(1018)}${boundarySecret}`;
    const edgeCleaned = sanitizeDiagnosticText(edgeSample, [boundarySecret], MAX_FREE_STRING);
    assert.equal(edgeCleaned.includes("BOUNDA"), false);
    assert.ok(edgeCleaned.endsWith("[REDACTED]".slice(0, MAX_FREE_STRING - 1018)));

    // ⑦ Contract checks: diagnostics / classifyHttpError rejection on non-function
    assert.throws(() => validateCliAdapter({
      ...DEFAULT_ADAPTER_REGISTRY.get("codex"),
      diagnostics: { classifyFailure: "not-a-fn" },
    }), TypeError);
    assert.throws(() => validateApiProviderSpec({
      ...DEFAULT_API_PROVIDER_REGISTRY.get("zhipu"),
      classifyHttpError: "not-a-fn",
    }), TypeError);

    // Closed vocabularies remain intact (HTTP 13/4, portable 22/4, billing_required in FAILURE_CODES)
    assert.equal(HTTP_FAILURE_CLASSES.size, 13);
    assert.equal(HTTP_FAILURE_ACTORS.size, 4);
    assert.equal(PORTABLE_FAILURE_CLASSES.size, 22);
    assert.equal(PORTABLE_FAILURE_ACTORS.size, 4);
    assert.ok(FAILURE_CODES.has("billing_required"));

    // executeCli --dry-run remains clean with null failure fields
    const cliOut = memoryWriter();
    const cliExit = await executeCli(["--vendor", "codex", "--model", "gpt-6.3-sol", "--brief", brief, "--cwd", root, "--dry-run"], {
      env: { SECOND_OPINION_RECEIPT: okRaw, SECOND_OPINION_PORTABLE_RECEIPT: okPort },
      receiptConfigPath: missingConfig,
      stdout: cliOut.stream,
      stderr: memoryWriter().stream,
    });
    assert.equal(cliExit, 0);
    assert.equal(readJsonl(okRaw).at(-1).failureClass, null);
    assert.equal(readJsonl(okPort).at(-1).failureClass, null);

    // PolicyError channel_mixing / not_executable / executable_not_found -> exit=2 executable-not-found/user
    for (const classification of ["channel_mixing", "not_executable", "executable_not_found"]) {
      const peRaw = join(root, `pe-${classification}-raw.jsonl`);
      const pePort = join(root, `pe-${classification}-port.jsonl`);
      const orch = createOrchestrator({
        resolveExecutableForRun: () => {
          throw new PolicyError(classification, `${classification}: missing canonical executable`);
        },
      });
      const peExit = await orch.run({
        vendor: "codex",
        operation: "text",
        mode: "default",
        model: "gpt-6.3-sol",
        brief,
        cwd: root,
        out: join(root, `pe-${classification}.out`),
        err: join(root, `pe-${classification}.err`),
        inputs: [],
        timeout: 30,
        dryRun: false,
        isGitRepo: false,
      }, {
        env: { SECOND_OPINION_RECEIPT: peRaw, SECOND_OPINION_PORTABLE_RECEIPT: pePort },
        receiptConfigPath: missingConfig,
        stdout: memoryWriter().stream,
        stderr: memoryWriter().stream,
      });
      assert.equal(peExit, 2, `${classification} must exit 2`);
      assert.equal(readJsonl(peRaw)[0].failureClass, "executable-not-found");
      assert.equal(readJsonl(peRaw)[0].failureActor, "user");
      assert.equal(readJsonl(pePort)[0].failureClass, "executable-not-found");
      assert.equal(readJsonl(pePort)[0].failureActor, "user");
    }

    // ⑤ exit=5 (worktree changed) -> unclassified/vendor & exit=6 (worktree failed) -> unclassified/dispatcher
    const wtRepo5 = join(root, "wt-repo-5");
    mkdirSync(wtRepo5, { recursive: true });
    const git5 = (...args) => spawnSync("git", args, { cwd: wtRepo5, encoding: "utf8" });
    assert.equal(git5("init", "-q").status, 0);
    writeFileSync(join(wtRepo5, "base.txt"), "base\n", "utf8");
    assert.equal(git5("add", "base.txt").status, 0);
    assert.equal(git5("-c", "user.name=Test", "-c", "user.email=t@example.com", "commit", "-qm", "init").status, 0);
    const wtRaw5 = join(root, "wt5-raw.jsonl");
    const wtPort5 = join(root, "wt5-port.jsonl");
    const wtExit5 = await run({
      vendor: "codex",
      operation: "text",
      mode: "review",
      model: "gpt-6.3-sol",
      brief,
      cwd: wtRepo5,
      out: join(root, "wt5.out"),
      err: join(root, "wt5.err"),
      inputs: [],
      timeout: 30,
      dryRun: false,
    }, {
      env: { SECOND_OPINION_RECEIPT: wtRaw5, SECOND_OPINION_PORTABLE_RECEIPT: wtPort5 },
      receiptConfigPath: missingConfig,
      stdout: memoryWriter().stream,
      stderr: memoryWriter().stream,
      spawn: makeFakeSpawn(() => {
        writeFileSync(join(wtRepo5, "added.txt"), "new\n", "utf8");
        return { exit: 0, stdout: "review ok\n" };
      }),
    });
    assert.equal(wtExit5, 5);
    assert.equal(readJsonl(wtRaw5)[0].failureClass, "unclassified");
    assert.equal(readJsonl(wtRaw5)[0].failureActor, "vendor");
    assert.equal(readJsonl(wtPort5)[0].failureClass, "unclassified");
    assert.equal(readJsonl(wtPort5)[0].failureActor, "vendor");

    const wtRepo6 = join(root, "wt-repo-6");
    mkdirSync(wtRepo6, { recursive: true });
    const git6 = (...args) => spawnSync("git", args, { cwd: wtRepo6, encoding: "utf8" });
    assert.equal(git6("init", "-q").status, 0);
    writeFileSync(join(wtRepo6, "base.txt"), "base\n", "utf8");
    assert.equal(git6("add", "base.txt").status, 0);
    assert.equal(git6("-c", "user.name=Test", "-c", "user.email=t@example.com", "commit", "-qm", "init").status, 0);
    const wtRaw6 = join(root, "wt6-raw.jsonl");
    const wtPort6 = join(root, "wt6-port.jsonl");
    const wtExit6 = await run({
      vendor: "codex",
      operation: "text",
      mode: "review",
      model: "gpt-6.3-sol",
      brief,
      cwd: wtRepo6,
      out: join(root, "wt6.out"),
      err: join(root, "wt6.err"),
      inputs: [],
      timeout: 30,
      dryRun: false,
    }, {
      env: { SECOND_OPINION_RECEIPT: wtRaw6, SECOND_OPINION_PORTABLE_RECEIPT: wtPort6 },
      receiptConfigPath: missingConfig,
      stdout: memoryWriter().stream,
      stderr: memoryWriter().stream,
      spawn: makeFakeSpawn(() => {
        renameSync(join(wtRepo6, ".git", "HEAD"), join(wtRepo6, ".git", "HEAD.broken"));
        return { exit: 0, stdout: "review ok\n" };
      }),
    });
    assert.equal(wtExit6, 6);
    assert.equal(readJsonl(wtRaw6)[0].failureClass, "unclassified");
    assert.equal(readJsonl(wtRaw6)[0].failureActor, "dispatcher");
    assert.equal(readJsonl(wtPort6)[0].failureClass, "unclassified");
    assert.equal(readJsonl(wtPort6)[0].failureActor, "dispatcher");

    // Check via executeChildInvocation spawn error ENOENT (exit=3, executable-not-found/user)
    const enoentRaw = join(root, "enoent-raw.jsonl");
    const enoentPort = join(root, "enoent-port.jsonl");
    const enoentExit = await run({
      vendor: "codex",
      operation: "text",
      mode: "default",
      model: "gpt-6.3-sol",
      brief,
      cwd: root,
      out: join(root, "enoent.out"),
      err: join(root, "enoent.err"),
      inputs: [],
      timeout: 30,
      dryRun: false,
      isGitRepo: false,
    }, {
      env: { SECOND_OPINION_RECEIPT: enoentRaw, SECOND_OPINION_PORTABLE_RECEIPT: enoentPort },
      receiptConfigPath: missingConfig,
      stdout: memoryWriter().stream,
      stderr: memoryWriter().stream,
      spawn: () => { throw Object.assign(new Error("missing"), { code: "ENOENT" }); },
    });
    assert.equal(enoentExit, 3);
    assert.equal(readJsonl(enoentRaw)[0].failureClass, "executable-not-found");
    assert.equal(readJsonl(enoentRaw)[0].failureActor, "user");
    assert.equal(readJsonl(enoentPort)[0].failureClass, "executable-not-found");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("⑧ Grok UTF-16BE BOM decodes cleanly (including surrogate pairs) and odd/truncated buffers fail closed", () => {
  const payload = JSON.stringify({
    text: "안녕 😀 ok",
    modelUsage: { "grok-4": { input_tokens: 4, output_tokens: 2 } },
    usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 },
  });
  const utf16Be = Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(payload, "utf16le").swap16()]);
  const parsedBe = inspectGrokOutput({ model: "grok-4" }, { data: utf16Be, tooLarge: false });
  assert.equal(parsedBe.valid, true);
  assert.equal(parsedBe.status, "ok");
  assert.equal(parsedBe.authorText, "안녕 😀 ok");

  const utf16Le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(payload, "utf16le")]);
  const parsedLe = inspectGrokOutput({ model: "grok-4" }, { data: utf16Le, tooLarge: false });
  assert.equal(parsedLe.valid, true);
  assert.equal(parsedLe.authorText, "안녕 😀 ok");

  const oddBe = Buffer.from([0xfe, 0xff, 0x00, 0x7b, 0x00]);
  const resOdd = inspectGrokOutput({ model: "grok-4" }, { data: oddBe, tooLarge: false });
  assert.equal(resOdd.valid, false);
  assert.equal(resOdd.status, "invalid-json");

  const emptyBom = Buffer.from([0xfe, 0xff]);
  const resEmpty = inspectGrokOutput({ model: "grok-4" }, { data: emptyBom, tooLarge: false });
  assert.equal(resEmpty.valid, false);
  assert.equal(resEmpty.status, "invalid-json");

  assert.equal(decodeGrokBuffer(Buffer.from([0xfe])).ok, true);
});

test("⑨ model-catalog.mjs corrupt cache backup (.bak-*) and orphan lock takeover succeed across 25 iterations with 0 inference calls", () => {
  const iterations = 25;
  let failures = 0;
  for (let i = 0; i < iterations; i += 1) {
    const dir = makeTemp("second-opinion-catalog-rep-");
    try {
      const cachePath = join(dir, "model-catalog-v1.json");
      const now = 1_750_000_000_000 + (i * 10_000);
      const corruptShape = i % 3;
      const corruptContent = corruptShape === 0
        ? "{broken-json"
        : corruptShape === 1
          ? JSON.stringify({ schemaVersion: 99, checkedAt: now, degraded: false, vendors: {} })
          : JSON.stringify({ schemaVersion: 1, checkedAt: "not-a-number", degraded: false, vendors: {} });
      writeFileSync(cachePath, corruptContent, "utf8");

      const manager = createModelCatalogManager({
        catalogVendors: ["fixture"],
        localCatalogVendors: [],
        liveCatalogs: () => ({ fixture: { available: true, models: [{ canonical: "m-1", aliases: ["m-1"], efforts: [] }] } }),
      });

      const refreshed = manager.unifiedCatalogForCall({ cachePath, now: () => now }, true);
      if (!refreshed?.catalogs?.fixture?.available) failures += 1;

      const bakFiles = readdirSync(dir).filter((name) => name.startsWith("model-catalog-v1.json.bak-"));
      assert.equal(bakFiles.length, 1, `iteration ${i}: expected exactly 1 .bak-* file`);
      assert.equal(readFileSync(join(dir, bakFiles[0]), "utf8"), corruptContent);
      assert.equal(JSON.parse(readFileSync(cachePath, "utf8")).schemaVersion, 1);

      // 정상·TTL 만료 갱신은 .bak-*를 만들지 않아야 한다.
      manager.refreshModelCatalogs({ cachePath, now: () => now + (25 * 60 * 60 * 1000) });
      const bakAfterRefresh = readdirSync(dir).filter((name) => name.startsWith("model-catalog-v1.json.bak-"));
      assert.equal(bakAfterRefresh.length, 1, `iteration ${i}: normal/expired refresh must not add backups`);

      // 고아 lock (10분 초과) 및 고아 takeover (1분 초과) 인수 확인
      const lockPath = modelCatalogLockPath({ cachePath });
      const takeoverPath = `${lockPath}.takeover`;
      mkdirSync(lockPath, { recursive: true });
      mkdirSync(takeoverPath, { recursive: true });
      const oldLockTime = new Date(Date.now() - (11 * 60 * 1000));
      const oldTakeoverTime = new Date(Date.now() - (2 * 60 * 1000));
      utimesSync(lockPath, oldLockTime, oldLockTime);
      utimesSync(takeoverPath, oldTakeoverTime, oldTakeoverTime);
      assert.equal(claimCatalogRefresh(lockPath), true, `iteration ${i}: orphan lock takeover failed`);
      rmSync(lockPath, { recursive: true, force: true });
    } catch (error) {
      failures += 1;
      throw error;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  assert.equal(failures, 0, `expected 0/${iterations} failures`);
});

test("⑩ F1: stalled HTTP error body streams and text() fallbacks terminate within deadline without leaking timers", async () => {
  // 1) read()와 cancel()이 모두 영구 정체되는 ReadableStream — 짧은 timeoutMs 안에 "" 반환 및 cancel() 호출
  let stalledCancelCalls = 0;
  const stalledStreamResp = {
    ok: false,
    status: 429,
    body: {
      getReader() {
        return {
          read: () => new Promise(() => {}),
          cancel: () => {
            stalledCancelCalls += 1;
            return new Promise(() => {});
          },
        };
      },
    },
  };
  const startedStream = Date.now();
  const streamResult = await readBoundedErrorBody(stalledStreamResp, 16 * 1024, { timeoutMs: 40 });
  assert.equal(streamResult, "");
  assert.equal(stalledCancelCalls, 1);
  assert.ok(Date.now() - startedStream < 500, "stalled reader.read() must not hang");

  // 2) body: null 이고 text()가 영구 정체되는 폴백 — 짧은 timeoutMs 안에 "" 반환
  const stalledTextResp = {
    ok: false,
    status: 500,
    body: null,
    text: () => new Promise(() => {}),
  };
  const startedText = Date.now();
  const textResult = await readBoundedErrorBody(stalledTextResp, 16 * 1024, { timeoutMs: 40 });
  assert.equal(textResult, "");
  assert.ok(Date.now() - startedText < 500, "stalled response.text() must not hang");

  // 3) timeoutMs 생략 시 기본 5000ms 상한이 설정되고 정상 종료/타임아웃 모두 clearTimeout 된다.
  const scheduled = [];
  const cleared = [];
  let nextId = 1;
  const spySetTimeout = (fn, ms) => {
    const id = nextId++;
    scheduled.push({ id, ms, fn });
    return id;
  };
  const spyClearTimeout = (id) => { cleared.push(id); };
  const okRead = await readBoundedErrorBody(new Response("ok", { status: 429 }), 16 * 1024, {
    setTimeout: spySetTimeout,
    clearTimeout: spyClearTimeout,
  });
  assert.equal(okRead, "ok");
  assert.deepEqual(scheduled.map((entry) => entry.ms), [MAX_HTTP_ERROR_BODY_TIMEOUT_MS]);
  assert.deepEqual(cleared, [scheduled[0].id]);

  // 4) timeoutMs === 0이면 타이머 없이 즉시 "" 반환 + cancel() best-effort 호출
  let zeroReadCalled = false;
  let zeroCancelCalled = false;
  let zeroTimerCalled = false;
  const zeroResult = await readBoundedErrorBody({
    body: {
      getReader: () => ({
        read: () => { zeroReadCalled = true; return new Promise(() => {}); },
        cancel: () => { zeroCancelCalled = true; return new Promise(() => {}); },
      }),
    },
  }, 16 * 1024, {
    timeoutMs: 0,
    setTimeout: () => { zeroTimerCalled = true; return 1; },
    clearTimeout: () => {},
  });
  assert.equal(zeroResult, "");
  assert.equal(zeroReadCalled, false);
  assert.equal(zeroCancelCalled, true);
  assert.equal(zeroTimerCalled, false);

  // 5) openai.mjs·gemini.mjs 실제 경로: HTTP 429 정체 스트림 + HTTP 500 정체 text() 폴백
  for (const [provider, envKey, status, expectedCode, expectedClass] of [
    ["openrouter", "OPENROUTER_API_KEY", 429, "rate_limited", "rate-limited"],
    ["gemini", "GEMINI_API_KEY", 429, "rate_limited", "rate-limited"],
    ["openrouter", "OPENROUTER_API_KEY", 500, "vendor_error", "vendor-error"],
    ["gemini", "GEMINI_API_KEY", 500, "vendor_error", "vendor-error"],
  ]) {
    let cancelCalls = 0;
    const isStream = status === 429;
    const started = Date.now();
    let thrown;
    await assert.rejects(
      dispatchGeneration({
        schema_version: 1,
        operation: "generate",
        provider,
        model: "fixture-model",
        user: "ping",
        silence_timeout_seconds: 1,
        max_retries: 0,
        ...(isStream ? {} : { timeout_seconds: 10 }),
      }, {
        env: { [envKey]: "fixture-secret-key" },
        sleep: async () => {},
        stderr: memoryWriter().stream,
        fetch: async () => (isStream
          ? {
            ok: false,
            status,
            headers: new Headers(),
            body: {
              getReader: () => ({
                read: () => new Promise(() => {}),
                cancel: () => {
                  cancelCalls += 1;
                  return new Promise(() => {});
                },
              }),
            },
          }
          : {
            ok: false,
            status,
            headers: new Headers(),
            body: null,
            text: () => new Promise(() => {}),
          }),
      }),
      (error) => { thrown = error; return true; },
    );
    assert.equal(thrown.statusCode, status, `${provider} ${status}: status mismatch`);
    assert.equal(thrown.code, expectedCode, `${provider} ${status}: code mismatch`);
    assert.equal(thrown.failureClass, expectedClass, `${provider} ${status}: class mismatch`);
    assert.equal(thrown.failureActor, "vendor", `${provider} ${status}: actor mismatch`);
    if (isStream) assert.equal(cancelCalls, 1, `${provider} ${status}: cancel must be called`);
    assert.ok(Date.now() - started < 2500, `${provider} ${status}: must return promptly`);
  }

  // 6) timeout_seconds 생략 + 기본 silence_timeout_seconds(600s)에서도 5000ms 상한과 clearTimeout 누수 0건을 확인
  for (const [provider, envKey] of [["openrouter", "OPENROUTER_API_KEY"], ["gemini", "GEMINI_API_KEY"]]) {
    const timers = [];
    const clearedIds = [];
    let handleSeq = 1;
    let cancelCalls = 0;
    let thrown;
    await assert.rejects(
      dispatchGeneration({
        schema_version: 1,
        operation: "generate",
        provider,
        model: "fixture-model",
        user: "ping",
        max_retries: 0,
      }, {
        env: { [envKey]: "fixture-secret-key" },
        sleep: async () => {},
        stderr: memoryWriter().stream,
        setTimeout: (fn, ms) => {
          const id = handleSeq++;
          timers.push({ id, ms });
          if (ms === MAX_HTTP_ERROR_BODY_TIMEOUT_MS) queueMicrotask(fn);
          return id;
        },
        clearTimeout: (id) => { clearedIds.push(id); },
        fetch: async () => ({
          ok: false,
          status: 429,
          headers: new Headers(),
          body: {
            getReader: () => ({
              read: () => new Promise(() => {}),
              cancel: () => {
                cancelCalls += 1;
                return new Promise(() => {});
              },
            }),
          },
        }),
      }),
      (error) => { thrown = error; return true; },
    );
    assert.equal(thrown.code, "rate_limited");
    assert.equal(cancelCalls, 1);
    assert.ok(timers.some((t) => t.ms === MAX_HTTP_ERROR_BODY_TIMEOUT_MS), `${provider}: expected 5000ms error body cap`);
    assert.deepEqual(
      timers.map((t) => t.id).sort((a, b) => a - b),
      clearedIds.sort((a, b) => a - b),
      `${provider}: every scheduled timer must be cleared`,
    );
  }
});

test("⑪ F2: sequential image-generate (--count 2) preserves failure diagnosis, masks temp err paths, and classifies missing --expect-output", async () => {
  const root = makeTemp("second-opinion-repair-f2-");
  const brief = join(root, "brief.txt");
  const missingConfig = join(root, "missing-config.json");
  writeFileSync(brief, "draw two icons\n", "utf8");
  try {
    const runSeqCase = async (label, extraOptions, spawnHandler) => {
      const outPath = join(root, `${label}.out`);
      const hasErrKey = Object.hasOwn(extraOptions, "err");
      const errPath = hasErrKey ? extraOptions.err : join(root, `${label}.err`);
      const rawPath = join(root, `${label}-raw.jsonl`);
      const portPath = join(root, `${label}-port.jsonl`);
      const stderr = memoryWriter();
      const opts = {
        operation: "image-generate",
        mode: "default",
        count: 2,
        brief,
        cwd: root,
        out: outPath,
        ...(errPath !== undefined ? { err: errPath } : {}),
        inputs: [],
        timeout: 30,
        dryRun: false,
        isGitRepo: false,
        ...extraOptions,
      };
      if (hasErrKey && extraOptions.err === undefined) delete opts.err;
      const exit = await run(opts, {
        env: { SECOND_OPINION_RECEIPT: rawPath, SECOND_OPINION_PORTABLE_RECEIPT: portPath },
        receiptConfigPath: missingConfig,
        baseTmpDir: root,
        stdout: memoryWriter().stream,
        stderr: stderr.stream,
        spawn: makeFakeSpawn(spawnHandler),
      });
      return {
        exit,
        errPath,
        stderr: stderr.value(),
        raw: readJsonl(rawPath)[0],
        portable: readJsonl(portPath)[0],
      };
    };

    // 1) AGY RESOURCE_EXHAUSTED / 429 (exit=3) -> rate-limited / vendor / 대기 안내
    const agySeq = await runSeqCase("agy-429-seq", {
      vendor: "agy",
      model: "gemini-4-hydrogen-high",
    }, () => ({
      exit: 3,
      stderr: "Error 429 RESOURCE_EXHAUSTED: quota exceeded, resets in 4h 12m\n",
    }));
    assert.equal(agySeq.exit, 3);
    assert.equal(agySeq.raw.failureClass, "rate-limited");
    assert.equal(agySeq.raw.failureActor, "vendor");
    assert.match(agySeq.raw.remedy, /4h 12m/);
    assert.equal(agySeq.portable.failureClass, "rate-limited");
    assert.equal(agySeq.portable.failureActor, "vendor");
    assert.match(agySeq.portable.remedy, /4h 12m/);
    assert.match(agySeq.stderr, /class=rate-limited actor=vendor remedy=.*4h 12m/);

    // 2) Codex input_too_large (exit=1) -> bad-invocation / caller / 축소·분할 안내
    const codexSeq = await runSeqCase("codex-large-seq", {
      vendor: "codex",
      model: "gpt-6.3-luna",
    }, () => ({
      exit: 1,
      stderr: "Error: input_too_large: input exceeds model limit\n",
    }));
    assert.equal(codexSeq.exit, 1);
    assert.equal(codexSeq.raw.failureClass, "bad-invocation");
    assert.equal(codexSeq.raw.failureActor, "caller");
    assert.match(codexSeq.raw.remedy, /input_too_large/);
    assert.equal(codexSeq.portable.failureClass, "bad-invocation");
    assert.equal(codexSeq.portable.failureActor, "caller");
    assert.match(codexSeq.stderr, /class=bad-invocation actor=caller remedy=.*input_too_large/);

    // 3a) 미분류 exit=9 (--err 지정) -> 삭제된 iter-*.err가 아니라 호출자 options.err 안내, portable 고정 문구
    const customErr = join(root, "caller-seq.err");
    const uncWithErr = await runSeqCase("unc-seq-with-err", {
      vendor: "codex",
      model: "gpt-6.3-luna",
      err: customErr,
    }, () => ({
      exit: 9,
      stderr: "opaque sequential failure\n",
    }));
    assert.equal(uncWithErr.exit, 9);
    assert.equal(uncWithErr.raw.failureClass, "unclassified");
    assert.equal(uncWithErr.raw.failureActor, "caller");
    assert.ok(uncWithErr.raw.remedy.includes(customErr));
    assert.ok(uncWithErr.stderr.includes(customErr));
    assert.equal(uncWithErr.raw.remedy.includes("second-opinion-img-seq-"), false);
    assert.equal(uncWithErr.raw.remedy.includes("iter-1.err"), false);
    assert.equal(uncWithErr.stderr.includes("second-opinion-img-seq-"), false);
    assert.equal(uncWithErr.portable.remedy, PORTABLE_UNCLASSIFIED_REMEDY);
    assert.equal(uncWithErr.portable.remedy.includes(customErr), false);

    // 3b) 미분류 exit=9 (--err 미지정) -> 미지정 안내, 삭제된 임시 경로 미노출, portable 고정 문구
    const uncNoErr = await runSeqCase("unc-seq-no-err", {
      vendor: "codex",
      model: "gpt-6.3-luna",
      err: undefined,
    }, () => ({
      exit: 9,
      stderr: "opaque sequential failure\n",
    }));
    assert.equal(uncNoErr.exit, 9);
    assert.equal(uncNoErr.raw.failureClass, "unclassified");
    assert.equal(uncNoErr.raw.failureActor, "caller");
    assert.match(uncNoErr.raw.remedy, /No --err file was specified/);
    assert.equal(uncNoErr.raw.remedy.includes("second-opinion-img-seq-"), false);
    assert.equal(uncNoErr.raw.remedy.includes("iter-1.err"), false);
    assert.equal(uncNoErr.portable.remedy, PORTABLE_UNCLASSIFIED_REMEDY);

    // 4) 모두 exit=0이나 --expect-output 누락 -> finalExit=4, invalid-response / vendor / 누락 토큰명 안내
    const missingTokSeq = await runSeqCase("missing-tok-seq", {
      vendor: "codex",
      model: "gpt-6.3-luna",
      expectOutputs: ["SEQ_ALPHA_MARKER"],
    }, () => ({
      exit: 0,
      stdout: "generated without marker\n",
    }));
    assert.equal(missingTokSeq.exit, 4);
    assert.equal(missingTokSeq.raw.outputCheckStatus, "missing");
    assert.equal(missingTokSeq.raw.failureClass, "invalid-response");
    assert.equal(missingTokSeq.raw.failureActor, "vendor");
    assert.match(missingTokSeq.raw.remedy, /SEQ_ALPHA_MARKER/);
    assert.equal(missingTokSeq.portable.failureClass, "invalid-response");
    assert.equal(missingTokSeq.portable.failureActor, "vendor");
    assert.match(missingTokSeq.portable.remedy, /SEQ_ALPHA_MARKER/);
    assert.match(missingTokSeq.stderr, /class=invalid-response actor=vendor remedy=.*SEQ_ALPHA_MARKER/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
