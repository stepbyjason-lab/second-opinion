import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  GenerationDispatchError,
  MAX_ACCEPTED_RESPONSE_BYTES,
  createSubscriptionAdapter,
  dispatchGeneration,
  executeGenerationCli,
  loadProviderEnvironment,
} from "./generation-dispatch.mjs";
import { executeCli, resolveReceiptSinks, run, writeApiDispatchReceipts } from "./dispatch.mjs";
import { VENDORS, buildVendorArgv } from "./vendor-policy.mjs";
import { formatProbeTable, runProviderProbe, validateProbeConfig } from "./provider-probe.mjs";

const roots = [];
function temporaryRoot(label) {
  const root = join(tmpdir(), `${label}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  mkdirSync(root, { recursive: true });
  roots.push(root);
  return root;
}
test.after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

// A catalog refreshed just now that names no models: no call refreshes it, and
// every --model is left as the caller wrote it.
function emptyModelCatalog(home) {
  const path = join(home, ".second-opinion", "model-catalog-v1.json");
  mkdirSync(dirname(path), { recursive: true });
  const vendors = Object.fromEntries(["codex", "agy", "claude", "grok"].map((vendor) => [vendor, { available: false, models: [] }]));
  writeFileSync(path, JSON.stringify({ schemaVersion: 1, checkedAt: Date.now(), degraded: false, vendors }));
}

// A call that resolves --model keeps the home catalog current, and an old or
// missing one runs the real vendor listings. This process's home is a temporary
// one with a fresh, empty catalog, so no test refreshes the real one.
const isolatedHome = temporaryRoot("second-opinion-home");
emptyModelCatalog(isolatedHome);
process.env.HOME = isolatedHome;
process.env.USERPROFILE = isolatedHome;

function memoryWriter() {
  let data = "";
  return {
    stream: new Writable({ write(chunk, _encoding, callback) { data += String(chunk); callback(); } }),
    value: () => data,
  };
}

function rows(path) {
  return readFileSync(path, "utf8").trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
}

function request(overrides = {}) {
  return {
    schema_version: 1,
    operation: "generate",
    provider: "nvidia_nim",
    model: "fixture/model",
    user: "Return the fixture word.",
    max_completion_tokens: 73,
    max_retries: 0,
    ...overrides,
  };
}

function environment(overrides = {}) {
  return { NVIDIA_NIM_API_KEY: "fixture-credential", ...overrides };
}

function successfulResult(model = "fixture/model") {
  return {
    text: "fixture",
    model,
    usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
    finishReason: "stop",
  };
}

test("R033-H18 existing four-vendor argv fixtures remain byte-identical", () => {
  const root = temporaryRoot("second-opinion-h18-argv-baseline");
  const brief = join(root, "brief.md");
  const image = join(root, "image.png");
  writeFileSync(brief, "fixture", "utf8");
  writeFileSync(image, "fixture", "utf8");
  const fixtures = [
    {
      options: { vendor: "codex", operation: "text", model: "gpt model \"quoted\"", effort: "high", inputs: [], isGitRepo: false, cwd: root },
      argv: ["exec", "-c", "approval_policy=\"never\"", "--skip-git-repo-check", "-m", "gpt model \"quoted\"", "-c", "model_reasoning_effort=\"high\"", "-"],
    },
    {
      options: { vendor: "codex", operation: "image-analyze", model: "gpt model \"quoted\"", effort: "high", inputs: [image], isGitRepo: false, cwd: root },
      argv: ["exec", "-c", "approval_policy=\"never\"", "--skip-git-repo-check", "-m", "gpt model \"quoted\"", "-c", "model_reasoning_effort=\"high\"", "-i", image, "-"],
    },
    {
      options: { vendor: "codex", operation: "image-generate", model: "gpt model \"quoted\"", effort: "high", inputs: [], isGitRepo: false, cwd: root },
      argv: ["exec", "-c", "approval_policy=\"never\"", "-s", "workspace-write", "--skip-git-repo-check", "-m", "gpt model \"quoted\"", "-c", "model_reasoning_effort=\"high\"", "-"],
    },
    {
      options: { vendor: "agy", operation: "text", model: "Gemini 3.5 Flash (High)", inputs: [], timeout: 1234, cwd: root },
      argv: ["--dangerously-skip-permissions", "--print-timeout", "1234s", "--model", "Gemini 3.5 Flash (High)", "--add-dir", root],
    },
    {
      options: { vendor: "agy", operation: "image-analyze", model: "Gemini 3.5 Flash (High)", inputs: [image], timeout: 1234, cwd: root },
      argv: ["--dangerously-skip-permissions", "--print-timeout", "1234s", "--model", "Gemini 3.5 Flash (High)", "--add-dir", root],
    },
    {
      options: { vendor: "agy", operation: "image-generate", model: "Gemini 3.5 Flash (High)", inputs: [], timeout: 1234, cwd: root },
      argv: ["--dangerously-skip-permissions", "--print-timeout", "1234s", "--model", "Gemini 3.5 Flash (High)", "--add-dir", root],
    },
    {
      options: { vendor: "claude", operation: "text", model: "opus", effort: "high", inputs: [], cwd: root },
      argv: ["-p", "--model", "opus", "--effort", "high", "--output-format", "stream-json", "--verbose", "--no-session-persistence", "--safe-mode", "--disable-slash-commands", "--dangerously-skip-permissions", "--tools=default"],
    },
    {
      options: { vendor: "grok", operation: "text", model: "grok-4.6", effort: "high", inputs: [], cwd: root, brief },
      argv: ["--prompt-file", brief, "--output-format", "json", "-m", "grok-4.6", "--effort", "high", "--cwd", root, "--permission-mode", "bypassPermissions"],
    },
  ];
  for (const fixture of fixtures) {
    assert.equal(JSON.stringify(buildVendorArgv(fixture.options)), JSON.stringify(fixture.argv));
  }
});

function jsonResponse(payload, init = {}) {
  return new Response(JSON.stringify(payload), {
    status: init.status ?? 200,
    headers: init.headers,
  });
}

async function rejected(action) {
  try { await action(); }
  catch (error) { return error; }
  assert.fail("expected rejection");
}

function fakeChild(handler) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.pid = 4242;
  child.kill = () => true;
  queueMicrotask(() => { child.emit("spawn"); handler(child); });
  return child;
}

function sseResponse(events) {
  return new Response(`${events.map((event) => `data: ${JSON.stringify(event)}\n`).join("")}data: [DONE]\n`);
}

async function observedOutcome(action) {
  try {
    const result = await action();
    return { kind: "content", attempts: result.attempts, text: result.text };
  } catch (error) {
    return {
      kind: error.failureClass === "vendor-error" ? "empty" : "nontext",
      attempts: error.attempts,
      failureClass: error.failureClass,
    };
  }
}

test("C-1: only the requested provider is touched, endpoint egress is pinned, and model mismatch fails closed", async () => {
  let calls = 0;
  const result = await dispatchGeneration(request(), {
    env: environment({ OPENROUTER_API_KEY: "must-not-be-used", GEMINI_API_KEY: "must-not-be-used" }),
    openAiAdapter: async (config) => {
      calls += 1;
      assert.equal(config.provider, "nvidia_nim");
      return successfulResult();
    },
    subscriptionAdapter: async () => assert.fail("another provider must not spawn"),
  });
  assert.equal(calls, 1);
  assert.equal(result.provider, "nvidia_nim");

  let observed;
  await dispatchGeneration(request(), {
    env: environment(),
    fetch: async (url, init) => {
      observed = { url, init };
      return jsonResponse({ model: "fixture/model", choices: [{ message: { content: "fixture" }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } });
    },
  });
  assert.match(observed.url, /^https:\/\/integrate\.api\.nvidia\.com\/v1\/chat\/completions$/);
  assert.equal(observed.init.redirect, "error");
  assert.equal(JSON.parse(observed.init.body).model, "fixture/model");

  let untrustedFetches = 0;
  const badBase = await rejected(() => dispatchGeneration(request(), {
    env: environment({ NVIDIA_NIM_BASE_URL: "https://attacker.invalid/v1" }),
    fetch: async () => { untrustedFetches += 1; },
  }));
  assert.equal(badBase.failureClass, "bad-invocation");
  assert.equal(untrustedFetches, 0);

  const mismatch = await rejected(() => dispatchGeneration(request(), {
    env: environment(), openAiAdapter: async () => successfulResult("substituted/model"),
  }));
  assert.equal(mismatch.code, "model_mismatch");
  assert.equal(mismatch.attempts, 1);
});

test("R033-H12 T-1/T-3 attributes silence, optional caller deadlines, legacy absorption, and explicit connection errors", async () => {
  const delays = [];
  const immediateTimer = (callback, milliseconds) => {
    delays.push(milliseconds);
    queueMicrotask(callback);
    return { unref() {} };
  };
  const abortingFetch = async (_url, init) => await new Promise((_resolve, reject) => {
    init.signal.addEventListener("abort", () => {
      const error = new Error("aborted");
      error.name = "AbortError";
      reject(error);
    }, { once: true });
  });
  const silenceError = await rejected(() => dispatchGeneration(request(), {
    env: environment(), now: () => 0, fetch: abortingFetch, setTimeout: immediateTimer,
  }));
  assert.equal(silenceError.code, "connect_timeout");
  assert.equal(silenceError.failureClass, "no-output-timeout");
  assert.equal(silenceError.failureActor, "vendor");
  assert.equal(delays[0], 600_000);

  delays.length = 0;
  const legacyMaximum = await rejected(() => dispatchGeneration(request({
    connect_timeout_seconds: 2, read_timeout_seconds: 5,
  }), { env: environment(), now: () => 0, fetch: abortingFetch, setTimeout: immediateTimer }));
  assert.equal(legacyMaximum.failureActor, "vendor");
  assert.equal(delays[0], 5_000);

  delays.length = 0;
  const namedOverride = await rejected(() => dispatchGeneration(request({
    silence_timeout_seconds: 7, connect_timeout_seconds: 2, read_timeout_seconds: 5,
  }), { env: environment(), now: () => 0, fetch: abortingFetch, setTimeout: immediateTimer }));
  assert.equal(namedOverride.failureActor, "vendor");
  assert.equal(delays[0], 7_000);

  delays.length = 0;
  const callerDeadline = await rejected(() => dispatchGeneration(request({
    timeout_seconds: 3, silence_timeout_seconds: 10,
  }), { env: environment(), now: () => 0, fetch: abortingFetch, setTimeout: immediateTimer }));
  assert.equal(callerDeadline.code, "timeout");
  assert.equal(callerDeadline.failureActor, "caller");
  assert.equal(delays[0], 3_000);

  for (let repeat = 0; repeat < 12; repeat += 1) {
    let tick = 0;
    const tied = await rejected(() => dispatchGeneration(request({ timeout_seconds: 600 }), {
      env: environment(), now: () => tick++, fetch: abortingFetch, setTimeout: immediateTimer,
    }));
    assert.equal(tied.failureActor, "vendor");
  }

  for (let repeat = 0; repeat < 3; repeat += 1) {
    const productionTie = await rejected(() => dispatchGeneration(request({
      timeout_seconds: 1,
      silence_timeout_seconds: 1,
    }), {
      env: environment(),
      fetch: async (_url, init) => await new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => {
          setTimeout(() => {
            const error = new Error("aborted after the tied deadline");
            error.name = "AbortError";
            reject(error);
          }, 10);
        }, { once: true });
      }),
    }));
    assert.equal(productionTie.failureActor, "vendor");
  }

  for (const field of ["timeout_seconds", "silence_timeout_seconds", "connect_timeout_seconds", "read_timeout_seconds"]) {
    const error = await rejected(() => dispatchGeneration(request({ [field]: 3601 }), { env: environment() }));
    assert.equal(error.code, "invalid_request");
  }

  const server = createServer();
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const port = server.address().port;
  await new Promise((resolveClose) => server.close(resolveClose));
  const connectionStarted = Date.now();
  const connectionError = await rejected(() => dispatchGeneration(request(), {
    env: environment(),
    fetch: async () => await fetch(`http://127.0.0.1:${port}`),
  }));
  assert.equal(connectionError.code, "network_error");
  assert.equal(connectionError.failureClass, "vendor-error");
  assert.ok(Date.now() - connectionStarted < 3_000, "explicit connection rejection must not wait for the 600s silence threshold");

  let geminiInit;
  const gemini = await dispatchGeneration(request({ provider: "gemini" }), {
    env: { GEMINI_API_KEY: "fixture-credential" },
    fetch: async (_url, init) => {
      geminiInit = init;
      return jsonResponse({
        modelVersion: "fixture/model",
        candidates: [{ content: { parts: [{ text: "fixture" }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1, totalTokenCount: 4 },
      });
    },
  });
  assert.equal(gemini.text, "fixture");
  assert.equal(geminiInit.redirect, "error");
});

test("R033-H12 T-3 resets silence only for meaningful SSE payload and keeps live output until the cost cap", async () => {
  const encoder = new TextEncoder();
  const noOpTimer = () => ({ unref() {} });
  const streamFetch = (frames, clock) => async () => ({
    ok: true,
    body: {
      getReader: () => ({
        read: async () => {
          if (frames.length === 0) return { done: true };
          const frame = frames.shift();
          clock.value += frame.advanceMs;
          return { done: false, value: encoder.encode(frame.text) };
        },
        cancel: async () => {},
      }),
    },
  });

  const silentClock = { value: 0 };
  const silentFrames = [
    { advanceMs: 3_000, text: ": heartbeat\n\n" },
    { advanceMs: 3_000, text: 'data: {"type":"heartbeat"}\n\n' },
    { advanceMs: 3_000, text: "data:    \n\n" },
    { advanceMs: 3_000, text: "   \n\n" },
  ];
  const silent = await rejected(() => dispatchGeneration(request({ stream: true, silence_timeout_seconds: 10 }), {
    env: environment(), now: () => silentClock.value, setTimeout: noOpTimer, clearTimeout: () => {},
    fetch: streamFetch(silentFrames, silentClock),
  }));
  assert.equal(silent.failureClass, "no-output-timeout");
  assert.equal(silent.failureActor, "vendor");

  const payloadFrame = { advanceMs: 599_000, text: 'data: {"model":"fixture/model","choices":[{"delta":{"content":"x"}}]}\n\n' };
  const liveClock = { value: 0 };
  const liveFrames = Array.from({ length: 6 }, () => ({ ...payloadFrame }));
  const live = await dispatchGeneration(request({ stream: true }), {
    env: environment(), now: () => liveClock.value, setTimeout: noOpTimer, clearTimeout: () => {},
    fetch: streamFetch(liveFrames, liveClock),
  });
  assert.equal(live.text.length, 6);
  assert.equal(liveClock.value, 3_594_000);

  const cappedClock = { value: 0 };
  const cappedFrames = Array.from({ length: 7 }, () => ({ ...payloadFrame }));
  const capped = await rejected(() => dispatchGeneration(request({ stream: true }), {
    env: environment(), now: () => cappedClock.value, setTimeout: noOpTimer, clearTimeout: () => {},
    fetch: streamFetch(cappedFrames, cappedClock),
  }));
  assert.equal(capped.failureClass, "no-output-timeout");
  assert.equal(capped.failureActor, "dispatcher");
  assert.match(capped.remedy, /Split the work/);
});

test("R033-H12 T-3 rearms silence for meaningful non-streaming body chunks", async () => {
  const encoder = new TextEncoder();
  const clock = { value: 0 };
  const timers = [];
  const chunks = [
    { advanceMs: 100_000, text: "{" },
    { advanceMs: 400_000, text: "   \n" },
    { advanceMs: 50_000, text: '\"model\":\"fixture/model\",' },
    { advanceMs: 50_000, text: '\"choices\":[' },
    { advanceMs: 50_000, text: '{\"message\":' },
    { advanceMs: 50_000, text: '{\"content\":\"fixture\"}' },
    { advanceMs: 50_000, text: ',\"finish_reason\":\"stop\"}],' },
    { advanceMs: 50_000, text: '\"usage\":{\"prompt_tokens\":3,\"completion_tokens\":1,\"total_tokens\":4}}' },
  ];
  const result = await dispatchGeneration(request(), {
    env: environment(),
    now: () => clock.value,
    setTimeout: (_callback, milliseconds) => { timers.push(milliseconds); return { unref() {} }; },
    clearTimeout: () => {},
    fetch: async () => ({
      ok: true,
      body: {
        getReader: () => ({
            read: async () => {
              if (chunks.length === 0) return { done: true };
              const chunk = chunks.shift();
              clock.value += chunk.advanceMs;
              return { done: false, value: encoder.encode(chunk.text) };
          },
          cancel: async () => {},
        }),
      },
    }),
  });
  assert.equal(result.text, "fixture");
  assert.equal(clock.value, 800_000, "body progress beyond 600 seconds must remain live");
  assert.ok(timers.includes(200_000), "whitespace must not move the last meaningful-payload deadline");
});

test("R033-H12 T-3 applies the same meaningful-output silence clock to subscription generation", async () => {
  const root = temporaryRoot("second-opinion-h12-subscription-silence");
  const brief = join(root, "brief.md");
  writeFileSync(brief, "fixture", "utf8");
  const baseOptions = {
    vendor: "codex", operation: "text", mode: "default", brief, cwd: root,
    model: "fixture", effort: "high", inputs: [], timeout: 2, silenceTimeout: 0.08,
    killGraceMs: 0, reapMs: 0, dryRun: false,
  };

  let heartbeatKind = null;
  const heartbeatOut = join(root, "heartbeat.out");
  const heartbeatCode = await run({ ...baseOptions, out: heartbeatOut }, {
    stderr: memoryWriter().stream,
    onTimeout: (kind) => { heartbeatKind = kind; },
    spawn: () => fakeChild((child) => {
      const interval = setInterval(() => child.stdout.write('{"type":"heartbeat"}\n'), 20);
      child.kill = () => {
        clearInterval(interval);
        queueMicrotask(() => child.emit("close", null, "SIGTERM"));
        return true;
      };
    }),
  });
  assert.equal(heartbeatCode, 124);
  assert.equal(heartbeatKind, "silence");

  const payloadOut = join(root, "payload.out");
  let payloadKind = null;
  const payloadCode = await run({ ...baseOptions, out: payloadOut }, {
    stderr: memoryWriter().stream,
    onTimeout: (kind) => { payloadKind = kind; },
    spawn: () => fakeChild((child) => {
      const payloadTimer = setTimeout(() => child.stdout.write("meaningful payload"), 50);
      const closeTimer = setTimeout(() => child.emit("close", 0, null), 100);
      child.kill = () => {
        clearTimeout(payloadTimer);
        clearTimeout(closeTimer);
        queueMicrotask(() => child.emit("close", null, "SIGTERM"));
        return true;
      };
    }),
  });
  assert.equal(payloadCode, 0);
  assert.equal(payloadKind, null);

  const adapter = createSubscriptionAdapter(async (options, deps) => {
    assert.equal(options.silenceTimeout, 600);
    assert.equal(options.timeout, 3600);
    deps.onTimeout("silence");
    return 124;
  });
  const silence = await rejected(() => dispatchGeneration(request({
    provider: "codex", model: "fixture/model",
  }), { subscriptionAdapter: adapter }));
  assert.equal(silence.failureClass, "no-output-timeout");
  assert.equal(silence.failureActor, "vendor");
  assert.match(silence.remedy, /silence_timeout_seconds/);
});

test("R033-H12 subscription uses stderr progress and resolves equal deadlines as silence", async () => {
  const root = temporaryRoot("second-opinion-h12-subscription-repair");
  const brief = join(root, "brief.md");
  writeFileSync(brief, "fixture", "utf8");
  const baseOptions = {
    vendor: "codex", operation: "text", mode: "default", brief, cwd: root,
    model: "fixture", effort: "high", inputs: [], killGraceMs: 0, reapMs: 0, dryRun: false,
  };

  let stderrTimeoutKind = null;
  const stderrCode = await run({
    ...baseOptions, out: join(root, "stderr.out"), err: join(root, "stderr.err"),
    timeout: 0.2, silenceTimeout: 0.04,
  }, {
    stderr: memoryWriter().stream,
    onTimeout: (kind) => { stderrTimeoutKind = kind; },
    spawn: () => fakeChild((child) => {
      const progress = setInterval(() => child.stderr.write("reasoning progress\n"), 20);
      const close = setTimeout(() => {
        clearInterval(progress);
        child.emit("close", 0, null);
      }, 100);
      child.kill = () => {
        clearInterval(progress);
        clearTimeout(close);
        queueMicrotask(() => child.emit("close", null, "SIGTERM"));
        return true;
      };
    }),
  });
  assert.equal(stderrCode, 0);
  assert.equal(stderrTimeoutKind, null);

  let tiedTimeoutKind = null;
  const tiedCode = await run({
    ...baseOptions, out: join(root, "tie.out"), err: join(root, "tie.err"),
    timeout: 0.04, silenceTimeout: 0.04,
  }, {
    stderr: memoryWriter().stream,
    onTimeout: (kind) => { tiedTimeoutKind = kind; },
    spawn: () => fakeChild((child) => {
      child.kill = () => {
        queueMicrotask(() => child.emit("close", null, "SIGTERM"));
        return true;
      };
    }),
  });
  assert.equal(tiedCode, 124);
  assert.equal(tiedTimeoutKind, "silence");
});

test("R033-H12 subscription does not arm a silence timer after settlement", async () => {
  const root = temporaryRoot("second-opinion-h12-settled-silence");
  const brief = join(root, "brief.md");
  writeFileSync(brief, "fixture", "utf8");
  let childRef;
  const code = await run({
    vendor: "codex", operation: "text", mode: "default", brief, cwd: root,
    model: "fixture", effort: "high", inputs: [], timeout: 2, silenceTimeout: 1,
    killGraceMs: 0, reapMs: 0, out: join(root, "out.txt"), dryRun: false,
  }, {
    stderr: memoryWriter().stream,
    spawn: () => fakeChild((child) => {
      childRef = child;
      child.kill = () => true;
      child.stdin.emit("error", Object.assign(new Error("fixture stdio failure"), { code: "EIO" }));
    }),
  });
  assert.equal(code, 3);
  const activeTimeoutsBefore = process.getActiveResourcesInfo().filter((name) => name === "Timeout").length;
  childRef.stdout.write("late meaningful payload");
  const activeTimeoutsAfter = process.getActiveResourcesInfo().filter((name) => name === "Timeout").length;
  assert.equal(activeTimeoutsAfter, activeTimeoutsBefore);
  childRef.stdout.destroy();
  childRef.stderr.destroy();
});

test("C-2: retry count, permanent classification, exponential waits, and Retry-After are enforced", async () => {
  let clock = 0;
  let calls = 0;
  const result = await dispatchGeneration(request({ max_retries: 5 }), {
    env: environment(), now: () => clock, random: () => 1, sleep: async (milliseconds) => { clock += milliseconds + 7; },
    openAiAdapter: async () => {
      calls += 1;
      if (calls === 1) throw new GenerationDispatchError("rate", { statusCode: 429, retryable: true, retryAfterMs: 3_000, failureClass: "rate-limited", failureActor: "vendor", remedy: "wait" });
      if (calls === 2) throw new GenerationDispatchError("server", { statusCode: 503, retryable: true, failureClass: "vendor-error", failureActor: "vendor", remedy: "wait" });
      return successfulResult();
    },
  });
  assert.equal(calls, 3);
  assert.deepEqual(result.receiptMeta.attemptLog.map(({ attempt, waitedMs, outcome }) => ({ attempt, waitedMs, outcome })), [
    { attempt: 1, waitedMs: 0, outcome: "failure" },
    { attempt: 2, waitedMs: 3007, outcome: "failure" },
    { attempt: 3, waitedMs: 4007, outcome: "success" },
  ]);

  for (const fixture of [
    async () => { throw new GenerationDispatchError("bad", { statusCode: 400, retryable: true, failureClass: "bad-invocation", failureActor: "caller", remedy: "fix" }); },
    async () => { throw new GenerationDispatchError("malformed", { code: "invalid_response", failureClass: "invalid-response", failureActor: "vendor", remedy: "inspect" }); },
  ]) {
    let permanentCalls = 0;
    const error = await rejected(() => dispatchGeneration(request({ max_retries: 16 }), {
      env: environment(), sleep: async () => {}, openAiAdapter: async (...args) => { permanentCalls += 1; return fixture(...args); },
    }));
    assert.equal(permanentCalls, 1);
    assert.equal(error.attempts, 1);
  }

  let cappedCalls = 0;
  const capped = await rejected(() => dispatchGeneration(request({ max_retries: 2 }), {
    env: environment(), sleep: async () => {},
    openAiAdapter: async () => { cappedCalls += 1; throw new GenerationDispatchError("server", { statusCode: 500, failureClass: "vendor-error", failureActor: "vendor", remedy: "wait" }); },
  }));
  assert.equal(cappedCalls, 3);
  assert.equal(capped.attempts, 3);

  let capClock = 0;
  let capCalls = 0;
  const cappedBackoff = await dispatchGeneration(request({ max_retries: 6, timeout_seconds: 3600 }), {
    env: environment(), now: () => capClock, random: () => 1, sleep: async (milliseconds) => { capClock += milliseconds; },
    openAiAdapter: async () => {
      capCalls += 1;
      if (capCalls <= 6) throw new GenerationDispatchError("server", { statusCode: 500, failureClass: "vendor-error", failureActor: "vendor", remedy: "wait" });
      return successfulResult();
    },
  });
  assert.deepEqual(cappedBackoff.receiptMeta.attemptLog.map((row) => row.waitedMs), [0, 2000, 4000, 8000, 16000, 32000, 60000]);
});

test("R033-H12 T-2 timeout remedies name controls that change the next runtime limit", async () => {
  const immediateTimer = (callback, milliseconds) => {
    queueMicrotask(callback);
    return { unref() {}, milliseconds };
  };
  const abortingFetch = async (_url, init) => await new Promise((_resolve, reject) => {
    init.signal.addEventListener("abort", () => {
      const error = new Error("aborted");
      error.name = "AbortError";
      reject(error);
    }, { once: true });
  });
  const silenceFailure = async (seconds) => {
    const delays = [];
    const overrides = seconds === undefined ? {} : { silence_timeout_seconds: seconds };
    const error = await rejected(() => dispatchGeneration(request(overrides), {
      env: environment(),
      now: () => 0,
      fetch: abortingFetch,
      setTimeout: (callback, milliseconds) => {
        delays.push(milliseconds);
        return immediateTimer(callback, milliseconds);
      },
    }));
    return { error, delay: delays[0] };
  };

  const first = await silenceFailure(undefined);
  const prescribedField = first.error.remedy.match(/Increase (silence_timeout_seconds)/)?.[1];
  assert.equal(prescribedField, "silence_timeout_seconds");
  const second = await silenceFailure(700);
  assert.deepEqual([first.delay, second.delay], [600_000, 700_000]);

  const deadlineError = await rejected(() => dispatchGeneration(request({
    timeout_seconds: 1,
    silence_timeout_seconds: 3,
  }), { env: environment(), now: () => 0, fetch: abortingFetch, setTimeout: immediateTimer }));
  assert.match(deadlineError.remedy, /Increase timeout_seconds/);

  const subscriptionAdapter = createSubscriptionAdapter(async () => 124);
  const backstopError = await rejected(() => dispatchGeneration(request({
    provider: "codex", model: "fixture/model",
  }), { subscriptionAdapter }));
  assert.equal(backstopError.failureActor, "dispatcher");
  assert.match(backstopError.remedy, /Split the work/);
  assert.doesNotMatch(backstopError.remedy, /Increase timeout/);
});

test("R033-H12 T-5 full jitter varies across a sample and honors Retry-After intervals", async () => {
  const sampledWaits = [];
  for (let sample = 0; sample < 24; sample += 1) {
    let clock = 0;
    let calls = 0;
    await dispatchGeneration(request({ max_retries: 1 }), {
      env: environment(),
      now: () => clock,
      sleep: async (milliseconds) => { sampledWaits.push(milliseconds); clock += milliseconds; },
      openAiAdapter: async () => {
        calls += 1;
        if (calls === 1) throw new GenerationDispatchError("server", {
          statusCode: 500, retryable: true, failureClass: "vendor-error", failureActor: "vendor", remedy: "wait",
        });
        return successfulResult();
      },
    });
    assert.equal(calls, 2);
  }
  assert.ok(sampledWaits.every((wait) => wait >= 0 && wait <= 2_000));
  assert.ok(new Set(sampledWaits).size > 1, `sampled waits must not be the fixed backoff sequence: ${sampledWaits.join(",")}`);

  let clock = 0;
  const rangedWaits = [];
  let rangedCalls = 0;
  await dispatchGeneration(request({ max_retries: 1 }), {
    env: environment(), now: () => clock, random: () => 0.5,
    sleep: async (milliseconds) => { rangedWaits.push(milliseconds); clock += milliseconds; },
    fetch: async () => {
      rangedCalls += 1;
      return rangedCalls === 1
        ? new Response("rate", { status: 429, headers: { "Retry-After": "1" } })
        : jsonResponse({
          model: "fixture/model",
          choices: [{ message: { content: "fixture" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
        });
    },
  });
  assert.deepEqual(rangedWaits, [1_500]);

  clock = 0;
  const fixedWaits = [];
  let fixedCalls = 0;
  const fixedError = await rejected(() => dispatchGeneration(request({ max_retries: 1 }), {
    env: environment(), now: () => clock, random: () => 0.25,
    sleep: async (milliseconds) => { fixedWaits.push(milliseconds); clock += milliseconds; },
    fetch: async () => {
      fixedCalls += 1;
      return new Response("rate", { status: 429, headers: { "Retry-After": "3600" } });
    },
  }));
  assert.deepEqual(fixedWaits, [3_600_000]);
  assert.equal(fixedCalls, 2);
  assert.equal(fixedError.attempts, 2);

  let boundedCalls = 0;
  const bounded = await rejected(() => dispatchGeneration(request({ max_retries: 3 }), {
    env: environment(), sleep: async () => {}, random: () => 0,
    openAiAdapter: async () => {
      boundedCalls += 1;
      throw new GenerationDispatchError("server", {
        statusCode: 500, retryable: true, failureClass: "vendor-error", failureActor: "vendor", remedy: "retry",
      });
    },
  }));
  assert.equal(boundedCalls, 4);
  assert.equal(bounded.attempts, 4);
});

test("R033-H12 default repeated silence preserves vendor attribution across all six attempts", async () => {
  let clock = 0;
  let calls = 0;
  const timers = [];
  const error = await rejected(() => dispatchGeneration(request({ max_retries: 5 }), {
    env: environment(),
    now: () => clock,
    random: () => 0,
    sleep: async () => {},
    setTimeout: (callback, milliseconds) => {
      timers.push(milliseconds);
      clock += milliseconds + 1;
      queueMicrotask(callback);
      return { unref() {} };
    },
    clearTimeout: () => {},
    fetch: async (_url, init) => {
      calls += 1;
      return await new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => {
          const aborted = new Error("aborted");
          aborted.name = "AbortError";
          reject(aborted);
        }, { once: true });
      });
    },
  }));
  assert.equal(calls, 6);
  assert.equal(error.attempts, 6);
  assert.equal(error.failureClass, "no-output-timeout");
  assert.equal(error.failureActor, "vendor");
  assert.match(error.remedy, /silence_timeout_seconds/);
  assert.deepEqual(timers, Array.from({ length: 6 }, () => 600_000));
});

test("R033-H12 attempt timing charges payload-then-silence through the adapter-updated deadline", async () => {
  let httpClock = 0;
  let httpCalls = 0;
  const httpError = await rejected(() => dispatchGeneration(request({ max_retries: 5 }), {
    env: environment(),
    now: () => httpClock,
    random: () => 0,
    sleep: async () => {},
    openAiAdapter: async (_config, attemptRequest) => {
      httpCalls += 1;
      const availableMs = attemptRequest.timing.costDeadlineMs - attemptRequest.timing.paidStartedAtMs;
      const productiveMs = Math.min(2_000_000, availableMs - attemptRequest.silenceTimeoutMs);
      httpClock += productiveMs;
      attemptRequest.timing.lastPayloadAtMs = httpClock;
      attemptRequest.timing.silenceDeadlineMs = httpClock + attemptRequest.silenceTimeoutMs;
      httpClock = attemptRequest.timing.silenceDeadlineMs + 1;
      throw new GenerationDispatchError("silent", {
        code: "read_timeout", retryable: true, failureClass: "no-output-timeout", failureActor: "vendor", remedy: "retry",
      });
    },
  }));
  assert.equal(httpCalls, 2);
  assert.equal(httpClock, 3_600_002);
  assert.equal(httpError.failureActor, "dispatcher");

  let subscriptionClock = 0;
  let subscriptionCalls = 0;
  const subscriptionAdapter = createSubscriptionAdapter(async (options, deps) => {
    subscriptionCalls += 1;
    const productiveMs = Math.min(2_000_000, (options.timeout * 1000) - (options.silenceTimeout * 1000));
    subscriptionClock += productiveMs;
    deps.onSilenceDeadline(subscriptionClock, subscriptionClock + (options.silenceTimeout * 1000));
    subscriptionClock += (options.silenceTimeout * 1000) + 1;
    deps.onTimeout("silence");
    return 124;
  });
  const subscriptionError = await rejected(() => dispatchGeneration(request({
    provider: "codex", model: "fixture/model", max_retries: 5,
  }), {
    now: () => subscriptionClock,
    random: () => 0,
    sleep: async () => {},
    subscriptionAdapter,
  }));
  assert.equal(subscriptionCalls, 2);
  assert.equal(subscriptionClock, 3_600_002);
  assert.equal(subscriptionError.failureActor, "dispatcher");
});

test("R033-H12 security clamps remote Retry-After to the accepted 3,600-second range", async () => {
  let calls = 0;
  const waits = [];
  const result = await dispatchGeneration(request({ max_retries: 1 }), {
    env: environment(),
    now: () => 0,
    sleep: async (milliseconds) => { waits.push(milliseconds); },
    fetch: async () => {
      calls += 1;
      return calls === 1
        ? new Response("rate", { status: 429, headers: { "Retry-After": "604800" } })
        : jsonResponse({
          model: "fixture/model",
          choices: [{ message: { content: "fixture" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
        });
    },
  });
  assert.deepEqual(waits, [3_600_000]);
  assert.equal(calls, 2);
  assert.equal(result.attempts, 2);
});

test("C-3: preflight warns and the absolute deadline prevents an impossible retry", async () => {
  let clock = 0;
  let calls = 0;
  let slept = 0;
  const stderr = memoryWriter();
  const error = await rejected(() => dispatchGeneration(request({ timeout_seconds: 1, max_retries: 5 }), {
    env: environment(), stderr: stderr.stream, now: () => clock, random: () => 1,
    sleep: async (milliseconds) => { slept += milliseconds; clock += milliseconds; },
    openAiAdapter: async () => {
      calls += 1;
      clock += 800;
      throw new GenerationDispatchError("network", { code: "network_error", retryable: true, failureClass: "vendor-error", failureActor: "vendor", remedy: "retry" });
    },
  }));
  assert.match(stderr.value(), /retry plan worst-case .* exceeds timeout_seconds=1s/);
  assert.equal(calls, 1);
  assert.equal(slept, 0);
  assert.ok(clock <= 1000);
  assert.equal(error.attempts, 1);

  const wallStarted = Date.now();
  const wallError = await rejected(() => dispatchGeneration(request({ timeout_seconds: 1 }), {
    env: environment(), stderr: memoryWriter().stream,
    openAiAdapter: async () => await new Promise(() => {}),
  }));
  const elapsed = Date.now() - wallStarted;
  assert.equal(wallError.failureClass, "no-output-timeout");
  assert.ok(elapsed >= 900 && elapsed < 1600, `wall-clock deadline elapsed=${elapsed}ms`);
});

test("C-4: every exercised failure has the triple and 401/403 bind auth-failed to user", async () => {
  const validationStderr = memoryWriter();
  assert.equal(await executeGenerationCli([], { stderr: validationStderr.stream }), 2);
  assert.match(validationStderr.value(), /class=bad-invocation actor=caller remedy=/);
  for (const status of [401, 403]) {
    const error = await rejected(() => dispatchGeneration(request(), {
      env: environment(), fetch: async () => new Response("secret body", { status }),
    }));
    assert.equal(error.failureClass, "auth-failed");
    assert.equal(error.failureActor, "user");
    assert.equal(typeof error.remedy, "string");
  }
  const cases = [
    () => dispatchGeneration(request({ provider: "not_a_provider" }), { env: environment() }),
    () => dispatchGeneration(request(), { env: environment(), openAiAdapter: async () => { throw new Error("opaque"); } }),
  ];
  for (const action of cases) {
    const error = await rejected(action);
    assert.equal(typeof error.failureClass, "string");
    assert.equal(typeof error.failureActor, "string");
    assert.equal(typeof error.remedy, "string");
  }
});

test("H-6 distinguishes payload incompatibility and does not blame callers for 404/410", async () => {
  for (const status of [404, 410]) {
    const error = await rejected(() => dispatchGeneration(request({ max_retries: 16 }), {
      env: environment(), fetch: async () => new Response("unavailable", { status }), sleep: async () => {},
    }));
    assert.equal(error.failureClass, "model-unavailable");
    assert.equal(error.failureActor, "vendor");
    assert.notEqual(error.failureActor, "caller");
    assert.equal(error.attempts, 1);
  }
  for (const status of [400, 422]) {
    let calls = 0;
    const error = await rejected(() => dispatchGeneration(request({ max_retries: 16 }), {
      env: environment(),
      sleep: async () => {},
      fetch: async () => { calls += 1; return new Response("payload rejected", { status }); },
    }));
    assert.equal(error.failureClass, "payload-incompatible");
    assert.equal(error.failureActor, "dispatcher");
    assert.equal(error.retryable, false);
    assert.equal(error.attempts, 1);
    assert.equal(calls, 1, "an unchanged incompatible payload must not consume retries");
  }

  const root = temporaryRoot("second-opinion-h11-status-code");
  const requestPath = join(root, "request.json");
  const responsePath = join(root, "response.json");
  writeFileSync(requestPath, JSON.stringify(request()), "utf8");
  assert.equal(await executeGenerationCli(["--request-json", requestPath, "--response-json", responsePath], {
    env: environment(), stderr: memoryWriter().stream, fetch: async () => new Response("gone", { status: 410 }),
  }), 4);
  const payload = JSON.parse(readFileSync(responsePath, "utf8"));
  assert.equal(payload.statusCode, 410);
  assert.equal(payload.failureClass, "model-unavailable");
});

test("R033-H12 T-4 preserves Retry-After raw observations in failure responses and raw receipts", async () => {
  const invoke = async (label, fetch, overrides = {}) => {
    const root = temporaryRoot(`second-opinion-h12-retry-after-${label}`);
    const requestPath = join(root, "request.json");
    const responsePath = join(root, "response.json");
    const raw = join(root, "raw.jsonl");
    writeFileSync(requestPath, JSON.stringify(request({ max_retries: 0, ...overrides })), "utf8");
    const code = await executeGenerationCli(["--request-json", requestPath, "--response-json", responsePath], {
      env: environment({ SECOND_OPINION_RECEIPT: raw }),
      stderr: memoryWriter().stream,
      now: () => 0,
      fetch,
      setTimeout: (callback, milliseconds) => {
        queueMicrotask(callback);
        return { unref() {}, milliseconds };
      },
    });
    return { code, response: JSON.parse(readFileSync(responsePath, "utf8")), receipt: rows(raw)[0] };
  };

  const rawHeader = "  7.50  ";
  const present = await invoke("present", async () => ({
    ok: false,
    status: 429,
    headers: { get: (name) => name.toLowerCase() === "retry-after" ? rawHeader : null },
  }));
  assert.equal(present.code, 4);
  assert.deepEqual(present.response.retryAfter, { observed: true, value: rawHeader });
  assert.deepEqual(present.receipt.retryAfter, { observed: true, value: rawHeader });

  const absent = await invoke("absent", async () => ({
    ok: false,
    status: 429,
    headers: { get: () => null },
  }));
  assert.deepEqual(absent.response.retryAfter, { observed: true, value: null });
  assert.deepEqual(absent.receipt.retryAfter, { observed: true, value: null });

  const unobserved = await invoke("unobserved", async (_url, init) => await new Promise((_resolve, reject) => {
    init.signal.addEventListener("abort", () => {
      const error = new Error("aborted");
      error.name = "AbortError";
      reject(error);
    }, { once: true });
  }), { connect_timeout_seconds: 1 });
  assert.deepEqual(unobserved.response.retryAfter, { observed: false, value: null });
  assert.deepEqual(unobserved.receipt.retryAfter, { observed: false, value: null });
});

test("R033-H12 T-1 keeps a confirmed success when its env_file disappears afterward", async () => {
  const root = temporaryRoot("second-opinion-h12-success-env");
  const envFile = join(root, "provider.env");
  const requestPath = join(root, "request.json");
  const responsePath = join(root, "response.json");
  const raw = join(root, "raw.jsonl");
  writeFileSync(envFile, "NVIDIA_NIM_API_KEY=fixture-credential\n", "utf8");
  writeFileSync(requestPath, JSON.stringify(request({ env_file: envFile })), "utf8");
  const code = await executeGenerationCli(["--request-json", requestPath, "--response-json", responsePath], {
    env: { SECOND_OPINION_RECEIPT: raw },
    stderr: memoryWriter().stream,
    fetch: async () => {
      rmSync(envFile, { force: true });
      return jsonResponse({
        model: "fixture/model",
        choices: [{ message: { content: "fixture" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
      });
    },
  });
  assert.equal(code, 0);
  assert.equal(JSON.parse(readFileSync(responsePath, "utf8")).text, "fixture");
  assert.equal(rows(raw)[0].exit, 0);
});

test("R033-H12 T-1 keeps the generation failureClass vocabulary at the 0.9.9 set", () => {
  const source = readFileSync(fileURLToPath(new URL("./generation-dispatch.mjs", import.meta.url)), "utf8");
  const vocabulary = [...source.matchAll(/failureClass\s*[:=]\s*["']([^"']+)["']/g)]
    .map((match) => match[1])
    .sort()
    .filter((value, index, all) => index === 0 || value !== all[index - 1]);
  assert.deepEqual(vocabulary, [
    "attribution-unavailable", "auth-failed", "bad-invocation", "invalid-response",
    "model-unavailable", "no-output-timeout", "oversized-response", "payload-incompatible",
    "rate-limited", "unclassified", "unknown-vendor", "unsupported-capability", "vendor-error",
  ]);
  const actors = [...source.matchAll(/failureActor\s*[:=]\s*["']([^"']+)["']/g)]
    .map((match) => match[1])
    .sort()
    .filter((value, index, all) => index === 0 || value !== all[index - 1]);
  assert.deepEqual(actors, ["caller", "dispatcher", "user", "vendor"]);
});

test("H-6 contamination map permanently covers six boundaries by three shapes plus two Gemini specials", async (t) => {
  const usageOpenAi = { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 };
  const usageGemini = { promptTokenCount: 3, candidatesTokenCount: 1, totalTokenCount: 4 };
  const clocked = () => {
    let clock = 0;
    return { now: () => clock, sleep: async (milliseconds) => { clock += milliseconds; } };
  };
  const invoke = {
    "1-sse": async (shape) => dispatchGeneration(request({ stream: true, max_retries: 2, timeout_seconds: 3600 }), {
      env: environment(), ...clocked(),
      fetch: async () => sseResponse([{
        model: "fixture/model",
        choices: [{ delta: shape === "content" ? { content: "fixture" } : shape === "empty" ? { content: "" } : {}, finish_reason: "stop" }],
        usage: usageOpenAi,
      }]),
    }),
    "2-openai-nonstream": async (shape) => dispatchGeneration(request({ max_retries: 2, timeout_seconds: 3600 }), {
      env: environment(), ...clocked(),
      fetch: async () => jsonResponse({
        model: "fixture/model",
        choices: [{ message: shape === "content" ? { content: "fixture" } : shape === "empty" ? { content: "" } : { content: null }, finish_reason: "stop" }],
        usage: usageOpenAi,
      }),
    }),
    "3-gemini-extraction": async (shape) => dispatchGeneration(request({ provider: "gemini", stream: true, max_retries: 2, timeout_seconds: 3600 }), {
      env: { GEMINI_API_KEY: "fixture" }, ...clocked(),
      fetch: async () => sseResponse([{
        modelVersion: "fixture/model",
        candidates: [{
          content: shape === "content" ? { parts: [{ text: "fixture" }] } : shape === "empty" ? { parts: [{ text: "" }] } : null,
          finishReason: "STOP",
        }],
        usageMetadata: usageGemini,
      }]),
    }),
    "4-gemini-verdict": async (shape) => dispatchGeneration(request({ provider: "gemini", max_retries: 2, timeout_seconds: 3600 }), {
      env: { GEMINI_API_KEY: "fixture" }, ...clocked(),
      fetch: async () => jsonResponse({
        modelVersion: "fixture/model",
        candidates: [{
          content: shape === "content" ? { parts: [{ text: "fixture" }] } : shape === "empty" ? { parts: [{ text: "" }] } : null,
          finishReason: "STOP",
        }],
        usageMetadata: usageGemini,
      }),
    }),
    "5-coordinator": async (shape) => dispatchGeneration(request({ max_retries: 2, timeout_seconds: 3600 }), {
      env: environment(), ...clocked(),
      openAiAdapter: async () => ({
        ...successfulResult(),
        text: shape === "content" ? "fixture" : shape === "empty" ? "" : undefined,
      }),
    }),
    "6-subscription": async (shape) => {
      const adapter = createSubscriptionAdapter(async (options, deps) => {
        if (shape !== "nontext") writeFileSync(options.out, shape === "content" ? "fixture" : "", "utf8");
        writeFileSync(deps.internalReceiptPath, `${JSON.stringify({
          vendorUsage: { inputTokens: 3, outputTokens: 1, totalTokens: 4 },
        })}\n`, "utf8");
        return 0;
      });
      return await dispatchGeneration(request({ provider: "codex", max_retries: 2, timeout_seconds: 3600 }), {
        env: {}, ...clocked(), subscriptionAdapter: adapter,
      });
    },
  };
  const cells = [];
  for (const [point, action] of Object.entries(invoke)) {
    for (const shape of ["content", "empty", "nontext"]) {
      cells.push({ point, shape, action: () => action(shape) });
    }
  }
  cells.push({
    point: "special-gemini-mixed-parts",
    shape: "content",
    action: async () => dispatchGeneration(request({ provider: "gemini", max_retries: 2, timeout_seconds: 3600 }), {
      env: { GEMINI_API_KEY: "fixture" }, ...clocked(),
      fetch: async () => jsonResponse({
        modelVersion: "fixture/model",
        candidates: [{ content: { parts: [{ text: "Paris" }, { inlineData: { mimeType: "text/plain" } }] }, finishReason: "STOP" }],
        usageMetadata: usageGemini,
      }),
    }),
  });
  cells.push({
    point: "special-gemini-empty-parts",
    shape: "empty",
    action: async () => dispatchGeneration(request({ provider: "gemini", max_retries: 2, timeout_seconds: 3600 }), {
      env: { GEMINI_API_KEY: "fixture" }, ...clocked(),
      fetch: async () => jsonResponse({
        modelVersion: "fixture/model",
        candidates: [{ content: { parts: [] }, finishReason: "STOP" }],
        usageMetadata: usageGemini,
      }),
    }),
  });
  assert.equal(cells.length, 20);
  for (const cell of cells) {
    await t.test(`${cell.point}/${cell.shape}`, async () => {
      const observed = await observedOutcome(cell.action);
      assert.equal(observed.kind, cell.shape);
      assert.equal(observed.attempts, cell.shape === "empty" ? 3 : 1);
      if (cell.point === "special-gemini-mixed-parts") assert.equal(observed.text, "Paris");
      if (cell.shape === "nontext") assert.notEqual(observed.failureClass, "vendor-error");
    });
  }
});

test("R033-H24 Gemini thought parts never reach the answer or the stream", async (t) => {
  const reasoning = "Goal: correct the OCR. Background sign SPICY TUNA -> EXCLUDE.";
  const answer = "#글쓰기";
  const gemini = (overrides = {}) => request({ provider: "gemini", timeout_seconds: 3600, ...overrides });
  const reply = (parts) => ({ modelVersion: "fixture/model", candidates: [{ content: { parts }, finishReason: "STOP" }] });

  await t.test("non-stream drops the thought part", async () => {
    const result = await dispatchGeneration(gemini(), {
      env: { GEMINI_API_KEY: "fixture" },
      fetch: async () => jsonResponse(reply([{ text: reasoning, thought: true }, { text: answer }])),
    });
    assert.equal(result.text, answer);
  });

  await t.test("stream drops thought events from the text and from onChunk", async () => {
    const published = [];
    const result = await dispatchGeneration(gemini({ stream: true }), {
      env: { GEMINI_API_KEY: "fixture" },
      onChunk: (chunk) => published.push(chunk),
      fetch: async () => sseResponse([
        { modelVersion: "fixture/model", candidates: [{ content: { parts: [{ text: reasoning, thought: true }] } }] },
        reply([{ text: answer }]),
      ]),
    });
    assert.equal(result.text, answer);
    assert.equal(published.join(""), answer);
  });

  await t.test("thought-only reply is an empty response, not a success", async () => {
    const observed = await observedOutcome(() => dispatchGeneration(gemini(), {
      env: { GEMINI_API_KEY: "fixture" },
      fetch: async () => jsonResponse(reply([{ text: reasoning, thought: true }])),
    }));
    assert.equal(observed.kind, "empty");
  });

  await t.test("thought-only stream is a retried empty response and publishes nothing", async () => {
    const published = [];
    const observed = await observedOutcome(() => dispatchGeneration(gemini({ stream: true, max_retries: 1 }), {
      env: { GEMINI_API_KEY: "fixture" },
      sleep: async () => {},
      onChunk: (chunk) => published.push(chunk),
      fetch: async () => sseResponse([reply([{ text: reasoning, thought: true }])]),
    }));
    assert.equal(observed.kind, "empty");
    assert.equal(observed.attempts, 2);
    assert.equal(published.join(""), "");
  });

  await t.test("thoughtSignature alone is an answer, and non-object parts stay harmless", async () => {
    const result = await dispatchGeneration(gemini(), {
      env: { GEMINI_API_KEY: "fixture" },
      fetch: async () => jsonResponse(reply([{ text: answer, thoughtSignature: "sig" }, "oops", null, { text: 7 }])),
    });
    assert.equal(result.text, answer);
  });
});

test("C-5: API completion limits remain byte-for-byte constant and CLI receipts declare non-application", async () => {
  const observed = [];
  let calls = 0;
  await dispatchGeneration(request({ max_completion_tokens: 987, max_retries: 2 }), {
    env: environment(), sleep: async () => {},
    openAiAdapter: async (_config, value) => {
      observed.push(value.maxCompletionTokens);
      calls += 1;
      if (calls < 3) throw new GenerationDispatchError("server", { statusCode: 500, failureClass: "vendor-error", failureActor: "vendor", remedy: "retry" });
      return successfulResult();
    },
  });
  assert.deepEqual(observed, [987, 987, 987]);

  let subscriptionOptions;
  const adapter = createSubscriptionAdapter(async (options) => {
    subscriptionOptions = options;
    writeFileSync(options.out, "fixture", "utf8");
    writeFileSync(options.receipt ?? join(dirname(options.out), "receipt.jsonl"), `${JSON.stringify({ vendorUsage: { inputTokens: 3, outputTokens: 1, totalTokens: 4 } })}\n`, "utf8");
    return 0;
  });
  await adapter({ provider: "codex", model: "fixture/model" }, { system: "", user: "x", maxCompletionTokens: 987, timeoutSeconds: 10, lensId: null }, { env: {} });
  assert.deepEqual(subscriptionOptions.completionTokenLimit, { requested: 987, status: "not-applicable-cli" });
});

test("C-6/C-7/C-8: HTTP raw and portable receipts carry attempts, transport identity, and lens identity", async () => {
  const root = temporaryRoot("second-opinion-http-receipts");
  const requestPath = join(root, "request.json");
  const responsePath = join(root, "response.json");
  const raw = join(root, "raw.jsonl");
  const portable = join(root, "portable.jsonl");
  writeFileSync(requestPath, JSON.stringify(request({ lens_id: "lens-fixture", max_retries: 1 })), "utf8");
  const stderr = memoryWriter();
  let clock = 0;
  let fetches = 0;
  const status = await executeGenerationCli(["--request-json", requestPath, "--response-json", responsePath], {
    env: environment({ SECOND_OPINION_RECEIPT: raw, SECOND_OPINION_PORTABLE_RECEIPT: portable }),
    stderr: stderr.stream,
    now: () => clock,
    random: () => 1,
    sleep: async (milliseconds) => { clock += milliseconds; },
    fetch: async () => {
      fetches += 1;
      return fetches === 1 ? new Response("temporary", { status: 500 })
        : jsonResponse({ model: "fixture/model", choices: [{ message: { content: "fixture" }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } });
    },
  });
  assert.equal(status, 0, stderr.value());
  const [rawRow] = rows(raw);
  const [portableRow] = rows(portable);
  for (const row of [rawRow, portableRow]) {
    assert.equal(row.transport, "api");
    assert.equal(row.vendor, null);
    assert.equal(row.provider, "nvidia_nim");
    assert.equal(row.lensId, "lens-fixture");
    assert.equal(row.attempts, 2);
    assert.deepEqual(row.attemptWaitsMs, [0, 2000]);
    assert.equal(row.successfulAttempt, 2);
  }
  assert.equal(rawRow.pid, null);
  assert.equal(rawRow.argv, null);
  assert.equal(rawRow.executable, null);
  assert.deepEqual(VENDORS, ["codex", "agy", "claude", "grok", "devin"]);

  const brief = join(root, "brief.md");
  const cliRaw = join(root, "cli-raw.jsonl");
  const cliPortable = join(root, "cli-portable.jsonl");
  writeFileSync(brief, "fixture", "utf8");
  assert.equal(await executeCli(["--vendor", "codex", "--operation", "text", "--brief", brief, "--lens-id", "cli-lens", "--dry-run"], {
    cwd: root, stderr: memoryWriter().stream, env: { SECOND_OPINION_RECEIPT: cliRaw, SECOND_OPINION_PORTABLE_RECEIPT: cliPortable },
  }), 0);
  for (const row of [rows(cliRaw)[0], rows(cliPortable)[0]]) {
    assert.equal(row.transport, "cli");
    assert.equal(row.vendor, "codex");
    assert.equal(row.provider, null);
    assert.equal(row.lensId, "cli-lens");
  }

  const nullRaw = join(root, "null-raw.jsonl");
  const nullPortable = join(root, "null-portable.jsonl");
  writeApiDispatchReceipts(memoryWriter().stream, {
    provider: "nvidia_nim", model: "fixture/model", attempts: 1,
    attemptLog: [{ attempt: 1, waitedMs: 0, outcome: "success", failureClass: null }],
    successfulAttempt: 1, maxCompletionTokens: 73, usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
  }, 0, Date.now(), { SECOND_OPINION_RECEIPT: nullRaw, SECOND_OPINION_PORTABLE_RECEIPT: nullPortable });
  assert.equal(rows(nullRaw)[0].lensId, null);
  assert.equal(rows(nullPortable)[0].lensId, null);
});

test("H-1/H-2 receipts place requested and executed evidence side by side", async () => {
  const root = temporaryRoot("second-opinion-h11-evidence");
  const requestPath = join(root, "request.json");
  const responsePath = join(root, "response.json");
  const apiRaw = join(root, "api-raw.jsonl");
  const apiPortable = join(root, "api-portable.jsonl");
  const system = "system-한글";
  const user = "user-🙂";
  writeFileSync(requestPath, JSON.stringify(request({
    system,
    user,
    prompt_source: "lens-body/contract-v4",
  })), "utf8");
  assert.equal(await executeGenerationCli(["--request-json", requestPath, "--response-json", responsePath], {
    env: environment({ SECOND_OPINION_RECEIPT: apiRaw, SECOND_OPINION_PORTABLE_RECEIPT: apiPortable }),
    stderr: memoryWriter().stream,
    fetch: async () => jsonResponse({
      model: "fixture/model",
      choices: [{ message: { content: "fixture" }, finish_reason: "length" }],
      incomplete_details: { reason: "max_output_tokens" },
      usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
    }),
  }), 0);
  const response = JSON.parse(readFileSync(responsePath, "utf8"));
  assert.equal(response.finish_reason, "length");
  assert.equal(response.finishReason, null);
  assert.deepEqual(response.incomplete_details, { reason: "max_output_tokens" });
  assert.equal(response.truncated_suspected, true);

  const expectedPromptBytes = Buffer.byteLength(`${system}${user}`, "utf8");
  for (const row of [rows(apiRaw)[0], rows(apiPortable)[0]]) {
    assert.equal(row.modelReported, "observed");
    assert.equal(row.effortRequested, null);
    assert.equal(row.truncatedSuspected, true);
    assert.equal(row.promptSource, "lens-body/contract-v4");
    assert.equal(row.promptBytes, expectedPromptBytes);
    assert.equal(row.finish_reason, "length");
    assert.equal(row.finishReason, null);
    assert.deepEqual(row.incomplete_details, { reason: "max_output_tokens" });
    assert.equal(row.attempts, response.attempts);
  }

  const noUsageRequest = join(root, "no-usage-request.json");
  const noUsageResponse = join(root, "no-usage-response.json");
  const noUsageRaw = join(root, "no-usage-raw.jsonl");
  const noUsagePortable = join(root, "no-usage-portable.jsonl");
  writeFileSync(noUsageRequest, JSON.stringify(request()), "utf8");
  assert.equal(await executeGenerationCli(["--request-json", noUsageRequest, "--response-json", noUsageResponse], {
    env: environment({ SECOND_OPINION_RECEIPT: noUsageRaw, SECOND_OPINION_PORTABLE_RECEIPT: noUsagePortable }),
    stderr: memoryWriter().stream,
    fetch: async () => jsonResponse({
      model: "fixture/model",
      choices: [{ message: { content: "attributed without usage" }, finish_reason: "stop" }],
    }),
  }), 0);
  assert.equal(JSON.parse(readFileSync(noUsageResponse, "utf8")).usage, null);
  for (const row of [rows(noUsageRaw)[0], rows(noUsagePortable)[0]]) {
    assert.equal(row.modelReported, "observed");
    assert.equal(row.vendorUsage, null);
    assert.equal(row.vendorUsageStatus, "not-reported");
  }

  const brief = join(root, "brief.md");
  const cliRaw = join(root, "cli-raw.jsonl");
  const cliPortable = join(root, "cli-portable.jsonl");
  writeFileSync(brief, "fixture", "utf8");
  const stdout = memoryWriter();
  assert.equal(await executeCli([
    "--vendor", "codex", "--operation", "text", "--brief", brief,
    "--model", "fixture-model", "--effort", "light", "--dry-run",
  ], {
    cwd: root,
    stdout: stdout.stream,
    stderr: memoryWriter().stream,
    env: { SECOND_OPINION_RECEIPT: cliRaw, SECOND_OPINION_PORTABLE_RECEIPT: cliPortable },
  }), 0);
  const cliRow = rows(cliRaw)[0];
  assert.equal(cliRow.effortRequested, "light");
  assert.equal(cliRow.effort, "low");
  assert.equal(cliRow.modelReported, "none");
  assert.equal(cliRow.executable, "codex");
  assert.deepEqual(cliRow.argv, JSON.parse(stdout.value()).argv);
  assert.equal(cliRow.promptBytes, 0, "dry-run transmits no prompt bytes");
  const apiRow = rows(apiRaw)[0];
  assert.deepEqual(
    Object.keys(apiRow).filter((key) => key !== "retryAfter").sort(),
    Object.keys(cliRow).filter((key) => key !== "isolationNotice").sort(),
    "the API-only Retry-After observation must not change CLI receipt schemas",
  );
  assert.equal(cliRow.isolationNotice, "격리 없음");
  assert.equal(Object.hasOwn(cliRow, "retryAfter"), false);
  assert.deepEqual(apiRow.retryAfter, { observed: false, value: null });
  assert.equal(apiRow.executable, null);
  assert.equal(apiRow.argv, null);
  for (const row of [cliRow, apiRow]) assert.equal(row.executable === null, row.transport === "api");
  for (const locator of ["argv", "executable"]) assert.equal(Object.hasOwn(rows(cliPortable)[0], locator), false);
});

test("H-2 argv evidence is measured and credential-redacted in every observable sink", async () => {
  const root = temporaryRoot("second-opinion-h11-argv-redaction");
  const brief = join(root, "brief.md");
  const raw = join(root, "raw.jsonl");
  const portable = join(root, "portable.jsonl");
  const sentinel = "R033_H11_ARGV_SECRET_8f5d6c4b";
  writeFileSync(brief, "fixture", "utf8");
  const stdout = memoryWriter();
  const stderr = memoryWriter();
  assert.equal(await executeCli([
    "--vendor", "codex", "--operation", "text", "--brief", brief,
    "--model", sentinel, "--effort", "high", "--dry-run",
  ], {
    cwd: root,
    stdout: stdout.stream,
    stderr: stderr.stream,
    env: {
      H11_TEST_API_KEY: sentinel,
      SECOND_OPINION_RECEIPT: raw,
      SECOND_OPINION_PORTABLE_RECEIPT: portable,
    },
  }), 0);
  for (const sink of [stdout.value(), stderr.value(), readFileSync(raw, "utf8"), readFileSync(portable, "utf8")]) {
    assert.equal(sink.includes(sentinel), false);
  }
  assert.equal(rows(raw)[0].argv.includes("[REDACTED]"), true);
});

test("H-1 budget rejection keeps response and receipt attempts equal", async () => {
  const root = temporaryRoot("second-opinion-h11-attempts");
  const requestPath = join(root, "request.json");
  const responsePath = join(root, "response.json");
  const raw = join(root, "raw.jsonl");
  writeFileSync(requestPath, JSON.stringify(request({ budget: { max_attempts: 1 } })), "utf8");
  assert.equal(await executeGenerationCli(["--request-json", requestPath, "--response-json", responsePath], {
    env: environment({ SECOND_OPINION_RECEIPT: raw }), stderr: memoryWriter().stream,
  }), 2);
  assert.equal(JSON.parse(readFileSync(responsePath, "utf8")).attempts, 1);
  assert.equal(rows(raw)[0].attempts, 1);
});

test("H-5 C-2 persisted attempt waits are measured rather than copied from the backoff plan", async () => {
  const root = temporaryRoot("second-opinion-h11-measured-waits");
  const requestPath = join(root, "request.json");
  const responsePath = join(root, "response.json");
  const raw = join(root, "raw.jsonl");
  writeFileSync(requestPath, JSON.stringify(request({ max_retries: 1, timeout_seconds: 3600 })), "utf8");
  let clock = 0;
  let calls = 0;
  assert.equal(await executeGenerationCli(["--request-json", requestPath, "--response-json", responsePath], {
    env: environment({ SECOND_OPINION_RECEIPT: raw }),
    stderr: memoryWriter().stream,
    now: () => clock,
    random: () => 1,
    sleep: async (milliseconds) => { clock += milliseconds + 11; },
    fetch: async () => {
      calls += 1;
      return calls === 1
        ? new Response("temporary", { status: 500 })
        : jsonResponse({
          model: "fixture/model",
          choices: [{ message: { content: "fixture" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
        });
    },
  }), 0);
  const [row] = rows(raw);
  assert.deepEqual(row.attemptWaitsMs, [0, 2011]);
  assert.notDeepEqual(row.attemptWaitsMs, [0, 2000], "planned waits must not masquerade as observed waits");
});

test("C-9: budget is rejected, fallback_chain is absent, and attempts is always present", async () => {
  const root = temporaryRoot("second-opinion-schema");
  const requestPath = join(root, "request.json");
  const responsePath = join(root, "response.json");
  writeFileSync(requestPath, JSON.stringify(request({ budget: { max_attempts: 2 } })), "utf8");
  const status = await executeGenerationCli(["--request-json", requestPath, "--response-json", responsePath], {
    env: environment(), stderr: memoryWriter().stream,
  });
  assert.equal(status, 2);
  const failure = JSON.parse(readFileSync(responsePath, "utf8"));
  assert.equal(failure.error, "invalid_request");
  assert.equal(failure.attempts, 1);
  assert.equal(Object.hasOwn(failure, "fallback_chain"), false);

  const success = await dispatchGeneration(request(), { env: environment(), openAiAdapter: async () => successfulResult() });
  assert.equal(success.attempts, 1);
  assert.equal(Object.hasOwn(success, "fallback_chain"), false);
  for (const invalid of [request({ max_retries: 17 }), request({ lens_id: "x".repeat(65) })]) {
    const error = await rejected(() => dispatchGeneration(invalid, { env: environment() }));
    assert.equal(error.code, "invalid_request");
  }
});

test("C-10: the 16 MiB accepted buffer fails permanently and publishes no losing chunk", async () => {
  let calls = 0;
  const published = [];
  const oversized = "x".repeat(MAX_ACCEPTED_RESPONSE_BYTES + 1);
  const error = await rejected(() => dispatchGeneration(request({ stream: true, max_retries: 16 }), {
    env: environment(), onChunk: (chunk) => published.push(chunk), sleep: async () => {},
    openAiAdapter: async (_config, _request, deps) => {
      calls += 1;
      deps.onChunk(oversized);
      return successfulResult();
    },
  }));
  assert.equal(MAX_ACCEPTED_RESPONSE_BYTES, 16 * 1024 * 1024);
  assert.equal(error.failureClass, "oversized-response");
  assert.equal(calls, 1);
  assert.deepEqual(published, []);
});

test("C-11: receipt resolution is env over config over none and malformed config is fail-open", () => {
  const root = temporaryRoot("second-opinion-config");
  const config = join(root, "config.json");
  const configRaw = join(root, "config-raw.jsonl");
  const configPortable = join(root, "config-portable.jsonl");
  writeFileSync(config, JSON.stringify({ receipt: configRaw, portableReceipt: configPortable }), "utf8");
  assert.deepEqual(resolveReceiptSinks({}, config), { receipt: configRaw, portableReceipt: configPortable });
  const envRaw = join(root, "env-raw.jsonl");
  assert.deepEqual(resolveReceiptSinks({ SECOND_OPINION_RECEIPT: envRaw }, config), { receipt: envRaw, portableReceipt: configPortable });
  writeFileSync(config, "{broken", "utf8");
  assert.deepEqual(resolveReceiptSinks({}, config), { receipt: undefined, portableReceipt: undefined });
  assert.deepEqual(resolveReceiptSinks({}, join(root, "missing.json")), { receipt: undefined, portableReceipt: undefined });

  const home = join(root, "home");
  const homeConfig = join(home, ".second-opinion", "config.json");
  const brief = join(root, "brief.md");
  const configuredReceipt = join(root, "configured.jsonl");
  mkdirSync(dirname(homeConfig), { recursive: true });
  writeFileSync(brief, "fixture", "utf8");
  writeFileSync(configuredReceipt, "preserve", "utf8");
  writeFileSync(homeConfig, JSON.stringify({ receipt: configuredReceipt }), "utf8");
  // A codex call keeps this home's model catalog current even without --model; a
  // fresh one here keeps it from starting a refresh against the real vendors.
  emptyModelCatalog(home);
  const cleanEnv = { ...process.env, HOME: home, USERPROFILE: home };
  for (const key of Object.keys(cleanEnv)) if (/^SECOND_OPINION_(?:PORTABLE_)?RECEIPT$/i.test(key)) delete cleanEnv[key];
  const dispatchPath = fileURLToPath(new URL("./dispatch.mjs", import.meta.url));
  const collision = spawnSync(process.execPath, [dispatchPath, "--vendor", "codex", "--operation", "text", "--brief", brief, "--out", configuredReceipt, "--dry-run"], { cwd: root, env: cleanEnv, encoding: "utf8" });
  assert.equal(collision.status, 2, collision.stderr);
  assert.equal(readFileSync(configuredReceipt, "utf8"), "preserve");
  writeFileSync(homeConfig, "{broken", "utf8");
  const failOpen = spawnSync(process.execPath, [dispatchPath, "--vendor", "codex", "--operation", "text", "--brief", brief, "--dry-run"], { cwd: root, env: cleanEnv, encoding: "utf8" });
  assert.equal(failOpen.status, 0, failOpen.stderr);
});

test("H-4/H-5 C-6 receipt config is resolved once across present and absent branches", async () => {
  const root = temporaryRoot("second-opinion-h11-config-guard");
  const configPath = join(root, "config.json");
  const safeReceipt = join(root, "safe.jsonl");
  const changedReceipt = join(root, "changed.jsonl");
  const brief = join(root, "brief.md");
  const out = join(root, "out.txt");
  writeFileSync(brief, "fixture", "utf8");
  writeFileSync(configPath, JSON.stringify({ receipt: safeReceipt }), "utf8");
  const mutatePresent = () => fakeChild((child) => {
    writeFileSync(configPath, JSON.stringify({ receipt: changedReceipt }), "utf8");
    child.stdin.on("end", () => queueMicrotask(() => child.emit("close", 0, null)));
    child.stdin.resume();
  });
  assert.equal(await run({
    vendor: "codex", operation: "text", mode: "default", brief, cwd: root,
    model: "fixture", effort: "high", inputs: [], timeout: 2, out, dryRun: false,
  }, {
    spawn: mutatePresent,
    stderr: memoryWriter().stream,
    env: {},
    receiptConfigPath: configPath,
  }), 0);
  assert.equal(rows(safeReceipt).length, 1);
  assert.equal(existsSync(changedReceipt), false, "post-guard config change must not redirect the write");

  rmSync(configPath, { force: true });
  const createdAfterGuard = join(root, "created-after-guard.jsonl");
  const mutateAbsent = () => fakeChild((child) => {
    writeFileSync(configPath, JSON.stringify({ receipt: createdAfterGuard }), "utf8");
    child.stdin.on("end", () => queueMicrotask(() => child.emit("close", 0, null)));
    child.stdin.resume();
  });
  assert.equal(await run({
    vendor: "codex", operation: "text", mode: "default", brief, cwd: root,
    model: "fixture", effort: "high", inputs: [], timeout: 2, dryRun: false,
  }, {
    spawn: mutateAbsent,
    stderr: memoryWriter().stream,
    env: {},
    receiptConfigPath: configPath,
  }), 0);
  assert.equal(existsSync(createdAfterGuard), false, "an absent guarded sink must remain absent for this dispatch");

  const subscriptionSafeReceipt = join(root, "subscription-safe.jsonl");
  const subscriptionChangedReceipt = join(root, "subscription-changed.jsonl");
  const requestPath = join(root, "subscription-request.json");
  const responsePath = join(root, "subscription-response.json");
  const codexHome = join(root, "codex-home");
  const sessionId = "00000000-0000-0000-0000-000000000042";
  const sessionRoot = join(codexHome, "sessions", "2026", "08", "15");
  mkdirSync(sessionRoot, { recursive: true });
  writeFileSync(join(sessionRoot, `rollout-fixture-${sessionId}.jsonl`), `${JSON.stringify({
    payload: { type: "token_count", info: { total_token_usage: { input_tokens: 3, cached_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0, total_tokens: 4 } } },
  })}\n`, "utf8");
  writeFileSync(configPath, JSON.stringify({ receipt: subscriptionSafeReceipt }), "utf8");
  writeFileSync(requestPath, JSON.stringify(request({ provider: "codex", model: "gpt-5.6-luna", timeout_seconds: 30 })), "utf8");
  assert.equal(await executeGenerationCli(["--request-json", requestPath, "--response-json", responsePath], {
    env: { CODEX_HOME: codexHome },
    stderr: memoryWriter().stream,
    receiptConfigPath: configPath,
    runSubscription: async (options, runDeps) => {
      writeFileSync(configPath, JSON.stringify({ receipt: subscriptionChangedReceipt }), "utf8");
      return await run(options, {
        ...runDeps,
        receiptConfigPath: configPath,
        spawn: () => fakeChild((child) => {
          child.stdin.on("end", () => {
            child.stdout.end("fixture");
            child.stderr.end(`session id: ${sessionId}\n`);
            queueMicrotask(() => child.emit("close", 0, null));
          });
          child.stdin.resume();
        }),
      });
    },
  }), 0);
  assert.equal(rows(subscriptionSafeReceipt).length, 1, "subscription writes only the generation-approved sink snapshot");
  assert.equal(existsSync(subscriptionChangedReceipt), false, "a post-generation-guard config change must not redirect subscription writes");
});

test("H-7 D-2 contract defaults do not emit the conditional retry-plan warning", async () => {
  const stderr = memoryWriter();
  const result = await dispatchGeneration({
    schema_version: 1,
    operation: "generate",
    provider: "nvidia_nim",
    model: "fixture/model",
    user: "fixture",
  }, {
    env: environment(),
    stderr: stderr.stream,
    openAiAdapter: async () => successfulResult(),
  });
  assert.equal(result.text, "fixture");
  assert.doesNotMatch(stderr.value(), /retry plan worst-case/);
});

test("H-4/H-5 C-5 a real child process keeps the timeout chain alive and returns 124", async () => {
  const root = temporaryRoot("second-opinion-h11-real-timeout");
  const brief = join(root, "brief.md");
  const raw = join(root, "raw.jsonl");
  writeFileSync(brief, "fixture", "utf8");
  let dispatched;
  const spawnActual = (executable, argv, options) => {
    dispatched = { executable, argv };
    return spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], options);
  };
  const started = Date.now();
  const exit = await run({
    vendor: "codex", operation: "text", mode: "default", brief, cwd: root,
    model: "fixture", effort: "high", inputs: [], timeout: 1, killGraceMs: 0, reapMs: 500, dryRun: false,
  }, {
    spawn: spawnActual,
    stderr: memoryWriter().stream,
    env: { SECOND_OPINION_RECEIPT: raw },
  });
  assert.equal(exit, 124);
  assert.ok(Date.now() - started >= 900);
  const timeoutReceipt = rows(raw)[0];
  assert.equal(timeoutReceipt.exit, "timeout");
  assert.equal(timeoutReceipt.executable, dispatched.executable);
  assert.deepEqual(timeoutReceipt.argv, dispatched.argv);
  assert.equal(timeoutReceipt.promptBytes, Buffer.byteLength("fixture", "utf8"));
  assert.ok(timeoutReceipt.argv.length > 0, "the actual CLI axis must be recorded in the receipt");
});

test("H-5 C-8 exit-code assertions distinguish 0, 2, 3, 4, and 124", async () => {
  const root = temporaryRoot("second-opinion-h11-exit-axis");
  const brief = join(root, "brief.md");
  writeFileSync(brief, "fixture", "utf8");
  const base = {
    vendor: "codex", operation: "text", mode: "default", brief, cwd: root,
    model: "fixture", effort: "high", inputs: [], timeout: 1, dryRun: false,
  };
  const exits = [];
  exits.push(await run({ ...base, dryRun: true }, { stderr: memoryWriter().stream, env: {} }));
  exits.push(await executeCli(["--unknown"], { cwd: root, stderr: memoryWriter().stream, env: {} }));
  exits.push(await run(base, {
    spawn: () => { throw Object.assign(new Error("spawn"), { code: "EFAIL" }); },
    stderr: memoryWriter().stream,
    env: {},
  }));
  exits.push(await run({ ...base, mode: "review" }, {
    spawn: () => fakeChild((child) => {
      child.stdin.on("end", () => queueMicrotask(() => child.emit("close", 0, null)));
      child.stdin.resume();
    }),
    stderr: memoryWriter().stream,
    env: {},
  }));
  exits.push(await run({ ...base, killGraceMs: 0, reapMs: 0 }, {
    spawn: () => fakeChild(() => {}),
    stderr: memoryWriter().stream,
    env: {},
  }));
  assert.deepEqual(exits, [0, 2, 3, 4, 124]);
});

test("P0 subprocess generation entrypoint returns invalid_request instead of deadlocking", () => {
  const root = temporaryRoot("second-opinion-generation-entrypoint");
  const home = join(root, "home");
  const requestPath = join(root, "request.json");
  const responsePath = join(root, "response.json");
  mkdirSync(home, { recursive: true });
  writeFileSync(requestPath, JSON.stringify(request({ budget: { max_provider_attempts: 1 } })), "utf8");
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  for (const key of Object.keys(env)) if (/^SECOND_OPINION_(?:PORTABLE_)?RECEIPT$/i.test(key)) delete env[key];
  const dispatchPath = fileURLToPath(new URL("./dispatch.mjs", import.meta.url));
  const dispatchSource = readFileSync(dispatchPath, "utf8");
  assert.doesNotMatch(dispatchSource, /^\s*await\s+main\s*\(/m, "dispatch entrypoint must not use top-level await");
  assert.match(dispatchSource, /^if \(invokedAsMain\(\)\) main\(\)\.catch\(\(error\) => \{ process\.exitCode = 1; console\.error\(error\); \}\);$/m);
  const result = spawnSync(process.execPath, [dispatchPath, "--request-json", requestPath, "--response-json", responsePath], {
    cwd: root, env, encoding: "utf8", timeout: 10_000, shell: false, windowsHide: true,
  });
  assert.equal(result.status, 2, result.stderr);
  assert.doesNotMatch(result.stderr, /unsettled top-level await/i);
  const response = JSON.parse(readFileSync(responsePath, "utf8"));
  assert.equal(response.error, "invalid_request");
  assert.equal(response.failureClass, "bad-invocation");
});

test("GLOBAL-1/H-5 C-7 subprocess CLI receipts preserve the repository-owned 0.9.6 baseline", () => {
  const root = temporaryRoot("second-opinion-cli-entrypoints");
  const home = join(root, "home");
  const configPath = join(home, ".second-opinion", "config.json");
  const brief = join(root, "brief.md");
  const current = fileURLToPath(new URL("./dispatch.mjs", import.meta.url));
  const lensId = "r033-h10-subprocess-lens";
  const fixtures = [
    { vendor: "codex", extra: ["--model", "fixture-codex-model", "--effort", "high"], useConfig: true },
    { vendor: "agy", extra: ["--model", "Gemini 3.5 Flash (High)"], useConfig: false },
    { vendor: "claude", extra: ["--model", "opus", "--effort", "high", "--out", join(root, "claude-out.json"), "--err", join(root, "claude-err.txt")], useConfig: false },
    { vendor: "devin", extra: ["--model", "swe-2-max"], useConfig: false },
  ];
  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(brief, "fixture", "utf8");
  // The baseline predates model-name resolution, so these calls keep the names
  // they were given: a fresh, empty catalog, not a missing one that agy and claude
  // would refresh from the real vendors inside the call.
  emptyModelCatalog(home);

  const baseEnv = { ...process.env, HOME: home, USERPROFILE: home };
  for (const key of Object.keys(baseEnv)) if (/^SECOND_OPINION_(?:PORTABLE_)?RECEIPT$/i.test(key)) delete baseEnv[key];
  for (const fixture of fixtures) {
    const raw = join(root, `${fixture.vendor}-raw.jsonl`);
    const portable = join(root, `${fixture.vendor}-portable.jsonl`);
    if (fixture.useConfig) writeFileSync(configPath, JSON.stringify({ receipt: raw, portableReceipt: portable }), "utf8");
    const args = ["--vendor", fixture.vendor, "--operation", "text", "--brief", brief, ...fixture.extra, "--lens-id", lensId, "--dry-run"];
    const currentEnv = fixture.useConfig
      ? baseEnv
      : { ...baseEnv, SECOND_OPINION_RECEIPT: raw, SECOND_OPINION_PORTABLE_RECEIPT: portable };
    const actual = spawnSync(process.execPath, [current, ...args], {
      cwd: root, env: currentEnv, encoding: "utf8", timeout: 10_000, shell: false, windowsHide: true,
    });
    assert.equal(actual.status, 0, `${fixture.vendor} current: ${actual.stderr}`);
    const rawRows = rows(raw), portableRows = rows(portable);
    assert.equal(rawRows.length, 1, `${fixture.vendor} raw rows`);
    assert.equal(portableRows.length, 1, `${fixture.vendor} portable rows`);
    const rawRow = rawRows[0], portableRow = portableRows[0];
    const modelIndex = args.indexOf("--model");
    const effortIndex = args.indexOf("--effort");
    const outIndex = args.indexOf("--out");
    const errIndex = args.indexOf("--err");
    const repositoryBaseline = {
      schemaVersion: 1,
      vendor: fixture.vendor,
      operation: "text",
      requestedMode: "default",
      effectiveMode: "default",
      inputProfile: "none",
      modelRequested: modelIndex >= 0 ? args[modelIndex + 1] : null,
      model: modelIndex >= 0 ? args[modelIndex + 1] : null,
      effort: effortIndex >= 0 ? args[effortIndex + 1] : null,
      exit: 0,
      invoked: false,
      cwd: root,
      outPath: outIndex >= 0 ? args[outIndex + 1] : null,
      errPath: errIndex >= 0 ? args[errIndex + 1] : null,
      vendorUsage: null,
      vendorUsageStatus: "not-invoked",
      outputCheckStatus: "not-requested",
      outputChecks: null,
    };
    for (const [key, value] of Object.entries(repositoryBaseline)) {
      assert.equal(Object.hasOwn(rawRow, key), true, `${fixture.vendor} missing repository baseline field ${key}`);
      assert.deepEqual(rawRow[key], value, `${fixture.vendor}.${key}`);
    }
    assert.deepEqual(
      { transport: rawRow.transport, vendor: rawRow.vendor, provider: rawRow.provider, lensId: rawRow.lensId },
      { transport: "cli", vendor: fixture.vendor, provider: null, lensId },
    );
    assert.deepEqual(
      { transport: portableRow.transport, vendor: portableRow.vendor, provider: portableRow.provider, lensId: portableRow.lensId },
      { transport: "cli", vendor: fixture.vendor, provider: null, lensId },
    );
    for (const locator of ["cwd", "outPath", "errPath", "pid", "argv", "executable"]) {
      assert.equal(Object.hasOwn(portableRow, locator), false, `${fixture.vendor} portable leaked ${locator}`);
    }
  }
});

test("C-13: a UTF-8 BOM does not hide the first provider environment key", () => {
  const root = temporaryRoot("second-opinion-bom");
  const envFile = join(root, "provider.env");
  writeFileSync(envFile, "\uFEFFNVIDIA_NIM_API_KEY=first-value\nNVIDIA_NIM_MODEL=fixture/model\n", "utf8");
  const loaded = loadProviderEnvironment(envFile, {});
  assert.equal(loaded.NVIDIA_NIM_API_KEY, "first-value");
  assert.equal(Object.hasOwn(loaded, "\uFEFFNVIDIA_NIM_API_KEY"), false);
});

test("H-9 probe reports each configured provider through request-json without cache or replacement selection", async () => {
  const root = temporaryRoot("second-opinion-h11-probe");
  const raw = join(root, "raw.jsonl");
  const portable = join(root, "portable.jsonl");
  const config = validateProbeConfig({
    schema_version: 1,
    providers: [
      { provider: "nvidia_nim", model: "fixture/model" },
      { provider: "gemini", model: "fixture/model" },
    ],
  }, root);
  let clock = 100;
  const stderr = memoryWriter();
  const probeRootsBefore = new Set(readdirSync(tmpdir()).filter((name) => name.startsWith("second-opinion-provider-probe-")));
  const probeRows = await runProviderProbe(config, {
    now: () => { clock += 5; return clock; },
    env: {
      NVIDIA_NIM_API_KEY: "fixture",
      GEMINI_API_KEY: "fixture",
      SECOND_OPINION_RECEIPT: raw,
      SECOND_OPINION_PORTABLE_RECEIPT: portable,
    },
    stderr: stderr.stream,
    generationDeps: {
      fetch: async (url) => url.includes("generativelanguage.googleapis.com")
        ? jsonResponse({
          modelVersion: "fixture/model",
          candidates: [{ content: { parts: [{ text: "OK" }] }, finishReason: "STOP" }],
          usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1, totalTokenCount: 4 },
        })
        : new Response("gone", { status: 410 }),
    },
  });
  assert.deepEqual(probeRows, [
    { provider: "nvidia_nim", model: "fixture/model", status: "http-410", durationMs: 5, failureClass: "model-unavailable" },
    { provider: "gemini", model: "fixture/model", status: "ok", durationMs: 5, failureClass: null },
  ]);
  assert.equal(rows(raw).length, 2, "one ordinary raw receipt per request-json probe");
  assert.equal(rows(portable).length, 2, "one ordinary portable receipt per request-json probe");
  assert.deepEqual(readdirSync(root).sort(), ["portable.jsonl", "raw.jsonl"]);
  assert.equal(readdirSync(tmpdir()).filter((name) => name.startsWith("second-opinion-provider-probe-")).every((name) => probeRootsBefore.has(name)), true, "probe work directories must not remain after execution");
  for (const row of probeRows) {
    assert.deepEqual(Object.keys(row), ["provider", "model", "status", "durationMs", "failureClass"]);
    assert.equal(Object.hasOwn(row, "replacement"), false);
    assert.equal(Object.hasOwn(row, "fallback"), false);
  }
  assert.doesNotMatch(formatProbeTable(probeRows), /replacement|fallback|instead|대체/i);

  const generationSource = readFileSync(fileURLToPath(new URL("./generation-dispatch.mjs", import.meta.url)), "utf8");
  assert.equal(generationSource.includes("provider-probe.mjs"), false, "generation must not import or read provider probe results");
  const generation = await dispatchGeneration(request(), {
    env: environment(),
    openAiAdapter: async () => successfulResult(),
  });
  assert.equal(generation.text, "fixture", "generation must not consult probe results");
});

test("GLOBAL-2 env_file credentials are redacted from API receipt sinks", async () => {
  const root = temporaryRoot("second-opinion-env-file-secret");
  const sentinel = "R033_SENTINEL_ENV_FILE_SECRET_4b1a763e";
  const envFile = join(root, "provider.env");
  const requestPath = join(root, "request.json");
  const responsePath = join(root, "response.json");
  const raw = join(root, "raw.jsonl");
  const portable = join(root, "portable.jsonl");
  const stderr = memoryWriter();
  writeFileSync(envFile, `NVIDIA_NIM_API_KEY=${sentinel}\n`, "utf8");
  writeFileSync(requestPath, JSON.stringify(request({
    model: sentinel,
    prompt_source: sentinel,
    env_file: envFile,
  })), "utf8");

  assert.equal(await executeGenerationCli(["--request-json", requestPath, "--response-json", responsePath], {
    env: { SECOND_OPINION_RECEIPT: raw, SECOND_OPINION_PORTABLE_RECEIPT: portable },
    stderr: stderr.stream,
    fetch: async () => jsonResponse({
      model: sentinel,
      choices: [{ message: { content: "fixture" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
    }),
  }), 0);

  for (const sink of [stderr.value(), readFileSync(raw, "utf8"), readFileSync(portable, "utf8")]) {
    assert.equal(sink.includes(sentinel), false);
  }
  assert.equal(readFileSync(raw, "utf8").includes("[REDACTED]"), true);
  assert.equal(readFileSync(portable, "utf8").includes("[REDACTED]"), true);
});

test("GLOBAL-2: runtime sentinel is absent from stderr, raw, portable, response, out, and err", async () => {
  const root = temporaryRoot("second-opinion-secret");
  const sentinel = "R033_SENTINEL_API_SECRET_71f0b69c";
  const requestPath = join(root, "request.json");
  const responsePath = join(root, "response.json");
  const raw = join(root, "raw.jsonl");
  const portable = join(root, "portable.jsonl");
  const stderr = memoryWriter();
  writeFileSync(requestPath, JSON.stringify(request()), "utf8");
  assert.equal(await executeGenerationCli(["--request-json", requestPath, "--response-json", responsePath], {
    env: environment({ NVIDIA_NIM_API_KEY: sentinel, SECOND_OPINION_RECEIPT: raw, SECOND_OPINION_PORTABLE_RECEIPT: portable }),
    stderr: stderr.stream,
    fetch: async () => new Response("provider rejected credential", { status: 401, headers: { "Retry-After": sentinel } }),
  }), 4);

  const brief = join(root, "brief.md");
  const out = join(root, "out.txt");
  const err = join(root, "err.txt");
  writeFileSync(brief, "fixture", "utf8");
  const child = () => fakeChild((value) => {
    value.stdout.write("safe output");
    value.stderr.write("safe error");
    value.stdout.end();
    value.stderr.end();
    value.stdin.on("end", () => queueMicrotask(() => value.emit("close", 0, null)));
    value.stdin.resume();
  });
  await run({ vendor: "codex", operation: "text", mode: "default", brief, cwd: root, model: "fixture", effort: "high", inputs: [], timeout: 2, out, err, dryRun: false }, {
    spawn: child, stderr: memoryWriter().stream, env: { NVIDIA_NIM_API_KEY: sentinel },
  });
  for (const sink of [stderr.value(), readFileSync(raw, "utf8"), readFileSync(portable, "utf8"), readFileSync(responsePath, "utf8"), readFileSync(out, "utf8"), readFileSync(err, "utf8")]) {
    assert.equal(sink.includes(sentinel), false);
  }
});
