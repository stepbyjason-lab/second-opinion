import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { pbkdf2 } from "node:crypto";
import { fileURLToPath } from "node:url";
import { sameFileIdentity } from "./core/io-guards.mjs";
import { createOutputMarkerCheck } from "./core/output-checks.mjs";
import { CLAUDE_ADAPTER, CLAUDE_FILE_EDIT_TOOLS } from "./adapters/claude.mjs";
import { GROK_ADAPTER } from "./adapters/grok.mjs";
import { finalizeImageGenerateOutputs, recoverSavedImagePathsFromOutput, snapshotImageTargetState } from "./operations/image-generate.mjs";
import { redactArgv, redactEvidenceValue, redactNullable, receiptEvidence } from "./core/receipt.mjs";
import {
  AGY_NATIVE_READONLY_PROFILE,
  CODEX_AUDIO_DISCLOSURE,
  CODEX_VIDEO_DISCLOSURE,
  DEVIN_ISOLATION_CONFIG,
  DEVIN_READONLY_CONFIG,
  GROK_HARNESS_ISOLATION_ENV,
  IMAGE_BACKGROUNDS,
  PolicyError,
  VENDOR_IMAGE_ASPECT_RATIOS,
  applyGrokHarnessIsolationEnv,
  applyVendorHostIsolationEnv,
  buildVendorArgv,
  buildVendorInvocation,
  composeVendorInput,
  detectDirectInference,
  effectiveInputProfile,
  effectiveVendorMode,
  expandImageOutputPaths,
  grokNeedsHarnessIsolation,
  hostIsolationRecord,
  originalImageBackupPath,
  resolveExecutable,
} from "./vendor-policy.mjs";
import { MAX_VENDOR_USAGE_BYTES, agyHeadlessDenial, appendStderrTail, cleanupCodexMediaTempRoot, computeCenterCrop, executeCli, gemini4Request, inspectImageFile, inspectImageHeader, parseAspectRatio, parseCli, resolveCodexModelAlias, resolveModelRoute, resolveVendorForModel, resolveVendorModelAlias, run, splitModelEffort, usageText } from "./dispatch.mjs";
import { GenerationDispatchError, HTTP_PROVIDERS, createSubscriptionAdapter, dispatchGeneration, executeGenerationCli } from "./generation-dispatch.mjs";

const scriptsDirectory = dirname(fileURLToPath(import.meta.url));
const tempDirs = [];
function makeTempDir(prefix, parent = tmpdir()) {
  const dir = mkdtempSync(join(parent, prefix));
  tempDirs.push(dir);
  return dir;
}
process.on("exit", () => {
  for (const dir of tempDirs) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

// A catalog refreshed just now that names no models: fresh, so no call refreshes
// it, and empty, so every --model is left as the caller wrote it.
function emptyModelCatalog(path) {
  mkdirSync(dirname(path), { recursive: true });
  const vendors = Object.fromEntries(["codex", "agy", "claude", "grok"].map((vendor) => [vendor, { available: false, models: [] }]));
  writeFileSync(path, JSON.stringify({ schemaVersion: 1, checkedAt: Date.now(), degraded: false, vendors }));
  return path;
}

// Any call that resolves --model keeps ~/.second-opinion/model-catalog-v1.json
// current, and an old one starts a detached refresh that runs the real vendor
// listings. Tests that do not pass their own catalog would otherwise refresh the
// real one on whoever runs them, so this process's home is a temporary one whose
// catalog is fresh and empty. Tests about the refresh pass their own cache path.
const realHome = homedir();
const isolatedHome = makeTempDir("second-opinion-home-");
emptyModelCatalog(join(isolatedHome, ".second-opinion", "model-catalog-v1.json"));
process.env.HOME = isolatedHome;
process.env.USERPROFILE = isolatedHome;

test("generation retries only the requested provider and reports its exact identity", async () => {
  const calls = [];
  const result = await dispatchGeneration({
    schema_version: 1,
    operation: "generate",
    provider: "nvidia_nim",
    model: "google/gemma-4-31b-it",
    system: "system role",
    user: "user role",
    stream: false,
    max_retries: 1,
  }, {
    env: { NVIDIA_NIM_API_KEY: "fixture", OPENROUTER_API_KEY: "configured-but-forbidden" },
    openAiAdapter: async (config, request) => {
      calls.push({ provider: config.provider, model: config.model, system: request.system, user: request.user });
      if (calls.length === 1) {
        throw Object.assign(new Error("HTTP 429 fixture"), { statusCode: 429, retryable: true });
      }
      return {
        text: "requested-provider body",
        model: "google/gemma-4-31b-it",
        usage: { input_tokens: 7, output_tokens: 3, total_tokens: 10 },
        finishReason: "stop",
      };
    },
  });
  assert.deepEqual(calls.map((call) => call.provider), ["nvidia_nim", "nvidia_nim"]);
  assert.deepEqual(calls.map((call) => [call.system, call.user]), [["system role", "user role"], ["system role", "user role"]]);
  assert.equal(result.provider, "nvidia_nim");
  assert.equal(result.model, "google/gemma-4-31b-it");
  assert.equal(result.model_reported, "observed");
  assert.deepEqual(result.usage, { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 });
  assert.equal(result.attempts, 2);
  assert.equal(Object.hasOwn(result, "fallback_chain"), false);
});

function generationFixtureRequest(provider, overrides = {}) {
  return {
    schema_version: 1,
    operation: "generate",
    provider,
    model: "fixture-model",
    user: "u",
    max_retries: 1,
    timeout_seconds: 400,
    ...overrides,
  };
}

async function captureRejection(action) {
  let caught = null;
  try { await action(); } catch (error) { caught = error; }
  assert.ok(caught, "expected the generation call to reject");
  return caught;
}

function assertEmptyRetry(error, calls) {
  assert.equal(calls, 2);
  assert.equal(error.code, "vendor_error");
  assert.equal(error.failureClass, "vendor-error");
  assert.equal(error.failureActor, "vendor");
  assert.equal(error.attempts, 2);
}

function assertPermanentInvalid(error, calls) {
  assert.equal(calls, 1);
  assert.equal(error.code, "invalid_response");
  assert.equal(error.failureClass, "invalid-response");
  assert.equal(error.failureActor, "vendor");
  assert.equal(error.attempts, 1);
}

test("C-2 rollback guard SSE: parsed empty string retries, absent text is permanent", async () => {
  const run = async (delta) => {
    let calls = 0;
    const error = await captureRejection(() => dispatchGeneration(
      generationFixtureRequest("nvidia_nim", { stream: true }),
      {
        env: { NVIDIA_NIM_API_KEY: "fixture" }, now: () => 0, sleep: async () => {},
        fetch: async () => {
          calls += 1;
          const event = { choices: [{ delta, finish_reason: "stop" }], model: "fixture-model", usage: { prompt_tokens: 1, completion_tokens: 0, total_tokens: 1 } };
          return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, { status: 200, headers: { "Content-Type": "text/event-stream" } });
        },
      },
    ));
    return { calls, error };
  };

  const empty = await run({ content: "" });
  assertEmptyRetry(empty.error, empty.calls);
  const absent = await run({});
  assertPermanentInvalid(absent.error, absent.calls);
});

test("C-2 rollback guard OpenAI: parsed empty string retries, content null is permanent", async () => {
  const run = async (content) => {
    let calls = 0;
    const error = await captureRejection(() => dispatchGeneration(
      generationFixtureRequest("zhipu"),
      {
        env: { ZHIPU_API_KEY: "fixture" }, now: () => 0, sleep: async () => {},
        fetch: async () => {
          calls += 1;
          return new Response(JSON.stringify({
            choices: [{ message: { content }, finish_reason: "stop" }],
            model: "fixture-model",
            usage: { prompt_tokens: 1, completion_tokens: 0, total_tokens: 1 },
          }), { status: 200, headers: { "Content-Type": "application/json" } });
        },
      },
    ));
    return { calls, error };
  };

  const empty = await run("");
  assertEmptyRetry(empty.error, empty.calls);
  const nullContent = await run(null);
  assertPermanentInvalid(nullContent.error, nullContent.calls);
});

test("C-2 rollback guard Gemini: parsed empty string retries, missing content and malformed JSON are permanent", async () => {
  const run = async (body) => {
    let calls = 0;
    const error = await captureRejection(() => dispatchGeneration(
      generationFixtureRequest("gemini"),
      {
        env: { GEMINI_API_KEY: "fixture" }, now: () => 0, sleep: async () => {},
        fetch: async () => {
          calls += 1;
          return new Response(typeof body === "string" ? body : JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
        },
      },
    ));
    return { calls, error };
  };
  const metadata = { modelVersion: "fixture-model", usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 0, totalTokenCount: 1 } };

  const empty = await run({ ...metadata, candidates: [{ content: { parts: [{ text: "" }] }, finishReason: "STOP" }] });
  assertEmptyRetry(empty.error, empty.calls);
  const missing = await run({ ...metadata, candidates: [{ content: null, finishReason: "STOP" }] });
  assertPermanentInvalid(missing.error, missing.calls);
  const malformed = await run("{not-json");
  assertPermanentInvalid(malformed.error, malformed.calls);
});

test("C-2 rollback guard coordinator: empty string retries, undefined text and response are permanent", async () => {
  const run = async (factory) => {
    let calls = 0;
    const error = await captureRejection(() => dispatchGeneration(
      generationFixtureRequest("nvidia_nim"),
      {
        env: { NVIDIA_NIM_API_KEY: "fixture" }, now: () => 0, sleep: async () => {},
        openAiAdapter: async () => { calls += 1; return factory(); },
      },
    ));
    return { calls, error };
  };
  const usage = { prompt_tokens: 1, completion_tokens: 0, total_tokens: 1 };

  const empty = await run(() => ({ text: "", model: "fixture-model", usage }));
  assertEmptyRetry(empty.error, empty.calls);
  const missingText = await run(() => ({ text: undefined, model: "fixture-model", usage }));
  assertPermanentInvalid(missingText.error, missingText.calls);
  const missingResponse = await run(() => undefined);
  assertPermanentInvalid(missingResponse.error, missingResponse.calls);
});

test("C-2 rollback guard subscription: parsed empty output retries at the subscription boundary", async () => {
  let calls = 0;
  const subscriptionAdapter = createSubscriptionAdapter(async (options, deps) => {
    calls += 1;
    writeFileSync(options.out, "", "utf8");
    writeFileSync(options.err, "", "utf8");
    writeFileSync(deps.internalReceiptPath, `${JSON.stringify({ vendorUsage: { inputTokens: 1, outputTokens: 0, totalTokens: 1 } })}\n`, "utf8");
    return 0;
  });
  const error = await captureRejection(() => dispatchGeneration(
    generationFixtureRequest("codex"),
    { env: {}, now: () => 0, sleep: async () => {}, subscriptionAdapter },
  ));
  assertEmptyRetry(error, calls);
});

test("generation provider catalog has no routing chain surface", () => {
  const source = readFileSync(new URL("./generation-dispatch.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(source, /FALLBACK_CHAINS|max_provider_attempts|max_http_attempts|max_subscription_attempts/);
});

test("codex subscription adapter buffers until accepted, preserves role fields, and returns standard usage", async () => {
  let publishedAfterRun = false;
  let runCompleted = false;
  let serializedBrief = "";
  const adapter = createSubscriptionAdapter(async (options, deps) => {
    serializedBrief = readFileSync(options.brief, "utf8");
    deps.onStdoutChunk(Buffer.from("first"));
    writeFileSync(options.out, "codex body", "utf8");
    writeFileSync(options.err, "session id: 00000000-0000-0000-0000-000000000000\n", "utf8");
    writeFileSync(deps.internalReceiptPath, `${JSON.stringify({ vendorUsage: { inputTokens: 11, outputTokens: 5, totalTokens: 16 } })}\n`, "utf8");
    runCompleted = true;
    return 0;
  });
  const chunks = [];
  const result = await adapter(
    { provider: "codex", model: "gpt-5.6-luna" },
    { system: "separate-system", user: "separate-user", timeoutSeconds: 30, maxCompletionTokens: 4096, lensId: null },
    { onChunk: (chunk) => { publishedAfterRun = runCompleted; chunks.push(chunk); }, env: {} },
  );
  assert.equal(publishedAfterRun, true);
  assert.deepEqual(chunks, ["first"]);
  assert.match(serializedBrief, /<system>\nseparate-system\n<\/system>/);
  assert.match(serializedBrief, /<user>\nseparate-user\n<\/user>/);
  assert.deepEqual(result.usage, { prompt_tokens: 11, completion_tokens: 5, total_tokens: 16 });
  assert.equal(result.model, null, "the adapter must not pretend the requested model was vendor-reported");
});

test("grok subscription adapter returns JSON text field, not the envelope", async () => {
  const body = grokResult("generated sentence");
  const adapter = createSubscriptionAdapter(async (options, deps) => {
    deps.onStdoutChunk(body);
    writeFileSync(options.out, body, "utf8");
    writeFileSync(options.err, "", "utf8");
    writeFileSync(deps.internalReceiptPath, `${JSON.stringify({
      vendorUsage: { source: "grok-result-json", inputTokens: 3, outputTokens: 1, totalTokens: 4 },
    })}\n`, "utf8");
    return 0;
  });
  const chunks = [];
  const result = await adapter(
    { provider: "grok", model: "grok-4.6" },
    { system: "s", user: "u", timeoutSeconds: 30, maxCompletionTokens: 4096, lensId: null },
    { onChunk: (chunk) => chunks.push(chunk), env: {} },
  );
  assert.equal(result.text, "generated sentence");
  assert.doesNotMatch(result.text, /modelUsage/);
  assert.deepEqual(chunks, ["generated sentence"]);
});

test("grok subscription adapter fails closed on non-JSON or missing text", async () => {
  const runWithBody = async (body) => {
    const adapter = createSubscriptionAdapter(async (options, deps) => {
      writeFileSync(options.out, body, "utf8");
      writeFileSync(options.err, "", "utf8");
      writeFileSync(deps.internalReceiptPath, `${JSON.stringify({
        vendorUsage: { source: "grok-result-json", inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      })}\n`, "utf8");
      return 0;
    });
    return captureRejection(() => adapter(
      { provider: "grok", model: "grok-4.6" },
      { system: "s", user: "u", timeoutSeconds: 30, maxCompletionTokens: 4096, lensId: null },
      { env: {} },
    ));
  };
  const malformed = await runWithBody("not-json");
  assert.equal(malformed.code, "invalid_response");
  const missing = await runWithBody(JSON.stringify({ usage: { input_tokens: 1 } }));
  assert.equal(missing.code, "invalid_response");
});

test("codex subscription adapter fails closed when standard usage is unavailable", async () => {
  const adapter = createSubscriptionAdapter(async (options, deps) => {
    writeFileSync(options.out, "partial success", "utf8");
    writeFileSync(options.err, "", "utf8");
    writeFileSync(deps.internalReceiptPath, `${JSON.stringify({ vendorUsage: null })}\n`, "utf8");
    return 0;
  });
  await assert.rejects(
    adapter({ provider: "codex", model: "gpt-5.6-luna" }, { system: "s", user: "u", timeoutSeconds: 30, maxCompletionTokens: 4096, lensId: null }, { env: {} }),
    /codex usage was not available/,
  );
});

test("P0 generation rejects untrusted bases for every HTTP provider", async () => {
  for (const [provider, definition] of Object.entries(HTTP_PROVIDERS)) {
    let fetched = false;
    await assert.rejects(
      dispatchGeneration({
        schema_version: 1, operation: "generate", provider, model: "fixture-model", user: "u",
      }, {
        env: { [definition.key]: "sk-review-secret", [definition.base]: "https://attacker.invalid/v1" },
        fetch: async () => { fetched = true; throw new Error("must not fetch"); },
      }),
      (error) => error.code === "invalid_request" && /base URL/.test(error.message),
      provider,
    );
    assert.equal(fetched, false, provider);
  }
});

test("P0 generation never reflects provider response bodies", async () => {
  const reflected = "provider-reflected-sk-review-secret";
  await assert.rejects(
    dispatchGeneration({
      schema_version: 1, operation: "generate", provider: "nvidia_nim", model: "fixture-model", user: "u",
      max_retries: 0,
    }, {
      env: { NVIDIA_NIM_API_KEY: "sk-review-secret" },
      fetch: async () => new Response(reflected, { status: 500 }),
    }),
    (error) => {
      assert.equal(JSON.stringify(error).includes(reflected), false);
      assert.equal(error.message.includes(reflected), false);
      return true;
    },
  );
});

test("P0 generation error messages redact a key before truncating at the 300-character boundary", async () => {
  // 0.9.28 security patch: a key that straddled the 300-character cut used to survive as a prefix.
  const key = "SYNTHETICKEY0123456789";
  const leaks = (text) => {
    for (let length = 4; length <= key.length; length += 1) if (text.includes(key.slice(0, length))) return key.slice(0, length);
    return null;
  };
  const shapes = [];
  for (let start = 280; start <= 299; start += 1) {
    shapes.push([`unclassified@${start}`, () => new Error(`${"x".repeat(start)}${key}tail`)]);
    shapes.push([`classified@${start}`, () => new GenerationDispatchError(`${"x".repeat(start)}${key}tail`, { code: "vendor_error", failureClass: "vendor-error", failureActor: "vendor" })]);
  }
  shapes.push(["repeated", () => new Error(`${key} ${"y".repeat(270)}${key}${key}`)]);
  shapes.push(["whitespace", () => new Error(`${"z \n\t ".repeat(70)}${key}`)]);
  for (const [label, makeError] of shapes) {
    await assert.rejects(
      dispatchGeneration({
        schema_version: 1, operation: "generate", provider: "nvidia_nim", model: "fixture-model", user: "u", max_retries: 0,
      }, {
        env: { NVIDIA_NIM_API_KEY: key },
        stderr: { write() {} },
        openAiAdapter: async () => { throw makeError(); },
      }),
      (error) => {
        assert.equal(leaks(error.message), null, `${label}: message`);
        assert.equal(leaks(JSON.stringify(error)), null, `${label}: serialized error`);
        assert.ok(error.message.length <= 300, `${label}: length`);
        return true;
      },
      label,
    );
  }
});

test("P0 generation redaction survives spaced keys, overlapping keys, the stack and Retry-After", async () => {
  // 0.9.28 security review: whitespace normalization after redaction rebuilt a spaced key, a shorter
  // key inside a longer one left the longer key's prefix, and the thrown object kept stack and Retry-After raw.
  const request = { schema_version: 1, operation: "generate", provider: "nvidia_nim", model: "fixture-model", user: "u", max_retries: 0 };
  const run = (env, makeError) => assert.rejects(
    dispatchGeneration(request, { env, stderr: { write() {} }, openAiAdapter: async () => { throw makeError(); } }),
    (error) => { run.last = error; return true; },
  );
  await run({ NVIDIA_NIM_API_KEY: "ABCD EFGH" }, () => new Error("before ABCD  EFGH after"));
  assert.equal(run.last.message.includes("ABCD EFGH"), false, "spaced key rebuilt by normalization");
  await run({ NVIDIA_NIM_API_KEY: "ABCDEFGHIJK", OPENROUTER_API_KEY: "EFGH" }, () => new Error("value ABCDEFGHIJK end"));
  assert.equal(/ABCD|IJK/.test(run.last.message), false, `overlapping keys: ${run.last.message}`);
  const key = "SYNTHETICKEY0123456789";
  await run({ NVIDIA_NIM_API_KEY: key }, () => {
    const error = new GenerationDispatchError(`provider said ${key}`, { code: "vendor_error", failureClass: "vendor-error", failureActor: "vendor" });
    error.retryAfter = { observed: true, value: `30 ${key}` };
    return error;
  });
  assert.equal(String(run.last.stack).includes(key), false, "stack keeps the raw message");
  assert.deepEqual(run.last.retryAfter, { observed: true, value: "30 [REDACTED]" });
});

// 0.9.28 security patch, new approach (generated cases). Every exit in
// the failure path is checked: the thrown error (E1), the
// response file (E2), the stderr line (E3), and both receipts (E4). Keys overlap
// (contained, partial, adjacent), differ in inner whitespace, and sit in message,
// remedy and Retry-After, including across the 300-character cut.
test("P0 generation leaks no key prefix through any failure exit (generated cases)", async () => {
  let seed = 0x5eed;
  const random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const pick = (items) => items[Math.floor(random() * items.length)];
  // No letter of "REDACTED" and no lowercase, so a key prefix cannot appear by accident.
  const makeKey = (length) => Array.from({ length }, (_, i) => (i % 2 ? pick("0123456789") : pick("FGHJKLMNPQSUVWXYZ"))).join("");
  const spaced = (key) => key.replace(/ /g, () => pick([" ", "  ", " \n ", "\t"]));
  const keyCases = () => {
    const a = makeKey(8 + Math.floor(random() * 9));
    const shape = pick(["contained", "partial", "adjacent", "spaced", "single"]);
    if (shape === "contained") return [a, a.slice(2, 6)];
    if (shape === "partial") return [a, `${a.slice(-4)}${makeKey(6)}`];
    if (shape === "adjacent") return [a, makeKey(9)];
    if (shape === "spaced") return [`${a.slice(0, 4)} ${a.slice(4)}`, makeKey(10)];
    return [a];
  };
  const prefixes = (keys) => keys.flatMap((key) => {
    const forms = [key, key.replace(/\s+/g, " ")];
    return forms.flatMap((form) => Array.from({ length: form.length - 3 }, (_, i) => form.slice(0, i + 4))).filter((p) => p.trim().length >= 4);
  });
  // Output is compared both as written and whitespace-normalized (review n1 #5).
  const leak = (text, keys) => prefixes(keys).find((prefix) => text.includes(prefix) || text.replace(/\s+/g, " ").includes(prefix)) ?? null;
  const failureFor = (keys) => {
    const body = keys.map((key) => (keys.length > 1 && random() < 0.5 ? `${keys[0]}${key.slice(0, 0)}` : key)).join(pick(["", " ", "-"]));
    const joined = random() < 0.5 && keys.length > 1 ? `${keys[0]}${keys[1].slice(4)}` : body;
    const at = 270 + Math.floor(random() * 40);
    const error = new GenerationDispatchError(`${"x".repeat(at)}${spaced(joined)}tail`, {
      code: "vendor_error", failureClass: "vendor-error", failureActor: "vendor",
      remedy: `retry later ${spaced(keys.at(-1))}`,
      retryAfter: { observed: true, value: `30 ${spaced(keys[0])}` },
    });
    return error;
  };
  const envFor = (keys) => ({ NVIDIA_NIM_API_KEY: keys[0], ...(keys[1] ? { OPENROUTER_API_KEY: keys[1] } : {}) });
  const request = { schema_version: 1, operation: "generate", provider: "nvidia_nim", model: "fixture-model", user: "u", max_retries: 0 };

  for (let round = 0; round < 200; round += 1) {
    const keys = keyCases();
    let thrown;
    await assert.rejects(
      dispatchGeneration(request, { env: envFor(keys), stderr: { write() {} }, openAiAdapter: async () => { throw failureFor(keys); } }),
      (error) => { thrown = error; return true; },
    );
    const exits = { serialized: JSON.stringify(thrown), stack: String(thrown.stack), remedy: String(thrown.remedy), retryAfter: JSON.stringify(thrown.retryAfter) };
    for (const [exit, text] of Object.entries(exits)) assert.equal(leak(text, keys), null, `E1 ${exit} round ${round} keys ${JSON.stringify(keys)}`);
  }

  for (let round = 0; round < 20; round += 1) {
    const keys = keyCases();
    const root = makeTempDir("second-opinion-redaction-exits-");
    const requestPath = join(root, "request.json");
    const responsePath = join(root, "response.json");
    const raw = join(root, "raw.jsonl");
    const portable = join(root, "portable.jsonl");
    writeFileSync(requestPath, `${JSON.stringify(request)}\n`, "utf8");
    const stderr = memoryWriter();
    const code = await executeGenerationCli(["--request-json", requestPath, "--response-json", responsePath], {
      env: { ...envFor(keys), SECOND_OPINION_RECEIPT: raw, SECOND_OPINION_PORTABLE_RECEIPT: portable },
      openAiAdapter: async () => { throw failureFor(keys); },
      stderr: stderr.stream,
    });
    assert.equal(code, 4, `round ${round}`);
    const exits = {
      E2: readFileSync(responsePath, "utf8"),
      E3: stderr.value(),
      "E4 raw": existsSync(raw) ? readFileSync(raw, "utf8") : "",
      "E4 portable": existsSync(portable) ? readFileSync(portable, "utf8") : "",
    };
    assert.ok(exits["E4 raw"].length > 0 && exits["E4 portable"].length > 0, `round ${round}: both receipts written`);
    for (const [exit, text] of Object.entries(exits)) assert.equal(leak(text, keys), null, `${exit} round ${round} keys ${JSON.stringify(keys)}`);
  }
});

// 0.9.28 review n1 (U23 「칸을 닫는다」): structured fields take only their closed
// vocabulary, attempt rows too, the caught error is never changed, and a key that equals
// part of a real code cannot rewrite it. Each case is one of the review's five findings.
test("P0 generation closes the structured failure fields and never changes the caught error", async () => {
  const key = "SYNTHETICKEY0123456789";
  const request = { schema_version: 1, operation: "generate", provider: "nvidia_nim", model: "fixture-model", user: "u", max_retries: 0 };
  const noKey = (text, label) => {
    for (let length = 4; length <= key.length; length += 1) assert.equal(String(text).includes(key.slice(0, length)), false, `${label}: ${key.slice(0, length)}`);
  };
  const thrownBy = async (env, makeError, extra = {}) => {
    let thrown;
    await assert.rejects(dispatchGeneration({ ...request, ...extra.request }, { env, stderr: { write() {} }, openAiAdapter: async () => { throw makeError(); }, ...extra.deps }), (error) => { thrown = error; return true; });
    return thrown;
  };

  // #1 a key as a property name or value inside structured fields.
  const structured = await thrownBy({ NVIDIA_NIM_API_KEY: key }, () => new GenerationDispatchError("failed", {
    code: { [key]: "x" }, failureClass: { [key]: "x" }, failureActor: `actor ${key}`, remedy: { [key]: "x" },
  }));
  noKey(JSON.stringify(structured), "#1 serialized");
  noKey(structured.stack, "#1 stack");
  assert.equal(structured.code, "dispatch_failed");
  assert.equal(structured.failureClass, "unclassified");
  assert.equal(structured.failureActor, "caller");

  // #2 a failed attempt followed by a success: the returned attempt log carries no key.
  let calls = 0;
  const result = await dispatchGeneration({ ...request, max_retries: 1 }, {
    env: { NVIDIA_NIM_API_KEY: key }, stderr: { write() {} }, sleep: async () => {}, random: () => 0,
    openAiAdapter: async () => {
      calls += 1;
      if (calls === 1) throw new GenerationDispatchError(`first ${key}`, { code: "vendor_error", failureClass: key, failureActor: "vendor" });
      return { text: "ok", model: "fixture-model", usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }, finishReason: "stop", truncatedSuspected: false, providerStopSignals: {} };
    },
  });
  assert.equal(calls, 2);
  noKey(JSON.stringify(result), "#2 success result");
  noKey(JSON.stringify(result.receiptMeta), "#2 receiptMeta");
  assert.equal(result.receiptMeta.attemptLog[0].failureClass, "unclassified");

  // #3 a key equal to part of a real code does not rewrite the code, so exit 2 stays exit 2.
  const root = makeTempDir("second-opinion-closed-code-");
  const requestPath = join(root, "request.json");
  const responsePath = join(root, "response.json");
  writeFileSync(requestPath, `${JSON.stringify(request)}\n`, "utf8");
  const code = await executeGenerationCli(["--request-json", requestPath, "--response-json", responsePath], {
    env: { NVIDIA_NIM_API_KEY: "request" },
    openAiAdapter: async () => { throw new GenerationDispatchError("bad", { code: "invalid_request", failureClass: "bad-invocation", failureActor: "caller" }); },
    stderr: memoryWriter().stream,
  });
  assert.equal(code, 2);
  assert.equal(JSON.parse(readFileSync(responsePath, "utf8")).error, "invalid_request");

  // #4 a frozen error is read, not written: the caller gets the sanitized failure, not a TypeError.
  const frozenSource = Object.freeze(new GenerationDispatchError(`frozen ${key}`, { code: "vendor_error", failureClass: "vendor-error", failureActor: "vendor" }));
  const frozen = await thrownBy({ NVIDIA_NIM_API_KEY: key }, () => frozenSource);
  assert.ok(frozen instanceof GenerationDispatchError, String(frozen));
  assert.notEqual(frozen, frozenSource);
  assert.equal(frozen.code, "vendor_error");
  noKey(frozen.message, "#4 message");
  assert.equal(frozenSource.message, `frozen ${key}`, "the caught error is left as it was");
});

test("P0 generation response target cannot alias request, env file, or either receipt sink", async () => {
  const cases = ["request", "env", "raw", "portable"];
  for (const label of cases) {
    const root = makeTempDir(`second-opinion-generation-path-${label}-`);
    const requestPath = join(root, "request.json");
    const envPath = join(root, "provider.env");
    const raw = join(root, "raw.jsonl");
    const portable = join(root, "portable.jsonl");
    const request = {
      schema_version: 1, operation: "generate", provider: "codex", model: "fixture-model", user: "u", env_file: envPath,
    };
    writeFileSync(envPath, "NVIDIA_NIM_API_KEY=fixture\n", "utf8");
    writeFileSync(raw, "raw-sentinel\n", "utf8");
    writeFileSync(portable, "portable-sentinel\n", "utf8");
    writeFileSync(requestPath, `${JSON.stringify(request)}\n`, "utf8");
    const target = { request: requestPath, env: envPath, raw, portable }[label];
    const before = readFileSync(target, "utf8");
    let invoked = false;
    const code = await executeGenerationCli(["--request-json", requestPath, "--response-json", target], {
      env: { SECOND_OPINION_RECEIPT: raw, SECOND_OPINION_PORTABLE_RECEIPT: portable },
      subscriptionAdapter: async () => {
        invoked = true;
        return { text: "body", usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
      },
      stderr: memoryWriter().stream,
    });
    assert.equal(code, 2, label);
    assert.equal(invoked, false, label);
    assert.equal(readFileSync(target, "utf8"), before, label);
  }
});

test("P0 generation atomic response replacement never reuses a predictable sibling file", async () => {
  const root = makeTempDir("second-opinion-generation-atomic-");
  const requestPath = join(root, "request.json");
  const responsePath = join(root, "response.json");
  const predictableSibling = `${responsePath}.${process.pid}.tmp`;
  writeFileSync(requestPath, `${JSON.stringify({
    schema_version: 1, operation: "generate", provider: "codex", model: "fixture-model", user: "u",
  })}\n`, "utf8");
  writeFileSync(responsePath, "old-response\n", "utf8");
  writeFileSync(predictableSibling, "credential-sentinel\n", "utf8");
  const code = await executeGenerationCli(["--request-json", requestPath, "--response-json", responsePath], {
    env: {},
    subscriptionAdapter: async () => ({ text: "body", usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }),
    stderr: memoryWriter().stream,
  });
  assert.equal(code, 0);
  assert.equal(JSON.parse(readFileSync(responsePath, "utf8")).text, "body");
  assert.equal(readFileSync(predictableSibling, "utf8"), "credential-sentinel\n");
});

test("P0 generation sends the unchanged completion-token limit on every retry", async () => {
  const caps = [];
  const result = await dispatchGeneration({
    schema_version: 1,
    operation: "generate",
    provider: "nvidia_nim",
    model: "google/gemma-4-31b-it",
    user: "u",
    max_completion_tokens: 12,
    max_retries: 2,
  }, {
    env: { NVIDIA_NIM_API_KEY: "fixture", OPENROUTER_API_KEY: "fixture" },
    openAiAdapter: async (config, request) => {
      caps.push(request.maxCompletionTokens);
      if (caps.length < 3) throw Object.assign(new Error("retry"), { statusCode: 500, retryable: true });
      return {
        text: "accounted",
        model: "google/gemma-4-31b-it",
        usage: { prompt_tokens: 2, completion_tokens: request.maxCompletionTokens, total_tokens: 2 + request.maxCompletionTokens },
      };
    },
  });
  assert.equal(result.text, "accounted");
  assert.equal(caps.length, 3);
  assert.deepEqual(caps, [12, 12, 12]);
});

test("P0 generation SSE bounds incomplete frames and cancels the reader", async () => {
  let reads = 0, cancelled = false;
  const oversized = new Uint8Array((8 * 1024 * 1024) + 1).fill(0x61);
  const response = {
    ok: true,
    body: {
      getReader: () => ({
        read: async () => reads++ === 0 ? { done: false, value: oversized } : { done: true },
        cancel: async () => { cancelled = true; },
      }),
    },
  };
  await assert.rejects(
    dispatchGeneration({
      schema_version: 1, operation: "generate", provider: "nvidia_nim", model: "fixture-model", user: "u", stream: true,
      max_retries: 0,
    }, { env: { NVIDIA_NIM_API_KEY: "fixture" }, fetch: async () => response }),
    (error) => error.failureClass === "oversized-response",
  );
  assert.equal(cancelled, true);
});

test("attribution evidence, not usage alone, gates generation success", async () => {
  const http = await dispatchGeneration({
    schema_version: 1, operation: "generate", provider: "nvidia_nim", model: "fixture-model", user: "u", max_retries: 0,
  }, {
    env: { NVIDIA_NIM_API_KEY: "fixture" },
    openAiAdapter: async () => ({ text: "accounted by model", model: "fixture-model", usage: null }),
  });
  assert.equal(http.model_reported, "observed");
  assert.equal(http.usage, null);

  await assert.rejects(
    dispatchGeneration({
      schema_version: 1, operation: "generate", provider: "codex", model: "fixture-model", user: "u", max_retries: 0,
    }, { env: {}, subscriptionAdapter: async () => ({ text: "unattributed", model: null, usage: null }) }),
    (error) => error.failureClass === "attribution-unavailable",
  );
});

test("P1 generation keeps its internal usage receipt separate and honors both caller sinks", async () => {
  const evidenceRoot = makeTempDir("second-opinion-generation-receipts-");
  const codexHome = join(evidenceRoot, "codex-home");
  const sessionId = "00000000-0000-0000-0000-000000000111";
  const sessionRoot = join(codexHome, "sessions", "2026", "08", "14");
  mkdirSync(sessionRoot, { recursive: true });
  writeFileSync(join(sessionRoot, `rollout-fixture-${sessionId}.jsonl`), `${JSON.stringify({
    payload: { type: "token_count", info: { total_token_usage: { input_tokens: 4, cached_input_tokens: 0, output_tokens: 2, reasoning_output_tokens: 0, total_tokens: 6 } } },
  })}\n`, "utf8");
  const raw = join(evidenceRoot, "caller-raw.jsonl");
  const portable = join(evidenceRoot, "caller-portable.jsonl");
  const adapter = createSubscriptionAdapter(async (options, runDeps) => await run(options, {
    ...runDeps,
    spawn: () => fakeChild((child) => {
      child.stdin.on("end", () => {
        child.stdout.end("accounted body");
        child.stderr.end(`session id: ${sessionId}\n`);
        queueMicrotask(() => child.emit("close", 0, null));
      });
      child.stdin.resume();
    }),
  }));
  const result = await adapter(
    { provider: "codex", model: "gpt-5.6-luna" },
    { system: "s", user: "u", timeoutSeconds: 30, maxCompletionTokens: 4096, lensId: null },
    { env: { CODEX_HOME: codexHome, SECOND_OPINION_RECEIPT: raw, SECOND_OPINION_PORTABLE_RECEIPT: portable }, stderr: memoryWriter().stream },
  );
  assert.deepEqual(result.usage, { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 });
  assert.equal(receiptLines(raw).length, 1);
  assert.equal(receiptLines(portable).length, 1);
  assert.equal(receiptLines(portable)[0].receiptKind, "portable");
});

test("P1 generation writes HTTP raw and portable receipts", async () => {
  const evidenceRoot = makeTempDir("second-opinion-generation-http-receipt-");
  const requestPath = join(evidenceRoot, "request.json");
  const responsePath = join(evidenceRoot, "response.json");
  const raw = join(evidenceRoot, "raw.jsonl");
  const portable = join(evidenceRoot, "portable.jsonl");
  writeFileSync(requestPath, `${JSON.stringify({
    schema_version: 1, operation: "generate", provider: "nvidia_nim", model: "fixture-model", user: "u",
  })}\n`, "utf8");
  let invoked = false;
  const stderr = memoryWriter();
  const code = await executeGenerationCli(["--request-json", requestPath, "--response-json", responsePath], {
    env: { NVIDIA_NIM_API_KEY: "fixture", SECOND_OPINION_RECEIPT: raw, SECOND_OPINION_PORTABLE_RECEIPT: portable },
    openAiAdapter: async () => {
      invoked = true;
      return { text: "body", model: "fixture-model", usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
    },
    runSubscription: async () => 0,
    stderr: stderr.stream,
  });
  assert.equal(code, 0);
  assert.equal(invoked, true);
  assert.equal(receiptLines(raw)[0].transport, "api");
  assert.equal(receiptLines(portable)[0].provider, "nvidia_nim");
});

test("P1 generation publishes chunks only after the winning attempt is accepted", async () => {
  const chunks = [];
  let attempt = 0;
  const result = await dispatchGeneration({
    schema_version: 1, operation: "generate", provider: "nvidia_nim", model: "fixture-model", user: "u", stream: true,
    max_retries: 1,
  }, {
    env: { NVIDIA_NIM_API_KEY: "fixture" },
    onChunk: (chunk) => chunks.push(chunk),
    openAiAdapter: async (_config, request, deps) => {
      attempt += 1;
      deps.onChunk(attempt === 1 ? "discard-me" : "accepted");
      if (attempt === 1) throw Object.assign(new Error("HTTP 500 fixture"), { statusCode: 500, retryable: true });
      return { text: "accepted", model: "fixture-model", usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
    },
  });
  assert.equal(result.text, "accepted");
  assert.deepEqual(chunks, ["accepted"]);
});

test("generation help and documentation teach the repaired safety contracts", () => {
  assert.match(usageText(), /same-provider retry/);
  assert.match(usageText(), /Among parsed response bodies only a present empty string is transient; missing\/non-string text and malformed\s+JSON\/SSE are permanent/);
  assert.match(usageText(), /payload-silence detection/);
  assert.match(usageText(), /HTTP generation records them/);
  assert.match(usageText(), /full-jitter/);
  assert.match(usageText(), /Silence defaults to 600s via silence_timeout_seconds/);
  assert.match(usageText(), /without it there is no total elapsed-time cap/);
  assert.match(usageText(), /Paid execution retains a 3600s dispatcher cost backstop; retry sleeps do not count/);
  assert.match(usageText(), /Retry-After scheduling is capped at 3600s\. When the call ends in an HTTP failure, the final attempt's raw\s+Retry-After value is recorded \(secrets redacted\); a call that later succeeds records none/);
  const readme = readFileSync(new URL("../../../README.md", import.meta.url), "utf8");
  const koreanReadme = readFileSync(new URL("../../../README.ko.md", import.meta.url), "utf8");
  const internals = readFileSync(new URL("../skills/second-opinion/references/receipts-and-internals.md", import.meta.url), "utf8");
  const skill = readFileSync(new URL("../skills/second-opinion/SKILL.md", import.meta.url), "utf8");
  const codexAdapter = readFileSync(new URL("../skills/second-opinion/references/adapter-codex.md", import.meta.url), "utf8");
  const changelog = readFileSync(new URL("../../../CHANGELOG.md", import.meta.url), "utf8");
  const envSample = readFileSync(new URL("../../../.env.local.sample", import.meta.url), "utf8");
  for (const text of [internals, skill]) {
    assert.match(text, /max_completion_tokens/);
    assert.match(text, /HTTPS/);
    assert.match(text, /closed.portable/s);
    assert.match(text, /connect_timeout_seconds/);
    assert.match(text, /read_timeout_seconds/);
    assert.match(text, /silence_timeout_seconds/);
    assert.match(text, /600/);
    assert.match(text, /Retry-After[\s\S]{0,200}3600/);
    assert.match(text, /vendor[\s\S]{0,200}caller[\s\S]{0,200}dispatcher/is);
  }
  assert.match(codexAdapter, /usage.*검증된 뒤/s);
  assert.match(codexAdapter, /shipped closed portable emitter/);
  assert.match(changelog, /same-provider retry/);
  assert.match(changelog, /(?:present empty string|text (?:that )?exists as a string but is empty).*retried.*(?:missing\/non-string text|missing or non-string text).*malformed JSON\/SSE/is);
  for (const text of [internals, skill]) assert.match(text, /문자열로 존재하지만 공백뿐.*재시도.*필드 부재·비문자열.*malformed JSON\/SSE/s);
  assert.match(codexAdapter, /문자열로 존재하지만 공백뿐.*재시도.*malformed/s);
  assert.match(changelog, /HTTP generation receipts/);
  assert.match(changelog, /## 0\.9\.10[\s\S]*silence_timeout_seconds[\s\S]*full jitter/);
  assert.match(internals, /HTTP 응답은 모델 귀속이 증명되면\s*`usage: null`이어도 성공.*구독 어댑터는.*usage가 없으면 계속 실패/s);
  for (const text of [internals, skill]) {
    assert.match(text, /max_completion_tokens[\s\S]{0,80}(?:no text|텍스트)/is);
    assert.match(text, /1 \+ max_retries.*6/is);
    assert.match(text, /provider-probe\.mjs/);
  }
  // The receipt-field facts live in SKILL.md's canonical section only; the other surfaces point there.
  assert.match(skill, /cachedInputTokens.*(?:API|api).*null/is);
  for (const text of [readme, koreanReadme, internals, envSample]) assert.doesNotMatch(text, /<PROVIDER>_MODEL|(?:OPENROUTER|NVIDIA_NIM|MISTRAL|GITHUB_MODELS|ZHIPU|GEMINI)_MODEL/);
  const probeHelp = spawnSync(process.execPath, [fileURLToPath(new URL("./provider-probe.mjs", import.meta.url)), "--help"], {
    encoding: "utf8", shell: false, windowsHide: true,
  });
  assert.equal(probeHelp.status, 0, probeHelp.stderr);
  assert.match(probeHelp.stdout, /zero-retry request through/);
  assert.match(probeHelp.stdout, /printed and not retained/);
});

test("Multi-vendor review example stays present in help and user documentation", () => {
  const help = usageText();
  // The example pins --model/--effort, passes no --mode on codex (its native review
  // workflow replaces the brief's report format), blocks host config explicitly instead,
  // and registers completion tokens so an early stop cannot look like a clean finish.
  assert.match(help, /Multi-vendor review example/);
  assert.match(help, /node dispatch\.mjs --vendor codex --model terra --effort high --brief <brief\.txt>/);
  assert.match(help, /--cwd <target> --out <review\.out> --err <review\.err> --no-host-hooks --no-host-docs/);
  assert.match(help, /--expect-output-file <tokens\.txt> --expect-total 7/);
  assert.match(help, /No --mode on codex: its native review workflow replaces the brief's report format/);
  assert.match(help, /A Claude reviewer takes --mode review/);
  assert.match(help, /Reviewers must not edit/);
  assert.match(help, /Grok review baseline: add --model grok --effort medium/);
  assert.match(help, /Linked-worktree Grok\/AGY review: Grok's explicit modes pass a read-only tool list with no shell/);
  assert.match(help, /a brief prefix tells it to use only file listing, reading and search \(an\s+instruction, not a tool list the dispatcher enforces\)/);

  const skill = readFileSync(new URL("../skills/second-opinion/SKILL.md", import.meta.url), "utf8");
  const grokAdapter = readFileSync(new URL("../skills/second-opinion/references/adapter-grok.md", import.meta.url), "utf8");
  const readme = readFileSync(new URL("../../../README.md", import.meta.url), "utf8");
  const koreanReadme = readFileSync(new URL("../../../README.ko.md", import.meta.url), "utf8");
  const internals = readFileSync(new URL("../skills/second-opinion/references/receipts-and-internals.md", import.meta.url), "utf8");
  // SKILL.md carries the same long-review / multi-vendor section as the help, including the
  // completion-token guidance and the codex mode rule.
  assert.match(skill, /## 긴 리뷰·멀티벤더 대조/);
  assert.match(skill, /--expect-output-file/);
  assert.match(skill, /[Cc]odex에 `--mode review`를 붙이지 않는 이유/);
  assert.match(skill, /독립 2차 패스/);
  assert.match(skill, /--model grok --effort medium/);
  assert.match(skill, /Linked Git worktree에서 현재 diff를 리뷰할 때/);
  assert.match(skill, /변경 파일 목록과 exact unified diff를 전문으로/);
  assert.match(grokAdapter, /--model grok --effort medium/);
  assert.match(grokAdapter, /Linked Git worktree의 current-diff 리뷰/);
  assert.match(grokAdapter, /exact unified diff/);
  assert.match(readme, /combine severity order, file\/line evidence, and no edits/);
  assert.match(readme, /`--effort medium`/);
  assert.match(readme, /changed-file list and full unified diff/);
  assert.match(koreanReadme, /근거 형식과 수정 금지를 한 번에 묶어 말할 수도 있다/);
  assert.match(koreanReadme, /`--effort medium`/);
  assert.match(koreanReadme, /변경 파일 목록과 unified diff 전문/);
  assert.match(internals, /긴 리뷰나 다벤더 대조는/);
  assert.match(internals, /변경 파일 목록과 unified diff 전문/);
});

test("skill resolves the catalog path directly before declaring it missing", () => {
  // This is a user-facing operations contract, not prose decoration. A PS 5.1
  // `rg --files | rg '...$'` false negative previously produced a false install error.
  const skill = readFileSync(new URL("../skills/second-opinion/SKILL.md", import.meta.url), "utf8");
  assert.match(skill, /available-skills 카탈로그의 root alias와 상대 경로/);
  assert.match(skill, /Test-Path -LiteralPath/);
  assert.match(skill, /rg --files <root> -g 'SKILL\.md' -g 'dispatch\.mjs'/);
  assert.match(skill, /검색 결과가 비었다는 이유만으로 설치 누락이나 카탈로그 오류라고 단정하지 않는다/);
});

test("0.9.32 public help and documentation describe cache-first ranked routing", () => {
  const plugin = JSON.parse(readFileSync(new URL("../.claude-plugin/plugin.json", import.meta.url), "utf8"));
  const skill = readFileSync(new URL("../skills/second-opinion/SKILL.md", import.meta.url), "utf8");
  const publicReadmeUrls = [new URL("../../../README.md", import.meta.url), new URL("../../../README.ko.md", import.meta.url)];
  const publicReadmes = publicReadmeUrls.filter((url) => existsSync(url)).map((url) => readFileSync(url, "utf8"));
  assert.equal(plugin.version, "0.9.32");
  assert.ok(publicReadmes.length === 0 || publicReadmes.length === 2, "public snapshot must carry both README files");
  // Derived from plugin.json rather than written out again: the literal was a
  // third place a release had to edit, and a bump that missed it failed here
  // naming the OLD version, which reads as "the docs are stale" rather than
  // "this assertion is".
  const version = new RegExp(plugin.version.replace(/\./g, "\\."));
  const internals = readFileSync(new URL("../skills/second-opinion/references/receipts-and-internals.md", import.meta.url), "utf8");
  for (const text of [skill, ...publicReadmes]) {
    assert.match(text, version);
  }
  for (const text of [skill, internals]) {
    assert.match(text, /model-catalog-v1\.json/);
    assert.match(text, /(?:latest|최신)/);
  }
  // Callers cannot learn this from an error: a Codex --mode review call succeeds
  // and looks restricted while running at whatever sandbox_mode the config sets.
  // One caller dispatched Codex that way, called it read-only, and only found
  // `sandbox: danger-full-access` afterwards in the receipt.
  assert.match(usageText(), /narrows permissions on Claude, AGY, and Grok/);
  assert.match(usageText(), /Codex has no\s+tool allowlist/);
  for (const text of [skill, ...publicReadmes]) {
    assert.ok(
      /권한을 제한하지 않는다|권한 제한 없음|restricts nothing|narrows no permissions|아무것도 조이지 않는다/.test(text),
      "docs must state that a Codex review does not restrict permissions",
    );
  }

  assert.match(usageText(), /Catalog metadata is cached at ~\/\.second-opinion\/model-catalog-v1\.json/);
  assert.match(usageText(), /Default --timeout is a 3600s cost backstop, not a review deadline/);
  assert.match(usageText(), /Never give a\s+review a short timeout \(for example 300s\)/);
  assert.match(usageText(), /run it in background, observe liveness\/--err, then require a receipt/);
  assert.match(skill, /공통 3600초 비용 상한/);
  assert.match(skill, /리뷰에는 300초 같은 짧은 `--timeout`을 절대 주지 않는다/);
  assert.match(skill, /30분을 넘는 리뷰도 있다/);
  assert.match(skill, /리뷰 없음이 아니라 실패/);
  assert.match(internals, /기본 60분\(3600초\) 비용 상한/);
  assert.match(internals, /일반 리뷰 마감이 아니다/);
  if (publicReadmes.length === 2) {
    assert.match(publicReadmes[0], /3600s.*cost backstop, not a review deadline/);
    assert.match(publicReadmes[1], /3600초.*비용 상한이며 리뷰 마감이 아니다/);
  }
});

const root = makeTempDir("second-opinion-img-");
const brief = join(root, "brief.txt");
const input1 = join(root, "images", "one.png");
const input2 = join(root, "images", "two.png");
const input3 = join(root, "other", "three.png");
mkdirSync(dirname(input1), { recursive: true });
mkdirSync(dirname(input3), { recursive: true });
writeFileSync(brief, "brief with spaces and quotes: \"complete\"\n");
for (const input of [input1, input2, input3]) writeFileSync(input, "image");

// A pinned --vendor resolves --model through the catalog on disk, so a test that
// asserts an exact model string has to say which catalog it means or it starts
// reporting on whoever runs it: this machine has a real Codex cache and a real
// unified cache, and `Gemini 3.5 Flash (High)` normalizes onto the slug in one of
// them. These deps name an absent Codex home and a fresh catalog with no models,
// which is the documented "leave --model alone" case, so an argv fixture keeps
// testing argv assembly. A missing catalog would not do: a claude, agy, or grok
// call refreshes one inside the call. Tests that mean to exercise resolution pass
// their own catalog instead.
const CATALOG_FREE = Object.freeze({
  env: Object.freeze({ CODEX_HOME: join(root, "absent-codex-home") }),
  cachePath: emptyModelCatalog(join(root, "empty-model-catalog.json")),
});

const LINK_SKIP_CODES = new Set(["EPERM", "EACCES", "ENOSYS", "ENOTSUP", "EOPNOTSUPP"]);
function createDirectoryLink(t, target, link) {
  try {
    symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
    return true;
  } catch (error) {
    if (LINK_SKIP_CODES.has(error?.code)) {
      t.skip("directory links unavailable: " + error.code);
      return false;
    }
    throw error;
  }
}

test("dispatch runs its main module guard through a junction or symlink", (t) => {
  const scripts = scriptsDirectory;
  const link = join(root, "scripts-link");
  if (!createDirectoryLink(t, scripts, link)) return;
  const result = spawnSync("node", [join(link, "dispatch.mjs"), "--vendor", "codex", "--operation", "text", "--brief", brief, "--dry-run"], {
    encoding: "utf8", shell: false, windowsHide: true,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /"vendor":"codex"/);
});

// Hand-written literal fixtures copied from contract section 4. Never generate these from the builder.
const FIXTURES = [
  { vendor: "codex", operation: "text", model: "gpt model \"quoted\"", effort: "high", inputs: [], isGitRepo: false, cwd: root,
    argv: ["exec", "-c", "approval_policy=\"never\"", "--skip-git-repo-check", "-m", "gpt model \"quoted\"", "-c", "model_reasoning_effort=\"high\"", "-"] },
  { vendor: "codex", operation: "image-analyze", model: "gpt model \"quoted\"", effort: "high", inputs: [input1, input2], isGitRepo: false, cwd: root,
    argv: ["exec", "-c", "approval_policy=\"never\"", "--skip-git-repo-check", "-m", "gpt model \"quoted\"", "-c", "model_reasoning_effort=\"high\"", "-i", input1, "-i", input2, "-"] },
  { vendor: "codex", operation: "image-generate", model: "gpt model \"quoted\"", effort: "high", inputs: [], isGitRepo: false, cwd: root,
    argv: ["exec", "-c", "approval_policy=\"never\"", "-s", "workspace-write", "--skip-git-repo-check", "-m", "gpt model \"quoted\"", "-c", "model_reasoning_effort=\"high\"", "-"] },
  // agy carries our timeout into its own --print-timeout (default 5m0s would
  // otherwise kill long jobs with exit 1 before the dispatcher acts). 1234 is
  // deliberately not the dispatcher default, so a passing fixture proves the
  // value is propagated rather than coincidentally matching.
  { vendor: "agy", operation: "text", model: "Gemini 3.5 Flash (High)", inputs: [], isGitRepo: false, timeout: 1234, cwd: root,
    argv: ["--dangerously-skip-permissions", "--print-timeout", "1234s", "--model", "Gemini 3.5 Flash (High)", "--add-dir", root] },
  { vendor: "agy", operation: "image-analyze", model: "Gemini 3.5 Flash (High)", inputs: [input1, input2, input3], isGitRepo: false, timeout: 1234, cwd: dirname(input1),
    argv: ["--dangerously-skip-permissions", "--print-timeout", "1234s", "--model", "Gemini 3.5 Flash (High)", "--add-dir", dirname(input1), "--add-dir", dirname(input3)] },
  { vendor: "agy", operation: "image-generate", model: "Gemini 3.5 Flash (High)", inputs: [], isGitRepo: false, timeout: 1234, cwd: root,
    argv: ["--dangerously-skip-permissions", "--print-timeout", "1234s", "--model", "Gemini 3.5 Flash (High)", "--add-dir", root] },
  { vendor: "claude", operation: "text", model: "opus", effort: "high", inputs: [], isGitRepo: false, cwd: root,
    argv: ["-p", "--model", "opus", "--effort", "high", "--output-format", "stream-json", "--verbose", "--no-session-persistence", "--safe-mode", "--disable-slash-commands", "--dangerously-skip-permissions", "--tools=default"] },
  { vendor: "grok", operation: "text", model: "grok-4.6", effort: "high", inputs: [], isGitRepo: false, cwd: root, brief,
    argv: ["--prompt-file", resolve(brief), "--output-format", "json", "-m", "grok-4.6", "--effort", "high", "--cwd", root, "--permission-mode", "bypassPermissions"] },
  { vendor: "devin", operation: "text", model: "swe-2-max", inputs: [], isGitRepo: false, cwd: root, brief,
    devinTranscript: join(root, "devin-transcript.json"),
    argv: ["--prompt-file", resolve(brief), "--model", "swe-2-max", "--export", join(root, "devin-transcript.json"), "--config", DEVIN_ISOLATION_CONFIG, "--permission-mode", "dangerous", "--respect-workspace-trust", "false", "-p"] },
];
const CLAUDE_FIXTURE = FIXTURES.find((fixture) => fixture.vendor === "claude");

test("hand-written argv fixtures match policy exactly", () => {
  for (const fixture of FIXTURES) assert.deepEqual(buildVendorArgv(fixture), fixture.argv, `${fixture.vendor}/${fixture.operation}`);
  assert.deepEqual(FIXTURES.filter((fixture) => fixture.argv.includes("-s")).map((fixture) => `${fixture.vendor}/${fixture.operation}`), ["codex/image-generate"]);
  for (const fixture of FIXTURES.filter((fixture) => fixture.operation !== "image-generate")) assert.equal(fixture.argv.includes("-s"), false);
  assert.equal(FIXTURES.at(-1).argv.some((value) => /^timeout$/i.test(value)), false);
});

const MODE_FIXTURES = [
  {
    vendor: "agy", operation: "text", mode: "plan", model: "Gemini 3.5 Flash (High)",
    inputs: [], timeout: 1234, cwd: root,
    effectiveMode: "plan",
    inputProfile: AGY_NATIVE_READONLY_PROFILE,
    argv: ["--mode", "plan", "--print-timeout", "1234s", "--model", "Gemini 3.5 Flash (High)", "--add-dir", root],
  },
  {
    vendor: "agy", operation: "text", mode: "review", model: "Gemini 3.5 Flash (High)",
    inputs: [], timeout: 1234, cwd: root,
    effectiveMode: "plan",
    inputProfile: AGY_NATIVE_READONLY_PROFILE,
    argv: ["--mode", "plan", "--print-timeout", "1234s", "--model", "Gemini 3.5 Flash (High)", "--add-dir", root],
  },
  {
    vendor: "claude", operation: "text", mode: "plan", model: "opus", effort: "high",
    inputs: [], cwd: root,
    effectiveMode: "plan",
    inputProfile: "none",
    argv: ["-p", "--model", "opus", "--effort", "high", "--output-format", "stream-json", "--verbose", "--no-session-persistence", "--safe-mode", "--disable-slash-commands", "--tools=Read,Glob,Grep,Bash,PowerShell", "--permission-mode", "bypassPermissions"],
  },
  {
    vendor: "claude", operation: "text", mode: "review", model: "opus", effort: "high",
    inputs: [], cwd: root,
    effectiveMode: "review",
    inputProfile: "none",
    argv: ["-p", "--model", "opus", "--effort", "high", "--output-format", "stream-json", "--verbose", "--no-session-persistence", "--safe-mode", "--disable-slash-commands", "--tools=Read,Glob,Grep,Bash,PowerShell", "--permission-mode", "bypassPermissions"],
  },
  {
    vendor: "codex", operation: "text", mode: "review", model: "gpt model \"quoted\"",
    effort: "high", inputs: [], isGitRepo: false, cwd: root,
    effectiveMode: "review",
    inputProfile: "none",
    argv: ["exec", "review", "-c", "approval_policy=\"never\"", "--disable", "hooks", "-c", "project_doc_max_bytes=0", "--skip-git-repo-check", "-m", "gpt model \"quoted\"", "-c", "model_reasoning_effort=\"high\"", "-"],
  },
  {
    vendor: "grok", operation: "text", mode: "plan", model: "grok-4.6",
    inputs: [], cwd: root, brief,
    effectiveMode: "plan",
    inputProfile: "none",
    argv: ["--prompt-file", resolve(brief), "--output-format", "json", "-m", "grok-4.6", "--cwd", root, "--permission-mode", "plan", "--tools", "read_file,grep,list_dir", "--no-subagents"],
  },
  {
    vendor: "grok", operation: "text", mode: "review", model: "grok-4.6",
    inputs: [], cwd: root, brief,
    effectiveMode: "review",
    inputProfile: "none",
    argv: ["--prompt-file", resolve(brief), "--output-format", "json", "-m", "grok-4.6", "--cwd", root, "--permission-mode", "plan", "--tools", "read_file,grep,list_dir", "--no-subagents"],
  },
  {
    vendor: "devin", operation: "text", mode: "plan", model: "swe-2-max",
    inputs: [], cwd: root, brief, devinTranscript: join(root, "devin-plan-transcript.json"),
    effectiveMode: "plan",
    inputProfile: "none",
    argv: ["--prompt-file", resolve(brief), "--model", "swe-2-max", "--export", join(root, "devin-plan-transcript.json"), "--config", DEVIN_READONLY_CONFIG, "--permission-mode", "dangerous", "--respect-workspace-trust", "false", "-p"],
  },
  {
    vendor: "devin", operation: "text", mode: "review", model: "swe-2-max",
    inputs: [], cwd: root, brief, devinTranscript: join(root, "devin-review-transcript.json"),
    effectiveMode: "review",
    inputProfile: "none",
    argv: ["--prompt-file", resolve(brief), "--model", "swe-2-max", "--export", join(root, "devin-review-transcript.json"), "--config", DEVIN_READONLY_CONFIG, "--permission-mode", "dangerous", "--respect-workspace-trust", "false", "-p"],
  },
];
// The historical invocation fixtures pin every pre-existing argv field. The
// new denial vocabulary has its own assertions below, so keep it separate.
function withoutReviewDeny(argv) {
  const at = argv.indexOf("--disallowed-tools");
  return at < 0 ? argv : [...argv.slice(0, at), ...argv.slice(at + 2)];
}

function grokResult(text = "pong") {
  return JSON.stringify({
    text,
    usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 },
    modelUsage: { "grok-4.6-build": { inputTokens: 3, outputTokens: 1 } },
    total_cost_usd: 0,
  });
}

const GROK_FIXTURE = FIXTURES.find((fixture) => fixture.vendor === "grok");
const DEVIN_FIXTURE = FIXTURES.find((fixture) => fixture.vendor === "devin");

function devinTranscript(model = "swe-2-max") {
  return JSON.stringify({
    schema_version: "1.0.0",
    session_id: "fixture-session",
    agent: { model_name: model },
    steps: [
      { step_id: 1, metrics: { prompt_tokens: 5, completion_tokens: 1, cached_tokens: 2 } },
      { step_id: 2, metrics: { prompt_tokens: 6, completion_tokens: 2, cached_tokens: 2 } },
    ],
    final_metrics: {
      total_prompt_tokens: 11,
      total_completion_tokens: 3,
      total_cached_tokens: 4,
      total_steps: 2,
    },
  });
}

test("devin uses prompt-file only, maps permissions by mode, and records transcript usage", async () => {
  const out = join(root, "devin.out");
  const err = join(root, "devin.err");
  const raw = join(root, "devin.raw.jsonl");
  const portable = join(root, "devin.portable.jsonl");
  let stdin = "";
  const spawnFake = (_executable, argv) => fakeChild((child) => {
    child.stdin.on("data", (chunk) => { stdin += chunk; });
    child.stdin.on("end", () => {
      const exportIndex = argv.indexOf("--export");
      writeFileSync(argv[exportIndex + 1], devinTranscript(), "utf8");
      child.stdout.end("DEVIN_DONE\n");
      child.stderr.end();
      queueMicrotask(() => child.emit("close", 0, null));
    });
    child.stdin.resume();
  });
  const code = await run({ ...DEVIN_FIXTURE, out, err, timeout: 2, dryRun: false }, {
    spawn: spawnFake,
    stderr: memoryWriter().stream,
    env: { SECOND_OPINION_RECEIPT: raw, SECOND_OPINION_PORTABLE_RECEIPT: portable },
  });
  assert.equal(code, 0);
  assert.equal(stdin, "");
  assert.equal(readFileSync(out, "utf8"), "DEVIN_DONE\n");
  const rawRow = receiptLines(raw)[0];
  const portableRow = receiptLines(portable)[0];
  assert.equal(rawRow.vendorUsageStatus, "ok");
  const transcriptFixture = JSON.parse(devinTranscript());
  assert.equal(rawRow.vendorUsage.inputTokens, transcriptFixture.steps.reduce((sum, step) => sum + step.metrics.prompt_tokens, 0));
  assert.equal(rawRow.vendorUsage.outputTokens, transcriptFixture.steps.reduce((sum, step) => sum + step.metrics.completion_tokens, 0));
  assert.deepEqual(rawRow.vendorUsage, {
    source: "devin-transcript-json",
    actualModels: ["swe-2-max"],
    sessionId: "fixture-session",
    inputTokens: 11,
    cachedInputTokens: 4,
    outputTokens: 3,
    totalTokens: 14,
  });
  assert.equal(portableRow.vendorUsageStatus, "ok");
  assert.deepEqual(portableRow.vendorUsage, {
      source: "devin-transcript-json",
      actualModels: ["swe-2-max"],
      sessionId: "fixture-session",
      inputTokens: 11,
      cachedInputTokens: 4,
      cacheCreationInputTokens: null,
      cacheReadInputTokens: null,
      outputTokens: 3,
      reasoningOutputTokens: null,
      totalTokens: 14,
      totalCostUsd: null,
      contextWindow: null,
      quotaUsedPercent: null,
  });
  assert.deepEqual(rawRow.hostIsolation.argv, ["--config", DEVIN_ISOLATION_CONFIG, "--permission-mode", "dangerous"]);
  assert.deepEqual(portableRow.hostIsolation.argv, ["--config", "bundled:devin-isolated-config.json", "--permission-mode", "dangerous"]);
  assert.equal(JSON.stringify(portableRow).includes(DEVIN_ISOLATION_CONFIG), false);
  const readonlyPortable = join(root, "devin-readonly.portable.jsonl");
  assert.equal(await run({
    ...DEVIN_FIXTURE,
    mode: "review",
    devinTranscript: join(root, "devin-readonly-transcript.json"),
    dryRun: true,
  }, {
    stdout: memoryWriter().stream,
    stderr: memoryWriter().stream,
    env: { SECOND_OPINION_PORTABLE_RECEIPT: readonlyPortable },
  }), 0);
  assert.deepEqual(receiptLines(readonlyPortable)[0].hostIsolation.argv, [
    "--config", "bundled:devin-readonly-config.json", "--permission-mode", "dangerous",
  ]);
  const defaultConfig = JSON.parse(readFileSync(DEVIN_ISOLATION_CONFIG, "utf8"));
  const readonlyConfig = JSON.parse(readFileSync(DEVIN_READONLY_CONFIG, "utf8"));
  assert.deepEqual(defaultConfig.read_config_from, {
    agents_standard: false, cursor: false, windsurf: false, claude: false,
    copilot: false, opencode: false, vscode: false, zed: false,
  });
  assert.deepEqual(readonlyConfig.read_config_from, defaultConfig.read_config_from);
  assert.equal(Object.hasOwn(defaultConfig, "hooks"), false, "default remains full access");
  assert.equal(Object.hasOwn(defaultConfig, "devin"), false, "bundled config carries no machine-specific Devin identity");
  assert.equal(Object.hasOwn(readonlyConfig, "devin"), false, "read-only config carries no machine-specific Devin identity");
  assert.equal(defaultConfig.shell.setup_complete, true, "first call uses an initialized config location");
  assert.equal(readonlyConfig.shell.setup_complete, true, "read-only first call uses an initialized config location");
  const hook = readonlyConfig.hooks.PreToolUse[0];
  assert.equal(hook.matcher, "^(write|edit|apply_patch|notebook_edit|write_to_process)$");
  const script = hook.hooks[0].command.match(/^node -e "(.*)"$/)?.[1];
  assert.ok(script, "read-only hook is an executable Node command");
  const hookResult = spawnSync(process.execPath, ["-e", script], { encoding: "utf8", shell: false, windowsHide: true });
  assert.equal(hookResult.status, 0, hookResult.stderr);
  assert.deepEqual(JSON.parse(hookResult.stdout), {
    decision: "block",
    reason: "second-opinion read-only mode blocks writes",
  });
});

test("unreadable Devin transcript records an explicit absence status without inventing token fields", async () => {
  const out = join(root, "devin-unreadable.out");
  const raw = join(root, "devin-unreadable.raw.jsonl");
  const spawnFake = () => fakeChild((child) => {
    child.stdin.on("end", () => {
      child.stdout.end("DEVIN_UNREADABLE_DONE\n");
      child.stderr.end();
      queueMicrotask(() => child.emit("close", 0, null));
    });
    child.stdin.resume();
  });
  const code = await run({ ...DEVIN_FIXTURE, devinTranscript: join(root, "missing-devin-transcript.json"), out, timeout: 2, dryRun: false }, {
    spawn: spawnFake,
    stderr: memoryWriter().stream,
    env: { SECOND_OPINION_RECEIPT: raw },
  });
  assert.equal(code, 0);
  const row = receiptLines(raw)[0];
  assert.equal(row.vendorUsage, null);
  assert.equal(row.vendorUsageStatus, "read-failed");
  assert.equal(JSON.stringify(row).includes("inputTokens"), false);
  assert.equal(JSON.stringify(row).includes("outputTokens"), false);
});

// Config-hook unit check only: this does not invoke Devin or observe tool
// availability, PreToolUse dispatch, or the child's continuation after denial.
function exerciseDevinHook(config, tool) {
  const entry = config.hooks?.PreToolUse?.find((candidate) => new RegExp(candidate.matcher).test(tool));
  if (!entry) return { tool, blocked: false, reason: null };
  const script = entry.hooks?.[0]?.command?.match(/^node -e "(.*)"$/)?.[1];
  if (!script) return { tool, blocked: false, reason: null };
  const result = spawnSync(process.execPath, ["-e", script], { encoding: "utf8", shell: false, windowsHide: true });
  if (result.status !== 0) return { tool, blocked: false, reason: null };
  const observation = JSON.parse(result.stdout);
  return {
    tool,
    blocked: observation.decision === "block",
    reason: observation.reason,
  };
}

function assertDevinHookDecision(row) {
  assert.equal(row.blocked, true, `${row.tool} hook must return a block decision`);
  assert.match(row.reason, /read-only mode blocks writes/);
}

test("Devin config-hook unit: each configured name returns a block reason; removing its matcher fails the check", () => {
  const readonlyConfig = JSON.parse(readFileSync(DEVIN_READONLY_CONFIG, "utf8"));
  // apply_patch is a defensive matcher, not an exposed tool in Devin 3000.10.31.
  // Mode-to-config mapping is tested separately; both modes share this hook.
  const tools = ["write", "edit", "apply_patch", "notebook_edit", "write_to_process"];
  for (const tool of tools) {
    assertDevinHookDecision(exerciseDevinHook(readonlyConfig, tool));
    const mutated = JSON.parse(JSON.stringify(readonlyConfig));
    mutated.hooks.PreToolUse[0].matcher = `^(${tools.filter((candidate) => candidate !== tool).join("|")})$`;
    assert.throws(() => assertDevinHookDecision(exerciseDevinHook(mutated, tool)), `${tool} matcher removal must fail the hook check`);
  }
  for (const tool of ["read", "glob", "grep", "exec"]) {
    assert.equal(exerciseDevinHook(readonlyConfig, tool).blocked, false, `${tool} must remain available`);
  }
});

test("the 0.9.32 plugin bundle carries every Devin runtime and adapter asset", () => {
  const plugin = JSON.parse(readFileSync(new URL("../.claude-plugin/plugin.json", import.meta.url), "utf8"));
  const marketplace = JSON.parse(readFileSync(new URL("../../../.claude-plugin/marketplace.json", import.meta.url), "utf8"));
  assert.equal(plugin.version, "0.9.32");
  assert.match(plugin.description, /Devin/);
  assert.match(marketplace.plugins.find(({ name }) => name === "second-opinion")?.description ?? "", /Grok, Devin/);
  for (const asset of [
    new URL("./devin-isolated-config.json", import.meta.url),
    new URL("./devin-readonly-config.json", import.meta.url),
    new URL("../skills/second-opinion/references/adapter-devin.md", import.meta.url),
  ]) assert.equal(existsSync(asset), true, fileURLToPath(asset));
});

// Devin takes no --effort, so the slug list IS the usage. 0.9.19 shipped only a
// swe-2-max example and callers could not pick another effort; --help is
// the routing canon. README support tables list only receipt-confirmed Devin models.
test("help, skill and Devin adapter list the SWE-2 slugs and the swe alias", () => {
  const surfaces = {
    help: usageText(),
    skill: readFileSync(new URL("../skills/second-opinion/SKILL.md", import.meta.url), "utf8"),
    adapter: readFileSync(new URL("../skills/second-opinion/references/adapter-devin.md", import.meta.url), "utf8"),
  };
  for (const [name, text] of Object.entries(surfaces)) {
    for (const slug of ["swe-2-high", "swe-2-medium", "swe-2-max"]) assert.match(text, new RegExp(slug), `${name} lacks ${slug}`);
    assert.match(text, /SWE-2 High/, `${name} lacks what the swe alias runs as`);
    assert.match(text, /devin models list/, `${name} lacks how to refresh the list`);
  }
});

test("Devin docs distinguish unexposed apply_patch from verified runtime blocking", () => {
  for (const path of ["../skills/second-opinion/SKILL.md", "../skills/second-opinion/references/adapter-devin.md"]) {
    const doc = readFileSync(new URL(path, import.meta.url), "utf8");
    assert.match(doc, /`apply_patch`[^\n]*[\s\S]{0,100}3000\.10\.31[\s\S]{0,80}미노출/);
    assert.match(doc, /실제[^\n]*차단 성공으로 세지 않는다/);
  }
});

// Plan/review keep exec open and block Devin's direct write tools. Check the
// behavior each current surface promises, not a previous release's phrasing.
test("Devin help and public docs say plan/review leave exec open and a shell can still write", () => {
  const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
  const skill = read("../skills/second-opinion/SKILL.md");
  const skillDevinStart = skill.indexOf("### Devin CLI");
  const skillDevin = skill.slice(skillDevinStart, skill.indexOf("\n## ", skillDevinStart));
  const changelog = read("../../../CHANGELOG.md");
  const surfaces = [
    ["help", usageText(), [/write tools[\s\S]{0,80}exec stays open/, /running shell can still write/, /brief prohibits writes/, /worktree observation reports changes/]],
    ["SKILL mode table", skill, [/Devin은 PreToolUse로 쓰기 차단\(명령 실행은 허용\)[^\n]*\n[^\n]*Devin은 PreToolUse로 쓰기 차단\(명령 실행은 허용\)/]],
    ["SKILL Devin section", skillDevin, [/`exec`는 열어 두어/, /셸은 파일도 쓸 수 있어/, /쓰기는 brief로 금지하고 사후 관측으로 센다/]],
    ["adapter", read("../skills/second-opinion/references/adapter-devin.md"), [/`exec`는 열어 두어 리뷰어가/, /셸로 파일을 쓸 수 있으므로/, /brief에서 쓰기를 금지하고 호출 후 작업 트리 관측 결과를 확인한다/, /`exec`는 열어 둔다/]],
    ["receipts-and-internals", read("../skills/second-opinion/references/receipts-and-internals.md"), [/`exec`는 열어 두어 리뷰어가 git과 시험을 직접 돌린다/, /셸이 도는 이상 셸로 파일을 쓸 수 있으므로 brief로 금지하고 사후 관측으로 센다/]],
    ["README", read("../../../README.md"), [/`exec` open/]],
    ["README.ko", read("../../../README.ko.md"), [/`exec` 개방/]],
    ["CHANGELOG Unreleased", changelog.split("## 0.9.25")[0], [/모든 벤더의 live plan\/review/, /자식 실패·타임아웃은 원래 exit을 유지/]],
  ];
  const stale = /write\/edit\/exec|notebook_edit\/exec|쓰기·명령 (?:차단|도구)|blocks writes and command execution|위 다섯 도구/;
  for (const [name, text, patterns] of surfaces) {
    for (const pattern of patterns) assert.match(text, pattern, `${name} lacks ${pattern}`);
    assert.doesNotMatch(text, stale, `${name} still says exec is blocked`);
  }
  // Keep the historical transition in its original release entry.
  const entry = changelog.search(/Devin plan\/review에서 명령 실행\(`exec`\)을 연다/);
  const release = changelog.search(/^## 0\.9\.21 — /m);
  assert.ok(entry !== -1 && release !== -1 && entry < release, "the exec entry must sit outside the 0.9.21 release");
});

test("Devin help, comments, and public docs distinguish raw config paths from portable labels", () => {
  assert.match(usageText(), /Raw rows keep the exact isolation vector; portable[\s\S]{0,100}stable bundled labels/);
  for (const path of [
    "../skills/second-opinion/SKILL.md",
    "../skills/second-opinion/references/receipts-and-internals.md",
    "../../../CHANGELOG.md",
  ]) assert.match(readFileSync(new URL(path, import.meta.url), "utf8"), /bundled label/i, path);
  const adapter = readFileSync(new URL("../skills/second-opinion/references/adapter-devin.md", import.meta.url), "utf8");
  assert.match(adapter, /raw `hostIsolation\.argv`[\s\S]{0,240}`bundled:devin-isolated-config\.json`[\s\S]{0,80}`bundled:devin-readonly-config\.json`/);
  const dispatchSource = readFileSync(new URL("./dispatch.mjs", import.meta.url), "utf8");
  const portableSource = readFileSync(new URL("./portable-receipt.mjs", import.meta.url), "utf8");
  for (const source of [dispatchSource, portableSource]) assert.match(source, /stable bundled\s+(?:labels|label)/);
});

test("devin rejects image operations and effort before spawn", () => {
  assert.throws(
    () => buildVendorArgv({ ...DEVIN_FIXTURE, operation: "image-generate" }),
    (error) => error instanceof PolicyError && error.classification === "mode_unsupported",
  );
  assert.throws(
    () => parseCli(["--vendor", "devin", "--brief", brief, "--model", "swe-2-max", "--effort", "high"], root, CATALOG_FREE),
    /--effort is supported only/,
  );
});

test("devin cleanup never adopts a caller-supplied directory", async () => {
  const protectedRoot = makeTempDir("second-opinion-devin-protected-");
  const sentinel = join(protectedRoot, "keep.txt");
  writeFileSync(sentinel, "keep", "utf8");
  const callerStdout = memoryWriter();
  const code = await run({
    ...DEVIN_FIXTURE,
    devinTempRoot: protectedRoot,
    devinTranscript: join(protectedRoot, "caller-transcript.json"),
    dryRun: true,
  }, { stdout: callerStdout.stream, stderr: memoryWriter().stream });
  assert.equal(code, 0);
  assert.equal(readFileSync(sentinel, "utf8"), "keep");
  assert.equal(JSON.parse(callerStdout.value()).argv.includes(join(protectedRoot, "caller-transcript.json")), true);

  const ownedStdout = memoryWriter();
  assert.equal(await run({ ...DEVIN_FIXTURE, devinTranscript: undefined, dryRun: true }, {
    stdout: ownedStdout.stream,
    stderr: memoryWriter().stream,
  }), 0);
  const ownedArgv = JSON.parse(ownedStdout.value()).argv;
  const ownedTranscript = ownedArgv[ownedArgv.indexOf("--export") + 1];
  assert.equal(existsSync(dirname(ownedTranscript)), false, "dispatcher-owned Devin temp root is cleaned up");
});

test("grok accepts image generation only in default mode and rejects analysis", () => {
  assert.equal(effectiveVendorMode({ vendor: "grok", operation: "image-generate", mode: "default" }), "default");
  assert.deepEqual(buildVendorArgv({ vendor: "grok", operation: "image-generate", model: "grok-4.6", brief, cwd: root }),
    ["--prompt-file", resolve(brief), "--output-format", "json", "-m", "grok-4.6", "--cwd", root, "--permission-mode", "bypassPermissions"]);
  assert.throws(() => effectiveVendorMode({ vendor: "grok", operation: "image-generate", mode: "review" }),
    (error) => error instanceof PolicyError && error.classification === "mode_unsupported");
  assert.throws(() => buildVendorArgv({ vendor: "grok", operation: "image-analyze", brief, cwd: root }),
    (error) => error instanceof PolicyError && error.classification === "mode_unsupported");
  assert.throws(
    () => effectiveVendorMode({ vendor: "grok", operation: "image-analyze", mode: "default" }),
    (error) => error instanceof PolicyError && error.classification === "mode_unsupported",
  );
});

test("grok image-generate CLI, dry-run, and live-shaped receipts succeed while image-analyze fails before spawn", async () => {
  const dir = makeTempDir("second-opinion-grok-image-");
  const out = join(dir, "gen.json");
  const err = join(dir, "gen.err");
  const parsed = parseCli([
    "--vendor", "grok", "--operation", "image-generate", "--model", "grok-4.6",
    "--brief", brief, "--cwd", root, "--out", out, "--err", err,
  ], root, CATALOG_FREE);
  assert.equal(parsed.operation, "image-generate");
  assert.equal(parsed.mode, "default");
  assert.equal(parsed.model, "grok-4.6");

  for (const mode of ["default", "plan", "review"]) {
    const modeStderr = memoryWriter();
    const status = await executeCli([
      "--vendor", "grok", "--operation", "image-generate", "--mode", mode, "--model", "grok-4.6",
      "--brief", brief, "--cwd", root, "--out", out, "--err", err,
    ], { cwd: root, stdout: memoryWriter().stream, stderr: modeStderr.stream, ...CATALOG_FREE });
    assert.equal(status, 2, `explicit --mode ${mode} must be rejected`);
  }

  const dryStdout = memoryWriter();
  const dryStderr = memoryWriter();
  const dryStatus = await executeCli([
    "--vendor", "grok", "--operation", "image-generate", "--model", "grok-4.6",
    "--brief", brief, "--cwd", root, "--out", out, "--err", err, "--dry-run",
  ], { cwd: root, stdout: dryStdout.stream, stderr: dryStderr.stream, ...CATALOG_FREE });
  assert.equal(dryStatus, 0, dryStderr.value());
  const dryPayload = JSON.parse(dryStdout.value());
  assert.equal(dryPayload.operation, "image-generate");
  assert.equal(dryPayload.requestedMode, "default");
  assert.equal(dryPayload.effectiveMode, "default");
  assert.ok(dryPayload.argv.includes("--permission-mode"));
  assert.equal(dryPayload.argv[dryPayload.argv.indexOf("--permission-mode") + 1], "bypassPermissions");

  const analyzeRaw = join(dir, "analyze.raw.jsonl");
  const analyzePortable = join(dir, "analyze.portable.jsonl");
  const analyzeOut = join(dir, "analyze.out");
  const analyzeErr = join(dir, "analyze.err");
  const analyzeCliStderr = memoryWriter();
  const analyzeCliStatus = await executeCli([
    "--vendor", "grok", "--operation", "image-analyze", "--model", "grok-4.6",
    "--brief", brief, "--input", input1, "--cwd", root, "--out", analyzeOut, "--err", analyzeErr,
  ], {
    cwd: root,
    stdout: memoryWriter().stream,
    stderr: analyzeCliStderr.stream,
    env: { ...CATALOG_FREE.env, SECOND_OPINION_RECEIPT: analyzeRaw, SECOND_OPINION_PORTABLE_RECEIPT: analyzePortable },
    cachePath: CATALOG_FREE.cachePath,
  });
  assert.equal(analyzeCliStatus, 2);
  assert.match(analyzeCliStderr.value(), /image-analyze|unsupported|not supported/i);

  const analyzeRunRaw = join(dir, "analyze-run.raw.jsonl");
  const analyzeRunPortable = join(dir, "analyze-run.portable.jsonl");
  const analyzeRunStatus = await run({
    ...GROK_FIXTURE,
    operation: "image-analyze",
    inputs: [input1],
    brief,
    cwd: root,
    out: analyzeOut,
    err: analyzeErr,
    timeout: 2,
    dryRun: false,
  }, {
    spawn: () => { throw new Error("image-analyze must not spawn grok"); },
    stderr: memoryWriter().stream,
    env: { SECOND_OPINION_RECEIPT: analyzeRunRaw, SECOND_OPINION_PORTABLE_RECEIPT: analyzeRunPortable },
  });
  assert.equal(analyzeRunStatus, 2);
  assert.equal(receiptLines(analyzeRunRaw)[0].invoked, false);
  assert.equal(receiptLines(analyzeRunRaw)[0].exit, 2);
  assert.equal(receiptLines(analyzeRunRaw)[0].operation, "image-analyze");
  assert.equal(receiptLines(analyzeRunPortable)[0].invoked, false);
  assert.equal(receiptLines(analyzeRunPortable)[0].exit, 2);
  assert.equal(receiptLines(analyzeRunPortable)[0].operation, "image-analyze");

  const liveRaw = join(dir, "live.raw.jsonl");
  const livePortable = join(dir, "live.portable.jsonl");
  const grokSample = join(dir, "grok-sample.png");
  const liveEnvelope = JSON.stringify({
    text: `Saved PNG to ${grokSample}`,
    stopReason: "end_turn",
    modelUsage: {
      "grok-4.7-build": { inputTokens: 61867, outputTokens: 1135, cacheReadInputTokens: 182016, cacheCreationInputTokens: 0 },
    },
    usage: { input_tokens: 61867, output_tokens: 1135, total_tokens: 245018 },
    total_cost_usd: 0.07532768,
  });
  const liveStatus = await run({
    ...GROK_FIXTURE,
    operation: "image-generate",
    mode: undefined,
    model: "grok-4.7",
    brief,
    cwd: root,
    out,
    err,
    timeout: 2,
    dryRun: false,
  }, {
    spawn: () => fakeChild((child) => {
      child.stdin.on("end", () => {
        writeFileSync(grokSample, buildMinimalPngHeader(256, 256, 2));
        child.stdout.end(liveEnvelope);
        child.stderr.end();
        queueMicrotask(() => child.emit("close", 0, null));
      });
      child.stdin.resume();
    }),
    stderr: memoryWriter().stream,
    env: { SECOND_OPINION_RECEIPT: liveRaw, SECOND_OPINION_PORTABLE_RECEIPT: livePortable },
  });
  assert.equal(liveStatus, 0);
  const rawRow = receiptLines(liveRaw)[0];
  const portableRow = receiptLines(livePortable)[0];
  assert.equal(rawRow.imageGenerate.outputs.length, 1);
  assert.equal(rawRow.imageGenerate.outputs[0].path, grokSample);
  assert.equal(rawRow.operation, "image-generate");
  assert.equal(rawRow.requestedMode, "default");
  assert.equal(rawRow.effectiveMode, "default");
  assert.equal(rawRow.modelReported, "observed");
  assert.equal(rawRow.vendorUsageStatus, "ok");
  assert.equal(rawRow.vendorUsage.source, "grok-result-json");
  assert.equal(rawRow.vendorUsage.inputTokens, 61867);
  assert.equal(rawRow.vendorUsage.outputTokens, 1135);
  assert.deepEqual(rawRow.vendorUsage.actualModels, ["grok-4.7-build"]);
  assert.equal(portableRow.operation, "image-generate");
  assert.equal(portableRow.requestedMode, "default");
  assert.equal(portableRow.effectiveMode, "default");
  assert.equal(portableRow.modelReported, "observed");
  assert.equal(portableRow.vendorUsageStatus, "ok");
  assert.equal(portableRow.vendorUsage.source, "grok-result-json");
  assert.equal(portableRow.vendorUsage.inputTokens, 61867);
  assert.equal(portableRow.vendorUsage.outputTokens, 1135);
  assert.deepEqual(portableRow.vendorUsage.actualModels, ["grok-4.7-build"]);
});

test("run does not write grok brief to stdin", async () => {
  const out = join(root, "grok-stdin.out");
  const err = join(root, "grok-stdin.err");
  let stdin = "";
  const spawnFake = () => fakeChild((child) => {
    child.stdin.on("data", (chunk) => { stdin += chunk; });
    child.stdin.on("end", () => {
      child.stdout.end(grokResult());
      child.stderr.end();
      queueMicrotask(() => child.emit("close", 0, null));
    });
    child.stdin.resume();
  });
  const code = await run({ ...GROK_FIXTURE, brief, cwd: root, out, err, timeout: 2, dryRun: false }, {
    spawn: spawnFake, stderr: memoryWriter().stream,
  });
  assert.equal(code, 0);
  assert.equal(stdin, "");
});

test("grok portable receipt keeps grok-result-json usage", async () => {
  const out = join(root, "grok-portable.out");
  const err = join(root, "grok-portable.err");
  const raw = join(root, "grok-portable-raw.jsonl");
  const portable = join(root, "grok-portable.jsonl");
  const spawnFake = () => fakeChild((child) => {
    child.stdin.on("end", () => {
      child.stdout.end(grokResult());
      child.stderr.end();
      queueMicrotask(() => child.emit("close", 0, null));
    });
    child.stdin.resume();
  });
  const code = await run({ ...GROK_FIXTURE, brief, cwd: root, out, err, timeout: 2, dryRun: false }, {
    spawn: spawnFake, stderr: memoryWriter().stream,
    env: { SECOND_OPINION_RECEIPT: raw, SECOND_OPINION_PORTABLE_RECEIPT: portable },
  });
  assert.equal(code, 0);
  assert.equal(receiptLines(raw)[0].vendorUsage.source, "grok-result-json");
  assert.equal(receiptLines(raw)[0].vendorUsageStatus, "ok");
  assert.equal(receiptLines(portable)[0].vendorUsage.source, "grok-result-json");
  assert.equal(receiptLines(portable)[0].vendorUsageStatus, "ok");
});

test("pre-spawn failures record no isolation while dry-runs retain the plan", async () => {
  const captured = [];
  const receiptWriters = {
    raw: (_stderr, options, _exit, _startedAt, invoked) => {
      captured.push({ sink: "raw", invoked, hostIsolation: options.hostIsolation });
    },
    portable: (_stderr, options, _exit, _startedAt, invoked) => {
      captured.push({ sink: "portable", invoked, hostIsolation: options.hostIsolation });
    },
  };
  const stdout = memoryWriter();
  const stderr = memoryWriter();
  const base = {
    vendor: "grok",
    operation: "text",
    mode: "review",
    model: "grok-4",
    brief,
    cwd: root,
    timeout: 2,
  };
  const planned = {
    argv: ["--permission-mode", "plan", "--tools", "read_file,grep,list_dir", "--no-subagents"],
    env: Object.entries(GROK_HARNESS_ISOLATION_ENV).map(([name, value]) => `${name}=${value}`),
  };

  assert.equal(await run({ ...base, dryRun: false }, {
    spawn: () => { throw new Error("must not spawn"); },
    stdout: stdout.stream,
    stderr: stderr.stream,
    env: {},
    receiptWriters,
  }), 2);
  assert.deepEqual(captured.splice(0), [
    { sink: "raw", invoked: false, hostIsolation: { argv: [], env: [] } },
    { sink: "portable", invoked: false, hostIsolation: { argv: [], env: [] } },
  ]);

  assert.equal(await run({
    ...base,
    out: join(root, "host-isolation-dry.out"),
    err: join(root, "host-isolation-dry.err"),
    dryRun: true,
  }, {
    spawn: () => { throw new Error("dry-run must not spawn"); },
    stdout: stdout.stream,
    stderr: stderr.stream,
    env: {},
    receiptWriters,
  }), 0);
  assert.deepEqual(captured.splice(0), [
    { sink: "raw", invoked: false, hostIsolation: planned },
    { sink: "portable", invoked: false, hostIsolation: planned },
  ]);

  const spawnFake = () => fakeChild((child) => {
    child.stdin.on("end", () => {
      child.stdout.end(grokResult());
      child.stderr.end();
      queueMicrotask(() => child.emit("close", 0, null));
    });
    child.stdin.resume();
  });
  assert.equal(await run({
    ...base,
    out: join(root, "host-isolation-run.out"),
    err: join(root, "host-isolation-run.err"),
    dryRun: false,
  }, {
    spawn: spawnFake,
    stdout: stdout.stream,
    stderr: stderr.stream,
    env: {},
    receiptWriters,
  }), 0);
  assert.deepEqual(captured.splice(0), [
    { sink: "raw", invoked: true, hostIsolation: planned },
    { sink: "portable", invoked: true, hostIsolation: planned },
  ]);
});

test("grok plan and review use permission-mode plan as a floor under the tool allowlist", () => {
  const grokDefault = buildVendorArgv(GROK_FIXTURE);
  assert.deepEqual(
    grokDefault.filter((_, index, argv) => argv[index - 1] === "--permission-mode" || argv[index] === "--permission-mode"),
    ["--permission-mode", "bypassPermissions"],
  );
  for (const mode of ["plan", "review"]) {
    const argv = buildVendorArgv({ ...GROK_FIXTURE, mode });
    assert.deepEqual(
      argv.filter((_, index) => argv[index] === "--permission-mode" || argv[index - 1] === "--permission-mode"),
      ["--permission-mode", "plan"],
      mode,
    );
    assert.deepEqual(
      argv.slice(argv.indexOf("--tools"), argv.indexOf("--tools") + 3),
      ["--tools", "read_file,grep,list_dir", "--no-subagents"],
      mode,
    );
  }
});

test("grok plan and review force harness-compat isolation env without writing config.toml", async () => {
  assert.equal(grokNeedsHarnessIsolation(GROK_FIXTURE), false);
  assert.equal(grokNeedsHarnessIsolation({ ...GROK_FIXTURE, mode: "review" }), true);
  const forcedOff = applyGrokHarnessIsolationEnv({ GROK_CLAUDE_SKILLS_ENABLED: "true", grok_claude_mcps_enabled: "1" });
  assert.equal(forcedOff.GROK_CLAUDE_SKILLS_ENABLED, "false");
  assert.equal(forcedOff.GROK_CLAUDE_MCPS_ENABLED, "false");
  assert.equal(Object.keys(forcedOff).some((key) => key === "grok_claude_mcps_enabled"), false);
  for (const [key, value] of Object.entries(GROK_HARNESS_ISOLATION_ENV)) {
    assert.equal(forcedOff[key], value, key);
  }

  const out = join(root, "grok-isolate.out");
  const err = join(root, "grok-isolate.err");
  let childEnv;
  const spawnFake = (_executable, _argv, spawnOptions) => {
    childEnv = spawnOptions.env;
    return fakeChild((child) => {
      child.stdin.on("end", () => {
        child.stdout.end(grokResult());
        child.stderr.end();
        queueMicrotask(() => child.emit("close", 0, null));
      });
      child.stdin.resume();
    });
  };
  const code = await run({ ...GROK_FIXTURE, mode: "review", brief, cwd: root, out, err, timeout: 2, dryRun: false }, {
    spawn: spawnFake,
    stderr: memoryWriter().stream,
    env: { GROK_CLAUDE_SKILLS_ENABLED: "true", GROK_CURSOR_HOOKS_ENABLED: "true" },
  });
  assert.equal(code, 0);
  assert.equal(childEnv.GROK_CLAUDE_SKILLS_ENABLED, "false");
  assert.equal(childEnv.GROK_CURSOR_HOOKS_ENABLED, "false");
  assert.equal(childEnv.GROK_CLAUDE_AGENTS_ENABLED, "false");
  assert.equal(childEnv.GROK_CODEX_SESSIONS_ENABLED, "false");
  assert.equal(Object.keys(GROK_HARNESS_ISOLATION_ENV).length, 13);
});

test("explicit plan and review modes map to provider-native argv", () => {
  for (const fixture of MODE_FIXTURES) {
    assert.equal(effectiveVendorMode(fixture), fixture.effectiveMode, `${fixture.vendor}/${fixture.mode}`);
    assert.equal(effectiveInputProfile(fixture), fixture.inputProfile, `${fixture.vendor}/${fixture.mode}`);
    assert.deepEqual(withoutReviewDeny(buildVendorArgv(fixture)), fixture.argv, `${fixture.vendor}/${fixture.mode}`);
    if (fixture.vendor === "claude") {
      // A permission mode keeps the shell available to the headless child.
      assert.equal(fixture.argv[fixture.argv.indexOf("--permission-mode") + 1], "bypassPermissions", `${fixture.vendor}/${fixture.mode} never prompts`);
      for (const forbidden of ["plan", "acceptEdits", "dontAsk", "auto"]) {
        assert.equal(fixture.argv.includes(forbidden), false, `${fixture.vendor}/${fixture.mode} must not use ${forbidden}`);
      }
      // The shell is here for git history and the suite. Built-in Write/Edit/Agent
      // tools stay out, while shell commands need no individual approval.
      assert.equal(fixture.argv.some((value) => /(?:Write|Edit|Agent)/.test(value)), false, `${fixture.vendor}/${fixture.mode} must not expose write or subagent tools`);
      assert.equal(fixture.argv.some((value) => value.startsWith("--allowed-tools")), false, `${fixture.mode} has no command-shape rules`);
      assert.deepEqual(fixture.argv.filter((value) => value.startsWith("--tools=")), ["--tools=Read,Glob,Grep,Bash,PowerShell"], `${fixture.vendor}/${fixture.mode} closed tool allowlist`);
    }
  }
  assert.throws(
    () => buildVendorArgv({ ...FIXTURES[0], mode: "plan" }),
    (error) => error instanceof PolicyError && error.classification === "mode_unsupported",
  );
});

// The Claude channel's `default` used to be `--tools=` — no tools at
// all — while explicit --mode plan|review could at least inspect the workspace. The general
// call was weaker than the restricted ones, so anything asked to implement had
// to ship its patch as output text. That empty allowlist was a review-only
// bridge (f6b6953) frozen into the default branch when explicit modes landed
// (60a760f), and left in place by the review-identity fix (6a83b66). This test
// pins the permission split so the bridge cannot be re-inherited: default is
// full access, explicit plan/review omit Write/Edit but retain a git shell, and neither uses a sandbox,
// worktree, snapshot, or rewritten cwd as the permission model.
test("Claude default stays full access while explicit plan and review use the restricted tool set", async () => {
  const claudeDefault = FIXTURES.find((fixture) => fixture.vendor === "claude");
  const defaultArgv = buildVendorArgv(claudeDefault);
  assert.deepEqual(defaultArgv, claudeDefault.argv);

  // An empty allowlist is the exact regression: it must not survive anywhere in
  // the default call, in either spelling.
  assert.equal(defaultArgv.includes("--tools="), false, "default must not ship an empty tool allowlist");
  assert.equal(defaultArgv.some((value) => /^--tools=\s*$/.test(value)), false, "default must not ship a blank tool allowlist");

  // The two flags that actually let the default call do work rather than
  // describe it.
  assert.ok(defaultArgv.includes("--tools=default"), "default must open the full built-in tool set");
  assert.ok(defaultArgv.includes("--dangerously-skip-permissions"), "default must run non-interactively without a permission prompt");

  // No restricted-mode or permission-workflow behavior may leak back into default.
  assert.equal(defaultArgv.some((value) => value.startsWith("--permission-mode")), false, "default must not enable a permission workflow");
  assert.equal(defaultArgv.some((value) => value.includes("Read,Glob,Grep")), false, "default must not inherit the restricted allowlist");

  // --safe-mode is configuration isolation (CLAUDE.md, hooks, plugins, MCP),
  // not a filesystem sandbox. It coexists with full access and stays.
  assert.ok(defaultArgv.includes("--safe-mode"), "default keeps configuration isolation");

  const readOnly = MODE_FIXTURES.filter((fixture) => fixture.vendor === "claude");
  assert.deepEqual(readOnly.map((fixture) => fixture.mode), ["plan", "review"]);
  for (const fixture of readOnly) {
    const argv = buildVendorArgv(fixture);
    assert.deepEqual(withoutReviewDeny(argv), fixture.argv, fixture.mode);
    assert.deepEqual(argv.filter((value) => value.startsWith("--tools=")), ["--tools=Read,Glob,Grep,Bash,PowerShell"], `${fixture.mode} restricted tool set`);
    assert.equal(argv.includes("--tools=default"), false, `${fixture.mode} must not open the full tool set`);
    assert.equal(argv.includes("--dangerously-skip-permissions"), false, `${fixture.mode} must not skip permissions`);
    for (const forbidden of ["Write", "Edit", "Agent"]) {
      assert.equal(argv.some((value) => value.includes(forbidden)), false, `${fixture.mode} must not expose ${forbidden}`);
    }
  }

  // Omitting --mode stays default end to end: the dispatcher never guesses an
  // unstated mode, and the receipt keeps the same identity it always had.
  const receipt = join(root, "claude-default-permission.jsonl");
  const out = join(root, "claude-default-permission.out");
  const err = join(root, "claude-default-permission.err");
  let captured;
  const spawnFake = (_executable, argv, spawnOptions) => {
    captured = { argv, spawnOptions };
    return fakeChild((child) => {
      child.stdin.on("end", () => {
        child.stdout.end(claudeStreamResult());
        child.stderr.end();
        queueMicrotask(() => child.emit("close", 0, null));
      });
      child.stdin.resume();
    });
  };
  assert.equal(claudeDefault.mode, undefined, "the default fixture must carry no explicit mode");
  const code = await run({ ...claudeDefault, brief, cwd: root, out, err, timeout: 2, dryRun: false }, {
    spawn: spawnFake, stderr: memoryWriter().stream, env: { SECOND_OPINION_RECEIPT: receipt },
  });
  assert.equal(code, 0);
  const [row] = receiptLines(receipt);
  assert.equal(row.requestedMode, "default");
  assert.equal(row.effectiveMode, "default");
  assert.equal(row.inputProfile, "none");
  assert.deepEqual(captured.argv, claudeDefault.argv);

  // The split is flags only. Every Claude argv is pure vendor flags carrying no
  // directory of its own, and the child runs in the caller's real cwd — no
  // isolation primitive is introduced as the permission model.
  for (const fixture of [claudeDefault, ...readOnly]) {
    const label = fixture.mode ?? "default";
    const argv = buildVendorArgv(fixture);
    for (const value of argv) {
      assert.doesNotMatch(value, /sandbox|worktree|snapshot/i, `${label}: ${value}`);
      assert.equal(value.includes(fixture.cwd), false, `${label} argv must carry no directory: ${value}`);
    }
    assert.equal(argv.includes("--add-dir"), false, `${label} must not rewrite scope`);
    assert.equal(argv.includes("--cwd"), false, `${label} must not rewrite cwd`);
  }
  assert.equal(captured.spawnOptions.cwd, root, "the Claude child runs in the caller's real cwd");
  assert.equal(row.cwd, root);

  const planDryRun = memoryWriter();
  assert.equal(await executeCli([
    "--vendor", "claude", "--operation", "text", "--mode", "plan", "--brief", brief,
    "--cwd", root, "--model", "opus", "--effort", "high",
    "--out", join(root, "claude-plan-cwd.out"), "--err", join(root, "claude-plan-cwd.err"), "--dry-run",
  ], { cwd: root, stdout: planDryRun.stream, stderr: memoryWriter().stream }), 0);
  assert.equal(JSON.parse(planDryRun.value()).cwd, root, "explicit plan keeps the same real cwd");
});

test("AGY explicit modes compose the native-readonly profile while every other input stays byte-identical", () => {
  const original = Buffer.from("inspect git diff origin/main, then review 현재 파일\n", "utf8");
  for (const mode of ["plan", "review"]) {
    const composed = composeVendorInput({ vendor: "agy", operation: "text", mode }, original);
    assert.notStrictEqual(composed, original);
    assert.match(composed.toString("utf8"), /profile="agy-native-readonly\/v1"/);
    assert.match(composed.toString("utf8"), /Use only Antigravity native file listing, file reading, and code-search tools/);
    assert.match(composed.toString("utf8"), /Do not request or invoke terminal, command, shell/);
    const offset = composed.indexOf(original);
    assert.notEqual(offset, -1);
    assert.deepEqual(composed.subarray(offset, offset + original.length), original);
  }
  for (const options of [
    { vendor: "agy", operation: "text", mode: "default" },
    { vendor: "codex", operation: "text", mode: "review" },
    { vendor: "claude", operation: "text", mode: "review" },
  ]) {
    assert.strictEqual(composeVendorInput(options, original), original);
    assert.equal(effectiveInputProfile(options), "none");
  }
});

test("codex omits --skip-git-repo-check inside a git work tree", () => {
  const inTree = buildVendorArgv({ vendor: "codex", operation: "text", model: "m", effort: "high", inputs: [], isGitRepo: true });
  assert.equal(inTree.includes("--skip-git-repo-check"), false);
  assert.deepEqual(inTree, ["exec", "-c", "approval_policy=\"never\"", "-m", "m", "-c", "model_reasoning_effort=\"high\"", "-"]);
});

function modelCache(entries, raw) {
  const home = makeTempDir("second-opinion-model-cache-");
  writeFileSync(
    join(home, "models_cache.json"),
    raw ?? JSON.stringify({ models: entries.map((entry) => typeof entry === "string" ? { slug: entry } : entry) }),
  );
  return home;
}

test("model@effort shorthand splits only a recognized final suffix when effort is absent", () => {
  assert.deepEqual(splitModelEffort("luna@high", undefined), { model: "luna", effort: "high" });
  assert.deepEqual(splitModelEffort("future@family@xhigh", undefined), { model: "future@family", effort: "xhigh" });
  assert.deepEqual(splitModelEffort("5.6 sol@ultra", undefined), { model: "5.6 sol", effort: "ultra" });
  assert.deepEqual(splitModelEffort("5.5@maximum", undefined), { model: "5.5", effort: "max" });
  assert.deepEqual(splitModelEffort("opus@very-high", undefined), { model: "opus", effort: "xhigh" });
  assert.deepEqual(splitModelEffort("opus@very_high", undefined), { model: "opus", effort: "xhigh" });
  assert.deepEqual(splitModelEffort("opus@minimal", undefined), { model: "opus@minimal", effort: undefined });
  assert.deepEqual(splitModelEffort("luna@turbo", undefined), { model: "luna@turbo", effort: undefined });
  assert.deepEqual(splitModelEffort("luna@high", "medium"), { model: "luna@high", effort: "medium" });
});

test("Codex model aliases resolve through exact or unique cache matches and otherwise preserve input", () => {
  const unique = modelCache(["gpt-5.6-luna", "gpt-5.6-sol", "gpt-5.6-terra"]);
  assert.equal(resolveCodexModelAlias("gpt-5.6-luna", { CODEX_HOME: unique }), "gpt-5.6-luna");
  assert.equal(resolveCodexModelAlias("GPT-5.6-LUNA", { CODEX_HOME: unique }), "gpt-5.6-luna");
  assert.equal(resolveCodexModelAlias("gpt 5.6 luna", { CODEX_HOME: unique }), "gpt-5.6-luna");
  assert.equal(resolveCodexModelAlias("5.6 sol", { CODEX_HOME: unique }), "gpt-5.6-sol");
  assert.equal(resolveCodexModelAlias("luna", { CODEX_HOME: unique }), "gpt-5.6-luna");
  assert.equal(resolveCodexModelAlias("sol", { CODEX_HOME: unique }), "gpt-5.6-sol");
  assert.equal(resolveCodexModelAlias("unknown", { CODEX_HOME: unique }), "unknown");

  const ambiguous = modelCache(["gpt-5.6-luna", "vendor-preview-luna"]);
  assert.equal(resolveCodexModelAlias("luna", { CODEX_HOME: ambiguous }), "luna");

  const malformed = modelCache([], "{not-json");
  assert.equal(resolveCodexModelAlias("luna", { CODEX_HOME: malformed }), "luna");
  assert.equal(resolveCodexModelAlias("luna", { CODEX_HOME: join(root, "missing-model-cache") }), "luna");
});

const PINNED_CATALOGS = Object.freeze({
  codex: ["gpt-5.6-luna", "gpt-5.6-sol"],
  agy: ["gemini-3.8-flash-high", "claude-opus-4-6-thinking"],
  claude: [
    { value: "opus", resolvedModel: "claude-opus-5", displayName: "Opus 5" },
    { value: "claude-fable-5[1m]", resolvedModel: "claude-fable-5", displayName: "Fable 5" },
  ],
  grok: ["grok-4.6"],
});

// Before this, only codex resolved behind an explicit --vendor; every other vendor
// received the caller's raw string, so a name the vendor does not publish passed
// --dry-run intact and only failed once the call was actually paid for.
test("a pinned --vendor resolves its model through that one vendor's catalog", () => {
  const deps = { modelCatalogs: PINNED_CATALOGS };
  assert.equal(resolveVendorModelAlias("codex", "luna", deps), "gpt-5.6-luna");
  assert.equal(resolveVendorModelAlias("codex", "5.6 SOL", deps), "gpt-5.6-sol");
  // The display label agy's picker shows and the slug `agy models` prints normalize
  // onto the same key, so the label reaches agy as the slug agy publishes.
  assert.equal(resolveVendorModelAlias("agy", "Gemini 3.8 Flash (High)", deps), "gemini-3.8-flash-high");
  assert.equal(resolveVendorModelAlias("agy", "opus 4.6", deps), "claude-opus-4-6-thinking");
  assert.equal(resolveVendorModelAlias("claude", "fable", deps), "claude-fable-5");
  assert.equal(resolveVendorModelAlias("claude", "opus 5", deps), "claude-opus-5");
  assert.equal(resolveVendorModelAlias("grok", "GROK 4.6", deps), "grok-4.6");
  // A bare family name becomes the newest slug in the catalog, on claude too, so
  // the receipt names the version that ran rather than the alias.
  assert.equal(resolveVendorModelAlias("claude", "opus", deps), "claude-opus-5");

  // The pin decides which catalog is consulted, so a name another vendor owns is
  // not borrowed across the boundary.
  assert.equal(resolveVendorModelAlias("agy", "luna", deps), "luna");
  assert.equal(resolveVendorModelAlias("claude", "gemini-3.8-flash-high", deps), "gemini-3.8-flash-high");
  assert.equal(resolveVendorModelAlias("agy", "Claude Code opus 4.6", deps), "Claude Code opus 4.6");
  assert.equal(resolveVendorModelAlias("claude", "Claude Code opus 4.6", deps), "claude-opus-4-6");

  // Anything short of exactly one winning model hands back what the caller wrote.
  assert.equal(resolveVendorModelAlias("codex", "unknown-model", deps), "unknown-model");
  assert.equal(resolveVendorModelAlias("codex", "luna", { modelCatalogs: { codex: ["gpt-5.6-luna", "vendor-5.6-luna"] } }), "luna");
  assert.equal(resolveVendorModelAlias("claude", "fable", { modelCatalogs: {} }), "fable");
  assert.equal(resolveVendorModelAlias("claude", "fable", CATALOG_FREE), "fable");
  assert.equal(resolveVendorModelAlias("codex", "luna", CATALOG_FREE), "luna");
  assert.equal(resolveVendorModelAlias("claude", undefined, deps), undefined);
  // The alias spelling --vendor accepts is not the key the catalog is filed under,
  // and only one normalization call joins them. Without this row, dropping it makes
  // every antigravity catalog lookup return nothing and the feature half-dies green.
  assert.equal(
    parseCli(["--vendor", "antigravity", "--operation", "text", "--brief", brief, "--model", "opus 4.6"], root, deps).model,
    "claude-opus-4-6-thinking",
  );
});

// The two directions of boundary matching are the same rank and read alike, and
// the first version of this feature took both. On the real catalogs that meant
// `claude-sonnet-4` came back as `claude-sonnet-4-6` — a caller pinning an older
// model silently got a newer one, with the receipt naming the substitute.
test("a pinned vendor accepts a dropped namespace but never a trailing version or effort", () => {
  // Codex's provider-namespaced slugs are opencodex routes, not Codex models (0.9.21):
  // the name the caller wrote goes through as written instead of being routed there.
  // 0.9.18 through 0.9.20 resolved both of these to anthropic/claude-opus-4-6.
  const namespaced = { modelCatalogs: { codex: ["anthropic/claude-opus-4-6", "gpt-5.6-luna"] } };
  assert.equal(resolveVendorModelAlias("codex", "claude-opus-4-6", namespaced), "claude-opus-4-6");
  assert.equal(resolveVendorModelAlias("codex", "opus-4-6", namespaced), "opus-4-6");

  // AGY publishes every model with a trailing effort, and a version-bumped sibling
  // of a model the caller named exactly. Neither extra tail is the caller's model.
  const trailing = { modelCatalogs: { agy: ["claude-sonnet-4-6", "gpt-oss-120b-medium"] } };
  assert.equal(resolveVendorModelAlias("agy", "claude-sonnet-4", trailing), "claude-sonnet-4");
  assert.equal(resolveVendorModelAlias("agy", "gpt-oss-120b", trailing), "gpt-oss-120b");
  // Exactly the published name still resolves to itself, so the guard rejects the
  // substitution rather than the whole vendor.
  assert.equal(resolveVendorModelAlias("agy", "gpt-oss-120b-medium", trailing), "gpt-oss-120b-medium");

  // What this costs, recorded so a later round sees the price and not just the win.
  // A dated snapshot is arguably the same model, and its undated spelling no longer
  // expands. Measured against the real Codex catalog, 59 of 107 truncated inputs
  // lose resolution this way; all but a handful are prefixes nobody types
  // (`nvidia-google`, `openrouter-z`). The vendor rejects them loudly, which is the
  // documented failure, and the same rule is what stops `claude-sonnet-4` from
  // silently becoming `claude-sonnet-4-6`. Do not buy these back with a
  // "trailing tokens that look like a date" exception: that list has no end.
  const dated = { modelCatalogs: { codex: ["anthropic/claude-opus-4-5-20251101"] } };
  assert.equal(resolveVendorModelAlias("codex", "anthropic/claude-opus-4-5", dated), "anthropic/claude-opus-4-5");
  // The same string as before, but now forwarded as written, not matched: the one
  // catalog entry is an opencodex route.
  assert.equal(
    resolveVendorModelAlias("codex", "anthropic/claude-opus-4-5-20251101", dated),
    "anthropic/claude-opus-4-5-20251101",
  );
  assert.equal(resolveVendorModelAlias("codex", "claude-opus-4-5-20251101", dated), "claude-opus-4-5-20251101");

  // The reachable harm: agy exits 1 when a suffixed model is paired with --effort,
  // so a rename here turns a call that reached the vendor into a dispatcher-made
  // failure. The caller's spelling has to survive to the argv.
  const parsed = parseCli(
    ["--vendor", "agy", "--operation", "text", "--brief", brief, "--model", "gpt-oss-120b", "--effort", "high"],
    root,
    trailing,
  );
  assert.equal(parsed.model, "gpt-oss-120b");
  assert.ok(buildVendorArgv({ ...parsed, cwd: root, timeout: 3600 }).includes("gpt-oss-120b"));

  // The variant is dropped before the winners are picked, not after: these two used
  // to tie at the same rank and cancel each other out as ambiguous. 0.9.18 through
  // 0.9.20 then answered with the namespaced entry; that entry is an opencodex route,
  // so nothing survives and the caller's name goes through as written.
  const mixed = { modelCatalogs: { codex: ["anthropic/claude-opus-4-6", "claude-opus-4-6-thinking"] } };
  assert.equal(resolveVendorModelAlias("codex", "claude-opus-4-6", mixed), "claude-opus-4-6");

  // Automatic routing keeps both directions: there the caller has delegated the
  // name outright, and this round does not change what it accepts.
  assert.deepEqual(
    resolveModelRoute("gpt-oss-120b", { modelCatalogs: { codex: ["gpt-5.6-luna"], agy: ["gpt-oss-120b-medium"], claude: ["opus"] } }),
    { vendor: "agy", model: "gpt-oss-120b-medium" },
  );
});

test("a pinned vendor's resolved model is revalidated before it can reach argv", () => {
  // `--model` rejects a leading dash and control characters, and the catalog is not
  // a trusted source for either. The automatic route has this row; the pinned route
  // reaches the same check only because resolution happens before it.
  assert.throws(
    () => parseCli(
      ["--vendor", "codex", "--operation", "text", "--brief", brief, "--model", "safe-name"],
      root,
      { modelCatalogs: { codex: [{ canonical: "-unsafe", aliases: ["safe-name"], efforts: [] }] } },
    ),
    /--model must be non-empty/,
  );
});

test("a pinned vendor goes ahead on an old catalog, refreshes it in the background, and keeps its own effort set", () => {
  const home = modelCache(["gpt-5.6-luna"]);
  const cachePath = join(makeTempDir("second-opinion-pinned-cache-"), "catalog.json");
  const staleText = JSON.stringify({
    schemaVersion: 1,
    checkedAt: 1_000_000_000_000,
    degraded: false,
    vendors: {
      codex: { available: true, models: [{ canonical: "gpt-5.6-luna", aliases: ["luna"], efforts: ["high"] }] },
      agy: { available: true, models: [{ canonical: "gemini-3.8-flash-high", aliases: ["gemini-3.8-flash-high"], efforts: [] }] },
      claude: { available: true, models: [{ canonical: "claude-opus-5", aliases: ["opus", "Opus 5"], efforts: ["high"], family: "opus", latestAlias: "opus" }] },
      grok: { available: true, models: [{ canonical: "grok-4.6", aliases: ["grok-4.6"], efforts: [] }] },
    },
  });
  writeFileSync(cachePath, staleText);
  let providerCalls = 0;
  const launches = [];
  const deps = {
    env: { CODEX_HOME: home },
    cachePath,
    // A day past the 24h TTL. Refreshing inside the call would charge this
    // dispatch for three provider startups; the refresh is detached instead.
    now: () => 1_000_000_000_000 + (25 * 60 * 60 * 1000),
    spawnSync: () => { providerCalls += 1; return { status: 1, stdout: "", stderr: "" }; },
    launchCatalogRefresh: (request) => launches.push(request),
  };
  const claude = (...extra) => ["--vendor", "claude", "--operation", "text", "--brief", brief,
    "--out", join(root, "pinned.out"), "--err", join(root, "pinned.err"), ...extra];

  const parsed = parseCli(claude("--model", "Opus 5", "--effort", "high"), root, deps);
  assert.equal(parsed.model, "claude-opus-5");
  assert.equal(parsed.modelRequested, "Opus 5", "the caller's own name stays on the receipt beside the executed one");
  assert.equal(providerCalls, 0, "the call itself runs no catalog listing");
  assert.equal(launches.length, 1, "an old catalog starts one background refresh");
  assert.equal(launches[0].cachePath, cachePath);
  assert.equal(readFileSync(cachePath, "utf8"), staleText, "the call uses the catalog it found; only the refresh rewrites it");

  // The catalog resolves the name only. Binding the matched record's advertised
  // efforts would let a cache decide what a pinned vendor accepts, and this row
  // advertises "high" alone while claude takes low through max.
  assert.equal(parseCli(claude("--model", "Opus 5", "--effort", "max"), root, deps).effort, "max");
  assert.equal(providerCalls, 0);
  assert.equal(launches.length, 1, "the first refresh still holds the lock, so the second call starts none");
});

test("a pinned vendor's dry-run and receipt report the resolved model and keep the requested one beside it", async () => {
  const sinks = makeTempDir("second-opinion-pinned-receipt-");
  const raw = join(sinks, "raw.jsonl");
  const stdout = memoryWriter();
  const stderr = memoryWriter();
  const status = await executeCli(
    ["--vendor", "agy", "--operation", "text", "--brief", brief, "--cwd", root, "--model", "opus 4.6", "--effort", "medium", "--dry-run"],
    {
      cwd: root,
      stdout: stdout.stream,
      stderr: stderr.stream,
      env: { SECOND_OPINION_RECEIPT: raw, SECOND_OPINION_PORTABLE_RECEIPT: join(sinks, "portable.jsonl") },
      modelCatalogs: PINNED_CATALOGS,
    },
  );
  assert.equal(status, 0, stderr.value());
  const value = JSON.parse(stdout.value());
  assert.equal(value.modelRequested, "opus 4.6");
  assert.equal(value.model, "claude-opus-4-6-thinking");
  assert.ok(value.argv.includes("claude-opus-4-6-thinking"), "the vendor is handed the slug it publishes");
  assert.equal(value.argv.includes("opus 4.6"), false);

  // The dry-run JSON and the receipt row are different surfaces written by
  // different functions. The receipt is the one that survives the call, so what
  // the caller asked for has to be recoverable from it and not only from stdout.
  const row = JSON.parse(readFileSync(raw, "utf8").trim().split("\n").at(-1));
  assert.equal(row.modelRequested, "opus 4.6");
  assert.equal(row.model, "claude-opus-4-6-thinking");

  // Same call, nothing cached: the name the caller wrote is what the vendor gets,
  // so a missing catalog never renames a call.
  const bare = memoryWriter();
  const bareStatus = await executeCli(
    ["--vendor", "agy", "--operation", "text", "--brief", brief, "--cwd", root, "--model", "opus 4.6", "--effort", "medium", "--dry-run"],
    { cwd: root, stdout: bare.stream, stderr: memoryWriter().stream, ...CATALOG_FREE },
  );
  assert.equal(bareStatus, 0);
  assert.equal(JSON.parse(bare.value()).model, "opus 4.6");

  assert.match(usageText(), /A --vendor you give is never changed/);
  assert.doesNotMatch(usageText(), /a pinned vendor never refreshes/);
});

test("omitting --vendor ranks exact catalog names over inferred families and canonicalizes the executable model", () => {
  const catalogs = {
    codex: ["gpt-5.6-luna", "gpt-5.6-terra", "gpt-5.5"],
    agy: ["gemini-3.6-flash-high", "claude-opus-4-6-thinking", "claude-sonnet-4-6"],
    claude: [
      { value: "claude-fable-5[1m]", resolvedModel: "claude-fable-5", displayName: "Fable 5" },
      { value: "opus", resolvedModel: "claude-opus-5", displayName: "Opus 5" },
      { value: "sonnet", resolvedModel: "claude-sonnet-5", displayName: "Sonnet 5" },
    ],
  };
  assert.equal(resolveVendorForModel("luna", { modelCatalogs: catalogs }), "codex");
  assert.deepEqual(resolveModelRoute("terra", { modelCatalogs: catalogs }), { vendor: "codex", model: "gpt-5.6-terra" });
  assert.equal(resolveVendorForModel("fable", { modelCatalogs: catalogs }), "claude");
  assert.deepEqual(resolveModelRoute("fable", { modelCatalogs: catalogs }), { vendor: "claude", model: "claude-fable-5" });
  assert.equal(resolveVendorForModel("gemini-3.6-flash-high", { modelCatalogs: catalogs }), "agy");
  assert.deepEqual(resolveModelRoute("opus", { modelCatalogs: catalogs }), { vendor: "claude", model: "claude-opus-5" });
  assert.deepEqual(resolveModelRoute("opus 5", { modelCatalogs: catalogs }), { vendor: "claude", model: "claude-opus-5" });
  assert.deepEqual(resolveModelRoute("opus 4.8", { modelCatalogs: catalogs }), { vendor: "claude", model: "claude-opus-4-8" });
  assert.deepEqual(resolveModelRoute("opus 4.7", { modelCatalogs: catalogs }), { vendor: "claude", model: "claude-opus-4-7" });
  assert.deepEqual(resolveModelRoute("opus 4.6", { modelCatalogs: catalogs }), { vendor: "agy", model: "claude-opus-4-6-thinking" });
  assert.deepEqual(resolveModelRoute("Claude Opus 4.6 (Thinking)", { modelCatalogs: catalogs }), { vendor: "agy", model: "claude-opus-4-6-thinking" });
  assert.deepEqual(resolveModelRoute("sonnet 4.6", { modelCatalogs: catalogs }), { vendor: "agy", model: "claude-sonnet-4-6" });
  assert.deepEqual(resolveModelRoute("Claude Code opus 4.6", { modelCatalogs: catalogs }), { vendor: "claude", model: "claude-opus-4-6" });
  assert.deepEqual(resolveModelRoute("gpt 5.5", { modelCatalogs: catalogs }), { vendor: "codex", model: "gpt-5.5" });
  assert.deepEqual(resolveModelRoute("5.5", { modelCatalogs: catalogs }), { vendor: "codex", model: "gpt-5.5" });
  assert.throws(() => resolveModelRoute("opus terra", { modelCatalogs: catalogs }), /unknown model/);
  assert.throws(() => resolveVendorForModel("unknown", { modelCatalogs: catalogs }), /unknown model/);

  const auto = parseCli([
    "--operation", "text", "--brief", brief, "--model", "fable@high",
    "--out", join(root, "auto-claude.out"), "--err", join(root, "auto-claude.err"),
  ], root, { modelCatalogs: catalogs });
  assert.equal(auto.vendor, "claude");
  assert.equal(auto.model, "claude-fable-5");
  assert.equal(auto.effort, "high");

  const explicit = parseCli([
    "--vendor", "codex", "--operation", "text", "--brief", brief, "--model", "fable",
  ], root, { spawnSync: () => { throw new Error("explicit vendor must not discover catalogs"); } });
  assert.equal(explicit.vendor, "codex", "an explicit vendor must win over model discovery");
});

function claudeCatalogOutput(models = [{ value: "opus", resolvedModel: "claude-opus-5[1m]", displayName: "Opus 5", supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] }]) {
  return `${JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: "catalog", response: { models, account: { email: "fixture@example.com" } } } })}\n`;
}

function liveCatalogFake(command) {
  return command === "agy"
    ? { status: 0, stdout: "gemini-3.6-flash-high\nclaude-opus-4-6-thinking\n", stderr: "" }
    : { status: 0, stdout: claudeCatalogOutput(), stderr: "" };
}

test("automatic routing exercises provider metadata parsers and rejects incomplete discovery", () => {
  const home = modelCache(["gpt-5.6-luna"]);
  const cachePath = join(makeTempDir("second-opinion-route-cache-"), "catalog.json");
  const invocations = [];
  const deps = { env: { CODEX_HOME: home }, cachePath, spawnSync: (command, args, options) => {
    invocations.push({ command, args, input: options.input, timeout: options.timeout, killSignal: options.killSignal, maxBuffer: options.maxBuffer });
    return liveCatalogFake(command);
  } };
  assert.equal(resolveVendorForModel("opus", deps), "claude");
  assert.deepEqual(resolveModelRoute("opus 4.8", deps), { vendor: "claude", model: "claude-opus-4-8" });
  const claudeInvocation = invocations.find((row) => row.command === "claude");
  assert.ok(claudeInvocation);
  assert.equal(claudeInvocation.args.includes("--help"), false);
  assert.equal(claudeInvocation.args.includes("-p"), false, "initialize control protocol is intentionally not print mode");
  assert.ok(claudeInvocation.args.includes("stream-json"));
  assert.match(claudeInvocation.input, /"subtype":"initialize"/);
  assert.deepEqual({ timeout: claudeInvocation.timeout, killSignal: claudeInvocation.killSignal, maxBuffer: claudeInvocation.maxBuffer }, { timeout: 20_000, killSignal: "SIGKILL", maxBuffer: 8 * 1024 * 1024 });
  assert.equal(invocations.every((row) => row.command !== "claude" || row.input.endsWith("\n")), true);
  const cachedText = readFileSync(cachePath, "utf8");
  assert.doesNotMatch(cachedText, /must-not-be-cached|account|email/);

  const failedClaude = (command) => command === "agy"
    ? liveCatalogFake(command)
    : { status: 1, stdout: "", stderr: "help failed" };
  assert.throws(
    () => resolveVendorForModel("opus", { env: { CODEX_HOME: home }, cachePath: join(makeTempDir("second-opinion-failed-cache-"), "catalog.json"), spawnSync: failedClaude }),
    /model catalog unavailable.*claude.*pass --vendor explicitly/,
  );
  assert.throws(
    () => resolveVendorForModel("fable", {
      env: { CODEX_HOME: home },
      cachePath: join(makeTempDir("second-opinion-empty-cache-"), "catalog.json"),
      spawnSync: (command) => ({ status: 0, stdout: command === "agy" ? "Display Model (High)" : "unparseable", stderr: "" }),
    }),
    /model catalog unavailable.*agy, claude/,
  );
});

// The catalogs as the vendors listed them on 2026-09-23, in the shape each one
// prints: Codex's local cache (37 slugs), `agy models` (a header, then 14
// slug<TAB>label rows), `grok models` (4 grok models among proxy entries it also
// lists), and Claude's initialize response (5 rows).
const LIVE_CODEX_SLUGS = Object.freeze([
  "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna", "gpt-5.5", "gpt-6-astra", "gpt-6-sol", "gpt-6-luna",
  "anthropic/claude-fable-5-1", "anthropic/claude-haiku-4-5", "anthropic/claude-opus-5", "anthropic/claude-opus-5-5", "anthropic/claude-sonnet-5",
  "cloudflare-workers-ai/@cf-deepseek-ai-deepseek-v4-flash-0731", "cloudflare-workers-ai/@cf-deepseek-ai-deepseek-v4-pro-0813",
  "cloudflare-workers-ai/@cf-google-gemma-4-26b-a4b-it", "cloudflare-workers-ai/@cf-qwen-qwen3.8-27b",
  "cloudflare-workers-ai/@cf-zai-org-glm-5.3", "cloudflare-workers-ai/@cf-zai-org-glm-5.3-flash",
  "devin/deepseek-v4-1-flash", "devin/swe-2",
  "google-antigravity/claude-opus-4-6-thinking", "google-antigravity/claude-sonnet-4-6", "google-antigravity/gemini-3.1-flash-image",
  "google-antigravity/gemini-3.1-pro", "google-antigravity/gemini-3.8-flash", "google-antigravity/gpt-oss-120b-medium",
  "nvidia/deepseek-ai-deepseek-v4.1-flash", "nvidia/google-gemma-4-31b-it", "nvidia/moonshotai-kimi-k3", "nvidia/z-ai-glm-5.3", "nvidia/z-ai-glm-5.3-flash",
  "openrouter/google-gemma-4-31b-it:free", "openrouter/qwen-qwen3.8-27b:free", "openrouter/z-ai-glm-5.2:free",
  "xai/grok-4.6", "xai/grok-4.7", "xai/grok-4.7-build-fast",
]);
const LIVE_AGY_ROWS = Object.freeze([
  ["gemini-3.8-flash-high", "Gemini 3.8 Flash (High)"], ["gemini-3.8-flash-medium", "Gemini 3.8 Flash (Medium)"], ["gemini-3.8-flash-low", "Gemini 3.8 Flash (Low)"],
  ["gemini-3.7-flash-high", "Gemini 3.7 Flash (High)"], ["gemini-3.7-flash-medium", "Gemini 3.7 Flash (Medium)"], ["gemini-3.7-flash-low", "Gemini 3.7 Flash (Low)"],
  ["gemini-3.6-flash-high", "Gemini 3.6 Flash (High)"], ["gemini-3.6-flash-medium", "Gemini 3.6 Flash (Medium)"], ["gemini-3.6-flash-low", "Gemini 3.6 Flash (Low)"],
  ["gemini-3.1-pro-high", "Gemini 3.1 Pro (High)"], ["gemini-3.1-pro-low", "Gemini 3.1 Pro (Low)"],
  ["claude-sonnet-4-6", "Claude Sonnet 4.6 (Thinking)"], ["claude-opus-4-6-thinking", "Claude Opus 4.6 (Thinking)"], ["gpt-oss-120b-medium", "GPT-OSS 120B (Medium)"],
]);
const LIVE_AGY_OUTPUT = `Fetching available models...\n${LIVE_AGY_ROWS.map(([slug, label]) => `${slug}\t${label}`).join("\n")}\n`;
const LIVE_GROK_OUTPUT = [
  "You are logged in with grok.com.", "", "Default model: grok-4.7", "", "Available models:",
  "  * grok-4.7 (default)", "  - grok-4.7-build-fast", "  - grok-4.6", "  - grok-4.5",
  "  - ocx-gpt-6-sol", "  - ocx-anthropic-claude-opus-5-5", "  - ocx-xai-grok-4-7", "",
].join("\n");
const LIVE_CLAUDE_MODELS = Object.freeze([
  { value: "default", resolvedModel: "claude-opus-5-5[1m]", displayName: "Default (recommended)", supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },
  { value: "opus[1m]", resolvedModel: "claude-opus-5-5[1m]", displayName: "Opus (1M context)", supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },
  { value: "claude-fable-5-1[1m]", resolvedModel: "claude-fable-5-1", displayName: "Fable", supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },
  { value: "sonnet", resolvedModel: "claude-sonnet-5", displayName: "Sonnet", supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },
  { value: "haiku", resolvedModel: "claude-haiku-4-5-20251001", displayName: "Haiku" },
]);
const MODEL_CATALOG_REFRESH_ARG = "--internal-refresh-model-catalog";
const DAY_MS = 24 * 60 * 60 * 1000;

// A Codex home with the live cache, a PATH holding only a grok placeholder (the
// dispatcher resolves grok to a file before listing it), and a unified cache path
// that does not exist yet. Listings go through `listing`, which counts them.
function liveCatalogFixture() {
  const bin = makeTempDir("second-opinion-catalog-bin-");
  writeFileSync(join(bin, process.platform === "win32" ? "grok.exe" : "grok"), "", { mode: 0o755 });
  const listings = [];
  const launches = [];
  const failures = {};
  const listing = (command) => {
    const name = /grok/i.test(command) ? "grok" : command;
    listings.push(name);
    if (failures[name]) return failures[name];
    if (name === "agy") return { status: 0, stdout: LIVE_AGY_OUTPUT, stderr: "" };
    if (name === "claude") return { status: 0, stdout: claudeCatalogOutput(LIVE_CLAUDE_MODELS), stderr: "" };
    if (name === "grok") return { status: 0, stdout: LIVE_GROK_OUTPUT, stderr: "" };
    return { status: 1, stdout: "", stderr: `unexpected listing ${command}` };
  };
  const cachePath = join(makeTempDir("second-opinion-live-catalog-"), "model-catalog-v1.json");
  return {
    cachePath,
    listings,
    launches,
    failures,
    deps: (extra = {}) => ({
      env: { CODEX_HOME: modelCache(LIVE_CODEX_SLUGS), PATH: bin },
      cachePath,
      spawnSync: listing,
      launchCatalogRefresh: (request) => launches.push(request),
      ...extra,
    }),
  };
}

function readCatalog(path) { return JSON.parse(readFileSync(path, "utf8")); }
function modelArgument(argv) {
  const index = argv.findIndex((value) => value === "-m" || value === "--model");
  return index < 0 ? undefined : argv[index + 1];
}

async function dryRun(args, deps) {
  const stdout = memoryWriter();
  const stderr = memoryWriter();
  const status = await executeCli([...args, "--operation", "text", "--brief", brief, "--cwd", root, "--dry-run"], { cwd: root, stdout: stdout.stream, stderr: stderr.stream, ...deps });
  assert.equal(status, 0, stderr.value());
  return JSON.parse(stdout.value());
}

test("AGY Hydrogen default and XHigh stay pinned with a competing catalog", async () => {
  const deps = { ...CATALOG_FREE, modelCatalogs: {
    agy: ["gemini-4-carbon-high", "gemini-4-argon-high", "gemini-4-hydrogen-high", "gemini-4-hydrogen-xhigh"],
    codex: ["gpt-6-sol"], claude: ["claude-opus-5-5"], grok: ["grok-4.7"],
  }};
  for (const args of [[], ["--model", "gemini"]]) {
    const value = await dryRun(["--vendor", "agy", ...args], deps);
    assert.equal(modelArgument(value.argv), "gemini-4-hydrogen-high");
    assert.equal(value.argv.includes("--effort"), false);
  }
  assert.equal(modelArgument((await dryRun(["--model", "gemini", "--effort", "high"], deps)).argv), "gemini-4-hydrogen");
  assert.equal(modelArgument((await dryRun(["--vendor", "agy", "--model", "gemini-4-hydrogen"], deps)).argv), "gemini-4-hydrogen-high");
  const withoutHydrogen = { ...deps, modelCatalogs: { ...deps.modelCatalogs, agy: deps.modelCatalogs.agy.filter((model) => model !== "gemini-4-hydrogen-xhigh") } };
  assert.throws(() => parseCli(["--vendor", "agy", "--brief", brief, "--model", "gemini", "--effort", "xhigh"], root, withoutHydrogen), /invalid --effort/);
  for (const args of [["--model", "gemini-4-hydrogen", "--effort", "xhigh"], ["--model", "gemini-4-hydrogen-xhigh"]]) {
    const value = await dryRun(["--vendor", "agy", ...args], deps);
    assert.equal(modelArgument(value.argv), "gemini-4-hydrogen-xhigh");
    assert.equal(value.argv.includes("--effort"), false);
  }
  for (const model of ["gemini-4-carbon", "gemini-4-argon", "gemini-3.8-flash"]) {
    assert.throws(() => parseCli(["--vendor", "agy", "--brief", brief, "--model", model, "--effort", "xhigh"], root, deps), /invalid --effort/);
    assert.equal(modelArgument((await dryRun(["--vendor", "agy", "--model", model, "--effort", "high"], deps)).argv), model);
  }
  const withNeon = { ...deps, modelCatalogs: { ...deps.modelCatalogs, agy: [...deps.modelCatalogs.agy, "gemini-4-neon-high", "gemini-4-neon-xhigh"] } };
  assert.throws(() => parseCli(["--vendor", "agy", "--brief", brief, "--model", "neon", "--effort", "xhigh"], root, deps), /invalid --effort/);
  for (const args of [["--model", "neon", "--effort", "xhigh"], ["--model", "gemini-4-neon-xhigh"]]) {
    const neon = await dryRun(["--vendor", "agy", ...args], withNeon);
    assert.equal(modelArgument(neon.argv), "gemini-4-neon-xhigh");
    assert.equal(neon.argv.includes("--effort"), false);
  }
  for (const args of [[], ["--model", "gemini"]]) assert.equal(modelArgument((await dryRun(["--vendor", "agy", ...args], withNeon)).argv), "gemini-4-hydrogen-high");
  const withCarbon = { ...deps, modelCatalogs: { ...deps.modelCatalogs, agy: [...deps.modelCatalogs.agy, "gemini-4-carbon-xhigh"] } };
  const carbon = await dryRun(["--vendor", "agy", "--model", "gemini-4-carbon", "--effort", "xhigh"], withCarbon);
  assert.equal(modelArgument(carbon.argv), "gemini-4-carbon-xhigh");
  assert.equal(carbon.argv.includes("--effort"), false);
  assert.equal(modelArgument((await dryRun(["--vendor", "agy"], withCarbon)).argv), "gemini-4-hydrogen-high");
});

test("Gemini 4 needs its model name, gets High when effort is omitted, and refuses a tail with --effort", async () => {
  const full = { ...CATALOG_FREE, modelCatalogs: {
    agy: ["argon", "hydrogen", "carbon", "neon"].flatMap((name) => ["low", "medium", "high", "xhigh"].map((tail) => `gemini-4-${name}-${tail}`)),
    codex: ["gpt-6-sol"], claude: ["claude-opus-5-5"], grok: ["grok-4.7"],
  }};
  const parse = (args, deps = full) => parseCli(["--operation", "text", "--brief", brief, ...args], root, deps);
  const refusal = (pattern) => pattern;
  // 1. Without the model name Gemini 4 is refused, pinned or routed, and the four names are offered.
  for (const model of ["gemini-4", "Gemini 4", "gemini-4.0", "gemini-4-0", "gemini.4", "agy gemini-4", "antigravity Gemini 4", "gemini4", "gemini4-high", "gemini-4-high", "gemini 4 (xhigh)", "gemini-4@high"]) {
    for (const vendor of [["--vendor", "agy"], []]) {
      assert.throws(() => parse([...vendor, "--model", model]),
        refusal(/Gemini 4 needs its model name: gemini-4-argon, gemini-4-hydrogen, gemini-4-carbon, gemini-4-neon/), `${vendor.join(" ")} ${model}`);
    }
  }
  assert.equal(parse(["--vendor", "codex", "--model", "gemini-4"]).vendor, "codex", "another pinned vendor keeps its own names");
  // `gemini` alone and an omitted model stay Gemini 4 Hydrogen High.
  assert.equal(parse(["--vendor", "agy"]).model, "gemini-4-hydrogen-high");
  assert.equal(parse(["--vendor", "agy", "--model", "gemini"]).model, "gemini-4-hydrogen-high");
  // 2. A named Gemini 4 model without effort gets the High tail; with effort it keeps the base ID.
  for (const [input, id] of [["argon", "gemini-4-argon"], ["hydrogen", "gemini-4-hydrogen"], ["carbon", "gemini-4-carbon"], ["neon", "gemini-4-neon"], ["gemini-4-neon", "gemini-4-neon"], ["gemini-4-argon", "gemini-4-argon"]]) {
    assert.equal(parse(["--vendor", "agy", "--model", input]).model, `${id}-high`, input);
    const withEffort = parse(["--vendor", "agy", "--model", input, "--effort", "medium"]);
    assert.deepEqual([withEffort.model, withEffort.effort], [id, "medium"], `${input} with effort`);
  }
  // 3. A tailed ID with --effort is refused by the dispatcher, naming both values.
  for (const [model, effort] of [["gemini-4-hydrogen-high", "low"], ["gemini-4-argon-medium", "high"], ["gemini-4-carbon-high", "xhigh"]]) {
    assert.throws(() => parse(["--vendor", "agy", "--model", model, "--effort", effort]),
      refusal(new RegExp(`--effort ${effort} conflicts with --model ${model}`)), `${model} + ${effort}`);
  }
  assert.equal(parse(["--vendor", "agy", "--model", "gemini-4-hydrogen-high"]).model, "gemini-4-hydrogen-high", "a tailed ID alone passes");
  assert.throws(() => parse(["--vendor", "agy", "--model", "gemini-4-hydrogen.high", "--effort", "low"], CATALOG_FREE),
    /--effort low conflicts with --model gemini-4-hydrogen\.high/, "any separator before the tail counts");
  assert.throws(() => parse(["--vendor", "agy", "--model", "Gemini 4 Hydrogen (High)", "--effort", "low"], CATALOG_FREE),
    /--effort low conflicts with --model Gemini 4 Hydrogen \(High\)/, "a display label's effort counts as a tail");
  // A model the catalog lists only in other variants still gets High, by alias or by base ID.
  const argonLow = { ...full, modelCatalogs: { ...full.modelCatalogs, agy: ["gemini-4-argon-low", "gemini-4-hydrogen-high"] } };
  for (const input of ["argon", "gemini-4-argon"]) assert.equal(parse(["--vendor", "agy", "--model", input], argonLow).model, "gemini-4-argon-high", input);
  // Without a catalog the name is still recognized in any spelling and gets High.
  assert.equal(parse(["--vendor", "agy", "--model", "Gemini 4 Hydrogen"], CATALOG_FREE).model, "gemini-4-hydrogen-high");
  // 4. The four IDs get High whatever the catalog lists: without Carbon, and with no catalog at all.
  const noCarbon = { ...full, modelCatalogs: { ...full.modelCatalogs, agy: full.modelCatalogs.agy.filter((id) => !id.includes("carbon")) } };
  for (const deps of [noCarbon, CATALOG_FREE]) {
    for (const input of ["carbon", "gemini-4-carbon"]) assert.equal(parse(["--vendor", "agy", "--model", input], deps).model, "gemini-4-carbon-high", input);
  }
});

test("Gemini 4 is an allow list: one named model plus one optional effort, decided by gemini4Request alone", () => {
  const parse = (args, deps = CATALOG_FREE) => parseCli(["--operation", "text", "--brief", brief, ...args], root, deps);
  const nameless = /Gemini 4 needs its model name: gemini-4-argon, gemini-4-hydrogen, gemini-4-carbon, gemini-4-neon/;
  // Every spelling the earlier reviews found, and others the allow list never names, is refused.
  for (const model of ["gemini-4", "Gemini 4", "gemini-4.0", "gemini-4-0", "gemini.4", "gemini4", "gemini4-high", "agy gemini-4",
    "antigravity Gemini 4", "gemini-4-high", "gemini 4 (xhigh)", "gemini-4@high", "gemini-4.0-hydrogen", "gemini-4-hydrogen-preview",
    "gemini-4-argon-hydrogen", "gemini-4-hydrogen-max", "claude code gemini-4-hydrogen", "gemini[4m]-carbon", "gemini[4m]",
    // A Gemini 4 model name anywhere in the key is held to the allow list, not only at its start.
    "hydrogen-max", "gemini-hydrogen-max", "gemini-carbon-preview", "xhydrogen", "Orchestrator (Argon)",
    "Orchestrator (Neon)", "neon-max", "gemini-4-neon-preview", "gemini-4-carbon-neon", "agy gemini-pro-orchestrator-neon"]) {
    assert.throws(() => parse(["--vendor", "agy", "--model", model]), nameless, model);
    assert.equal(gemini4RequestThrows(model), true, `gemini4Request ${model}`);
  }
  // Any spelling of a named model, with or without a vendor prefix, comes out as one ID and one effort source.
  for (const [model, effort, expected] of [
    ["Gemini 4 Hydrogen", undefined, { model: "gemini-4-hydrogen", effort: "high", source: "default" }],
    ["agy gemini4argon", undefined, { model: "gemini-4-argon", effort: "high", source: "default" }],
    ["Gemini 4 Hydrogen (High)", undefined, { model: "gemini-4-hydrogen", effort: "high", source: "tail" }],
    ["gemini-4-carbon.xhigh", undefined, { model: "gemini-4-carbon", effort: "xhigh", source: "tail" }],
    ["gemini-4-neon-medium", undefined, { model: "gemini-4-neon", effort: "medium", source: "tail" }],
    ["neon", "medium", { model: "gemini-4-neon", effort: "medium", source: "flag" }],
    ["argon", "low", { model: "gemini-4-argon", effort: "low", source: "flag" }],
    ["gemini", undefined, { model: "gemini-4-hydrogen", effort: "high", source: "default" }],
    [undefined, "medium", { model: "gemini-4-hydrogen", effort: "medium", source: "flag" }],
  ]) assert.deepEqual(gemini4Request(model, effort), expected, String(model));
  // A model name written without the 4 is still that Gemini 4 model: agy lists no `gemini-hydrogen`.
  for (const name of ["argon", "carbon", "hydrogen", "neon"]) {
    assert.deepEqual(gemini4Request(`gemini-${name}`, undefined), { model: `gemini-4-${name}`, effort: "high", source: "default" }, `gemini-${name}`);
    assert.equal(parse(["--vendor", "agy", "--model", `gemini-${name}`]).model, `gemini-4-${name}-high`, `gemini-${name}`);
    assert.equal(parse(["--vendor", "agy", "--model", `Gemini ${name} (Low)`]).model, `gemini-4-${name}-low`, `Gemini ${name} (Low)`);
  }
  // Other Gemini lines without a Gemini 4 model name are not Gemini 4; the Orchestrator goes by its exact ID.
  for (const model of ["gemini-pro", "gemini-3.8-flash", "gemini-2.5-pro", "gemini-pro-orchestrator", "gemini-pro-orchestrator-argon", "gemini-pro-orchestrator-neon"]) {
    assert.equal(gemini4Request(model, undefined), null, model);
  }
  for (const model of ["gemini-pro-orchestrator", "gemini-pro-orchestrator-argon", "gemini-pro-orchestrator-neon"]) {
    const listed = { modelCatalogs: { agy: ["gemini-pro-orchestrator", "gemini-pro-orchestrator-argon", "gemini-pro-orchestrator-neon", "gemini-4-neon-high"], codex: ["gpt-6-sol"], claude: ["claude-opus-5-5"], grok: ["grok-4.7"] } };
    for (const deps of [CATALOG_FREE, listed]) assert.equal(parse(["--vendor", "agy", "--model", model], deps).model, model, model);
  }
  assert.throws(() => parse(["--vendor", "agy", "--model", "Orchestrator (Argon)"]), /call any other model by its exact catalog ID/);
  // A tail together with a separate effort is refused in that one place, however the tail is written.
  for (const model of ["gemini-4-hydrogen-high", "gemini-4-hydrogen.high", "Gemini 4 Hydrogen (High)", "hydrogen high"]) {
    assert.throws(() => parse(["--vendor", "agy", "--model", model, "--effort", "low"]), /--effort low conflicts with --model/, model);
  }
  assert.throws(() => parse(["--vendor", "agy", "--model", "gemini-4-hydrogen-high@low"]), /--effort low conflicts with --model gemini-4-hydrogen-high/);
  // Allowed steps are checked on the same result: XHigh for every model but Argon, never max.
  assert.throws(() => parse(["--vendor", "agy", "--model", "gemini-4-argon-xhigh"]), /invalid --effort: xhigh/);
  assert.throws(() => parse(["--vendor", "agy", "--model", "argon", "--effort", "xhigh"]), /invalid --effort: xhigh/);
  assert.throws(() => parse(["--vendor", "agy", "--model", "hydrogen", "--effort", "max"]), /invalid --effort: max/);
  assert.equal(parse(["--vendor", "agy", "--model", "gemini-4-hydrogen-xhigh"]).model, "gemini-4-hydrogen-xhigh");
  // Without a catalog, a named model still gets High; a low flag rides beside the base ID.
  assert.equal(parse(["--vendor", "agy", "--model", "Gemini 4 Hydrogen"]).model, "gemini-4-hydrogen-high");
  const argonLow = { modelCatalogs: { agy: ["gemini-4-argon-low", "gemini-4-hydrogen-high"], codex: ["gpt-6-sol"], claude: ["claude-opus-5-5"], grok: ["grok-4.7"] } };
  for (const input of ["argon", "gemini-4-argon"]) assert.equal(parse(["--vendor", "agy", "--model", input], argonLow).model, "gemini-4-argon-high", input);
  const low = parse(["--vendor", "agy", "--model", "argon", "--effort", "low"]);
  assert.deepEqual([low.model, low.effort], ["gemini-4-argon", "low"]);
  // Routed without --vendor, a Gemini 4 name goes to agy; another pinned vendor keeps the name.
  assert.equal(parse(["--model", "gemini-4-carbon"], argonLow).vendor, "agy");
  assert.equal(parse(["--vendor", "codex", "--model", "gemini-4"]).model, "gemini-4");
  // Outside the allow list nothing changes: family names, other Gemini lines and their tails, exact IDs, unknown names.
  const rich = { modelCatalogs: {
    agy: ["gemini-3.8-flash-low", "gemini-3.8-flash-medium", "gemini-3.8-flash-high", "gemini-4-hydrogen-high", "gpt-oss-120b-medium"],
    codex: ["gpt-6-sol", "gpt-6.1-sol", "gpt-6.1-terra"], claude: ["claude-opus-5-5", "claude-haiku-5-5"], grok: ["grok-4.7"],
  } };
  for (const [args, expected] of [
    [["--model", "sol"], ["codex", "gpt-6.1-sol", undefined]],
    [["--model", "opus", "--effort", "high", "--out", join(root, "allow-list-opus.json"), "--err", join(root, "allow-list-opus.err")],["claude", "claude-opus-5-5", "high"]],
    [["--model", "grok"], ["grok", "grok-4.7", undefined]],
    [["--vendor", "codex", "--model", "gpt-6-sol", "--effort", "high"], ["codex", "gpt-6-sol", "high"]],
    [["--vendor", "agy", "--model", "gemini-3.8-flash-low"], ["agy", "gemini-3.8-flash-low", undefined]],
    [["--vendor", "agy", "--model", "my-custom-model"], ["agy", "my-custom-model", undefined]],
    [["--vendor", "agy", "--model", "gpt-oss-120b-medium"], ["agy", "gpt-oss-120b-medium", undefined]],
  ]) {
    const parsed = parse(args, rich);
    assert.deepEqual([parsed.vendor, parsed.model, parsed.effort], expected, args.join(" "));
  }
  assert.throws(() => parse(["--vendor", "agy", "--model", "gemini-3.8-flash-low", "--effort", "high"], rich), /--effort high conflicts with --model gemini-3\.8-flash-low/);
});

function gemini4RequestThrows(model) {
  try { gemini4Request(model, undefined); return false; } catch { return true; }
}

test("AGY Helium supports --effort xhigh when gemini-helium-xhigh is catalogued and preserves existing refusals", async () => {
  const baseCatalog = {
    codex: ["gpt-6-sol"],
    claude: ["claude-opus-5-5"],
    grok: ["grok-4.7"],
  };
  const withHeliumXhigh = {
    ...CATALOG_FREE,
    modelCatalogs: {
      ...baseCatalog,
      agy: [
        "gemini-4-hydrogen-high",
        "gemini-4-argon-high",
        "gemini-helium-low",
        "gemini-helium-medium",
        "gemini-helium-high",
        "gemini-helium-xhigh",
      ],
    },
  };
  const withoutHeliumXhigh = {
    ...CATALOG_FREE,
    modelCatalogs: {
      ...baseCatalog,
      agy: [
        "gemini-4-hydrogen-high",
        "gemini-4-argon-high",
        "gemini-helium-low",
        "gemini-helium-medium",
        "gemini-helium-high",
      ],
    },
  };
  const parse = (args, deps) => parseCli(["--operation", "text", "--brief", brief, ...args], root, deps);
  const runExpectExit = async (args, deps, expectedExit) => {
    const stdout = memoryWriter();
    const stderr = memoryWriter();
    const status = await executeCli(
      [...args, "--operation", "text", "--brief", brief, "--cwd", root, "--dry-run"],
      { cwd: root, stdout: stdout.stream, stderr: stderr.stream, ...deps },
    );
    assert.equal(status, expectedExit, `${args.join(" ")}: ${stderr.value()}`);
    return { stdout: stdout.value(), stderr: stderr.value() };
  };

  for (const model of ["gemini-helium", "helium"]) {
    const parsed = parse(["--vendor", "agy", "--model", model, "--effort", "xhigh"], withHeliumXhigh);
    assert.equal(parsed.model, "gemini-helium-xhigh", model);
    assert.equal(parsed.effort, undefined, model);
    const plan = await dryRun(["--vendor", "agy", "--model", model, "--effort", "xhigh"], withHeliumXhigh);
    assert.equal(plan.model, "gemini-helium-xhigh", model);
    assert.equal(modelArgument(plan.argv), "gemini-helium-xhigh", model);
    assert.equal(plan.argv.includes("--effort"), false, model);
  }

  for (const model of ["gemini-helium", "helium"]) {
    const failed = await runExpectExit(["--vendor", "agy", "--model", model, "--effort", "xhigh"], withoutHeliumXhigh, 2);
    assert.match(failed.stderr, /invalid --effort: xhigh \(AGY requires a catalogued Hydrogen, Carbon, Neon or Helium XHigh variant\)/, model);
  }

  const omitted = await dryRun(["--vendor", "agy", "--model", "gemini-helium"], withHeliumXhigh);
  assert.equal(omitted.model, "gemini-helium");
  assert.equal(omitted.argv.includes("--effort"), false);

  const tailed = await runExpectExit(["--vendor", "agy", "--model", "gemini-helium-high", "--effort", "xhigh"], withHeliumXhigh, 2);
  assert.match(tailed.stderr, /--effort xhigh conflicts with --model gemini-helium-high/);

  const argon = await runExpectExit(["--vendor", "agy", "--model", "gemini-4-argon", "--effort", "xhigh"], withHeliumXhigh, 2);
  assert.match(argon.stderr, /invalid --effort: xhigh/);
  const gemini4Helium = await runExpectExit(["--vendor", "agy", "--model", "gemini-4-helium"], withHeliumXhigh, 2);
  assert.match(gemini4Helium.stderr, /Gemini 4 needs its model name/);

  const routedHeliumXhigh = await dryRun(["--model", "helium", "--effort", "xhigh"], withHeliumXhigh);
  assert.equal(routedHeliumXhigh.vendor, "agy");
  assert.equal(routedHeliumXhigh.modelRequested, "helium");
  assert.equal(routedHeliumXhigh.model, "gemini-helium-xhigh");
  assert.equal(routedHeliumXhigh.argv.includes("--effort"), false);
  const routedGeminiHeliumXhigh = await dryRun(["--model", "gemini-helium", "--effort", "xhigh"], withHeliumXhigh);
  assert.equal(routedGeminiHeliumXhigh.vendor, "agy");
  assert.equal(routedGeminiHeliumXhigh.modelRequested, "gemini-helium");
  assert.equal(routedGeminiHeliumXhigh.model, "gemini-helium-xhigh");
  assert.equal(routedGeminiHeliumXhigh.argv.includes("--effort"), false);
  const routedHeliumPlain = await dryRun(["--model", "helium"], withHeliumXhigh);
  assert.equal(routedHeliumPlain.vendor, "agy");
  assert.equal(routedHeliumPlain.model, "gemini-helium");
  const routedGeminiHeliumPlain = await dryRun(["--model", "gemini-helium"], withHeliumXhigh);
  assert.equal(routedGeminiHeliumPlain.vendor, "agy");
  assert.equal(routedGeminiHeliumPlain.model, "gemini-helium");
  const missingXhighRouted = await runExpectExit(["--model", "helium", "--effort", "xhigh"], withoutHeliumXhigh, 2);
  assert.match(missingXhighRouted.stderr, /invalid --effort: xhigh/);

  const sinks = makeTempDir("second-opinion-helium-receipt-");
  const raw = join(sinks, "raw.jsonl");
  const portable = join(sinks, "portable.jsonl");
  const receiptStatus = await executeCli(["--model", "helium", "--effort", "xhigh", "--brief", brief, "--dry-run"], {
    ...withHeliumXhigh,
    cwd: root,
    stdout: memoryWriter().stream,
    stderr: memoryWriter().stream,
    env: { SECOND_OPINION_RECEIPT: raw, SECOND_OPINION_PORTABLE_RECEIPT: portable },
  });
  assert.equal(receiptStatus, 0);
  for (const file of [raw, portable]) {
    const row = JSON.parse(readFileSync(file, "utf8").trim());
    assert.equal(row.vendor, "agy");
    assert.equal(row.modelRequested, "helium");
    assert.equal(row.model, "gemini-helium-xhigh");
    assert.equal(row.reportedModel, null);
  }
});

test("help, SKILL.md, and adapter-antigravity.md describe AGY Helium --effort xhigh contract accurately", () => {
  const help = usageText();
  const skill = readFileSync(new URL("../skills/second-opinion/SKILL.md", import.meta.url), "utf8");
  const agyAdapter = readFileSync(new URL("../skills/second-opinion/references/adapter-antigravity.md", import.meta.url), "utf8");
  const heliumStart = help.indexOf("AGY Helium naming rules:");
  const heliumEnd = help.indexOf("Catalog cache & --list-models:");
  assert.ok(heliumStart >= 0 && heliumEnd > heliumStart, "AGY Helium naming rules section exists");
  const heliumSection = help.slice(heliumStart, heliumEnd);

  assert.match(help, /agy \(low, medium, high; xhigh only via catalogued Hydrogen\/Carbon\/Neon\/Helium variant\)/);
  assert.match(heliumSection, /--model gemini-helium\s+\(or --model helium\) with --effort low\|medium\|high\|xhigh/);
  assert.match(heliumSection, /gemini-helium-xhigh only when\s+that exact ID is in the catalog, otherwise exits 2/);
  assert.match(heliumSection, /pairing any tailed ID with --effort also exits 2/);
  assert.match(heliumSection, /Omitting --effort with --model gemini-helium forwards gemini-helium unchanged \(does not append -high\)/);
  assert.match(heliumSection, /--model helium and\s+--model gemini-helium both route to agy:gemini-helium/);
  assert.match(heliumSection, /Generic tier tokens \(pro, flash\) are excluded from bare automatic routing and exit 2/);
  assert.doesNotMatch(heliumSection, /Do NOT pass --effort xhigh with/);
  assert.match(skill, /`--effort xhigh`는 카탈로그에 `gemini-helium-xhigh`가 있을 때만 허용/);
  assert.match(skill, /`--vendor`를 생략한 `helium`·`gemini-helium`은 `agy:gemini-helium`으로 해석되고\(일반 티어 단어 `pro`·`flash`는 `--vendor` 생략 자동 라우팅에서 제외되어 exit 2\)/);
  assert.doesNotMatch(skill, /--effort xhigh` 불가/);
  assert.match(agyAdapter, /`gemini-helium`·`helium`은 `--effort low\|medium\|high\|xhigh`를 허용/);
  assert.match(agyAdapter, /Hydrogen·Carbon·Neon 및 Helium의 `-xhigh` ID가 현재 카탈로그에 있을 때만/);
  assert.match(agyAdapter, /`pro`·`flash` 같은 일반 티어 단어는 자동 라우팅에서 제외되어 exit 2/);
});

test("AGY Hydrogen receipt distinguishes requested, dispatched and observed models", async () => {
  const sinks = makeTempDir("second-opinion-hydrogen-receipt-");
  const raw = join(sinks, "raw.jsonl"), portable = join(sinks, "portable.jsonl");
  const stderr = memoryWriter();
  const status = await executeCli(["--vendor", "agy", "--brief", brief, "--model", "gemini", "--dry-run"], {
    cwd: root, stdout: memoryWriter().stream, stderr: stderr.stream,
    env: { SECOND_OPINION_RECEIPT: raw, SECOND_OPINION_PORTABLE_RECEIPT: portable },
    modelCatalogs: { agy: ["gemini-4-hydrogen-high"] },
  });
  assert.equal(status, 0, stderr.value());
  for (const file of [raw, portable]) {
    const row = JSON.parse(readFileSync(file, "utf8").trim());
    assert.equal(row.modelRequested, "gemini");
    assert.equal(row.model, "gemini-4-hydrogen-high");
    assert.equal(row.modelReported, "none");
  }
});

test("bare family names reach each vendor as the newest model in the 2026-09-23 catalogs", async () => {
  const fixture = liveCatalogFixture();
  const claudeArgs = (model) => ["--vendor", "claude", "--model", model, "--effort", "high", "--out", join(root, "latest-claude.out"), "--err", join(root, "latest-claude.err")];

  // No unified cache yet: a claude call needs it, so it refreshes inside the call
  // and the very first call already goes out on the newest model.
  assert.equal(existsSync(fixture.cachePath), false);
  const first = await dryRun(claudeArgs("opus"), fixture.deps());
  assert.equal(modelArgument(first.argv), "claude-opus-5-5");
  assert.equal(first.modelRequested, "opus");
  assert.equal(existsSync(fixture.cachePath), true, "the in-call refresh leaves the unified cache behind");
  assert.deepEqual([...fixture.listings].sort(), ["agy", "claude", "grok"]);
  assert.equal(fixture.launches.length, 0);
  const cached = readCatalog(fixture.cachePath);
  assert.equal(cached.degraded, false);
  assert.deepEqual(cached.vendors.agy.models.map((model) => model.canonical), LIVE_AGY_ROWS.map(([slug]) => slug), "the live agy output parses to its 14 slugs");
  assert.deepEqual(cached.vendors.grok.models.map((model) => model.canonical), ["grok-4.7", "grok-4.7-build-fast", "grok-4.6", "grok-4.5"]);
  assert.equal(cached.vendors.claude.models.length, 5);
  assert.equal(new Set(LIVE_CODEX_SLUGS).size, 37);

  const expected = [
    [["--vendor", "codex", "--model", "sol"], "gpt-6-sol"],
    [["--vendor", "codex", "--model", "luna"], "gpt-6-luna"],
    [["--vendor", "codex", "--model", "terra"], "gpt-5.6-terra"],
    [["--vendor", "codex", "--model", "astra"], "gpt-6-astra"],
    [["--vendor", "codex", "--model", "gpt-5.6-sol"], "gpt-5.6-sol"],
    [claudeArgs("sonnet"), "claude-sonnet-5"],
    [claudeArgs("fable"), "claude-fable-5-1"],
    [claudeArgs("haiku"), "claude-haiku-4-5-20251001"],
    [["--vendor", "grok", "--model", "grok", "--out", join(root, "latest-grok.out"), "--err", join(root, "latest-grok.err")], "grok-4.7"],
  ];
  for (const [args, model] of expected) {
    const value = await dryRun(args, fixture.deps());
    assert.equal(modelArgument(value.argv), model, args.join(" "));
    assert.equal(value.model, model, "the receipt names the version that runs");
  }

  // AGY forwards a separate effort, and defaults to Hydrogen High when omitted.
  const withEffort = await dryRun(["--vendor", "agy", "--model", "gemini", "--effort", "low"], fixture.deps());
  assert.equal(modelArgument(withEffort.argv), "gemini-4-hydrogen");
  assert.equal(withEffort.argv[withEffort.argv.indexOf("--effort") + 1], "low");
  const withoutEffort = await dryRun(["--vendor", "agy", "--model", "gemini"], fixture.deps());
  assert.equal(modelArgument(withoutEffort.argv), "gemini-4-hydrogen-high");
  assert.equal(withoutEffort.argv.includes("--effort"), false);

  const automatic = await dryRun(["--model", "sol"], fixture.deps());
  assert.equal(automatic.vendor, "codex");
  assert.equal(modelArgument(automatic.argv), "gpt-6-sol");

  assert.deepEqual([...fixture.listings].sort(), ["agy", "claude", "grok"], "a fresh cache is never listed again");
  assert.equal(fixture.launches.length, 0, "a fresh cache starts no background refresh");
});

test("the newest model is read from the version in the name", () => {
  const pick = (vendor, model, list) => resolveVendorModelAlias(vendor, model, { modelCatalogs: { [vendor]: list } });
  // Compared as numbers: 3.10 is newer than 3.8.
  assert.equal(pick("agy", "gemini", ["gemini-3.8-flash", "gemini-3.10-flash"]), "gemini-4-hydrogen");
  // A hyphenated version reads as one: claude-opus-5-5 is 5.5, newer than 5.
  assert.equal(pick("claude", "opus", ["claude-opus-5", "claude-opus-5-5"]), "claude-opus-5-5");
  // An eight-digit date is not a version. Read as one, 4.5.20251001 would beat 4.5.1.
  assert.equal(pick("claude", "haiku", ["claude-haiku-4-5-20251001", "claude-haiku-4-5-1"]), "claude-haiku-4-5-1");
  assert.equal(pick("claude", "haiku", ["claude-haiku-4-4", "claude-haiku-4-5-20251001"]), "claude-haiku-4-5-20251001");
  // A four-digit month and day at the end is a date too. Read as one, 0813 was
  // version 813 and beat 3.1.
  assert.equal(pick("agy", "gemini", ["gemini-3.1-pro", "gemini-pro-0813"]), "gemini-4-hydrogen");
  // A bare name that is already one model's own name keeps it, even when another
  // line that merely contains the word carries a higher number.
  assert.equal(pick("codex", "pro", ["model-3.1-pro", "model-v4-pro-9"]), "model-3.1-pro");
  // Written with a provider namespace, the same two are opencodex routes and are
  // never an answer.
  assert.equal(pick("codex", "pro", ["vendor/model-3.1-pro", "other/model-v4-pro-9"]), "pro");
  // An effort tail is not a newer model, on agy (which takes effort apart) or anywhere else.
  assert.equal(pick("agy", "gemini", ["gemini-3.8-flash", "gemini-3.8-flash-high"]), "gemini-4-hydrogen");
  assert.equal(pick("codex", "gemini", ["gemini-3.8-flash-high", "gemini-3.8-flash"]), "gemini-3.8-flash");
  // A variant line at the same version loses to the family's own line.
  assert.equal(pick("grok", "grok", ["grok-4.7-build-fast", "grok-4.7", "grok-4.6"]), "grok-4.7");
  // The same name follows the catalog to its newest version, old versions or not.
  assert.equal(pick("codex", "sol", ["gpt-5.6-sol"]), "gpt-5.6-sol");
  assert.equal(pick("codex", "sol", ["gpt-5.6-sol", "gpt-6-sol"]), "gpt-6-sol");
  // A name that carries a version is never moved to another one.
  assert.equal(pick("codex", "gpt-5.6-sol", ["gpt-5.6-sol", "gpt-6-sol"]), "gpt-5.6-sol");
  // No candidate: the caller's name goes through unchanged.
  assert.equal(pick("codex", "nonesuch", LIVE_CODEX_SLUGS), "nonesuch");
  assert.equal(pick("claude", "mythos", ["claude-opus-5-5", "claude-sonnet-5"]), "mythos");
  assert.equal(pick("agy", "gemini", ["claude-sonnet-4-6", "gpt-oss-120b-medium"]), "gemini-4-hydrogen");
  // Two different lines tied at the newest version have no single answer.
  assert.equal(pick("codex", "gpt", ["gpt-6-sol", "gpt-6-luna"]), "gpt");
});

test("latestBareModel prefers the shortest tailless base line before comparing versions", () => {
  const pick = (vendor, model, list) => resolveVendorModelAlias(vendor, model, { modelCatalogs: { [vendor]: list } });
  assert.equal(pick("codex", "flash", ["gemini-3.8-flash", "gemini-3.9-flash-image"]), "gemini-3.8-flash");
  assert.equal(pick("codex", "luna", ["openai/gpt-6-luna", "openai/gpt-6.1-luna-pro"]), "luna");
  assert.equal(pick("codex", "pro", ["gemini-2.5-pro", "gemini-3.1-pro-preview"]), "gemini-3.1-pro-preview");
  assert.equal(pick("codex", "pro", ["gemini-3.1-pro", "gemini-3.1-pro-preview"]), "gemini-3.1-pro");
  assert.equal(pick("grok", "grok", ["grok-4.7", "grok-4.8-fast"]), "grok-4.7");
  assert.equal(pick("codex", "flash", ["gemini-3.8-flash-tts", "gemini-3.9-flash-preview"]), "gemini-3.9-flash-preview");
  assert.equal(pick("codex", "flash", ["gemini-3.8-flash-tts", "gemini-3.9-flash-image"]), "flash");
  assert.equal(pick("codex", "flash", ["gemini-3.8-flash-preview", "gemini-3.9-flash-preview"]), "gemini-3.9-flash-preview");
  assert.equal(pick("agy", "helium", ["gemini-helium-high", "gemini-3.9-helium-image-high"]), "gemini-helium");
});

// Codex's local cache also lists opencodex's proxy routes, two of them ending in a
// month and day. Read as versions 813 and 731, those tails sent `pro` and `flash` to
// Cloudflare's DeepSeek, pinned or not. 0.9.20 sent `pro` to
// google-antigravity/gemini-3.1-pro and the date-tail repair kept it there; every one
// of those entries is an opencodex route, so now none of them is an answer at all.
// The date-tail rule itself is held by "the newest model is read from the version
// in the name".
test("the 2026-09-23 Codex catalog sends pro and flash to no opencodex route", () => {
  const catalogs = {
    codex: LIVE_CODEX_SLUGS,
    agy: LIVE_AGY_ROWS.map(([slug]) => slug),
    claude: LIVE_CLAUDE_MODELS,
    grok: ["grok-4.7", "grok-4.7-build-fast", "grok-4.6", "grok-4.5"],
  };
  const pinned = (vendor, model) => resolveVendorModelAlias(vendor, model, { modelCatalogs: { [vendor]: catalogs[vendor] } });
  const routed = (model) => resolveModelRoute(model, { modelCatalogs: catalogs });
  // Pinned to codex, a name only opencodex routes answered goes through as written.
  assert.equal(pinned("codex", "pro"), "pro");
  assert.equal(pinned("codex", "flash"), "flash");
  // Routed, no Codex model answers either, and no other vendor's catalog names
  // them, so there is no vendor to send them to.
  assert.throws(() => routed("pro"), /unknown model for automatic vendor routing: pro/);
  assert.throws(() => routed("flash"), /unknown model for automatic vendor routing: flash/);

  // The plan's ten bare names are unchanged by either rule, pinned and routed alike.
  for (const [vendor, bare, newest] of [
    ["codex", "sol", "gpt-6-sol"], ["codex", "luna", "gpt-6-luna"], ["codex", "terra", "gpt-5.6-terra"], ["codex", "astra", "gpt-6-astra"],
    ["claude", "opus", "claude-opus-5-5"], ["claude", "sonnet", "claude-sonnet-5"], ["claude", "fable", "claude-fable-5-1"], ["claude", "haiku", "claude-haiku-4-5-20251001"],
    ["agy", "gemini", "gemini-4-hydrogen"], ["grok", "grok", "grok-4.7"],
  ]) {
    assert.equal(pinned(vendor, bare), newest, `--vendor ${vendor} --model ${bare}`);
    assert.deepEqual(routed(bare), { vendor, model: newest }, `--model ${bare}`);
  }
});

// The user's rule (2026-09-24): no call is routed to opencodex. Codex's cache holds
// its routes beside Codex's own models, so every name any catalog could suggest is
// tried on every path that reads that cache, and none may come back as a route.
test("no name, pinned or routed, bare or versioned, resolves to an opencodex entry", async () => {
  const opencodex = LIVE_CODEX_SLUGS.filter((slug) => slug.includes("/"));
  assert.equal(opencodex.length, 30);
  const catalogs = {
    codex: LIVE_CODEX_SLUGS,
    agy: LIVE_AGY_ROWS.map(([slug]) => slug),
    claude: LIVE_CLAUDE_MODELS,
    grok: ["grok-4.7", "grok-4.7-build-fast", "grok-4.6", "grok-4.5"],
  };
  const names = new Set(["claude-opus-4-6", "opus-4-6", "claude-opus-4-5-20251101", "claude-sonnet-5", "gemini-3.1-pro", "grok-4.7", "gpt-oss-120b-medium"]);
  const words = (value) => String(value).toLowerCase().split(/[^a-z0-9]+/).filter((token) => /^[a-z]{2,}$/.test(token));
  for (const slug of [...catalogs.codex, ...catalogs.agy, ...catalogs.grok]) words(slug).forEach((word) => names.add(word));
  for (const row of LIVE_CLAUDE_MODELS) [row.value, row.resolvedModel, row.displayName].forEach((value) => words(value).forEach((word) => names.add(word)));
  const outcome = (resolve) => { try { const value = resolve(); return typeof value === "object" ? value.model : value; } catch { return undefined; } };
  let cells = 0;
  for (const name of names) {
    for (const vendor of ["codex", "claude", "agy", "grok"]) {
      const model = outcome(() => resolveVendorModelAlias(vendor, name, { modelCatalogs: { [vendor]: catalogs[vendor] } }));
      assert.equal(opencodex.includes(model), false, `--vendor ${vendor} --model ${name} -> ${model}`);
      cells += 1;
    }
    const model = outcome(() => resolveModelRoute(name, { modelCatalogs: catalogs }));
    assert.equal(opencodex.includes(model), false, `--model ${name} -> ${model}`);
    cells += 1;
  }
  assert.ok(cells >= 250, `${cells} cells`);

  // The two opencodex names 0.9.18 through 0.9.20 resolved go through as written.
  assert.equal(resolveVendorModelAlias("codex", "claude-opus-4-6", { modelCatalogs: { codex: ["anthropic/claude-opus-4-6"] } }), "claude-opus-4-6");
  assert.equal(resolveVendorModelAlias("codex", "pro", { modelCatalogs: { codex: LIVE_CODEX_SLUGS } }), "pro");

  // The real cache rows carry a description as well as the slug, and either one
  // marks the entry: a route described as opencodex's is left out even without a
  // namespace, and Codex's own models, described otherwise, stay.
  const described = [
    { slug: "gpt-6-sol", description: "GPT-6 Sol Codex model." },
    { slug: "anthropic/claude-opus-5-5", description: "Routed via opencodex → anthropic (anthropic)." },
    { slug: "claude-opus-5-5", description: "Routed via opencodex → anthropic (anthropic)." },
  ];
  const home = modelCache(described);
  assert.equal(resolveCodexModelAlias("claude-opus-5-5", { CODEX_HOME: home }), "claude-opus-5-5");
  assert.equal(resolveCodexModelAlias("opus", { CODEX_HOME: home }), "opus");
  assert.equal(resolveCodexModelAlias("sol", { CODEX_HOME: home }), "gpt-6-sol");
  const fromFile = (name) => resolveVendorModelAlias("codex", name, { env: { CODEX_HOME: home }, cachePath: join(makeTempDir("second-opinion-ocx-cache-"), "catalog.json"), launchCatalogRefresh: () => {} });
  assert.equal(fromFile("opus"), "opus", "a bare name is not moved onto a described route");
  assert.equal(fromFile("claude-opus-5-5"), "claude-opus-5-5");
  assert.equal(fromFile("sol"), "gpt-6-sol");

  // End to end on the live cache file: the dry-run argv is the last place a name
  // could be renamed, after parseCli and run()'s own Codex re-resolution.
  const fixture = liveCatalogFixture();
  for (const [name, expected] of [["claude-opus-4-6", "claude-opus-4-6"], ["pro", "pro"], ["opus", "opus"], ["gemini-3.1-pro", "gemini-3.1-pro"], ["sol", "gpt-6-sol"]]) {
    const value = await dryRun(["--vendor", "codex", "--model", name], fixture.deps());
    assert.equal(modelArgument(value.argv), expected, `--vendor codex --model ${name}`);
    assert.equal(value.model, expected);
  }
});

test("a catalog under 24 hours old is used as it is by every call", async () => {
  const fixture = liveCatalogFixture();
  resolveVendorModelAlias("claude", "opus", fixture.deps());
  fixture.listings.length = 0;
  const now = readCatalog(fixture.cachePath).checkedAt + DAY_MS - 60_000;
  for (const vendor of ["codex", "agy", "claude", "grok"]) resolveVendorModelAlias(vendor, "sol", fixture.deps({ now: () => now }));
  resolveModelRoute("sol", fixture.deps({ now: () => now }));
  assert.equal(fixture.listings.length, 0, "no listing inside the call");
  assert.equal(fixture.launches.length, 0, "no background refresh");
});

test("an old catalog starts one background refresh and the call does not wait for it", async () => {
  const fixture = liveCatalogFixture();
  resolveVendorModelAlias("claude", "opus", fixture.deps());
  const stale = readCatalog(fixture.cachePath);
  stale.vendors.agy.models = stale.vendors.agy.models.filter((model) => !/3\.[78]/.test(model.canonical));
  writeFileSync(fixture.cachePath, JSON.stringify(stale));
  fixture.listings.length = 0;
  const later = () => stale.checkedAt + DAY_MS + 60_000;

  // AGY Gemini stays pinned even while the stale catalog refreshes in the background.
  const pinned = await dryRun(["--vendor", "agy", "--model", "gemini", "--effort", "low"], fixture.deps({ now: later }));
  assert.equal(modelArgument(pinned.argv), "gemini-4-hydrogen");
  assert.equal(fixture.listings.length, 0, "the pinned call ran no listing");
  assert.equal(fixture.launches.length, 1);
  assert.equal(fixture.launches[0].cachePath, fixture.cachePath);

  // Automatic routing under the same condition does not wait either, and while the
  // first refresh still holds the lock no second one starts.
  const automatic = await dryRun(["--model", "sol"], fixture.deps({ now: later }));
  assert.equal(modelArgument(automatic.argv), "gpt-6-sol");
  assert.equal(fixture.listings.length, 0, "the automatic call ran no listing");
  assert.equal(fixture.launches.length, 1, "a refresh that is still running is not started again");

  // The detached child: it refreshes the one path it was given and releases the lock.
  assert.equal(await executeCli([MODEL_CATALOG_REFRESH_ARG, fixture.cachePath], fixture.deps({ now: later })), 0);
  assert.equal(existsSync(`${fixture.cachePath}.lock`), false, "a finished refresh releases the lock");
  assert.equal(readCatalog(fixture.cachePath).checkedAt, later());

  // The call after it uses the refreshed catalog and starts nothing.
  const next = await dryRun(["--vendor", "agy", "--model", "gemini", "--effort", "low"], fixture.deps({ now: () => later() + 60_000 }));
  assert.equal(modelArgument(next.argv), "gemini-4-hydrogen");
  assert.equal(fixture.launches.length, 1);
});

test("a codex call never waits for the unified cache, and a devin call never touches it", async () => {
  const fixture = liveCatalogFixture();
  const codex = await dryRun(["--vendor", "codex", "--model", "sol"], fixture.deps());
  assert.equal(modelArgument(codex.argv), "gpt-6-sol");
  assert.equal(fixture.listings.length, 0, "no listing inside a codex call");
  assert.equal(fixture.launches.length, 1, "the missing cache is refreshed in the background instead");

  const devin = makeTempDir("second-opinion-devin-catalog-");
  const devinDeps = (cachePath, now) => ({
    cachePath,
    now,
    spawnSync: () => { throw new Error("devin must not list catalogs"); },
    launchCatalogRefresh: () => { throw new Error("devin must not start a refresh"); },
  });
  const missing = join(devin, "missing.json");
  const value = await dryRun(["--vendor", "devin", "--model", "swe-2-max"], devinDeps(missing));
  assert.equal(value.model, "swe-2-max");
  assert.equal(existsSync(missing), false);
  assert.equal(existsSync(`${missing}.lock`), false);
  const old = emptyModelCatalog(join(devin, "old.json"));
  const oldText = readFileSync(old, "utf8");
  await dryRun(["--vendor", "devin", "--model", "swe-2-max"], devinDeps(old, () => Date.now() + (2 * DAY_MS)));
  assert.equal(readFileSync(old, "utf8"), oldText);
  assert.equal(existsSync(`${old}.lock`), false);
});

test("a listing that fails or names nothing keeps that vendor's last good list and is retried by the next call", async () => {
  // Each vendor reaches its list through a different parser, so each one fails on its own.
  const cases = [
    ["agy", "gemini", "gemini-4-hydrogen", "Fetching available models...\n"],
    ["claude", "opus", "claude-opus-5-5", claudeCatalogOutput([])],
    ["grok", "grok", "grok-4.7", "You are logged in with grok.com.\n\nAvailable models:\n"],
  ];
  for (const [vendor, bare, newest, emptyListing] of cases) {
    for (const [label, failure] of [
      ["error", { status: 1, stdout: "", stderr: "503 Service Unavailable" }],
      ["empty", { status: 0, stdout: emptyListing, stderr: "" }],
    ]) {
      const fixture = liveCatalogFixture();
      resolveVendorModelAlias("claude", "opus", fixture.deps());
      const good = readCatalog(fixture.cachePath);
      const refreshedAt = good.checkedAt + DAY_MS + 1;
      fixture.failures[vendor] = failure;
      assert.equal(await executeCli([MODEL_CATALOG_REFRESH_ARG, fixture.cachePath], fixture.deps({ now: () => refreshedAt })), 0);
      const after = readCatalog(fixture.cachePath);
      const names = (catalog) => catalog.vendors[vendor].models.map((model) => model.canonical);
      assert.equal(after.vendors[vendor].available, true, `${vendor} ${label}`);
      assert.deepEqual(names(after), names(good), `${vendor} ${label}: keeps the list that last succeeded`);
      assert.equal(after.degraded, true, `${vendor} ${label}: the refresh is not recorded as done`);
      assert.equal(after.checkedAt, refreshedAt);
      assert.equal(resolveVendorModelAlias(vendor, bare, fixture.deps({ now: () => refreshedAt + 60_000 })), newest);
      assert.equal(fixture.launches.length, 1, `${vendor} ${label}: a minute later, not a day, the next call starts a refresh again`);
    }
  }
});

test("a vendor CLI that is not installed is not an outage to retry on every call", async () => {
  const fixture = liveCatalogFixture();
  resolveVendorModelAlias("claude", "opus", fixture.deps());
  const refreshedAt = readCatalog(fixture.cachePath).checkedAt + DAY_MS + 1;
  fixture.failures.agy = { status: null, error: Object.assign(new Error("spawnSync agy ENOENT"), { code: "ENOENT" }), stdout: "", stderr: "" };
  assert.equal(await executeCli([MODEL_CATALOG_REFRESH_ARG, fixture.cachePath], fixture.deps({ now: () => refreshedAt })), 0);
  assert.equal(readCatalog(fixture.cachePath).degraded, false);
  resolveVendorModelAlias("agy", "gemini", fixture.deps({ now: () => refreshedAt + 60_000 }));
  assert.equal(fixture.launches.length, 0);
});

test("calls that find an old catalog at the same moment start one refresh between them", async () => {
  const fixture = liveCatalogFixture();
  resolveVendorModelAlias("claude", "opus", fixture.deps());
  const stale = readCatalog(fixture.cachePath);
  stale.checkedAt -= 2 * DAY_MS;
  writeFileSync(fixture.cachePath, JSON.stringify(stale));
  const counter = join(makeTempDir("second-opinion-refresh-count-"), "launches.txt");
  const script = [
    `import { appendFileSync } from "node:fs";`,
    `import { resolveVendorModelAlias } from ${JSON.stringify(new URL("./dispatch.mjs", import.meta.url).href)};`,
    `resolveVendorModelAlias("claude", "opus", { cachePath: ${JSON.stringify(fixture.cachePath)}, env: {}, spawnSync: () => { throw new Error("no listing in the call"); }, launchCatalogRefresh: () => appendFileSync(${JSON.stringify(counter)}, "launch\\n") });`,
  ].join("\n");
  const runs = await Promise.all(Array.from({ length: 8 }, () => new Promise((resolveRun) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("close", (status) => resolveRun({ status, stderr }));
  })));
  assert.deepEqual(runs.map((run) => run.status), Array(8).fill(0), runs.map((run) => run.stderr).join("\n"));
  assert.equal(readFileSync(counter, "utf8"), "launch\n", "eight simultaneous calls started exactly one refresh");
});

test("the detached refresh runs on after the call has returned and rewrites the catalog", async () => {
  const home = makeTempDir("second-opinion-detached-home-");
  const cachePath = join(home, ".second-opinion", "model-catalog-v1.json");
  emptyModelCatalog(cachePath);
  const stale = readCatalog(cachePath);
  stale.checkedAt -= 2 * DAY_MS;
  writeFileSync(cachePath, JSON.stringify(stale));
  // The only vendor CLI on PATH is a "grok" that is really node running ./models,
  // which answers after three seconds. A refresh that the call waited for would
  // therefore be finished by the time the call returns; a detached one is not.
  // ./models is read from the refresh's own cwd, and that is the cache's folder,
  // not the caller's: the script is only there, so a refresh that inherited the
  // caller's cwd would list nothing.
  const bin = makeTempDir("second-opinion-slow-bin-");
  const grok = join(bin, process.platform === "win32" ? "grok.exe" : "grok");
  try { linkSync(process.execPath, grok); } catch { copyFileSync(process.execPath, grok); }
  chmodSync(grok, 0o755);
  const cwd = makeTempDir("second-opinion-slow-cwd-");
  writeFileSync(join(dirname(cachePath), "models"), "setTimeout(() => console.log('Available models:\\n  * grok-9.9'), 3000);\n");
  // Windows spells PATH as Path; drop every spelling so this PATH is the only one.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:path|home|userprofile|localappdata|codex_home)$/i.test(key)));
  Object.assign(env, { HOME: home, USERPROFILE: home, LOCALAPPDATA: home, PATH: bin, CODEX_HOME: modelCache(LIVE_CODEX_SLUGS) });
  const started = Date.now();
  const result = await new Promise((resolveChild, rejectChild) => {
    const child = spawn(process.execPath, [join(scriptsDirectory, "dispatch.mjs"), "--vendor", "codex", "--model", "sol", "--operation", "text", "--brief", brief, "--dry-run"], {
      cwd, env, stdio: ["ignore", "pipe", "pipe"], shell: false, windowsHide: true,
    });
    let stdout = "", stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", rejectChild);
    child.once("close", (status) => resolveChild({ status, stdout, stderr }));
  });
  const returnedAfter = Date.now() - started;
  assert.equal(result.status, 0, result.stderr);
  assert.equal(modelArgument(JSON.parse(result.stdout).argv), "gpt-6-sol");
  assert.equal(readCatalog(cachePath).checkedAt, stale.checkedAt, `the call returned (${returnedAfter}ms) before the refresh finished`);
  assert.equal(existsSync(`${cachePath}.lock`), true, "the refresh it started still holds the lock");
  // A host removes its temporary workspace as soon as the dispatch returns. On
  // Windows a folder that is a live process's cwd cannot be removed, so this fails
  // with EPERM if the refresh, or a listing it started, holds the caller's cwd.
  rmSync(cwd, { recursive: true, force: true });
  assert.equal(existsSync(cwd), false, "the caller's cwd can be removed while the refresh runs");
  assert.equal(existsSync(`${cachePath}.lock`), true, "and the refresh was still running when it was");
  const deadline = Date.now() + 30_000;
  while (existsSync(`${cachePath}.lock`) && Date.now() < deadline) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  const refreshed = readCatalog(cachePath);
  assert.equal(existsSync(`${cachePath}.lock`), false, "the detached child released the lock");
  assert.ok(refreshed.checkedAt > stale.checkedAt, "the detached child rewrote the catalog after the call returned");
  assert.deepEqual(refreshed.vendors.grok.models.map((model) => model.canonical), ["grok-9.9"]);
  // Codex's seven own models; its 30 opencodex routes are not Codex catalog rows.
  assert.equal(refreshed.vendors.codex.models.length, 7);
  assert.equal(refreshed.degraded, false, "missing vendor CLIs are not an outage");
});

test("a pinned call without --model keeps the catalog on the same schedule and never waits for it", () => {
  const fixture = liveCatalogFixture();
  const noModel = (vendor, extra = {}) => parseCli(["--vendor", vendor, "--operation", "text", "--brief", brief, "--out", join(root, "no-model.out"), "--err", join(root, "no-model.err")], root, fixture.deps(extra));
  // Missing cache: nothing to resolve, so the call does not wait; the refresh is detached.
  noModel("agy");
  assert.equal(fixture.listings.length, 0);
  assert.equal(fixture.launches.length, 1);
  assert.equal(existsSync(fixture.cachePath), false);
  // Old cache: a call without --model starts it too. (claude and grok require
  // --model, so only codex and agy make such a call; devin never refreshes.)
  rmSync(`${fixture.cachePath}.lock`, { recursive: true, force: true });
  resolveVendorModelAlias("claude", "opus", fixture.deps());
  const later = () => readCatalog(fixture.cachePath).checkedAt + DAY_MS + 60_000;
  fixture.listings.length = 0;
  for (const vendor of ["codex", "agy"]) {
    rmSync(`${fixture.cachePath}.lock`, { recursive: true, force: true });
    const before = fixture.launches.length;
    noModel(vendor, { now: later });
    assert.equal(fixture.launches.length, before + 1, `${vendor} without --model`);
  }
  rmSync(`${fixture.cachePath}.lock`, { recursive: true, force: true });
  const before = fixture.launches.length;
  noModel("devin", { now: later, launchCatalogRefresh: () => { throw new Error("devin must not start a refresh"); } });
  assert.equal(fixture.launches.length, before);
  assert.equal(fixture.listings.length, 0, "no call listed a catalog itself");
});

test("the --request-json path keeps its older codex resolution and starts no refresh", async () => {
  // run() re-resolves codex names because --request-json reaches it without parseCli.
  // That path is outside this release: `sol` with two versions stays `sol`.
  const both = modelCache(["gpt-5.6-sol", "gpt-6-sol"]);
  assert.equal(resolveCodexModelAlias("sol", { CODEX_HOME: both }), "sol");
  assert.equal(resolveCodexModelAlias("gpt-6-sol", { CODEX_HOME: both }), "gpt-6-sol", "a CLI-resolved slug resolves to itself");
  const homeCatalog = join(isolatedHome, ".second-opinion", "model-catalog-v1.json");
  const fresh = readFileSync(homeCatalog, "utf8");
  const old = JSON.parse(fresh);
  old.checkedAt -= 2 * DAY_MS;
  writeFileSync(homeCatalog, JSON.stringify(old));
  try {
    const stdout = memoryWriter();
    const status = await run(
      { vendor: "codex", operation: "text", mode: "default", brief, cwd: root, model: "sol", inputs: [], timeout: 60, dryRun: true },
      { spawn: () => { throw new Error("dry-run must not spawn"); }, stdout: stdout.stream, stderr: memoryWriter().stream, env: { CODEX_HOME: both } },
    );
    assert.equal(status, 0);
    assert.equal(JSON.parse(stdout.value()).model, "sol");
    assert.equal(existsSync(`${homeCatalog}.lock`), false, "run() started no refresh on an old catalog");
  } finally {
    writeFileSync(homeCatalog, fresh);
  }
});

test("a dead refresh's lock is taken over by exactly one of the calls that find it", async () => {
  const fixture = liveCatalogFixture();
  resolveVendorModelAlias("claude", "opus", fixture.deps());
  const stale = readCatalog(fixture.cachePath);
  stale.checkedAt -= 2 * DAY_MS;
  writeFileSync(fixture.cachePath, JSON.stringify(stale));
  const lock = `${fixture.cachePath}.lock`;
  const ageLock = (path, minutes) => { const then = new Date(Date.now() - minutes * 60_000); utimesSync(path, then, then); };

  // A lock younger than any refresh can run is respected.
  mkdirSync(lock);
  ageLock(lock, 5);
  resolveVendorModelAlias("claude", "opus", fixture.deps());
  assert.equal(fixture.launches.length, 0);
  // Another caller is mid-takeover: this one leaves it to them.
  ageLock(lock, 30);
  mkdirSync(`${lock}.takeover`);
  resolveVendorModelAlias("claude", "opus", fixture.deps());
  assert.equal(fixture.launches.length, 0);
  // A takeover left by a crash is cleared after a minute, and the dead lock is taken over.
  ageLock(`${lock}.takeover`, 2);
  resolveVendorModelAlias("claude", "opus", fixture.deps());
  assert.equal(fixture.launches.length, 1);
  assert.equal(existsSync(`${lock}.takeover`), false);
  assert.equal(pathAgeMinutes(lock) < 1, true, "the lock now belongs to the refresh just started");

  // Eight processes that find the same dead lock at once start one refresh between them.
  ageLock(lock, 30);
  const counter = join(makeTempDir("second-opinion-takeover-count-"), "launches.txt");
  const script = [
    `import { appendFileSync } from "node:fs";`,
    `import { resolveVendorModelAlias } from ${JSON.stringify(new URL("./dispatch.mjs", import.meta.url).href)};`,
    `resolveVendorModelAlias("claude", "opus", { cachePath: ${JSON.stringify(fixture.cachePath)}, env: {}, spawnSync: () => { throw new Error("no listing in the call"); }, launchCatalogRefresh: () => appendFileSync(${JSON.stringify(counter)}, "launch\\n") });`,
  ].join("\n");
  const runs = await Promise.all(Array.from({ length: 8 }, () => new Promise((resolveRun) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("close", (status) => resolveRun({ status, stderr }));
  })));
  assert.deepEqual(runs.map((entry) => entry.status), Array(8).fill(0), runs.map((entry) => entry.stderr).join("\n"));
  assert.equal(readFileSync(counter, "utf8"), "launch\n", "one takeover, one refresh");
});

function pathAgeMinutes(path) { return (Date.now() - statSync(path).mtimeMs) / 60_000; }

// Help is the routing reference callers read first, and SKILL.md, the adapters, and
// both READMEs repeat it. Each sentence 0.9.20 used for the rules this release
// replaced is named here, so a surface that keeps one fails instead of teaching it.
test("help, skill, adapters, and READMEs teach latest mapping and the daily refresh, not the rules it replaced", () => {
  const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
  const help = usageText();
  const skill = read("../skills/second-opinion/SKILL.md");
  const claudeAdapter = read("../skills/second-opinion/references/adapter-claude.md");
  const readme = read("../../../README.md");
  const koreanReadme = read("../../../README.ko.md");
  for (const [name, text, stale] of [
    ["--help", help, [/A fresh-cache miss refreshes once/, /Degraded fallback retries after 5m/, /a pinned vendor never refreshes/, /anything short of\s+exactly one model forwards --model unchanged instead of renaming your call/]],
    ["SKILL.md", skill, [/이미 있는 것만 읽는다/, /Claude 최신 alias/, /degraded cache는 5분 뒤/, /`terra`·`gpt 5\.5`·\s*`5\.6 sol`은 Codex 정규 slug로 바뀐다/]],
    ["adapter-claude.md", claudeAdapter, [/최신 alias 그대로 전달/]],
    ["README.md", readme, [/stays Claude's latest alias/, /no provider process, no refresh/, /forwards the caller's exact string whenever that is not enough/, /five-minute retry/]],
    ["README.ko.md", koreanReadme, [/최신 별칭으로 유지/, /공급자 프로세스도 갱신도 없고/, /후보가 유일하지 않으면 호출자가 쓴 문자열을 그대로 넘겨/, /5분 후 재시도/]],
  ]) {
    for (const pattern of stale) assert.doesNotMatch(text, pattern, `${name} still teaches ${pattern}`);
  }
  // the branches of name resolution are no longer narrated; the four
  // contract points are (pinned in "model name contract" below).
  assert.match(help, /is meant to resolve to that\s+family's newest catalog model/);
  assert.match(help, /The default without --effort uses gemini-4-hydrogen-high/);
  assert.match(help, /catalogued Hydrogen, Carbon or Neon XHigh/);
  assert.match(skill, /그 계열의 최신 카탈로그 모델로 풀리도록 되어 있다/);
  assert.match(claudeAdapter, /영수증 필드와 버전 없는 모델 이름 규칙 \(정본\)/);
  assert.match(readme, /plugins\/second-opinion\/skills\/second-opinion\/SKILL\.md/);
  assert.match(koreanReadme, /plugins\/second-opinion\/skills\/second-opinion\/SKILL\.md/);

  // No surface may still teach a resolution onto an opencodex route (0.9.21), and
  // every one says that none happens.
  const codexAdapter = read("../skills/second-opinion/references/adapter-codex.md");
  const internals = read("../skills/second-opinion/references/receipts-and-internals.md");
  const changelog = read("../../../CHANGELOG.md");
  const release = changelog.slice(changelog.indexOf("## 0.9.21"), changelog.indexOf("## 0.9.20"));
  for (const [name, text, stale, current] of [
    ["--help", help, [/codex pro stays/, /pro stays\s+google-antigravity/], /Nothing is ever resolved or routed to an opencodex entry/],
    ["SKILL.md", skill, [/`pro`는\s*`google-antigravity\/gemini-3\.1-pro`\)/], /opencodex 경유 항목으로는 어떤 이름도 해석·라우팅하지 않는다|어떤 이름도 opencodex 경유 항목으로 풀지 않는다/],
    ["adapter-codex.md", codexAdapter, [/그쪽 최신으로 바뀐다/], /opencodex 경유 항목으로\s+어떤 이름도\s+해석·라우팅하지\s+않(?:는다|으므로)/],
    ["receipts-and-internals.md", internals, [/Codex 카탈로그의 `pro` → `google-antigravity/], /opencodex 경유 항목으로 해석·라우팅하지 않음/],
    ["README.md", readme, [/Codex's `pro` → `google-antigravity/], /receipts-and-internals\.md/],
    ["README.ko.md", koreanReadme, [/Codex 카탈로그의 `pro` → `google-antigravity/], /receipts-and-internals\.md/],
    ["CHANGELOG 0.9.21", release, [/0\.9\.20처럼 `google-antigravity/, /`--request-json` 경로는 바뀌지 않았다/], /opencodex 경유 항목으로는 어떤 이름도 해석·라우팅하지 않는다/],
  ]) {
    for (const pattern of stale) assert.doesNotMatch(text, pattern, `${name} still teaches ${pattern}`);
    assert.match(text, current, `${name} states the opencodex rule`);
  }
});

test("automatic routing never reuses a Codex row from another CODEX_HOME, and an incompatible cache refreshes in the background", () => {
  const fixture = liveCatalogFixture();
  resolveVendorModelAlias("claude", "opus", fixture.deps());
  assert.throws(
    () => resolveVendorForModel("opus", fixture.deps({ env: { CODEX_HOME: join(root, "different-missing-codex-home") } })),
    /model catalog unavailable.*codex/,
    "unified cache must not leak Codex models across CODEX_HOME values",
  );
  // Development caches written before provider-advertised aliases were told apart
  // from display-derived families carry no latestAlias, and are not reused.
  const cached = readCatalog(fixture.cachePath);
  for (const model of cached.vendors.claude.models) delete model.latestAlias;
  writeFileSync(fixture.cachePath, JSON.stringify(cached));
  assert.equal(resolveVendorModelAlias("claude", "opus", fixture.deps()), "opus");
  assert.equal(fixture.launches.length, 1);
});

test("Codex accepts current max/ultra efforts and UI effort labels normalize to CLI values", () => {
  for (const [provided, expected] of [["light", "low"], ["very-high", "xhigh"], ["maximum", "max"], ["ultra", "ultra"]]) {
    const parsed = parseCli(["--vendor", "codex", "--operation", "text", "--brief", brief, "--model", "gpt-5.6-sol", "--effort", provided], root);
    assert.equal(parsed.effort, expected);
  }
  assert.match(usageText(), /Catalog metadata is cached at ~\/\.second-opinion\/model-catalog-v1\.json/);
  assert.match(usageText(), /Effort labels \(light, very-high, maximum\) are normalized to low, xhigh, max/);

  const catalogs = {
    codex: [{ slug: "gpt-future", supported_reasoning_levels: [{ effort: "low" }] }],
    agy: ["gemini-3.6-flash-high"],
    claude: [{ value: "opus", resolvedModel: "claude-opus-5", displayName: "Opus 5", supportedEffortLevels: ["high"] }],
  };
  assert.throws(
    () => parseCli(["--operation", "text", "--brief", brief, "--model", "gpt-future", "--effort", "ultra"], root, { modelCatalogs: catalogs }),
    /codex accepts low/,
    "automatic routing should honor model-specific catalog effort levels",
  );
});

test("automatic routing validates the canonical catalog model before building vendor argv", () => {
  const catalogs = {
    codex: [{ canonical: "-unsafe", aliases: ["safe-name"], efforts: [] }],
    agy: ["gemini-3.6-flash-high"],
    claude: ["opus"],
  };
  assert.throws(
    () => parseCli(["--operation", "text", "--brief", brief, "--model", "safe-name"], root, { modelCatalogs: catalogs }),
    /--model must be non-empty/,
  );
});

test("Codex CLI dry-run separates requested shorthand from the normalized executable model", async () => {
  const home = modelCache(["gpt-5.6-luna", "gpt-5.6-sol"]);
  const stdout = memoryWriter();
  const stderr = memoryWriter();
  const status = await executeCli(
    ["--vendor", "codex", "--operation", "text", "--mode", "review", "--brief", brief, "--cwd", root, "--model", "luna@high", "--dry-run"],
    { cwd: root, stdout: stdout.stream, stderr: stderr.stream, env: { CODEX_HOME: home } },
  );
  assert.equal(status, 0, stderr.value());
  const value = JSON.parse(stdout.value());
  assert.equal(value.modelRequested, "luna@high");
  assert.equal(value.model, "gpt-5.6-luna");
  assert.deepEqual(value.argv, ["exec", "review", "-c", "approval_policy=\"never\"", "--disable", "hooks", "-c", "project_doc_max_bytes=0", "--skip-git-repo-check", "-m", "gpt-5.6-luna", "-c", "model_reasoning_effort=\"high\"", "-"]);

  const explicit = parseCli(
    ["--vendor", "codex", "--operation", "text", "--brief", brief, "--model", "luna@high", "--effort", "xhigh"],
    root,
    CATALOG_FREE,
  );
  assert.equal(explicit.modelRequested, "luna@high");
  assert.equal(explicit.model, "luna@high");
  assert.equal(explicit.effort, "xhigh");
});

function normalizeDevinTranscriptPath(argv, path) {
  if (!path) return argv;
  const normalized = [...argv];
  normalized[normalized.indexOf("--export") + 1] = path;
  return normalized;
}

test("eight CLI dry-runs match literal fixtures and use bare executable names", async () => {
  for (const fixture of FIXTURES) {
    const args = ["--vendor", fixture.vendor, "--operation", fixture.operation, "--brief", brief, "--cwd", fixture.cwd, "--model", fixture.model, "--dry-run"];
    if (fixture.effort) args.push("--effort", fixture.effort);
    if (fixture.timeout) args.push("--timeout", String(fixture.timeout));
    if (fixture.vendor === "claude" || fixture.vendor === "grok") args.push("--out", join(root, `${fixture.vendor}-dry.out`), "--err", join(root, `${fixture.vendor}-dry.err`));
    for (const input of fixture.inputs) args.push("--input", input);
    const stdout = memoryWriter();
    const stderr = memoryWriter();
    const status = await executeCli(args, { cwd: root, stdout: stdout.stream, stderr: stderr.stream, ...CATALOG_FREE });
    assert.equal(status, 0, stderr.value());
    const value = JSON.parse(stdout.value());
    assert.equal(value.executable, fixture.vendor);
    assert.equal(value.inputProfile, "none");
    assert.deepEqual(withoutReviewDeny(normalizeDevinTranscriptPath(value.argv, fixture.devinTranscript)), fixture.argv);
  }
});

test("explicit mode CLI dry-runs expose requested and effective modes", async () => {
  for (const fixture of MODE_FIXTURES) {
    const args = [
      "--vendor", fixture.vendor,
      "--operation", fixture.operation,
      "--mode", fixture.mode,
      "--brief", brief,
      "--cwd", fixture.cwd,
      "--model", fixture.model,
      "--dry-run",
    ];
    if (fixture.effort) args.push("--effort", fixture.effort);
    if (fixture.timeout) args.push("--timeout", String(fixture.timeout));
    if (fixture.vendor === "claude" || fixture.vendor === "grok") args.push("--out", join(root, `${fixture.vendor}-${fixture.mode}.out`), "--err", join(root, `${fixture.vendor}-${fixture.mode}.err`));
    const stdout = memoryWriter();
    const stderr = memoryWriter();
    const status = await executeCli(args, { cwd: root, stdout: stdout.stream, stderr: stderr.stream, ...CATALOG_FREE });
    assert.equal(status, 0, stderr.value());
    const value = JSON.parse(stdout.value());
    assert.equal(value.requestedMode, fixture.mode);
    assert.equal(value.effectiveMode, fixture.effectiveMode);
    assert.equal(value.inputProfile, fixture.inputProfile);
    assert.deepEqual(withoutReviewDeny(normalizeDevinTranscriptPath(value.argv, fixture.devinTranscript)), fixture.argv);
  }
});

// A caller that guesses a flag wrong should recover from the error itself, not
// by reading this source. Measured: a caller passed agy's native --add-dir,
// got a bare "unknown argument", and went reading SINGLE_OPTIONS to find --cwd.
test("help is served without arguments, on --help, and inside the unknown-argument error", async () => {
  const listed = [
    "codex", "agy", "claude", "grok", "devin", "antigravity", "--cwd", "--brief", "--dry-run",
    "installed_plugins.json", "available-skills catalog", "Do not flatten", "not proof of absence",
  ];

  for (const args of [[], ["--help"], ["-h"]]) {
    const stdout = memoryWriter();
    const stderr = memoryWriter();
    const status = await executeCli(args, { cwd: root, stdout: stdout.stream, stderr: stderr.stream });
    assert.equal(status, 0, `${JSON.stringify(args)} must succeed: ${stderr.value()}`);
    for (const token of listed) assert.ok(stdout.value().includes(token), `${JSON.stringify(args)} usage missing ${token}`);
    assert.doesNotMatch(stdout.value(), /resolving its current\s+version rather than a fixed one/);
  }

  // A help token sitting in a VALUE position is not a help request. Scanning the
  // whole argv made `--model help` print usage and exit 0 without ever calling
  // the vendor — a silent skip. Caught in review before release; keep it caught.
  // A plain "help" is a legal model string, so the call must actually dispatch.
  const dispatched = memoryWriter();
  const dispatchStatus = await executeCli(
    ["--vendor", "agy", "--operation", "text", "--brief", brief, "--cwd", root, "--model", "help", "--dry-run"],
    { cwd: root, stdout: dispatched.stream, stderr: memoryWriter().stream },
  );
  assert.equal(dispatchStatus, 0, "--model help should dispatch, not print help");
  const emitted = JSON.parse(dispatched.value());
  assert.equal(emitted.vendor, "agy");
  assert.ok(emitted.argv.includes("help"), "--model help must reach the vendor argv");

  // "-h"/"--help" as a value stay rejected by the existing model validation
  // (leading "-" is unsafe). The point here is the failure mode: they must be
  // refused, never answered with usage on stdout.
  for (const value of ["-h", "--help"]) {
    const stdout = memoryWriter();
    const status = await executeCli(
      ["--vendor", "agy", "--operation", "text", "--brief", brief, "--cwd", root, "--model", value, "--dry-run"],
      { cwd: root, stdout: stdout.stream, stderr: memoryWriter().stream },
    );
    assert.equal(status, 2, `--model ${value} should be rejected by validation`);
    assert.equal(stdout.value(), "", `--model ${value} must not emit usage to stdout`);
  }

  // The invariant is "any option's value position", not just --model. --out has
  // no leading-dash rule, so "-h" there is a legal path and the call must run.
  const outValue = memoryWriter();
  const outStatus = await executeCli(
    ["--vendor", "agy", "--operation", "text", "--brief", brief, "--cwd", root, "--out", "-h", "--dry-run"],
    { cwd: root, stdout: outValue.stream, stderr: memoryWriter().stream },
  );
  assert.equal(outStatus, 0, "--out -h should dispatch, not print help");
  assert.equal(JSON.parse(outValue.value()).vendor, "agy", "--out -h produced usage instead of a dry-run");

  // Unknown flag: still exit 2, but the message carries the same usage text.
  const stderr = memoryWriter();
  const status = await executeCli(
    ["--vendor", "agy", "--operation", "text", "--brief", brief, "--add-dir", root],
    { cwd: root, stderr: stderr.stream },
  );
  assert.equal(status, 2);
  assert.ok(stderr.value().includes("unknown argument: --add-dir"));
  for (const token of listed) assert.ok(stderr.value().includes(token), `error usage missing ${token}`);
});

test("agy carries reasoning effort as its own flag", () => {
  // agy 1.1.26 split effort out of the model name. Forwarding the flag is what
  // lets a caller use the canonical spelling at all; dropping it silently sent
  // every AGY call at the account default effort.
  const parsed = parseCli(["--vendor", "agy", "--operation", "text", "--brief", brief, "--model", "gemini-3.8-flash", "--effort", "medium"], root, CATALOG_FREE);
  assert.equal(parsed.effort, "medium");
  const argv = buildVendorArgv({ ...parsed, cwd: root, timeout: 3600 });
  const at = argv.indexOf("--effort");
  assert.notEqual(at, -1, "agy argv carries --effort");
  assert.equal(argv[at + 1], "medium");
  // The dispatcher does not rewrite the older suffix spelling into the new one:
  // agy rejects the combination loudly, and rewriting would hide what it received.
  const legacy = parseCli(["--vendor", "agy", "--operation", "text", "--brief", brief, "--model", "gemini-3.8-flash-low"], root, CATALOG_FREE);
  assert.equal(buildVendorArgv({ ...legacy, cwd: root, timeout: 3600 }).includes("--effort"), false);
  // The contract lives here: a suffix spelling paired with --effort stays a refusal,
  // never a silent rewrite into the canonical pair. The dispatcher now refuses it
  // itself with exit 2 and names both values, instead of letting agy exit 1.
  assert.throws(
    () => parseCli(["--vendor", "agy", "--operation", "text", "--brief", brief, "--model", "gemini-3.8-flash-low", "--effort", "high"], root, CATALOG_FREE),
    /--effort high conflicts with --model gemini-3\.8-flash-low/,
  );
  assert.match(usageText(), /On agy 1\.1\.26 or later, reasoning effort is its own axis/);
});

test("unsupported and ambiguous CLI inputs exit 2", async () => {
  const cases = [
    // agy accepts low|medium|high since 1.1.26; anything past that is the vendor's
    // rejection, so the dispatcher names the real set instead of forwarding it.
    ["--vendor", "agy", "--operation", "text", "--brief", brief, "--effort", "ultra"],
    ["--vendor", "codex", "--operation", "text", "--brief", brief, "--input", input1],
    ["--vendor", "codex", "--operation", "image-analyze", "--brief", brief],
    ["--vendor", "codex", "--operation", "text", "--brief", brief, "--unknown", "x"],
    ["--vendor", "codex", "--vendor", "agy", "--operation", "text", "--brief", brief],
    ["--vendor", "codex", "--operation", "text", "--brief", join(root, "missing.txt")],
    ["--vendor", "codex", "--operation", "text", "--brief", brief, "--model", "-unsafe"],
    ["--vendor", "codex", "--operation", "text", "--brief", brief, "--model", "bad\nmodel"],
    ["--vendor", "codex", "--operation", "text", "--brief", brief, "--out", brief],
    ["--vendor", "agy", "--operation", "text", "--brief", brief, "--expect-output", "TOKEN"],
    ["--vendor", "agy", "--operation", "text", "--brief", brief, "--out", join(root, "expect.out"), "--expect-output", "bad token"],
    ["--vendor", "claude", "--operation", "text", "--brief", brief, "--effort", "high", "--out", join(root, "c.out"), "--err", join(root, "c.err")],
    ["--vendor", "claude", "--operation", "text", "--brief", brief, "--model", "opus", "--out", join(root, "c.out"), "--err", join(root, "c.err")],
    ["--vendor", "claude", "--operation", "text", "--brief", brief, "--model", "opus", "--effort", "high", "--err", join(root, "c.err")],
    ["--vendor", "claude", "--operation", "text", "--brief", brief, "--model", "opus", "--effort", "high", "--out", join(root, "c.out")],
    ["--vendor", "claude", "--operation", "image-generate", "--brief", brief, "--model", "opus", "--effort", "high", "--out", join(root, "c.out"), "--err", join(root, "c.err")],
    ["--vendor", "agy", "--operation", "text", "--mode", "default", "--brief", brief],
    ["--vendor", "agy", "--operation", "text", "--mode", "unsafe", "--brief", brief],
    ["--vendor", "agy", "--operation", "text", "--mode", "review", "--mode", "plan", "--brief", brief],
    ["--vendor", "agy", "--operation", "image-analyze", "--mode", "review", "--brief", brief, "--input", input1],
    ["--vendor", "codex", "--operation", "text", "--mode", "plan", "--brief", brief],
  ];
  for (const args of cases) {
    const stderr = memoryWriter();
    const status = await executeCli(args, { cwd: root, stderr: stderr.stream });
    assert.equal(status, 2, `${JSON.stringify(args)}\n${stderr.value()}`);
  }
});

function claudeResult({
  model = "claude-opus-4-8[1m]",
  result = "P0/P1:\nNONE",
  isError = false,
  auxiliaryModel = null,
  auxiliaryOutputTokens = 0,
  omitOptionalUsage = false,
  omitContextWindow = false,
} = {}) {
  return JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: isError,
    result,
    session_id: "12345678-1234-1234-1234-123456789abc",
    duration_ms: 1234,
    duration_api_ms: 1200,
    total_cost_usd: 0.25,
    usage: {
      input_tokens: 2,
      ...(!omitOptionalUsage ? { cache_creation_input_tokens: 100, cache_read_input_tokens: 30 } : {}),
      output_tokens: 40,
    },
    modelUsage: {
      [model]: {
        inputTokens: 2,
        outputTokens: 40,
        cacheReadInputTokens: 30,
        cacheCreationInputTokens: 100,
        costUSD: 0.25,
        ...(!omitContextWindow ? { contextWindow: 1000000 } : {}),
      },
      ...(auxiliaryModel ? {
        [auxiliaryModel]: {
          inputTokens: 0,
          outputTokens: auxiliaryOutputTokens,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
          costUSD: 0,
          contextWindow: 200000,
        },
      } : {}),
    },
  });
}

// What a claude child prints when the dispatcher asked for bypassPermissions: an
// event stream. The start event reports the permission mode the child really ran
// in and carries account and path details the dispatcher must never keep; the last
// line is the same result object json mode prints.
const START_EVENT_SECRETS = { apiKeySource: "ANTHROPIC_API_KEY_FIXTURE", cwd: "C:\\Users\\testuser\\private-workdir", session_id: "fixture-session-secret", memory_paths: { auto: "C:\\Users\\testuser\\memory-secret" }, mcp_servers: [{ name: "fixture-mcp-secret", status: "connected" }], plugins: [{ name: "fixture-plugin-secret" }] };
function claudeStream(resultLine = claudeResult(), { permissionMode = "bypassPermissions", between = [], init = true } = {}) {
  const start = { type: "system", subtype: "init", ...START_EVENT_SECRETS, ...(permissionMode === null ? {} : { permissionMode }) };
  const events = [
    ...(init ? [JSON.stringify(start)] : []),
    JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "intermediate-only-token" }] } }),
    ...between,
    ...(resultLine === null ? [] : [resultLine]),
  ];
  return `${events.join("\n")}\n`;
}
function claudeStreamResult(options = {}) { return claudeStream(claudeResult(options)); }

function memoryWriter() {
  let value = "";
  return { stream: new Writable({ write(chunk, _encoding, callback) { value += chunk.toString(); callback(); } }), value: () => value };
}
function caseInsensitiveEnv(values) {
  return new Proxy(values, {
    get(target, property, receiver) {
      if (typeof property === "string") {
        const key = Object.keys(target).find((candidate) => candidate.toUpperCase() === property.toUpperCase());
        if (key !== undefined) return target[key];
      }
      return Reflect.get(target, property, receiver);
    },
  });
}
function fakeChild(onStart, { emitsSpawn = true } = {}) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => { queueMicrotask(() => child.emit("close", null, "SIGTERM")); return true; };
  onStart(child);
  if (emitsSpawn) queueMicrotask(() => child.emit("spawn"));
  return child;
}

async function withReceipt(path, action) {
  const previous = process.env.SECOND_OPINION_RECEIPT;
  process.env.SECOND_OPINION_RECEIPT = path;
  try { return await action(); }
  finally {
    if (previous === undefined) delete process.env.SECOND_OPINION_RECEIPT;
    else process.env.SECOND_OPINION_RECEIPT = previous;
  }
}

function receiptLines(path) { return readFileSync(path, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line)); }

test("review shell deny argv applies in both Claude modes and both skill branches", () => {
  for (const mode of ["plan", "review"]) for (const hostSkills of [undefined, "enabled"]) {
    const argv = buildVendorArgv({ vendor: "claude", operation: "text", mode, model: "opus", effort: "high", hostSkills });
    const rules = argv[argv.indexOf("--disallowed-tools") + 1].split(",");
    for (const tool of ["PowerShell", "Bash"]) {
      for (const command of ["git push", "git reset", "git clean", "git checkout", "git restore", "git switch", "git rm", "git commit", "git merge", "git rebase", "git branch -d", "git branch -D", "git stash", "git stash pop", "rm", "rmdir"]) {
        assert.ok(rules.some((rule) => rule === `${tool}(${command})` || rule === `${tool}(${command}*)` || rule === `${tool}(${command} *)`), `${tool}: ${command}`);
      }
      assert.ok(rules.includes(`${tool}(*; git push*)`));
      assert.ok(rules.includes(`${tool}(*;git push*)`));
      assert.ok(rules.includes(`${tool}(*| git push*)`));
      assert.ok(rules.includes(`${tool}(*|git push*)`));
      assert.ok(rules.includes(`${tool}(& git push*)`));
      assert.ok(rules.includes(`${tool}(&git push*)`));
    }
    assert.ok(rules.includes("PowerShell(Remove-Item*)"));
    assert.equal(rules.some((rule) => /git (?:diff|log|status|stash list)/.test(rule)), false);
    assert.equal(rules.some((rule) => rule.includes("git merge*")), false);
    const matches = (tool, command) => rules.some((rule) => {
      if (!rule.startsWith(`${tool}(`)) return false;
      const pattern = rule.slice(tool.length + 1, -1).split("*")
        .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*");
      return new RegExp(`^${pattern}$`, "i").test(command);
    });
    for (const tool of ["PowerShell", "Bash"]) {
      for (const read of ["git merge-base HEAD HEAD", "git merge-tree HEAD HEAD HEAD", "git commit-graph verify"]) {
        assert.equal(matches(tool, read), false, `${tool}: ${read}`);
      }
      for (const denied of ["git merge", "git merge --no-ff branch", "git merge; git status", "& git merge branch"]) {
        assert.equal(matches(tool, denied), true, `${tool}: ${denied}`);
      }
      // other spellings of stash push, stash save/branch and branch --delete.
      for (const denied of [
        "git stash -u", "git stash --include-untracked", "git stash -k", "git stash -a", "git stash -m wip",
        "git stash save wip", "git stash branch topic", "git branch --delete topic", "git branch --delete --force topic",
        "git status; git stash -u", "git log | git branch --delete topic", "& git stash save",
        // Intended cost of the single option prefix: stash help/version are denied as well.
        "git stash -h", "git stash --help", "git stash --version",
      ]) assert.equal(matches(tool, denied), true, `${tool}: ${denied}`);
      for (const read of [
        "git stash list", "git stash show -p", "git branch", "git branch -a", "git branch --list",
        "git branch -v", "git branch --show-current", "git status", "git diff HEAD", "node --test",
      ]) assert.equal(matches(tool, read), false, `${tool}: ${read}`);
    }
  }
  assert.equal(buildVendorArgv({ vendor: "claude", operation: "text", mode: "review", model: "opus", effort: "high", hostShell: "closed" }).includes("--disallowed-tools"), false);
});

test("plan/review worktree observation preserves modified bytes and keeps receipts bounded", async () => {
  const dir = makeTempDir("second-opinion-worktree-test-");
  const repo = join(dir, "repo");
  mkdirSync(repo);
  const git = (...args) => {
    const result = spawnSync("git", args, { cwd: repo, encoding: "utf8", shell: false });
    assert.equal(result.status, 0, result.stderr);
  };
  git("init", "-q");
  writeFileSync(join(repo, "file.txt"), "committed", "utf8");
  git("add", "file.txt");
  git("-c", "user.name=Test", "-c", "user.email=fixture@example.com", "commit", "-qm", "base");
  writeFileSync(join(repo, "file.txt"), "dirty before", "utf8");
  const briefPath = join(dir, "brief.txt");
  const out = join(dir, "out.txt");
  const raw = join(dir, "raw.jsonl");
  const portable = join(dir, "portable.jsonl");
  const log = join(isolatedHome, ".second-opinion", "worktree-preservations.jsonl");
  rmSync(log, { force: true });
  writeFileSync(briefPath, "fixture", "utf8");
  const options = { vendor: "codex", operation: "text", mode: "review", brief: briefPath, cwd: repo, out, model: "fixture", effort: "high", timeout: 5 };
  const fakeSpawn = () => fakeChild((child) => {
    child.stdin.on("end", () => {
      writeFileSync(join(repo, "file.txt"), "after", "utf8");
      writeFileSync(join(repo, "new.txt"), "new", "utf8");
      child.stdout.end("review result");
      queueMicrotask(() => child.emit("close", 0, null));
    });
    child.stdin.resume();
  });
  const code = await run(options, { spawn: fakeSpawn, env: { SECOND_OPINION_RECEIPT: raw, SECOND_OPINION_PORTABLE_RECEIPT: portable }, stderr: new PassThrough() });
  assert.equal(code, 5);
  const observation = receiptLines(raw)[0].worktreeObservation;
  const beforePath = observation.paths.find((row) => row.path === "file.txt").beforePath;
  try {
    assert.equal(observation.status, "changed");
    assert.deepEqual(observation.paths.map((row) => row.path).sort(), ["file.txt", "new.txt"]);
    assert.equal(readFileSync(beforePath, "utf8"), "dirty before");
    assert.deepEqual(receiptLines(portable)[0].worktreeObservation, { status: "changed", pathCount: 2 });
    assert.equal(JSON.stringify(receiptLines(portable)[0]).includes("file.txt"), false);
    assert.equal(readFileSync(join(repo, "file.txt"), "utf8"), "after");
  } finally {
    rmSync(dirname(beforePath), { recursive: true, force: true });
    rmSync(log, { force: true });
  }
});

test("Claude plan/review writes caller-selected portable receipts with bounded deny posture", async () => {
  const dir = makeTempDir("second-opinion-claude-portable-");
  const repo = join(dir, "repo");
  mkdirSync(repo);
  assert.equal(spawnSync("git", ["init", "-q"], { cwd: repo }).status, 0);
  const briefPath = join(dir, "brief.txt");
  writeFileSync(briefPath, "fixture");
  for (const mode of ["plan", "review"]) for (const hostSkills of [undefined, "enabled"]) {
    const label = `${mode}-${hostSkills ?? "default"}`;
    const raw = join(dir, `${label}.raw.jsonl`);
    const portable = join(dir, `${label}.portable.jsonl`);
    const code = await run({ vendor: "claude", operation: "text", mode, hostSkills, brief: briefPath, cwd: repo,
      out: join(dir, `${label}.out`), err: join(dir, `${label}.err`), model: "opus", effort: "high", timeout: 5 }, {
      spawn: () => fakeChild((child) => {
        child.stdin.on("end", () => {
          writeFileSync(join(repo, `${label}.txt`), "changed");
          child.stdout.end(claudeStreamResult());
          child.stderr.end();
          queueMicrotask(() => child.emit("close", 0, null));
        });
        child.stdin.resume();
      }),
      env: { SECOND_OPINION_RECEIPT: raw, SECOND_OPINION_PORTABLE_RECEIPT: portable }, stderr: memoryWriter().stream,
    });
    assert.equal(code, 5);
    assert.equal(receiptLines(raw)[0].worktreeObservation.status, "changed");
    const [row] = receiptLines(portable);
    assert.deepEqual(row.worktreeObservation, { status: "changed", pathCount: 1 });
    assert.ok(row.hostIsolation.argv.includes("bundled:reviewer-shell-deny-rules"));
    assert.equal(row.hostIsolation.argv.some((entry) => entry.length > 512), false);
  }
});

test("repository-local out and err are excluded while a child change still counts", async () => {
  const dir = makeTempDir("second-opinion-self-output-");
  const repo = join(dir, "repo");
  mkdirSync(join(repo, ".handoff"), { recursive: true });
  assert.equal(spawnSync("git", ["init", "-q"], { cwd: repo }).status, 0);
  const briefPath = join(dir, "brief.txt");
  const raw = join(dir, "raw.jsonl");
  writeFileSync(briefPath, "fixture");
  const options = { vendor: "codex", operation: "text", mode: "review", brief: briefPath, cwd: repo,
    out: join(repo, ".handoff", "review.out"), err: join(repo, ".handoff", "review.err"), model: "fixture", effort: "high", timeout: 5 };
  const invoke = (change) => run(options, {
    spawn: () => fakeChild((child) => {
      child.stdin.on("end", () => {
        if (change) writeFileSync(join(repo, "real-change.txt"), "changed");
        child.stdout.end("review result");
        child.stderr.end("trace");
        queueMicrotask(() => child.emit("close", 0, null));
      });
      child.stdin.resume();
    }), env: { SECOND_OPINION_RECEIPT: raw }, stderr: memoryWriter().stream,
  });
  assert.equal(await invoke(false), 0);
  assert.equal(receiptLines(raw).at(-1).worktreeObservation.status, "unchanged");
  assert.equal(await invoke(false), 0);
  assert.equal(receiptLines(raw).at(-1).worktreeObservation.status, "unchanged");
  assert.equal(await invoke(true), 5);
  assert.deepEqual(receiptLines(raw).at(-1).worktreeObservation.paths.map((row) => row.path), ["real-change.txt"]);
  if (process.platform === "win32") {
    options.out = join(repo, ".HANDOFF", "alias.out");
    options.err = join(repo, ".HANDOFF", "alias.err");
    assert.equal(await invoke(false), 0);
    assert.equal(receiptLines(raw).at(-1).worktreeObservation.status, "unchanged");
  }
});

test("clean committed CRLF contents are rebuilt on change or deletion; nested Git contents stay outside observation", async () => {
  const dir = makeTempDir("second-opinion-crlf-nested-");
  const repo = join(dir, "repo");
  mkdirSync(repo);
  const git = (...args) => { const result = spawnSync("git", args, { cwd: repo, encoding: "utf8" }); assert.equal(result.status, 0, result.stderr); };
  git("init", "-q");
  git("config", "core.autocrlf", "true");
  const original = Buffer.from("one\r\ntwo\r\n");
  writeFileSync(join(repo, "file.txt"), original);
  git("add", "file.txt");
  git("-c", "user.name=Test", "-c", "user.email=fixture@example.com", "commit", "-qm", "base");
  const nested = join(repo, "vendorlib");
  mkdirSync(nested);
  assert.equal(spawnSync("git", ["init", "-q"], { cwd: nested }).status, 0);
  writeFileSync(join(nested, "nested.txt"), "nested before");
  writeFileSync(join(nested, ".gitignore"), "build/\n");
  mkdirSync(join(nested, "build"));
  const briefPath = join(dir, "brief.txt");
  const raw = join(dir, "raw.jsonl");
  writeFileSync(briefPath, "fixture");
  const options = { vendor: "codex", operation: "text", mode: "review", brief: briefPath, cwd: repo,
    out: join(dir, "out.txt"), model: "fixture", effort: "high", timeout: 5 };
  const invoke = (change) => {
    const oldSnapshots = new Set(readdirSync(tmpdir()).filter((name) => name.startsWith("second-opinion-worktree-")));
    return run(options, {
    spawn: () => fakeChild((child) => {
      child.stdin.on("end", () => {
        if (change === "tracked") {
          const fresh = readdirSync(tmpdir()).filter((name) => name.startsWith("second-opinion-worktree-") && !oldSnapshots.has(name));
          assert.equal(fresh.length, 1);
          assert.deepEqual(readdirSync(join(tmpdir(), fresh[0])), [], "clean committed file was copied before the child");
        }
        if (change === "tracked") writeFileSync(join(repo, "file.txt"), "after\r\n");
        if (change === "deleted") rmSync(join(repo, "file.txt"));
        if (change === "nested") writeFileSync(join(nested, "nested.txt"), "nested after");
        if (change === "ignored-nested") writeFileSync(join(nested, "build", "out.o"), "new");
        child.stdout.end("review result");
        queueMicrotask(() => child.emit("close", 0, null));
      });
      child.stdin.resume();
    }), env: { SECOND_OPINION_RECEIPT: raw }, stderr: memoryWriter().stream,
  });
  };
  assert.equal(await invoke(null), 0);
  assert.equal(receiptLines(raw).at(-1).worktreeObservation.status, "unchanged");
  assert.equal(await invoke("tracked"), 5);
  const beforePath = receiptLines(raw).at(-1).worktreeObservation.paths.find((row) => row.path === "file.txt").beforePath;
  try { assert.deepEqual(readFileSync(beforePath), original); }
  finally { rmSync(dirname(beforePath), { recursive: true, force: true }); }
  writeFileSync(join(repo, "file.txt"), original);
  assert.equal(await invoke("nested"), 0);
  assert.equal(receiptLines(raw).at(-1).worktreeObservation.status, "unchanged");
  assert.equal(await invoke("ignored-nested"), 0);
  assert.equal(receiptLines(raw).at(-1).worktreeObservation.status, "unchanged");
  assert.equal(await invoke("deleted"), 5);
  const deleted = receiptLines(raw).at(-1).worktreeObservation.paths.find((row) => row.path === "file.txt");
  assert.deepEqual(deleted.kinds, ["deleted"]);
  try { assert.deepEqual(readFileSync(deleted.beforePath), original); }
  finally { rmSync(dirname(deleted.beforePath), { recursive: true, force: true }); }
});

test("submodule interior changes do not count or create a before-copy", async () => {
  const dir = makeTempDir("second-opinion-submodule-");
  const repo = join(dir, "repo");
  const source = join(dir, "source");
  mkdirSync(repo);
  mkdirSync(source);
  const gitAt = (cwd, ...args) => {
    const result = spawnSync("git", args, { cwd, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  gitAt(source, "init", "-q");
  writeFileSync(join(source, "file.txt"), "before");
  gitAt(source, "add", ".");
  gitAt(source, "-c", "user.name=Test", "-c", "user.email=fixture@example.com", "commit", "-qm", "base");
  gitAt(repo, "init", "-q");
  gitAt(repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", source, "modules/lib");
  gitAt(repo, "-c", "user.name=Test", "-c", "user.email=fixture@example.com", "commit", "-qam", "base");
  const brief = join(dir, "brief.txt"), raw = join(dir, "raw.jsonl");
  writeFileSync(brief, "fixture");
  const code = await run({ vendor: "codex", operation: "text", mode: "review", brief, cwd: repo,
    out: join(dir, "out.txt"), model: "fixture", effort: "high", timeout: 5 }, {
    spawn: () => fakeChild((child) => {
      child.stdin.on("end", () => {
        writeFileSync(join(repo, "modules", "lib", "file.txt"), "after");
        child.stdout.end("review result");
        queueMicrotask(() => child.emit("close", 0, null));
      });
      child.stdin.resume();
    }), env: { SECOND_OPINION_RECEIPT: raw }, stderr: memoryWriter().stream,
  });
  assert.equal(code, 0);
  assert.equal(receiptLines(raw)[0].worktreeObservation.status, "unchanged");
});

test("clean LF hashes separate content changes from HEAD and staging under autocrlf", async () => {
  const dir = makeTempDir("second-opinion-lf-head-");
  const repo = join(dir, "repo");
  mkdirSync(repo);
  const git = (...args) => {
    const result = spawnSync("git", args, { cwd: repo, encoding: "buffer" });
    assert.equal(result.status, 0, result.stderr?.toString());
    return result.stdout;
  };
  git("init", "-q");
  git("config", "core.autocrlf", "true");
  const original = Buffer.from("one\ntwo\n");
  writeFileSync(join(repo, "file.txt"), original);
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=fixture@example.com", "commit", "-qm", "base");
  const base = git("rev-parse", "HEAD").toString().trim();
  git("-c", "user.name=Test", "-c", "user.email=fixture@example.com", "commit", "--allow-empty", "-qm", "next");
  const beforeCommit = git("rev-parse", "HEAD").toString().trim();
  const reconstruction = git("cat-file", "--filters", "--path=file.txt", `${base}:file.txt`);
  assert.notDeepEqual(reconstruction, original, "fixture must distinguish LF bytes from Git reconstruction");
  const brief = join(dir, "brief.txt"), raw = join(dir, "raw.jsonl");
  writeFileSync(brief, "fixture");
  const invoke = (change) => run({ vendor: "codex", operation: "text", mode: "review", brief, cwd: repo,
    out: join(dir, "out"), model: "fixture", effort: "high", timeout: 5 }, {
    spawn: () => fakeChild((child) => {
      child.stdin.on("end", () => {
        change();
        child.stdout.end("review result");
        queueMicrotask(() => child.emit("close", 0, null));
      });
      child.stdin.resume();
    }), env: { SECOND_OPINION_RECEIPT: raw }, stderr: memoryWriter().stream,
  });
  assert.equal(await invoke(() => git("reset", "--soft", base)), 5);
  const headOnly = receiptLines(raw).at(-1).worktreeObservation;
  assert.deepEqual(headOnly.paths, []);
  assert.deepEqual(headOnly.head, { before: beforeCommit, after: base });
  assert.deepEqual(readFileSync(join(repo, "file.txt")), original);
  for (const change of [() => writeFileSync(join(repo, "file.txt"), "after\n"), () => rmSync(join(repo, "file.txt"))]) {
    writeFileSync(join(repo, "file.txt"), original);
    assert.equal(await invoke(change), 5);
    const row = receiptLines(raw).at(-1).worktreeObservation.paths.find((row) => row.path === "file.txt");
    assert.ok(row.kinds.includes(existsSync(join(repo, "file.txt")) ? "modified" : "deleted"));
    try { assert.deepEqual(readFileSync(row.beforePath), reconstruction); }
    finally { rmSync(dirname(row.beforePath), { recursive: true, force: true }); }
  }
  writeFileSync(join(repo, "file.txt"), original);
  assert.equal(await invoke(() => writeFileSync(join(repo, "file.txt"), reconstruction)), 5);
  const eol = receiptLines(raw).at(-1).worktreeObservation.paths[0];
  assert.deepEqual(eol.kinds, ["modified"], "byte changes count even if Git normalizes them away");
  rmSync(dirname(eol.beforePath), { recursive: true, force: true });
});

test("repository-local receipt sinks are excluded before creation and after append via env or config", async () => {
  for (const configured of [false, true]) {
    const dir = makeTempDir("second-opinion-receipt-exclusion-");
    const repo = join(dir, "repo");
    mkdirSync(repo);
    assert.equal(spawnSync("git", ["init", "-q"], { cwd: repo }).status, 0);
    const raw = join(repo, "raw.jsonl"), portable = join(repo, "portable.jsonl");
    const brief = join(dir, "brief.txt"), config = join(dir, "config.json");
    writeFileSync(brief, "fixture");
    writeFileSync(config, JSON.stringify({ receipt: raw, portableReceipt: portable }));
    const invoke = (change) => run({ vendor: "codex", operation: "text", mode: "review", brief, cwd: repo,
      out: join(repo, "review.out"), err: join(repo, "review.err"), model: "fixture", effort: "high", timeout: 5 }, {
      spawn: () => fakeChild((child) => {
        child.stdin.on("end", () => {
          if (change) writeFileSync(join(repo, "real.txt"), "changed");
          // Exercise a receipt write inside the observed interval, not only finish-time appends.
          writeFileSync(portable, "", { flag: "a" });
          child.stdout.end("review result");
          child.stderr.end("trace");
          queueMicrotask(() => child.emit("close", 0, null));
        });
        child.stdin.resume();
      }), env: configured ? {} : { SECOND_OPINION_RECEIPT: raw, SECOND_OPINION_PORTABLE_RECEIPT: portable },
      receiptConfigPath: config, stderr: memoryWriter().stream,
    });
    for (let count = 0; count < 2; count += 1) {
      assert.equal(await invoke(false), 0);
      assert.deepEqual(receiptLines(raw).at(-1).worktreeObservation, { status: "unchanged" });
      assert.deepEqual(receiptLines(portable).at(-1).worktreeObservation, { status: "unchanged" });
    }
    assert.equal(await invoke(true), 5);
    assert.deepEqual(receiptLines(raw).at(-1).worktreeObservation.paths.map((row) => row.path), ["real.txt"]);
    assert.deepEqual(receiptLines(portable).at(-1).worktreeObservation, { status: "changed", pathCount: 1 });
  }
});

test("receipt exclusion follows junction and hardlink identities without hiding distinct files", async () => {
  const dir = makeTempDir("second-opinion-sink-identity-");
  const repo = join(dir, "repo"), alias = join(dir, "alias");
  mkdirSync(repo);
  assert.equal(spawnSync("git", ["init", "-q"], { cwd: repo }).status, 0);
  symlinkSync(repo, alias, process.platform === "win32" ? "junction" : "dir");
  const portable = join(alias, "portable.jsonl"), raw = join(dir, "raw.jsonl"), brief = join(dir, "brief.txt");
  writeFileSync(brief, "fixture");
  const invoke = (change) => run({ vendor: "codex", operation: "text", mode: "review", brief, cwd: repo,
    out: join(dir, "out"), model: "fixture", effort: "high", timeout: 5 }, {
    spawn: () => fakeChild((child) => {
      child.stdin.on("end", () => {
        writeFileSync(portable, "{}\n", { flag: "a" });
        if (change) writeFileSync(join(repo, "different.txt"), "real change");
        child.stdout.end("review result");
        queueMicrotask(() => child.emit("close", 0, null));
      });
      child.stdin.resume();
    }), env: { SECOND_OPINION_RECEIPT: raw, SECOND_OPINION_PORTABLE_RECEIPT: portable }, stderr: memoryWriter().stream,
  });
  assert.equal(await invoke(false), 0, "not-yet-created sink through directory alias");
  const direct = join(repo, "portable.jsonl");
  assert.equal(statSync(portable).ino, statSync(direct).ino);
  assert.equal(statSync(portable).dev, statSync(direct).dev);
  linkSync(direct, join(repo, "linked.jsonl"));
  assert.equal(await invoke(false), 0, "existing hardlink spelling is the same sink resource");
  assert.equal(await invoke(true), 5, "distinct file identity must still count");
  assert.deepEqual(receiptLines(raw).at(-1).worktreeObservation.paths.map((row) => row.path), ["different.txt"]);
  assert.deepEqual(receiptLines(portable).at(-1).worktreeObservation, { status: "changed", pathCount: 1 });
});

test("every unmerged index stage and stage removal counts without inventing content changes", async () => {
  const dir = makeTempDir("second-opinion-index-stages-");
  const repo = join(dir, "repo");
  mkdirSync(repo);
  const git = (args, input) => {
    const result = spawnSync("git", args, { cwd: repo, input, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git(["init", "-q"]);
  git(["config", "core.autocrlf", "false"]);
  writeFileSync(join(repo, "file.txt"), "worktree\n");
  git(["add", "."]);
  git(["-c", "user.name=Test", "-c", "user.email=fixture@example.com", "commit", "-qm", "base"]);
  const blobs = ["base\n", "ours\n", "theirs\n", "replacement\n"].map((text) => git(["hash-object", "-w", "--stdin"], text));
  const reset = () => git(["update-index", "--index-info"], `0 ${"0".repeat(40)}\tfile.txt\n` + blobs.slice(0, 3).map((blob, i) => `100644 ${blob} ${i + 1}\tfile.txt\n`).join(""));
  const brief = join(dir, "brief.txt"), raw = join(dir, "raw.jsonl");
  writeFileSync(brief, "fixture");
  for (const stage of [1, 2, 3, "remove"]) {
    reset();
    const code = await run({ vendor: "codex", operation: "text", mode: "review", brief, cwd: repo,
      out: join(dir, "out"), model: "fixture", effort: "high", timeout: 5 }, {
      spawn: () => fakeChild((child) => {
        child.stdin.on("end", () => {
          if (stage === "remove") git(["update-index", "--index-info"], `0 ${"0".repeat(40)}\tfile.txt\n100644 ${blobs[0]} 1\tfile.txt\n100644 ${blobs[2]} 3\tfile.txt\n`);
          else git(["update-index", "--index-info"], `100644 ${blobs[3]} ${stage}\tfile.txt\n`);
          child.stdout.end("review result");
          queueMicrotask(() => child.emit("close", 0, null));
        });
        child.stdin.resume();
      }), env: { SECOND_OPINION_RECEIPT: raw }, stderr: memoryWriter().stream,
    });
    assert.equal(code, 5, String(stage));
    assert.deepEqual(receiptLines(raw).at(-1).worktreeObservation.paths, [{ path: "file.txt", kinds: ["staged"] }]);
    assert.equal(readFileSync(join(repo, "file.txt"), "utf8"), "worktree\n");
  }
});

test("a HEAD switch preserves Git reconstruction from the initial committed blob", async () => {
  const dir = makeTempDir("second-opinion-head-crlf-");
  const repo = join(dir, "repo");
  mkdirSync(repo);
  const git = (...args) => {
    const result = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git("init", "-q");
  git("config", "core.autocrlf", "true");
  const original = Buffer.from("initial\r\n");
  writeFileSync(join(repo, "file.txt"), original);
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=fixture@example.com", "commit", "-qm", "base");
  const baseBranch = git("branch", "--show-current");
  git("switch", "-qc", "other");
  writeFileSync(join(repo, "file.txt"), "other\r\n");
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=fixture@example.com", "commit", "-qm", "other");
  git("switch", "-q", baseBranch);
  const brief = join(dir, "brief.txt"), raw = join(dir, "raw.jsonl");
  writeFileSync(brief, "fixture");
  const code = await run({ vendor: "codex", operation: "text", mode: "review", brief, cwd: repo,
    out: join(dir, "out.txt"), model: "fixture", effort: "high", timeout: 5 }, {
    spawn: () => fakeChild((child) => {
      child.stdin.on("end", () => {
        git("switch", "-q", "other");
        child.stdout.end("review result");
        queueMicrotask(() => child.emit("close", 0, null));
      });
      child.stdin.resume();
    }), env: { SECOND_OPINION_RECEIPT: raw }, stderr: memoryWriter().stream,
  });
  assert.equal(code, 5);
  const observation = receiptLines(raw)[0].worktreeObservation;
  assert.equal(observation.status, "changed");
  assert.ok(observation.head);
  assert.ok(observation.branch);
  const beforePath = observation.paths.find((row) => row.path === "file.txt").beforePath;
  try { assert.deepEqual(readFileSync(beforePath), original); }
  finally { rmSync(dirname(beforePath), { recursive: true, force: true }); }
});

test("output-open failure does not invent an observation in default or non-Git calls", async () => {
  const dir = makeTempDir("second-opinion-output-open-");
  const repo = join(dir, "repo");
  mkdirSync(repo);
  assert.equal(spawnSync("git", ["init", "-q"], { cwd: repo }).status, 0);
  const briefPath = join(dir, "brief.txt");
  writeFileSync(briefPath, "fixture");
  for (const [mode, cwd] of [[undefined, repo], ["review", dir]]) {
    const raw = join(dir, `raw-${mode ?? "default"}.jsonl`);
    const code = await run({ vendor: "codex", operation: "text", mode, brief: briefPath, cwd,
      out: dir, model: "fixture", effort: "high", timeout: 5 }, {
      spawn: () => { throw new Error("must not spawn"); },
      env: { SECOND_OPINION_RECEIPT: raw }, stderr: memoryWriter().stream,
    });
    assert.equal(code, 3);
    const row = receiptLines(raw)[0];
    if (mode === undefined) assert.equal(Object.hasOwn(row, "worktreeObservation"), false);
    else assert.deepEqual(row.worktreeObservation, { status: "unavailable" });
  }
});

test("branch-only change names the branch in stderr", async () => {
  const dir = makeTempDir("second-opinion-branch-warning-");
  const repo = join(dir, "repo");
  mkdirSync(repo);
  const git = (...args) => { const result = spawnSync("git", args, { cwd: repo, encoding: "utf8" }); assert.equal(result.status, 0, result.stderr); };
  git("init", "-q");
  writeFileSync(join(repo, "file.txt"), "same");
  git("add", "file.txt");
  git("-c", "user.name=Test", "-c", "user.email=fixture@example.com", "commit", "-qm", "base");
  const briefPath = join(dir, "brief.txt");
  writeFileSync(briefPath, "fixture");
  const stderr = memoryWriter();
  const code = await run({ vendor: "codex", operation: "text", mode: "review", brief: briefPath, cwd: repo,
    out: join(dir, "out"), model: "fixture", effort: "high", timeout: 5 }, {
    spawn: () => fakeChild((child) => {
      child.stdin.on("end", () => {
        git("switch", "-q", "-c", "review-branch");
        child.stdout.end("review result");
        queueMicrotask(() => child.emit("close", 0, null));
      });
      child.stdin.resume();
    }), env: {}, stderr: stderr.stream,
  });
  assert.equal(code, 5);
  assert.match(stderr.value(), /0 path\(s\), branch changed/);
});

test("preservation-log failure keeps changed paths and exit 5", async () => {
  const dir = makeTempDir("second-opinion-log-failure-");
  const repo = join(dir, "repo");
  mkdirSync(repo);
  const git = (...args) => { const result = spawnSync("git", args, { cwd: repo, encoding: "utf8" }); assert.equal(result.status, 0, result.stderr); };
  git("init", "-q");
  writeFileSync(join(repo, "file.txt"), "before");
  git("add", "file.txt");
  git("-c", "user.name=Test", "-c", "user.email=fixture@example.com", "commit", "-qm", "base");
  const log = join(isolatedHome, ".second-opinion", "worktree-preservations.jsonl");
  rmSync(log, { force: true });
  mkdirSync(log);
  const briefPath = join(dir, "brief.txt");
  const raw = join(dir, "raw.jsonl");
  writeFileSync(briefPath, "fixture");
  const stderr = memoryWriter();
  try {
    const code = await run({ vendor: "codex", operation: "text", mode: "review", brief: briefPath, cwd: repo,
      out: join(dir, "out"), model: "fixture", effort: "high", timeout: 5 }, {
      spawn: () => fakeChild((child) => {
        child.stdin.on("end", () => {
          writeFileSync(join(repo, "file.txt"), "after");
          child.stdout.end("review result");
          queueMicrotask(() => child.emit("close", 0, null));
        });
        child.stdin.resume();
      }), env: { SECOND_OPINION_RECEIPT: raw }, stderr: stderr.stream,
    });
    assert.equal(code, 5);
    const observation = receiptLines(raw)[0].worktreeObservation;
    assert.equal(observation.status, "changed");
    assert.deepEqual(observation.paths[0].kinds, ["modified"]);
    assert.ok(observation.paths[0].beforePath);
    assert.ok(observation.preservationLogError);
    assert.match(stderr.value(), /preservation log failed/);
    rmSync(dirname(observation.paths[0].beforePath), { recursive: true, force: true });
  } finally { rmSync(log, { recursive: true, force: true }); }
});

test("failed worktree observation retains snapshots and logs their location", async () => {
  const dir = makeTempDir("second-opinion-worktree-failure-");
  const repo = join(dir, "repo");
  mkdirSync(repo);
  const git = (...args) => {
    const result = spawnSync("git", args, { cwd: repo, encoding: "utf8", shell: false });
    assert.equal(result.status, 0, result.stderr);
  };
  git("init", "-q");
  writeFileSync(join(repo, "file.txt"), "committed", "utf8");
  git("add", "file.txt");
  git("-c", "user.name=Test", "-c", "user.email=fixture@example.com", "commit", "-qm", "base");
  writeFileSync(join(repo, "file.txt"), "dirty before", "utf8");
  const briefPath = join(dir, "brief.txt");
  const raw = join(dir, "raw.jsonl");
  const log = join(isolatedHome, ".second-opinion", "worktree-preservations.jsonl");
  rmSync(log, { force: true });
  writeFileSync(briefPath, "fixture", "utf8");
  const code = await run({ vendor: "codex", operation: "text", mode: "review", brief: briefPath, cwd: repo, model: "fixture", effort: "high", timeout: 5 }, {
    spawn: () => fakeChild((child) => {
      child.stdin.on("end", () => {
        rmSync(join(repo, ".git"), { recursive: true, force: true });
        child.stdout.end("review result");
        queueMicrotask(() => child.emit("close", 0, null));
      });
      child.stdin.resume();
    }),
    env: { SECOND_OPINION_RECEIPT: raw }, stderr: new PassThrough(),
  });
  assert.equal(code, 6);
  const observation = receiptLines(raw)[0].worktreeObservation;
  assert.equal(observation.status, "failed");
  assert.ok(observation.preservationRoot);
  try {
    assert.equal(readFileSync(join(observation.preservationRoot, readdirSync(observation.preservationRoot)[0]), "utf8"), "dirty before");
    const [entry] = receiptLines(log);
    assert.equal(entry.status, "failed");
    assert.deepEqual(entry.snapshots, [observation.preservationRoot]);
  } finally {
    rmSync(observation.preservationRoot, { recursive: true, force: true });
    rmSync(log, { force: true });
  }
});

test("direct Claude run requires model, effort, and evidence paths before spawn", async () => {
  const complete = {
    ...CLAUDE_FIXTURE,
    brief,
    cwd: root,
    out: join(root, "direct-claude.out"),
    err: join(root, "direct-claude.err"),
    timeout: 2,
    dryRun: false,
  };
  for (const missing of ["model", "effort", "out", "err"]) {
    let spawned = false;
    const stderr = memoryWriter();
    const options = { ...complete };
    delete options[missing];
    const code = await run(options, {
      spawn: () => { spawned = true; throw new Error("must not spawn"); },
      stderr: stderr.stream,
      env: {},
    });
    assert.equal(code, 2, missing);
    assert.equal(spawned, false, missing);
    assert.match(stderr.value(), /requires model, effort, out, and err/, missing);
  }
});

test("Claude host signal does not change broker execution or receipt", async () => {
  const receipt = join(root, "claude-host-signal.jsonl");
  const out = join(root, "claude-host-signal.out");
  const err = join(root, "claude-host-signal.err");
  let spawned = false;
  let childEnv;
  const spawnFake = (_executable, _argv, spawnOptions) => {
    spawned = true;
    childEnv = spawnOptions.env;
    return fakeChild((child) => {
      child.stdin.on("end", () => {
        child.stdout.end(claudeStreamResult({ auxiliaryModel: "claude-haiku-4-5" }));
        child.stderr.end();
        queueMicrotask(() => child.emit("close", 0, null));
      });
      child.stdin.resume();
    });
  };
  const fixture = {
    ...CLAUDE_FIXTURE,
    brief,
    cwd: root,
    out,
    err,
    timeout: 2,
    dryRun: false,
  };
  const code = await run(fixture, {
    spawn: spawnFake,
    stderr: memoryWriter().stream,
    env: { SECOND_OPINION_RECEIPT: receipt, CLAUDECODE: "1" },
  });
  assert.equal(code, 0);
  assert.equal(spawned, true);
  assert.equal(Object.keys(childEnv).some((key) => key.toUpperCase() === "CLAUDECODE"), false);
  assert.equal(Object.keys(childEnv).some((key) => key.toUpperCase() === "SECOND_OPINION_RECEIPT"), false);
  const [row] = receiptLines(receipt);
  assert.equal(row.vendor, "claude");
  assert.equal(row.invoked, true);
  assert.equal(row.exit, 0);
});

test("Claude result binds the observed model and usage into the existing receipt", async () => {
  const receipt = join(root, "claude-valid.jsonl");
  const out = join(root, "claude-valid.out");
  const err = join(root, "claude-valid.err");
  const spawnFake = () => fakeChild((child) => {
    child.stdin.on("end", () => {
      child.stdout.end(claudeStreamResult({ auxiliaryModel: "claude-haiku-4-5" }));
      child.stderr.end();
      queueMicrotask(() => child.emit("close", 0, null));
    });
    child.stdin.resume();
  });
  let code;
  await withReceipt(receipt, async () => {
    code = await run({ ...CLAUDE_FIXTURE, brief, cwd: root, out, err, expectOutputs: ["NONE"], timeout: 2, dryRun: false }, {
      spawn: spawnFake, stderr: memoryWriter().stream, env: { SECOND_OPINION_RECEIPT: receipt },
    });
  });
  assert.equal(code, 0);
  const [row] = receiptLines(receipt);
  assert.equal(row.exit, 0);
  assert.equal(row.outputCheckStatus, "matched");
  assert.equal(row.vendorUsageStatus, "ok");
  assert.deepEqual(row.vendorUsage, {
    source: "claude-result-json",
    actualModels: ["claude-opus-4-8", "claude-haiku-4-5"],
    inputTokens: 2,
    cacheCreationInputTokens: 100,
    cacheReadInputTokens: 30,
    outputTokens: 40,
    totalCostUsd: 0.25,
    contextWindow: 1000000,
  });
});

test("Claude model binding accepts a lower-output safe-mode classifier but rejects an unexpected dominant model", async () => {
  const validReceipt = join(root, "claude-safe-mode-classifier-valid.jsonl");
  const invalidReceipt = join(root, "claude-safe-mode-classifier-invalid.jsonl");
  const validOut = join(root, "claude-safe-mode-classifier-valid.out");
  const invalidOut = join(root, "claude-safe-mode-classifier-invalid.out");
  const validErr = join(root, "claude-safe-mode-classifier-valid.err");
  const invalidErr = join(root, "claude-safe-mode-classifier-invalid.err");
  const spawnResult = (result) => () => fakeChild((child) => {
    child.stdin.on("end", () => {
      child.stdout.end(result);
      child.stderr.end();
      queueMicrotask(() => child.emit("close", 0, null));
    });
    child.stdin.resume();
  });
  const base = {
    vendor: "claude", operation: "text", brief, cwd: root, model: "opus", effort: "high",
    timeout: 2, killGraceMs: 10, reapGraceMs: 10,
  };
  const valid = await run({ ...base, out: validOut, err: validErr }, {
    spawn: spawnResult(claudeStreamResult({ auxiliaryModel: "claude-haiku-4-5", auxiliaryOutputTokens: 18 })),
    stderr: memoryWriter().stream,
    env: { SECOND_OPINION_RECEIPT: validReceipt },
  });
  assert.equal(valid, 0);
  assert.equal(receiptLines(validReceipt).at(-1).vendorUsageStatus, "ok");

  const invalid = await run({ ...base, out: invalidOut, err: invalidErr }, {
    spawn: spawnResult(claudeStreamResult({
      model: "claude-opus-4-8",
      auxiliaryModel: "claude-haiku-4-5",
      auxiliaryOutputTokens: 80,
    })),
    stderr: memoryWriter().stream,
    env: { SECOND_OPINION_RECEIPT: invalidReceipt },
  });
  assert.equal(invalid, 4);
  assert.equal(receiptLines(invalidReceipt).at(-1).vendorUsageStatus, "model-mismatch");
});

test("Claude model binding accepts future aliases without a hardcoded family list", async () => {
  const receipt = join(root, "claude-fable-alias.jsonl");
  const out = join(root, "claude-fable-alias.out");
  const err = join(root, "claude-fable-alias.err");
  const spawnFake = () => fakeChild((child) => {
    child.stdin.on("end", () => {
      child.stdout.end(claudeStreamResult({ model: "claude-fable-5" }));
      child.stderr.end();
      queueMicrotask(() => child.emit("close", 0, null));
    });
    child.stdin.resume();
  });
  const status = await run({
    vendor: "claude", operation: "text", brief, cwd: root, model: "fable", effort: "high",
    out, err, timeout: 2, killGraceMs: 10, reapGraceMs: 10,
  }, {
    spawn: spawnFake,
    stderr: memoryWriter().stream,
    env: { SECOND_OPINION_RECEIPT: receipt },
  });
  assert.equal(status, 0);
  assert.equal(receiptLines(receipt).at(-1).vendorUsageStatus, "ok");
});

test("Claude canonical model binding accepts a provider date suffix", async () => {
  const receipt = join(root, "claude-canonical-date-suffix.jsonl");
  const out = join(root, "claude-canonical-date-suffix.out");
  const err = join(root, "claude-canonical-date-suffix.err");
  const spawnFake = () => fakeChild((child) => {
    child.stdin.on("end", () => {
      child.stdout.end(claudeStreamResult({ model: "claude-opus-4-8-20260401" }));
      child.stderr.end();
      queueMicrotask(() => child.emit("close", 0, null));
    });
    child.stdin.resume();
  });
  const status = await run({
    vendor: "claude", operation: "text", brief, cwd: root, model: "claude-opus-4-8", effort: "high",
    out, err, timeout: 2, killGraceMs: 10, reapGraceMs: 10,
  }, {
    spawn: spawnFake,
    stderr: memoryWriter().stream,
    env: { SECOND_OPINION_RECEIPT: receipt },
  });
  assert.equal(status, 0);
  assert.equal(receiptLines(receipt).at(-1).vendorUsageStatus, "ok");
});

test("Claude receipt tolerates absent optional cache and context fields without weakening model binding", async () => {
  const receipt = join(root, "claude-optional-usage.jsonl");
  const out = join(root, "claude-optional-usage.out");
  const err = join(root, "claude-optional-usage.err");
  const spawnFake = () => fakeChild((child) => {
    child.stdin.on("end", () => {
      child.stdout.end(claudeStreamResult({
        model: "\u001b[1mclaude-opus-4-8[0m]",
        omitOptionalUsage: true,
        omitContextWindow: true,
      }));
      child.stderr.end();
      queueMicrotask(() => child.emit("close", 0, null));
    });
    child.stdin.resume();
  });
  let code;
  await withReceipt(receipt, async () => {
    code = await run({ ...CLAUDE_FIXTURE, brief, cwd: root, out, err, timeout: 2, dryRun: false }, {
      spawn: spawnFake, stderr: memoryWriter().stream, env: { SECOND_OPINION_RECEIPT: receipt },
    });
  });
  assert.equal(code, 0);
  const [row] = receiptLines(receipt);
  assert.deepEqual(row.vendorUsage.actualModels, ["claude-opus-4-8"]);
  assert.equal(row.vendorUsage.cacheCreationInputTokens, 0);
  assert.equal(row.vendorUsage.cacheReadInputTokens, 0);
  assert.equal(row.vendorUsage.contextWindow, null);
});

test("Claude empty, invalid, errored, or wrong-model output fails closed with raw output preserved", async () => {
  // A call with no bypass request still prints one json document, and --out keeps
  // whatever the child printed. A bypass call prints an event stream: --out keeps
  // the result line only, and writes nothing when there is none.
  const cases = [
    ["empty", ""],
    ["invalid-json", "not json"],
    ["empty-result", claudeResult({ result: "" })],
    ["vendor-error", claudeResult({ isError: true })],
    ["wrong-model", claudeResult({ model: "claude-sonnet-5" })],
  ];
  for (const stream of [false, true]) for (const [name, raw] of cases) {
    const label = `${stream ? "stream" : "json"}-${name}`;
    const receipt = join(root, `claude-${label}.jsonl`);
    const out = join(root, `claude-${label}.out`);
    const err = join(root, `claude-${label}.err`);
    const parent = memoryWriter();
    const isResult = raw.startsWith("{");
    const printed = stream ? claudeStream(isResult ? raw : null) : raw;
    const spawnFake = () => fakeChild((child) => {
      child.stdin.on("end", () => {
        child.stdout.end(printed);
        child.stderr.end();
        queueMicrotask(() => child.emit("close", 0, null));
      });
      child.stdin.resume();
    });
    let code;
    await withReceipt(receipt, async () => {
      const fixture = stream ? CLAUDE_FIXTURE : { ...MODE_FIXTURES[2], hostShell: "closed" };
      code = await run({ ...fixture, brief, cwd: root, out, err, timeout: 2, dryRun: false }, {
        spawn: spawnFake, stderr: parent.stream, env: { SECOND_OPINION_RECEIPT: receipt },
      });
    });
    assert.equal(code, 4, label);
    await new Promise((done) => setTimeout(done, 10));
    assert.equal(readFileSync(out, "utf8"), stream ? (isResult ? `${raw}\n` : "") : raw, label);
    assert.match(parent.value(), /Claude output validation failed/, label);
    assert.equal(receiptLines(receipt)[0].exit, 4, label);
    assert.notEqual(receiptLines(receipt)[0].vendorUsageStatus, "ok", label);
  }
});

test("explicit mode empty output fails closed without changing default empty-output compatibility", async () => {
  const cases = [
    ["review", 4, /explicit mode returned empty output/],
    ["default", 0, null],
  ];
  for (const [mode, expectedCode, expectedError] of cases) {
    const receipt = join(root, `agy-${mode}-empty.jsonl`);
    const out = join(root, `agy-${mode}-empty.out`);
    const err = join(root, `agy-${mode}-empty.err`);
    const parent = memoryWriter();
    const spawnFake = () => fakeChild((child) => {
      child.stdin.on("end", () => {
        child.stdout.end();
        child.stderr.end();
        queueMicrotask(() => child.emit("close", 0, null));
      });
      child.stdin.resume();
    });
    const code = await run({
      ...FIXTURES[3],
      mode,
      brief,
      cwd: root,
      out,
      err,
      timeout: 2,
      dryRun: false,
    }, {
      spawn: spawnFake,
      stderr: parent.stream,
      env: { SECOND_OPINION_RECEIPT: receipt },
    });
    assert.equal(code, expectedCode, mode);
    assert.equal(receiptLines(receipt)[0].exit, expectedCode, mode);
    assert.equal(receiptLines(receipt)[0].inputProfile, mode === "default" ? "none" : AGY_NATIVE_READONLY_PROFILE, mode);
    if (expectedError) assert.match(parent.value(), expectedError, mode);
    else assert.equal(parent.value().includes("explicit mode returned empty output"), false, mode);
  }
});

// agy 1.3.1 stderr, verbatim from a reported call (a read outside --cwd).
const AGY_DENIAL_STDERR = "jetski: no output produced — a tool required the \"read_file\" permission that headless mode cannot prompt for, so it was auto-denied. Add an allow-rule under permissions.allow in settings.json (e.g. read_file(<target>)). Alternatively, re-run with --dangerously-skip-permissions to auto-approve all tools.\n";

test("the kept agy stderr tail is a 16KB buffer of its own", () => {
  const limit = 16 * 1024;
  let tail = Buffer.alloc(0);
  const chunks = [Buffer.alloc(65536, 0x61), Buffer.alloc(65536, 0x62), Buffer.from("x".repeat(100)), Buffer.alloc(20000, 0x63), Buffer.from(AGY_DENIAL_STDERR)];
  for (const chunk of chunks) {
    tail = appendStderrTail(tail, chunk);
    assert.ok(tail.length <= limit, `kept ${tail.length}`);
    assert.ok(tail.buffer.byteLength <= limit, `backing ${tail.buffer.byteLength}`);
  }
  assert.equal(tail.length, limit);
  assert.ok(tail.toString("utf8").endsWith(AGY_DENIAL_STDERR));
  assert.deepEqual(agyHeadlessDenial(tail.toString("utf8")), { tool: "read_file", source: "agy-stderr" });
  let small = Buffer.alloc(0);
  for (const piece of ["ab", "cd", "ef"]) small = appendStderrTail(small, Buffer.from(piece));
  assert.equal(small.toString(), "abcdef");
});

test("agy headless denial is told apart from a plain empty output", async () => {
  assert.deepEqual(agyHeadlessDenial(AGY_DENIAL_STDERR), { tool: "read_file", source: "agy-stderr" });
  assert.deepEqual(agyHeadlessDenial("error: the list_dir call was auto-denied in headless mode"), { tool: null, source: "agy-stderr" });
  for (const quiet of ["", "error: model overloaded", null, undefined]) assert.equal(agyHeadlessDenial(quiet), null);

  const cases = [
    { label: "exact sentence", fixture: FIXTURES[3], mode: "review", stdout: "", stderr: AGY_DENIAL_STDERR, denial: { tool: "read_file", source: "agy-stderr" } },
    { label: "reworded sentence", fixture: FIXTURES[3], mode: "review", stdout: "", stderr: "error: a tool was auto-denied\n", denial: { tool: null, source: "agy-stderr" } },
    { label: "empty without denial", fixture: FIXTURES[3], mode: "review", stdout: "", stderr: "error: something else\n", denial: null },
    { label: "denial but output", fixture: FIXTURES[3], mode: "review", stdout: "partial answer\n", stderr: AGY_DENIAL_STDERR, denial: null },
    { label: "codex same stderr", fixture: FIXTURES[0], mode: "review", stdout: "", stderr: AGY_DENIAL_STDERR, denial: null },
  ];
  for (const [index, entry] of cases.entries()) {
    const raw = join(root, `h28-${index}.raw.jsonl`);
    const portable = join(root, `h28-${index}.portable.jsonl`);
    const parent = memoryWriter();
    const spawnFake = () => fakeChild((child) => {
      child.stdin.on("end", () => {
        child.stdout.end(entry.stdout);
        child.stderr.end(entry.stderr);
        setTimeout(() => child.emit("close", 0, null), 5);
      });
      child.stdin.resume();
    });
    const code = await run({ ...entry.fixture, mode: entry.mode, brief, cwd: root, out: join(root, `h28-${index}.out`), err: join(root, `h28-${index}.err`), timeout: 2, dryRun: false },
      { spawn: spawnFake, stderr: parent.stream, env: { SECOND_OPINION_RECEIPT: raw, SECOND_OPINION_PORTABLE_RECEIPT: portable } });
    const expectedCode = entry.stdout ? 0 : 4;
    assert.equal(code, expectedCode, entry.label);
    const rawRow = receiptLines(raw)[0];
    const portableRow = receiptLines(portable)[0];
    assert.equal(rawRow.exit, expectedCode, entry.label);
    if (entry.denial) {
      assert.deepEqual(rawRow.vendorDenial, entry.denial, entry.label);
      assert.deepEqual(portableRow.vendorDenial, entry.denial, entry.label);
      assert.match(parent.value(), /dispatch agy permission denied: agy auto-denied/, entry.label);
      if (entry.denial.tool) assert.match(parent.value(), /the read_file tool/, entry.label);
    } else {
      assert.equal(Object.hasOwn(rawRow, "vendorDenial"), false, entry.label);
      assert.equal(Object.hasOwn(portableRow, "vendorDenial"), false, entry.label);
      assert.doesNotMatch(parent.value(), /permission denied/, entry.label);
    }
  }
});

test("run sends the AGY native-readonly profile plus the unmodified original brief in explicit review mode", async () => {
  let stdin = Buffer.alloc(0);
  const spawnFake = () => fakeChild((child) => {
    const chunks = [];
    child.stdin.on("data", (chunk) => { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); });
    child.stdin.on("end", () => {
      stdin = Buffer.concat(chunks);
      child.stdout.end("READY\n");
      child.stderr.end();
      queueMicrotask(() => child.emit("close", 0, null));
    });
  });
  const code = await run({
    ...MODE_FIXTURES[1],
    brief,
    cwd: root,
    timeout: 2,
    dryRun: false,
  }, {
    spawn: spawnFake,
    stdout: memoryWriter().stream,
    stderr: memoryWriter().stream,
  });
  assert.equal(code, 0);
  const original = readFileSync(brief);
  assert.match(stdin.toString("utf8"), /agy-native-readonly\/v1/);
  const offset = stdin.indexOf(original);
  assert.notEqual(offset, -1);
  assert.deepEqual(stdin.subarray(offset, offset + original.length), original);
});

test("run injection strips every receipt env spelling and respects trimmed receipt opt-in", async () => {
  const fixture = FIXTURES[0];
  const receipt = join(root, "child-env-receipt.jsonl");
  const preservedKey = "SECOND_OPINION_TEST_PRESERVED";
  let captured;
  let stdin = "";
  const spawnFake = (executable, argv, options) => {
    captured = { executable, argv, options };
    return fakeChild((child) => {
      child.stdin.on("data", (chunk) => { stdin += chunk; });
      child.stdin.on("end", () => queueMicrotask(() => child.emit("close", 0, null)));
    });
  };
  const stderr = memoryWriter();
  const portable = join(root, "child-env-portable.jsonl");
  const env = caseInsensitiveEnv({ second_opinion_receipt: receipt, second_opinion_portable_receipt: portable, [preservedKey]: "preserved" });
  const code = await run({ ...fixture, brief, cwd: root, timeout: 2, dryRun: false }, { spawn: spawnFake, stderr: stderr.stream, env });
  assert.equal(code, 0);
  assert.equal(captured.executable, "codex");
  assert.deepEqual(captured.argv, fixture.argv);
  assert.equal(captured.options.shell, false);
  assert.deepEqual(Object.keys(captured.options.env).filter((key) => ["SECOND_OPINION_RECEIPT", "SECOND_OPINION_PORTABLE_RECEIPT"].includes(key.toUpperCase())), []);
  assert.equal(captured.options.env[preservedKey], "preserved");
  assert.equal(stdin, "brief with spaces and quotes: \"complete\"\n");

  let blankReceiptOptions;
  const blankReceiptSpawn = (_executable, _argv, options) => {
    blankReceiptOptions = options;
    return fakeChild((child) => {
      child.stdin.on("end", () => queueMicrotask(() => child.emit("close", 0, null)));
      child.stdin.resume();
    });
  };
  assert.equal(await run({ ...fixture, brief, cwd: root, timeout: 2, dryRun: false }, {
    spawn: blankReceiptSpawn, stderr: stderr.stream, env: { SECOND_OPINION_RECEIPT: "   " },
  }), 0);
  assert.equal(blankReceiptOptions.env, undefined);
});

test("opt-in receipt appends typed JSONL for dry-run and invoked children", async () => {
  const receipt = join(root, "receipts", "dispatch.jsonl");
  await withReceipt(`  ${receipt}  `, async () => {
    const stderr = memoryWriter();
    assert.equal(await run({ ...FIXTURES[0], brief, cwd: root, timeout: 2, dryRun: true }, { stderr: stderr.stream }), 0);
    const spawnFake = () => fakeChild((child) => {
      child.stdin.on("end", () => queueMicrotask(() => child.emit("close", 0, null)));
      child.stdin.resume();
    });
    assert.equal(await run({ ...FIXTURES[0], brief, cwd: root, timeout: 2, dryRun: false }, { spawn: spawnFake, stderr: stderr.stream }), 0);
  });
  assert.equal(receiptLines(receipt).length, 2);
  const [dryRun, completed] = receiptLines(receipt);
  assert.equal(dryRun.invoked, false);
  assert.equal(completed.invoked, true);
  for (const row of [dryRun, completed]) {
    assert.deepEqual(Object.keys(row).sort(), ["argv", "attemptWaitsMs", "attempts", "completionTokenLimit", "cwd", "durationSec", "effectiveMode", "effort", "effortRequested", "errPath", "executable", "exit", "failureActor", "failureClass", "finishReason", "finish_reason", "incomplete_details", "inputProfile", "invoked", "hostIsolation", "isolationNotice", "lensId", "model", "modelReported", "modelRequested", "operation", "expectedTotal", "outPath", "outputCheckStatus", "outputChecks", "pid", "promptBytes", "promptSource", "provider", "remedy", "reportedModel", "requestedMode", "schemaVersion", "successfulAttempt", "transport", "truncatedSuspected", "ts", "vendor", "vendorUsage", "vendorUsageStatus"].sort());
    assert.equal(row.schemaVersion, 1);
    assert.equal(row.vendor, "codex");
    assert.equal(row.transport, "cli");
    assert.equal(row.provider, null);
    assert.equal(row.lensId, null);
    assert.equal(row.operation, "text");
    assert.equal(row.requestedMode, "default");
    assert.equal(row.effectiveMode, "default");
    // The receipt must carry what was actually set, so a reader can tell an
    // isolated review from a contaminated one without trusting the caller.
    assert.deepEqual(row.hostIsolation, { argv: ["-c", "approval_policy=\"never\""], env: [] });
    assert.equal(row.isolationNotice, "격리 없음");
    assert.equal(row.inputProfile, "none");
    assert.equal(row.modelRequested, FIXTURES[0].model);
    assert.equal(row.model, FIXTURES[0].model);
    assert.equal(typeof row.model, "string");
    assert.equal(row.effort, FIXTURES[0].effort);
    assert.equal(typeof row.effort, "string");
    assert.equal(row.exit, 0);
    assert.equal(typeof row.exit, "number");
    assert.equal(typeof row.ts, "string");
    assert.equal(typeof row.durationSec, "number");
    assert.equal(row.cwd, root);
    assert.equal(row.outPath, null);
    assert.equal(row.errPath, null);
    assert.equal(row.pid, process.pid);
    assert.equal(row.vendorUsage, null);
    assert.equal(row.vendorUsageStatus, row.invoked ? "no-err-file" : "not-invoked");
    assert.equal(row.outputCheckStatus, "not-requested");
    assert.equal(row.outputChecks, null);
  }
  assert.match(readFileSync(receipt, "utf8"), /\n$/);
});

test("receipt appends a new line after an existing file without a trailing newline", async () => {
  const receipt = join(root, "existing-without-newline.jsonl");
  writeFileSync(receipt, "existing content");
  await withReceipt(receipt, async () => {
    assert.equal(await run({ ...FIXTURES[0], brief, cwd: root, timeout: 2, dryRun: true }, { stderr: memoryWriter().stream }), 0);
  });
  const [existing, record] = readFileSync(receipt, "utf8").split("\n");
  assert.equal(existing, "existing content");
  assert.equal(JSON.parse(record).schemaVersion, 1);
});

test("receipt records null model for a normal invocation without --model", async () => {
  const receipt = join(root, "no-model.jsonl");
  await withReceipt(receipt, async () => {
    assert.equal(await run({ ...FIXTURES[0], brief, cwd: root, model: undefined, timeout: 2, dryRun: true }, { stderr: memoryWriter().stream }), 0);
  });
  const [row] = receiptLines(receipt);
  assert.equal(row.modelRequested, null);
  assert.equal(row.model, null);
});

test("receipt conflict with a missing output parent is rejected before output opens", async () => {
  const out = join(root, "missing-output-parent", "out.txt");
  let spawned = false;
  await withReceipt(out, async () => {
    const code = await run({ ...FIXTURES[0], brief, cwd: root, timeout: 2, out, dryRun: false }, { spawn: () => { spawned = true; throw new Error("unexpected spawn"); }, stderr: memoryWriter().stream });
    assert.equal(code, 2);
  });
  assert.equal(spawned, false);
  assert.equal(existsSync(dirname(out)), false);
  assert.equal(existsSync(out), false);
});

test("output open failure writes one uninvoked receipt", async () => {
  const out = join(root, "missing-output-parent-with-receipt", "out.txt");
  const receipt = join(root, "receipts", "output-open-failure.jsonl");
  let spawned = false;
  await withReceipt(receipt, async () => {
    assert.equal(await run({ ...FIXTURES[0], brief, cwd: root, timeout: 2, out, dryRun: false }, { spawn: () => { spawned = true; throw new Error("unexpected spawn"); }, stderr: memoryWriter().stream }), 3);
  });
  assert.equal(spawned, false);
  const rows = receiptLines(receipt);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows.map((row) => ({ exit: row.exit, invoked: row.invoked })), [{ exit: 3, invoked: false }]);
});

test("relative receipt paths resolve from process.cwd(), not --cwd", async () => {
  const cwd = join(root, "different-dispatch-cwd");
  const receiptDir = makeTempDir(".dispatch-receipt-", process.cwd());
  const receipt = join(receiptDir, "dispatch.jsonl");
  const receiptEnv = relative(process.cwd(), receipt);
  mkdirSync(cwd, { recursive: true });
  assert.notEqual(resolve(cwd, receiptEnv), receipt);
  assert.equal(resolve(process.cwd(), receiptEnv), receipt);
  try {
    await withReceipt(receiptEnv, async () => {
      assert.equal(await run({ ...FIXTURES[0], brief, cwd, timeout: 2, dryRun: true }, { stderr: memoryWriter().stream }), 0);
    });
    assert.equal(existsSync(receipt), true);
    assert.equal(receiptLines(receipt).length, 1);
  } finally {
    rmSync(receiptDir, { recursive: true, force: true });
  }
});

test("unwritable receipt path fails open without changing dispatch", async () => {
  const stderr = memoryWriter();
  await withReceipt(root, async () => {
    const spawnFake = () => fakeChild((child) => {
      child.stdin.on("end", () => queueMicrotask(() => child.emit("close", 0, null)));
      child.stdin.resume();
    });
    assert.equal(await run({ ...FIXTURES[0], brief, cwd: root, timeout: 2, dryRun: false }, { spawn: spawnFake, stderr: stderr.stream }), 0);
  });
  assert.match(stderr.value(), /exit=0/);
});

test("pre-spawn failures write one uninvoked receipt despite duplicate events", async () => {
  const receipt = join(root, "pre-spawn.jsonl");
  await withReceipt(receipt, async () => {
    const spawnFake = () => fakeChild((child) => queueMicrotask(() => {
      child.emit("error", Object.assign(new Error("missing"), { code: "ENOENT" }));
      child.emit("close", 3, null);
    }), { emitsSpawn: false });
    assert.equal(await run({ ...FIXTURES[0], brief, cwd: root, timeout: 2, dryRun: false }, { spawn: spawnFake, stderr: memoryWriter().stream }), 3);
  });
  const rows = receiptLines(receipt);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].invoked, false);
  assert.equal(rows[0].exit, 3);
});

test("brief and synchronous spawn failures write uninvoked receipts", async () => {
  const receipt = join(root, "other-pre-spawn.jsonl");
  await withReceipt(receipt, async () => {
    assert.equal(await run({ ...FIXTURES[0], brief: join(root, "not-found.txt"), cwd: root, timeout: 2, dryRun: false }, { spawn: () => { throw new Error("unexpected spawn"); }, stderr: memoryWriter().stream }), 3);
    assert.equal(await run({ ...FIXTURES[0], brief, cwd: root, timeout: 2, dryRun: false }, { spawn: () => { throw Object.assign(new Error("missing"), { code: "ENOENT" }); }, stderr: memoryWriter().stream }), 3);
  });
  const rows = receiptLines(receipt);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((row) => [row.exit, row.invoked]), [[3, false], [3, false]]);
});

test("executable resolution failure writes an uninvoked receipt", () => {
  const receipt = join(root, "executable-resolution.jsonl");
  const result = spawnSync(process.execPath, [join(scriptsDirectory, "dispatch.mjs"), "--vendor", "codex", "--operation", "text", "--brief", brief], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, PATH: "", SECOND_OPINION_RECEIPT: receipt },
    shell: false,
    windowsHide: true,
  });
  assert.equal(result.status, 2, result.stderr);
  assert.deepEqual(receiptLines(receipt).map((row) => [row.exit, row.invoked]), [[2, false]]);
});

// detectDirectInference is the caller-scoped enforcement API (second-opinion itself never calls it).
const BLOCK = [
  ["timeout 280 codex exec - < brief.txt > out.txt 2>err.txt", "codex"],
  ["codex.exe exec -", "codex"],
  ["\"C:\\tools\\codex.exe\" exec --skip-git-repo-check -", "codex"],
  ["Get-Content brief.txt | codex exec -", "codex"],
  ["bash -lc 'codex exec -'", "codex"],
  ["cmd /c codex exec -", "codex"],
  ["node dispatch.mjs --vendor codex --operation text --brief b.txt ; codex exec - < b.txt", "codex"],
  ["echo hi | agy --model \"Gemini 3.5 Flash (High)\"", "agy"],
  ["agy < brief.txt", "agy"],
  ["Get-Content b | agy", "agy"],
  ["\"$AGY\" --model \"Gemini 3.5 Flash (High)\" < brief.txt", "agy"],
  ["& $agy --model Gemini", "agy"],
  ["agy --add-dir . -p \"analyze this\"", "agy"],
  ["$CODEX exec -", "codex"],
  ["${CODEX} exec -", "codex"],
  // default-deny coverage: these entry points run inference but are NOT "exec" —
  // an exec-only deny-list (this file's own earlier version) missed every one.
  ["codex", "codex"],
  ["codex \"fix the bug\"", "codex"],
  ["codex review", "codex"],
  ["codex resume --last", "codex"],
  ["codex fork", "codex"],
  ["codex -m gpt-5-codex \"do something\"", "codex"],
  ["agy", "agy"],
  ["npx codex exec -", "codex"],
  ["pnpm exec agy --print hi", "agy"],
  ["grok --prompt-file brief.txt", "grok"],
  ["grok -p hi", "grok"],
  ["$grok --prompt-file brief.txt", "grok"],
  ["${grok} --prompt-file brief.txt", "grok"],
  ["$GROK --prompt-file brief.txt", "grok"],
  ["${GROK} -p hi", "grok"],
];
const PASS = [
  "node ./dispatch.mjs --vendor codex --operation text --brief b.txt",
  "codex --version", "codex login", "codex logout",
  "agy --version", "agy models", "agy --help",
  "grok login", "grok logout", "grok models", "grok version", "grok --version",
  "irm https://chatgpt.com/codex/install.ps1 | iex",
  "claude -p hello",
  "git commit -m \"fix codex exec\"",
  "grep \"codex exec\" file.js",
  // management surface beyond the old allowlist, plus subcommand-help short-circuit.
  "codex mcp list", "codex doctor", "codex apply", "codex --help",
  "codex exec --help", "codex review --help",
  "agy install", "agy plugin list", "agy changelog",
  "codex sandbox echo hi",
];

test("detectDirectInference flags every direct-inference vector with the exact vendor", () => {
  for (const [command, vendor] of BLOCK) assert.equal(detectDirectInference(command), vendor, command);
});
test("detectDirectInference returns null for dispatcher, management, install, reverse-channel, and prose vectors", () => {
  for (const command of PASS) assert.equal(detectDirectInference(command), null, command);
});
test("detectDirectInference: raw codex exec resolves to codex, dispatcher call to null", () => {
  assert.equal(detectDirectInference("timeout 280 codex exec - < brief.txt"), "codex");
  assert.equal(detectDirectInference("node dispatch.mjs --vendor codex --operation text --brief b.txt"), null);
});

test("spawn error becomes exit 3", async () => {
  const stderr = memoryWriter();
  const spawnFake = () => fakeChild((child) => queueMicrotask(() => child.emit("error", Object.assign(new Error("missing"), { code: "ENOENT" }))), { emitsSpawn: false });
  const code = await run({ ...FIXTURES[0], brief, cwd: root, timeout: 2, dryRun: false }, { spawn: spawnFake, stderr: stderr.stream });
  assert.equal(code, 3);
  assert.match(stderr.value(), /spawn failed \(ENOENT\)/);
});
test("timeout kills child and becomes exit 124", async () => {
  const stderr = memoryWriter();
  const receipt = join(root, "timeout.jsonl");
  const spawnFake = () => fakeChild(() => {});
  let code;
  await withReceipt(receipt, async () => {
    code = await run({ ...FIXTURES[0], brief, cwd: root, timeout: 1, dryRun: false }, { spawn: spawnFake, stderr: stderr.stream });
  });
  assert.equal(code, 124);
  assert.match(stderr.value(), /exit=timeout/);
  assert.equal(receiptLines(receipt)[0].exit, "timeout");
});
test("timeout escalates to a forced tree-kill and stays bounded when close never fires", async () => {
  const stderr = memoryWriter();
  const receipt = join(root, "forced-timeout.jsonl");
  const tokens = ["FIRST_TOKEN", "SECOND_TOKEN", "THIRD_TOKEN"];
  let forced = false;
  const stubborn = () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.pid = 999999;
    child.kill = () => true; // ignores termination — never emits "close"
    queueMicrotask(() => child.stdout.end("FIRST_TOKEN\nTHIRD_TOKEN"));
    return child;
  };
  let code;
  await withReceipt(receipt, async () => {
    code = await run(
      { ...FIXTURES[0], brief, cwd: root, expectOutputs: tokens, timeout: 1, killGraceMs: 20, reapMs: 20, forceKill: () => { forced = true; }, dryRun: false },
      { spawn: () => stubborn(), stderr: stderr.stream },
    );
  });
  assert.equal(code, 124);
  assert.equal(forced, true, "force-kill escalation must fire when the child ignores SIGTERM");
  assert.match(stderr.value(), /exit=timeout/);
  const [row] = receiptLines(receipt);
  assert.equal(row.exit, "timeout");
  assert.equal(row.outputCheckStatus, "not-evaluated");
  assert.deepEqual(row.outputChecks, [
    { token: "FIRST_TOKEN", status: "matched" },
    { token: "SECOND_TOKEN", status: "missing" },
    { token: "THIRD_TOKEN", status: "matched" },
  ]);
});

test("default timeout is the 60-minute dispatcher cost backstop", () => {
  const parsed = parseCli(["--vendor", "codex", "--operation", "text", "--brief", brief], root);
  assert.equal(parsed.timeout, 3600);
});

test("relative file paths normalize against start cwd, not vendor cwd", () => {
  const nested = join(root, "vendor-cwd");
  mkdirSync(nested);
  const parsed = parseCli(["--vendor", "codex", "--operation", "image-analyze", "--brief", "brief.txt", "--cwd", nested, "--input", "images/one.png"], root);
  assert.equal(parsed.brief, brief);
  assert.equal(parsed.inputs[0], input1);
});

test("resolved Windows executable is absolute and cmd-only discovery is classified", () => {
  const bin = join(root, "bin");
  mkdirSync(bin);
  const exe = join(bin, "codex.exe");
  writeFileSync(exe, "fake");
  assert.equal(resolveExecutable("codex", { platform: "win32", env: {}, pathValue: bin }), exe);
  const cmdBin = join(root, "cmd-bin");
  mkdirSync(cmdBin);
  writeFileSync(join(cmdBin, "agy.cmd"), "fake");
  assert.throws(() => resolveExecutable("agy", { platform: "win32", env: {}, pathValue: cmdBin }), (error) => error instanceof PolicyError && error.classification === "channel_mixing");
  const localAppData = join(root, "local-app-data");
  const devin = join(localAppData, "devin", "cli", "bin", "devin.exe");
  mkdirSync(dirname(devin), { recursive: true });
  writeFileSync(devin, "fake");
  assert.equal(resolveExecutable("devin", { platform: "win32", env: { LOCALAPPDATA: localAppData }, pathValue: "" }), devin);
});

test("vendor stderr file excludes the parent receipt", async () => {
  const outFile = join(root, "vendor-only.out");
  const errFile = join(root, "vendor-only.err");
  const receipt = join(root, "output-paths.jsonl");
  const parent = memoryWriter();
  const spawnFake = () => fakeChild((child) => {
    child.stdin.on("end", () => {
      child.stderr.end("vendor-only\n");
      child.stdout.end("vendor-out\n");
      queueMicrotask(() => child.emit("close", 0, null));
    });
    child.stdin.resume();
  });
  let code;
  await withReceipt(receipt, async () => {
    code = await run({ ...FIXTURES[0], brief, cwd: root, timeout: 2, out: outFile, err: errFile, dryRun: false }, { spawn: spawnFake, stderr: parent.stream });
  });
  assert.equal(code, 0);
  await new Promise((done) => setTimeout(done, 10));
  assert.equal(readFileSync(outFile, "utf8"), "vendor-out\n");
  assert.equal(readFileSync(errFile, "utf8"), "vendor-only\n");
  assert.match(parent.value(), /^\[dispatch\]/);
  assert.doesNotMatch(readFileSync(errFile, "utf8"), /\[dispatch\]/);
  const [row] = receiptLines(receipt);
  assert.equal(row.outPath, outFile);
  assert.equal(row.errPath, errFile);
});

test("run returns only after both output files are readable under pending filesystem writes", async () => {
  const dir = makeTempDir("second-opinion-output-flush-");
  const out = join(dir, "out"), err = join(dir, "err");
  // Keep the filesystem worker queue busy; a child close is not a destination finish.
  const busy = Array.from({ length: 4 }, () => new Promise((done, reject) => {
    pbkdf2("fixture", "fixture", 4000000, 32, "sha256", (error) => error ? reject(error) : done());
  }));
  try {
    const code = await run({ vendor: "codex", operation: "text", mode: "review", model: "fixture",
      brief, cwd: dir, out, err, timeout: 20 }, {
      env: {}, stderr: memoryWriter().stream,
      spawn: () => fakeChild((child) => {
        child.stdin.on("end", () => {
          child.stdout.end("COMPLETE_REVIEW_RESULT");
          child.stderr.end("COMPLETE_TRACE");
          queueMicrotask(() => child.emit("close", 0, null));
        });
        child.stdin.resume();
      }),
    });
    assert.equal(code, 0);
    assert.equal(readFileSync(out, "utf8"), "COMPLETE_REVIEW_RESULT");
    assert.equal(readFileSync(err, "utf8"), "COMPLETE_TRACE");
  } finally { await Promise.all(busy); }
});

// 출력 마커 시험은 가짜 자식 프로세스만 사용하며 실제 벤더 CLI를 절대 호출하지 않는다.
const OUTPUT_CHECK_TOKENS = ["repair", "verify", "rerun"].map((stage) => `REPAIR-DONE:${stage}`);
let markerCall = 0;
async function runMarkerCheck(printed, { tokens = OUTPUT_CHECK_TOKENS, vendor = "codex", file = false, code = 0, pieces = 0, noTokens = false, stream = false } = {}) {
  const stem = `marker-${++markerCall}`;
  const raw = join(root, `${stem}.raw.jsonl`), portable = join(root, `${stem}.portable.jsonl`);
  const out = join(root, `${stem}.out`), err = join(root, `${stem}.err`);
  const tokenFile = join(root, `${stem}.tokens`);
  if (file) writeFileSync(tokenFile, tokens.join("\n"), "utf8");
  const args = ["--vendor", vendor, "--brief", brief, "--out", out, "--err", err,
    ...(vendor === "claude" ? ["--model", "opus", "--effort", "high", ...(stream ? [] : ["--mode", "review", "--no-host-shell"])] : []),
    ...(vendor === "grok" ? ["--model", "grok-4.6"] : []),
    ...(noTokens ? [] : file ? ["--expect-output-file", tokenFile] : tokens.flatMap((token) => ["--expect-output", token]))];
  const options = parseCli(args, root);
  const stderr = memoryWriter();
  let argv;
  const bytes = Buffer.isBuffer(printed) ? printed : Buffer.from(printed);
  const exit = await run({ ...options, timeout: 2 }, {
    env: { SECOND_OPINION_RECEIPT: raw, SECOND_OPINION_PORTABLE_RECEIPT: portable }, stderr: stderr.stream,
    spawn: (_executable, childArgs) => {
      argv = childArgs;
      return fakeChild((child) => {
        const emit = () => {
          child.stdout.once("end", () => queueMicrotask(() => child.emit("close", code, null)));
          if (pieces) for (let at = 0; at < bytes.length; at += pieces) child.stdout.write(bytes.subarray(at, at + pieces));
          else child.stdout.write(bytes);
          child.stdout.end(); child.stderr.end();
        };
        child.stdin.on("end", emit); child.stdin.resume();
      });
    },
  });
  return { exit, raw: receiptLines(raw)[0], portable: receiptLines(portable)[0], stderr: stderr.value(), out: readFileSync(out), argv };
}
function assertMarkerChecks(result, tokens, status, exit) {
  assert.equal(result.exit, exit, result.stderr);
  for (const row of [result.raw, result.portable]) {
    assert.equal(row.exit, exit);
    assert.equal(row.outputCheckStatus, status);
    assert.deepEqual(row.outputChecks, tokens.map((token) => ({ token, status })));
  }
}
function assertMentionedOnly(result, tokens) {
  const prefix = "dispatch output check failed: mentioned without marker line: ";
  const notices = result.stderr.split("\n").filter((line) => line.startsWith(prefix));
  assert.deepEqual(notices, tokens.length ? [`${prefix}${tokens.join(", ")}`] : []);
}

const REPAIR_OUTPUT_FIXTURE = new URL("./fixtures/repair-out-sample.md", import.meta.url);
// 공개 배포판은 이 픽스처와 .gitattributes를 함께 뺀다. 개발 저장소에서 픽스처만 사라지면 그대로 실패한다.
const REPAIR_OUTPUT_SKIP = !existsSync(REPAIR_OUTPUT_FIXTURE) && !existsSync(new URL("../../../.gitattributes", import.meta.url))
  && "fixture is export-ignored from the public archive";

test("byte-exact repair output leaves all three markers missing", { skip: REPAIR_OUTPUT_SKIP }, async () => {
  const printed = readFileSync(REPAIR_OUTPUT_FIXTURE);
  const fixtureText = printed.toString("utf8");
  const fixtureTokens = ["repair", "verify", "rerun"].map((stage) => {
    const match = fixtureText.match(new RegExp(`[A-Z0-9-]+:${stage}`));
    assert.ok(match, `fixture lacks ${stage} token`);
    return match[0];
  });
  for (const file of [false, true]) {
    const result = await runMarkerCheck(printed, { tokens: fixtureTokens, file });
    assertMarkerChecks(result, fixtureTokens, "missing", 4);
    assert.deepEqual(result.out, printed);
    assertMentionedOnly(result, fixtureTokens);
  }
});

test("sipher R50-H1 reconstructed token list is not completion", async () => {
  // 재구성 픽스처: 원본 R50-H1 출력이 없어 보고서에 기록된 「본문 토큰 목록 문자열」 모양을 재구성했다.
  const printed = `The token list is ${OUTPUT_CHECK_TOKENS.join(", ")}.\n- ${OUTPUT_CHECK_TOKENS.join("\n- ")}\n`;
  assertMarkerChecks(await runMarkerCheck(printed), OUTPUT_CHECK_TOKENS, "missing", 4);
});

test("exact standalone lines accept bare and one-pair backtick markers", async () => {
  for (const vendor of ["codex", "agy", "devin"]) for (const quoted of [false, true]) {
    const printed = OUTPUT_CHECK_TOKENS.map((token) => `\u2003${quoted ? `\`${token}\`` : token}\t `).join("\r\n");
    const result = await runMarkerCheck(printed, { vendor, pieces: 1 });
    assertMarkerChecks(result, OUTPUT_CHECK_TOKENS, "matched", 0);
    assert.deepEqual(result.out, Buffer.from(printed));
  }
});

test("rejects prose, negation, lists, prefixes, suffixes and extra backticks", async () => {
  const token = "DONE";
  for (const printed of ["not DONE", "DONE was not emitted", "DONE, OTHER", "- DONE", "prefixDONE", "DONEsuffix", "`DONE` suffix", "``DONE``", "DONE\tOTHER", "x".repeat(100000) + "DONE"]) {
    const result = await runMarkerCheck(printed, { tokens: [token], pieces: 7 });
    assertMarkerChecks(result, [token], "missing", 4);
    assertMentionedOnly(result, [token]);
  }
  // 미완 후보 줄은 뒤쪽 접미사가 나중에 도착하므로 조기 일치하면 안 된다.
  assertMarkerChecks(await runMarkerCheck("DONEsuffix\n", { tokens: [token], pieces: 4 }), [token], "missing", 4);
  const absent = await runMarkerCheck("no markers here", { tokens: [token] });
  assertMentionedOnly(absent, []);
  assertMarkerChecks(absent, [token], "missing", 4);
});

test("excludes markers inside blockquotes and fenced code blocks", async () => {
  const [repair, verify, rerun] = OUTPUT_CHECK_TOKENS;
  const quotedBlock = `브리프 인용:\n\`\`\`text\n${OUTPUT_CHECK_TOKENS.join("\n")}\n\`\`\`\n${rerun}\n`;
  for (const pieces of [0, 1, 4]) {
    for (const file of [false, true]) {
      const result = await runMarkerCheck(quotedBlock, { file, pieces });
      assert.equal(result.exit, 4, result.stderr);
      for (const row of [result.raw, result.portable]) {
        assert.equal(row.exit, 4);
        assert.equal(row.outputCheckStatus, "missing");
        assert.deepEqual(row.outputChecks, [
          { token: repair, status: "missing" },
          { token: verify, status: "missing" },
          { token: rerun, status: "matched" },
        ]);
      }
      assertMentionedOnly(result, [repair, verify]);
    }
  }

  const token = "DONE";
  const blockedCases = [
    ["tilde fence", "~~~md\nDONE\n~~~\n"],
    ["tilde fence info with backtick", "~~~foo`bar\nDONE\n~~~\n"],
    ["four-backtick wrapping three-backtick", "````\n```\nDONE\n````\n"],
    ["mismatched tilde close for backtick fence", "```text\nDONE\n~~~\nDONE\n```\n"],
    ["mismatched backtick close for tilde fence", "~~~text\nDONE\n```\nDONE\n~~~\n"],
    ["closing fence with trailing text", "```\n``` note\nDONE\n```\n"],
    ["long 2000-char info string", `\`\`\`${"a".repeat(2000)}\nDONE\n\`\`\`\n`],
    ["three leading ASCII spaces on fence", "   ```text\nDONE\n   ```\n"],
    ["blockquote bare", "> DONE\n"],
    ["blockquote indented", "  > DONE\n"],
    ["blockquote four-space indented", "    > DONE\n"],
    ["blockquote tab indented", "\t> DONE\n"],
    ["blockquote backticked", "> `DONE`\n"],
    ["blockquote fenced", "> ```text\n> DONE\n> ```\n"],
    ["quote line inside outer fence cannot close", "```text\n> ```\nDONE\n```\n"],
    ["EOF closing fence without trailing newline", "```\nDONE\n```"],
  ];
  for (const [label, body] of blockedCases) {
    for (const pieces of [1, 4]) {
      const result = await runMarkerCheck(body, { tokens: [token], pieces });
      assert.equal(result.exit, 4, `${label} (pieces=${pieces}): ${result.stderr}`);
      assert.deepEqual(result.raw.outputChecks, [{ token, status: "missing" }], label);
      assertMentionedOnly(result, [token]);
    }
    const streamed = createOutputMarkerCheck([token]);
    for (const ch of body) streamed.push(ch);
    streamed.end();
    assert.deepEqual(streamed.matched, [false], `${label} (1-char stream)`);
    assert.deepEqual(streamed.mentioned, [true], `${label} (1-char stream mentioned)`);
  }

  const matchedCases = [
    ["blockquote fence does not open outer fence", "> ```text\nDONE\n"],
    ["blockquote fence block followed by marker", "> ```text\n> DONE\n> ```\nDONE\n"],
    ["inline triple-backtick span does not open fence", "```DONE```\nDONE\n"],
    ["backtick info string with extra backtick does not open fence", "```foo`bar\nDONE\n"],
    ["long info string with extra backtick does not open fence", `\`\`\`${"a".repeat(2000)}\`${"b".repeat(50)}\nDONE\n`],
    ["four leading ASCII spaces do not open fence", "    ```text\nDONE\n"],
    ["leading tab does not open fence", "\t```text\nDONE\n"],
    ["leading EM space does not open fence", "\u2003```text\nDONE\n"],
    ["closing fence with trailing whitespace", "```text\nDONE\n```  \t\nDONE\n"],
    ["four-backtick close after inner three-backtick", "````\n```\nDONE\n````\nDONE\n"],
    ["single backtick with two leading ASCII spaces", "  `DONE`\n"],
  ];
  for (const [label, body] of matchedCases) {
    for (const pieces of [1, 4]) {
      const result = await runMarkerCheck(body, { tokens: [token], pieces });
      assert.equal(result.exit, 0, `${label} (pieces=${pieces}): ${result.stderr}`);
      assert.deepEqual(result.raw.outputChecks, [{ token, status: "matched" }], label);
      assertMentionedOnly(result, []);
    }
    const streamed = createOutputMarkerCheck([token]);
    for (const ch of body) streamed.push(ch);
    streamed.end();
    assert.deepEqual(streamed.matched, [true], `${label} (1-char stream)`);
  }

  const hugeInfo = createOutputMarkerCheck([token]);
  hugeInfo.push(`\`\`\`${"x".repeat(100000)}\n${token}\n\`\`\`\n`);
  hugeInfo.end();
  assert.deepEqual(hugeInfo.matched, [false]);
  assert.deepEqual(hugeInfo.mentioned, [true]);
});

test("JSON envelopes exclude fenced code blocks and blockquotes in author text", async () => {
  const [repair, verify, rerun] = OUTPUT_CHECK_TOKENS;
  const answer = `인용:\n\`\`\`text\n${repair}\n\`\`\`\n> ${verify}\n${rerun}\n`;
  for (const vendor of ["claude", "grok"]) for (const stream of vendor === "claude" ? [false, true] : [false]) {
    const payload = vendor === "claude"
      ? JSON.parse(claudeResult({ result: answer }))
      : { text: answer, modelUsage: { "grok-4.6": {} }, usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 } };
    const printed = stream ? claudeStream(JSON.stringify(payload)) : JSON.stringify(payload);
    const result = await runMarkerCheck(printed, { vendor, stream, pieces: 4 });
    assert.equal(result.exit, 4, `${vendor} stream=${stream}: ${result.stderr}`);
    for (const row of [result.raw, result.portable]) {
      assert.equal(row.exit, 4);
      assert.equal(row.outputCheckStatus, "missing");
      assert.deepEqual(row.outputChecks, [
        { token: repair, status: "missing" },
        { token: verify, status: "missing" },
        { token: rerun, status: "matched" },
      ]);
    }
    assertMentionedOnly(result, [repair, verify]);
  }
});

test("JSON stdout checks only the author's decoded answer, not tool results or echoed inputs", async () => {
  for (const vendor of ["claude", "grok"]) for (const stream of vendor === "claude" ? [false, true] : [false]) {
    const payload = vendor === "claude" ? JSON.parse(claudeResult({ result: "No completion markers." })) : {
      text: "No completion markers.", modelUsage: { "grok-4.6": {} }, usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
    };
    payload.tool_results = [{ content: OUTPUT_CHECK_TOKENS.join("\n") }];
    payload.input = OUTPUT_CHECK_TOKENS.join("\n");
    const encode = () => stream ? claudeStream(JSON.stringify(payload), { between: [JSON.stringify({ type: "user", message: { content: payload.tool_results } })] }) : JSON.stringify(payload);
    const toolOnly = await runMarkerCheck(encode(), { vendor, stream, pieces: 3 });
    assertMarkerChecks(toolOnly, OUTPUT_CHECK_TOKENS, "missing", 4);
    assertMentionedOnly(toolOnly, []);
    payload[vendor === "claude" ? "result" : "text"] = OUTPUT_CHECK_TOKENS.map((t) => `\`${t}\``).join("\n");
    const answer = await runMarkerCheck(encode(), { vendor, stream, pieces: 1 });
    assertMarkerChecks(answer, OUTPUT_CHECK_TOKENS, "matched", 0);
    payload[vendor === "claude" ? "result" : "text"] = `Did not emit ${OUTPUT_CHECK_TOKENS.join(", ")}.`;
    const mentioned = await runMarkerCheck(encode(), { vendor, stream });
    assertMarkerChecks(mentioned, OUTPUT_CHECK_TOKENS, "missing", 4);
    assertMentionedOnly(mentioned, OUTPUT_CHECK_TOKENS);
  }
});

test("mention-only diagnostic excludes matched and absent tokens", async () => {
  const [repair, verify, rerun] = OUTPUT_CHECK_TOKENS;
  for (const file of [false, true]) {
    const result = await runMarkerCheck(`${repair}\nDid not emit ${verify}.\n`, { file, pieces: 1 });
    assert.equal(result.exit, 4);
    for (const row of [result.raw, result.portable]) {
      assert.equal(row.exit, 4);
      assert.equal(row.outputCheckStatus, "missing");
      assert.deepEqual(row.outputChecks, [
        { token: repair, status: "matched" },
        { token: verify, status: "missing" },
        { token: rerun, status: "missing" },
      ]);
    }
    assertMentionedOnly(result, [verify]);
  }
});

test("substring and duplicate tokens retain exact identity and receipt order", async () => {
  const tokens = ["DONE", "DONE_MORE", "DONE", "`DONE`", "A+B[0]"];
  const result = await runMarkerCheck("DONE_MORE\n`DONE`\nA+B[0]\n", { tokens });
  assertMarkerChecks(result, tokens, "matched", 0);
  const partial = await runMarkerCheck("DONE_MORE", { tokens: ["DONE", "DONE_MORE"] });
  assert.equal(partial.exit, 4);
  assert.deepEqual(partial.raw.outputChecks, [{ token: "DONE", status: "missing" }, { token: "DONE_MORE", status: "matched" }]);
});

test("help and documents teach the standalone author marker rule", () => {
  const english = [usageText()];
  // 마크다운 줄바꿈 차이만 정규화하고 필수 계약 문구는 그대로 검증한다.
  for (const text of english.map((value) => value.replace(/\s+/g, " "))) {
    assert.match(text, /must occupy a standalone line in the author answer/);
    assert.match(text, /trim(?:ming)? whitespace/);
    assert.match(text, /one pair of backticks/);
    assert.match(text, /Prose, negation, lists and extra text do not match/);
    assert.match(text, /markdown blockquotes \(>\) or fenced code blocks \(``` \/ ~~~\) do not match/);
    assert.match(text, /Claude.*result.*Grok.*text/s);
    assert.match(text, /tool results and echoed input are excluded/);
    assert.match(text, /mentioned without marker line/);
    assert.doesNotMatch(text, /every token must occur literally in stdout|literal matching does not infer token boundaries|Every token is checked literally in stdout/);
  }
  assert.doesNotMatch(readFileSync(new URL("../../../README.md", import.meta.url), "utf8"), /every token must occur literally in stdout|literal matching does not infer token boundaries|Every token is checked literally in stdout/);
  for (const rel of ["../skills/second-opinion/references/receipts-and-internals.md", "../skills/second-opinion/SKILL.md", "../skills/second-opinion/references/adapter-antigravity.md", "../skills/second-opinion/references/adapter-claude.md", "../../../CHANGELOG.md"]) {
    const text = readFileSync(new URL(rel, import.meta.url), "utf8");
    assert.match(text, /앞뒤 공백을 뺀.*한 줄/s, rel);
    assert.match(text, /백틱 한 쌍/, rel);
    assert.match(text, /문장 속 언급·부정문·목록·같은 줄의 다른 글자/, rel);
    assert.match(text, /마크다운 인용\(`>`\)/, rel);
    assert.match(text, /펜스 코드블록\(```` ``` ````·`~~~`\)/, rel);
    assert.match(text, /mentioned without marker line/, rel);
  }
  const agy = readFileSync(new URL("../skills/second-opinion/references/adapter-antigravity.md", import.meta.url), "utf8");
  assert.match(agy, /읽은 토큰을 한 줄로 내라/);
  const skill = readFileSync(new URL("../skills/second-opinion/SKILL.md", import.meta.url), "utf8");
  assert.doesNotMatch(skill, /토큰이 출력에 글자 그대로 있는지만 보므로|서로의 부분 문자열이 되지 않게 고른다|확인하는 것은 `--expect-output` 토큰이 출력에 있는지뿐이다/);
});

test("no-token calls retain argv, exit and not-requested receipts", async () => {
  for (const code of [0, 1]) {
    const result = await runMarkerCheck("tokens mentioned without markers", { noTokens: true, code });
    assert.equal(result.exit, code);
    assert.deepEqual(result.argv, buildVendorArgv({ vendor: "codex", operation: "text", isGitRepo: false }));
    for (const row of [result.raw, result.portable]) {
      assert.equal(row.outputCheckStatus, "not-requested"); assert.equal(row.outputChecks, null);
    }
  }
});

test("app-server final answer rejects inline mention and requires standalone marker line", async () => {
  const dir = makeTempDir("second-opinion-app-server-marker-");
  const codexHome = writeCodexAudioCatalogHome(join(dir, "codex-home"));
  const aud = join(dir, "voice.mp3");
  const out = join(dir, "out.txt");
  const rawReceipt = join(dir, "raw.jsonl");
  const portableReceipt = join(dir, "portable.jsonl");
  writeFileSync(aud, Buffer.from("ID3-direct-audio"));

  const mock = mockCodexAppServerSpawn({
    threadId: "0199f2c8-bbbb-7ccc-8ddd-112233445566",
    commentary: "FINAL_AUDIO_CHECK_OK",
    finalAnswer: "Did not emit FINAL_AUDIO_CHECK_OK in this turn.",
  });
  const stderr = memoryWriter();
  const code = await executeCli([
    "--vendor", "codex", "--operation", "media-analyze", "--model", "astra", "--effort", "low",
    "--brief", brief, "--input", aud, "--out", out, "--expect-output", "FINAL_AUDIO_CHECK_OK",
  ], {
    cwd: dir,
    spawn: mock.spawn,
    stderr: stderr.stream,
    env: { CODEX_HOME: codexHome, SECOND_OPINION_RECEIPT: rawReceipt, SECOND_OPINION_PORTABLE_RECEIPT: portableReceipt },
  });
  assert.equal(code, 4, stderr.value());
  assert.match(stderr.value(), /dispatch output check failed: missing token: FINAL_AUDIO_CHECK_OK/);
  assert.match(stderr.value(), /dispatch output check failed: mentioned without marker line: FINAL_AUDIO_CHECK_OK/);
  for (const sink of [rawReceipt, portableReceipt]) {
    const [row] = receiptLines(sink);
    assert.equal(row.exit, 4);
    assert.equal(row.outputCheckStatus, "missing");
    assert.deepEqual(row.outputChecks, [{ token: "FINAL_AUDIO_CHECK_OK", status: "missing" }]);
  }
});

test("--expect-output matches across chunks and fails closed without changing raw output", async () => {
  const token = "TOKEN_0123456789abcdef";
  const matchedOut = join(root, "expect-matched.out");
  const missingOut = join(root, "expect-missing.out");
  const matchedReceipt = join(root, "expect-output-matched.jsonl");
  const missingReceipt = join(root, "expect-output-missing.jsonl");
  const seen = [];
  const matchedSpawn = (_executable, argv) => {
    seen.push(argv);
    return fakeChild((child) => {
      child.stdin.on("data", (chunk) => seen.push(chunk.toString()));
      child.stdin.on("end", () => {
        child.stdout.write("prefix\nTOKEN_0123");
        child.stdout.end("456789abcdef\nsuffix");
        queueMicrotask(() => child.emit("close", 0, null));
      });
    });
  };
  const missingSpawn = () => fakeChild((child) => {
    child.stdin.on("end", () => {
      child.stdout.end("raw vendor output without challenge\n");
      queueMicrotask(() => child.emit("close", 0, null));
    });
    child.stdin.resume();
  });
  assert.equal(await run({ ...FIXTURES[3], brief, cwd: root, timeout: 2, out: matchedOut, expectOutputs: [token], dryRun: false }, {
    spawn: matchedSpawn, stderr: memoryWriter().stream,
    env: { SECOND_OPINION_RECEIPT: matchedReceipt },
  }), 0);
  assert.equal(await run({ ...FIXTURES[3], brief, cwd: root, timeout: 2, out: missingOut, expectOutputs: [token], dryRun: false }, {
    spawn: missingSpawn, stderr: memoryWriter().stream,
    env: { SECOND_OPINION_RECEIPT: missingReceipt },
  }), 4);
  await new Promise((done) => setTimeout(done, 10));
  assert.deepEqual([
    ...receiptLines(matchedReceipt),
    ...receiptLines(missingReceipt),
  ].map((row) => [row.exit, row.outputCheckStatus, row.outputChecks]), [
    [0, "matched", [{ token, status: "matched" }]],
    [4, "missing", [{ token, status: "missing" }]],
  ]);
  assert.equal(readFileSync(missingOut, "utf8"), "raw vendor output without challenge\n");
  assert.equal(JSON.stringify(seen).includes(token), false);
  assert.equal(readFileSync(matchedReceipt, "utf8").includes(token), true);
  assert.equal(readFileSync(missingReceipt, "utf8").includes(token), true);

  const planWorkflowOut = join(root, "claude-plan-workflow.out");
  const planWorkflowErr = join(root, "claude-plan-workflow.err");
  const planWorkflowReceipt = join(root, "claude-plan-workflow.jsonl");
  const planWorkflowSpawn = () => fakeChild((child) => {
    child.stdin.on("end", () => {
      child.stdout.end(claudeStreamResult({ result: "Plan workflow is ready; use ExitPlanMode to continue." }));
      child.stderr.end();
      queueMicrotask(() => child.emit("close", 0, null));
    });
    child.stdin.resume();
  });
  assert.equal(await run({ ...MODE_FIXTURES[2], brief, cwd: root, out: planWorkflowOut, err: planWorkflowErr, expectOutputs: [token], timeout: 2, dryRun: false }, {
    spawn: planWorkflowSpawn, stderr: memoryWriter().stream,
    env: { SECOND_OPINION_RECEIPT: planWorkflowReceipt },
  }), 4);
  assert.equal(readFileSync(planWorkflowOut, "utf8").includes("ExitPlanMode"), true);
  assert.deepEqual(receiptLines(planWorkflowReceipt).map((row) => [row.requestedMode, row.effectiveMode, row.exit, row.outputCheckStatus]), [["plan", "plan", 4, "missing"]]);
});

const H17_TOKENS = ["TOKEN_ONE", "TOKEN_TWO", "TOKEN_THREE", "TOKEN_FOUR", "TOKEN_FIVE", "TOKEN_SIX"];
function matchedTokenSpawn(tokens = H17_TOKENS) {
  return () => fakeChild((child) => {
    child.stdin.on("end", () => {
      child.stdout.end(tokens.join("\n"));
      queueMicrotask(() => child.emit("close", 0, null));
    });
    child.stdin.resume();
  });
}
async function expectedFileReceipt(expectFile, stem, extraArgs = []) {
  const receipt = join(root, `${stem}.jsonl`);
  const options = parseCli([
    "--vendor", "codex", "--brief", brief, "--out", join(root, `${stem}.out`),
    "--expect-output-file", expectFile, ...extraArgs,
  ], root);
  assert.equal(await run(options, {
    spawn: matchedTokenSpawn(), stderr: memoryWriter().stream,
    env: { SECOND_OPINION_RECEIPT: receipt },
  }), 0);
  return receiptLines(receipt)[0];
}

test("omitting --operation produces the same text argv as an explicit text operation", async () => {
  const invoke = async (operationArgs) => {
    const stdout = memoryWriter(), stderr = memoryWriter();
    assert.equal(await executeCli([
      "--vendor", "codex", ...operationArgs, "--brief", brief, "--dry-run",
    ], { cwd: root, stdout: stdout.stream, stderr: stderr.stream, env: {} }), 0, stderr.value());
    return JSON.parse(stdout.value());
  };
  assert.deepEqual(await invoke([]), await invoke(["--operation", "text"]));
});

test("an omitted operation is recorded as text in the receipt", async () => {
  const receipt = join(root, "omitted-operation.jsonl");
  assert.equal(await executeCli([
    "--vendor", "codex", "--brief", brief, "--dry-run",
  ], { cwd: root, stdout: memoryWriter().stream, stderr: memoryWriter().stream, env: { SECOND_OPINION_RECEIPT: receipt } }), 0);
  assert.equal(receiptLines(receipt)[0].operation, "text");
});

test("an omitted operation with --input is rejected as a text call", () => {
  assert.throws(() => parseCli([
    "--vendor", "codex", "--brief", brief, "--input", input1,
  ], root), /--input is supported only for image-analyze/);
});

test("--expect-output-file preserves six LF-delimited tokens in receipt order", async () => {
  const expectFile = join(root, "expect-lf.txt");
  writeFileSync(expectFile, `  ${H17_TOKENS[0]}  \n\n${H17_TOKENS[1]}\n \t \n${H17_TOKENS.slice(2).join("\n")}\n`, "utf8");
  const row = await expectedFileReceipt(expectFile, "expect-lf");
  assert.deepEqual(row.outputChecks, H17_TOKENS.map((token) => ({ token, status: "matched" })));
});

test("--expect-output-file accepts UTF-8 BOM, CRLF, and a trailing newline", async () => {
  const expectFile = join(root, "expect-windows.txt");
  writeFileSync(expectFile, Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf]),
    Buffer.from(`${H17_TOKENS.join("\r\n")}\r\n`, "utf8"),
  ]));
  const row = await expectedFileReceipt(expectFile, "expect-windows");
  assert.deepEqual(row.outputChecks, H17_TOKENS.map((token) => ({ token, status: "matched" })));
});

test("--expect-output-file applies whitespace, length, and count validation", () => {
  const fixtures = [
    // Each rejection names the flag the caller used and the failing token, so a
    // twelve-line file does not have to be bisected by hand.
    ["expect-space.txt", "GOOD_ONE\nBAD TOKEN\n", /^--expect-output-file token 2 "BAD TOKEN" must be a 1 to 1024 character ASCII token without whitespace$/],
    ["expect-non-ascii.txt", "토큰\n", /^--expect-output-file token 1 "토큰" must be .* ASCII token without whitespace$/],
    ["expect-long.txt", `${"x".repeat(1025)}\n`, /^--expect-output-file token 1 "x{40}…" must be a 1 to 1024 character/],
    ["expect-many.txt", `${Array.from({ length: 13 }, (_value, index) => `TOKEN_${index}`).join("\n")}\n`, /^--expect-output-file may contain at most 12 tokens \(found 13\)$/],
    ["expect-invalid-utf8.txt", Buffer.from([0xc3, 0x28]), /^--expect-output-file must be a readable UTF-8 file: /],
    ["expect-missing-dir", null, /^--expect-output-file must be an existing regular file: /],
  ];
  for (const [name, contents, message] of fixtures) {
    const expectFile = join(root, name);
    if (contents === null) mkdirSync(expectFile, { recursive: true });
    else writeFileSync(expectFile, contents, "utf8");
    // Anchored against error.message: assert.throws with a bare RegExp tests
    // String(error), which carries the "CliError: " name prefix.
    assert.throws(() => parseCli([
      "--vendor", "codex", "--brief", brief, "--out", join(root, `${name}.out`), "--expect-output-file", expectFile,
    ], root), (error) => message.test(error.message), name);
  }
});

test("--expect-output-file requires --out", () => {
  const expectFile = join(root, "expect-needs-out.txt");
  writeFileSync(expectFile, "TOKEN_ONE\n", "utf8");
  assert.throws(() => parseCli([
    "--vendor", "codex", "--brief", brief, "--expect-output-file", expectFile,
  ], root), (error) => error.message === "--expect-output-file requires --out");
});

test("empty and whitespace-only --expect-output-file inputs name the rejected file", () => {
  for (const [name, contents] of [["expect-empty.txt", ""], ["expect-blank.txt", " \r\n\t\r\n"]]) {
    const expectFile = join(root, name);
    writeFileSync(expectFile, contents, "utf8");
    assert.throws(() => parseCli([
      "--vendor", "codex", "--brief", brief, "--out", join(root, `${name}.out`), "--expect-output-file", expectFile,
    ], root), (error) => /contains no tokens/.test(error.message) && error.message.includes(expectFile), name);
  }
});

test("--expect-output and --expect-output-file cannot be combined", () => {
  const expectFile = join(root, "expect-exclusive.txt");
  writeFileSync(expectFile, "TOKEN_ONE\n", "utf8");
  assert.throws(() => parseCli([
    "--vendor", "codex", "--brief", brief, "--out", join(root, "expect-exclusive.out"),
    "--expect-output", "TOKEN_TWO", "--expect-output-file", expectFile,
  ], root), /cannot both be given/);
});

test("--expect-output-file gets the same alias protection as --brief and --input", async () => {
  const expectFile = join(root, "expect-alias.txt");
  const original = `${H17_TOKENS.join("\n")}\n`;
  for (const flag of ["--out", "--err"]) {
    writeFileSync(expectFile, original, "utf8");
    const stderr = memoryWriter();
    const outputArgs = flag === "--out" ? ["--out", expectFile] : ["--out", join(root, "expect-alias.out"), "--err", expectFile];
    assert.equal(await executeCli([
      "--vendor", "codex", "--brief", brief, "--expect-output-file", expectFile, ...outputArgs,
    ], { cwd: root, stderr: stderr.stream, env: {} }), 2, flag);
    assert.match(stderr.value(), /must not equal --expect-output-file/);
    assert.equal(readFileSync(expectFile, "utf8"), original, flag);
  }
  for (const [envName, message] of [
    ["SECOND_OPINION_RECEIPT", /raw receipt sink/],
    ["SECOND_OPINION_PORTABLE_RECEIPT", /must not refer to an input or output file/],
  ]) {
    writeFileSync(expectFile, original, "utf8");
    const stderr = memoryWriter();
    assert.equal(await executeCli([
      "--vendor", "codex", "--brief", brief, "--expect-output-file", expectFile, "--out", join(root, "expect-alias.out"), "--dry-run",
    ], { cwd: root, stderr: stderr.stream, env: { [envName]: expectFile } }), 2, envName);
    assert.match(stderr.value(), message);
    assert.equal(readFileSync(expectFile, "utf8"), original, envName);
  }
  // run() is its own entry point, so a caller that bypasses parseCli must be refused there as well.
  writeFileSync(expectFile, original, "utf8");
  const stderr = memoryWriter();
  let spawned = false;
  assert.equal(await run({
    vendor: "codex", operation: "text", brief, cwd: root, out: expectFile, timeout: 2,
    expectOutputFile: expectFile, expectOutputs: H17_TOKENS, expectOutput: H17_TOKENS[0],
  }, { spawn: () => { spawned = true; throw new Error("must not spawn"); }, stderr: stderr.stream, env: {} }), 2);
  assert.equal(spawned, false);
  assert.match(stderr.value(), /must not equal --expect-output-file/);
  assert.equal(readFileSync(expectFile, "utf8"), original);
});

test("--expect-total remains caller-declared with --expect-output-file", async () => {
  const expectFile = join(root, "expect-total-file.txt");
  writeFileSync(expectFile, `${H17_TOKENS.join("\n")}\n`, "utf8");
  const row = await expectedFileReceipt(expectFile, "expect-total-file", ["--expect-total", "8"]);
  assert.equal(row.expectedTotal, 8);
  assert.equal(row.outputChecks.length, 6);
});

test("existing explicit-operation dry-run output and receipt retain the pinned baseline", async () => {
  const receipt = join(root, "h17-existing-baseline.jsonl");
  const stdout = memoryWriter(), stderr = memoryWriter();
  assert.equal(await executeCli([
    "--vendor", "codex", "--operation", "text", "--brief", brief, "--dry-run",
  ], { cwd: root, stdout: stdout.stream, stderr: stderr.stream, env: { SECOND_OPINION_RECEIPT: receipt } }), 0, stderr.value());
  assert.deepEqual(JSON.parse(stdout.value()), {
    vendor: "codex", operation: "text", requestedMode: "default", effectiveMode: "default", inputProfile: "none",
    modelRequested: null, model: null, executable: "codex", argv: ["exec", "-c", "approval_policy=\"never\"", "--skip-git-repo-check", "-"],
    stdinMode: "brief-file", cwd: root,
  });
  const row = receiptLines(receipt)[0];
  delete row.ts; delete row.durationSec; delete row.pid;
  assert.deepEqual(row, {
    schemaVersion: 1, transport: "cli", vendor: "codex", provider: null, operation: "text",
    requestedMode: "default", effectiveMode: "default", inputProfile: "none", modelRequested: null, model: null, reportedModel: null,
    effort: null, modelReported: "none", effortRequested: null, truncatedSuspected: null, promptSource: null,
    promptBytes: 0, finish_reason: null, finishReason: null, incomplete_details: null, lensId: null, exit: 0,
    invoked: false, cwd: root, outPath: null, errPath: null, argv: ["exec", "-c", "approval_policy=\"never\"", "--skip-git-repo-check", "-"],
    executable: "codex", vendorUsage: null, vendorUsageStatus: "not-invoked", outputCheckStatus: "not-requested",
    outputChecks: null, expectedTotal: null, hostIsolation: { argv: ["-c", "approval_policy=\"never\""], env: [] },
    isolationNotice: "격리 없음", attempts: 0, attemptWaitsMs: [],
    successfulAttempt: null, completionTokenLimit: { requested: null, status: "not-applicable-cli" },
    failureClass: null, failureActor: null, remedy: null,
  });
  assert.match(usageText(), /\[--operation <op>\]/);
  assert.match(usageText(), /--expect-output-file/);
});

test("repeated --expect-output preserves order, requires every token, and rejects a thirteenth", async () => {
  const ordered = ["FIRST_TOKEN", "SECOND_TOKEN", "THIRD_TOKEN"];
  assert.match(usageText(), /max 1024 chars/);
  for (const url of [
    new URL("../skills/second-opinion/references/receipts-and-internals.md", import.meta.url),
    new URL("../skills/second-opinion/SKILL.md", import.meta.url),
    new URL("../skills/second-opinion/references/adapter-antigravity.md", import.meta.url),
    new URL("../../../CHANGELOG.md", import.meta.url),
  ]) assert.match(readFileSync(url, "utf8"), /1024/);
  const parsed = parseCli([
    "--vendor", "codex", "--operation", "text", "--brief", brief, "--out", join(root, "ordered.out"),
    ...ordered.flatMap((token) => ["--expect-output", token]),
  ], root);
  assert.equal(parsed.expectOutput, ordered[0], "single-token integration surface remains available");
  assert.deepEqual(parsed.expectOutputs, ordered);
  assert.throws(() => parseCli([
    "--vendor", "codex", "--operation", "text", "--brief", brief, "--out", join(root, "too-many.out"),
    ...Array.from({ length: 13 }, (_value, index) => ["--expect-output", `TOKEN_${index}`]).flat(),
  ], root), /at most 12 times/);
  assert.throws(() => parseCli([
    "--vendor", "codex", "--operation", "text", "--brief", brief, "--out", join(root, "too-long.out"), "--expect-output", "x".repeat(1025),
  ], root), /1 to 1024 character/);
  const inconsistent = memoryWriter();
  assert.equal(await run({ ...FIXTURES[3], brief, cwd: root, expectOutput: "FIRST_TOKEN", expectOutputs: [], dryRun: true }, {
    stderr: inconsistent.stream,
  }), 2);
  assert.match(inconsistent.value(), /expectOutputs/);
  const malformed = memoryWriter();
  assert.equal(await run({ ...FIXTURES[3], brief, cwd: root, expectOutputs: "FIRST_TOKEN", dryRun: true }, {
    stderr: malformed.stream,
  }), 2);
  assert.match(malformed.value(), /expectOutputs/);

  const allOut = join(root, "ordered-all.out");
  const partialOut = join(root, "ordered-partial.out");
  const raw = join(root, "ordered-raw.jsonl");
  const portable = join(root, "ordered-portable.jsonl");
  const allSpawn = () => fakeChild((child) => {
    child.stdin.on("end", () => {
      child.stdout.write("FIRST_TOKEN\nSECOND_");
      child.stdout.end("TOKEN\nTHIRD_TOKEN");
      queueMicrotask(() => child.emit("close", 0, null));
    });
    child.stdin.resume();
  });
  const partialSpawn = () => fakeChild((child) => {
    child.stdin.on("end", () => {
      child.stdout.write("FIRST_TOKEN\nTHIRD_");
      child.stdout.end("TOKEN");
      queueMicrotask(() => child.emit("close", 0, null));
    });
    child.stdin.resume();
  });
  assert.equal(await run({ ...FIXTURES[3], brief, cwd: root, timeout: 2, out: allOut, expectOutputs: ordered, dryRun: false }, {
    spawn: allSpawn, stderr: memoryWriter().stream, env: { SECOND_OPINION_RECEIPT: raw, SECOND_OPINION_PORTABLE_RECEIPT: portable },
  }), 0);
  const stderr = memoryWriter();
  assert.equal(await run({ ...FIXTURES[3], brief, cwd: root, timeout: 2, out: partialOut, expectOutputs: ordered, dryRun: false }, {
    spawn: partialSpawn, stderr: stderr.stream, env: { SECOND_OPINION_RECEIPT: raw, SECOND_OPINION_PORTABLE_RECEIPT: portable },
  }), 4);
  assert.match(stderr.value(), /SECOND_TOKEN/);
  assert.doesNotMatch(stderr.value(), /FIRST_TOKEN|THIRD_TOKEN/);
  const expectedChecks = [
    [{ token: "FIRST_TOKEN", status: "matched" }, { token: "SECOND_TOKEN", status: "matched" }, { token: "THIRD_TOKEN", status: "matched" }],
    [{ token: "FIRST_TOKEN", status: "matched" }, { token: "SECOND_TOKEN", status: "missing" }, { token: "THIRD_TOKEN", status: "matched" }],
  ];
  assert.deepEqual(receiptLines(raw).map((row) => row.outputChecks), expectedChecks);
  assert.deepEqual(receiptLines(portable).map((row) => row.outputChecks), expectedChecks);
  assert.deepEqual(receiptLines(raw).map((row) => [row.exit, row.outputCheckStatus]), [[0, "matched"], [4, "missing"]]);
  assert.deepEqual(receiptLines(portable).map((row) => [row.exit, row.outputCheckStatus]), [[0, "matched"], [4, "missing"]]);
});

test("output checks retain observed matches when the vendor exits unsuccessfully", async () => {
  const tokens = ["FIRST_TOKEN", "SECOND_TOKEN", "THIRD_TOKEN"];
  const raw = join(root, "failed-output-checks-raw.jsonl");
  const portable = join(root, "failed-output-checks-portable.jsonl");
  const partialFailure = () => fakeChild((child) => {
    child.stdin.on("end", () => {
      child.stdout.end("FIRST_TOKEN\nTHIRD_TOKEN");
      queueMicrotask(() => child.emit("close", 1, null));
    });
    child.stdin.resume();
  });
  assert.equal(await run({ ...FIXTURES[3], brief, cwd: root, timeout: 2, out: join(root, "failed-output-checks.out"), expectOutputs: tokens, dryRun: false }, {
    spawn: partialFailure, stderr: memoryWriter().stream, env: { SECOND_OPINION_RECEIPT: raw, SECOND_OPINION_PORTABLE_RECEIPT: portable },
  }), 1);
  const expected = [{ token: "FIRST_TOKEN", status: "matched" }, { token: "SECOND_TOKEN", status: "missing" }, { token: "THIRD_TOKEN", status: "matched" }];
  for (const path of [raw, portable]) {
    const [row] = receiptLines(path);
    assert.deepEqual(row.outputChecks, expected);
    assert.equal(row.outputCheckStatus, "not-evaluated");
  }
});

const USAGE_SESSION = "12345678-1234-1234-1234-123456789abc";
const USAGE_TOKENS = { input_tokens: 100, cached_input_tokens: 60, output_tokens: 20, reasoning_output_tokens: 8, total_tokens: 120 };
function tokenCountEvent(tokens = USAGE_TOKENS, { contextWindow = 128000, quota = 45, includeQuota = true } = {}) {
  const payload = { type: "token_count", info: { total_token_usage: tokens, model_context_window: contextWindow } };
  if (includeQuota) payload.rate_limits = { primary: { used_percent: quota } };
  return JSON.stringify({ type: "event_msg", payload });
}
function rolloutPath(codexHome, sessionId = USAGE_SESSION, suffix = "one") {
  const path = join(codexHome, "sessions", "2026", "07", "21", `rollout-${suffix}-${sessionId}.jsonl`);
  mkdirSync(dirname(path), { recursive: true });
  return path;
}
function writeRollout(codexHome, lines, sessionId = USAGE_SESSION, suffix = "one") {
  const path = rolloutPath(codexHome, sessionId, suffix);
  writeFileSync(path, `${lines.join("\n")}\n`);
  return path;
}
function usageSpawn(stderrText) {
  return () => fakeChild((child) => {
    child.stdin.on("end", () => {
      child.stderr.end(stderrText);
      child.stdout.end();
      setTimeout(() => child.emit("close", 0, null), 5);
    });
    child.stdin.resume();
  });
}
async function runForUsage({ codexHome, vendor = "codex", errText = `session id: ${USAGE_SESSION}\n`, invoked = true } = {}) {
  const usageRoot = makeTempDir("second-opinion-usage-");
  const receipt = join(usageRoot, "receipt.jsonl");
  const err = join(usageRoot, "vendor.err");
  const options = { ...FIXTURES[vendor === "codex" ? 0 : 3], brief, cwd: root, timeout: 2, err, dryRun: !invoked };
  const deps = { stderr: memoryWriter().stream, env: { SECOND_OPINION_RECEIPT: receipt, CODEX_HOME: codexHome } };
  if (invoked) deps.spawn = usageSpawn(errText);
  assert.equal(await run(options, deps), 0);
  return receiptLines(receipt)[0];
}

test("vendor usage reads the last valid token_count from CODEX_HOME and preserves optional fields", async () => {
  const codexHome = makeTempDir("second-opinion-codex-home-");
  writeRollout(codexHome, ["{broken json", tokenCountEvent({ ...USAGE_TOKENS, total_tokens: 111 }), tokenCountEvent()]);
  const row = await runForUsage({ codexHome });
  assert.equal(row.vendorUsageStatus, "ok");
  assert.deepEqual(row.vendorUsage, {
    source: "codex-rollout", inputTokens: 100, cachedInputTokens: 60, outputTokens: 20,
    reasoningOutputTokens: 8, totalTokens: 120, contextWindow: 128000, quotaUsedPercent: 45,
  });
  assert.equal(row.schemaVersion, 1);
});

test("vendor usage falls back to ~/.codex when CODEX_HOME is unset", async () => {
  const temporaryHome = makeTempDir("second-opinion-home-");
  const previous = { CODEX_HOME: process.env.CODEX_HOME, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  try {
    delete process.env.CODEX_HOME;
    process.env.HOME = temporaryHome;
    process.env.USERPROFILE = temporaryHome;
    const codexHome = join(homedir(), ".codex");
    writeRollout(codexHome, [tokenCountEvent()]);
    const row = await runForUsage({ codexHome: undefined });
    assert.equal(row.vendorUsageStatus, "ok");
    assert.equal(row.vendorUsage.totalTokens, 120);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(temporaryHome, { recursive: true, force: true });
  }
});

test("vendor usage rejects ambiguous rollout files and ignores a stale pre-invocation stderr", async () => {
  const codexHome = makeTempDir("second-opinion-codex-home-");
  writeRollout(codexHome, [tokenCountEvent()]);
  writeRollout(codexHome, [tokenCountEvent()], USAGE_SESSION, "two");
  const ambiguous = await runForUsage({ codexHome });
  assert.equal(ambiguous.vendorUsage, null);
  assert.equal(ambiguous.vendorUsageStatus, "ambiguous-rollout-file");
  const staleHome = makeTempDir("second-opinion-codex-home-");
  writeRollout(staleHome, [tokenCountEvent({ input_tokens: 1000000, cached_input_tokens: 1000000, output_tokens: 1000000, reasoning_output_tokens: 1000000, total_tokens: 1000000 })]);
  const staleRoot = makeTempDir("second-opinion-usage-stale-");
  const staleReceipt = join(staleRoot, "receipt.jsonl");
  const staleErr = join(staleRoot, "stale.err");
  writeFileSync(staleErr, `session id: ${USAGE_SESSION}\n`);
  assert.equal(await run({ ...FIXTURES[0], brief, cwd: root, timeout: 2, err: staleErr, dryRun: true }, {
    stderr: memoryWriter().stream,
    env: { SECOND_OPINION_RECEIPT: staleReceipt, CODEX_HOME: staleHome },
  }), 0);
  const [notInvoked] = receiptLines(staleReceipt);
  assert.equal(notInvoked.vendorUsage, null);
  assert.equal(notInvoked.vendorUsageStatus, "not-invoked");
});

test("vendor usage validates IDs, files, tokens, and optional quota independently", async () => {
  const invalidIdHome = makeTempDir("second-opinion-codex-home-");
  writeRollout(invalidIdHome, [tokenCountEvent()]);
  const invalidId = await runForUsage({ codexHome: invalidIdHome, errText: "session id: ../../*.jsonl\n" });
  assert.equal(invalidId.vendorUsageStatus, "no-session-id");

  const regularHome = makeTempDir("second-opinion-codex-home-");
  mkdirSync(rolloutPath(regularHome), { recursive: true });
  const nonRegular = await runForUsage({ codexHome: regularHome });
  assert.equal(nonRegular.vendorUsageStatus, "not-regular-file");

  for (const [index, tokens] of [
    { ...USAGE_TOKENS, input_tokens: "100" },
    { cached_input_tokens: 60, output_tokens: 20, reasoning_output_tokens: 8, total_tokens: 120 },
    { ...USAGE_TOKENS, total_tokens: null },
  ].entries()) {
    const invalidHome = makeTempDir("second-opinion-codex-home-");
    writeRollout(invalidHome, [tokenCountEvent(tokens)], USAGE_SESSION, String(index));
    const row = await runForUsage({ codexHome: invalidHome });
    assert.equal(row.vendorUsageStatus, "invalid-token-fields");
  }
  const infiniteHome = makeTempDir("second-opinion-codex-home-");
  writeFileSync(rolloutPath(infiniteHome), "{\"payload\":{\"type\":\"token_count\",\"info\":{\"total_token_usage\":{\"input_tokens\":1e400,\"cached_input_tokens\":60,\"output_tokens\":20,\"reasoning_output_tokens\":8,\"total_tokens\":120}}}}\n");
  const infinite = await runForUsage({ codexHome: infiniteHome });
  assert.equal(infinite.vendorUsageStatus, "invalid-token-fields");
  const quotaHome = makeTempDir("second-opinion-codex-home-");
  writeRollout(quotaHome, [tokenCountEvent(USAGE_TOKENS, { contextWindow: "128000", includeQuota: false })]);
  const quota = await runForUsage({ codexHome: quotaHome });
  assert.equal(quota.vendorUsageStatus, "ok");
  assert.equal(quota.vendorUsage.contextWindow, null);
  assert.equal(quota.vendorUsage.quotaUsedPercent, null);
});

test("vendor usage statuses fail open for unsupported vendors, missing sources, and oversized rollouts", async () => {
  const codexHome = makeTempDir("second-opinion-codex-home-");
  const unsupported = await runForUsage({ codexHome, vendor: "agy" });
  assert.equal(unsupported.vendorUsageStatus, "unsupported-vendor");

  const noRollout = await runForUsage({ codexHome });
  assert.equal(noRollout.vendorUsageStatus, "no-rollout-file");

  const atLimitHome = makeTempDir("second-opinion-codex-home-");
  const atLimit = writeRollout(atLimitHome, [tokenCountEvent()]);
  truncateSync(atLimit, 64 * 1024 * 1024);
  const withinLimit = await runForUsage({ codexHome: atLimitHome });
  assert.equal(withinLimit.vendorUsageStatus, "ok");

  const tooLargeHome = makeTempDir("second-opinion-codex-home-");
  const large = rolloutPath(tooLargeHome);
  writeFileSync(large, "x");
  truncateSync(large, 64 * 1024 * 1024 + 1);
  const tooLarge = await runForUsage({ codexHome: tooLargeHome });
  assert.equal(tooLarge.vendorUsageStatus, "file-too-large");
});

test("vendor usage records no-token-count and read-failed without affecting dispatch", async () => {
  const noTokenHome = makeTempDir("second-opinion-codex-home-");
  writeRollout(noTokenHome, ["{\"payload\":{\"type\":\"other\"}}"]);
  const noToken = await runForUsage({ codexHome: noTokenHome });
  assert.equal(noToken.vendorUsage, null);
  assert.equal(noToken.vendorUsageStatus, "no-token-count");

  const failedRoot = makeTempDir("second-opinion-usage-read-failed-");
  const failedReceipt = join(failedRoot, "receipt.jsonl");
  const failedErr = join(failedRoot, "vendor.err");
  const readFailureSpawn = () => fakeChild((child) => {
    child.stdin.on("end", () => {
      child.stdout.end();
      child.stderr.end();
      rmSync(failedErr, { force: true });
      queueMicrotask(() => child.emit("close", 0, null));
    });
    child.stdin.resume();
  });
  assert.equal(await run({ ...FIXTURES[0], brief, cwd: root, timeout: 2, err: failedErr, dryRun: false }, {
    spawn: readFailureSpawn,
    stderr: memoryWriter().stream,
    env: { SECOND_OPINION_RECEIPT: failedReceipt },
  }), 0);
  const [readFailed] = receiptLines(failedReceipt);
  assert.equal(readFailed.vendorUsage, null);
  assert.equal(readFailed.vendorUsageStatus, "read-failed");
});

test("P0: receipt paths matching --out or --err are rejected before output opens", async () => {
  const shared = join(root, "p0", "receipt.jsonl");
  mkdirSync(dirname(shared), { recursive: true });
  const original = "{\"one\":1}\n{\"two\":2}\n{\"three\":3}\n";
  for (const flag of ["--out", "--err"]) {
    writeFileSync(shared, original);
    await withReceipt(shared, async () => {
      const stderr = memoryWriter();
      const status = await executeCli(["--vendor", "codex", "--operation", "text", "--brief", brief, flag, shared], { cwd: root, stderr: stderr.stream });
      assert.equal(status, 2);
      assert.match(stderr.value(), /raw receipt sink/);
    });
    assert.equal(readFileSync(shared, "utf8"), original);
  }
  if (process.platform === "win32") {
    const equivalent = shared.replace(/\\/g, "/").toUpperCase();
    writeFileSync(shared, original);
    await withReceipt(shared, async () => {
      assert.equal(await executeCli(["--vendor", "codex", "--operation", "text", "--brief", brief, "--out", equivalent], { cwd: root, stderr: memoryWriter().stream }), 2);
    });
    assert.equal(readFileSync(shared, "utf8"), original);
  }
});

test("P2: a missing win32 receipt still conflicts with case- and separator-variant --out", { skip: process.platform !== "win32" }, async () => {
  const receipt = join(root, "p2-missing-receipt", "receipt.jsonl");
  const equivalentOut = receipt.replace(/\\/g, "/").toUpperCase();
  assert.equal(existsSync(receipt), false);
  let spawned = false;
  await withReceipt(receipt, async () => {
    const status = await executeCli(["--vendor", "codex", "--operation", "text", "--brief", brief, "--out", equivalentOut], {
      cwd: root,
      spawn: () => { spawned = true; throw new Error("must not spawn after receipt conflict"); },
      stderr: memoryWriter().stream,
    });
    assert.equal(status, 2);
  });
  assert.equal(spawned, false);
  assert.equal(existsSync(receipt), false);
});

test("P0: run normalizes direct relative paths before receipt conflict checks and receipt recording", async () => {
  const p0Root = join(root, "p0-direct-relative");
  const receipt = join(p0Root, "receipt.jsonl");
  const out = join(p0Root, "vendor.out");
  const err = join(p0Root, "vendor.err");
  const receiptRelative = relative(process.cwd(), receipt);
  const original = "{\"one\":1}\n{\"two\":2}\n{\"three\":3}\n";
  mkdirSync(p0Root, { recursive: true });
  writeFileSync(receipt, original);
  let spawned = false;
  assert.equal(await run({ ...FIXTURES[0], brief: relative(process.cwd(), brief), cwd: root, timeout: 2, out: receiptRelative, err: relative(process.cwd(), err), dryRun: false }, {
    spawn: () => { spawned = true; throw new Error("must not spawn on receipt conflict"); },
    stderr: memoryWriter().stream,
    env: { SECOND_OPINION_RECEIPT: receiptRelative },
  }), 2);
  assert.equal(spawned, false);
  assert.equal(readFileSync(receipt, "utf8"), original);

  const spawnFake = () => fakeChild((child) => {
    child.stdin.on("end", () => {
      child.stdout.end("vendor-output\n");
      child.stderr.end("vendor-error\n");
      queueMicrotask(() => child.emit("close", 0, null));
    });
    child.stdin.resume();
  });
  assert.equal(await run({ ...FIXTURES[0], brief: relative(process.cwd(), brief), cwd: root, timeout: 2, out: relative(process.cwd(), out), err: relative(process.cwd(), err), dryRun: false }, {
    spawn: spawnFake,
    stderr: memoryWriter().stream,
    env: { SECOND_OPINION_RECEIPT: receiptRelative },
  }), 0);
  const row = receiptLines(receipt).at(-1);
  assert.equal(relative(row.outPath, out), "");
  assert.equal(relative(row.errPath, err), "");
  assert.equal(isAbsolute(row.outPath), true);
  assert.equal(isAbsolute(row.errPath), true);
});

test("P0: a relative SECOND_OPINION_RECEIPT blocks normal CLI output", async () => {
  const receipt = join(root, "p0-relative-cli", "receipt.jsonl");
  const receiptRelative = relative(process.cwd(), receipt);
  const original = "{\"one\":1}\n{\"two\":2}\n{\"three\":3}\n";
  mkdirSync(dirname(receipt), { recursive: true });
  writeFileSync(receipt, original);
  await withReceipt(receiptRelative, async () => {
    assert.equal(await executeCli(["--vendor", "codex", "--operation", "text", "--brief", brief, "--out", receiptRelative], {
      cwd: process.cwd(), stderr: memoryWriter().stream,
    }), 2);
  });
  assert.equal(readFileSync(receipt, "utf8"), original);
});

test("P0: hardlink aliases of the receipt are rejected for both --out and --err before output opens", async (t) => {
  const receipt = join(root, "p0-hardlink", "receipt.jsonl");
  const original = "{\"one\":1}\n{\"two\":2}\n{\"three\":3}\n";
  mkdirSync(dirname(receipt), { recursive: true });
  writeFileSync(receipt, original);
  for (const flag of ["--out", "--err"]) {
    const alias = join(root, "p0-hardlink", `receipt-${flag.slice(2)}-alias.jsonl`);
    try { linkSync(receipt, alias); }
    catch (error) {
      if (LINK_SKIP_CODES.has(error?.code)) {
        t.skip("hardlinks unavailable: " + error.code);
        return;
      }
      throw error;
    }
    await withReceipt(receipt, async () => {
      assert.equal(await executeCli(["--vendor", "codex", "--operation", "text", "--brief", brief, flag, alias], { cwd: root, stderr: memoryWriter().stream }), 2);
    });
    assert.equal(readFileSync(receipt, "utf8"), original);
  }
});

test("P0: hardlink aliases of --brief and --input cannot be opened as output", async (t) => {
  const p0Root = join(root, "p0-source-hardlinks");
  const protectedBrief = join(p0Root, "brief.md");
  const protectedInput = join(p0Root, "input.png");
  const ordinaryBrief = join(p0Root, "ordinary-brief.md");
  const briefBytes = Buffer.from("중요한 사용자 데이터 — 잃어버리면 안 됨\n");
  const inputBytes = Buffer.from([0, 1, 2, 3, 255]);
  mkdirSync(p0Root, { recursive: true });
  writeFileSync(protectedBrief, briefBytes);
  writeFileSync(protectedInput, inputBytes);
  writeFileSync(ordinaryBrief, "describe this image\n");
  const cases = [
    { name: "brief", source: protectedBrief, bytes: briefBytes, args: ["--operation", "text", "--brief", protectedBrief] },
    { name: "input", source: protectedInput, bytes: inputBytes, args: ["--operation", "image-analyze", "--brief", ordinaryBrief, "--input", protectedInput] },
  ];
  for (const { name, source, bytes, args } of cases) {
    for (const flag of ["--out", "--err"]) {
      const alias = join(p0Root, `${name}-${flag.slice(2)}-alias`);
      try { linkSync(source, alias); }
      catch (error) {
        if (LINK_SKIP_CODES.has(error?.code)) {
          t.skip("hardlinks unavailable: " + error.code);
          return;
        }
        throw error;
      }
      const stderr = memoryWriter();
      const status = await executeCli(["--vendor", "codex", ...args, flag, alias], { cwd: root, stderr: stderr.stream });
      assert.equal(status, 2, `${name}/${flag}: ${stderr.value()}`);
      assert.deepEqual(readFileSync(source), bytes, `${name}/${flag} must remain byte-for-byte unchanged`);
    }
  }
});

test("P0: --input cannot alias the receipt append target", async (t) => {
  const p0Root = join(root, "p0-receipt-input");
  const input = join(p0Root, "input.png");
  const receipt = join(p0Root, "receipt-alias.jsonl");
  const original = Buffer.from([0, 1, 2, 3, 255]);
  mkdirSync(p0Root, { recursive: true });
  writeFileSync(input, original);
  try { linkSync(input, receipt); }
  catch (error) {
    if (LINK_SKIP_CODES.has(error?.code)) {
      t.skip("hardlinks unavailable: " + error.code);
      return;
    }
    throw error;
  }
  await withReceipt(receipt, async () => {
    const status = await executeCli(["--vendor", "codex", "--operation", "image-analyze", "--brief", brief, "--input", input, "--dry-run"], {
      cwd: root, stderr: memoryWriter().stream,
    });
    assert.equal(status, 2);
  });
  assert.deepEqual(readFileSync(input), original);
});

test("P0: run rejects hardlink aliases of --brief before either output opens", async (t) => {
  const p0Root = join(root, "p0-run-brief-hardlinks");
  const source = join(p0Root, "brief.md");
  const original = Buffer.from("중요한 사용자 데이터 — 잃어버리면 안 됨\n");
  mkdirSync(p0Root, { recursive: true });
  writeFileSync(source, original);
  for (const flag of ["out", "err"]) {
    const alias = join(p0Root, `${flag}-alias`);
    try { linkSync(source, alias); }
    catch (error) {
      if (LINK_SKIP_CODES.has(error?.code)) {
        t.skip("hardlinks unavailable: " + error.code);
        return;
      }
      throw error;
    }
    let spawned = false;
    const status = await run({ ...FIXTURES[0], brief: source, cwd: root, timeout: 2, [flag]: alias, dryRun: false }, {
      spawn: () => { spawned = true; throw new Error("must not spawn after alias validation failure"); },
      stderr: memoryWriter().stream,
    });
    assert.equal(status, 2);
    assert.equal(spawned, false);
    assert.deepEqual(readFileSync(source), original);
  }
});

test("P0: --out and --err cannot alias one another", async (t) => {
  const p0Root = join(root, "p0-output-hardlinks");
  const out = join(p0Root, "out.txt");
  const err = join(p0Root, "err.txt");
  const original = Buffer.from("preserve until validation\n");
  mkdirSync(p0Root, { recursive: true });
  writeFileSync(out, original);
  try { linkSync(out, err); }
  catch (error) {
    if (LINK_SKIP_CODES.has(error?.code)) {
      t.skip("hardlinks unavailable: " + error.code);
      return;
    }
    throw error;
  }
  const stderr = memoryWriter();
  const status = await executeCli(["--vendor", "codex", "--operation", "text", "--brief", brief, "--out", out, "--err", err], {
    cwd: root, stderr: stderr.stream,
  });
  assert.equal(status, 2);
  assert.match(stderr.value(), /--out and --err/);
  assert.deepEqual(readFileSync(out), original);
});

test("P3: an oversized --err file records file-too-large", async () => {
  const usageRoot = makeTempDir("second-opinion-usage-large-err-");
  const receipt = join(usageRoot, "receipt.jsonl");
  const err = join(usageRoot, "vendor.err");
  const spawnLargeErr = () => fakeChild((child) => {
    child.stdin.on("end", () => {
      child.stdout.end();
      child.stderr.end();
      truncateSync(err, 64 * 1024 * 1024 + 1);
      setTimeout(() => child.emit("close", 0, null), 5);
    });
    child.stdin.resume();
  });
  assert.equal(await run({ ...FIXTURES[0], brief, cwd: root, timeout: 2, err, dryRun: false }, {
    spawn: spawnLargeErr,
    stderr: memoryWriter().stream,
    env: { SECOND_OPINION_RECEIPT: receipt },
  }), 0);
  assert.equal(receiptLines(receipt)[0].vendorUsageStatus, "file-too-large");
});

test("P3: a directory supplied as --err is rejected before the child starts", async () => {
  const usageRoot = makeTempDir("second-opinion-usage-directory-err-");
  const receipt = join(usageRoot, "receipt.jsonl");
  const err = join(usageRoot, "vendor.err");
  mkdirSync(err);
  let spawned = false;
  const stderr = memoryWriter();
  assert.equal(await run({ ...FIXTURES[0], brief, cwd: root, timeout: 2, err, dryRun: false }, {
    spawn: () => { spawned = true; throw new Error("must not spawn when --err is a directory"); },
    stderr: stderr.stream,
    env: { SECOND_OPINION_RECEIPT: receipt },
  }), 3);
  assert.equal(spawned, false);
  assert.match(stderr.value(), /unable to open output file/);
  assert.equal(receiptLines(receipt)[0].vendorUsageStatus, "not-invoked");
});

test("P3: vendor usage retries until a delayed rollout appears", async () => {
  const codexHome = makeTempDir("second-opinion-codex-home-");
  const writerProgram = [
    'const { mkdirSync, writeFileSync } = require("node:fs");',
    'const { dirname, join } = require("node:path");',
    'const [home, sessionId, event] = process.argv.slice(1);',
    'const path = join(home, "sessions", "2026", "07", "21", `rollout-delayed-${sessionId}.jsonl`);',
    'setTimeout(() => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, event + "\\n"); }, 75);',
    'process.stdout.write("ready\\n");',
  ].join(" ");
  const writer = spawn(process.execPath, ["-e", writerProgram, codexHome, USAGE_SESSION, tokenCountEvent()], {
    stdio: ["ignore", "pipe", "pipe"], shell: false, windowsHide: true,
  });
  const writerExit = new Promise((resolve, reject) => {
    let stderr = "";
    writer.stderr.on("data", (chunk) => { stderr += chunk; });
    writer.once("error", reject);
    writer.once("close", (code) => code === 0 ? resolve() : reject(new Error(`delayed rollout writer exited ${code}: ${stderr}`)));
  });
  await new Promise((resolve, reject) => {
    writer.stdout.once("data", (chunk) => chunk.toString() === "ready\n" ? resolve() : reject(new Error(`unexpected writer readiness: ${chunk}`)));
    writer.once("error", reject);
  });
  const row = await runForUsage({ codexHome });
  await writerExit;
  assert.equal(row.vendorUsageStatus, "ok");
  assert.equal(row.vendorUsage.totalTokens, USAGE_TOKENS.total_tokens);
});

function portableValues(overrides = {}) {
  const values = {
    ts: "2026-08-12T00:00:00.000Z", vendor: "codex", operation: "text", requestedMode: "default",
    effectiveMode: "default", inputProfile: "none", modelRequested: "gpt-5.6-sol", model: "gpt-5.6-sol",
    effort: "high", exit: 0, durationSec: 0.125, invoked: true, stdoutDeclared: true, stderrDeclared: true,
    vendorUsage: {
      source: "codex-rollout", actualModels: ["gpt-5.6-sol"], inputTokens: 10, cachedInputTokens: 2,
      cacheCreationInputTokens: null, cacheReadInputTokens: null, outputTokens: 4, reasoningOutputTokens: 1,
      totalTokens: 14, totalCostUsd: null, contextWindow: 128000, quotaUsedPercent: 12.5,
    },
    vendorUsageStatus: "ok", outputCheckStatus: "not-requested", ...overrides,
  };
  return [
    values.ts, values.vendor, values.operation, values.requestedMode, values.effectiveMode, values.inputProfile,
    values.modelRequested, values.model, values.effort, values.exit, values.durationSec, values.invoked,
    values.stdoutDeclared, values.stderrDeclared, values.vendorUsage, values.vendorUsageStatus, values.outputCheckStatus,
  ];
}
async function portableModule() { return await import("./portable-receipt.mjs"); }
function successfulSpawn(capture) {
  return (_executable, _argv, options) => {
    if (capture) capture.options = options;
    return fakeChild((child) => {
      child.stdin.on("end", () => {
        child.stdout.end(); child.stderr.end();
        queueMicrotask(() => child.emit("close", 0, null));
      });
      child.stdin.resume();
    });
  };
}
function childDispatch(args, env) {
  return new Promise((resolveChild, rejectChild) => {
    const child = spawn(process.execPath, [join(scriptsDirectory, "dispatch.mjs"), ...args], {
      cwd: root, env, stdio: ["ignore", "pipe", "pipe"], shell: false, windowsHide: true,
    });
    let stdout = "", stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", rejectChild);
    child.once("close", (status, signal) => resolveChild({ status, signal, stdout, stderr }));
  });
}

test("Design E portable-only sink cumulatively appends one valid row per successful dispatch", async () => {
  const portable = join(makeTempDir("second-opinion-design-e-red-"), "portable.jsonl");
  const env = { SECOND_OPINION_PORTABLE_RECEIPT: portable };
  for (let index = 0; index < 2; index += 1) {
    assert.equal(await run({ ...FIXTURES[0], brief, cwd: root, timeout: 2, dryRun: false }, {
      spawn: successfulSpawn(), stderr: memoryWriter().stream, env,
    }), 0);
  }
  assert.equal(existsSync(portable), true, "portable-only configuration must create its independent sink");
  const rows = receiptLines(portable);
  assert.equal(rows.length, 2);
  assert.ok(rows.every((row) => row.schemaVersion === 2 && row.receiptKind === "portable"));
});

test("closed portable emitter has an exact key set and no locator input seam", async () => {
  const { buildPortableReceipt } = await portableModule();
  const pathLikeVocabulary = "D:\\private-model-name";
  const row = buildPortableReceipt(...portableValues({ model: pathLikeVocabulary }));
  assert.equal(buildPortableReceipt.length, 17);
  assert.deepEqual(Object.keys(row), [
    "schemaVersion", "receiptKind", "ts", "transport", "vendor", "provider", "operation", "requestedMode",
    "effectiveMode", "inputProfile", "modelRequested", "model", "effort", "modelReported", "reportedModel", "effortRequested",
    "truncatedSuspected", "promptSource", "promptBytes", "finish_reason", "finishReason", "incomplete_details", "lensId", "exit", "durationSec",
    "invoked", "outputDeclared", "vendorUsage", "vendorUsageStatus", "outputCheckStatus", "outputChecks", "expectedTotal", "hostIsolation", "attempts",
    "attemptWaitsMs", "successfulAttempt", "completionTokenLimit", "failureClass", "failureActor", "remedy",
  ]);
  assert.deepEqual(Object.keys(row.outputDeclared), ["stdout", "stderr"]);
  assert.deepEqual(Object.keys(row.vendorUsage), [
    "source", "actualModels", "inputTokens", "cachedInputTokens", "cacheCreationInputTokens", "cacheReadInputTokens",
    "outputTokens", "reasoningOutputTokens", "totalTokens", "totalCostUsd", "contextWindow", "quotaUsedPercent",
  ]);
  const allKeys = [row, row.outputDeclared, row.vendorUsage].flatMap((value) => Object.keys(value));
  assert.equal(allKeys.some((key) => /^(?:cwd|outPath|errPath|pid)$|(?:Path|Pid|Index|Offset)$/i.test(key)), false);
  assert.equal(row.lensId, null);
  assert.equal(row.model, pathLikeVocabulary);
  assert.equal(row.outputChecks, null);
  const source = readFileSync(new URL("./portable-receipt.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(source, /\b(?:cwd|outPath|errPath|pid)\b/);
  assert.doesNotMatch(source, /\.\.\.\s*(?:values|record|receipt|input)/);
});

test("--expect-total records the declared section count without judging it", async () => {
  const base = ["--vendor", "codex", "--operation", "text", "--brief", brief, "--out", join(root, "declared.out")];
  assert.equal(parseCli([...base, "--expect-output", "A", "--expect-total", "9"], root).expectedTotal, 9);
  assert.equal(parseCli([...base, "--expect-output", "A"], root).expectedTotal, null,
    "an unreported total stays null rather than defaulting to a count");

  // A declared total with zero registered tokens leaves outputChecks null, where
  // `total > null?.length` reads false and a partial registration reads as full.
  assert.throws(() => parseCli([...base, "--expect-total", "9"], root), /requires at least one --expect-output/);
  for (const bad of ["0", "-1", "2.5", "1001", "nine"]) {
    assert.throws(() => parseCli([...base, "--expect-output", "A", "--expect-total", bad], root),
      /--expect-total must be an integer from 1 to 1000/, `rejects ${bad}`);
  }

  // The case this exists for: every registered token matched, yet fewer were
  // registered than existed. The aggregate still reads matched; only the pair tells.
  const raw = join(root, "declared-raw.jsonl");
  const portable = join(root, "declared-portable.jsonl");
  const partial = () => fakeChild((child) => {
    child.stdin.on("end", () => {
      child.stdout.end("FIRST_TOKEN");
      queueMicrotask(() => child.emit("close", 0, null));
    });
    child.stdin.resume();
  });
  assert.equal(await run({
    ...FIXTURES[3], brief, cwd: root, timeout: 2, out: join(root, "declared-run.out"),
    expectOutputs: ["FIRST_TOKEN"], expectedTotal: 3, dryRun: false,
  }, {
    spawn: partial, stderr: memoryWriter().stream,
    env: { SECOND_OPINION_RECEIPT: raw, SECOND_OPINION_PORTABLE_RECEIPT: portable },
  }), 0, "a partial registration still succeeds");
  for (const path of [raw, portable]) {
    const [row] = receiptLines(path);
    assert.equal(row.expectedTotal, 3, "the declared total is recorded verbatim");
    assert.deepEqual(row.outputChecks, [{ token: "FIRST_TOKEN", status: "matched" }]);
    assert.equal(row.outputCheckStatus, "matched", "the aggregate keeps its established meaning");
    assert.ok(row.expectedTotal > row.outputChecks.length, "the pair exposes the partial registration");
  }

  // An unreported call keeps the field present and null in both sinks.
  const quietRaw = join(root, "undeclared-raw.jsonl");
  const quietPortable = join(root, "undeclared-portable.jsonl");
  assert.equal(await run({
    ...FIXTURES[3], brief, cwd: root, timeout: 2, out: join(root, "undeclared-run.out"), dryRun: false,
  }, {
    spawn: partial, stderr: memoryWriter().stream,
    env: { SECOND_OPINION_RECEIPT: quietRaw, SECOND_OPINION_PORTABLE_RECEIPT: quietPortable },
  }), 0);
  for (const path of [quietRaw, quietPortable]) {
    const [row] = receiptLines(path);
    assert.ok("expectedTotal" in row, "the field is always present");
    assert.equal(row.expectedTotal, null, "an unreported total is null, not zero and not absent");
  }

  // Equal is the full-registration case and must stay accepted on both entry points.
  // Without this, loosening the comparison to <= passes every other test while
  // rejecting exactly the calls that registered everything they declared.
  assert.equal(parseCli([...base, "--expect-output", "A", "--expect-output", "B", "--expect-total", "2"], root).expectedTotal, 2);
  // Accepted boundaries, not only rejected ones: widening or narrowing the range
  // silently turns legitimate declarations into exit 2 otherwise.
  assert.equal(parseCli([...base, "--expect-output", "A", "--expect-total", "1"], root).expectedTotal, 1);
  assert.equal(parseCli([...base, "--expect-output", "A", "--expect-total", "1000"], root).expectedTotal, 1000);
  const equalAccepted = memoryWriter();
  assert.equal(await run({
    ...FIXTURES[3], brief, cwd: root, out: join(root, "equal.out"), dryRun: true,
    expectOutputs: ["A", "B"], expectOutput: "A", expectedTotal: 2,
  }, { stderr: equalAccepted.stream, stdout: memoryWriter().stream }), 0,
    "a declared total equal to the registered count is a full registration, not a violation");
  // parseCli is not the only entry point. run() is exported and called directly, so
  // the same contract has to hold there: an unchecked value either reads as a full
  // registration or throws inside the portable emitter, dropping the whole row.
  for (const bad of [
    { expectedTotal: 3 },
    { expectOutputs: ["A"], expectOutput: "A", expectedTotal: 2.5 },
    { expectOutputs: ["A"], expectOutput: "A", expectedTotal: 0 },
    { expectOutputs: ["A"], expectOutput: "A", expectedTotal: 1001 },
    { expectOutputs: ["A", "B"], expectOutput: "A", expectedTotal: 1 },
  ]) {
    const rejected = memoryWriter();
    assert.equal(await run({ ...FIXTURES[3], brief, cwd: root, out: join(root, "direct.out"), dryRun: true, ...bad }, {
      stderr: rejected.stream,
    }), 2, `run() rejects ${JSON.stringify(bad)}`);
    assert.match(rejected.value(), /expectedTotal/);
  }
  // The reading rule has to live where callers look, or each consumer invents one.
  assert.match(usageText(), /--expect-total/);
  for (const url of [
    new URL("../skills/second-opinion/references/receipts-and-internals.md", import.meta.url),
    new URL("../skills/second-opinion/SKILL.md", import.meta.url),
  ]) {
    const text = readFileSync(url, "utf8");
    assert.match(text, /expect-total/);
    // The rule itself, not just the flag name: a cleanup that drops these sentences
    // removes the reason no derived coverage field was added.
    assert.match(text, /outputChecks[.?]+length/, `${url} states what to compare against`);
    assert.match(text, /전건|full registration|as many tokens as sections it declared|신고한 (?:구획 )?수만큼 token을? 등록/, `${url} names the equal reading`);
    assert.match(text, /부분|only some of them/, `${url} names the greater reading`);
  }
});

test("the token-file form and the operation and mode defaults are taught where callers read", () => {
  // Same guard as --expect-total above, for the same reason: a flag that only the
  // help mentions is a flag the caller never learns exists. The rules pinned here
  // are the ones a caller cannot derive from the flag name — that the two token
  // sources are exclusive, that omitting --operation is text rather than a
  // guess at the operation, and that --mode is omitted rather than set to a
  // "default" value. The last one is here because the help taught --operation's
  // omission beside --brief and left its sibling silent, and a caller who read
  // that line reached for --mode default and got a validation error.
  for (const pattern of [/--expect-output-file/, /Omit --operation/, /Omit --mode/]) assert.match(usageText(), pattern);
  for (const url of [
    new URL("../skills/second-opinion/references/receipts-and-internals.md", import.meta.url),
    new URL("../skills/second-opinion/SKILL.md", import.meta.url),
  ]) {
    const text = readFileSync(url, "utf8");
    assert.match(text, /expect-output-file/, `${url} names the token-file flag`);
    assert.match(text, /함께 (?:줄 수는? 없다|주면 거절)|cannot be combined/, `${url} states that the two sources are exclusive`);
  }
  // The invocation form lives in SKILL.md, so the operation default is pinned there
  // rather than in the READMEs, which never show a --operation argument at all.
  const skill = readFileSync(new URL("../skills/second-opinion/SKILL.md", import.meta.url), "utf8");
  assert.match(skill, /`--operation`은 생략하면 `text`/, "SKILL.md states the operation default");
  assert.match(skill, /`--input`을 주면 추론하지 않고 거절/, "SKILL.md states that omission is not read as an image call");
  assert.match(skill, /`--mode default`는 생략과 같은 뜻으로 읽히지 않고 거절된다/, "SKILL.md states that --mode default is rejected, not an alias for omission");
});

test("portable output checks share the twelve-item boundary and bound token text", async () => {
  const { buildPortableReceipt } = await portableModule();
  const trailing = ["cli", null, null, 1, 1, [0], { requested: null, status: "not-applicable-cli" }, null, null, null, {}];
  const checks = Array.from({ length: 12 }, (_value, index) => ({ token: `TOKEN_${index}`, status: "matched" }));
  assert.deepEqual(buildPortableReceipt(...portableValues(), ...trailing, checks).outputChecks, checks);
  assert.throws(() => buildPortableReceipt(...portableValues(), ...trailing, [...checks, { token: "TOKEN_12", status: "matched" }]));
  assert.throws(() => buildPortableReceipt(...portableValues(), ...trailing, [{ token: "x".repeat(1025), status: "matched" }]));
});

test("portable call site passes declarations but not live locator values", async () => {
  const evidenceRoot = makeTempDir("second-opinion-portable-seam-");
  const portable = join(evidenceRoot, "portable.jsonl");
  const privateOut = join(evidenceRoot, "private-out.txt");
  const privateErr = join(evidenceRoot, "private-err.txt");
  const privateWorkspace = join(evidenceRoot, "private-workspace");
  mkdirSync(privateWorkspace);
  assert.equal(await run({
    ...FIXTURES[0], brief, cwd: privateWorkspace, out: privateOut, err: privateErr, timeout: 2, dryRun: true,
  }, { stderr: memoryWriter().stream, env: { SECOND_OPINION_PORTABLE_RECEIPT: portable } }), 0);
  const row = receiptLines(portable)[0];
  const leaves = (value) => value && typeof value === "object" ? Object.values(value).flatMap(leaves) : [value];
  for (const value of [privateWorkspace, privateOut, privateErr, process.pid]) assert.equal(leaves(row).includes(value), false, String(value));
  assert.deepEqual(row.outputDeclared, { stdout: true, stderr: true });
});

test("a 1025-character caller model preserves raw evidence and degrades only portable model fields", async () => {
  const evidenceRoot = makeTempDir("second-opinion-portable-vocabulary-");
  const controlRaw = join(evidenceRoot, "control-raw.jsonl");
  const raw = join(evidenceRoot, "raw.jsonl");
  const portable = join(evidenceRoot, "portable.jsonl");
  const model = "m".repeat(1025);
  const options = { ...FIXTURES[0], brief, cwd: root, model, timeout: 2, dryRun: true };

  const rawOnlyExit = await run(options, {
    stderr: memoryWriter().stream,
    env: { SECOND_OPINION_RECEIPT: controlRaw },
  });
  const dualExit = await run(options, {
    stderr: memoryWriter().stream,
    env: { SECOND_OPINION_RECEIPT: raw, SECOND_OPINION_PORTABLE_RECEIPT: portable },
  });

  assert.equal(rawOnlyExit, 0);
  assert.equal(dualExit, rawOnlyExit, "adding the portable sink must not change dispatch exit");
  assert.equal(receiptLines(raw).length, 1);
  assert.equal(receiptLines(portable).length, 1);
  assert.equal(receiptLines(raw)[0].modelRequested, model, "raw v1 keeps its caller vocabulary bytes");
  assert.equal(receiptLines(raw)[0].model, model, "raw v1 model remains unchanged");
  assert.equal(receiptLines(portable)[0].modelRequested, null);
  assert.equal(receiptLines(portable)[0].model, null);
});

test("preparePortableUsage accepts grok-result-json", async () => {
  const { preparePortableUsage } = await portableModule();
  const prepared = preparePortableUsage({
    source: "grok-result-json",
    inputTokens: 3,
    outputTokens: 1,
    totalTokens: 4,
  }, "ok");
  assert.equal(prepared.status, "ok");
  assert.equal(prepared.usage.source, "grok-result-json");
  assert.equal(prepared.usage.inputTokens, 3);
});

test("malformed optional usage degrades to a closed marker and keeps a valid row", async () => {
  const { appendPortableReceipt, buildPortableReceipt, preparePortableUsage } = await portableModule();
  const prepared = preparePortableUsage({ source: "codex-rollout", inputTokens: { malformed: true } }, "ok");
  assert.deepEqual(prepared, { usage: null, status: "invalid-token-fields" });
  const row = buildPortableReceipt(...portableValues({ vendorUsage: prepared.usage, vendorUsageStatus: prepared.status }));
  assert.equal(row.vendorUsage, null);
  assert.equal(row.vendorUsageStatus, "invalid-token-fields");
  const target = join(makeTempDir("second-opinion-degraded-"), "portable.jsonl");
  appendPortableReceipt(target, row);
  assert.deepEqual(receiptLines(target), [row]);
});

test("dual sinks each append one independent row", async () => {
  const evidenceRoot = makeTempDir("second-opinion-dual-sink-");
  const raw = join(evidenceRoot, "raw.jsonl"), portable = join(evidenceRoot, "portable.jsonl");
  assert.equal(await run({ ...FIXTURES[0], brief, cwd: root, timeout: 2, dryRun: false }, {
    spawn: successfulSpawn(), stderr: memoryWriter().stream,
    env: { SECOND_OPINION_RECEIPT: raw, SECOND_OPINION_PORTABLE_RECEIPT: portable },
  }), 0);
  assert.equal(receiptLines(raw).length, 1);
  assert.equal(receiptLines(portable).length, 1);
  assert.equal(receiptLines(raw)[0].schemaVersion, 1);
  assert.equal(receiptLines(portable)[0].schemaVersion, 2);
});

test("portable I/O failure warns without a path and preserves raw row and exit", async () => {
  const evidenceRoot = makeTempDir("second-opinion-portable-fail-");
  const raw = join(evidenceRoot, "raw.jsonl"), portableDirectory = join(evidenceRoot, "portable-directory");
  mkdirSync(portableDirectory);
  const stderr = memoryWriter();
  assert.equal(await run({ ...FIXTURES[0], brief, cwd: root, timeout: 2, dryRun: true }, {
    stderr: stderr.stream, env: { SECOND_OPINION_RECEIPT: raw, SECOND_OPINION_PORTABLE_RECEIPT: portableDirectory },
  }), 0);
  assert.equal(receiptLines(raw).length, 1);
  assert.match(stderr.value(), /dispatch portable receipt write failed/);
  assert.equal(stderr.value().includes(portableDirectory), false);
});

test("raw I/O failure remains fail-open while the portable sink succeeds", async () => {
  const evidenceRoot = makeTempDir("second-opinion-raw-fail-");
  const rawDirectory = join(evidenceRoot, "raw-directory"), portable = join(evidenceRoot, "portable.jsonl");
  mkdirSync(rawDirectory);
  assert.equal(await run({ ...FIXTURES[0], brief, cwd: root, timeout: 2, dryRun: true }, {
    stderr: memoryWriter().stream, env: { SECOND_OPINION_RECEIPT: rawDirectory, SECOND_OPINION_PORTABLE_RECEIPT: portable },
  }), 0);
  assert.equal(receiptLines(portable).length, 1);
});

test("an unexpected raw sink exception cannot block portable evidence or change vendor exit", async () => {
  const portable = join(makeTempDir("second-opinion-raw-throw-"), "portable.jsonl");
  const code = await run({ ...FIXTURES[0], brief, cwd: root, timeout: 2, dryRun: false }, {
    spawn: successfulSpawn(),
    stderr: memoryWriter().stream,
    env: { SECOND_OPINION_RECEIPT: "configured-raw.jsonl", SECOND_OPINION_PORTABLE_RECEIPT: portable },
    receiptWriters: { raw: () => { throw new Error("injected raw failure"); } },
  });
  assert.equal(code, 0);
  assert.equal(receiptLines(portable).length, 1);
});

test("an unexpected portable sink exception cannot block raw evidence or change vendor exit", async () => {
  const evidenceRoot = makeTempDir("second-opinion-portable-throw-");
  const raw = join(evidenceRoot, "raw.jsonl");
  const stderr = memoryWriter();
  const code = await run({ ...FIXTURES[0], brief, cwd: root, timeout: 2, dryRun: false }, {
    spawn: successfulSpawn(),
    stderr: stderr.stream,
    env: { SECOND_OPINION_RECEIPT: raw, SECOND_OPINION_PORTABLE_RECEIPT: join(evidenceRoot, "portable.jsonl") },
    receiptWriters: { portable: () => { throw new Error("injected portable failure"); } },
  });
  assert.equal(code, 0);
  assert.equal(receiptLines(raw).length, 1);
  assert.match(stderr.value(), /dispatch portable receipt write failed/);
});

test("a throwing portable warning stream remains fail-open", async () => {
  let rawAttempted = false;
  const throwingStderr = { write() { throw new Error("injected warning failure"); } };
  const code = await run({ ...FIXTURES[0], brief, cwd: root, timeout: 2, dryRun: false }, {
    spawn: successfulSpawn(),
    stderr: throwingStderr,
    env: { SECOND_OPINION_PORTABLE_RECEIPT: "configured-portable.jsonl" },
    receiptWriters: {
      raw: () => { rawAttempted = true; },
      portable: () => { throw new Error("injected portable failure"); },
    },
  });
  assert.equal(code, 0);
  assert.equal(rawAttempted, true);
});

test("same-target normalized strings are rejected before spawn", async () => {
  const evidenceRoot = makeTempDir("second-opinion-same-target-");
  const target = join(evidenceRoot, "same.jsonl");
  const relativeTarget = relative(process.cwd(), join(evidenceRoot, "nested", "..", "same.jsonl"));
  let spawned = false;
  const stderr = memoryWriter();
  const code = await run({ ...FIXTURES[0], brief, cwd: root, timeout: 2, dryRun: false }, {
    spawn: () => { spawned = true; throw new Error("must not spawn"); }, stderr: stderr.stream,
    env: { SECOND_OPINION_RECEIPT: relativeTarget, SECOND_OPINION_PORTABLE_RECEIPT: target },
  });
  assert.equal(code, 2);
  assert.equal(spawned, false);
  assert.match(stderr.value(), /must not refer to the same file/);
  assert.equal(stderr.value().includes(target), false);
});

test("existing dev-ino aliases are rejected before spawn", async () => {
  const evidenceRoot = makeTempDir("second-opinion-hardlink-target-");
  const raw = join(evidenceRoot, "raw.jsonl"), portable = join(evidenceRoot, "portable.jsonl");
  writeFileSync(raw, "");
  linkSync(raw, portable);
  let spawned = false;
  assert.equal(await run({ ...FIXTURES[0], brief, cwd: root, timeout: 2, dryRun: false }, {
    spawn: () => { spawned = true; throw new Error("must not spawn"); }, stderr: memoryWriter().stream,
    env: { SECOND_OPINION_RECEIPT: raw, SECOND_OPINION_PORTABLE_RECEIPT: portable },
  }), 2);
  assert.equal(spawned, false);
});

test("portable sink cannot alias a caller input or output", async () => {
  const evidenceRoot = makeTempDir("second-opinion-portable-conflict-");
  const input = join(evidenceRoot, "input.png"), output = join(evidenceRoot, "output.txt");
  writeFileSync(input, "image");
  for (const [label, options, target] of [
    ["brief", { ...FIXTURES[0], brief }, brief],
    ["input", { ...FIXTURES[1], brief, inputs: [input] }, input],
    ["out", { ...FIXTURES[0], brief, out: output }, output],
  ]) {
    let spawned = false;
    const code = await run({ ...options, cwd: root, timeout: 2, dryRun: false }, {
      spawn: () => { spawned = true; throw new Error("must not spawn"); }, stderr: memoryWriter().stream,
      env: { SECOND_OPINION_PORTABLE_RECEIPT: target },
    });
    assert.equal(code, 2, label);
    assert.equal(spawned, false, label);
  }
});

test("this-machine parallel observation leaves 12 of 12 parseable portable rows", async () => {
  const portable = join(makeTempDir("second-opinion-parallel-portable-"), "portable.jsonl");
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (["SECOND_OPINION_RECEIPT", "SECOND_OPINION_PORTABLE_RECEIPT"].includes(key.toUpperCase())) delete env[key];
  env.SECOND_OPINION_PORTABLE_RECEIPT = portable;
  const args = ["--vendor", "codex", "--operation", "text", "--brief", brief, "--model", "parallel-model", "--effort", "high", "--dry-run"];
  const results = await Promise.all(Array.from({ length: 12 }, () => childDispatch(args, env)));
  assert.deepEqual(results.map((result) => result.status), Array(12).fill(0), results.map((result) => result.stderr).join("\n"));
  const rows = receiptLines(portable);
  // This is useful evidence from the current machine/filesystem, not a portable
  // concurrent-append guarantee across operating systems or filesystems.
  assert.equal(rows.length, 12, "observed 12/12 on this machine; no portable append guarantee is claimed");
  assert.ok(rows.every((row) => row.schemaVersion === 2 && row.receiptKind === "portable"));
});

test("raw-only rows preserve every installed 0.9.6 field while adding identity evidence", (t) => {
  const installed = join(realHome, ".claude", "plugins", "cache", "second-opinion", "second-opinion", "0.9.6", "scripts", "dispatch.mjs");
  if (!existsSync(installed)) {
    t.skip("optional installed second-opinion 0.9.6 comparison is unavailable");
    return;
  }
  const currentDispatch = join(scriptsDirectory, "dispatch.mjs");
  const evidenceRoot = makeTempDir("second-opinion-raw-compat-");
  const args = ["--vendor", "codex", "--operation", "text", "--brief", brief, "--model", "comparison-model", "--effort", "high", "--dry-run"];
  const invoke = (script, receipt, callArgs = args) => {
    const env = { ...process.env, SECOND_OPINION_RECEIPT: receipt };
    for (const key of Object.keys(env)) if (key.toUpperCase() === "SECOND_OPINION_PORTABLE_RECEIPT") delete env[key];
    return spawnSync(process.execPath, [script, ...callArgs], { cwd: root, env, encoding: "utf8", shell: false, windowsHide: true });
  };
  const installedReceipt = join(evidenceRoot, "installed.jsonl"), currentReceipt = join(evidenceRoot, "current.jsonl");
  const portableWouldBe = join(evidenceRoot, "portable-must-remain-absent.jsonl");
  const installedRun = invoke(installed, installedReceipt), currentRun = invoke(currentDispatch, currentReceipt);
  assert.equal(installedRun.status, 0, installedRun.stderr);
  assert.equal(currentRun.status, 0, currentRun.stderr);
  const stableStderr = (value) => value.replace(/duration=\d+\.\d{3}s/g, "duration=<dynamic>s");
  assert.equal(stableStderr(currentRun.stderr), stableStderr(installedRun.stderr), "portable-unset stderr delta must be zero");
  assert.equal(existsSync(portableWouldBe), false, "portable-unset compatibility must not create a portable file");
  const installedRow = receiptLines(installedReceipt)[0], currentRow = receiptLines(currentReceipt)[0];
  for (const key of Object.keys(installedRow).filter((key) => !["ts", "durationSec", "pid"].includes(key))) assert.deepEqual(currentRow[key], installedRow[key], key);
  assert.deepEqual({ transport: currentRow.transport, vendor: currentRow.vendor, provider: currentRow.provider, lensId: currentRow.lensId },
    { transport: "cli", vendor: "codex", provider: null, lensId: null });
  const legacyStable = (row) => JSON.stringify(Object.fromEntries(Object.keys(installedRow).map((key) => [key,
    ["ts", "durationSec", "pid"].includes(key) ? "<dynamic>" : row[key]])));
  assert.equal(legacyStable(currentRow), legacyStable(installedRow));
  const longArgs = ["--vendor", "codex", "--operation", "text", "--brief", brief, "--model", "m".repeat(1025), "--dry-run"];
  const installedLongReceipt = join(evidenceRoot, "installed-long.jsonl"), currentLongReceipt = join(evidenceRoot, "current-long.jsonl");
  const installedLong = invoke(installed, installedLongReceipt, longArgs), currentLong = invoke(currentDispatch, currentLongReceipt, longArgs);
  assert.equal(currentLong.status, installedLong.status);
  assert.equal(stableStderr(currentLong.stderr), stableStderr(installedLong.stderr), "portable-unset long-model stderr delta must be zero");
  assert.equal(legacyStable(receiptLines(currentLongReceipt)[0]), legacyStable(receiptLines(installedLongReceipt)[0]));
  const installedDirectory = join(evidenceRoot, "installed-unwritable"), currentDirectory = join(evidenceRoot, "current-unwritable");
  mkdirSync(installedDirectory); mkdirSync(currentDirectory);
  const installedFailure = invoke(installed, installedDirectory), currentFailure = invoke(currentDispatch, currentDirectory);
  assert.equal(currentFailure.status, installedFailure.status);
  assert.equal(currentFailure.stdout, installedFailure.stdout);
  assert.equal(stableStderr(currentFailure.stderr), stableStderr(installedFailure.stderr), "portable-unset fail-open stderr delta must be zero");
  assert.equal(existsSync(portableWouldBe), false, "portable-unset runs must leave the portable target absent");
});

test("portable sink environment is removed from every child spelling", async () => {
  const evidenceRoot = makeTempDir("second-opinion-portable-env-");
  const capture = {}, preservedKey = "SECOND_OPINION_PORTABLE_TEST_PRESERVED";
  const env = caseInsensitiveEnv({
    second_opinion_receipt: join(evidenceRoot, "raw.jsonl"),
    second_opinion_portable_receipt: join(evidenceRoot, "portable.jsonl"),
    [preservedKey]: "preserved",
  });
  assert.equal(await run({ ...FIXTURES[0], brief, cwd: root, timeout: 2, dryRun: false }, {
    spawn: successfulSpawn(capture), stderr: memoryWriter().stream, env,
  }), 0);
  const childKeys = Object.keys(capture.options.env).map((key) => key.toUpperCase());
  assert.equal(childKeys.includes("SECOND_OPINION_RECEIPT"), false);
  assert.equal(childKeys.includes("SECOND_OPINION_PORTABLE_RECEIPT"), false);
  assert.equal(capture.options.env[preservedKey], "preserved");
});

test("whitespace portable env spellings are stripped while raw blank-key behavior is unchanged", async () => {
  const capture = {};
  const rawKey = "second_opinion_receipt";
  const portableKeys = ["SECOND_OPINION_PORTABLE_RECEIPT", "second_opinion_portable_receipt", "Second_Opinion_Portable_Receipt"];
  const env = { [rawKey]: " \t ", preserved: "yes" };
  for (const key of portableKeys) env[key] = " \t ";

  assert.equal(await run({ ...FIXTURES[0], brief, cwd: root, timeout: 2, dryRun: false }, {
    spawn: successfulSpawn(capture), stderr: memoryWriter().stream, env,
  }), 0);
  const childKeys = Object.keys(capture.options.env);
  assert.deepEqual(childKeys.filter((key) => key.toUpperCase() === "SECOND_OPINION_PORTABLE_RECEIPT"), []);
  assert.equal(capture.options.env[rawKey], " \t ", "raw blank-key behavior must remain unchanged");
  assert.equal(capture.options.env.preserved, "yes");
});

test("retired per-call protocol is absent from product code and tests", () => {
  const retiredWord = ["pro", "jection"].join(""), retiredFile = "receipt-" + retiredWord + ".mjs";
  const paths = [
    new URL("./dispatch.mjs", import.meta.url), new URL("./dispatch.test.mjs", import.meta.url),
    new URL("./portable-receipt.mjs", import.meta.url), new URL("../skills/second-opinion/SKILL.md", import.meta.url),
    new URL("../skills/second-opinion/references/receipts-and-internals.md", import.meta.url),
    new URL("../skills/second-opinion/references/adapter-claude.md", import.meta.url),
    new URL("../../../README.md", import.meta.url), new URL("../../../README.ko.md", import.meta.url),
    new URL("../../../CHANGELOG.md", import.meta.url),
  ];
  for (const path of paths) assert.equal(readFileSync(path, "utf8").toLowerCase().includes(retiredWord), false, fileURLToPath(path));
  assert.equal(existsSync(new URL("./" + retiredFile, import.meta.url)), false);
  assert.equal(existsSync(new URL("./portable-receipt.mjs", import.meta.url)), true);
  const dispatchSource = readFileSync(new URL("./dispatch.mjs", import.meta.url), "utf8");
  const retiredTokens = [
    ["w", "x"].join(""),
    ["source", "Receipt", "Schema", "Version"].join(""), ["canonical", "Candidate"].join(""),
  ];
  for (const token of retiredTokens) assert.doesNotMatch(dispatchSource, new RegExp(token, "i"));
});

test("help, comments, skill, READMEs, Claude adapter, changelog, and version teach Design E", () => {
  const dispatchSource = readFileSync(new URL("./dispatch.mjs", import.meta.url), "utf8");
  const skill = readFileSync(new URL("../skills/second-opinion/SKILL.md", import.meta.url), "utf8");
  const internals = readFileSync(new URL("../skills/second-opinion/references/receipts-and-internals.md", import.meta.url), "utf8");
  const adapter = readFileSync(new URL("../skills/second-opinion/references/adapter-claude.md", import.meta.url), "utf8");
  const changelog = readFileSync(new URL("../../../CHANGELOG.md", import.meta.url), "utf8");
  const plugin = JSON.parse(readFileSync(new URL("../.claude-plugin/plugin.json", import.meta.url), "utf8"));
  const dispatchHeader = dispatchSource.slice(0, dispatchSource.indexOf("import { spawn"));
  assert.match(dispatchHeader, /node dispatch\.mjs --help/);
  const surfaces = [usageText(), skill, internals, adapter, changelog];
  for (const [index, text] of surfaces.entries()) {
    assert.match(text, /SECOND_OPINION_PORTABLE_RECEIPT/, `surface ${index}`);
    assert.ok(/dispatcher-owned locator|디스패처가 소유한\s+locator/i.test(text), `surface ${index}`);
    assert.ok(/review.*before.*sharing|공유 전.*검토|공유하기 전.*검토/is.test(text), `surface ${index}`);
    assert.ok(/ts.{0,80}(?:not a correlation key|상관 키가 (?:아님|아니다))/is.test(text), `surface ${index}`);
    const exitAnchor = text.search(/exit set (?:remains|stays)|exit 집합(?:은)?(?: 계속)?/i);
    assert.notEqual(exitAnchor, -1, `surface ${index} exit-set declaration`);
    const exitSet = new Set(text.slice(exitAnchor, exitAnchor + 180).match(/\b(?:0|2|3|4|124)\b/g) ?? []);
    assert.deepEqual(exitSet, new Set(["0", "2", "3", "4", "124"]), `surface ${index} exit set`);
    // The same declaration names the extra exits: 7 (claude permission mode not confirmed) beside 5 and 6.
    // The changelog's first declaration belongs to an older release, so it is not held to this.
    if (index < surfaces.length - 1) assert.match(text.slice(exitAnchor, exitAnchor + 500), /\b7\b/, `surface ${index} names exit 7`);
    assert.ok(/two rows.{0,30}(?:never|not)|(?:not|never).{0,30}two rows|항상 두 행.{0,30}(?:않|아니)/is.test(text), `surface ${index}`);
  }
  const changelogRelease = changelog.match(/^##\s+(\d+\.\d+\.\d+)\b/m)?.[1];
  const unreleased = changelog.match(/^## Unreleased\r?\n([\s\S]*?)(?=^## |$(?![\s\S]))/m)?.[1] ?? "";
  assert.ok(changelogRelease === plugin.version || new RegExp(`planned release version: ${plugin.version.replaceAll(".", "\\.")}`, "i").test(unreleased), "plugin.json must match the latest release heading or Unreleased's Planned release version");
});


// The caller's own configuration reaches a vendor child by several
// paths — lifecycle hooks, the instruction files the CLI reads by itself, and
// MCP servers arriving as tool definitions — and keeping them out is a matter of
// which flags this dispatcher hands over. So the plan is asserted directly: what
// we pass, per vendor and mode. There is no separate state vocabulary to keep in
// step with it, which is what the earlier shape spent five repairs on.
test("the isolation plan is the flags this dispatcher hands each vendor", () => {
  const claude = { vendor: "claude", operation: "text", model: "opus", effort: "high" };
  // codex는 비대화형 호출마다 approval_policy="never"를 싣고, 명시 모드나 스위치에 따라 훅·문서를 차단한다.
  assert.deepEqual(hostIsolationRecord({ vendor: "codex", operation: "text", mode: "review" }), {
    argv: ["-c", "approval_policy=\"never\"", "--disable", "hooks", "-c", "project_doc_max_bytes=0"], env: [],
  });
  assert.deepEqual(hostIsolationRecord({ vendor: "codex", operation: "text", mode: "default" }), {
    argv: ["-c", "approval_policy=\"never\""], env: [],
  });
  // claude with skills closed carries the one wholesale switch, and states the
  // document variable rather than trusting that switch to set it.
  const claudeReviewIsolation = hostIsolationRecord({ ...claude, mode: "review" });
  assert.deepEqual(withoutReviewDeny(claudeReviewIsolation.argv), [
    "--safe-mode", "--disable-slash-commands", "--tools=Read,Glob,Grep,Bash,PowerShell", "--permission-mode", "bypassPermissions",
  ]);
  assert.deepEqual(claudeReviewIsolation.env, ["CLAUDE_CODE_DISABLE_CLAUDE_MDS=1"]);
  // Opening skills drops that switch, so everything it was doing is restated one
  // flag at a time — and in every mode, not only explicit plan/review.
  assert.deepEqual(hostIsolationRecord({ ...claude, mode: "default", hostSkills: "enabled" }), {
    argv: ["--settings", '{"disableAllHooks":true}', "--strict-mcp-config", "--dangerously-skip-permissions", "--tools=default"],
    env: ["CLAUDE_CODE_DISABLE_CLAUDE_MDS=1"],
  });
  // agy and grok have their own devices, and those are still things this
  // dispatcher hands over, so they are recorded rather than curated out. Leaving
  // them empty once said a grok review had run with no tool narrowing and no
  // harness isolation, which was the opposite of what happened.
  assert.deepEqual(hostIsolationRecord({ vendor: "agy", operation: "text", mode: "review" }), { argv: ["--mode", "plan"], env: [] });
  assert.deepEqual(hostIsolationRecord({ vendor: "agy", operation: "text", mode: "default" }), { argv: ["--dangerously-skip-permissions"], env: [] });
  const grok = hostIsolationRecord({ vendor: "grok", operation: "text", mode: "review", brief: "b.txt" });
  assert.deepEqual(grok.argv, ["--permission-mode", "plan", "--tools", "read_file,grep,list_dir", "--no-subagents"]);
  assert.equal(grok.env.length, Object.keys(GROK_HARNESS_ISOLATION_ENV).length);
  // A call with no vendor spawns nothing, so nothing was handed over.
  assert.deepEqual(hostIsolationRecord({}), { argv: [], env: [] });
});

test("each switch moves its own path and leaves the others where they were", () => {
  const skillsOpen = { vendor: "claude", operation: "text", mode: "review", model: "opus", effort: "high", hostSkills: "enabled" };
  const reopenMcp = hostIsolationRecord({ ...skillsOpen, hostMcp: "allowed" });
  assert.equal(reopenMcp.argv.includes("--strict-mcp-config"), false, "the MCP flag is dropped");
  assert.ok(reopenMcp.argv.includes("--settings"), "and the hook flag is untouched");
  assert.deepEqual(reopenMcp.env, ["CLAUDE_CODE_DISABLE_CLAUDE_MDS=1"], "as is the document variable");
  const reopenDocs = hostIsolationRecord({ ...skillsOpen, hostDocs: "allowed" });
  assert.deepEqual(reopenDocs.env, [], "re-allowing documents stops stating the variable");
  assert.ok(reopenDocs.argv.includes("--strict-mcp-config"), "and leaves MCP closed");
  // The blocking direction reaches the full-access mode, which would otherwise
  // hand nothing over at all.
  assert.deepEqual(hostIsolationRecord({ vendor: "codex", mode: "default", hostDocs: "blocked" }), {
    argv: ["-c", "approval_policy=\"never\"", "-c", "project_doc_max_bytes=0"], env: [],
  });
});

test("vendor invocation assembles argv and receipt isolation together", () => {
  const grokOptions = {
    vendor: "grok", operation: "text", mode: "review", model: "m", effort: "high", brief, cwd: root,
  };
  const grokIsolation = {
    argv: ["--permission-mode", "plan", "--tools", "read_file,grep,list_dir", "--no-subagents"],
    env: Object.entries(GROK_HARNESS_ISOLATION_ENV).map(([name, value]) => `${name}=${value}`),
  };
  assert.deepEqual(buildVendorInvocation(grokOptions), {
    argv: ["--prompt-file", resolve(brief), "--output-format", "json", "-m", "m", "--effort", "high", "--cwd", root, ...grokIsolation.argv],
    hostIsolation: grokIsolation,
  });

  const agyOptions = {
    vendor: "agy", operation: "text", mode: "review", model: "m", effort: "high", cwd: root, timeout: 1800,
  };
  assert.deepEqual(buildVendorInvocation(agyOptions), {
    argv: ["--mode", "plan", "--print-timeout", "1800s", "--model", "m", "--effort", "high", "--add-dir", root],
    hostIsolation: { argv: ["--mode", "plan"], env: [] },
  });

  assert.throws(
    () => buildVendorArgv({ vendor: "bogus", operation: "text", mode: "plan" }),
    (error) => error instanceof PolicyError && error.classification === "invalid_vendor",
  );
});

test("every vendor invocation carries its receipt isolation as one contiguous argv run", () => {
  const seen = new Set();
  for (const options of [...FIXTURES, ...MODE_FIXTURES]) {
    const { argv, hostIsolation } = buildVendorInvocation(options);
    if (hostIsolation.argv.length === 0) continue;
    let matches = 0;
    for (let index = 0; index <= argv.length - hostIsolation.argv.length; index += 1) {
      if (hostIsolation.argv.every((token, offset) => argv[index + offset] === token)) matches += 1;
    }
    assert.equal(matches, 1, `${options.vendor}/${options.mode ?? "default"}`);
    seen.add(options.vendor);
  }
  assert.deepEqual(seen, new Set(["codex", "agy", "claude", "grok", "devin"]));
});

test("codex review blocks both host paths and each flag moves exactly one axis", () => {
  const review = buildVendorArgv({ vendor: "codex", operation: "text", mode: "review", isGitRepo: true });
  assert.deepEqual(review, ["exec", "review", "-c", "approval_policy=\"never\"", "--disable", "hooks", "-c", "project_doc_max_bytes=0", "-"]);
  const allowHooks = buildVendorArgv({ vendor: "codex", operation: "text", mode: "review", hostHooks: "allowed", isGitRepo: true });
  assert.equal(allowHooks.includes("hooks"), false, "re-allowing hooks drops only that switch");
  assert.ok(allowHooks.includes("project_doc_max_bytes=0"), "the document axis is untouched by the hook flag");
  const blockInDefault = buildVendorArgv({ vendor: "codex", operation: "text", mode: "default", hostDocs: "blocked", isGitRepo: true });
  assert.deepEqual(blockInDefault, ["exec", "-c", "approval_policy=\"never\"", "-c", "project_doc_max_bytes=0", "-"]);
});

test("claude opens skills by replacing the wholesale switch with one lever per thing it had been doing", () => {
  const base = { vendor: "claude", operation: "text", mode: "review", model: "opus", effort: "high" };
  const closed = buildVendorArgv(base);
  assert.ok(closed.includes("--safe-mode"), "skills off keeps the wholesale switch");
  assert.ok(closed.includes("--disable-slash-commands"), "and the second switch that closes skills on its own");
  assert.equal(closed.includes("Skill"), false, "so no skill can be invoked");

  const open = buildVendorArgv({ ...base, hostSkills: "enabled" });
  assert.equal(open.includes("--safe-mode"), false, "opening skills requires dropping the wholesale switch");
  assert.equal(open.includes("--disable-slash-commands"), false);
  // Everything that switch had been doing is restated here, so dropping it does
  // not quietly re-open hooks, MCP or CLAUDE.md alongside skills.
  assert.ok(open.includes('{"disableAllHooks":true}'), "hooks keep their own lever");
  assert.ok(open.includes("--strict-mcp-config"), "MCP keeps its own lever");
  assert.ok(open.includes("--tools=Read,Glob,Grep,Bash,PowerShell,Skill"), "the Skill tool is what makes a skill invocable at all");
  assert.deepEqual(
    applyVendorHostIsolationEnv({}, { ...base, hostSkills: "enabled" }),
    { CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1" },
    "CLAUDE.md keeps its own lever, on the env side",
  );
  // The wholesale switch sets the same variable itself, but the dispatcher owns
  // it on every claude call rather than trusting that: an unverified premise is
  // what let a caller's own spelling through on this branch.
  assert.deepEqual(
    applyVendorHostIsolationEnv({}, base),
    { CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1" },
    "the closed state is stated by the dispatcher on both branches",
  );
  assert.deepEqual(applyVendorHostIsolationEnv({}, { ...base, hostSkills: "enabled", hostDocs: "allowed" }), {}, "a caller that re-allows documents gets no env override");
  // Owning the variable means dropping the caller's spellings whichever way the
  // axis resolved — otherwise a re-allowed call inherits a `=1` from an outer
  // dispatch and the receipt's "allowed" is a false record.
  assert.deepEqual(
    applyVendorHostIsolationEnv({ claude_code_disable_claude_mds: "1" }, { ...base, hostSkills: "enabled", hostDocs: "allowed" }),
    {},
    "re-allowing documents clears an inherited block instead of leaving it shadowed",
  );
  assert.deepEqual(
    applyVendorHostIsolationEnv({ claude_code_disable_claude_mds: "0" }, base),
    { CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1" },
    "and the safe-mode branch does not inherit the caller's zero",
  );
});

test("host isolation flags reject conflicting forms and vendors that expose no switch", () => {
  assert.throws(
    () => parseCli(["--vendor", "codex", "--operation", "text", "--brief", brief, "--host-hooks", "--no-host-hooks"], root),
    /cannot both be given/,
  );
  assert.throws(
    () => parseCli(["--vendor", "agy", "--operation", "text", "--brief", brief, "--no-host-docs"], root),
    /supported only for codex or claude/,
  );
  assert.throws(
    () => parseCli(["--vendor", "codex", "--operation", "text", "--brief", brief, "--host-skills"], root),
    /supported only for claude/,
  );
  // An unstated axis stays undefined so the resolver can tell "caller said
  // nothing" from "caller asked for the value that happens to be the default".
  const parsed = parseCli(["--vendor", "codex", "--operation", "text", "--brief", brief, "--no-host-hooks"], root);
  assert.equal(parsed.hostHooks, "blocked");
  assert.equal(parsed.hostDocs, undefined);
  assert.equal(parsed.hostSkills, undefined);
});

// Grok refuses all four switches. The refusal has to say what to do instead, and
// must not claim more than the env isolation covers: Grok's own hooks stay on.
test("grok refuses the host hook/document flags and says what to do instead", () => {
  const base = ["--vendor", "grok", "--operation", "text", "--model", "grok", "--brief", brief, "--out", join(root, "grok-host.out"), "--err", join(root, "grok-host.err")];
  for (const mode of [[], ["--mode", "review"]]) {
    assert.doesNotThrow(() => parseCli([...base, ...mode], root), "the same call without the flag is accepted");
    for (const flag of ["--host-hooks", "--no-host-hooks", "--host-docs", "--no-host-docs"]) {
      assert.throws(() => parseCli([...base, ...mode, flag], root), (error) => {
        assert.equal(error.name, "CliError");
        assert.match(error.message, /supported only for codex or claude\. Drop these flags for grok/);
        assert.match(error.message, /--mode plan\|review already turns off the Claude and Cursor hooks/);
        assert.match(error.message, /Grok's own hooks and the project CLAUDE\.md\/AGENTS\.md cannot be blocked/);
        return true;
      }, `${flag} ${mode.join(" ")}`);
    }
  }
  assert.throws(
    () => parseCli(["--vendor", "agy", "--operation", "text", "--brief", brief, "--no-host-docs"], root),
    (error) => error.message === "--host-hooks/--no-host-hooks and --host-docs/--no-host-docs are supported only for codex or claude",
    "a vendor with no hint keeps the plain refusal",
  );
  assert.match(usageText(), /  flags      : [^\n]*--no-host-docs[^\n]*\n {15}\(--host-hooks, --no-host-hooks, --host-docs and --no-host-docs: codex and claude only; any other vendor exits 2\)\n/);
});

// A review shell runs git and tests without a command-shape permission gate.
// The built-in tools stay explicit. --no-host-shell removes the shell and its
// permission mode; when skills and MCP are enabled, MCP tools also run without
// approval while that shell is open.
test("claude plan/review shell has noninteractive permission and --no-host-shell removes it", () => {
  const base = { vendor: "claude", operation: "text", mode: "review", model: "opus", effort: "high" };
  for (const mode of ["plan", "review"]) {
    for (const hostSkills of [undefined, "enabled"]) {
      const open = buildVendorArgv({ ...base, mode, hostSkills });
      const label = `${mode}${hostSkills ? " with skills" : ""}`;
      assert.deepEqual(open.slice(-4, -2), ["--permission-mode", "bypassPermissions"], `${label}: allowed shell commands need no approval`);
      assert.equal(open.some((value) => value.startsWith("--allowed-tools")), false, `${label}: no command-shape rule`);
      assert.equal(open.some((value) => /Write|Edit|Agent/.test(value)), false, `${label}: write tools are not offered`);
    }
  }
  const open = buildVendorArgv(base);
  // Both names are listed because the registered one is platform dependent:
  // naming only Bash left a Windows child with no shell at all.
  assert.ok(open.includes("--tools=Read,Glob,Grep,Bash,PowerShell"));
  assert.ok(open.includes("--permission-mode"), "without a permission mode the headless child drops the shell");
  assert.ok(open.includes("--disallowed-tools"), "direct destructive command shapes are denied");

  const closed = buildVendorArgv({ ...base, hostShell: "closed" });
  assert.ok(closed.includes("--tools=Read,Glob,Grep"), "closing the shell restores the default built-in set");
  assert.equal(closed.includes("--permission-mode"), false, "and takes the permission mode with it");
  assert.equal(closed.includes("--allowed-tools"), false, "no command rule is needed");
  assert.equal(closed.some((value) => /^(Bash|PowerShell)\(/.test(value)), false, "no shell rule without a shell");
  const closedWithSkills = buildVendorArgv({ ...base, hostShell: "closed", hostSkills: "enabled" });
  assert.ok(closedWithSkills.includes("--tools=Read,Glob,Grep,Skill"), "enabled Skill remains without a shell");
  assert.equal(closedWithSkills.includes("--permission-mode"), false, "skills do not reopen shell permission");
  assert.equal(closedWithSkills.some((value) => value.includes("Bash") || value.includes("PowerShell")), false, "no shell in the closed skills branch");

  // The default call has every tool already; it gets no review permission mode.
  const full = buildVendorArgv({ ...base, mode: undefined });
  assert.ok(full.includes("--dangerously-skip-permissions"), "the default call is unchanged");

  // The record carries the tool line either way, so a reader sees which one the
  // child got rather than being told whether a shell "was open".
  assert.ok(hostIsolationRecord(base).argv.includes("--tools=Read,Glob,Grep,Bash,PowerShell"));
  assert.ok(hostIsolationRecord({ ...base, hostShell: "closed" }).argv.includes("--tools=Read,Glob,Grep"));
  assert.deepEqual(hostIsolationRecord(base).argv.slice(-4, -2), ["--permission-mode", "bypassPermissions"]);
  // codex has no tool allowlist to narrow, so nothing about its tools is handed
  // over and nothing about them is recorded.
  assert.equal(hostIsolationRecord({ vendor: "codex", mode: "review" }).argv.some((t) => t.startsWith("--tools")), false);
});

test("claude plan/review with host skills and MCP exposes the approval-free combination", () => {
  for (const mode of ["plan", "review"]) {
    const base = { vendor: "claude", operation: "text", mode, model: "opus", effort: "high", hostSkills: "enabled" };
    const allowed = { ...base, hostMcp: "allowed" };
    const open = hostIsolationRecord(allowed);
    assert.deepEqual(withoutReviewDeny(open.argv), [
      "--settings", '{"disableAllHooks":true}',
      "--tools=Read,Glob,Grep,Bash,PowerShell,Skill",
      "--permission-mode", "bypassPermissions",
    ]);
    assert.deepEqual(open.env, ["CLAUDE_CODE_DISABLE_CLAUDE_MDS=1"]);
    assert.equal(open.argv.includes("--strict-mcp-config"), false, "caller MCP servers are included");
    assert.deepEqual(buildVendorArgv(allowed).slice(-open.argv.length), open.argv);
    assert.ok(hostIsolationRecord(base).argv.includes("--strict-mcp-config"), "skills alone keep MCP blocked");
    const closed = hostIsolationRecord({ ...allowed, hostShell: "closed" }).argv;
    assert.ok(closed.includes("--tools=Read,Glob,Grep,Skill"));
    assert.equal(closed.includes("--permission-mode"), false, "closing shell removes its permission mode");
    assert.equal(closed.includes("--strict-mcp-config"), false, "the caller explicitly kept MCP enabled");
  }
});

test("claude help and public docs describe approval-free review shell with direct denial", () => {
  const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
  const argv = buildVendorArgv({ vendor: "claude", operation: "text", mode: "review", model: "opus", effort: "high" });
  assert.deepEqual(argv.slice(-4, -2), ["--permission-mode", "bypassPermissions"]);
  const skill = read("../skills/second-opinion/SKILL.md");
  const skillClaudeStart = skill.indexOf("### Claude 채널");
  assert.notEqual(skillClaudeStart, -1, "SKILL has a Claude section");
  const skillClaude = skill.slice(skillClaudeStart, skill.indexOf("\n### ", skillClaudeStart + 1));
  const changelog = read("../../../CHANGELOG.md");
  const release = changelog.match(/^## 0\.9\.25 — [^\n]*\n([\s\S]*?)(?=^## )/m)?.[1] ?? "";
  const surfaces = [
    ["help", usageText(), [/permission mode is bypassPermissions/, /Write\/Edit\/Agent/, /--no-host-shell removes Bash\/PowerShell and the permission mode/, /Skill remains if --host-skills/, /--host-mcp.*--host-skills/, /caller MCP tools also run without\s+approval/]],
    ["SKILL mode table", skill, [/^\| `--mode plan` \|[^\n]*Claude는 `Read,Glob,Grep` \+ git·시험 셸/m, /^\| `--mode review` \|[^\n]*Claude review\(plan과 같은 `Read,Glob,Grep` \+ git·시험 셸/m]],
    ["SKILL Claude section", skillClaude, [/`--permission-mode bypassPermissions`/, /`node --test`/, /`--no-host-shell`.*permission mode/, /`--host-skills`도 켰다면 `Skill`은 남는다/, /`--host-mcp`는 `--host-skills`와 함께/, /MCP 도구도 승인 없이 실행된다/]],
    ["adapter", read("../skills/second-opinion/references/adapter-claude.md"), [/`--permission-mode bypassPermissions`/, /`node --test`/, /`--no-host-shell`/, /`--host-skills`도 명시했다면 `Skill`은 남는다/, /`--host-mcp`는 `--host-skills`와 함께/, /MCP 도구도 승인 없이 실행된다/, /native plan workflow는 켜지 않고/]],
    ["receipts-and-internals", read("../skills/second-opinion/references/receipts-and-internals.md"), [/`--permission-mode bypassPermissions`/, /`node --test`/, /`--no-host-shell`은 Bash\/PowerShell과 permission mode를/, /`--host-skills`도 켰다면 `Skill`은 남는다/, /`--host-mcp`는 `--host-skills`와 함께/, /MCP 도구도 승인 없이 실행된다/]],
    ["CHANGELOG 0.9.25", release, [/`--permission-mode bypassPermissions`/, /`node --test`/, /`--no-host-shell`/, /MCP 도구도 승인 없이 실행된다/]],
  ];
  const stale = /dontAsk|Bash\(node \*\)|PowerShell\(node \*\)|Tell a claude reviewer this in the brief/;
  for (const [name, text, patterns] of surfaces) {
    for (const pattern of patterns) assert.match(text, pattern, `${name} lacks ${pattern}`);
    assert.doesNotMatch(text, stale, `${name} still describes the retired approval posture`);
  }
  for (const p of ["../../../README.md", "../../../README.ko.md"]) assert.doesNotMatch(read(p), stale, p);
});

test("public reviewer safety contract names denial, observation, preservation and exit behavior", () => {
  const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
  const surfaces = [
    usageText(), read("../skills/second-opinion/SKILL.md"),
    read("../skills/second-opinion/references/adapter-claude.md"),
    read("../skills/second-opinion/references/receipts-and-internals.md"),
    read("../../../CHANGELOG.md").split("## 0.9.25")[0],
  ];
  for (const [index, source] of surfaces.entries()) {
    for (const term of ["permission_denials", "Remove-Item", "stash", "git -C", "node --test", "Move-Item", ".NET", "HEAD", "unchanged", "changed", "unavailable", "failed", "portable", "worktree-preservations.jsonl", "--out", "--dry-run"]) {
      assert.ok(source.includes(term), `surface ${index}: ${term}`);
    }
    assert.match(source, /(?:exit|종료)[^\n]{0,140}5[^\n]{0,140}6/i, `surface ${index}: dedicated exits`);
    const normalized = source.replace(/\s+/g, " ");
    if (index === 0) {
      const start = normalized.search(/Ignored files.{0,130}outside the cwd Git repository/i);
      assert.notEqual(start, -1, `surface ${index}: ignored/outside scope`);
      const boundary = normalized.slice(start, start + 320);
      assert.match(boundary, /not (?:observed or )?preserved/i, `surface ${index}: not preserved`);
      assert.match(boundary, /before contents cannot be recovered/i, `surface ${index}: cannot recover`);
    } else {
      const start = normalized.search(/무시 파일.{0,100}cwd Git 저장소 밖 파일/);
      assert.notEqual(start, -1, `surface ${index}: ignored/outside scope`);
      const boundary = normalized.slice(start, start + 220);
      assert.match(boundary, /관측·보존하지/, `surface ${index}: not preserved`);
      assert.match(boundary, /호출 전 내용을 되찾을 수 없다/, `surface ${index}: cannot recover`);
    }
    assert.match(normalized, /(?:Untracked nested Git repositories|Nested untracked Git repositories|추적하지 않는 중첩 Git 저장소)/i, `surface ${index}: nested boundary`);
    assert.match(normalized, /(?:submodule interiors|하위 모듈의 안쪽)/, `surface ${index}: submodule boundary`);
    assert.match(normalized, /(?:Clean committed files are not copied|커밋된 상태 그대로인 파일은 호출 전에 복사하지 않고)/, `surface ${index}: no pre-call copy`);
    assert.match(normalized, /(?:line-ending.*filter conversion|줄바꿈·필터 변환)/i, `surface ${index}: reconstructed byte difference`);
    assert.match(normalized, /(?:receipt files|영수증 파일)/, `surface ${index}: receipt exclusion`);
  }
  const helpSafety = usageText().slice(usageText().indexOf("Every vendor's live --mode plan|review"), usageText().indexOf("--expect-output <ASCII token"));
  assert.match(helpSafety, /own --out\/--err and receipt files/);
  assert.match(helpSafety, /commit at call start/);
  assert.doesNotMatch(helpSafety, /their before bytes are rebuilt/);
  const internals = read("../skills/second-opinion/references/receipts-and-internals.md");
  const skill = read("../skills/second-opinion/SKILL.md");
  assert.match(internals, /파일 영수증 sink는 기본으로 꺼져 있으며[^\n]*\n?[\s\S]{0,180}임시 사본/);
  for (const source of [internals, skill]) assert.match(source, /실행용 snapshot|execution snapshot/);
});

test("the Devin slug example stays in the adapter reference and the skill", () => {
  assert.match(readFileSync(new URL("../skills/second-opinion/references/adapter-devin.md", import.meta.url), "utf8"), /--model swe-2-max/);
  assert.match(readFileSync(new URL("../skills/second-opinion/SKILL.md", import.meta.url), "utf8"), /--model swe-2-max/);
});

test("public documents and help carry no round numbers, dated measurements or measurement narrative", () => {
  const references = new URL("../skills/second-opinion/references/", import.meta.url);
  const docs = [["--help", usageText()],
    ...["../skills/second-opinion/SKILL.md", "../../../README.md", "../../../README.ko.md"].map((p) => [p, readFileSync(new URL(p, import.meta.url), "utf8")]),
    ...readdirSync(references).filter((name) => name.endsWith(".md")).map((name) => [name, readFileSync(new URL(name, references), "utf8")])];
  const history = /\bR0\d\d\b|\bH\d{2}\b|\b20\d\d-\d\d-\d\d\b|In measurement|field-tested|실측에서는/i;
  for (const [name, text] of docs) assert.doesNotMatch(text, history, name);
  // Shipped source comments are public too: no round numbers there either.
  for (const path of ["./dispatch.mjs", "./vendor-policy.mjs", "./portable-receipt.mjs", "./generation-dispatch.mjs"]) {
    const comments = [...readFileSync(new URL(path, import.meta.url), "utf8").matchAll(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g)].map((m) => m[0]).join("\n");
    assert.doesNotMatch(comments, /\bR0\d\d\b/, path);
  }
  assert.match("R099-H1 and 2026-11-16", /\bR0\d\d\b/);
});

test("Codex public permission guidance covers sandbox inheritance, per-call approval_policy=never, consent and write verification", () => {
  for (const path of ["../skills/second-opinion/references/adapter-codex.md", "../skills/second-opinion/references/receipts-and-internals.md"]) {
    const text = readFileSync(new URL(path, import.meta.url), "utf8");
    for (const term of ["~/.codex/config.toml", "sandbox_mode", "approval_policy", "danger-full-access", "stderr"]) assert.ok(text.includes(term), `${path}: ${term}`);
    for (const pattern of [/inherit|상속/, /approval_policy="never"/, /CLI.*(?:profiles|프로필).*?(?:app session|앱 세션)/, /execution header|실행 헤더/, /administrator|관리자/, /user consent|사용자 동의/, /implicitly|묵시적으로/, /remove only the line\(s\) you added, or restore their original values if they already existed|새로 추가한 줄만 지우고,? 이미 있던 값을 바꿨다면 원래 값으로 복원/, /write a file|파일을 써서/]) assert.match(text, pattern, `${path}: ${pattern}`);
    assert.doesNotMatch(text, /does not set sandbox or approval|sandbox와 approval은 디스패처가 정하지 않고/, path);
  }
  for (const path of ["../../../README.md", "../../../README.ko.md"]) {
    const text = readFileSync(new URL(path, import.meta.url), "utf8");
    assert.ok(text.includes("sandbox_mode") && text.includes('approval_policy="never"'), path);
  }
  const argv = buildVendorArgv({ vendor: "codex", operation: "text", mode: "review", model: "sol", effort: "high" });
  assert.equal(argv.some((part) => /sandbox_mode|danger-full-access/.test(part)), false);
  assert.ok(argv.includes('approval_policy="never"'));
});

test("published changelog sections remain present beside Unreleased", () => {
  const changelog = readFileSync(new URL("../../../CHANGELOG.md", import.meta.url), "utf8");
  const published = changelog.slice(changelog.indexOf("## 0.9.24"), changelog.indexOf("## 0.9.22"));
  assert.match(published, /## 0\.9\.24 — 2026-09-26/);
  assert.match(published, /문서만 보강했다\(동작 변경 없음\)/);
  assert.match(published, /## 0\.9\.23 — 2026-09-26/);
  assert.match(published, /허용 규칙 `Bash\(node \*\)`·`PowerShell\(node \*\)`/);
});

test("--host-shell/--no-host-shell is accepted only for claude", () => {
  assert.throws(
    () => parseCli(["--vendor", "codex", "--operation", "text", "--brief", brief, "--no-host-shell"], root),
    /supported only for claude/,
  );
  const parsed = parseCli(
    ["--vendor", "claude", "--operation", "text", "--brief", brief, "--model", "opus", "--effort", "high",
      "--out", join(root, "shell-flag.out"), "--err", join(root, "shell-flag.err"), "--mode", "review", "--no-host-shell"],
    root,
  );
  assert.equal(parsed.hostShell, "closed");
});

test("host isolation flags are refused where they could not be honoured", () => {
  const claude = (...extra) => ["--vendor", "claude", "--operation", "text", "--brief", brief,
    "--model", "opus", "--effort", "high",
    "--out", join(root, "refuse.out"), "--err", join(root, "refuse.err"), ...extra];
  // --mode default always ships --tools=default, so a shell request there is
  // rejected instead of being dropped on the floor.
  assert.throws(() => parseCli(claude("--no-host-shell"), root), /requires --mode plan or --mode review/);
  // Without --host-skills the child keeps the switch that blocks hooks and
  // CLAUDE.md, and that switch has no per-axis opening.
  assert.throws(() => parseCli(claude("--mode", "review", "--host-hooks"), root), /only with --host-skills/);
  assert.throws(() => parseCli(claude("--mode", "review", "--host-docs"), root), /only with --host-skills/);
  // The blocking direction still describes what happens, so it stays accepted.
  assert.equal(parseCli(claude("--mode", "review", "--no-host-hooks"), root).hostHooks, "blocked");
  // And with skills on, both directions are real.
  assert.equal(parseCli(claude("--mode", "review", "--host-skills", "--host-docs"), root).hostDocs, "allowed");
  // MCP joins that same switch, so it is refused and accepted on the same terms.
  assert.throws(() => parseCli(claude("--mode", "review", "--host-mcp"), root), /only with --host-skills/);
  assert.equal(parseCli(claude("--mode", "review", "--no-host-mcp"), root).hostMcp, "blocked");
  assert.equal(parseCli(claude("--mode", "review", "--host-skills", "--host-mcp"), root).hostMcp, "allowed");
  // codex can close hooks and documents per call but has no MCP lever at all,
  // so the flag is refused there rather than recorded and ignored.
  const codex = (...extra) => ["--vendor", "codex", "--operation", "text", "--brief", brief,
    "--model", "gpt-5.1-codex-max", "--effort", "high",
    "--out", join(root, "refuse-codex.out"), "--err", join(root, "refuse-codex.err"), ...extra];
  assert.throws(() => parseCli(codex("--mode", "review", "--no-host-mcp"), root), /only for claude/);
});

// CLAUDE.md is blocked by an env var, not a flag, so no argv
// assertion can see it. grok's isolation env is pinned the same way above;
// without the claude equivalent, moving one line out of the spawn branch would
// let the caller's CLAUDE.md back into the reviewer with every test still green.
test("the claude child is spawned with CLAUDE.md disabled exactly when skills are open", async () => {
  const base = {
    vendor: "claude", operation: "text", mode: "review", model: "opus", effort: "high",
    brief, cwd: root, timeout: 2, dryRun: false,
  };
  const spawnCapturing = (box) => (_executable, _argv, spawnOptions) => {
    box.env = spawnOptions.env;
    return fakeChild((child) => {
      child.stdin.on("end", () => {
        child.stdout.end(claudeStreamResult());
        child.stderr.end();
        queueMicrotask(() => child.emit("close", 0, null));
      });
      child.stdin.resume();
    });
  };

  const opened = {};
  assert.equal(await run(
    { ...base, hostSkills: "enabled", out: join(root, "mds-on.out"), err: join(root, "mds-on.err") },
    { spawn: spawnCapturing(opened), stderr: memoryWriter().stream, env: {} },
  ), 0);
  assert.equal(opened.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS, "1", "opening skills drops --safe-mode, so the env half must carry CLAUDE.md");

  // With skills closed --safe-mode sets the same variable itself, but the
  // dispatcher states it rather than relying on that: the premise was never
  // measured, and trusting it is what let a caller's own value through here.
  const closed = {};
  assert.equal(await run(
    { ...base, out: join(root, "mds-off.out"), err: join(root, "mds-off.err") },
    { spawn: spawnCapturing(closed), stderr: memoryWriter().stream, env: {} },
  ), 0);
  assert.equal(closed.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS, "1");

  // Setting the key on top of the caller's environment is not enough. Windows
  // resolves environment names case-insensitively, so a caller's own spelling
  // left in place would hand the child both and let it read the 0 — with the
  // receipt still recording docs "blocked" and this test green on an empty env.
  const shadowed = {};
  assert.equal(await run(
    { ...base, hostSkills: "enabled", out: join(root, "mds-case.out"), err: join(root, "mds-case.err") },
    {
      spawn: spawnCapturing(shadowed),
      stderr: memoryWriter().stream,
      env: { claude_code_disable_claude_mds: "0" },
    },
  ), 0);
  const mdsKeys = Object.keys(shadowed.env).filter((key) => key.toUpperCase() === "CLAUDE_CODE_DISABLE_CLAUDE_MDS");
  assert.deepEqual(mdsKeys, ["CLAUDE_CODE_DISABLE_CLAUDE_MDS"], "the caller's spelling must be dropped, not shadowed");
  assert.equal(shadowed.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS, "1");
});

// catalog refresh timing, retries of failed listings and lock takeover were
// narrated on every surface and kept drifting from the code (the same spot was flagged a
// third time). They are now code-only; the docs say only that the dispatcher refreshes the
// catalog on its own schedule. The refresh behavior itself stays pinned by the refresh tests.
test("help and docs no longer narrate catalog refresh branches", () => {
  const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
  const help = usageText();
  assert.match(help, /refreshes it on\s+its own schedule, so a later call can see a different catalog/);
  const surfaces = [["--help", help], ["SKILL.md", read("../skills/second-opinion/SKILL.md")]];
  for (const path of ["../../../README.md", "../../../README.ko.md", "../skills/second-opinion/references/receipts-and-internals.md"]) {
    const url = new URL(path, import.meta.url);
    if (existsSync(url)) surfaces.push([path, readFileSync(url, "utf8")]);
  }
  for (const [name, text] of surfaces) {
    for (const stale of [/failed for claude, agy or grok/, /listing failed/, /cached for 24h/, /once a day/, /하루 한 번/, /10-minute|10분 lock|10분이 지난/]) {
      assert.doesNotMatch(text, stale, `${name} still narrates ${stale}`);
    }
  }
  // History stays as written.
  assert.match(read("../../../CHANGELOG.md"), /claude·agy·grok 중 한 벤더의 조회가\s+실패했으면\(설치되지 않은 벤더 CLI는 실패로 치지 않고, Codex는/);
});

// A claude call that requests bypassPermissions learns the permission mode the child
// really ran in from the child's own start event. These tests pin what a caller can
// rely on: nothing changes when the mode is the requested one, exit 7 when it is not
// or cannot be confirmed, and no part of the start event outlives the call.
const BYPASS_CALLS = {
  default: { vendor: "claude", operation: "text", model: "opus", effort: "high" },
  plan: { vendor: "claude", operation: "text", mode: "plan", model: "opus", effort: "high" },
  review: { vendor: "claude", operation: "text", mode: "review", model: "opus", effort: "high" },
  "default with skills": { vendor: "claude", operation: "text", model: "opus", effort: "high", hostSkills: "enabled" },
  "plan with skills": { vendor: "claude", operation: "text", mode: "plan", model: "opus", effort: "high", hostSkills: "enabled" },
  "review with skills": { vendor: "claude", operation: "text", mode: "review", model: "opus", effort: "high", hostSkills: "enabled" },
};

async function claudeBypassCall(name, {
  printed = claudeStream(), exitCode = 0, write, expectOutputs, pieceSize, onStdoutChunk, overrides = {},
} = {}) {
  const dir = makeTempDir("second-opinion-bypass-");
  const repo = join(dir, "repo");
  mkdirSync(repo);
  assert.equal(spawnSync("git", ["init", "-q"], { cwd: repo }).status, 0);
  const briefPath = join(dir, "brief.txt");
  writeFileSync(briefPath, "fixture");
  const paths = { out: join(dir, "out.txt"), err: join(dir, "err.txt"), raw: join(dir, "raw.jsonl"), portable: join(dir, "portable.jsonl") };
  const stderr = memoryWriter();
  let argv;
  const exit = await run({
    ...BYPASS_CALLS[name], ...overrides, brief: briefPath, cwd: repo, out: paths.out, err: paths.err, timeout: 5,
    ...(expectOutputs ? { expectOutputs } : {}),
  }, {
    spawn: (_executable, spawnArgv) => {
      argv = spawnArgv;
      return fakeChild((child) => {
        child.stdin.on("end", () => {
          write?.(repo);
          const bytes = Buffer.from(printed);
          if (pieceSize) for (let at = 0; at < bytes.length; at += pieceSize) child.stdout.write(bytes.subarray(at, at + pieceSize));
          child.stdout.end(pieceSize ? undefined : bytes);
          child.stderr.end();
          queueMicrotask(() => child.emit("close", exitCode, null));
        });
        child.stdin.resume();
      });
    },
    env: { SECOND_OPINION_RECEIPT: paths.raw, SECOND_OPINION_PORTABLE_RECEIPT: paths.portable },
    stderr: stderr.stream, onStdoutChunk,
  });
  await new Promise((done) => setTimeout(done, 10));
  return {
    exit, argv, repo, stderr: stderr.value(),
    out: readFileSync(paths.out), rawText: readFileSync(paths.raw, "utf8"), portableText: readFileSync(paths.portable, "utf8"),
    raw: receiptLines(paths.raw)[0], portable: receiptLines(paths.portable)[0],
  };
}

// Every key a 0.9.26 receipt row carries for a claude call. A row for a call whose
// mode matched must carry exactly these: no new field appears unless something is wrong.
const RAW_ROW_KEYS = [
  "argv", "attemptWaitsMs", "attempts", "completionTokenLimit", "cwd", "durationSec", "effectiveMode", "effort", "effortRequested",
  "errPath", "executable", "exit", "expectedTotal", "failureActor", "failureClass", "finishReason", "finish_reason", "hostIsolation",
  "incomplete_details", "inputProfile", "invoked", "lensId", "model", "modelReported", "modelRequested", "operation", "outPath",
  "outputCheckStatus", "outputChecks", "pid", "promptBytes", "promptSource", "provider", "remedy", "reportedModel", "requestedMode", "schemaVersion",
  "successfulAttempt", "transport", "truncatedSuspected", "ts", "vendor", "vendorUsage", "vendorUsageStatus",
];
const PORTABLE_ROW_KEYS = [
  "attemptWaitsMs", "attempts", "completionTokenLimit", "durationSec", "effectiveMode", "effort", "effortRequested", "exit",
  "expectedTotal", "failureActor", "failureClass", "finishReason", "finish_reason", "hostIsolation", "incomplete_details", "inputProfile",
  "invoked", "lensId", "model", "modelReported", "modelRequested", "operation", "outputCheckStatus", "outputChecks", "outputDeclared",
  "promptBytes", "promptSource", "provider", "receiptKind", "remedy", "reportedModel", "requestedMode", "schemaVersion", "successfulAttempt", "transport",
  "truncatedSuspected", "ts", "vendor", "vendorUsage", "vendorUsageStatus",
];
const withObservation = (keys) => [...keys, "worktreeObservation"].sort();

test("only a claude call that requests bypassPermissions asks for the event stream", () => {
  const stream = ["--output-format", "stream-json", "--verbose"];
  const outputFormat = (argv) => argv.slice(argv.indexOf("--output-format"), argv.indexOf("--output-format") + 2).join(" ");
  const base = { vendor: "claude", operation: "text", model: "opus", effort: "high" };
  const asked = [
    ["no mode", base], ["plan", { ...base, mode: "plan" }], ["review", { ...base, mode: "review" }],
    ["review with skills", { ...base, mode: "review", hostSkills: "enabled" }],
  ];
  for (const [label, options] of asked) {
    const argv = buildVendorArgv(options);
    assert.deepEqual(argv.slice(argv.indexOf("--output-format"), argv.indexOf("--output-format") + 3), stream, label);
    assert.ok(argv.includes("--dangerously-skip-permissions") || argv.join(" ").includes("--permission-mode bypassPermissions"), label);
  }
  for (const [label, options] of [
    ["plan, no shell", { ...base, mode: "plan", hostShell: "closed" }],
    ["review, no shell", { ...base, mode: "review", hostShell: "closed" }],
    ["review, no shell, skills", { ...base, mode: "review", hostShell: "closed", hostSkills: "enabled" }],
  ]) {
    const argv = buildVendorArgv(options);
    assert.equal(outputFormat(argv), "--output-format json", label);
    assert.equal(argv.includes("--verbose"), false, label);
    assert.equal(argv.includes("--dangerously-skip-permissions") || argv.includes("bypassPermissions"), false, label);
  }
  // Other vendors keep the argv they had.
  assert.equal(outputFormat(buildVendorArgv({ vendor: "grok", operation: "text", model: "grok-4.6", brief, cwd: root })), "--output-format json");
});

test("a requested permission mode that matches leaves the caller with what it had", async () => {
  for (const name of Object.keys(BYPASS_CALLS)) for (const expectOutputs of [undefined, ["NONE"]]) {
    const label = `${name} ${expectOutputs ? "with tokens" : "no tokens"}`;
    const result = await claudeBypassCall(name, { expectOutputs });
    assert.equal(result.exit, 0, label);
    assert.ok(result.argv.includes("stream-json"), label);
    // --out is what json mode printed: the result object on one line plus a newline.
    assert.deepEqual(result.out, Buffer.from(`${claudeResult()}\n`), `${label}: --out`);
    assert.match(result.stderr, /^\[dispatch\] vendor=claude op=text mode=\S+ model=opus exit=0 duration=[\d.]+s\n$/, `${label}: stderr is the one summary line`);
    // Worktree observation runs for plan/review only, so a call with no --mode has none;
    // default Claude runs with --safe-mode host isolation, so 「격리 없음」 is not emitted.
    const observed = BYPASS_CALLS[name].mode !== undefined;
    assert.deepEqual(Object.keys(result.raw).sort(), observed ? withObservation(RAW_ROW_KEYS) : RAW_ROW_KEYS, `${label}: raw fields`);
    assert.deepEqual(Object.keys(result.portable).sort(), observed ? withObservation(PORTABLE_ROW_KEYS) : PORTABLE_ROW_KEYS, `${label}: portable fields`);
    assert.equal(result.raw.exit, 0);
    assert.equal(result.raw.vendorUsageStatus, "ok");
    assert.equal(result.raw.vendorUsage.source, "claude-result-json");
    assert.equal(result.raw.outputCheckStatus, expectOutputs ? "matched" : "not-requested");
    assert.equal(result.portable.exit, 0);
    if (observed) assert.equal(result.raw.worktreeObservation.status, "unchanged", label);
  }
});

test("a stream with the same events gives the same receipt as a json-mode call that cannot be asked about its mode", async () => {
  // --no-host-shell requests no bypass, so it runs the json path 0.9.26 had. For
  // everything the child's output feeds, the stream call's row must equal that row.
  const fields = ["exit", "invoked", "requestedMode", "effectiveMode", "inputProfile", "modelRequested", "model", "effort", "outputCheckStatus",
    "outputChecks", "vendorUsage", "vendorUsageStatus", "attempts", "successfulAttempt", "completionTokenLimit", "failureClass", "worktreeObservation"];
  for (const mode of ["plan", "review"]) for (const expectOutputs of [undefined, ["NONE"]]) {
    const baseline = await claudeBypassCall(mode, { overrides: { hostShell: "closed" }, printed: claudeResult(), expectOutputs });
    const streamed = await claudeBypassCall(mode, { expectOutputs });
    assert.ok(baseline.argv.includes("json") && !baseline.argv.includes("stream-json"));
    assert.equal(baseline.exit, 0);
    assert.equal(streamed.exit, baseline.exit);
    for (const field of fields) {
      assert.deepEqual(streamed.raw[field], baseline.raw[field], `${mode} raw ${field}`);
      assert.deepEqual(streamed.portable[field], baseline.portable[field], `${mode} portable ${field}`);
    }
    assert.deepEqual(Object.keys(streamed.raw), Object.keys(baseline.raw), `${mode} raw field order`);
    assert.deepEqual(Object.keys(streamed.portable), Object.keys(baseline.portable), `${mode} portable field order`);
    // The json path keeps writing the child's stdout as it came.
    assert.deepEqual(baseline.out, Buffer.from(claudeResult()));
    assert.deepEqual(streamed.out, Buffer.from(`${claudeResult()}\n`));
    const withoutDuration = (text) => text.replace(/duration=[\d.]+s/, "");
    assert.equal(withoutDuration(streamed.stderr), withoutDuration(baseline.stderr), `${mode} stderr`);
  }
});

test("--expect-output finds its tokens in the result object only, never in the event stream", async () => {
  const intermediate = "intermediate-only-token";
  for (const [token, expected] of [
    [intermediate, 4], ["fixture-session-secret", 4], ["NONE", 0],
  ]) {
    const result = await claudeBypassCall("review", { expectOutputs: [token] });
    assert.equal(result.exit, expected, token);
    assert.equal(result.raw.outputCheckStatus, expected === 0 ? "matched" : "missing", token);
    assert.deepEqual(result.raw.outputChecks, [{ token, status: expected === 0 ? "matched" : "missing" }], token);
    assert.equal(result.out.includes(intermediate), false, "--out never carries the intermediate events");
    if (expected !== 0) assert.match(result.stderr, new RegExp(`missing token: ${token}`), token);
  }
  // A token split across the child's output pieces is still found in the result line.
  const split = await claudeBypassCall("plan", { expectOutputs: ["NONE"], pieceSize: 7 });
  assert.equal(split.exit, 0);
  assert.deepEqual(split.out, Buffer.from(`${claudeResult()}\n`));
});

test("a child that ran in another permission mode ends with exit 7 even when nothing was written", async () => {
  for (const name of Object.keys(BYPASS_CALLS)) {
    const result = await claudeBypassCall(name, { printed: claudeStream(claudeResult(), { permissionMode: "default" }) });
    assert.equal(result.exit, 7, name);
    assert.match(result.stderr, /dispatch permission mode differs: requested bypassPermissions, the child reported default;/, name);
    assert.doesNotMatch(result.stderr, /unconfirmed/, name);
    const notice = { requested: "bypassPermissions", actual: "default", status: "different" };
    assert.deepEqual(result.raw.permissionMode, notice, `${name} raw`);
    assert.deepEqual(result.portable.permissionMode, notice, `${name} portable`);
    assert.equal(result.raw.exit, 7);
    assert.equal(result.portable.exit, 7);
    // The call is otherwise intact: --out is the result and the usage was read.
    assert.deepEqual(result.out, Buffer.from(`${claudeResult()}\n`), name);
    assert.equal(result.raw.vendorUsageStatus, "ok", name);
  }
  // auto, the mode the blocked setting fell back to in the field, differs the same way.
  const auto = await claudeBypassCall("review", { printed: claudeStream(claudeResult(), { permissionMode: "auto" }) });
  assert.equal(auto.exit, 7);
  assert.equal(auto.raw.permissionMode.actual, "auto");
});

test("exit 7 comes before the worktree observation's 5, and the observation is still reported", async () => {
  const changed = (repo) => writeFileSync(join(repo, "new.txt"), "written by the child");
  const matching = await claudeBypassCall("review", { write: changed });
  assert.equal(matching.exit, 5, "with the requested mode a changed tree is still exit 5");
  const differing = await claudeBypassCall("review", { write: changed, printed: claudeStream(claudeResult(), { permissionMode: "default" }) });
  try {
    assert.equal(differing.exit, 7);
    assert.equal(differing.raw.exit, 7);
    assert.equal(differing.raw.worktreeObservation.status, "changed");
    assert.deepEqual(differing.portable.worktreeObservation, { status: "changed", pathCount: 1 });
    assert.match(differing.stderr, /dispatch worktree changed: 1 path\(s\)/);
    assert.match(differing.stderr, /dispatch permission mode differs/);
  } finally {
    for (const row of differing.raw.worktreeObservation.paths ?? []) if (row.beforePath) rmSync(dirname(row.beforePath), { recursive: true, force: true });
    for (const row of matching.raw.worktreeObservation.paths ?? []) if (row.beforePath) rmSync(dirname(row.beforePath), { recursive: true, force: true });
  }
});

test("a child that failed, or whose output failed validation, keeps its own exit when the mode differs", async () => {
  const differing = claudeStream(claudeResult(), { permissionMode: "default" });
  const failed = await claudeBypassCall("review", { printed: differing, exitCode: 1 });
  assert.equal(failed.exit, 1, "the child's own exit is kept");
  assert.equal(failed.raw.permissionMode.status, "different", "and the receipt still says what mode the child ran in");
  const invalid = await claudeBypassCall("default", { printed: claudeStream(claudeResult({ result: "" }), { permissionMode: "default" }) });
  assert.equal(invalid.exit, 4, "an invalid result keeps exit 4");
  assert.equal(invalid.raw.permissionMode.status, "different");
  const missingToken = await claudeBypassCall("default", { printed: differing, expectOutputs: ["ABSENT_TOKEN"] });
  assert.equal(missingToken.exit, 4, "a missing --expect-output token keeps exit 4");
  assert.equal(missingToken.raw.permissionMode.status, "different");
  // A failure with no start event says nothing about the mode: only a call that would
  // otherwise have succeeded is turned into 7 for lack of an answer.
  const bare = await claudeBypassCall("default", { printed: claudeStream(claudeResult(), { init: false }), exitCode: 1 });
  assert.equal(bare.exit, 1);
  assert.equal(Object.hasOwn(bare.raw, "permissionMode"), false);
});

test("a start event that does not report a permission mode is exit 7 and is told apart from a different one", async () => {
  const cases = [
    ["no start event", claudeStream(claudeResult(), { init: false })],
    ["start event without permissionMode", claudeStream(claudeResult(), { permissionMode: null })],
    ["permissionMode that is not a mode name", claudeStream(claudeResult(), { permissionMode: "bad mode\u0007!" })],
    ["permissionMode that is not a string", claudeStream(claudeResult(), { permissionMode: 5 })],
  ];
  for (const [label, printed] of cases) {
    const result = await claudeBypassCall("review", { printed });
    assert.equal(result.exit, 7, label);
    assert.match(result.stderr, /dispatch permission mode unconfirmed: requested bypassPermissions, the child's start event did not report a permission mode/, label);
    assert.doesNotMatch(result.stderr, /differs/, label);
    const notice = { requested: "bypassPermissions", actual: null, status: "unconfirmed" };
    assert.deepEqual(result.raw.permissionMode, notice, `${label} raw`);
    assert.deepEqual(result.portable.permissionMode, notice, `${label} portable`);
  }
  // The result object alone, as json mode prints it, is not an answer either.
  const bareResult = await claudeBypassCall("default", { printed: `${claudeResult()}\n` });
  assert.equal(bareResult.exit, 7);
  assert.equal(bareResult.raw.permissionMode.status, "unconfirmed");
  assert.deepEqual(bareResult.out, Buffer.from(`${claudeResult()}\n`));
});

test("the start event's account and path details are stored nowhere, and a missing result writes no stream", async () => {
  const everything = [
    ["same mode", claudeStream()],
    ["different mode", claudeStream(claudeResult(), { permissionMode: "default" })],
    ["unconfirmed", claudeStream(claudeResult(), { permissionMode: null })],
    ["no result line", claudeStream(null, { permissionMode: "default" })],
    ["no result line, same mode", claudeStream(null)],
  ];
  const forbidden = ["fixture-session-secret", "private-workdir", "memory-secret", "fixture-mcp-secret", "fixture-plugin-secret", "ANTHROPIC_API_KEY_FIXTURE", "intermediate-only-token", "\"subtype\":\"init\""];
  for (const [label, printed] of everything) {
    const result = await claudeBypassCall("review", { printed });
    const stored = [result.out.toString("utf8"), result.rawText, result.portableText, result.stderr];
    for (const text of stored) for (const secret of forbidden) assert.equal(text.includes(secret), false, `${label}: ${secret}`);
    if (label.startsWith("no result line")) {
      assert.equal(result.out.length, 0, `${label}: --out stays empty`);
      assert.equal(result.exit, 4, `${label}: no result is still the validation failure it was`);
    }
    for (const key of ["raw", "portable"]) {
      if (result[key].permissionMode) assert.deepEqual(Object.keys(result[key].permissionMode).sort(), ["actual", "requested", "status"], `${label} ${key}`);
    }
  }
});

test("the stream is read the same whatever size the child's output arrives in", async () => {
  const printed = claudeStream(claudeResult(), { between: [JSON.stringify({ type: "user", message: "x".repeat(300) })] }).trimEnd();
  for (const pieceSize of [1, 5, 64, 1000]) {
    const result = await claudeBypassCall("review", { printed, pieceSize, expectOutputs: ["NONE"] });
    assert.equal(result.exit, 0, `piece ${pieceSize}`);
    assert.deepEqual(result.out, Buffer.from(`${claudeResult()}\n`), `piece ${pieceSize}`);
  }
  const different = await claudeBypassCall("review", { printed: claudeStream(claudeResult(), { permissionMode: "default" }).trimEnd(), pieceSize: 3 });
  assert.equal(different.exit, 7);
  assert.equal(different.raw.permissionMode.actual, "default");
});

test("the stream reader skips broken lines, keeps the first start event, and bounds line size", async () => {
  // Lines that are not JSON are dropped; they neither end the read nor reach --out.
  const broken = ["not json", "{\"type\":", ""].join("\n");
  const withBroken = `${broken}\n${claudeStream(claudeResult(), { between: ["{oops", "[1,2"] })}`;
  const tolerant = await claudeBypassCall("review", { printed: withBroken, pieceSize: 4 });
  assert.equal(tolerant.exit, 0);
  assert.deepEqual(tolerant.out, Buffer.from(`${claudeResult()}\n`));
  assert.equal(tolerant.raw.permissionMode, undefined);

  // Only the first start event counts: a later one cannot turn a mismatch into a match, or the reverse.
  const laterInit = (mode) => JSON.stringify({ type: "system", subtype: "init", permissionMode: mode });
  const firstBypass = await claudeBypassCall("review", { printed: claudeStream(claudeResult(), { between: [laterInit("default")] }) });
  assert.equal(firstBypass.exit, 0);
  assert.equal(firstBypass.raw.permissionMode, undefined);
  const firstDefault = await claudeBypassCall("review", { printed: claudeStream(claudeResult(), { permissionMode: "default", between: [laterInit("bypassPermissions")] }) });
  assert.equal(firstDefault.exit, 7);
  assert.deepEqual(firstDefault.raw.permissionMode, { requested: "bypassPermissions", actual: "default", status: "different" });

  // A non-result line too large to hold is skipped; the call still ends on its result line.
  const hugeEvent = JSON.stringify({ type: "user", message: "x".repeat(MAX_VENDOR_USAGE_BYTES + 1) });
  const skipped = await claudeBypassCall("review", { printed: claudeStream(claudeResult(), { between: [hugeEvent] }) });
  assert.equal(skipped.exit, 0);
  assert.deepEqual(skipped.out, Buffer.from(`${claudeResult()}\n`));

  // A result line too large to hold fails validation and --out stays empty rather than holding the stream.
  const hugeResult = JSON.stringify({ type: "result", subtype: "success", result: "x".repeat(MAX_VENDOR_USAGE_BYTES + 1) });
  const tooLarge = await claudeBypassCall("review", { printed: claudeStream(hugeResult) });
  assert.equal(tooLarge.exit, 4);
  assert.equal(tooLarge.out.length, 0);
  // Named as too large, not as a missing result: the two failures read differently to a caller.
  assert.match(tooLarge.stderr, /output validation failed: output-too-large/);
  assert.equal(tooLarge.raw.vendorUsageStatus, "output-too-large");
  assert.equal(tooLarge.raw.permissionMode, undefined, "the start event reported bypassPermissions");
});

test("a chunk listener on a stream call sees the result line and nothing else", async () => {
  const chunks = [];
  const result = await claudeBypassCall("default", { onStdoutChunk: (chunk) => chunks.push(Buffer.from(chunk)) });
  assert.equal(result.exit, 0);
  assert.deepEqual(Buffer.concat(chunks), Buffer.from(`${claudeResult()}\n`));
  const text = Buffer.concat(chunks).toString("utf8");
  for (const secret of ["fixture-session-secret", "private-workdir", "intermediate-only-token"]) assert.equal(text.includes(secret), false, secret);
});

test("a call that requests no bypass keeps the json output and is not asked about its mode", async () => {
  for (const mode of ["plan", "review"]) {
    const printed = `${claudeResult()}\n`;
    const result = await claudeBypassCall(mode, { overrides: { hostShell: "closed" }, printed });
    assert.equal(result.exit, 0, mode);
    assert.deepEqual(result.out, Buffer.from(printed), mode);
    assert.ok(result.argv.includes("json") && !result.argv.includes("--verbose"), mode);
    assert.equal(Object.hasOwn(result.raw, "permissionMode"), false, mode);
    assert.equal(Object.hasOwn(result.portable, "permissionMode"), false, mode);
  }
});

test("the portable receipt takes the permission mode only as a requested/actual/status record", async () => {
  const { buildPortableReceipt } = await portableModule();
  const build = (permissionMode) => buildPortableReceipt(
    ...portableValues({ vendor: "claude", exit: 7 }), "cli", null, null, 1, null, [0], { requested: null, status: "not-applicable-cli" },
    null, null, null, {}, null, null, { argv: [], env: [] }, null, permissionMode,
  );
  assert.equal(Object.hasOwn(build(null), "permissionMode"), false);
  assert.deepEqual(build({ requested: "bypassPermissions", actual: "default", status: "different" }).permissionMode,
    { requested: "bypassPermissions", actual: "default", status: "different" });
  assert.deepEqual(build({ requested: "bypassPermissions", actual: null, status: "unconfirmed" }).permissionMode,
    { requested: "bypassPermissions", actual: null, status: "unconfirmed" });
  for (const bad of [
    { requested: "bypassPermissions", actual: "default", status: "other" },
    { requested: "bypassPermissions", actual: "has space", status: "different" },
    { requested: "bypassPermissions", actual: "default", status: "different", apiKeySource: "x" },
    "different",
  ]) assert.throws(() => build(bad), /portable receipt unavailable/);
});

test("--help, the skill, the Claude adapter, both READMEs and the changelog describe exit 7 and the blocked-bypass case alike", () => {
  const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
  const changelog = read("../../../CHANGELOG.md");
  const surfaces = [
    ["help", usageText()],
    ["SKILL.md", read("../skills/second-opinion/SKILL.md")],
    ["adapter-claude.md", read("../skills/second-opinion/references/adapter-claude.md")],
    ["receipts-and-internals.md", read("../skills/second-opinion/references/receipts-and-internals.md")],
    ["CHANGELOG 0.9.27", changelog.slice(changelog.indexOf("## 0.9.27"), changelog.indexOf("## 0.9.26"))],
  ];
  for (const [name, text] of surfaces) {
    assert.match(text, /disableBypassPermissionsMode/, `${name} names the setting that blocks bypass`);
    assert.match(text, /defaultMode/, `${name} says the child falls back to the setting's defaultMode`);
    assert.match(text, /--host-skills/, `${name} says where it was measured`);
    assert.match(text, /permission mode differs/, `${name} names the stderr line for a different mode`);
    assert.match(text, /permission mode unconfirmed/, `${name} names the stderr line for an unconfirmed mode`);
    assert.match(text, /permissionMode \{requested, actual, status\}/, `${name} names the receipt record`);
    assert.match(text, /exit `?7`?|exits `?7`?|`7`|exit 7|exit는 7|7이/i, `${name} states exit 7`);
    assert.match(text, /permissions\.deny/, `${name} says the host's deny rules reach the reviewer shell`);
    assert.match(text, /bypassPermissions/, name);
  }
  // The help is the one surface that spells out the order against 5 and 6 and the no-shell exception.
  const help = usageText();
  assert.match(help, /7 comes before 5 and 6/);
  assert.match(help, /--no-host-shell requests no bypass and is not checked/);
  assert.match(help, /exit 4, keep their own\s+exit/);
  // The caveat on --host-skills must not keep saying only `permissions.allow` crosses over.
  const adapter = surfaces[2][1];
  assert.doesNotMatch(adapter, /user settings의\s*`permissions\.allow`가 자식에게 전달될 수 있다/);
  assert.match(adapter, /`permissions\.allow`도[\s\S]{0,120}`permissions\.deny`는[\s\S]{0,200}`permissions\.disableBypassPermissionsMode`와 `defaultMode`/);
  // Exit 7 is listed wherever the exit codes are listed.
  assert.match(surfaces[1][1], /`5`·`6`이,[\s\S]{0,150}`7`이 추가된다/);
  assert.match(adapter, /`5`·`6`이,[\s\S]{0,150}`7`이 추가된다/);
  assert.match(surfaces[3][1], /`5`·`6`이,[\s\S]{0,150}`7`이 추가된다/);
  assert.match(help, /and 7 for a\s+claude call that would otherwise exit 0 and whose child did not report the requested bypassPermissions mode/);
  // Public documents carry no round names or dates for this.
  for (const [name, text] of surfaces.slice(0, 4)) assert.doesNotMatch(text, /\bR0\d\d\b|\bH2[0-9]\b|\b20\d\d-\d\d-\d\d\b.{0,200}permission mode|permission mode.{0,200}\b20\d\d-\d\d-\d\d\b/s, name);
});

// The receipt-field rules and the bare-family-name rule have two sources of truth: --help and the one
// SKILL.md section below. Everything else points there, so a fact fixed in one place cannot stay stale in a copy.
const CANONICAL_SECTION = "영수증 필드와 버전 없는 모델 이름 규칙 (정본)";

test("canonical facts: --help and the SKILL.md canonical section say the same thing", () => {
  const help = usageText();
  const skill = readFileSync(new URL("../skills/second-opinion/SKILL.md", import.meta.url), "utf8");
  const start = skill.indexOf(`## ${CANONICAL_SECTION}`);
  assert.ok(start >= 0, "SKILL.md has the canonical section");
  const next = skill.indexOf("\n## ", start + 1);
  const section = skill.slice(start, next < 0 ? undefined : next);
  const facts = [
    ["a null vendorUsage is not proof the vendor did not run", /`vendorUsage: null` is therefore not evidence that the vendor did not run/, /`null`은 호출하지 않았다는 뜻이 아니라/],
    ["vendorUsageStatus names the reason", /read\s+`vendorUsageStatus` to tell the two apart/, /이유는 `vendorUsageStatus`가 남긴다/],
    ["retryAfter is the last attempt's", /the final attempt's raw\s+Retry-After value is recorded \(secrets redacted\)/, /\*\*마지막 시도의\*\* `retryAfter/],
    // actualModels is reduced to two contract points, and name resolution to four.
    ["actualModels is a reference value kept only when the vendor reports a name", /actualModels is a reference value: it is kept only when the vendor reports a model\s+name, and is null when none is reported or it cannot be read/, /벤더가 보고한 모델 이름이 있을 때만 남는 참고값이고, 없거나 읽지 못하면 `null`이다/],
    ["one receipt alone does not decide a model change", /Do not rely on one receipt alone to decide whether the model changed/, /모델이 바뀌었는지 판단하는 근거로 영수증 하나에 기대지 않는다/],
    ["① a bare family name is meant to resolve to the newest, but may not", /is meant to resolve to that\s+family's newest catalog model, but depending on the catalog it can resolve to another ID or be passed as written/, /그 계열의 최신 카탈로그 모델로 풀리도록 되어 있다\. 다만 카탈로그 상태에 따라 다른 ID로 풀리거나 쓴 그대로 갈 수 있다/],
    ["② check the resolved ID with --dry-run and the receipt's model", /Check which ID a name resolved to with --dry-run \(modelRequested -> model\) before the call, and with the\s+receipt's model after it/, /호출 전에 `--dry-run` 출력의 `modelRequested`→`model`로, 호출 뒤에 영수증의 `model`로 확인한다/],
    ["③ pass the full ID when a call must be reproducible", /When a call must be reproducible, pass the full model ID/, /재현이 필요하면 전체 ID를 쓴다/],
    ["④ automatic routing rejects an unknown name with exit 2", /With --vendor omitted, a name that matches no catalog model is rejected \(exit 2\)/, /`--vendor`를 생략했는데 카탈로그에 맞는 모델이 없으면 디스패처가 실행 전에 exit 2로 거절한다/],
  ];
  for (const [fact, helpPattern, skillPattern] of facts) {
    assert.match(help, helpPattern, `--help lacks: ${fact}`);
    assert.match(section, skillPattern, `the SKILL.md canonical section lacks: ${fact}`);
  }
  // Facts only SKILL.md carries (the help has no sentence for them), pinned so the section keeps them.
  assert.match(section, /API provider 영수증은 usage가 있으면 raw·portable 모두 `cachedInputTokens`가 `null`이고/);
  assert.match(section, /\(inputTokens - cachedInputTokens\) \+ outputTokens/);
  assert.match(section, /`observed: false`는 응답 헤더를 관측하지 못했다는 뜻이다/);
  // The resolution branches stay in code; the canonical section must not narrate them again.
  for (const stale of [/날짜는 버전이 아니다/, /후보가 하나뿐이어도/, /더 새 버전이 있어도 바꾸지 않는다/]) assert.doesNotMatch(section, stale);
});

// ④ is behavior, not only wording: the documented rejection is what the code does.
test("model name contract ④: automatic routing refuses a name no catalog model matches", () => {
  const brief = join(makeTempDir("second-opinion-contract-4-"), "brief.md");
  writeFileSync(brief, "b", "utf8");
  const result = spawnSync(process.execPath, [fileURLToPath(new URL("./dispatch.mjs", import.meta.url)), "--model", "no-such-model-family-xyz", "--brief", brief, "--dry-run"], { encoding: "utf8" });
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /unknown model for automatic vendor routing|model catalog unavailable/);
});

// Model versions live in one support table per README and
// nowhere else, except a spot that states in the same sentence why it needs a version.
test("D10: model versions appear only in each README's support table or with a stated reason", () => {
  const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
  // A model ID or name that carries a version: gpt-6.2-sol, claude-opus-5-5, grok-4.7, Opus 5.5, Gemini 4, swe-2-high …
  const versioned = /\b(?:gpt-\d+(?:\.\d+)?-[a-z]+|gpt-\d+\.\d+|claude-(?:opus|sonnet|fable|haiku)-\d+-\d+|(?:opus|sonnet|fable|haiku)-\d+-\d+|grok-\d+(?:\.\d+)?|(?:Opus|Sonnet|Fable|Haiku) \d+\.\d+|gemini-4-[a-z]+|Gemini 4|swe-2(?:-[a-z]+)?|SWE-2)\b/i;
  // The reasons D10 accepts for a versioned spot are named in that same line.
  const reason = /Gemini 4|gemini-4|swe-2|SWE-2|slug|슬러그|정식 ID|exact ID|only on|에만 있는|carry a version|버전이 붙|버전을 담|because|이유|이라서|때문/i;
  const tableHeadings = { "README.md": "### Supported vendors and models", "README.ko.md": "### 지원 벤더와 모델" };
  const surfaces = [
    ["--help", usageText()],
    ["SKILL.md", read("../skills/second-opinion/SKILL.md")],
    ...readdirSync(new URL("../skills/second-opinion/references/", import.meta.url)).filter((name) => name.endsWith(".md"))
      .map((name) => [`references/${name}`, read(`../skills/second-opinion/references/${name}`)]),
  ];
  for (const name of Object.keys(tableHeadings)) {
    const url = new URL(`../../../${name}`, import.meta.url);
    if (existsSync(url)) surfaces.push([name, readFileSync(url, "utf8")]);
  }
  for (const [name, text] of surfaces) {
    let inTable = false;
    for (const [index, line] of text.split(/\r?\n/).entries()) {
      if (tableHeadings[name] && line.startsWith("#")) inTable = line.trim() === tableHeadings[name];
      if (inTable || !versioned.test(line) || reason.test(line)) continue;
      assert.fail(`${name}:${index + 1} carries a model version outside the support table without a reason: ${line.trim().slice(0, 160)}`);
    }
  }
  for (const [name, heading] of Object.entries(tableHeadings)) {
    const url = new URL(`../../../${name}`, import.meta.url);
    if (!existsSync(url)) continue;
    const text = readFileSync(url, "utf8");
    const start = text.split(/\r?\n/).findIndex((line) => line.trim() === heading);
    assert.ok(start >= 0, `${name} has the support table heading ${heading}`);
    const table = text.split(/\r?\n/).slice(start + 1).join("\n").split(/\n#/)[0];
    assert.match(table, /^\|.*\|$/m, `${name} support table has rows`);
    assert.match(table, versioned, `${name} support table names supported model versions`);
  }
});

// The pointers the public docs give must exist in the repository (and so in the public
// bundle, which keeps the plugins/ layout). README once pointed at skills/second-opinion/SKILL.md.
test("public docs point only at paths that exist", () => {
  const repoRoot = new URL("../../../", import.meta.url);
  const pluginRoot = new URL("../", import.meta.url);
  const sources = ["README.md", "README.ko.md"].filter((name) => existsSync(new URL(name, repoRoot)))
    .map((name) => [name, readFileSync(new URL(name, repoRoot), "utf8"), repoRoot]);
  for (const name of readdirSync(new URL("skills/second-opinion/references/", pluginRoot)).filter((n) => n.endsWith(".md"))) {
    sources.push([`references/${name}`, readFileSync(new URL(`skills/second-opinion/references/${name}`, pluginRoot), "utf8"), repoRoot]);
  }
  sources.push(["SKILL.md", readFileSync(new URL("skills/second-opinion/SKILL.md", pluginRoot), "utf8"), repoRoot]);
  for (const [name, text, base] of sources) {
    for (const [, path] of text.matchAll(/`((?:plugins\/second-opinion\/)?(?:skills|scripts)\/[A-Za-z0-9_./-]+\.(?:md|mjs|json))`/g)) {
      const fromRepo = existsSync(new URL(path, base));
      const fromPlugin = !path.startsWith("plugins/") && existsSync(new URL(path, pluginRoot));
      if (name.startsWith("README")) assert.ok(fromRepo, `${name} points at ${path}, which does not exist from the repository root`);
      else assert.ok(fromRepo || fromPlugin, `${name} points at ${path}, which does not exist`);
    }
  }
});

test("canonical facts: READMEs and the adapters point at the SKILL.md section and do not copy its facts", () => {
  const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
  const skill = read("../skills/second-opinion/SKILL.md");
  assert.ok(skill.split(/\r?\n/).includes(`## ${CANONICAL_SECTION}`), "the section title exists in SKILL.md as a level-2 heading");
  const refs = (name) => `../skills/second-opinion/references/${name}.md`;
  const pointing = ["../../../README.md", "../../../README.ko.md", refs("adapter-claude"), refs("adapter-codex"), refs("adapter-devin"), refs("adapter-grok")];
  for (const path of pointing) {
    assert.ok(read(path).includes(CANONICAL_SECTION), `${path} names the canonical section`);
  }
  const english = read("../../../README.md");
  assert.ok(english.includes("plugins/second-opinion/skills/second-opinion/SKILL.md"), "README.md gives the repository path of SKILL.md");
  // Copies must not come back outside the canonical sources.
  const copies = [/cachedInputTokens/, /actualModels/, /vendorUsageStatus/, /\(inputTokens/, /observed: false/, /eight-digit|8자리/];
  for (const path of [...pointing, refs("adapter-antigravity"), refs("enforcement"), refs("image-craft")]) {
    const text = read(path);
    for (const pattern of copies) assert.doesNotMatch(text, pattern, `${path} copies a canonical fact again: ${pattern}`);
  }
});

// Codex gpt-6.3-astra 구독 app-server 기반 오디오·영상 검수 회귀 시험 (T1~T10)
function writeCodexAudioCatalogHome(dir) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "models_cache.json"), JSON.stringify({
    models: [
      {
        slug: "gpt-6.2-sol",
        display_name: "GPT 6.2 Sol",
        input_modalities: ["text", "image"],
        supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }, { effort: "high" }],
      },
      {
        slug: "gpt-6.2-astra",
        display_name: "GPT 6.2 Astra",
        input_modalities: ["text", "image"],
        supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }, { effort: "high" }],
      },
      {
        slug: "gpt-6.3-astra",
        display_name: "GPT 6.3 Astra",
        input_modalities: ["text", "image", "audio"],
        supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }, { effort: "high" }, { effort: "xhigh" }],
      },
    ],
  }), "utf8");
  return dir;
}

function mockCodexAppServerSpawn({
  threadId = "0199f2c8-7a11-7b22-8c33-445566778899",
  finalAnswer = "MEDIA_VERIFIED: green-to-blue visual transition and low-to-high audio tone",
  commentary = "inspecting attached media",
  turnStatus = "completed",
  turnError = null,
  warningText = null,
  stderrWarning = null,
  rpcErrorOnId = null,
  serverRequests = [],
  closeBeforeTurnComplete = false,
  hangOnTurn = false,
  onReceived,
} = {}) {
  const received = [];
  const spawnFn = (_exe, argv, spawnOptions) => fakeChild((child) => {
    let buffer = "";
    child.stdin.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let nl;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        received.push(msg);
        onReceived?.(msg, { argv, spawnOptions, child });

        if (Object.hasOwn(msg, "id") && rpcErrorOnId === msg.id) {
          child.stdout.write(`${JSON.stringify({ id: msg.id, error: { code: -32602, message: `rejected request ${msg.id}` } })}\n`);
          continue;
        }
        if (msg.id === 1 && msg.method === "initialize") {
          child.stdout.write(`${JSON.stringify({ method: "configWarning", params: { message: "PRIVATE_HOST_CONFIG_PATH=C:\\secret\\config.toml" } })}\n`);
          child.stdout.write(`${JSON.stringify({ id: 1, result: { userAgent: "codex-cli/0.177.4" } })}\n`);
        } else if (msg.id === 2 && msg.method === "thread/start") {
          child.stdout.write(`${JSON.stringify({ id: 2, result: { thread: { id: threadId }, model: msg.params?.model ?? "gpt-6.3-astra" } })}\n`);
        } else if (msg.id === 3 && msg.method === "turn/start") {
          child.stdout.write(`${JSON.stringify({ id: 3, result: { turn: { id: "turn-1", status: "inProgress" } } })}\n`);
          if (hangOnTurn) return;
          if (stderrWarning) child.stderr.write(`${stderrWarning}\n`);
          if (warningText) child.stdout.write(`${JSON.stringify({ method: "warning", params: { message: warningText } })}\n`);
          if (serverRequests.length > 0) {
            const first = serverRequests[0];
            child.stdout.write(`${JSON.stringify(first)}\n`);
            return;
          }
          finishTurn(child);
        } else if (Object.hasOwn(msg, "id") && !msg.method) {
          // 클라이언트의 ServerRequest 거절 응답 수신 후 다음 ServerRequest 또는 턴 종료 진행
          const idx = serverRequests.findIndex((req) => req.id === msg.id);
          if (idx >= 0 && idx + 1 < serverRequests.length) {
            child.stdout.write(`${JSON.stringify(serverRequests[idx + 1])}\n`);
          } else {
            finishTurn(child);
          }
        }
      }
    });
    child.stdin.on("end", () => {
      if (!hangOnTurn) {
        child.stdout.end();
        child.stderr.end();
        queueMicrotask(() => child.emit("close", turnStatus === "completed" && !rpcErrorOnId ? 0 : 1, null));
      }
    });
    function finishTurn(c) {
      if (closeBeforeTurnComplete) {
        c.stdout.end();
        c.stderr.end();
        queueMicrotask(() => c.emit("close", 0, null));
        return;
      }
      if (commentary) {
        c.stdout.write(`${JSON.stringify({ method: "item/completed", params: { item: { id: "m0", type: "agentMessage", phase: "commentary", text: commentary } } })}\n`);
      }
      if (finalAnswer !== null) {
        c.stdout.write(`${JSON.stringify({ method: "item/agentMessage/delta", params: { itemId: "m1", delta: finalAnswer } })}\n`);
        c.stdout.write(`${JSON.stringify({ method: "item/completed", params: { item: { id: "m1", type: "agentMessage", phase: "final_answer", text: finalAnswer } } })}\n`);
      }
      c.stdout.write(`${JSON.stringify({
        method: "turn/completed",
        params: {
          threadId,
          turn: {
            id: "turn-1",
            status: turnStatus,
            ...(turnError ? { error: { message: turnError } } : {}),
            items: [],
          },
        },
      })}\n`);
    }
  });
  return { spawn: spawnFn, received };
}

function hasLocalFfmpeg() {
  const probe = spawnSync("ffmpeg", ["-version"], { shell: false, windowsHide: true, encoding: "utf8" });
  const ffprobe = spawnSync("ffprobe", ["-version"], { shell: false, windowsHide: true, encoding: "utf8" });
  return probe.status === 0 && ffprobe.status === 0;
}

test("T1: static-image Codex calls keep byte-identical codex exec -i argv and omit mediaInspection", async () => {
  const dir = makeTempDir("second-opinion-media-t1-");
  const codexHome = writeCodexAudioCatalogHome(join(dir, "codex-home"));
  const png = join(dir, "static.png");
  const rawReceipt = join(dir, "raw.jsonl");
  const portableReceipt = join(dir, "portable.jsonl");
  writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]));

  for (const op of ["image-analyze", "media-analyze"]) {
    const inv = buildVendorInvocation({
      vendor: "codex",
      operation: op,
      model: "gpt-6.3-astra",
      effort: "low",
      inputs: [png],
      isGitRepo: false,
      cwd: dir,
    });
    assert.deepEqual(inv.argv, ["exec", "-c", "approval_policy=\"never\"", "--skip-git-repo-check", "-m", "gpt-6.3-astra", "-c", "model_reasoning_effort=\"low\"", "-i", png, "-"]);
  }

  const stderr = memoryWriter();
  const code = await executeCli([
    "--vendor", "codex", "--operation", "media-analyze", "--model", "astra", "--effort", "low",
    "--brief", brief, "--input", png, "--dry-run",
  ], {
    cwd: dir,
    stdout: memoryWriter().stream,
    stderr: stderr.stream,
    env: { CODEX_HOME: codexHome, SECOND_OPINION_RECEIPT: rawReceipt, SECOND_OPINION_PORTABLE_RECEIPT: portableReceipt },
  });
  assert.equal(code, 0, stderr.value());
  assert.doesNotMatch(stderr.value(), /\bmedia=/);
  const [rawRow] = receiptLines(rawReceipt);
  const [portRow] = receiptLines(portableReceipt);
  assert.equal(Object.hasOwn(rawRow, "mediaInspection"), false);
  assert.equal(Object.hasOwn(portRow, "mediaInspection"), false);
});

test("T2/T3: media-analyze enforces extensions, modality, explicit model, modes, vendors, and file collisions", async () => {
  const dir = makeTempDir("second-opinion-media-t23-");
  const codexHome = writeCodexAudioCatalogHome(join(dir, "codex-home"));
  const audio = join(dir, "clip.mp3");
  const secretEnv = join(dir, ".env");
  const emptyAudio = join(dir, "empty.wav");
  writeFileSync(audio, Buffer.from("ID3-mock-audio-bytes"));
  writeFileSync(secretEnv, "OPENAI_API_KEY=sk-secret-do-not-attach\n", "utf8");
  writeFileSync(emptyAudio, Buffer.alloc(0));

  const deps = { env: { CODEX_HOME: codexHome }, cachePath: emptyModelCatalog(join(dir, "catalog.json")) };

  // --model astra 최신 gpt-6.3-astra 해석 통과
  const parsed = parseCli([
    "--vendor", "codex", "--operation", "media-analyze", "--model", "astra", "--effort", "low",
    "--brief", brief, "--input", audio,
  ], dir, deps);
  assert.equal(parsed.model, "gpt-6.3-astra");
  assert.equal(parsed.operation, "media-analyze");

  // audio 미지원 모델(sol -> gpt-6.2-sol, 구버전 gpt-6.2-astra) 및 --model 생략 거절
  assert.throws(
    () => parseCli(["--vendor", "codex", "--operation", "media-analyze", "--brief", brief, "--input", audio], dir, deps),
    /requires an explicit --model/,
  );
  assert.throws(
    () => parseCli(["--vendor", "codex", "--operation", "media-analyze", "--model", "sol", "--brief", brief, "--input", audio], dir, deps),
    /audio input_modalities/,
  );
  assert.throws(
    () => parseCli(["--vendor", "codex", "--operation", "image-analyze", "--model", "gpt-6.2-astra", "--brief", brief, "--input", audio], dir, deps),
    /audio input_modalities/,
  );

  // 시크릿/비미디어 확장자, 빈 오디오, --input 누락, plan/review 모드, 미지원 벤더 거절
  assert.throws(
    () => parseCli(["--vendor", "codex", "--operation", "media-analyze", "--model", "astra", "--brief", brief, "--input", secretEnv], dir, deps),
    /unsupported codex media-analyze --input extension/,
  );
  assert.throws(
    () => parseCli(["--vendor", "codex", "--operation", "media-analyze", "--model", "astra", "--brief", brief, "--input", emptyAudio], dir, deps),
    /must not be empty/,
  );
  assert.throws(
    () => parseCli(["--vendor", "codex", "--operation", "media-analyze", "--model", "astra", "--brief", brief], dir, deps),
    /media-analyze requires at least one --input/,
  );
  assert.throws(
    () => parseCli(["--vendor", "codex", "--operation", "media-analyze", "--mode", "review", "--model", "astra", "--brief", brief, "--input", audio], dir, deps),
    /mode_unsupported/,
  );
  for (const rejectedArgs of [
    ["--vendor", "claude", "--operation", "media-analyze", "--model", "opus", "--effort", "low", "--brief", brief, "--input", audio, "--out", join(dir, "c.out"), "--err", join(dir, "c.err")],
    ["--vendor", "grok", "--operation", "media-analyze", "--model", "grok", "--brief", brief, "--input", audio, "--out", join(dir, "g.out"), "--err", join(dir, "g.err")],
    ["--vendor", "devin", "--operation", "media-analyze", "--model", "swe-2-max", "--brief", brief, "--input", audio],
    ["--vendor", "codex", "--operation", "media-analyze", "--model", "astra", "--brief", brief, "--input", audio, "--out", audio],
  ]) {
    let spawned = false;
    const status = await executeCli(rejectedArgs, {
      cwd: dir,
      stderr: memoryWriter().stream,
      env: { CODEX_HOME: codexHome },
      cachePath: deps.cachePath,
      spawn: () => { spawned = true; throw new Error("must not spawn"); },
    });
    assert.equal(status, 2, JSON.stringify(rejectedArgs));
    assert.equal(spawned, false);
  }
});

test("T4: app-server hostIsolation, --dry-run no-ffmpeg invariant, and mediaInspection receipt disclosure", async () => {
  const dir = makeTempDir("second-opinion-media-t4-");
  const codexHome = writeCodexAudioCatalogHome(join(dir, "codex-home"));
  const fakeMp4 = join(dir, "video.mp4");
  const rawReceipt = join(dir, "raw.jsonl");
  const portableReceipt = join(dir, "portable.jsonl");
  writeFileSync(fakeMp4, Buffer.from("fake-mp4-header-for-dry-run"));

  let ffmpegCalled = false;
  const stdout = memoryWriter();
  const stderr = memoryWriter();
  const status = await executeCli([
    "--vendor", "codex", "--operation", "media-analyze", "--model", "astra", "--effort", "low",
    "--no-host-hooks", "--no-host-docs", "--brief", brief, "--input", fakeMp4, "--dry-run",
  ], {
    cwd: dir,
    stdout: stdout.stream,
    stderr: stderr.stream,
    spawnSync: () => { ffmpegCalled = true; throw new Error("dry-run must not invoke ffprobe/ffmpeg"); },
    env: { CODEX_HOME: codexHome, SECOND_OPINION_RECEIPT: rawReceipt, SECOND_OPINION_PORTABLE_RECEIPT: portableReceipt },
  });
  assert.equal(status, 0, stderr.value());
  assert.equal(ffmpegCalled, false);
  const dry = JSON.parse(stdout.value().trim());
  assert.deepEqual(dry.argv, ["app-server", "-c", "approval_policy=\"never\"", "--disable", "hooks", "-c", "project_doc_max_bytes=0", "--stdio"]);
  assert.equal(dry.model, "gpt-6.3-astra");
  assert.equal(dry.inputProfile, "none");
  assert.match(stderr.value(), new RegExp(`media=${JSON.stringify(CODEX_VIDEO_DISCLOSURE)}`));

  for (const sink of [rawReceipt, portableReceipt]) {
    const [row] = receiptLines(sink);
    assert.equal(row.invoked, false);
    assert.equal(row.promptBytes, 0);
    assert.equal(row.inputProfile, "none");
    assert.deepEqual(row.hostIsolation.argv, ["-c", "approval_policy=\"never\"", "--disable", "hooks", "-c", "project_doc_max_bytes=0"]);
    assert.deepEqual(row.mediaInspection, {
      mode: "video-keyframes-audio",
      disclosure: CODEX_VIDEO_DISCLOSURE,
      keyframesExtracted: 0,
      audioAttached: false,
    });
  }
});

test("T5/T9: app-server JSON-RPC full turn strips internal events, matches expect-output, and collects rollout actualModels", async () => {
  const dir = makeTempDir("second-opinion-media-t59-");
  const codexHome = writeCodexAudioCatalogHome(join(dir, "codex-home"));
  const threadId = "0199f2c8-aaaa-7bbb-8ccc-112233445566";
  const sessionsDir = join(codexHome, "sessions", "2026", "12", "14");
  mkdirSync(sessionsDir, { recursive: true });
  writeFileSync(join(sessionsDir, `rollout-2026-12-14T14-00-00-${threadId}.jsonl`), [
    JSON.stringify({ type: "token_usage_record", payload: { model: "gpt-6.3-astra", input_tokens: 120, output_tokens: 30 } }),
    JSON.stringify({
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          model_context_window: 272000,
          total_token_usage: {
            input_tokens: 120,
            cached_input_tokens: 20,
            output_tokens: 30,
            reasoning_output_tokens: 10,
            total_tokens: 150,
          },
        },
        rate_limits: { primary: { used_percent: 4.5 } },
      },
    }),
  ].join("\n") + "\n", "utf8");

  const img = join(dir, "frame.png");
  const aud = join(dir, "voice.mp3");
  const out = join(dir, "out.txt");
  const rawReceipt = join(dir, "raw.jsonl");
  const portableReceipt = join(dir, "portable.jsonl");
  writeFileSync(img, Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 9]));
  writeFileSync(aud, Buffer.from("ID3-direct-audio"));

  const mock = mockCodexAppServerSpawn({
    threadId,
    commentary: "INTERMEDIATE_COMMENTARY_ONLY",
    finalAnswer: "FINAL_AUDIO_CHECK_OK\nthree beeps then high tone",
  });
  const stderr = memoryWriter();
  // --err 없이 실행해도 app-server thread.id로 rollout usage + actualModels를 회수해야 한다.
  const code = await executeCli([
    "--vendor", "codex", "--operation", "media-analyze", "--model", "astra", "--effort", "low",
    "--no-host-hooks", "--no-host-docs", "--brief", brief,
    "--input", img, "--input", aud,
    "--out", out, "--expect-output", "FINAL_AUDIO_CHECK_OK",
  ], {
    cwd: dir,
    spawn: mock.spawn,
    stderr: stderr.stream,
    env: { CODEX_HOME: codexHome, SECOND_OPINION_RECEIPT: rawReceipt, SECOND_OPINION_PORTABLE_RECEIPT: portableReceipt },
  });
  assert.equal(code, 0, stderr.value());

  const methods = mock.received.map((m) => m.method ?? `resp:${m.id}`);
  assert.deepEqual(methods, ["initialize", "initialized", "thread/start", "turn/start"]);
  const threadStart = mock.received.find((m) => m.method === "thread/start");
  assert.equal(threadStart.params.approvalPolicy, "never");
  assert.deepEqual(threadStart.params.config, { project_doc_max_bytes: 0 });
  assert.equal(threadStart.params.ephemeral, false);

  const turnStart = mock.received.find((m) => m.method === "turn/start");
  assert.equal(turnStart.params.model, "gpt-6.3-astra");
  assert.equal(turnStart.params.effort, "low");
  assert.equal(turnStart.params.input.length, 3);
  assert.deepEqual(turnStart.params.input[0], { type: "localImage", path: img });
  assert.deepEqual(turnStart.params.input[1], { type: "localAudio", path: aud });
  assert.equal(turnStart.params.input[2].type, "text");

  const outContent = readFileSync(out, "utf8");
  assert.equal(outContent, "FINAL_AUDIO_CHECK_OK\nthree beeps then high tone\n");
  assert.doesNotMatch(outContent, /PRIVATE_HOST_CONFIG_PATH|INTERMEDIATE_COMMENTARY_ONLY/);

  for (const sink of [rawReceipt, portableReceipt]) {
    const [row] = receiptLines(sink);
    assert.equal(row.exit, 0);
    assert.equal(row.modelReported, "observed");
    assert.deepEqual(row.vendorUsage.actualModels, ["gpt-6.3-astra"]);
    assert.equal(row.vendorUsage.inputTokens, 120);
    assert.equal(row.vendorUsage.totalTokens, 150);
    assert.deepEqual(row.mediaInspection, {
      mode: "native-audio",
      disclosure: CODEX_AUDIO_DISCLOSURE,
      keyframesExtracted: 0,
      audioAttached: true,
    });
  }

  // 하위호환: token_usage_record가 없는 구형 rollout은 기존처럼 modelReported: "none" 유지
  const legacyThreadId = "0199f2c8-bbbb-7ccc-8ddd-112233445577";
  writeFileSync(join(sessionsDir, `rollout-2026-12-14T14-01-00-${legacyThreadId}.jsonl`), JSON.stringify({
    type: "event_msg",
    payload: {
      type: "token_count",
      info: {
        model_context_window: 272000,
        total_token_usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5, reasoning_output_tokens: 0, total_tokens: 15 },
      },
    },
  }) + "\n", "utf8");
  const legacyRaw = join(dir, "legacy-raw.jsonl");
  const legacyMock = mockCodexAppServerSpawn({ threadId: legacyThreadId, finalAnswer: "OK" });
  assert.equal(await executeCli([
    "--vendor", "codex", "--operation", "media-analyze", "--model", "astra", "--brief", brief, "--input", aud,
  ], {
    cwd: dir,
    spawn: legacyMock.spawn,
    stdout: memoryWriter().stream,
    stderr: memoryWriter().stream,
    env: { CODEX_HOME: codexHome, SECOND_OPINION_RECEIPT: legacyRaw },
  }), 0);
  const [legacyRow] = receiptLines(legacyRaw);
  assert.equal(legacyRow.modelReported, "none");
  assert.equal(Object.hasOwn(legacyRow.vendorUsage, "actualModels"), false);
});

test("CLI receipts record reportedModel only when vendorUsage.actualModels has length 1", async () => {
  const dir = makeTempDir("second-opinion-cli-reported-");
  const { writeCliDispatchReceipts } = await import("./core/receipt.mjs");
  for (const [label, actualModels, expected] of [
    ["single", ["claude-opus-5-5"], "claude-opus-5-5"],
    ["multiple", ["claude-opus-5-5", "claude-haiku-5-5"], null],
    ["null", null, null],
  ]) {
    const raw = join(dir, `raw-${label}.jsonl`);
    const portable = join(dir, `portable-${label}.jsonl`);
    writeCliDispatchReceipts({
      options: {
        vendor: "claude",
        operation: "text",
        mode: "default",
        cwd: dir,
        modelRequested: "opus",
        model: "claude-opus-5-5",
        effort: "high",
      },
      exit: 0,
      startedAt: Date.now() - 5,
      invoked: true,
      outputCheckStatus: "not-requested",
      env: {},
      collectUsage: () => ({
        status: "ok",
        usage: {
          source: "claude-result-json",
          actualModels,
          inputTokens: 10,
          cachedInputTokens: null,
          cacheCreationInputTokens: 0,
          cacheReadInputTokens: 0,
          outputTokens: 5,
          reasoningOutputTokens: null,
          totalTokens: 15,
          totalCostUsd: null,
          contextWindow: null,
          quotaUsedPercent: null,
        },
      }),
      resolveEffectiveMode: () => "default",
      resolveInputProfile: () => "none",
      resolveExecutableLabel: () => "claude",
    }, { receipt: raw, portableReceipt: portable }, memoryWriter().stream);
    for (const sink of [raw, portable]) {
      const row = receiptLines(sink)[0];
      assert.equal(row.modelRequested, "opus", label);
      assert.equal(row.model, "claude-opus-5-5", label);
      assert.equal(row.reportedModel, expected, label);
      assert.deepEqual(row.vendorUsage.actualModels, actualModels, label);
    }
  }
});

test("T6: app-server auto-declines ServerRequests and fails closed on media omission, rpc/turn failure, premature close, and timeout", async () => {
  const dir = makeTempDir("second-opinion-media-t6-");
  const codexHome = writeCodexAudioCatalogHome(join(dir, "codex-home"));
  const aud = join(dir, "sample.wav");
  writeFileSync(aud, Buffer.from("RIFF-mock-wav"));
  const baseArgs = ["--vendor", "codex", "--operation", "media-analyze", "--model", "astra", "--brief", brief, "--input", aud];

  // 1) ServerRequest 자동 거절 후 정상 완료 (hang 0)
  const approvalMock = mockCodexAppServerSpawn({
    serverRequests: [
      { id: "srv-1", method: "item/commandExecution/requestApproval", params: { threadId: "t", turnId: "u", itemId: "i" } },
      { id: "srv-2", method: "item/tool/requestUserInput", params: { threadId: "t", turnId: "u", itemId: "i2", questions: [] } },
    ],
    finalAnswer: "CONTINUED_WITHOUT_SHELL",
  });
  const outApproval = join(dir, "approval.out");
  assert.equal(await executeCli([...baseArgs, "--out", outApproval], {
    cwd: dir, spawn: approvalMock.spawn, stderr: memoryWriter().stream, env: { CODEX_HOME: codexHome },
  }), 0);
  assert.equal(readFileSync(outApproval, "utf8").trim(), "CONTINUED_WITHOUT_SHELL");
  const resp1 = approvalMock.received.find((m) => m.id === "srv-1");
  const resp2 = approvalMock.received.find((m) => m.id === "srv-2");
  assert.deepEqual(resp1.result, { decision: "decline" });
  assert.deepEqual(resp2.result, { answers: {} });

  // 2) 무음 생략 경고(JSON-RPC warning 및 stderr) -> turn completed여도 exit 4
  for (const omitOpt of [
    { warningText: "audio content omitted because it exceeded the supported size limit" },
    { stderrWarning: "WARN codex_core: Codex could not read the local audio attachment" },
  ]) {
    const omitMock = mockCodexAppServerSpawn({ ...omitOpt, finalAnswer: "LOOKS_FINE_FAKE_SUCCESS" });
    const errWriter = memoryWriter();
    const status = await executeCli(baseArgs, {
      cwd: dir, spawn: omitMock.spawn, stdout: memoryWriter().stream, stderr: errWriter.stream, env: { CODEX_HOME: codexHome },
    });
    assert.equal(status, 4);
    assert.match(errWriter.value(), /dispatch Codex media validation failed/);
  }

  // 3) turn.status === "failed" 및 JSON-RPC error -> exit 1
  const failedTurnMock = mockCodexAppServerSpawn({ turnStatus: "failed", turnError: "quota exceeded", finalAnswer: null });
  assert.equal(await executeCli(baseArgs, {
    cwd: dir, spawn: failedTurnMock.spawn, stdout: memoryWriter().stream, stderr: memoryWriter().stream, env: { CODEX_HOME: codexHome },
  }), 1);

  const rpcErrMock = mockCodexAppServerSpawn({ rpcErrorOnId: 2 });
  assert.equal(await executeCli(baseArgs, {
    cwd: dir, spawn: rpcErrMock.spawn, stdout: memoryWriter().stream, stderr: memoryWriter().stream, env: { CODEX_HOME: codexHome },
  }), 1);

  // 4) turn/completed 도달 전 파이프 조기 단절 -> exit 3
  const earlyCloseMock = mockCodexAppServerSpawn({ closeBeforeTurnComplete: true });
  assert.equal(await executeCli(baseArgs, {
    cwd: dir, spawn: earlyCloseMock.spawn, stdout: memoryWriter().stream, stderr: memoryWriter().stream, env: { CODEX_HOME: codexHome },
  }), 3);

  // 5) 타임아웃 -> exit 124
  const hangMock = mockCodexAppServerSpawn({ hangOnTurn: true });
  assert.equal(await executeCli([...baseArgs, "--timeout", "1"], {
    cwd: dir, spawn: hangMock.spawn, stdout: memoryWriter().stream, stderr: memoryWriter().stream, env: { CODEX_HOME: codexHome },
  }), 124);
});

test("T7: local ffmpeg extracts <=8 scene keyframes, supplements static clips, handles silent video/FLAC, and leaves 0 temp dirs", async (t) => {
  if (!hasLocalFfmpeg()) {
    t.skip("local ffmpeg/ffprobe not installed");
    return;
  }
  const dir = makeTempDir("second-opinion-media-t7-");
  const mediaTmpBase = join(dir, "isolated-tmp");
  mkdirSync(mediaTmpBase, { recursive: true });
  const codexHome = writeCodexAudioCatalogHome(join(dir, "codex-home"));

  // 1) 장면 전환 MP4 (초록 -> 파랑 -> 빨강, 1.8초 + 440Hz 오디오)
  const sceneMp4 = join(dir, "scene.mp4");
  const mkScene = spawnSync("ffmpeg", [
    "-hide_banner", "-nostdin", "-y",
    "-f", "lavfi", "-i", "color=c=green:s=320x240:d=0.6:r=10",
    "-f", "lavfi", "-i", "color=c=blue:s=320x240:d=0.6:r=10",
    "-f", "lavfi", "-i", "color=c=red:s=320x240:d=0.6:r=10",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=1.8",
    "-filter_complex", "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]",
    "-map", "[v]", "-map", "3:a",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
    sceneMp4,
  ], { shell: false, windowsHide: true, encoding: "utf8" });
  assert.equal(mkScene.status, 0, mkScene.stderr);

  // 2) 정적 단색 MP4 (장면 전환 < 2 -> 균등 간격 보충 경로 검증, 무음 영상 겸용)
  const staticSilentMp4 = join(dir, "static-silent.mp4");
  const mkStatic = spawnSync("ffmpeg", [
    "-hide_banner", "-nostdin", "-y",
    "-f", "lavfi", "-i", "color=c=navy:s=320x240:d=1.6:r=10",
    "-c:v", "libx264", "-pix_fmt", "yuv420p",
    staticSilentMp4,
  ], { shell: false, windowsHide: true, encoding: "utf8" });
  assert.equal(mkStatic.status, 0, mkStatic.stderr);

  // 3) 변환 필요 오디오 (.flac)
  const flacAudio = join(dir, "tone.flac");
  const mkFlac = spawnSync("ffmpeg", [
    "-hide_banner", "-nostdin", "-y",
    "-f", "lavfi", "-i", "sine=frequency=660:duration=1.0",
    "-c:a", "flac", flacAudio,
  ], { shell: false, windowsHide: true, encoding: "utf8" });
  assert.equal(mkFlac.status, 0, mkFlac.stderr);

  // 실행 A: 장면 전환 유음 MP4
  let capturedSceneInputs = null;
  const sceneRaw = join(dir, "scene-raw.jsonl");
  const scenePortable = join(dir, "scene-portable.jsonl");
  const sceneMock = mockCodexAppServerSpawn({
    onReceived: (msg) => {
      if (msg.method === "turn/start") {
        capturedSceneInputs = msg.params.input;
        for (const item of capturedSceneInputs) {
          if (item.type === "localImage" || item.type === "localAudio") {
            assert.equal(existsSync(item.path), true, `extracted file must exist during turn: ${item.path}`);
          }
        }
      }
    },
  });
  assert.equal(await executeCli([
    "--vendor", "codex", "--operation", "media-analyze", "--model", "astra", "--effort", "low",
    "--brief", brief, "--input", sceneMp4,
  ], {
    cwd: dir,
    baseTmpDir: mediaTmpBase,
    spawn: sceneMock.spawn,
    stdout: memoryWriter().stream,
    stderr: memoryWriter().stream,
    env: { CODEX_HOME: codexHome, SECOND_OPINION_RECEIPT: sceneRaw, SECOND_OPINION_PORTABLE_RECEIPT: scenePortable },
  }), 0);

  const sceneImages = capturedSceneInputs.filter((i) => i.type === "localImage");
  const sceneAudios = capturedSceneInputs.filter((i) => i.type === "localAudio");
  assert.ok(sceneImages.length >= 2 && sceneImages.length <= 8, `expected 2..8 scene keyframes, got ${sceneImages.length}`);
  assert.ok(sceneImages.every((i) => i.path.includes("-scene-")), "distinct scene changes must use 1st-pass scene keyframes without uniform fallback");
  assert.equal(sceneAudios.length, 1);
  assert.match(capturedSceneInputs.at(-1).text, new RegExp(CODEX_VIDEO_DISCLOSURE));
  assert.equal(readdirSync(mediaTmpBase).length, 0, "temp dir must be 100% cleaned after success");
  for (const sink of [sceneRaw, scenePortable]) {
    const [row] = receiptLines(sink);
    assert.deepEqual(row.mediaInspection, {
      mode: "video-keyframes-audio",
      disclosure: CODEX_VIDEO_DISCLOSURE,
      keyframesExtracted: sceneImages.length,
      audioAttached: true,
    });
  }

  // 실행 B: 정적 무음 MP4 (장면 전환 < 2 -> 균등 보충 >= 2..8장 + 무음 audioAttached: false)
  let capturedStaticInputs = null;
  const staticRaw = join(dir, "static-raw.jsonl");
  const staticMock = mockCodexAppServerSpawn({
    onReceived: (msg) => { if (msg.method === "turn/start") capturedStaticInputs = msg.params.input; },
  });
  assert.equal(await executeCli([
    "--vendor", "codex", "--operation", "media-analyze", "--model", "astra", "--brief", brief, "--input", staticSilentMp4,
  ], {
    cwd: dir,
    baseTmpDir: mediaTmpBase,
    spawn: staticMock.spawn,
    stdout: memoryWriter().stream,
    stderr: memoryWriter().stream,
    env: { CODEX_HOME: codexHome, SECOND_OPINION_RECEIPT: staticRaw },
  }), 0);
  const staticImages = capturedStaticInputs.filter((i) => i.type === "localImage");
  const staticAudios = capturedStaticInputs.filter((i) => i.type === "localAudio");
  assert.ok(staticImages.length >= 2 && staticImages.length <= 8, `expected 2..8 uniform keyframes, got ${staticImages.length}`);
  assert.ok(staticImages.every((i) => i.path.includes("-uniform-")), "static clip (<2 scenes) must supplement with uniform keyframes");
  assert.equal(staticAudios.length, 0);
  assert.equal(readdirSync(mediaTmpBase).length, 0, "temp dir must be 100% cleaned after silent video");
  assert.deepEqual(receiptLines(staticRaw)[0].mediaInspection, {
    mode: "video-keyframes-audio",
    disclosure: CODEX_VIDEO_DISCLOSURE,
    keyframesExtracted: staticImages.length,
    audioAttached: false,
  });

  // 실행 C: FLAC 변환 오디오 + 실패 종료 경로에서도 임시 폴더 0개 잔류 확인
  const failMock = mockCodexAppServerSpawn({ turnStatus: "failed", turnError: "simulated turn error", finalAnswer: null });
  assert.equal(await executeCli([
    "--vendor", "codex", "--operation", "media-analyze", "--model", "astra", "--brief", brief, "--input", flacAudio,
  ], {
    cwd: dir,
    baseTmpDir: mediaTmpBase,
    spawn: failMock.spawn,
    stdout: memoryWriter().stream,
    stderr: memoryWriter().stream,
    env: { CODEX_HOME: codexHome },
  }), 1);
  assert.equal(readdirSync(mediaTmpBase).length, 0, "temp dir must be 100% cleaned even when turn fails");
});

test("T8: cleanupCodexMediaTempRoot deletes 0 files outside owned temp boundary", () => {
  const outer = makeTempDir("second-opinion-media-t8-");
  const baseTmp = join(outer, "base-tmp");
  const outsideDir = join(outer, "second-opinion-codex-media-outside");
  const wrongPrefix = join(baseTmp, "not-our-folder-123");
  const missingOwner = join(baseTmp, "second-opinion-codex-media-no-owner");
  const wrongOwner = join(baseTmp, "second-opinion-codex-media-wrong-owner");
  const validOwned = join(baseTmp, "second-opinion-codex-media-valid");

  for (const d of [baseTmp, outsideDir, wrongPrefix, missingOwner, wrongOwner, validOwned]) {
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "sentinel.txt"), "keep", "utf8");
  }
  writeFileSync(join(outsideDir, ".owner"), "second-opinion\n", "utf8");
  writeFileSync(join(wrongPrefix, ".owner"), "second-opinion\n", "utf8");
  writeFileSync(join(wrongOwner, ".owner"), "foreign-project\n", "utf8");
  writeFileSync(join(validOwned, ".owner"), "second-opinion\n", "utf8");

  for (const forbidden of [
    "relative/second-opinion-codex-media-x",
    join(baseTmp, "..", "second-opinion-codex-media-outside"),
    baseTmp,
    process.cwd(),
    outsideDir,
    wrongPrefix,
    missingOwner,
    wrongOwner,
  ]) {
    const res = cleanupCodexMediaTempRoot(forbidden, baseTmp);
    assert.equal(res.removed, false, `must refuse ${forbidden}`);
  }
  for (const survived of [outsideDir, wrongPrefix, missingOwner, wrongOwner]) {
    assert.equal(existsSync(join(survived, "sentinel.txt")), true, `${survived} must remain untouched (0 files deleted)`);
  }

  const ok = cleanupCodexMediaTempRoot(validOwned, baseTmp);
  assert.deepEqual(ok, { removed: true });
  assert.equal(existsSync(validOwned), false);
});

test("T10: every public surface discloses honest Codex keyframe+audio video inspection without claiming native video_read", () => {
  const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
  const surfaces = [
    ["--help", usageText()],
    ["SKILL.md", read("../skills/second-opinion/SKILL.md")],
    ["references/adapter-codex.md", read("../skills/second-opinion/references/adapter-codex.md")],
    ["README.md", read("../../../README.md")],
    ["README.ko.md", read("../../../README.ko.md")],
    ["CHANGELOG.md", read("../../../CHANGELOG.md")],
  ];
  for (const [name, text] of surfaces) {
    assert.ok(text.includes(CODEX_VIDEO_DISCLOSURE), `${name} must include verbatim "${CODEX_VIDEO_DISCLOSURE}"`);
    assert.doesNotMatch(text, /영상 직접 읽기|\bvideo_read\b/, `${name} must never claim native video_read`);
  }
});

test("default suggested vendor routing selects Antigravity for code review across SKILL.md and both READMEs", () => {
  const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
  const skill = read("../skills/second-opinion/SKILL.md");
  const skillStart = skill.indexOf("## 벤더 선택 (사용자가 지정 안 했을 때의 기본)");
  assert.ok(skillStart >= 0, "SKILL.md must have the 벤더 선택 section");
  const skillSection = skill.slice(skillStart, skill.indexOf("\n## ", skillStart + 1));
  const skillReviewRow = skillSection.split(/\r?\n/).find((line) => line.includes("코드 리뷰·기술 설계 점검"));
  assert.ok(skillReviewRow, "SKILL.md 벤더 선택 must include the code-review row");
  assert.match(skillReviewRow, /\*\*Antigravity\*\*/);
  assert.doesNotMatch(skillReviewRow, /Codex/i);
  assert.match(skillSection, /최대 신뢰가 필요한 판단\s*\|\s*둘 다 병렬\(\*\*Antigravity\*\*\s*\+\s*\*\*Codex\*\*\)/);

  const enUrl = new URL("../../../README.md", import.meta.url);
  const koUrl = new URL("../../../README.ko.md", import.meta.url);
  if (existsSync(enUrl) && existsSync(koUrl)) {
    const en = readFileSync(enUrl, "utf8");
    const enReviewRow = en.split(/\r?\n/).find((line) => line.includes('Code review, technical audit, "find what I missed"'));
    assert.ok(enReviewRow, "README.md Suggested vendor routing must include the code-review row");
    assert.match(enReviewRow, /\*\*Antigravity\*\*/);
    assert.doesNotMatch(enReviewRow, /Codex/i);
    assert.match(en, /Decisions that really matter\s*\|\s*\*\*Antigravity \+ Codex in parallel\*\*/);

    const ko = readFileSync(koUrl, "utf8");
    const koReviewRow = ko.split(/\r?\n/).find((line) => line.includes("코드 리뷰·기술 감사"));
    assert.ok(koReviewRow, "README.ko.md routing table must include the code-review row");
    assert.match(koReviewRow, /\*\*Antigravity\*\*/);
    assert.doesNotMatch(koReviewRow, /Codex/i);
    assert.match(ko, /중요한 판단\s*\|\s*\*\*Antigravity \+ Codex 병렬\*\*/);
  }
});

// 0.9.30: 3벤더 이미지 생성 옵션(--aspect-ratio, --background, --input, --image-out, --count) 및 center-crop 결정적 시험
function buildMinimalPngHeader(width, height, colorType = 2, includeTrns = false) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8; // bitDepth
  ihdrData[9] = colorType;
  const makeChunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const t = Buffer.from(type, "ascii");
    const crc = Buffer.alloc(4);
    return Buffer.concat([len, t, data, crc]);
  };
  const chunks = [sig, makeChunk("IHDR", ihdrData)];
  if (includeTrns) chunks.push(makeChunk("tRNS", Buffer.from([0x00])));
  chunks.push(makeChunk("IEND", Buffer.alloc(0)));
  return Buffer.concat(chunks);
}

function buildMinimalJpegHeader(width, height) {
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x06, 0x4a, 0x46, 0x49, 0x46]);
  const sof0 = Buffer.alloc(11);
  sof0[0] = 0xff;
  sof0[1] = 0xc0;
  sof0.writeUInt16BE(9, 2);
  sof0[4] = 8;
  sof0.writeUInt16BE(height, 5);
  sof0.writeUInt16BE(width, 7);
  sof0[9] = 3;
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof0, Buffer.from([0xff, 0xd9])]);
}

function buildMinimalGifHeader(width, height) {
  const buf = Buffer.alloc(14);
  buf.write("GIF89a", 0, "ascii");
  buf.writeUInt16LE(width, 6);
  buf.writeUInt16LE(height, 8);
  buf[13] = 0x3b;
  return buf;
}

function buildMinimalWebpVp8xHeader(width, height, hasAlpha = false) {
  const buf = Buffer.alloc(30);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(22, 4);
  buf.write("WEBP", 8, "ascii");
  buf.write("VP8X", 12, "ascii");
  buf.writeUInt32LE(10, 16);
  buf[20] = hasAlpha ? 0x10 : 0x00;
  buf.writeUIntLE(width - 1, 24, 3);
  buf.writeUIntLE(height - 1, 27, 3);
  return buf;
}

test("0.9.30 T-IMG-1: pure Node binary image header parser reads PNG, JPEG, GIF, and WebP dimensions and alpha", () => {
  assert.deepEqual(inspectImageHeader(buildMinimalPngHeader(1024, 1536, 2)), { format: "png", width: 1024, height: 1536, hasAlpha: false });
  assert.deepEqual(inspectImageHeader(buildMinimalPngHeader(1024, 1024, 6)), { format: "png", width: 1024, height: 1024, hasAlpha: true });
  assert.deepEqual(inspectImageHeader(buildMinimalPngHeader(512, 512, 3, true)), { format: "png", width: 512, height: 512, hasAlpha: true });
  assert.deepEqual(inspectImageHeader(buildMinimalJpegHeader(1920, 1080)), { format: "jpeg", width: 1920, height: 1080, hasAlpha: false });
  assert.deepEqual(inspectImageHeader(buildMinimalGifHeader(640, 360)), { format: "gif", width: 640, height: 360, hasAlpha: false });
  assert.deepEqual(inspectImageHeader(buildMinimalWebpVp8xHeader(1600, 900, true)), { format: "webp", width: 1600, height: 900, hasAlpha: true });
  assert.equal(inspectImageHeader(Buffer.from("not-an-image")), null);
  assert.deepEqual(computeCenterCrop(1024, 1536, parseAspectRatio("9:16").value), { cropW: 864, cropH: 1536, x: 80, y: 0 });
  assert.deepEqual(computeCenterCrop(992, 1586, parseAspectRatio("16:9").value), { cropW: 992, cropH: 558, x: 0, y: 514 });
});

test("0.9.30 T-IMG-2: pre-spawn exit 2 rejections cover unsupported vendors, options, ratios, counts, conflicts, and Grok 1-input ratio mismatch", async () => {
  const dir = makeTempDir("second-opinion-img-reject-");
  const catPath = emptyModelCatalog(join(dir, "catalog.json"));
  const portraitPng = join(dir, "portrait.png");
  const squarePng = join(dir, "square.png");
  const extraPngs = Array.from({ length: 6 }, (_, idx) => {
    const p = join(dir, `ref-${idx + 1}.png`);
    writeFileSync(p, buildMinimalPngHeader(800, 800, 2));
    return p;
  });
  const badImg = join(dir, "corrupt.png");
  const nonImg = join(dir, "notes.txt");
  writeFileSync(portraitPng, buildMinimalPngHeader(600, 1000, 2));
  writeFileSync(squarePng, buildMinimalPngHeader(1000, 1000, 2));
  writeFileSync(badImg, Buffer.from("corrupt-png-bytes"));
  writeFileSync(nonImg, "plain text", "utf8");
  const out = join(dir, "res.out");
  const err = join(dir, "res.err");
  const rawReceipt = join(dir, "raw.jsonl");

  const assertRejectedBeforeSpawn = async (args, expectedRegex, extraEnv = {}) => {
    let spawned = false;
    const errWriter = memoryWriter();
    const code = await executeCli(args, {
      cwd: dir,
      cachePath: catPath,
      stdout: memoryWriter().stream,
      stderr: errWriter.stream,
      env: { SECOND_OPINION_RECEIPT: rawReceipt, ...extraEnv },
      spawn: () => { spawned = true; throw new Error("must not spawn"); },
    });
    assert.equal(code, 2, `expected exit 2 for ${JSON.stringify(args)}, got ${code}: ${errWriter.value()}`);
    assert.equal(spawned, false);
    if (expectedRegex) assert.match(errWriter.value(), expectedRegex, `stderr mismatch for ${JSON.stringify(args)}: ${errWriter.value()}`);
  };

  // 1) operation !== image-generate에 이미지 생성 플래그 전달
  await assertRejectedBeforeSpawn(["--vendor", "codex", "--operation", "text", "--brief", brief, "--aspect-ratio", "16:9"], /require.*--operation image-generate/);
  await assertRejectedBeforeSpawn(["--vendor", "codex", "--brief", brief, "--background", "transparent"], /require.*--operation image-generate/);
  await assertRejectedBeforeSpawn(["--vendor", "codex", "--brief", brief, "--image-out", join(dir, "x.png")], /require.*--operation image-generate/);
  await assertRejectedBeforeSpawn(["--vendor", "codex", "--brief", brief, "--count", "2"], /require.*--operation image-generate/);

  // 2) 미지원 벤더
  await assertRejectedBeforeSpawn(["--vendor", "claude", "--operation", "image-generate", "--model", "opus", "--effort", "low", "--brief", brief, "--out", out, "--err", err], /claude/);
  await assertRejectedBeforeSpawn(["--vendor", "devin", "--operation", "image-generate", "--model", "swe-2-max", "--brief", brief], /devin/);

  // 3) 벤더별 미지원 --aspect-ratio 값 + 허용 목록 안내
  await assertRejectedBeforeSpawn(["--vendor", "agy", "--operation", "image-generate", "--model", "gemini", "--brief", brief, "--aspect-ratio", "auto"], /agy accepts 1:1, 2:3, 3:2, 3:4, 4:3, 9:16, 16:9/);
  await assertRejectedBeforeSpawn(["--vendor", "agy", "--operation", "image-generate", "--model", "gemini", "--brief", brief, "--aspect-ratio", "19.5:9"], /agy accepts 1:1, 2:3, 3:2, 3:4, 4:3, 9:16, 16:9/);
  await assertRejectedBeforeSpawn(["--vendor", "grok", "--operation", "image-generate", "--model", "grok", "--brief", brief, "--out", out, "--err", err, "--aspect-ratio", "21:9"], /grok accepts 1:1, 16:9, 9:16, 4:3, 3:4, 3:2, 2:3, 2:1, 1:2, 19\.5:9, 9:19\.5, 20:9, 9:20, auto/);
  await assertRejectedBeforeSpawn(["--vendor", "codex", "--operation", "image-generate", "--brief", brief, "--aspect-ratio", "19.5:9"], /codex accepts 1:1, 16:9, 9:16, 4:3, 3:4, 3:2, 2:3, auto/);

  // 4) --background 미지원 벤더(grok, agy), 잘못된 값, JPEG 모순
  await assertRejectedBeforeSpawn(["--vendor", "grok", "--operation", "image-generate", "--model", "grok", "--brief", brief, "--out", out, "--err", err, "--background", "transparent"], /--background is supported only for codex.*grok image-generate accepts --aspect-ratio, --input, --image-out, --count/);
  await assertRejectedBeforeSpawn(["--vendor", "agy", "--operation", "image-generate", "--model", "gemini", "--brief", brief, "--background", "transparent"], /--background is supported only for codex.*agy image-generate accepts --aspect-ratio, --input, --image-out, --count/);
  await assertRejectedBeforeSpawn(["--vendor", "codex", "--operation", "image-generate", "--brief", brief, "--background", "checkerboard"], /codex accepts transparent, opaque, auto/);
  await assertRejectedBeforeSpawn(["--vendor", "codex", "--operation", "image-generate", "--brief", brief, "--background", "transparent", "--image-out", join(dir, "bad.jpg")], /cannot be saved to JPEG/);

  // 5) --count 범위 밖 및 비정수
  for (const badCount of ["0", "5", "-1", "1.5", "two"]) {
    await assertRejectedBeforeSpawn(["--vendor", "codex", "--operation", "image-generate", "--brief", brief, "--count", badCount], /--count must be an integer from 1 to 4/);
  }

  // 6) --input 상한 초과 및 비이미지/깨진 이미지
  await assertRejectedBeforeSpawn([
    "--vendor", "agy", "--operation", "image-generate", "--model", "gemini", "--brief", brief,
    ...extraPngs.slice(0, 4).flatMap((p) => ["--input", p]),
  ], /accepts at most 3 --input/);
  await assertRejectedBeforeSpawn([
    "--vendor", "grok", "--operation", "image-generate", "--model", "grok", "--brief", brief, "--out", out, "--err", err,
    ...extraPngs.slice(0, 4).flatMap((p) => ["--input", p]),
  ], /accepts at most 3 --input/);
  await assertRejectedBeforeSpawn([
    "--vendor", "codex", "--operation", "image-generate", "--brief", brief,
    ...extraPngs.slice(0, 6).flatMap((p) => ["--input", p]),
  ], /accepts at most 5 --input/);
  await assertRejectedBeforeSpawn(["--vendor", "codex", "--operation", "image-generate", "--brief", brief, "--input", nonImg], /unsupported image-generate --input extension/);
  await assertRejectedBeforeSpawn(["--vendor", "codex", "--operation", "image-generate", "--brief", brief, "--input", badImg], /valid PNG, JPEG, GIF, or WebP/);

  // 7) --image-out 경로 충돌
  const pngReceipt = join(dir, "raw-receipt.png");
  const pngBrief = join(dir, "brief-as-png.png");
  writeFileSync(pngBrief, "generate a blue circle", "utf8");
  await assertRejectedBeforeSpawn(["--vendor", "codex", "--operation", "image-generate", "--brief", pngBrief, "--image-out", pngBrief], /must not equal --brief/);
  await assertRejectedBeforeSpawn(["--vendor", "codex", "--operation", "image-generate", "--brief", brief, "--input", squarePng, "--image-out", squarePng], /must not equal --input/);
  await assertRejectedBeforeSpawn(["--vendor", "codex", "--operation", "image-generate", "--brief", brief, "--out", join(dir, "same.png"), "--image-out", join(dir, "same.png")], /must not refer to the same file/);
  await assertRejectedBeforeSpawn(["--vendor", "codex", "--operation", "image-generate", "--brief", brief, "--image-out", pngReceipt], /raw receipt sink|SECOND_OPINION_RECEIPT/, { SECOND_OPINION_RECEIPT: pngReceipt });

  // 8) Grok 1장 --input + 다른 --aspect-ratio 충돌 (영·한 안내 필수 검증)
  await assertRejectedBeforeSpawn([
    "--vendor", "grok", "--operation", "image-generate", "--model", "grok",
    "--brief", brief, "--out", out, "--err", err,
    "--input", portraitPng, "--aspect-ratio", "16:9",
  ], /Pass 2 or more --input images, or use --vendor codex or --vendor agy[\s\S]*입력 그림 2장 이상, 또는 Codex\/AGY 사용/);

  // 반대로 Grok 1장 --input이어도 동일 비율(1:1 + squarePng)이나 auto, 또는 2장 --input + 16:9는 parseCli 통과
  const sameRatioParsed = parseCli([
    "--vendor", "grok", "--operation", "image-generate", "--model", "grok",
    "--brief", brief, "--out", out, "--err", err,
    "--input", squarePng, "--aspect-ratio", "1:1",
  ], dir, { cachePath: catPath });
  assert.equal(sameRatioParsed.aspectRatio, "1:1");
  const twoInputsParsed = parseCli([
    "--vendor", "grok", "--operation", "image-generate", "--model", "grok",
    "--brief", brief, "--out", out, "--err", err,
    "--input", portraitPng, "--input", squarePng, "--aspect-ratio", "16:9",
  ], dir, { cachePath: catPath });
  assert.equal(twoInputsParsed.inputs.length, 2);
});

test("0.9.30 T-IMG-3: local ffmpeg center-crops drifted pixel ratios (1024x1536 -> 864x1536 for 9:16, 992x1586 -> 992x558 for 16:9), preserves .original, and retains RGBA alpha", async (t) => {
  if (!hasLocalFfmpeg()) {
    t.skip("local ffmpeg not installed");
    return;
  }
  const dir = makeTempDir("second-opinion-img-crop-");
  const catPath = emptyModelCatalog(join(dir, "catalog.json"));
  const rawReceipt = join(dir, "raw.jsonl");
  const portableReceipt = join(dir, "portable.jsonl");

  // 1) 1024x1536 RGBA 투명 PNG를 만들어 9:16 요청 -> 864x1536 center crop + .original.png 보존 + RGBA 알파 유지
  const src1024x1536 = join(dir, "src-1024x1536-rgba.png");
  const mkRgba = spawnSync("ffmpeg", [
    "-hide_banner", "-nostdin", "-y",
    "-f", "lavfi", "-i", "color=c=blue@0.0:s=1024x1536:d=0.1,format=rgba",
    "-frames:v", "1", src1024x1536,
  ], { shell: false, windowsHide: true, encoding: "utf8" });
  assert.equal(mkRgba.status, 0, mkRgba.stderr);

  const posterTarget = join(dir, "out", "poster.png");
  const code1 = await executeCli([
    "--vendor", "codex", "--operation", "image-generate", "--brief", brief,
    "--aspect-ratio", "9:16", "--background", "transparent", "--image-out", posterTarget,
  ], {
    cwd: dir,
    cachePath: catPath,
    stdout: memoryWriter().stream,
    stderr: memoryWriter().stream,
    env: { SECOND_OPINION_RECEIPT: rawReceipt, SECOND_OPINION_PORTABLE_RECEIPT: portableReceipt },
    spawn: (_exe, _argv) => fakeChild((child) => {
      let promptBuf = Buffer.alloc(0);
      child.stdin.on("data", (c) => { promptBuf = Buffer.concat([promptBuf, c]); });
      child.stdin.on("end", () => {
        const promptStr = promptBuf.toString("utf8");
        assert.match(promptStr, /transparent_background: true/);
        assert.match(promptStr, /9:16/);
        copyFileSync(src1024x1536, posterTarget);
        child.stdout.end(`Saved ${posterTarget}\n`);
        child.stderr.end();
        queueMicrotask(() => child.emit("close", 0, null));
      });
    }),
  });
  assert.equal(code1, 0);
  const croppedMeta = inspectImageFile(posterTarget);
  const origBackup = originalImageBackupPath(posterTarget);
  const backupMeta = inspectImageFile(origBackup);
  assert.deepEqual(croppedMeta, { format: "png", width: 864, height: 1536, hasAlpha: true });
  assert.deepEqual(backupMeta, { format: "png", width: 1024, height: 1536, hasAlpha: true });

  // 2) 원 결함 수치 992x1586 끌림 이미지를 내놓았을 때 16:9 요청 -> 992x558 center crop + .original 보존
  const src992x1586 = join(dir, "src-992x1586.png");
  const mkDrift = spawnSync("ffmpeg", [
    "-hide_banner", "-nostdin", "-y",
    "-f", "lavfi", "-i", "color=c=teal:s=992x1586:d=0.1",
    "-frames:v", "1", src992x1586,
  ], { shell: false, windowsHide: true, encoding: "utf8" });
  assert.equal(mkDrift.status, 0, mkDrift.stderr);

  const heroTarget = join(dir, "out", "hero.png");
  const code2 = await executeCli([
    "--vendor", "agy", "--operation", "image-generate", "--model", "gemini", "--brief", brief,
    "--input", src992x1586, "--aspect-ratio", "16:9", "--image-out", heroTarget,
  ], {
    cwd: dir,
    cachePath: catPath,
    stdout: memoryWriter().stream,
    stderr: memoryWriter().stream,
    env: { SECOND_OPINION_RECEIPT: rawReceipt, SECOND_OPINION_PORTABLE_RECEIPT: portableReceipt },
    spawn: (_exe, argv) => fakeChild((child) => {
      assert.ok(argv.includes("--add-dir"));
      child.stdin.on("end", () => {
        copyFileSync(src992x1586, heroTarget);
        child.stdout.end(`Saved ${heroTarget}\n`);
        child.stderr.end();
        queueMicrotask(() => child.emit("close", 0, null));
      });
      child.stdin.resume();
    }),
  });
  assert.equal(code2, 0);
  assert.deepEqual(inspectImageFile(heroTarget), { format: "png", width: 992, height: 558, hasAlpha: false });
  assert.deepEqual(inspectImageFile(originalImageBackupPath(heroTarget)), { format: "png", width: 992, height: 1586, hasAlpha: false });

  const rawRows = receiptLines(rawReceipt);
  const portRows = receiptLines(portableReceipt);
  assert.equal(rawRows.length, 2);
  assert.equal(portRows.length, 2);
  assert.equal(rawRows[0].imageGenerate.outputs[0].width, 864);
  assert.equal(rawRows[0].imageGenerate.outputs[0].height, 1536);
  assert.equal(rawRows[0].imageGenerate.outputs[0].cropped, true);
  assert.equal(rawRows[0].imageGenerate.outputs[0].originalPath, origBackup);
  assert.equal(rawRows[1].imageGenerate.outputs[0].width, 992);
  assert.equal(rawRows[1].imageGenerate.outputs[0].height, 558);
  assert.equal(Object.hasOwn(portRows[0], "imageGenerate"), false, "portable schema v2 stays closed");

  // 3) --background transparent인데 불투명 RGB24 이미지가 나오면 exit 4 fail-closed
  const opaqueFailTarget = join(dir, "out", "opaque-fail.png");
  const errFail = memoryWriter();
  const code3 = await executeCli([
    "--vendor", "codex", "--operation", "image-generate", "--brief", brief,
    "--background", "transparent", "--image-out", opaqueFailTarget,
  ], {
    cwd: dir,
    cachePath: catPath,
    stdout: memoryWriter().stream,
    stderr: errFail.stream,
    spawn: () => fakeChild((child) => {
      child.stdin.on("end", () => {
        copyFileSync(src992x1586, opaqueFailTarget);
        child.stdout.end("done\n");
        child.stderr.end();
        queueMicrotask(() => child.emit("close", 0, null));
      });
      child.stdin.resume();
    }),
  });
  assert.equal(code3, 4);
  assert.match(errFail.value(), /lacks an alpha channel/);
});

test("0.9.30 T-IMG-4/5: Grok parallel --count and prompt-file isolation vs Codex/AGY sequential --count and partial-failure preservation", async () => {
  const dir = makeTempDir("second-opinion-img-count-");
  const tmpBase = join(dir, "tmp-base");
  mkdirSync(tmpBase, { recursive: true });
  const catPath = emptyModelCatalog(join(dir, "catalog.json"));
  const localBrief = join(dir, "brief-immutable.md");
  writeFileSync(localBrief, "Generate minimalist geometric icons.", "utf8");
  const refDir = join(dir, "refs");
  mkdirSync(refDir, { recursive: true });
  const refA = join(refDir, "a.png");
  const refB = join(refDir, "b.png");
  writeFileSync(refA, buildMinimalPngHeader(800, 800, 2));
  writeFileSync(refB, buildMinimalPngHeader(800, 800, 2));

  // A) Grok --count 2 + --input 2장: 1회 spawn, 합성 임시 prompt-file 전달 후 삭제, 원본 brief 불변, --add-dir 미부착(Grok 세션 거부 방지)
  const grokOutJson = join(dir, "grok.json");
  const grokErrTxt = join(dir, "grok.err");
  const grokImgBase = join(dir, "grok-out", "card.jpg");
  const grokRaw = join(dir, "grok-raw.jsonl");
  let grokSpawnCount = 0;
  let observedGrokPrompt = "";
  const grokCode = await executeCli([
    "--vendor", "grok", "--operation", "image-generate", "--model", "grok",
    "--brief", localBrief, "--cwd", dir,
    "--input", refA, "--input", refB,
    "--aspect-ratio", "1:1", "--count", "2", "--image-out", grokImgBase,
    "--out", grokOutJson, "--err", grokErrTxt,
  ], {
    cwd: dir,
    baseTmpDir: tmpBase,
    cachePath: catPath,
    stdout: memoryWriter().stream,
    stderr: memoryWriter().stream,
    env: { SECOND_OPINION_RECEIPT: grokRaw },
    spawn: (_exe, argv) => {
      grokSpawnCount += 1;
      const pfIdx = argv.indexOf("--prompt-file");
      assert.ok(pfIdx >= 0);
      const pfPath = argv[pfIdx + 1];
      assert.notEqual(resolve(pfPath), resolve(localBrief));
      observedGrokPrompt = readFileSync(pfPath, "utf8");
      assert.equal(argv.includes("--add-dir"), false, "Grok daemon rejects --add-dir/additionalDirectories");
      return fakeChild((child) => {
        child.stdin.on("end", () => {
          const [p1, p2] = expandImageOutputPaths(grokImgBase, 2);
          writeFileSync(p1, buildMinimalJpegHeader(1024, 1024));
          writeFileSync(p2, buildMinimalJpegHeader(1024, 1024));
          child.stdout.end(JSON.stringify({
            text: `Saved ${p1} and ${p2}`,
            modelUsage: { "grok-4.7-build": { inputTokens: 100, outputTokens: 20 } },
            usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
          }));
          child.stderr.end();
          queueMicrotask(() => child.emit("close", 0, null));
        });
        child.stdin.resume();
      });
    },
  });
  assert.equal(grokCode, 0);
  assert.equal(grokSpawnCount, 1);
  assert.equal(readFileSync(localBrief, "utf8"), "Generate minimalist geometric icons.");
  assert.match(observedGrokPrompt, /image_edit/);
  assert.match(observedGrokPrompt, /Emit 2 parallel/);
  assert.equal(readdirSync(tmpBase).length, 0, "Grok prompt temp dir must be cleaned up");
  const grokRow = receiptLines(grokRaw)[0];
  assert.equal(grokRow.imageGenerate.count, 2);
  assert.equal(grokRow.imageGenerate.outputs.length, 2);

  // B) Codex --count 3 순차 반복 중 2회차에서 실패 시: 3회차 미실행 + 1회차 파일 및 부분 outputs 보존
  const codexImgBase = join(dir, "codex-out", "seq.png");
  const codexRaw = join(dir, "codex-seq-raw.jsonl");
  const codexTargets = expandImageOutputPaths(codexImgBase, 3);
  let codexCalls = 0;
  const codexFailCode = await executeCli([
    "--vendor", "codex", "--operation", "image-generate", "--brief", localBrief,
    "--aspect-ratio", "1:1", "--count", "3", "--image-out", codexImgBase,
  ], {
    cwd: dir,
    baseTmpDir: tmpBase,
    cachePath: catPath,
    stdout: memoryWriter().stream,
    stderr: memoryWriter().stream,
    env: { SECOND_OPINION_RECEIPT: codexRaw },
    spawn: () => {
      codexCalls += 1;
      const callNo = codexCalls;
      return fakeChild((child) => {
        child.stdin.on("end", () => {
          if (callNo === 1) {
            writeFileSync(codexTargets[0], buildMinimalPngHeader(1024, 1024, 2));
            child.stdout.end(`Saved ${codexTargets[0]}\n`);
            child.stderr.end();
            queueMicrotask(() => child.emit("close", 0, null));
          } else {
            child.stdout.end();
            child.stderr.end("simulated vendor error on 2nd image\n");
            queueMicrotask(() => child.emit("close", 1, null));
          }
        });
        child.stdin.resume();
      });
    },
  });
  assert.equal(codexFailCode, 1);
  assert.equal(codexCalls, 2, "must stop immediately after 2nd iteration fails");
  assert.equal(existsSync(codexTargets[0]), true, "1st generated image must be preserved");
  assert.equal(existsSync(codexTargets[1]), false);
  const codexFailRow = receiptLines(codexRaw)[0];
  assert.equal(codexFailRow.attempts, 2);
  assert.equal(codexFailRow.successfulAttempt, null);
  assert.equal(codexFailRow.imageGenerate.outputs.length, 1);
  assert.equal(codexFailRow.imageGenerate.outputs[0].path, codexTargets[0]);
});

test("0.9.30 T-IMG-6: public docs synchronize 0.9.30 image-generate options and remove stale paid-fallback Size/Quality guidance from adapter-codex.md", () => {
  const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
  const help = usageText();
  const skill = read("../skills/second-opinion/SKILL.md");
  const codexDoc = read("../skills/second-opinion/references/adapter-codex.md");
  const grokDoc = read("../skills/second-opinion/references/adapter-grok.md");
  const agyDoc = read("../skills/second-opinion/references/adapter-antigravity.md");
  const enReadme = read("../../../README.md");
  const koReadme = read("../../../README.ko.md");
  const changelog = read("../../../CHANGELOG.md");

  for (const flag of ["--aspect-ratio", "--background", "--image-out", "--count"]) {
    assert.ok(help.includes(flag), `--help missing ${flag}`);
    assert.ok(skill.includes(flag), `SKILL.md missing ${flag}`);
  }
  assert.doesNotMatch(codexDoc, /Size:\s*1024x1024|Quality:\s*auto/, "adapter-codex.md must not claim built-in image_gen takes Size/Quality arguments");
  assert.ok(codexDoc.includes("transparent_background") && codexDoc.includes("referenced_image_paths"));
  assert.ok(grokDoc.includes("19.5:9") && grokDoc.includes("image_edit"));
  assert.ok(agyDoc.includes("ImagePaths") || agyDoc.includes("--aspect-ratio"));
  assert.ok(help.includes("IMAGE GENERATION (--operation image-generate)") && help.includes("  --aspect-ratio <r> : agy accepts "));
  assert.ok(help.includes("Exact ratio check  : when an explicit non-auto --aspect-ratio differs from generated pixels (>0.5%)"));
  assert.ok(enReadme.includes("version-0.9.32") && /ratio,\s*background,\s*count,\s*and reference images/.test(enReadme));
  assert.ok(koReadme.includes("버전 0.9.32") && koReadme.includes("비율·배경·장수·참고 그림"));
  assert.match(changelog, /^## 0\.9\.30 — 2026-12-15$/m);
});

// The vendor explains a refusal only in its answer body, which goes to --out. A caller
// that reads stderr used to see "not created" and nothing about why.
async function runImageRefusal(vendor, answer, { env = {}, extra = [], write, chunks } = {}) {
  const dir = makeTempDir("second-opinion-img-refusal-");
  const localBrief = join(dir, "brief.md");
  writeFileSync(localBrief, "Generate a clean square icon.", "utf8");
  const target = join(dir, "icon.png");
  const out = join(dir, "answer.out");
  const raw = join(dir, "raw.jsonl");
  const portable = join(dir, "portable.jsonl");
  const stderr = memoryWriter();
  const code = await executeCli([
    "--vendor", vendor, "--operation", "image-generate", "--model", { grok: "grok", agy: "gemini", codex: "luna" }[vendor],
    "--brief", localBrief, "--cwd", dir, "--image-out", target, "--out", out, "--err", join(dir, "answer.err"), ...extra,
  ], {
    cwd: dir,
    baseTmpDir: makeTempDir("second-opinion-img-refusal-tmp-"),
    cachePath: emptyModelCatalog(join(dir, "catalog.json")),
    stdout: memoryWriter().stream,
    stderr: stderr.stream,
    env: { SECOND_OPINION_RECEIPT: raw, SECOND_OPINION_PORTABLE_RECEIPT: portable, ...env },
    spawn: () => fakeChild((child) => {
      child.stdin.on("end", () => {
        write?.(target);
        // chunks를 주면 그 조각들을 차례로 따로 쓴다. 캡처 상한 경계를 정확히 맞추기 위해서다.
        // 실제 자식처럼 stdout을 다 읽힌 뒤에 닫는다. 큰 본문은 --out 쓰기가 밀려 늦게 읽히기 때문이다.
        if (chunks) {
          child.stdout.once("end", () => queueMicrotask(() => child.emit("close", 0, null)));
          for (const piece of chunks.slice(0, -1)) child.stdout.write(piece);
          child.stdout.end(chunks.at(-1));
          child.stderr.end();
          return;
        }
        child.stdout.end(vendor === "grok" ? JSON.stringify({
          text: answer, stopReason: "EndTurn",
          usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 }, modelUsage: { grok: {} },
        }) : answer);
        child.stderr.end();
        queueMicrotask(() => child.emit("close", 0, null));
      });
      child.stdin.resume();
    }),
  });
  const line = stderr.value().split("\n").find((item) => item.startsWith("dispatch image answer ")) ?? null;
  return { code, line, stderr: stderr.value(), body: readFileSync(out, "utf8"), raw: receiptLines(raw)[0], portable: receiptLines(portable)[0], target };
}

test("image refusal: the reason in the vendor's answer reaches stderr on grok, agy and codex, exit stays 4", async () => {
  const reason = "I could not generate the image.\nHTTP 403 personal-team-blocked:spending-limit (credits exhausted).";
  for (const vendor of ["grok", "agy", "codex"]) {
    const result = await runImageRefusal(vendor, reason);
    assert.equal(result.code, 4, `${vendor}: ${result.stderr}`);
    assert.match(result.stderr, /dispatch image validation failed: expected generated image was not created: /);
    assert.equal(result.line, `dispatch image answer (${vendor}, no image; full text in --out or stdout): I could not generate the image. HTTP 403 personal-team-blocked:spending-limit (credits exhausted).`);
    assert.match(result.body, /personal-team-blocked:spending-limit/, "--out keeps the answer");
    assert.equal(result.raw.exit, 4);
    assert.deepEqual(Object.keys(result.raw.imageGenerate), ["aspectRatio", "background", "count", "inputCount", "imageOut", "outputs"]);
    assert.doesNotMatch(JSON.stringify([result.raw, result.portable]), /I could not generate|\(credits exhausted\)/, "receipts hold no answer text");
    if (vendor === "grok") assert.equal(result.raw.failureClass, "auth-failed");
  }
});

test("image refusal: credentials are redacted before the 1024-character cap and control characters cannot split the line", async () => {
  const secret = "xai-secret-0123456789-abcdefghijklmnopqrstuvwxyz";
  const env = { XAI_API_KEY: secret };
  // Each offset puts the key across a different side of the head cut.
  for (const offset of [470, 490, 505, 515]) {
    const { line } = await runImageRefusal("grok", `HEAD${"a".repeat(offset)}${secret}${"b".repeat(3000)}TAIL`, { env });
    const excerpt = line.slice(line.indexOf("): ") + 3);
    assert.ok([...excerpt].length <= 1024, `${[...excerpt].length}`);
    assert.ok(excerpt.startsWith("HEAD") && excerpt.endsWith("TAIL") && excerpt.includes(" [...] "), excerpt);
    assert.doesNotMatch(excerpt, /xai-|secret|0123/, "no fragment of the key survives the cut");
  }
  const { line } = await runImageRefusal("grok", `refused\r\n\u001b[31mkey ${secret}\u0000\u2028end`, { env });
  assert.ok(line.endsWith("): refused [31mkey [REDACTED] end"), line);
});

test("image refusal: stale targets and missing --count images also carry the answer; other image failures and successes do not", async () => {
  const stale = await runImageRefusal("grok", "quota reached", { write: (target) => { writeFileSync(target, "x"); } });
  assert.equal(stale.code, 4);
  assert.equal(stale.line, null, `a file exists but is unreadable, so there is no refusal line: ${stale.stderr}`);
  const ok = await runImageRefusal("grok", "Saved.", { write: (target) => { writeFileSync(target, buildMinimalPngHeader(512, 512, 2)); } });
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(ok.line, null);

  const dir = makeTempDir("second-opinion-img-refusal-stale-");
  const old = join(dir, "old.png");
  writeFileSync(old, buildMinimalPngHeader(200, 200, 2));
  const past = new Date(Date.now() - 15_000);
  utimesSync(old, past, past);
  const options = { vendor: "grok", cwd: dir, imageOut: old };
  const envelope = Buffer.from(JSON.stringify({ text: "quota reached" }));
  const preExistingTargets = snapshotImageTargetState([old]);
  assert.throws(
    () => finalizeImageGenerateOutputs(options, { jsonEnvelopeBuf: envelope, startedAt: Date.now(), preExistingTargets, adapter: GROK_ADAPTER }),
    (error) => /not updated/.test(error.message) && error.vendorAnswer === "quota reached",
  );
  assert.throws(
    () => finalizeImageGenerateOutputs({ vendor: "grok", cwd: dir, count: 2 }, { jsonEnvelopeBuf: envelope, startedAt: Date.now(), adapter: GROK_ADAPTER }),
    (error) => /expected 2 generated images/.test(error.message) && error.vendorAnswer === "quota reached",
  );
});

// 아래 시험의 키는 모두 가짜 값이다.
const excerptOf = (line) => line.slice(line.indexOf("): ") + 3);

// 시험 키가 stderr 어디에도 4자 이상 이어서 나오지 않는지 본다. 더 긴 조각은 4자 조각을 품는다.
const assertNoKeyFragment = (text, keys) => {
  for (const key of keys) {
    for (let at = 0; at + 4 <= key.length; at += 1) assert.ok(!text.includes(key.slice(at, at + 4)), `${key.slice(at, at + 4)} in ${text.slice(0, 400)}`);
  }
};
const NESTED_KEYS = { APP_TOKEN: "beta", XAI_API_KEY: "xai-beta-999988887777" };

test("image refusal: an answer cut at the 1 MiB capture limit is not shown and no key fragment reaches stderr", async () => {
  const MiB = 1024 * 1024;
  const key = NESTED_KEYS.XAI_API_KEY;
  const head = "head reason: credits exhausted ";
  const cases = [
    // 앞 청크가 정확히 1 MiB에서 키 가운데로 끝나고, 나머지는 버려지는 청크에 있다.
    ...[1, 4, 9, 13, 20].map((at) => [`${head}${" ".repeat(MiB - head.length - at)}${key.slice(0, at)}`, `${key.slice(at)} tail reason`]),
    // 공백 1 MiB가 앞 청크를 채우고 그 끝에 키 조각이 온다. 정규화하면 키 조각이 맨 앞으로 당겨진다.
    [`${" ".repeat(MiB - 13)}${key.slice(0, 13)}`, `${key.slice(13)} beta tail reason`],
    // 공백 1 MiB 뒤의 버려지는 청크에 키 조각이 온다.
    [" ".repeat(MiB), `${key.slice(5)} tail reason`],
  ];
  for (const vendor of ["codex", "agy"]) {
    for (const chunks of cases) {
      assert.equal(Buffer.byteLength(chunks[0]), MiB);
      const result = await runImageRefusal(vendor, "", { env: NESTED_KEYS, chunks });
      assert.equal(result.code, 4, result.stderr);
      assert.equal(result.line, `dispatch image answer (${vendor}, no image; full text in --out or stdout): answer exceeds the 1 MiB capture limit; not shown here`);
      assertNoKeyFragment(result.stderr, Object.values(NESTED_KEYS));
      assert.equal(result.body, chunks.join(""), "--out keeps the whole answer");
    }
  }
});

test("image refusal: an answer the capture kept whole is shown even at or past 1 MiB", async () => {
  const MiB = 1024 * 1024;
  const key = NESTED_KEYS.XAI_API_KEY;
  // 하나의 청크로 정확히 1 MiB이면 버린 것이 없다.
  const exact = `head reason ${" ".repeat(MiB - 12 - ` beta ${key} tail reason`.length)} beta ${key} tail reason`;
  assert.equal(Buffer.byteLength(exact), MiB);
  const one = await runImageRefusal("codex", "", { env: NESTED_KEYS, chunks: [exact] });
  assert.equal(excerptOf(one.line), "head reason [REDACTED] [REDACTED] tail reason");
  // 상한 아래에서 시작한 청크는 1 MiB를 넘겨도 통째로 든다. 청크 경계에 걸친 키도 전문에서 가린다.
  const crossing = [`head reason ${" ".repeat(MiB - 12 - 30)}${key.slice(0, 9)}`, `${key.slice(9)} beta tail reason`];
  const two = await runImageRefusal("agy", "", { env: NESTED_KEYS, chunks: crossing });
  assert.equal(excerptOf(two.line), "head reason [REDACTED] [REDACTED] tail reason");
  assertNoKeyFragment(one.stderr + two.stderr, Object.values(NESTED_KEYS));
});

test("image refusal: a nested key at either excerpt boundary of a long uncut answer does not leak", async () => {
  const key = NESTED_KEYS.XAI_API_KEY;
  // 가린 [REDACTED]가 앞 발췌 끝(508자)과 뒤 발췌 시작(끝에서 509자)에 걸치도록 자리를 옮긴다.
  for (const [front, back] of [[490, 488], [497, 492], [500, 495], [503, 500], [506, 485]]) {
    const answer = `HEAD${"a".repeat(front)}${key} beta${"b".repeat(3000)}beta ${key}${"c".repeat(back)}TAIL`;
    const result = await runImageRefusal("agy", answer, { env: NESTED_KEYS });
    const excerpt = excerptOf(result.line);
    assert.ok([...excerpt].length <= 1024, `${[...excerpt].length}`);
    assert.ok(excerpt.startsWith("HEAD") && excerpt.endsWith("TAIL") && excerpt.includes(" [...] "), excerpt);
    assertNoKeyFragment(result.stderr, Object.values(NESTED_KEYS));
  }
});

test("image refusal: a short key inside a longer one and a key written with other whitespace are redacted whole", async () => {
  const line = async (env, answer) => excerptOf((await runImageRefusal("agy", answer, { env })).line);
  for (const env of [
    { APP_TOKEN: "beta", XAI_API_KEY: "xai-beta-999988887777" },
    { XAI_API_KEY: "xai-beta-999988887777", APP_TOKEN: "beta" },
  ]) assert.equal(await line(env, "HTTP 403 key=xai-beta-999988887777 and beta"), "HTTP 403 key=[REDACTED] and [REDACTED]");
  const bearer = { AUTH_TOKEN: "Bearer fake-secret-99999" };
  for (const separator of ["\n", "\u0000", "  ", "\t\r\n", "\u0085", "\u2028"]) {
    assert.equal(await line(bearer, `failed: Bearer${separator}fake-secret-99999 end`), "failed: [REDACTED] end", JSON.stringify(separator));
  }
  assert.equal(await line({ DB_PASSWORD: "correct\nhorse battery" }, "pw=correct horse\tbattery."), "pw=[REDACTED].");
  assert.equal(await line({ MY_SECRET: "fake-trailing-key\n" }, "key=fake-trailing-key."), "key=[REDACTED].");
});

test("image refusal: a UTF-16 Grok answer reaches stderr as the decoded text", async () => {
  const reason = "HTTP 403 personal-team-blocked:spending-limit (credits exhausted).";
  const json = JSON.stringify({
    text: reason, stopReason: "EndTurn",
    usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 }, modelUsage: { grok: {} },
  });
  const result = await runImageRefusal("grok", "", { chunks: [Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(json, "utf16le")])] });
  assert.equal(result.code, 4, result.stderr);
  assert.equal(result.line, `dispatch image answer (grok, no image; full text in --out or stdout): ${reason}`);

  // 호출자가 넘긴 답 본문이 봉투 재파싱보다 앞선다.
  const envelope = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(JSON.stringify({ text: "quota reached" }), "utf16le")]);
  assert.throws(
    () => finalizeImageGenerateOutputs({ vendor: "grok", cwd: makeTempDir("second-opinion-img-refusal-utf16-"), count: 2 }, {
      jsonEnvelopeBuf: envelope, authorText: "quota reached", startedAt: Date.now(), adapter: GROK_ADAPTER,
    }),
    (error) => /expected 2 generated images/.test(error.message) && error.vendorAnswer === "quota reached",
  );
});

test("image refusal: help and docs describe the stderr answer line", () => {
  const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
  for (const [name, text] of Object.entries({
    help: usageText(),
    skill: read("../skills/second-opinion/SKILL.md"),
    grok: read("../skills/second-opinion/references/adapter-grok.md"),
    receipts: read("../skills/second-opinion/references/receipts-and-internals.md"),
  })) assert.ok(text.includes("dispatch image answer"), name);
  assert.match(usageText(), /No image \(exit 4\)/);
  assert.match(usageText(), /answer exceeds the 1 MiB capture limit; not shown here/);
});

test("image refusal: grok single-image call without --image-out exits 4 while codex stays exit 0, and docs match", async () => {
  const refusalText = "content policy refusal";
  const expectedKeys = ["aspectRatio", "background", "count", "inputCount", "imageOut", "outputs"];

  for (const label of ["count-omitted", "count-1"]) {
    const dir = makeTempDir(`second-opinion-grok-no-out-${label}-`);
    const localBrief = join(dir, "brief.md");
    writeFileSync(localBrief, "Generate a clean square icon.", "utf8");
    const out = join(dir, "answer.out");
    const raw = join(dir, "raw.jsonl");
    const portable = join(dir, "portable.jsonl");
    const stderr = memoryWriter();
    const extra = label === "count-1" ? ["--count", "1"] : [];
    const code = await executeCli([
      "--vendor", "grok", "--operation", "image-generate", "--model", "grok",
      "--brief", localBrief, "--cwd", dir, "--out", out, "--err", join(dir, "answer.err"), ...extra,
    ], {
      cwd: dir,
      baseTmpDir: makeTempDir(`second-opinion-grok-no-out-tmp-${label}-`),
      cachePath: emptyModelCatalog(join(dir, "catalog.json")),
      stdout: memoryWriter().stream,
      stderr: stderr.stream,
      env: { SECOND_OPINION_RECEIPT: raw, SECOND_OPINION_PORTABLE_RECEIPT: portable },
      spawn: () => fakeChild((child) => {
        child.stdin.on("end", () => {
          child.stdout.end(JSON.stringify({
            text: refusalText,
            stopReason: "EndTurn",
            usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
            modelUsage: { grok: {} },
          }));
          child.stderr.end();
          queueMicrotask(() => child.emit("close", 0, null));
        });
        child.stdin.resume();
      }),
    });
    assert.equal(code, 4, `${label}: ${stderr.value()}`);
    assert.match(stderr.value(), /dispatch image validation failed: expected 1 generated image for --count 1, found 0/);
    assert.ok(
      stderr.value().includes(`dispatch image answer (grok, no image; full text in --out or stdout): ${refusalText}`),
      `${label}: ${stderr.value()}`,
    );
    const rawRow = receiptLines(raw)[0];
    const portableRow = receiptLines(portable)[0];
    assert.equal(rawRow.exit, 4);
    assert.deepEqual(Object.keys(rawRow.imageGenerate), expectedKeys);
    assert.equal(rawRow.imageGenerate.imageOut, null);
    assert.deepEqual(rawRow.imageGenerate.outputs, []);
    assert.doesNotMatch(JSON.stringify([rawRow, portableRow]), /content policy refusal/, "receipts hold no answer text");
  }

  // Codex has requiresCountMatch: false, so omitting --image-out without images still exits 0.
  const codexDir = makeTempDir("second-opinion-codex-no-out-");
  const codexBrief = join(codexDir, "brief.md");
  writeFileSync(codexBrief, "Generate a clean square icon.", "utf8");
  const codexRaw = join(codexDir, "raw.jsonl");
  const codexErr = memoryWriter();
  const codexCode = await executeCli([
    "--vendor", "codex", "--operation", "image-generate", "--model", "luna",
    "--brief", codexBrief, "--cwd", codexDir, "--out", join(codexDir, "answer.out"), "--err", join(codexDir, "answer.err"),
  ], {
    cwd: codexDir,
    baseTmpDir: makeTempDir("second-opinion-codex-no-out-tmp-"),
    cachePath: emptyModelCatalog(join(codexDir, "catalog.json")),
    stdout: memoryWriter().stream,
    stderr: codexErr.stream,
    env: { SECOND_OPINION_RECEIPT: codexRaw },
    spawn: () => fakeChild((child) => {
      child.stdin.on("end", () => {
        child.stdout.end(`${refusalText}\n`);
        child.stderr.end();
        queueMicrotask(() => child.emit("close", 0, null));
      });
      child.stdin.resume();
    }),
  });
  assert.equal(codexCode, 0, codexErr.value());
  assert.doesNotMatch(codexErr.value(), /dispatch image answer /);
  const codexRawRow = receiptLines(codexRaw)[0];
  assert.deepEqual(Object.keys(codexRawRow.imageGenerate), expectedKeys);
  assert.equal(codexRawRow.imageGenerate.imageOut, null);
  assert.deepEqual(codexRawRow.imageGenerate.outputs, []);

  // Verify the 5 synced doc surfaces describe the single-image --image-out omission rule.
  const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
  assert.match(usageText(), /recoverable images are fewer than --count \(including grok --count 1\s+without --image-out\)/);
  assert.ok(read("../skills/second-opinion/SKILL.md").includes("Grok 장수 부족(1장 `--image-out` 생략 포함)"));
  assert.ok(read("../skills/second-opinion/references/adapter-grok.md").includes("목표 그림이 없거나 회수된 그림이 `--count`보다 부족하면(`--image-out` 생략 1장 호출 포함)"));
  assert.ok(read("../skills/second-opinion/references/receipts-and-internals.md").includes("장수 부족(Grok 1장 `--image-out` 생략 포함)으로"));
  const changelog = read("../../../CHANGELOG.md");
  assert.ok(changelog.includes("`expected 1 generated image for --count 1, found 0`"));
  assert.ok(changelog.includes("Grok `image-generate` 1장 `--image-out` 생략 시 회수 가능한 이미지가 없으면 `exit 0` 대신 `exit 4`로 실패"));
});

test("redactEvidenceValue: blocks overlapping, nested, whitespace/C1, and trimmed secret variants while preserving unmatched text", () => {
  // 겹치는 키("ab" + "bc" in "abc")가 단일 [REDACTED]로 합쳐져 꼬리가 새지 않는다.
  assert.equal(redactEvidenceValue("abc", { A_TOKEN: "ab", B_SECRET: "bc" }), "[REDACTED]");
  assert.equal(redactEvidenceValue("abc", { B_SECRET: "bc", A_TOKEN: "ab" }), "[REDACTED]");

  // 긴 키 안에 든 짧은 키(환경변수 순서 무관)가 양쪽 조각을 남기지 않는다.
  const nestedA = { APP_TOKEN: "beta", XAI_API_KEY: "xai-beta-999988887777" };
  const nestedB = { XAI_API_KEY: "xai-beta-999988887777", APP_TOKEN: "beta" };
  for (const env of [nestedA, nestedB]) {
    assert.equal(redactEvidenceValue("key=xai-beta-999988887777 and beta", env), "key=[REDACTED] and [REDACTED]");
  }

  // 공백·개행·탭·NUL·C1 제어문자(\x85, \x9b)·줄구분자 변형 키를 가린다.
  const bearerEnv = { AUTH_TOKEN: "Bearer fake-secret-99999" };
  for (const sep of [" ", "  ", "\n", "\r\n", "\t", "\u0000", "\u0085", "\u009b", "\u2028"]) {
    assert.equal(redactEvidenceValue(`hdr=Bearer${sep}fake-secret-99999!`, bearerEnv), "hdr=[REDACTED]!", JSON.stringify(sep));
  }

  // 앞뒤 공백·개행이 붙은 비밀값도 trimmed 꼴까지 가린다.
  assert.equal(redactEvidenceValue("key=fake-trailing-key.", { MY_SECRET: "fake-trailing-key\n" }), "key=[REDACTED].");
  assert.equal(redactEvidenceValue("key=fake-edge-key.", { MY_API_KEY: "  \tfake-edge-key\r\n" }), "key=[REDACTED].");

  // 공백/제어문자뿐인 비밀값은 일반 공백을 망가뜨리지 않는다.
  assert.equal(redactEvidenceValue("plain reason here", { BLANK_PASSWORD: "   \n\t" }), "plain reason here");

  // 비밀값과 일치하지 않으면 원문 바이트(개행·탭·C1 제어문자·연속 공백 포함)를 바꾸지 않는다.
  const untouched = "keep\r\n\u0085\tlines  and  spaces\n";
  assert.equal(redactEvidenceValue(untouched, nestedA), untouched);

  // redactArgv, redactNullable, receiptEvidence().incomplete_details.reason도 같은 보호를 받는다.
  const comboEnv = { A_TOKEN: "ab", B_SECRET: "bc", MY_PASSWORD: "fake-pw\n", APP_TOKEN: "beta", XAI_API_KEY: "xai-beta-999988887777" };
  assert.deepEqual(
    redactArgv(["--flag", "abc", "xai-beta-999988887777", "fake-pw", untouched], comboEnv),
    ["--flag", "[REDACTED]", "[REDACTED]", "[REDACTED]", untouched],
  );
  assert.equal(redactNullable(null, comboEnv), null);
  assert.equal(redactNullable(undefined, comboEnv), null);
  assert.equal(redactNullable("val=abc", comboEnv), "val=[REDACTED]");
  assert.equal(redactNullable(untouched, comboEnv), untouched);
  const evidence = receiptEvidence({
    effortRequested: "fake-pw",
    promptSource: "abc",
    providerStopSignals: {
      finish_reason: "xai-beta-999988887777",
      finishReason: "stop",
      incomplete_details: { reason: "abc and xai-beta-999988887777 via fake-pw" },
    },
  }, true, null, comboEnv);
  assert.equal(evidence.effortRequested, "[REDACTED]");
  assert.equal(evidence.promptSource, "[REDACTED]");
  assert.equal(evidence.finish_reason, "[REDACTED]");
  assert.equal(evidence.finishReason, "stop");
  assert.equal(evidence.incomplete_details.reason, "[REDACTED] and [REDACTED] via [REDACTED]");
});

test("0.9.30 T-IMG-7: pre-existing stale --image-out files fail closed (exit 4) without mutation when vendor writes nothing, while real overwrites and fresh session recoveries succeed", async () => {
  const dir = makeTempDir("second-opinion-img-stale-");
  const tmpBase = makeTempDir("second-opinion-img-stale-tmp-");
  const catPath = emptyModelCatalog(join(dir, "catalog.json"));
  const localBrief = join(dir, "brief.md");
  writeFileSync(localBrief, "Generate a clean square icon.", "utf8");
  const pastDate = new Date(Date.now() - 15_000);
  const img7ReadReceipt = (receiptPath) => {
    try {
      if (!existsSync(receiptPath)) return null;
      const row = receiptLines(receiptPath)[0];
      if (!row) return null;
      return {
        exit: row.exit ?? null,
        invoked: row.invoked ?? null,
        durationSec: row.durationSec ?? null,
        attempts: row.attempts ?? null,
        outputCheckStatus: row.outputCheckStatus ?? null,
        failureClass: row.failureClass ?? null,
        failureActor: row.failureActor ?? null,
        remedy: row.remedy ?? null,
        ...(row.vendorDenial ? { vendorDenial: row.vendorDenial } : {}),
        imageGenerate: row.imageGenerate ?? null,
      };
    } catch (err) {
      return { error: String(err) };
    }
  };
  const img7Diag = (label, { code, expected, stdout, stderr, files = [], receipt = null, actual }) => {
    const fileStats = files.map((filePath) => {
      try {
        if (!existsSync(filePath)) return { path: filePath, exists: false };
        const info = statSync(filePath);
        return { path: filePath, exists: true, size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs };
      } catch (err) {
        return { path: filePath, error: String(err) };
      }
    });
    return `${label}: ${JSON.stringify({ nowMs: Date.now(), label, code, expected, actual, stdout, stderr, files: fileStats, receipt })}`;
  };

  // 1) 단일 --image-out 경로에 stale 2:3 PNG가 이미 있을 때 자식이 아무 파일도 쓰지 않고(응답에 경로만 언급) exit 0 종료 -> exit 4 + 원본 stale 바이트 무손상 + .original 미생성
  const staleSingle = join(dir, "stale-single.png");
  const staleSingleBytes = buildMinimalPngHeader(200, 300, 2);
  writeFileSync(staleSingle, staleSingleBytes);
  utimesSync(staleSingle, pastDate, pastDate);
  const singleRaw = join(dir, "single-raw.jsonl");
  const singleOut = memoryWriter();
  const singleErr = memoryWriter();
  const singleCode = await executeCli([
    "--vendor", "agy", "--operation", "image-generate", "--model", "gemini",
    "--brief", localBrief, "--cwd", dir,
    "--aspect-ratio", "1:1", "--image-out", staleSingle,
  ], {
    cwd: dir,
    baseTmpDir: tmpBase,
    cachePath: catPath,
    stdout: singleOut.stream,
    stderr: singleErr.stream,
    env: { SECOND_OPINION_RECEIPT: singleRaw },
    spawn: () => fakeChild((child) => {
      child.stdin.on("end", () => {
        child.stdout.end(`Upstream 503 capacity unavailable; did not update ${staleSingle}\n`);
        child.stderr.end();
        queueMicrotask(() => child.emit("close", 0, null));
      });
      child.stdin.resume();
    }),
  });
  assert.equal(singleCode, 4, singleCode === 4 ? undefined : img7Diag("stale-single", {
    code: singleCode,
    expected: 4,
    stdout: singleOut.value(),
    stderr: singleErr.value(),
    files: [staleSingle, originalImageBackupPath(staleSingle)],
    receipt: img7ReadReceipt(singleRaw),
  }));
  assert.deepEqual(readFileSync(staleSingle), staleSingleBytes, "stale target bytes must remain untouched");
  assert.equal(existsSync(originalImageBackupPath(staleSingle)), false, "stale target must not be cropped or backed up to .original");
  assert.equal(receiptLines(singleRaw)[0].exit, 4);
  assert.equal(receiptLines(singleRaw)[0].imageGenerate.outputs.length, 0);

  // 2a) Codex 순차 --count 2에서 -1.png는 새로 덮어쓰고 -2.png는 stale 그대로 남긴 채 exit 0 종료 -> exit 4, -1.png 보존, -2.png 무손상
  const seqBase = join(dir, "seq.png");
  const seqTargets = expandImageOutputPaths(seqBase, 2);
  const staleSeq1 = buildMinimalPngHeader(100, 150, 2);
  const staleSeq2 = buildMinimalPngHeader(120, 180, 2);
  writeFileSync(seqTargets[0], staleSeq1);
  writeFileSync(seqTargets[1], staleSeq2);
  utimesSync(seqTargets[0], pastDate, pastDate);
  utimesSync(seqTargets[1], pastDate, pastDate);
  const seqRaw = join(dir, "seq-raw.jsonl");
  const seqOut = memoryWriter();
  const seqErr = memoryWriter();
  let seqAttempt = 0;
  const seqCode = await executeCli([
    "--vendor", "codex", "--operation", "image-generate", "--brief", localBrief,
    "--cwd", dir, "--aspect-ratio", "1:1", "--count", "2", "--image-out", seqBase,
  ], {
    cwd: dir,
    baseTmpDir: tmpBase,
    cachePath: catPath,
    stdout: seqOut.stream,
    stderr: seqErr.stream,
    env: { SECOND_OPINION_RECEIPT: seqRaw },
    spawn: () => {
      seqAttempt += 1;
      const current = seqAttempt;
      return fakeChild((child) => {
        child.stdin.on("end", () => {
          if (current === 1) {
            writeFileSync(seqTargets[0], buildMinimalPngHeader(512, 512, 2));
            child.stdout.end(`Saved ${seqTargets[0]}\n`);
          } else {
            child.stdout.end(`Failed to write ${seqTargets[1]}\n`);
          }
          child.stderr.end();
          queueMicrotask(() => child.emit("close", 0, null));
        });
        child.stdin.resume();
      });
    },
  });
  assert.equal(seqCode, 4, seqCode === 4 ? undefined : img7Diag("seq-count-2", {
    code: seqCode,
    expected: 4,
    stdout: seqOut.value(),
    stderr: seqErr.value(),
    files: [...seqTargets, originalImageBackupPath(seqTargets[1])],
    receipt: img7ReadReceipt(seqRaw),
  }));
  assert.equal(inspectImageFile(seqTargets[0])?.width, 512, "1st freshly written image must be preserved");
  assert.deepEqual(readFileSync(seqTargets[1]), staleSeq2, "2nd stale image must remain untouched");
  assert.equal(existsSync(originalImageBackupPath(seqTargets[1])), false);
  const seqRow = receiptLines(seqRaw)[0];
  assert.equal(seqRow.exit, 4);
  assert.equal(seqRow.imageGenerate.outputs.length, 1);

  // 2b) Grok 병렬 --count 2에서 -1.jpg만 새로 쓰고 -2.jpg는 stale 그대로 남긴 경우 -> exit 4
  const grokBase = join(dir, "grok-stale.jpg");
  const grokTargets = expandImageOutputPaths(grokBase, 2);
  const staleGrok1 = buildMinimalJpegHeader(100, 100);
  const staleGrok2 = buildMinimalJpegHeader(100, 150);
  writeFileSync(grokTargets[0], staleGrok1);
  writeFileSync(grokTargets[1], staleGrok2);
  utimesSync(grokTargets[0], pastDate, pastDate);
  utimesSync(grokTargets[1], pastDate, pastDate);
  const grokStaleOut = memoryWriter();
  const grokStaleErr = memoryWriter();
  const grokStaleCode = await executeCli([
    "--vendor", "grok", "--operation", "image-generate", "--model", "grok",
    "--brief", localBrief, "--cwd", dir, "--aspect-ratio", "1:1", "--count", "2",
    "--image-out", grokBase, "--out", join(dir, "g1.json"), "--err", join(dir, "g1.err"),
  ], {
    cwd: dir,
    baseTmpDir: tmpBase,
    cachePath: catPath,
    stdout: grokStaleOut.stream,
    stderr: grokStaleErr.stream,
    spawn: () => fakeChild((child) => {
      child.stdin.on("end", () => {
        writeFileSync(grokTargets[0], buildMinimalJpegHeader(640, 640));
        child.stdout.end(JSON.stringify({
          text: `Saved ${grokTargets[0]} only`,
          modelUsage: { "grok-4.7-build": { inputTokens: 50, outputTokens: 10 } },
          usage: { input_tokens: 50, output_tokens: 10, total_tokens: 60 },
        }));
        child.stderr.end();
        queueMicrotask(() => child.emit("close", 0, null));
      });
      child.stdin.resume();
    }),
  });
  assert.equal(grokStaleCode, 4, grokStaleCode === 4 ? undefined : img7Diag("grok-stale-count-2", {
    code: grokStaleCode,
    expected: 4,
    stdout: grokStaleOut.value(),
    stderr: grokStaleErr.value(),
    files: [...grokTargets, originalImageBackupPath(grokTargets[1])],
  }));
  assert.deepEqual(readFileSync(grokTargets[1]), staleGrok2);
  assert.equal(existsSync(originalImageBackupPath(grokTargets[1])), false);

  // 3) 대조 케이스 A: stale 파일이 있을 때 자식이 새 이미지를 실제로 덮어쓰면 exit 0 성공
  const overwriteTarget = join(dir, "overwrite.png");
  writeFileSync(overwriteTarget, buildMinimalPngHeader(200, 300, 2));
  utimesSync(overwriteTarget, pastDate, pastDate);
  const overwriteOut = memoryWriter();
  const overwriteErr = memoryWriter();
  const overwriteCode = await executeCli([
    "--vendor", "codex", "--operation", "image-generate", "--brief", localBrief,
    "--cwd", dir, "--aspect-ratio", "1:1", "--image-out", overwriteTarget,
  ], {
    cwd: dir,
    baseTmpDir: tmpBase,
    cachePath: catPath,
    stdout: overwriteOut.stream,
    stderr: overwriteErr.stream,
    spawn: () => fakeChild((child) => {
      child.stdin.on("end", () => {
        writeFileSync(overwriteTarget, buildMinimalPngHeader(512, 512, 2));
        child.stdout.end(`Overwrote ${overwriteTarget}\n`);
        child.stderr.end();
        queueMicrotask(() => child.emit("close", 0, null));
      });
      child.stdin.resume();
    }),
  });
  assert.equal(overwriteCode, 0, overwriteCode === 0 ? undefined : img7Diag("overwrite", {
    code: overwriteCode,
    expected: 0,
    stdout: overwriteOut.value(),
    stderr: overwriteErr.value(),
    files: [overwriteTarget, originalImageBackupPath(overwriteTarget)],
  }));
  const overwriteWidth = inspectImageFile(overwriteTarget)?.width;
  assert.equal(overwriteWidth, 512, overwriteWidth === 512 ? undefined : img7Diag("overwrite-width", {
    code: overwriteCode,
    expected: 512,
    actual: overwriteWidth,
    stdout: overwriteOut.value(),
    stderr: overwriteErr.value(),
    files: [overwriteTarget, originalImageBackupPath(overwriteTarget)],
  }));

  // 4) 대조 케이스 B: stale target이 디스크에 있는데 자식이 세션 폴더에 새 이미지를 만들고 stdout에 출력한 경우 stale 자신을 건너뛰고 새 세션 이미지를 회수 복사해 exit 0 성공
  const recoverTarget = join(dir, "recover-target.png");
  writeFileSync(recoverTarget, buildMinimalPngHeader(100, 100, 2));
  utimesSync(recoverTarget, pastDate, pastDate);
  const sessionDir = join(dir, "session-artifacts");
  mkdirSync(sessionDir, { recursive: true });
  const freshSessionImg = join(sessionDir, "generated_fresh.png");
  const recoverOut = memoryWriter();
  const recoverErr = memoryWriter();
  const recoverCode = await executeCli([
    "--vendor", "agy", "--operation", "image-generate", "--model", "gemini",
    "--brief", localBrief, "--cwd", dir, "--aspect-ratio", "1:1", "--image-out", recoverTarget,
  ], {
    cwd: dir,
    baseTmpDir: tmpBase,
    cachePath: catPath,
    stdout: recoverOut.stream,
    stderr: recoverErr.stream,
    spawn: () => fakeChild((child) => {
      child.stdin.on("end", () => {
        writeFileSync(freshSessionImg, buildMinimalPngHeader(768, 768, 2));
        child.stdout.end(`Generated at ${freshSessionImg} for target ${recoverTarget}\n`);
        child.stderr.end();
        queueMicrotask(() => child.emit("close", 0, null));
      });
      child.stdin.resume();
    }),
  });
  assert.equal(recoverCode, 0, recoverCode === 0 ? undefined : img7Diag("recover", {
    code: recoverCode,
    expected: 0,
    stdout: recoverOut.value(),
    stderr: recoverErr.value(),
    files: [recoverTarget, freshSessionImg, originalImageBackupPath(recoverTarget)],
  }));
  const recoverWidth = inspectImageFile(recoverTarget)?.width;
  assert.equal(recoverWidth, 768, recoverWidth === 768 ? undefined : img7Diag("recover-width", {
    code: recoverCode,
    expected: 768,
    actual: recoverWidth,
    stdout: recoverOut.value(),
    stderr: recoverErr.value(),
    files: [recoverTarget, freshSessionImg, originalImageBackupPath(recoverTarget)],
  }));

  // 5) P2 안전 보강 검증: (a) 이미지 crop 중 ffmpeg ENOENT 메시지는 Codex 오디오/영상이 아닌 이미지 후처리 문맥을 표시, (b) Grok --image-out 생략 + --count 2에서 1장만 생성 시 exit 4
  const cropTarget = join(dir, "crop-missing-ffmpeg.png");
  const missingFfmpegErr = memoryWriter();
  const missingFfmpegCode = await executeCli([
    "--vendor", "codex", "--operation", "image-generate", "--brief", localBrief,
    "--cwd", dir, "--aspect-ratio", "9:16", "--image-out", cropTarget,
  ], {
    cwd: dir,
    baseTmpDir: tmpBase,
    cachePath: catPath,
    stdout: memoryWriter().stream,
    stderr: missingFfmpegErr.stream,
    spawnSync: (tool, args, opts) => {
      if (tool === "ffmpeg") {
        const err = Object.assign(new Error("spawnSync ffmpeg ENOENT"), { code: "ENOENT" });
        return { status: null, stdout: "", stderr: "", error: err };
      }
      return spawnSync(tool, args, opts);
    },
    spawn: () => fakeChild((child) => {
      child.stdin.on("end", () => {
        writeFileSync(cropTarget, buildMinimalPngHeader(1024, 1536, 2));
        child.stdout.end(`Saved ${cropTarget}\n`);
        child.stderr.end();
        queueMicrotask(() => child.emit("close", 0, null));
      });
      child.stdin.resume();
    }),
  });
  assert.equal(missingFfmpegCode, 4);
  assert.doesNotMatch(missingFfmpegErr.value(), /Codex video\/transcoded-audio analysis/);
  assert.match(missingFfmpegErr.value(), /ffmpeg is required for image post-processing/);

  const grokNoImgOutSingle = join(sessionDir, "grok_only_one.jpg");
  const grokShortCountErr = memoryWriter();
  const grokShortCountCode = await executeCli([
    "--vendor", "grok", "--operation", "image-generate", "--model", "grok",
    "--brief", localBrief, "--cwd", dir, "--aspect-ratio", "1:1", "--count", "2",
    "--out", join(dir, "g2.json"), "--err", join(dir, "g2.err"),
  ], {
    cwd: dir,
    baseTmpDir: tmpBase,
    cachePath: catPath,
    stdout: memoryWriter().stream,
    stderr: grokShortCountErr.stream,
    spawn: () => fakeChild((child) => {
      child.stdin.on("end", () => {
        writeFileSync(grokNoImgOutSingle, buildMinimalJpegHeader(1024, 1024));
        child.stdout.end(JSON.stringify({
          text: `Generated ${grokNoImgOutSingle}`,
          modelUsage: { "grok-4.7-build": { inputTokens: 50, outputTokens: 10 } },
          usage: { input_tokens: 50, output_tokens: 10, total_tokens: 60 },
        }));
        child.stderr.end();
        queueMicrotask(() => child.emit("close", 0, null));
      });
      child.stdin.resume();
    }),
  });
  assert.equal(grokShortCountCode, 4);
  assert.match(grokShortCountErr.value(), /expected 2 generated images.*found 1/i);
});

test("Codex approval_policy=never always pairs with read-only, isolation, and sandbox flags across invocations", async () => {
  const dir = makeTempDir("second-opinion-codex-approval-sandbox-");
  const audio = join(dir, "clip.mp3");
  const img = join(dir, "frame.png");
  writeFileSync(audio, Buffer.from("ID3-mock-audio"));
  writeFileSync(img, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2]));

  // 1) Codex review 모드: approval_policy="never"와 exec review·훅/문서 차단이 항상 함께 붙고 danger-full-access/sandbox_mode는 주입하지 않는다.
  const reviewInv = buildVendorInvocation({
    vendor: "codex", operation: "text", mode: "review", model: "gpt-6.3-sol", effort: "high", isGitRepo: true, cwd: dir,
  });
  assert.equal(reviewInv.argv[0], "exec");
  assert.equal(reviewInv.argv[1], "review");
  assert.ok(reviewInv.argv.includes("-c") && reviewInv.argv.includes('approval_policy="never"'));
  assert.ok(reviewInv.argv.includes("--disable") && reviewInv.argv.includes("hooks"));
  assert.ok(reviewInv.argv.includes("project_doc_max_bytes=0"));
  assert.equal(reviewInv.argv.some((part) => /sandbox_mode|danger-full-access/.test(part)), false);
  assert.deepEqual(reviewInv.hostIsolation.argv, ["-c", 'approval_policy="never"', "--disable", "hooks", "-c", "project_doc_max_bytes=0"]);

  // 2) Codex image-generate: approval_policy="never"와 -s workspace-write 샌드박스 인자가 항상 함께 붙는다.
  const imageGenInv = buildVendorInvocation({
    vendor: "codex", operation: "image-generate", mode: "default", model: "gpt-6.3-luna", isGitRepo: true, cwd: dir,
  });
  const sIdx = imageGenInv.argv.indexOf("-s");
  assert.ok(sIdx > 0, "image-generate must carry -s sandbox flag");
  assert.equal(imageGenInv.argv[sIdx + 1], "workspace-write");
  assert.ok(imageGenInv.argv.includes('approval_policy="never"'));
  assert.equal(imageGenInv.argv.some((part) => /danger-full-access/.test(part)), false);

  // 3) Codex image-analyze & media-analyze(app-server): approval_policy="never"가 모든 경로에 붙고 명시 격리 축도 유지된다.
  const imgAnalyzeInv = buildVendorInvocation({
    vendor: "codex", operation: "image-analyze", mode: "default", model: "gpt-6.3-astra",
    inputs: [img], hostHooks: "blocked", hostDocs: "blocked", isGitRepo: true, cwd: dir,
  });
  assert.deepEqual(imgAnalyzeInv.hostIsolation.argv, ["-c", 'approval_policy="never"', "--disable", "hooks", "-c", "project_doc_max_bytes=0"]);
  assert.equal(imgAnalyzeInv.argv.some((part) => /sandbox_mode|danger-full-access/.test(part)), false);

  const appServerInv = buildVendorInvocation({
    vendor: "codex", operation: "media-analyze", mode: "default", model: "gpt-6.3-astra",
    inputs: [audio], hostHooks: "blocked", hostDocs: "blocked", isGitRepo: true, cwd: dir,
  });
  assert.equal(appServerInv.argv[0], "app-server");
  assert.equal(appServerInv.argv.at(-1), "--stdio");
  assert.deepEqual(appServerInv.hostIsolation.argv, ["-c", 'approval_policy="never"', "--disable", "hooks", "-c", "project_doc_max_bytes=0"]);

  // 4) Codex --mode plan은 미지원이므로 exit 2로 거절되고 default로 폴백하지 않는다.
  let spawned = 0;
  const planErr = memoryWriter();
  const planCode = await run({
    vendor: "codex", operation: "text", mode: "plan", model: "gpt-6.3-sol", brief, cwd: dir, inputs: [],
  }, {
    spawn: () => { spawned += 1; throw new Error("must not spawn"); },
    stderr: planErr.stream,
    env: {},
  });
  assert.equal(planCode, 2);
  assert.equal(spawned, 0);
  assert.match(planErr.value(), /mode_unsupported/);

  // 5) 타 벤더(claude·agy·grok·devin)의 읽기 전용 모드는 각자 격리·읽기 전용 인자를 그대로 유지한다.
  const claudeRev = buildVendorInvocation({ vendor: "claude", operation: "text", mode: "review", model: "opus", effort: "high", cwd: dir });
  assert.ok(claudeRev.argv.some((a) => a.startsWith("--tools=Read,Glob,Grep")));
  const agyRev = buildVendorInvocation({ vendor: "agy", operation: "text", mode: "review", model: "gemini-4-hydrogen-high", cwd: dir });
  assert.ok(agyRev.argv.includes("--mode") && agyRev.argv.includes("plan"));
  const grokRev = buildVendorInvocation({ vendor: "grok", operation: "text", mode: "review", model: "grok-4.6", brief, cwd: dir });
  assert.ok(grokRev.argv.includes("--permission-mode") && grokRev.argv.includes("plan") && grokRev.argv.includes("--no-subagents"));
  const devinRev = buildVendorInvocation({ vendor: "devin", operation: "text", mode: "review", model: "swe-2-max", brief, cwd: dir, devinTranscript: join(dir, "t.jsonl") });
  assert.ok(devinRev.argv.includes(DEVIN_READONLY_CONFIG));
});

test("--mode validation: CLI missing value exits 2, direct run() rejects null/empty/typo with exit 2, and omitted mode logs 「격리 없음」 in stderr and receipts", async () => {
  const dir = makeTempDir("second-opinion-mode-rules-");
  const outPath = join(dir, "out.txt");
  const errPath = join(dir, "err.txt");

  // 1) CLI에서 --mode 값 누락 및 비유효 값은 기존대로 exit 2.
  for (const args of [
    ["--vendor", "codex", "--brief", brief, "--mode"],
    ["--vendor", "codex", "--mode", "--brief", brief],
    ["--vendor", "codex", "--mode", "", "--brief", brief],
    ["--vendor", "codex", "--mode", "default", "--brief", brief],
    ["--vendor", "codex", "--mode", "Review", "--brief", brief],
  ]) {
    let cliSpawned = 0;
    const cliErr = memoryWriter();
    const status = await executeCli(args, {
      cwd: dir,
      stderr: cliErr.stream,
      env: {},
      spawn: () => { cliSpawned += 1; throw new Error("must not spawn"); },
    });
    assert.equal(status, 2, `CLI args should exit 2: ${JSON.stringify(args)}`);
    assert.equal(cliSpawned, 0);
  }

  // 2) run() 직접 호출에서 null·빈 문자열·오타 등 명시된 비유효 값은 exit 2 거절(스폰 0, raw 문자열 정규화·portable "invalid" 기록, 격리 없음 미출력).
  for (const badMode of [null, "", "Review", "readonly", 123]) {
    const rawInvalid = join(dir, `invalid-${String(badMode)}.raw.jsonl`);
    const portInvalid = join(dir, `invalid-${String(badMode)}.port.jsonl`);
    let runSpawned = 0;
    const runErr = memoryWriter();
    const code = await run({
      vendor: "codex", operation: "text", mode: badMode, model: "gpt-6.3-sol", brief, cwd: dir, inputs: [],
    }, {
      spawn: () => { runSpawned += 1; throw new Error("must not spawn"); },
      stderr: runErr.stream,
      env: { SECOND_OPINION_RECEIPT: rawInvalid, SECOND_OPINION_PORTABLE_RECEIPT: portInvalid },
    });
    assert.equal(code, 2, `direct run() mode=${JSON.stringify(badMode)} must exit 2`);
    assert.equal(runSpawned, 0);
    assert.match(runErr.value(), /invalid_mode/);
    assert.ok(runErr.value().includes(`unsupported dispatch mode ${JSON.stringify(badMode)}`), runErr.value());
    assert.equal(runErr.value().includes("격리 없음"), false);
    const [rawRow] = receiptLines(rawInvalid);
    assert.equal(typeof rawRow.requestedMode, "string");
    assert.equal(rawRow.requestedMode, String(badMode));
    assert.equal(rawRow.effectiveMode, "invalid");
    assert.equal(rawRow.inputProfile, "invalid");
    assert.equal(rawRow.invoked, false);
    assert.equal(rawRow.exit, 2);
    assert.equal(Object.hasOwn(rawRow, "isolationNotice"), false);
    const [portRow] = receiptLines(portInvalid);
    assert.equal(portRow.requestedMode, "invalid");
    assert.equal(portRow.effectiveMode, "invalid");
    assert.equal(portRow.inputProfile, "invalid");
    assert.equal(portRow.invoked, false);
    assert.equal(portRow.exit, 2);
    assert.equal(Object.hasOwn(portRow, "isolationNotice"), false);
  }

  // 3) run() 직접 호출에서 mode === undefined이면서 호스트 격리 축이 없는 경우(Codex 기본)는 막지 않고 「격리 없음」을 기록한다.
  const rawDirect = join(dir, "omitted-direct.raw.jsonl");
  const portDirect = join(dir, "omitted-direct.port.jsonl");
  const directErr = memoryWriter();
  const directExit = await run({
    vendor: "codex", operation: "text", model: "gpt-6.3-sol", brief, cwd: dir, out: outPath, err: errPath, inputs: [], timeout: 2, dryRun: false,
  }, {
    spawn: () => fakeChild((child) => {
      child.stdin.on("end", () => {
        child.stdout.end("OK\n");
        child.stderr.end();
        queueMicrotask(() => child.emit("close", 0, null));
      });
      child.stdin.resume();
    }),
    stderr: directErr.stream,
    env: { SECOND_OPINION_RECEIPT: rawDirect, SECOND_OPINION_PORTABLE_RECEIPT: portDirect },
  });
  assert.equal(directExit, 0, directErr.value());
  const directNoticeLines = directErr.value().split(/\r?\n/).filter((line) => line.includes("격리 없음"));
  assert.deepEqual(directNoticeLines, ["[dispatch] 격리 없음"]);
  for (const sink of [rawDirect, portDirect]) {
    const [row] = receiptLines(sink);
    assert.equal(row.requestedMode, "default");
    assert.equal(row.effectiveMode, "default");
    assert.equal(row.isolationNotice, "격리 없음");
  }

  // 4) CLI에서 --mode를 생략하고 호스트 격리 축이 없는 호출(Codex·AGY·Grok·모든 축을 연 Claude)은 「격리 없음」 한 줄을 기록한다.
  for (const [label, args] of [
    ["codex-unisolated", ["--vendor", "codex", "--brief", brief, "--dry-run"]],
    ["agy-unisolated", ["--vendor", "agy", "--model", "gemini-4-hydrogen-high", "--brief", brief, "--dry-run"]],
    ["grok-unisolated", ["--vendor", "grok", "--model", "grok-4.6", "--brief", brief, "--out", outPath, "--err", errPath, "--dry-run"]],
    ["claude-all-open", ["--vendor", "claude", "--model", "opus", "--effort", "high", "--host-skills", "--host-hooks", "--host-mcp", "--host-docs", "--brief", brief, "--out", outPath, "--err", errPath, "--dry-run"]],
  ]) {
    const rawCli = join(dir, `${label}.raw.jsonl`);
    const portCli = join(dir, `${label}.port.jsonl`);
    const cliErr = memoryWriter();
    const cliExit = await executeCli(args, {
      cwd: dir,
      stdout: memoryWriter().stream,
      stderr: cliErr.stream,
      env: { SECOND_OPINION_RECEIPT: rawCli, SECOND_OPINION_PORTABLE_RECEIPT: portCli },
    });
    assert.equal(cliExit, 0, `${label}: ${cliErr.value()}`);
    const cliNoticeLines = cliErr.value().split(/\r?\n/).filter((line) => line.includes("격리 없음"));
    assert.deepEqual(cliNoticeLines, ["[dispatch] 격리 없음"], label);
    for (const sink of [rawCli, portCli]) {
      const [row] = receiptLines(sink);
      assert.equal(row.isolationNotice, "격리 없음", label);
    }
  }

  // 5) --mode review이거나 --mode 생략이라도 실제 호스트 격리가 걸린 호출(Codex --no-host-*, Claude --safe-mode/차단 축, Devin bundled config)은 「격리 없음」을 출력하지 않는다.
  for (const [label, args] of [
    ["codex-review", ["--vendor", "codex", "--mode", "review", "--brief", brief, "--dry-run"]],
    ["codex-no-host-hooks", ["--vendor", "codex", "--no-host-hooks", "--brief", brief, "--dry-run"]],
    ["codex-no-host-docs", ["--vendor", "codex", "--no-host-docs", "--brief", brief, "--dry-run"]],
    ["claude-safe-mode", ["--vendor", "claude", "--model", "opus", "--effort", "high", "--brief", brief, "--out", outPath, "--err", errPath, "--dry-run"]],
    ["claude-skills-still-blocked", ["--vendor", "claude", "--model", "opus", "--effort", "high", "--host-skills", "--brief", brief, "--out", outPath, "--err", errPath, "--dry-run"]],
    ["devin-bundled-config", ["--vendor", "devin", "--model", "swe-2-max", "--brief", brief, "--dry-run"]],
  ]) {
    const rawIso = join(dir, `${label}.raw.jsonl`);
    const portIso = join(dir, `${label}.port.jsonl`);
    const isoErr = memoryWriter();
    const isoExit = await executeCli(args, {
      cwd: dir,
      stdout: memoryWriter().stream,
      stderr: isoErr.stream,
      env: { SECOND_OPINION_RECEIPT: rawIso, SECOND_OPINION_PORTABLE_RECEIPT: portIso },
    });
    assert.equal(isoExit, 0, `${label}: ${isoErr.value()}`);
    assert.equal(isoErr.value().includes("격리 없음"), false, `${label} must not emit 「격리 없음」`);
    for (const sink of [rawIso, portIso]) {
      const [row] = receiptLines(sink);
      assert.equal(Object.hasOwn(row, "isolationNotice"), false, `${label} must not set isolationNotice`);
    }
  }
});

test("sequential image-generate isolates iteration line boundaries for --expect-output", async () => {
  const dir = makeTempDir("second-opinion-marker-seq-");
  const outPath = join(dir, "seq.out");
  const errPath = join(dir, "seq.err");
  const imgOut = join(dir, "hero.png");
  const rawReceipt = join(dir, "raw.jsonl");
  const portableReceipt = join(dir, "portable.jsonl");
  const tinyPng = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x10, 0x00, 0x00, 0x00, 0x10,
    0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0xf3, 0xff, 0x61,
  ]);
  let iter = 0;
  const stderr = memoryWriter();
  // 두 반복이 각각 개행 없이 토큰만 출력해도 반복 경계에서 줄이 합쳐지지 않고 모두 일치해야 한다.
  const exit = await run({
    vendor: "codex", operation: "image-generate", mode: "default", model: "gpt-6.3-luna",
    count: 2, imageOut: imgOut, brief, cwd: dir, out: outPath, err: errPath,
    expectOutputs: ["SEQ_TOKEN_1", "SEQ_TOKEN_2"], inputs: [], timeout: 10, dryRun: false, isGitRepo: false,
  }, {
    spawn: () => fakeChild((child) => {
      const n = ++iter;
      child.stdin.on("end", () => {
        writeFileSync(join(dir, `hero-${n}.png`), tinyPng);
        child.stdout.end(`SEQ_TOKEN_${n}`);
        child.stderr.end();
        queueMicrotask(() => child.emit("close", 0, null));
      });
      child.stdin.resume();
    }),
    stderr: stderr.stream,
    env: { SECOND_OPINION_RECEIPT: rawReceipt, SECOND_OPINION_PORTABLE_RECEIPT: portableReceipt },
  });
  assert.equal(exit, 0, stderr.value());
  for (const sink of [rawReceipt, portableReceipt]) {
    const [row] = receiptLines(sink);
    assert.equal(row.outputCheckStatus, "matched");
    assert.deepEqual(row.outputChecks, [
      { token: "SEQ_TOKEN_1", status: "matched" },
      { token: "SEQ_TOKEN_2", status: "matched" },
    ]);
  }
});

test("marker checker end() resets fence and mentionTail across sequential iterations", async () => {
  // (a) 미종료 펜스가 2회차 완주 표시를 가리지 않고, 회차 경계를 넘는 mentionTail 결합도 막아야 한다.
  const fenceChecker = createOutputMarkerCheck(["SEQ_1", "SEQ_2"]);
  fenceChecker.push("SEQ_1\n```text\nunclosed notes");
  fenceChecker.end();
  fenceChecker.push("SEQ_2\n");
  fenceChecker.end();
  assert.deepEqual(fenceChecker.matched, [true, true]);

  const mentionChecker = createOutputMarkerCheck(["SEQ_TOKEN"]);
  mentionChecker.push("SEQ_");
  mentionChecker.end();
  mentionChecker.push("TOKEN");
  mentionChecker.end();
  assert.deepEqual(mentionChecker.mentioned, [false]);
  assert.deepEqual(mentionChecker.matched, [false]);

  // (b) executeCli 순차 image-generate에서 1회차 미종료 펜스가 2회차 완주 표시를 가리지 않아야 한다.
  const dir = makeTempDir("second-opinion-marker-reset-");
  const outPath = join(dir, "seq.out");
  const errPath = join(dir, "seq.err");
  const imgOut = join(dir, "hero.png");
  const rawReceipt = join(dir, "raw.jsonl");
  const portableReceipt = join(dir, "portable.jsonl");
  const tinyPng = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x10, 0x00, 0x00, 0x00, 0x10,
    0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0xf3, 0xff, 0x61,
  ]);
  const outputs = ["SEQ_ONE\n```text\nunclosed notes", "SEQ_TWO\n"];
  let iter = 0;
  const stderr = memoryWriter();
  const exit = await executeCli([
    "--vendor", "codex", "--operation", "image-generate", "--model", "gpt-6.3-luna",
    "--count", "2", "--image-out", imgOut, "--brief", brief,
    "--cwd", dir, "--out", outPath, "--err", errPath,
    "--expect-output", "SEQ_ONE", "--expect-output", "SEQ_TWO",
  ], {
    cwd: dir,
    stdout: memoryWriter().stream,
    stderr: stderr.stream,
    spawn: () => fakeChild((child) => {
      const n = ++iter;
      child.stdin.on("end", () => {
        writeFileSync(join(dir, `hero-${n}.png`), tinyPng);
        child.stdout.end(outputs[n - 1]);
        child.stderr.end();
        queueMicrotask(() => child.emit("close", 0, null));
      });
      child.stdin.resume();
    }),
    env: { SECOND_OPINION_RECEIPT: rawReceipt, SECOND_OPINION_PORTABLE_RECEIPT: portableReceipt },
  });
  assert.equal(exit, 0, stderr.value());
  for (const sink of [rawReceipt, portableReceipt]) {
    const [row] = receiptLines(sink);
    assert.equal(row.outputCheckStatus, "matched");
    assert.deepEqual(row.outputChecks, [
      { token: "SEQ_ONE", status: "matched" },
      { token: "SEQ_TWO", status: "matched" },
    ]);
  }
});

test("help and documents keep the no-isolation notice and invalid_mode contract", () => {
  const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8").replace(/\s+/g, " ");
  const english = [usageText().replace(/\s+/g, " ")];
  for (const text of english) {
    assert.match(text, /no host\/caller isolation axis is active/);
    assert.match(text, /ends before the vendor arguments are assembled, in validation or preparation, and a `?--request-json`? call, have neither/);
    assert.match(text, /\[dispatch\] 격리 없음/);
    assert.match(text, /isolationNotice/);
    assert.match(text, /exit `?2`? \(`?invalid_mode`?\)/);
  }
  for (const rel of ["../skills/second-opinion/references/receipts-and-internals.md", "../skills/second-opinion/SKILL.md", "../skills/second-opinion/references/adapter-codex.md"]) {
    assert.match(read(rel), /격리 축이 하나도/, rel);
    assert.match(read(rel), /isolationNotice/, rel);
  }
  for (const rel of ["../skills/second-opinion/references/receipts-and-internals.md", "../skills/second-opinion/SKILL.md"]) {
    assert.match(read(rel), /조립하기 전에 끝난/, rel);
    assert.match(read(rel), /--request-json/, rel);
    assert.match(read(rel), /invalid_mode/, rel);
  }
  // hostIsolation 단락: Codex 괄호는 raw 실행 행에, 「집행 미기록」 문장은 빈 배열 문장 바로 뒤에.
  assert.match(read("../skills/second-opinion/references/receipts-and-internals.md"), /빈 배열을 적는다\. 자식이 그것을 어떻게 집행했는지는 적지 않는다/);
});

test("sameFileIdentity never merges distinct files and still catches the same file and hard links", () => {
  const dir = mkdtempSync(join(tmpdir(), "so-identity-"));
  try {
    for (let i = 0; i < 3000; i += 1) {
      const a = join(dir, `a${i}`), b = join(dir, `b${i}`);
      writeFileSync(a, "1");
      writeFileSync(b, "1");
      assert.equal(sameFileIdentity(a, b), false, `pair ${i} is two files`);
      if (i % 2) { rmSync(a); rmSync(b); }
    }
    const original = join(dir, "original"), hard = join(dir, "hard");
    writeFileSync(original, "1");
    linkSync(original, hard);
    assert.equal(sameFileIdentity(original, original), true);
    assert.equal(sameFileIdentity(original, hard), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("claude --keep-session omits only --no-session-persistence across default/plan/review without altering isolation", async () => {
  const dir = makeTempDir("second-opinion-keep-session-");
  const outPath = join(dir, "claude.out");
  const errPath = join(dir, "claude.err");
  const catalogPath = emptyModelCatalog(join(dir, "catalog.json"));

  for (const mode of ["default", "plan", "review"]) {
    const baseOpts = {
      vendor: "claude",
      operation: "text",
      mode,
      model: "opus",
      effort: "high",
      inputs: [],
      cwd: dir,
      out: outPath,
      err: errPath,
    };
    const withoutKeep = buildVendorInvocation(baseOpts);
    const withFalse = buildVendorInvocation({ ...baseOpts, keepSession: false });
    const withKeep = buildVendorInvocation({ ...baseOpts, keepSession: true });

    assert.ok(withoutKeep.argv.includes("--no-session-persistence"), `${mode}: default must include --no-session-persistence`);
    assert.deepEqual(withFalse, withoutKeep, `${mode}: keepSession=false must match omitted byte-for-byte`);
    assert.deepEqual(
      withKeep.argv,
      withoutKeep.argv.filter((arg) => arg !== "--no-session-persistence"),
      `${mode}: keepSession=true must drop only --no-session-persistence`,
    );
    assert.deepEqual(withKeep.hostIsolation, withoutKeep.hostIsolation, `${mode}: hostIsolation must stay unchanged`);
  }

  // CLI --dry-run 검증: raw 영수증 argv만 달라지고 hostIsolation·isolationNotice·portable 영수증은 불변이다.
  for (const [label, extra, expectFlag, expectNotice] of [
    ["safe-default", [], true, false],
    ["safe-keep", ["--keep-session"], false, false],
    ["open-default", ["--host-skills", "--host-hooks", "--host-mcp", "--host-docs"], true, true],
    ["open-keep", ["--host-skills", "--host-hooks", "--host-mcp", "--host-docs", "--keep-session"], false, true],
  ]) {
    const rawSink = join(dir, `${label}.raw.jsonl`);
    const portSink = join(dir, `${label}.port.jsonl`);
    const stdout = memoryWriter();
    const stderr = memoryWriter();
    const exit = await executeCli([
      "--vendor", "claude", "--model", "opus", "--effort", "high",
      "--brief", brief, "--out", outPath, "--err", errPath, "--dry-run", ...extra,
    ], {
      cwd: dir,
      stdout: stdout.stream,
      stderr: stderr.stream,
      env: { SECOND_OPINION_RECEIPT: rawSink, SECOND_OPINION_PORTABLE_RECEIPT: portSink },
      cachePath: catalogPath,
    });
    assert.equal(exit, 0, `${label}: ${stderr.value()}`);
    const dry = JSON.parse(stdout.value());
    assert.equal(dry.argv.includes("--no-session-persistence"), expectFlag, `${label}: dry-run argv`);
    const [rawRow] = receiptLines(rawSink);
    const [portRow] = receiptLines(portSink);
    assert.equal(rawRow.argv.includes("--no-session-persistence"), expectFlag, `${label}: raw receipt argv`);
    assert.equal(Object.hasOwn(rawRow, "isolationNotice"), expectNotice, `${label}: raw isolationNotice`);
    assert.equal(Object.hasOwn(portRow, "isolationNotice"), expectNotice, `${label}: portable isolationNotice`);
    assert.deepEqual(portRow.hostIsolation, rawRow.hostIsolation, `${label}: hostIsolation parity`);
    if (expectNotice) assert.equal(portRow.isolationNotice, "격리 없음");
  }
});

test("--keep-session parsing, non-claude refusal, direct run() validation, catalog call, and --help contract", async () => {
  const dir = makeTempDir("second-opinion-keep-session-val-");
  const outPath = join(dir, "out.txt");
  const errPath = join(dir, "err.txt");
  const catalogPath = emptyModelCatalog(join(dir, "catalog.json"));

  // Claude boolean 파싱: 미지정 시 undefined, 지정 시 true, 중복 지정과 값 동반은 거부.
  const baseClaude = ["--vendor", "claude", "--model", "opus", "--effort", "high", "--brief", brief, "--out", outPath, "--err", errPath];
  assert.equal(parseCli(baseClaude, dir, { cachePath: catalogPath }).keepSession, undefined);
  assert.equal(parseCli([...baseClaude, "--keep-session"], dir, { cachePath: catalogPath }).keepSession, true);
  assert.throws(
    () => parseCli([...baseClaude, "--keep-session", "--keep-session"], dir, { cachePath: catalogPath }),
    /duplicate option: --keep-session/,
  );
  assert.throws(
    () => parseCli([...baseClaude, "--keep-session", "true"], dir, { cachePath: catalogPath }),
    /unknown argument: true/,
  );

  // 비-Claude 4종(codex·agy·grok·devin)은 parseCli, executeCli, 직접 run() 모두 spawn 전 exit 2 거부.
  for (const [vendor, extra] of [
    ["codex", []],
    ["agy", ["--model", "gemini-4-hydrogen-high"]],
    ["grok", ["--model", "grok", "--out", outPath, "--err", errPath]],
    ["devin", ["--model", "swe-2-max"]],
  ]) {
    assert.throws(
      () => parseCli(["--vendor", vendor, ...extra, "--brief", brief, "--keep-session"], dir, { cachePath: catalogPath }),
      (error) => error.name === "CliError" && /--keep-session is supported only for claude/.test(error.message),
      `${vendor}: parseCli must refuse --keep-session`,
    );
    let spawned = 0;
    const cliErr = memoryWriter();
    const cliExit = await executeCli(["--vendor", vendor, ...extra, "--brief", brief, "--keep-session"], {
      cwd: dir,
      stdout: memoryWriter().stream,
      stderr: cliErr.stream,
      cachePath: catalogPath,
      spawn: () => { spawned += 1; throw new Error("must not spawn"); },
    });
    assert.equal(cliExit, 2, `${vendor}: executeCli exit 2`);
    assert.equal(spawned, 0, `${vendor}: executeCli zero spawns`);
    assert.match(cliErr.value(), /--keep-session is supported only for claude/);

    const runErr = memoryWriter();
    const runExit = await run({
      vendor, operation: "text", mode: "default",
      model: vendor === "codex" ? "gpt-6.3-sol" : (vendor === "agy" ? "gemini-4-hydrogen-high" : (vendor === "grok" ? "grok" : "swe-2-max")),
      brief, cwd: dir, out: outPath, err: errPath, inputs: [], keepSession: true, dryRun: false,
    }, {
      stderr: runErr.stream,
      stdout: memoryWriter().stream,
      env: {},
      spawn: () => { spawned += 1; throw new Error("must not spawn"); },
    });
    assert.equal(runExit, 2, `${vendor}: direct run() exit 2`);
    assert.equal(spawned, 0, `${vendor}: direct run() zero spawns`);
    assert.match(runErr.value(), /--keep-session is supported only for claude/);
  }

  // 직접 run()에 비-불리언 keepSession 전달 시 spawn 전 exit 2 거부.
  for (const badValue of ["true", 1, null]) {
    let spawned = 0;
    const runErr = memoryWriter();
    const runExit = await run({
      vendor: "claude", operation: "text", mode: "default", model: "opus", effort: "high",
      brief, cwd: dir, out: outPath, err: errPath, inputs: [], keepSession: badValue, dryRun: false,
    }, {
      stderr: runErr.stream,
      stdout: memoryWriter().stream,
      env: {},
      spawn: () => { spawned += 1; throw new Error("must not spawn"); },
    });
    assert.equal(runExit, 2, `bad keepSession=${JSON.stringify(badValue)} must exit 2`);
    assert.equal(spawned, 0, `bad keepSession=${JSON.stringify(badValue)} must not spawn`);
    assert.match(runErr.value(), /keepSession must be a boolean/);
  }

  // liveClaudeCatalog는 카탈로그 조회용이므로 계속 --no-session-persistence를 포함한다.
  let catalogArgs = null;
  CLAUDE_ADAPTER.models.liveCatalog({
    keepSession: true,
    spawnSync: (_exe, args) => {
      catalogArgs = args;
      return { status: 0, stdout: "", stderr: "" };
    },
  });
  assert.ok(Array.isArray(catalogArgs), "liveClaudeCatalog must invoke spawnSync");
  assert.ok(catalogArgs.includes("--no-session-persistence"), "liveClaudeCatalog must keep --no-session-persistence");

  // 실제 node dispatch.mjs --help 출력에 --keep-session이 flags 목록과 설명 줄에 모두 나온다.
  const helpRun = spawnSync(
    process.execPath,
    [fileURLToPath(new URL("./dispatch.mjs", import.meta.url)), "--help"],
    { encoding: "utf8" },
  );
  assert.equal(helpRun.status, 0);
  assert.match(helpRun.stdout, /  flags      : [^\n]*--keep-session[^\n]*\n/);
  assert.match(helpRun.stdout, / {15}\(--keep-session: claude only; omits --no-session-persistence so Claude CLI writes its session jsonl; any other vendor exits 2\)\n/);
});

test("claude --file-edit-tools narrows only --tools in default mode and composes orthogonally with --keep-session and --host-skills", async () => {
  const dir = makeTempDir("second-opinion-file-edit-tools-");
  const outPath = join(dir, "claude.out");
  const errPath = join(dir, "claude.err");
  const catalogPath = emptyModelCatalog(join(dir, "catalog.json"));
  const expectedToolsArg = `--tools=${CLAUDE_FILE_EDIT_TOOLS}`;
  assert.equal(CLAUDE_FILE_EDIT_TOOLS, "Read,Edit,Write,Glob,Grep,Bash,PowerShell");

  // 미지정과 false는 default·plan·review 모두 기존과 바이트 단위로 동일하다.
  for (const mode of ["default", "plan", "review"]) {
    const baseOpts = {
      vendor: "claude",
      operation: "text",
      mode,
      model: "opus",
      effort: "high",
      inputs: [],
      cwd: dir,
      out: outPath,
      err: errPath,
    };
    const omitted = buildVendorInvocation(baseOpts);
    const withFalse = buildVendorInvocation({ ...baseOpts, fileEditTools: false });
    assert.deepEqual(withFalse, omitted, `${mode}: fileEditTools=false must match omitted byte-for-byte`);
    if (mode === "default") {
      assert.ok(omitted.argv.includes("--tools=default"), "default must keep --tools=default");
    } else {
      // claudeToolArgv를 직접 호출해도 읽기 전용 모드를 넓히지 않는다.
      assert.deepEqual(
        buildVendorInvocation({ ...baseOpts, fileEditTools: true }),
        omitted,
        `${mode}: adapter must never widen read-only tools even if called directly`,
      );
    }
  }

  // default mode + fileEditTools: true는 --tools=default만 7개 도구로 치환하고 나머지는 불변이다.
  const defaultBase = {
    vendor: "claude",
    operation: "text",
    mode: "default",
    model: "opus",
    effort: "high",
    inputs: [],
    cwd: dir,
    out: outPath,
    err: errPath,
  };
  const withoutNarrow = buildVendorInvocation(defaultBase);
  const withNarrow = buildVendorInvocation({ ...defaultBase, fileEditTools: true });
  const swapToolsOnly = (argv) => argv.map((arg) => (arg === "--tools=default" ? expectedToolsArg : arg));
  assert.deepEqual(withNarrow.argv, swapToolsOnly(withoutNarrow.argv), "default argv must swap only --tools");
  assert.deepEqual(withNarrow.hostIsolation.argv, swapToolsOnly(withoutNarrow.hostIsolation.argv), "hostIsolation.argv must swap only --tools");
  assert.deepEqual(withNarrow.hostIsolation.env, withoutNarrow.hostIsolation.env, "hostIsolation.env must stay unchanged");

  // --keep-session과 직교하게 병용된다.
  const withBoth = buildVendorInvocation({ ...defaultBase, fileEditTools: true, keepSession: true });
  assert.deepEqual(
    withBoth.argv,
    swapToolsOnly(withoutNarrow.argv).filter((arg) => arg !== "--no-session-persistence"),
    "fileEditTools + keepSession must combine cleanly",
  );
  assert.deepEqual(withBoth.hostIsolation, withNarrow.hostIsolation, "keepSession must not alter hostIsolation");

  // --host-skills 병용 시에도 Skill을 암묵 추가하지 않고 정확히 7개 도구만 허용한다.
  const skillsWithout = buildVendorInvocation({ ...defaultBase, hostSkills: "enabled" });
  const skillsWith = buildVendorInvocation({ ...defaultBase, hostSkills: "enabled", fileEditTools: true });
  assert.deepEqual(skillsWith.argv, swapToolsOnly(skillsWithout.argv), "hostSkills + fileEditTools must keep exact 7 tools");
  assert.deepEqual(skillsWith.hostIsolation.argv, swapToolsOnly(skillsWithout.hostIsolation.argv), "hostSkills hostIsolation.argv must swap only --tools");
  assert.deepEqual(skillsWith.hostIsolation.env, skillsWithout.hostIsolation.env, "hostSkills hostIsolation.env must stay unchanged");
  assert.equal(skillsWith.argv.some((arg) => arg.includes("Skill")), false, "must not implicitly add Skill");

  // CLI --dry-run 검증(가짜 spawn + 격리 cachePath + 임시 영수증 sink, spawn 0회).
  const dryResults = {};
  for (const [label, extra, expectTools, expectNoPersist, expectNotice] of [
    ["safe-default", [], "--tools=default", true, false],
    ["safe-narrow", ["--file-edit-tools"], expectedToolsArg, true, false],
    ["safe-both", ["--file-edit-tools", "--keep-session"], expectedToolsArg, false, false],
    ["open-default", ["--host-skills", "--host-hooks", "--host-mcp", "--host-docs"], "--tools=default", true, true],
    ["open-narrow", ["--host-skills", "--host-hooks", "--host-mcp", "--host-docs", "--file-edit-tools"], expectedToolsArg, true, true],
  ]) {
    const rawSink = join(dir, `${label}.raw.jsonl`);
    const portSink = join(dir, `${label}.port.jsonl`);
    const stdout = memoryWriter();
    const stderr = memoryWriter();
    let spawned = 0;
    const exit = await executeCli([
      "--vendor", "claude", "--model", "opus", "--effort", "high",
      "--brief", brief, "--out", outPath, "--err", errPath, "--dry-run", ...extra,
    ], {
      cwd: dir,
      stdout: stdout.stream,
      stderr: stderr.stream,
      env: { SECOND_OPINION_RECEIPT: rawSink, SECOND_OPINION_PORTABLE_RECEIPT: portSink },
      cachePath: catalogPath,
      spawn: () => { spawned += 1; throw new Error("must not spawn during dry-run"); },
    });
    assert.equal(exit, 0, `${label}: ${stderr.value()}`);
    assert.equal(spawned, 0, `${label}: zero spawns`);
    const dry = JSON.parse(stdout.value());
    assert.deepEqual(dry.argv.filter((arg) => arg.startsWith("--tools=")), [expectTools], `${label}: dry-run tools`);
    assert.equal(dry.argv.includes("--no-session-persistence"), expectNoPersist, `${label}: dry-run persistence`);
    const [rawRow] = receiptLines(rawSink);
    const [portRow] = receiptLines(portSink);
    assert.deepEqual(rawRow.argv, dry.argv, `${label}: raw receipt argv matches dry-run`);
    assert.deepEqual(portRow.hostIsolation, rawRow.hostIsolation, `${label}: portable hostIsolation parity`);
    assert.equal(Object.hasOwn(rawRow, "isolationNotice"), expectNotice, `${label}: raw isolationNotice`);
    assert.equal(Object.hasOwn(portRow, "isolationNotice"), expectNotice, `${label}: portable isolationNotice`);
    if (expectNotice) assert.equal(portRow.isolationNotice, "격리 없음");
    dryResults[label] = { dry, rawRow, portRow };
  }

  // safe/open 각각의 default 대비 hostIsolation.argv는 --tools=... 한 항목만 다르고 env는 완전히 동일하다.
  assert.deepEqual(
    dryResults["safe-narrow"].rawRow.hostIsolation.argv,
    swapToolsOnly(dryResults["safe-default"].rawRow.hostIsolation.argv),
  );
  assert.deepEqual(
    dryResults["safe-narrow"].rawRow.hostIsolation.env,
    dryResults["safe-default"].rawRow.hostIsolation.env,
  );
  assert.deepEqual(
    dryResults["open-narrow"].rawRow.hostIsolation.argv,
    swapToolsOnly(dryResults["open-default"].rawRow.hostIsolation.argv),
  );
  assert.deepEqual(
    dryResults["open-narrow"].rawRow.hostIsolation.env,
    dryResults["open-default"].rawRow.hostIsolation.env,
  );
});

test("--file-edit-tools parsing, non-claude and read-only mode refusal, direct run() validation, and --help contract", async () => {
  const dir = makeTempDir("second-opinion-file-edit-tools-val-");
  const outPath = join(dir, "out.txt");
  const errPath = join(dir, "err.txt");
  const catalogPath = emptyModelCatalog(join(dir, "catalog.json"));

  // Claude boolean 파싱: 미지정 시 키 생략(undefined), 지정 시 true, 중복 지정과 값 동반 거부.
  const baseClaude = ["--vendor", "claude", "--model", "opus", "--effort", "high", "--brief", brief, "--out", outPath, "--err", errPath];
  const parsedDefault = parseCli(baseClaude, dir, { cachePath: catalogPath });
  assert.equal(parsedDefault.fileEditTools, undefined);
  assert.equal(Object.hasOwn(parsedDefault, "fileEditTools"), false);
  assert.equal(parseCli([...baseClaude, "--file-edit-tools"], dir, { cachePath: catalogPath }).fileEditTools, true);
  assert.throws(
    () => parseCli([...baseClaude, "--file-edit-tools", "--file-edit-tools"], dir, { cachePath: catalogPath }),
    /duplicate option: --file-edit-tools/,
  );
  assert.throws(
    () => parseCli([...baseClaude, "--file-edit-tools", "true"], dir, { cachePath: catalogPath }),
    /unknown argument: true/,
  );

  // 비-Claude 4종(codex·agy·grok·devin)은 parseCli, executeCli, 직접 run() 모두 spawn 전 exit 2 거부.
  for (const [vendor, extra] of [
    ["codex", []],
    ["agy", ["--model", "gemini-4-hydrogen-high"]],
    ["grok", ["--model", "grok", "--out", outPath, "--err", errPath]],
    ["devin", ["--model", "swe-2-max"]],
  ]) {
    assert.throws(
      () => parseCli(["--vendor", vendor, ...extra, "--brief", brief, "--file-edit-tools"], dir, { cachePath: catalogPath }),
      (error) => error.name === "CliError" && /--file-edit-tools is supported only for claude/.test(error.message),
      `${vendor}: parseCli must refuse --file-edit-tools`,
    );
    let spawned = 0;
    const cliErr = memoryWriter();
    const cliExit = await executeCli(["--vendor", vendor, ...extra, "--brief", brief, "--file-edit-tools"], {
      cwd: dir,
      stdout: memoryWriter().stream,
      stderr: cliErr.stream,
      cachePath: catalogPath,
      spawn: () => { spawned += 1; throw new Error("must not spawn"); },
    });
    assert.equal(cliExit, 2, `${vendor}: executeCli exit 2`);
    assert.equal(spawned, 0, `${vendor}: executeCli zero spawns`);
    assert.match(cliErr.value(), /--file-edit-tools is supported only for claude/);

    const runErr = memoryWriter();
    const runExit = await run({
      vendor, operation: "text", mode: "default",
      model: vendor === "codex" ? "gpt-6.3-sol" : (vendor === "agy" ? "gemini-4-hydrogen-high" : (vendor === "grok" ? "grok" : "swe-2-max")),
      brief, cwd: dir, out: outPath, err: errPath, inputs: [], fileEditTools: true, dryRun: false,
    }, {
      stderr: runErr.stream,
      stdout: memoryWriter().stream,
      env: {},
      spawn: () => { spawned += 1; throw new Error("must not spawn"); },
    });
    assert.equal(runExit, 2, `${vendor}: direct run() exit 2`);
    assert.equal(spawned, 0, `${vendor}: direct run() zero spawns`);
    assert.match(runErr.value(), /--file-edit-tools is supported only for claude/);
  }

  // Claude --mode plan / --mode review + --file-edit-tools는 CLI·직접 run() 모두 spawn 전 exit 2 거부.
  for (const mode of ["plan", "review"]) {
    assert.throws(
      () => parseCli([...baseClaude, "--mode", mode, "--file-edit-tools"], dir, { cachePath: catalogPath }),
      (error) => error.name === "CliError" && /--file-edit-tools cannot be used with --mode plan or --mode review/.test(error.message),
      `claude ${mode}: parseCli must refuse --file-edit-tools`,
    );
    let spawned = 0;
    const cliErr = memoryWriter();
    const cliExit = await executeCli([...baseClaude, "--mode", mode, "--file-edit-tools"], {
      cwd: dir,
      stdout: memoryWriter().stream,
      stderr: cliErr.stream,
      cachePath: catalogPath,
      spawn: () => { spawned += 1; throw new Error("must not spawn"); },
    });
    assert.equal(cliExit, 2, `claude ${mode}: executeCli exit 2`);
    assert.equal(spawned, 0, `claude ${mode}: executeCli zero spawns`);
    assert.match(cliErr.value(), /--file-edit-tools cannot be used with --mode plan or --mode review/);

    const runErr = memoryWriter();
    const runExit = await run({
      vendor: "claude", operation: "text", mode, model: "opus", effort: "high",
      brief, cwd: dir, out: outPath, err: errPath, inputs: [], fileEditTools: true, dryRun: false,
    }, {
      stderr: runErr.stream,
      stdout: memoryWriter().stream,
      env: {},
      spawn: () => { spawned += 1; throw new Error("must not spawn"); },
    });
    assert.equal(runExit, 2, `claude ${mode}: direct run() exit 2`);
    assert.equal(spawned, 0, `claude ${mode}: direct run() zero spawns`);
    assert.match(runErr.value(), /--file-edit-tools cannot be used with --mode plan or --mode review/);
  }

  // 직접 run()에서 mode: undefined + fileEditTools: true는 effective default mode로 통과한다.
  {
    let spawned = 0;
    const stdout = memoryWriter();
    const stderr = memoryWriter();
    const exit = await run({
      vendor: "claude", operation: "text", mode: undefined, model: "opus", effort: "high",
      brief, cwd: dir, out: outPath, err: errPath, inputs: [], fileEditTools: true, dryRun: true,
    }, {
      stderr: stderr.stream,
      stdout: stdout.stream,
      env: {},
      spawn: () => { spawned += 1; throw new Error("must not spawn"); },
    });
    assert.equal(exit, 0, stderr.value());
    assert.equal(spawned, 0);
    const dry = JSON.parse(stdout.value());
    assert.ok(dry.argv.includes(`--tools=${CLAUDE_FILE_EDIT_TOOLS}`));
  }

  // 직접 run()에서 비-불리언 fileEditTools는 spawn 전 exit 2 거부.
  for (const badValue of ["true", 1, null]) {
    let spawned = 0;
    const runErr = memoryWriter();
    const runExit = await run({
      vendor: "claude", operation: "text", mode: "default", model: "opus", effort: "high",
      brief, cwd: dir, out: outPath, err: errPath, inputs: [], fileEditTools: badValue, dryRun: false,
    }, {
      stderr: runErr.stream,
      stdout: memoryWriter().stream,
      env: {},
      spawn: () => { spawned += 1; throw new Error("must not spawn"); },
    });
    assert.equal(runExit, 2, `bad fileEditTools=${JSON.stringify(badValue)} must exit 2`);
    assert.equal(spawned, 0, `bad fileEditTools=${JSON.stringify(badValue)} must not spawn`);
    assert.match(runErr.value(), /fileEditTools must be a boolean/);
  }

  // 실제 node dispatch.mjs --help 출력에 --file-edit-tools가 flags 목록과 설명 줄에 모두 나온다.
  const helpRun = spawnSync(
    process.execPath,
    [fileURLToPath(new URL("./dispatch.mjs", import.meta.url)), "--help"],
    { encoding: "utf8" },
  );
  assert.equal(helpRun.status, 0);
  assert.match(helpRun.stdout, /  flags      : [^\n]*--file-edit-tools[^\n]*\n/);
  assert.match(helpRun.stdout, / {15}\(--file-edit-tools: claude only, omitted --mode only; passes --tools=Read,Edit,Write,Glob,Grep,Bash,PowerShell without web search, subagent or notebook tools; keeps exactly those 7 tools even with --host-skills; other vendors and --mode plan\/review exit 2\)\n/);
  assert.match(helpRun.stdout.replace(/\s+/g, " "), /Claude permission and tool controls \(`--dangerously-skip-permissions`, `--tools=\.\.\.`, including `--file-edit-tools`'s 7-tool list, plus plan\/review `--permission-mode` and `--disallowed-tools`\).*`--file-edit-tools` does not change `isolationNotice`/);
});

test("AGY image-generate assigns unique ImageName per concurrent call and sequential iteration while keeping 6-key receipt", async () => {
  const dir = makeTempDir("second-opinion-agy-img-names-");
  const tmpBase = makeTempDir("second-opinion-agy-img-names-tmp-");
  const catPath = emptyModelCatalog(join(dir, "catalog.json"));
  const localBrief = join(dir, "brief.md");
  writeFileSync(localBrief, "Generate a clean square emblem.", "utf8");
  const sharedTarget = join(dir, "shared.png");
  const extractImageName = (stdinText) => {
    const match = /Set `generate_image` parameter `ImageName` to "([^"]+)"\./.exec(stdinText);
    return match ? match[1] : null;
  };

  // 1) Two concurrent AGY calls sharing --image-out and sequence index receive distinct generated_output_1_<8hex> names.
  const concurrentNames = [];
  const rawA = join(dir, "raw-a.jsonl");
  const rawB = join(dir, "raw-b.jsonl");
  const runConcurrent = (outFile, errFile, rawFile) => executeCli([
    "--vendor", "agy", "--operation", "image-generate", "--model", "gemini",
    "--brief", localBrief, "--cwd", dir, "--aspect-ratio", "1:1", "--image-out", sharedTarget,
    "--out", outFile, "--err", errFile,
  ], {
    cwd: dir,
    baseTmpDir: tmpBase,
    cachePath: catPath,
    stdout: memoryWriter().stream,
    stderr: memoryWriter().stream,
    env: { SECOND_OPINION_RECEIPT: rawFile },
    spawn: () => fakeChild((child) => {
      const chunks = [];
      child.stdin.on("data", (chunk) => chunks.push(chunk));
      child.stdin.on("end", () => {
        const name = extractImageName(Buffer.concat(chunks).toString("utf8"));
        concurrentNames.push(name);
        writeFileSync(sharedTarget, buildMinimalPngHeader(512, 512, 2));
        child.stdout.end(`Saved ${sharedTarget}\n`);
        child.stderr.end();
        queueMicrotask(() => child.emit("close", 0, null));
      });
    }),
  });
  const [codeA, codeB] = await Promise.all([
    runConcurrent(join(dir, "a.out"), join(dir, "a.err"), rawA),
    runConcurrent(join(dir, "b.out"), join(dir, "b.err"), rawB),
  ]);
  assert.equal(codeA, 0);
  assert.equal(codeB, 0);
  assert.equal(concurrentNames.length, 2);
  for (const name of concurrentNames) {
    assert.match(name ?? "", /^generated_output_1_[0-9a-f]{8}$/);
  }
  assert.notEqual(concurrentNames[0], concurrentNames[1], "concurrent calls must not share ImageName");
  assert.deepEqual(
    Object.keys(receiptLines(rawA)[0].imageGenerate),
    ["aspectRatio", "background", "count", "inputCount", "imageOut", "outputs"],
  );
  assert.deepEqual(
    Object.keys(receiptLines(rawB)[0].imageGenerate),
    ["aspectRatio", "background", "count", "inputCount", "imageOut", "outputs"],
  );

  // 2) Sequential --count 2 gives each iteration a distinct generated_output_<idx>_<8hex> name even if caller passed imageArtifactName.
  const seqNames = [];
  const seqBase = join(dir, "seq-unique.png");
  const seqTargets = expandImageOutputPaths(seqBase, 2);
  const seqRaw = join(dir, "seq-unique.jsonl");
  const seqCode = await run({
    vendor: "agy",
    operation: "image-generate",
    model: "gemini-4-hydrogen-high",
    brief: localBrief,
    cwd: dir,
    inputs: [],
    aspectRatio: "1:1",
    count: 2,
    imageOut: seqBase,
    imageArtifactName: "generated_output_1_00000000",
    out: join(dir, "seq.out"),
    err: join(dir, "seq.err"),
    timeout: 60,
    isGitRepo: false,
  }, {
    baseTmpDir: tmpBase,
    stdout: memoryWriter().stream,
    stderr: memoryWriter().stream,
    env: { SECOND_OPINION_RECEIPT: seqRaw },
    spawn: () => fakeChild((child) => {
      const chunks = [];
      child.stdin.on("data", (chunk) => chunks.push(chunk));
      child.stdin.on("end", () => {
        const name = extractImageName(Buffer.concat(chunks).toString("utf8"));
        seqNames.push(name);
        const target = seqTargets[seqNames.length - 1];
        writeFileSync(target, buildMinimalPngHeader(512, 512, 2));
        child.stdout.end(`Saved ${target}\n`);
        child.stderr.end();
        queueMicrotask(() => child.emit("close", 0, null));
      });
    }),
  });
  assert.equal(seqCode, 0);
  assert.equal(seqNames.length, 2);
  assert.match(seqNames[0] ?? "", /^generated_output_1_[0-9a-f]{8}$/);
  assert.match(seqNames[1] ?? "", /^generated_output_2_[0-9a-f]{8}$/);
  assert.notEqual(seqNames[0], "generated_output_1_00000000", "sequential iterations must not reuse caller-supplied fixed imageArtifactName");
  assert.notEqual(seqNames[0], seqNames[1]);
  assert.deepEqual(
    Object.keys(receiptLines(seqRaw)[0].imageGenerate),
    ["aspectRatio", "background", "count", "inputCount", "imageOut", "outputs"],
  );

  // 3) Direct composeVendorInput fallback (without options.imageArtifactName) also generates distinct unique names.
  const directOne = extractImageName(composeVendorInput({ vendor: "agy", operation: "image-generate", aspectRatio: "1:1" }, Buffer.from("icon")).toString("utf8"));
  const directTwo = extractImageName(composeVendorInput({ vendor: "agy", operation: "image-generate", aspectRatio: "1:1" }, Buffer.from("icon")).toString("utf8"));
  assert.match(directOne ?? "", /^generated_output_1_[0-9a-f]{8}$/);
  assert.match(directTwo ?? "", /^generated_output_1_[0-9a-f]{8}$/);
  assert.notEqual(directOne, directTwo);
});

test("recoverSavedImagePathsFromOutput excludes foreign unique names, prefers own file, and enforces AGY E2E fail-closed", async () => {
  const dir = makeTempDir("second-opinion-agy-img-recover-");
  const tmpBase = makeTempDir("second-opinion-agy-img-recover-tmp-");
  const catPath = emptyModelCatalog(join(dir, "catalog.json"));
  const sessionDir = join(dir, "artifacts");
  mkdirSync(sessionDir, { recursive: true });
  const startedAt = Date.now();
  const foreignFile = join(sessionDir, "generated_output_1_deadbeef_123.png");
  const foreignSeqFile = join(sessionDir, "generated_output_2_a1b2c3d4_789.png");
  const ownFile = join(sessionDir, "generated_output_1_a1b2c3d4_456.jpg");
  const customFile = join(sessionDir, "custom_hero.png");
  const staleOwnFile = join(sessionDir, "generated_output_1_a1b2c3d4_001.png");
  writeFileSync(foreignFile, buildMinimalPngHeader(256, 256, 2));
  writeFileSync(foreignSeqFile, buildMinimalPngHeader(256, 256, 2));
  writeFileSync(ownFile, buildMinimalJpegHeader(640, 640));
  writeFileSync(customFile, buildMinimalPngHeader(320, 320, 2));
  writeFileSync(staleOwnFile, buildMinimalPngHeader(400, 400, 2));
  const past = new Date(startedAt - 15_000);
  utimesSync(staleOwnFile, past, past);

  const ownOptions = { cwd: dir, imageArtifactName: "generated_output_1_a1b2c3d4" };
  assert.deepEqual(recoverSavedImagePathsFromOutput(`Saved ${foreignFile}`, ownOptions, startedAt), [], "must never recover another call's unique-named file");
  assert.deepEqual(recoverSavedImagePathsFromOutput(`Saved ${foreignSeqFile}`, ownOptions, startedAt), [], "different sequence index with same 8hex must be excluded");
  assert.deepEqual(recoverSavedImagePathsFromOutput(`Other ${foreignFile} and own ${ownFile} and ${customFile}`, ownOptions, startedAt), [ownFile], "must prefer own unique-named file over other candidates");
  assert.deepEqual(recoverSavedImagePathsFromOutput(`Saved ${ownFile.toUpperCase()}`, ownOptions, startedAt).map((p) => p.toLowerCase()), [ownFile.toLowerCase()], "case-insensitive own nonce match must succeed");
  assert.deepEqual(recoverSavedImagePathsFromOutput(`Saved ${customFile}`, ownOptions, startedAt), [customFile], "plain filename without unique nonce remains recoverable");
  assert.deepEqual(recoverSavedImagePathsFromOutput(`Saved ${staleOwnFile}`, ownOptions, startedAt), [], "stale own file must still fail mtime check");
  assert.deepEqual(recoverSavedImagePathsFromOutput(`Saved ${foreignFile}`, { cwd: dir }, startedAt), [foreignFile], "omitting imageArtifactName preserves legacy recovery behavior");

  // E2E 1: stdout references only another call's fresh unique-named file -> exit 4 fail-closed.
  const localBrief = join(dir, "brief.md");
  writeFileSync(localBrief, "Generate a square badge.", "utf8");
  const blockedTarget = join(dir, "blocked.png");
  const blockedRaw = join(dir, "blocked.jsonl");
  const blockedCode = await executeCli([
    "--vendor", "agy", "--operation", "image-generate", "--model", "gemini",
    "--brief", localBrief, "--cwd", dir, "--aspect-ratio", "1:1", "--image-out", blockedTarget,
  ], {
    cwd: dir,
    baseTmpDir: tmpBase,
    cachePath: catPath,
    stdout: memoryWriter().stream,
    stderr: memoryWriter().stream,
    env: { SECOND_OPINION_RECEIPT: blockedRaw },
    spawn: () => fakeChild((child) => {
      child.stdin.on("end", () => {
        child.stdout.end(`Generated ${foreignFile}\n`);
        child.stderr.end();
        queueMicrotask(() => child.emit("close", 0, null));
      });
      child.stdin.resume();
    }),
  });
  assert.equal(blockedCode, 4);
  assert.equal(existsSync(blockedTarget), false, "foreign file must not be copied to --image-out");
  assert.deepEqual(
    Object.keys(receiptLines(blockedRaw)[0].imageGenerate),
    ["aspectRatio", "background", "count", "inputCount", "imageOut", "outputs"],
  );
  assert.equal(receiptLines(blockedRaw)[0].imageGenerate.outputs.length, 0);

  // E2E 2: stdout lists foreign file first and own generated artifact second -> recovers own file into --image-out (exit 0).
  const okTarget = join(dir, "ok.png");
  const okRaw = join(dir, "ok.jsonl");
  const okCode = await executeCli([
    "--vendor", "agy", "--operation", "image-generate", "--model", "gemini",
    "--brief", localBrief, "--cwd", dir, "--aspect-ratio", "1:1", "--image-out", okTarget,
  ], {
    cwd: dir,
    baseTmpDir: tmpBase,
    cachePath: catPath,
    stdout: memoryWriter().stream,
    stderr: memoryWriter().stream,
    env: { SECOND_OPINION_RECEIPT: okRaw },
    spawn: () => fakeChild((child) => {
      const chunks = [];
      child.stdin.on("data", (chunk) => chunks.push(chunk));
      child.stdin.on("end", () => {
        const match = /Set `generate_image` parameter `ImageName` to "([^"]+)"\./.exec(Buffer.concat(chunks).toString("utf8"));
        assert.ok(match, "control block must specify ImageName");
        const myArtifact = join(sessionDir, `${match[1]}_999.png`);
        writeFileSync(myArtifact, buildMinimalPngHeader(640, 640, 2));
        child.stdout.end(`Saw ${foreignFile} and generated ${myArtifact}\n`);
        child.stderr.end();
        queueMicrotask(() => child.emit("close", 0, null));
      });
    }),
  });
  assert.equal(okCode, 0);
  assert.equal(inspectImageFile(okTarget)?.width, 640, "must copy own 640x640 artifact, not foreign 256x256 artifact");
  assert.deepEqual(
    Object.keys(receiptLines(okRaw)[0].imageGenerate),
    ["aspectRatio", "background", "count", "inputCount", "imageOut", "outputs"],
  );
  assert.equal(receiptLines(okRaw)[0].imageGenerate.outputs.length, 1);
});

test("F1: bare AGY image-generate omits ImageName control, omitted --image-out returns outputs: [] on foreign file, and docs match contract", async () => {
  const dir = makeTempDir("second-opinion-agy-img-f1-");
  const tmpBase = makeTempDir("second-opinion-agy-img-f1-tmp-");
  const catPath = emptyModelCatalog(join(dir, "catalog.json"));
  const localBrief = join(dir, "brief.md");
  writeFileSync(localBrief, "Generate a minimal geometric icon.", "utf8");
  const sessionDir = join(dir, "artifacts");
  mkdirSync(sessionDir, { recursive: true });
  const foreignFile = join(sessionDir, "generated_output_1_deadbeef_123.png");
  const expectedKeys = ["aspectRatio", "background", "count", "inputCount", "imageOut", "outputs"];

  // (a) Bare AGY image-generate (no control flags) omits the control block and ImageName instruction.
  let bareStdin = "";
  const bareRaw = join(dir, "bare.jsonl");
  const bareCode = await executeCli([
    "--vendor", "agy", "--operation", "image-generate", "--model", "gemini",
    "--brief", localBrief, "--cwd", dir,
  ], {
    cwd: dir,
    baseTmpDir: tmpBase,
    cachePath: catPath,
    stdout: memoryWriter().stream,
    stderr: memoryWriter().stream,
    env: { SECOND_OPINION_RECEIPT: bareRaw },
    spawn: () => fakeChild((child) => {
      const chunks = [];
      child.stdin.on("data", (chunk) => chunks.push(chunk));
      child.stdin.on("end", () => {
        bareStdin = Buffer.concat(chunks).toString("utf8");
        child.stdout.end("Done.\n");
        child.stderr.end();
        queueMicrotask(() => child.emit("close", 0, null));
      });
    }),
  });
  assert.equal(bareCode, 0);
  assert.equal(bareStdin.includes("Set `generate_image` parameter `ImageName`"), false, "bare call without image control flags must omit ImageName instruction");
  const bareReceipt = receiptLines(bareRaw)[0].imageGenerate;
  assert.deepEqual(Object.keys(bareReceipt), expectedKeys);
  assert.equal(bareReceipt.outputs.length, 0);

  // (b) Control flag (--aspect-ratio 1:1) without --image-out skips foreign unique-named file and returns exit 0 with outputs: [].
  let noOutStdin = "";
  const noOutRaw = join(dir, "no-out.jsonl");
  const noOutStartedAt = Date.now();
  const noOutCode = await executeCli([
    "--vendor", "agy", "--operation", "image-generate", "--model", "gemini",
    "--brief", localBrief, "--cwd", dir, "--aspect-ratio", "1:1",
  ], {
    cwd: dir,
    baseTmpDir: tmpBase,
    cachePath: catPath,
    stdout: memoryWriter().stream,
    stderr: memoryWriter().stream,
    env: { SECOND_OPINION_RECEIPT: noOutRaw },
    spawn: () => fakeChild((child) => {
      const chunks = [];
      child.stdin.on("data", (chunk) => chunks.push(chunk));
      child.stdin.on("end", () => {
        noOutStdin = Buffer.concat(chunks).toString("utf8");
        writeFileSync(foreignFile, buildMinimalPngHeader(256, 256, 2));
        child.stdout.end(`Generated ${foreignFile}\n`);
        child.stderr.end();
        queueMicrotask(() => child.emit("close", 0, null));
      });
    }),
  });
  assert.equal(noOutCode, 0);
  assert.deepEqual(recoverSavedImagePathsFromOutput(`Generated ${foreignFile}`, { cwd: dir }, noOutStartedAt), [foreignFile], "foreignFile must stay fresh within part (b) recovery window so exclusion is tested by unique-name filter, not stale mtime");
  assert.equal(noOutStdin.includes("Set `generate_image` parameter `ImageName`"), true, "call with --aspect-ratio must include ImageName instruction");
  const noOutReceipt = receiptLines(noOutRaw)[0].imageGenerate;
  assert.deepEqual(Object.keys(noOutReceipt), expectedKeys);
  assert.equal(noOutReceipt.outputs.length, 0);

  // (c) Docs and CLI --help state the control-flag condition and --image-out exit 4 vs omitted outputs: [] behavior.
  const repoRoot = resolve(scriptsDirectory, "..", "..", "..");
  const adapterDoc = readFileSync(join(repoRoot, "plugins", "second-opinion", "skills", "second-opinion", "references", "adapter-antigravity.md"), "utf8");
  const changelog = readFileSync(join(repoRoot, "CHANGELOG.md"), "utf8");
  const helpRun = spawnSync(
    process.execPath,
    [fileURLToPath(new URL("./dispatch.mjs", import.meta.url)), "--help"],
    { encoding: "utf8" },
  );
  assert.equal(helpRun.status, 0);

  assert.match(adapterDoc, /이미지 제어 옵션\(`--aspect-ratio`·`--input`·`--image-out`·`--count`\)이 주어진 호출.*`ImageName` 지시가 생략된다.*`--image-out` 지정 시 `exit 4`.*`--image-out` 생략 시에는 `outputs: \[\]`로 반환하며 `exit 0`/);
  assert.match(changelog, /이미지 제어 옵션\(`--aspect-ratio`·`--input`·`--image-out`·`--count`\)이 있는 호출.*제어 블록 미부착.*`--image-out` 지정 시 `exit 4`, 생략 시 `outputs: \[\]`·`exit 0`/);
  assert.match(
    helpRun.stdout,
    /When image control flags are set, AGY uses a per-call unique ImageName \(generated_output_<n>_<8hex>\) and skips\r?\n\s+other calls' unique-named files \(missing own file exits 4 with --image-out, or returns outputs: \[\] without it\)\./,
  );
});
