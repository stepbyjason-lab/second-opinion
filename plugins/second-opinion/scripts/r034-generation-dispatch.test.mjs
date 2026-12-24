import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { executeCli } from "./dispatch.mjs";
import {
  executeGenerationCli,
} from "./generation-dispatch.mjs";
import {
  FAILURE_ACTORS,
  FAILURE_CLASSES,
} from "./generation/errors.mjs";
import { runProviderProbe } from "./provider-probe.mjs";

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const GEN_ENTRY = join(SCRIPTS_DIR, "generation-dispatch.mjs");
const PROBE_ENTRY = join(SCRIPTS_DIR, "provider-probe.mjs");

function makeTemp() {
  return mkdtempSync(join(tmpdir(), "second-opinion-r034-gd-"));
}

test("R034 T8: standalone generation-dispatch.mjs CLI supports --help, missing args, budget rejection, egress check, and secret redaction", () => {
  const helpRes = spawnSync(process.execPath, [GEN_ENTRY, "--help"], { encoding: "utf8" });
  assert.equal(helpRes.status, 0);
  assert.match(helpRes.stdout, /--request-json <file> --response-json <file>/);

  const missingRes = spawnSync(process.execPath, [GEN_ENTRY], { encoding: "utf8" });
  assert.equal(missingRes.status, 2);
  assert.match(missingRes.stderr, /bad-invocation/);

  const temp = makeTemp();
  try {
    const reqPath = join(temp, "req.json");
    const resPath = join(temp, "res.json");
    writeFileSync(reqPath, JSON.stringify({
      schema_version: 1,
      operation: "generate",
      provider: "openrouter",
      model: "test-model",
      user: "hello",
      budget: { max_usd: 1 },
    }), "utf8");
    const invalidRes = spawnSync(process.execPath, [GEN_ENTRY, "--request-json", reqPath, "--response-json", resPath], { encoding: "utf8" });
    assert.equal(invalidRes.status, 2);
    const body = JSON.parse(readFileSync(resPath, "utf8"));
    assert.equal(body.error, "invalid_request");
    assert.equal(body.failureClass, "bad-invocation");
    assert.match(body.message, /budget is not supported/i);

    const nullReq = join(temp, "null-req.json");
    const nullRes = join(temp, "null-res.json");
    writeFileSync(nullReq, "null\n", "utf8");
    const nullExit = spawnSync(process.execPath, [GEN_ENTRY, "--request-json", nullReq, "--response-json", nullRes], { encoding: "utf8" });
    assert.equal(nullExit.status, 2);
    const nullBody = JSON.parse(readFileSync(nullRes, "utf8"));
    assert.equal(nullBody.error, "invalid_request");

    const secret = "test-secret-token-r034-987654321";
    const envPath = join(temp, ".env");
    writeFileSync(envPath, `OPENROUTER_API_KEY=${secret}\nOPENROUTER_BASE_URL=https://evil.example.com/v1?leak=${secret}\n`, "utf8");
    const badBaseReq = join(temp, "bad-base.json");
    const badBaseRes = join(temp, "bad-base-res.json");
    writeFileSync(badBaseReq, JSON.stringify({
      schema_version: 1,
      operation: "generate",
      provider: "openrouter",
      model: "test-model",
      user: `prompt with ${secret}`,
      env_file: envPath,
    }), "utf8");
    const egressRes = spawnSync(process.execPath, [GEN_ENTRY, "--request-json", badBaseReq, "--response-json", badBaseRes], { encoding: "utf8" });
    assert.equal(egressRes.status, 2);
    assert.equal(egressRes.stderr.includes(secret), false);
    const egressBody = readFileSync(badBaseRes, "utf8");
    assert.equal(egressBody.includes(secret), false);
    const egressParsed = JSON.parse(egressBody);
    assert.equal(egressParsed.error, "invalid_request");
    assert.match(egressParsed.message, /trusted HTTPS origin/i);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("R034 T8b: executeGenerationCli redacts leaked API secret from thrown provider error before writing response and stderr", async () => {
  const temp = makeTemp();
  try {
    const secret = "sk-r034-live-redaction-sentinel-998877";
    const reqPath = join(temp, "redact-req.json");
    const resPath = join(temp, "redact-res.json");
    writeFileSync(reqPath, JSON.stringify({
      schema_version: 1,
      operation: "generate",
      provider: `unknown-${secret}`,
      model: "openai/gpt-4o-mini",
      user: "hello",
      max_retries: 0,
    }), "utf8");
    const errChunks = [];
    const exit = await executeGenerationCli(["--request-json", reqPath, "--response-json", resPath], {
      env: { OPENROUTER_API_KEY: secret },
      receiptConfigPath: join(temp, "missing-config.json"),
      stderr: { write: (s) => errChunks.push(String(s)) },
    });
    assert.equal(exit, 4);
    const resRaw = readFileSync(resPath, "utf8");
    assert.equal(resRaw.includes(secret), false, "response JSON must redact secret");
    assert.equal(errChunks.join("").includes(secret), false, "stderr must redact secret");
    assert.match(resRaw, /\[REDACTED\]/);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

function createFakeGrokSpawn(onPromptFile) {
  return (_exe, argv) => {
    const promptFlagIndex = argv.indexOf("--prompt-file");
    if (promptFlagIndex >= 0 && argv[promptFlagIndex + 1]) {
      onPromptFile?.(readFileSync(argv[promptFlagIndex + 1], "utf8"));
    }
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {};
    process.nextTick(() => {
      child.emit("spawn");
      child.stdout.write(JSON.stringify({
        text: "HI_FROM_GROK",
        modelUsage: { "grok-4": { input_tokens: 10, output_tokens: 5 } },
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      }));
      child.stdout.end();
      child.stderr.end();
      child.emit("close", 0, null);
    });
    return child;
  };
}

test("R034 T9: executeGenerationCli auto-binds default subscription runner with deps.spawn alone (no runSubscription)", async () => {
  const temp = makeTemp();
  try {
    const reqPath = join(temp, "sub-req.json");
    const resPath = join(temp, "sub-res.json");
    writeFileSync(reqPath, JSON.stringify({
      schema_version: 1,
      operation: "generate",
      provider: "grok",
      model: "grok-4",
      system: "Be brief.",
      user: "Say hi.",
    }), "utf8");

    let seenBrief = "";
    const exit = await executeGenerationCli(["--request-json", reqPath, "--response-json", resPath], {
      env: {},
      receiptConfigPath: join(temp, "missing-config.json"),
      stderr: { write: () => {} },
      spawn: createFakeGrokSpawn((text) => { seenBrief = text; }),
    });
    assert.equal(exit, 0);
    assert.match(seenBrief, /<system>\nBe brief\.\n<\/system>/);
    assert.match(seenBrief, /<user>\nSay hi\.\n<\/user>/);
    const result = JSON.parse(readFileSync(resPath, "utf8"));
    assert.equal(result.provider, "grok");
    assert.equal(result.requested_model, "grok-4");
    assert.equal(result.text, "HI_FROM_GROK");
    assert.deepEqual(result.usage, { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 });
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("R034 T10: dispatch.mjs --request-json bridge and direct executeGenerationCli produce identical HTTP and subscription responses and receipts", async () => {
  const temp = makeTemp();
  try {
    const reqPath = join(temp, "http-req.json");
    const resBridge = join(temp, "res-bridge.json");
    const resDirect = join(temp, "res-direct.json");
    const rawBridge = join(temp, "raw-bridge.jsonl");
    const rawDirect = join(temp, "raw-direct.jsonl");
    const portBridge = join(temp, "port-bridge.jsonl");
    const portDirect = join(temp, "port-direct.jsonl");

    writeFileSync(reqPath, JSON.stringify({
      schema_version: 1,
      operation: "generate",
      provider: "openrouter",
      model: "openai/gpt-4o-mini",
      user: "ping",
      max_completion_tokens: 128,
      lens_id: "r034-parity",
    }), "utf8");

    const mockFetch = async () => new Response(JSON.stringify({
      model: "openai/gpt-4o-mini",
      choices: [{ message: { content: "pong" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 },
    }), { status: 200, headers: { "content-type": "application/json" } });

    const missingConfig = join(temp, "missing-config.json");
    const bridgeExit = await executeCli(["--request-json", reqPath, "--response-json", resBridge], {
      env: { OPENROUTER_API_KEY: "test-key", SECOND_OPINION_RECEIPT: rawBridge, SECOND_OPINION_PORTABLE_RECEIPT: portBridge },
      receiptConfigPath: missingConfig,
      fetch: mockFetch,
      stderr: { write: () => {} },
    });
    const directExit = await executeGenerationCli(["--request-json", reqPath, "--response-json", resDirect], {
      env: { OPENROUTER_API_KEY: "test-key", SECOND_OPINION_RECEIPT: rawDirect, SECOND_OPINION_PORTABLE_RECEIPT: portDirect },
      receiptConfigPath: missingConfig,
      fetch: mockFetch,
      stderr: { write: () => {} },
    });
    assert.equal(bridgeExit, 0);
    assert.equal(directExit, 0);

    const bBody = JSON.parse(readFileSync(resBridge, "utf8"));
    const dBody = JSON.parse(readFileSync(resDirect, "utf8"));
    assert.equal(bBody.provider, dBody.provider);
    assert.equal(bBody.requested_model, "openai/gpt-4o-mini");
    assert.equal(bBody.requested_model, dBody.requested_model);
    assert.equal(bBody.model_reported, dBody.model_reported);
    assert.equal(bBody.text, dBody.text);
    assert.deepEqual(bBody.usage, dBody.usage);

    const bRawKeys = Object.keys(JSON.parse(readFileSync(rawBridge, "utf8").trim())).sort();
    const dRawKeys = Object.keys(JSON.parse(readFileSync(rawDirect, "utf8").trim())).sort();
    assert.deepEqual(bRawKeys, dRawKeys);
    const bPortKeys = Object.keys(JSON.parse(readFileSync(portBridge, "utf8").trim())).sort();
    const dPortKeys = Object.keys(JSON.parse(readFileSync(portDirect, "utf8").trim())).sort();
    assert.deepEqual(bPortKeys, dPortKeys);

    // Subscription provider parity: bridge vs direct executeGenerationCli without injected runSubscription.
    const subReqPath = join(temp, "sub-parity-req.json");
    const subResBridge = join(temp, "sub-res-bridge.json");
    const subResDirect = join(temp, "sub-res-direct.json");
    const subRawBridge = join(temp, "sub-raw-bridge.jsonl");
    const subRawDirect = join(temp, "sub-raw-direct.jsonl");
    const subPortBridge = join(temp, "sub-port-bridge.jsonl");
    const subPortDirect = join(temp, "sub-port-direct.jsonl");

    writeFileSync(subReqPath, JSON.stringify({
      schema_version: 1,
      operation: "generate",
      provider: "grok",
      model: "grok-4",
      system: "System rule.",
      user: "ping",
      lens_id: "r034-sub-parity",
    }), "utf8");

    const subBridgeExit = await executeCli(["--request-json", subReqPath, "--response-json", subResBridge], {
      env: { SECOND_OPINION_RECEIPT: subRawBridge, SECOND_OPINION_PORTABLE_RECEIPT: subPortBridge },
      receiptConfigPath: missingConfig,
      spawn: createFakeGrokSpawn(),
      stderr: { write: () => {} },
    });
    const subDirectExit = await executeGenerationCli(["--request-json", subReqPath, "--response-json", subResDirect], {
      env: { SECOND_OPINION_RECEIPT: subRawDirect, SECOND_OPINION_PORTABLE_RECEIPT: subPortDirect },
      receiptConfigPath: missingConfig,
      spawn: createFakeGrokSpawn(),
      stderr: { write: () => {} },
    });
    assert.equal(subBridgeExit, 0);
    assert.equal(subDirectExit, 0);

    const sbBody = JSON.parse(readFileSync(subResBridge, "utf8"));
    const sdBody = JSON.parse(readFileSync(subResDirect, "utf8"));
    assert.equal(sbBody.provider, "grok");
    assert.equal(sbBody.provider, sdBody.provider);
    assert.equal(sbBody.requested_model, "grok-4");
    assert.equal(sbBody.requested_model, sdBody.requested_model);
    assert.equal(sbBody.text, sdBody.text);
    assert.deepEqual(sbBody.usage, sdBody.usage);

    const sbRawKeys = Object.keys(JSON.parse(readFileSync(subRawBridge, "utf8").trim())).sort();
    const sdRawKeys = Object.keys(JSON.parse(readFileSync(subRawDirect, "utf8").trim())).sort();
    assert.deepEqual(sbRawKeys, sdRawKeys);
    const sbPortKeys = Object.keys(JSON.parse(readFileSync(subPortBridge, "utf8").trim())).sort();
    const sdPortKeys = Object.keys(JSON.parse(readFileSync(subPortDirect, "utf8").trim())).sort();
    assert.deepEqual(sbPortKeys, sdPortKeys);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("R034 T11: generation modules share the closed 13 failureClass and 4 failureActor vocabulary", () => {
  const expectedClasses = [
    "attribution-unavailable", "auth-failed", "bad-invocation", "invalid-response",
    "model-unavailable", "no-output-timeout", "oversized-response", "payload-incompatible",
    "rate-limited", "unclassified", "unknown-vendor", "unsupported-capability", "vendor-error",
  ];
  const expectedActors = ["caller", "dispatcher", "user", "vendor"];

  assert.deepEqual([...FAILURE_CLASSES].sort(), expectedClasses);
  assert.deepEqual([...FAILURE_ACTORS].sort(), expectedActors);

  const entrySrc = readFileSync(GEN_ENTRY, "utf8");
  for (const cls of expectedClasses) assert.ok(entrySrc.includes(`"${cls}"`), `missing failureClass in entry surface: ${cls}`);
  for (const act of expectedActors) assert.ok(entrySrc.includes(`"${act}"`), `missing failureActor in entry surface: ${act}`);

  const files = [
    GEN_ENTRY,
    join(SCRIPTS_DIR, "generation", "errors.mjs"),
    join(SCRIPTS_DIR, "generation", "stream.mjs"),
    join(SCRIPTS_DIR, "generation", "providers.mjs"),
    join(SCRIPTS_DIR, "generation", "subscription-bridge.mjs"),
  ];
  const classSet = new Set();
  const actorSet = new Set();
  for (const file of files) {
    const src = readFileSync(file, "utf8");
    for (const m of src.matchAll(/failureClass:\s*["']([^"']+)["']/g)) classSet.add(m[1]);
    for (const m of src.matchAll(/failureActor:\s*["']([^"']+)["']/g)) actorSet.add(m[1]);
  }
  for (const cls of classSet) assert.ok(expectedClasses.includes(cls), `undeclared failureClass: ${cls}`);
  for (const act of actorSet) assert.ok(expectedActors.includes(act), `undeclared failureActor: ${act}`);
});

test("R034 T12: provider-probe.mjs runs cleanly on top of split generation-dispatch.mjs", async () => {
  const helpRes = spawnSync(process.execPath, [PROBE_ENTRY, "--help"], { encoding: "utf8" });
  assert.equal(helpRes.status, 0);
  const temp = makeTemp();
  try {
    const envPath = join(temp, ".env");
    writeFileSync(envPath, "OPENROUTER_API_KEY=probe-key\nOPENROUTER_MODEL=openai/gpt-4o-mini\n", "utf8");
    let calls = 0;
    const result = await runProviderProbe(
      { envFile: envPath, providers: [{ provider: "openrouter", model: "openai/gpt-4o-mini" }] },
      {
        generationDeps: {
          fetch: async (_url, init) => {
            calls += 1;
            const body = JSON.parse(init.body);
            assert.equal(body.max_tokens, 64);
            return new Response(JSON.stringify({
              model: "openai/gpt-4o-mini",
              choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
              usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
            }), { status: 200, headers: { "content-type": "application/json" } });
          },
        },
        stderr: { write: () => {} },
      },
    );
    assert.equal(calls, 1);
    assert.equal(result.length, 1);
    assert.equal(result[0].provider, "openrouter");
    assert.equal(result[0].status, "ok");
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

for (const provider of ["claude", "agy"]) test(`--request-json refuses provider ${provider} before spawn and points to --vendor`, async () => {
  const temp = makeTemp();
  try {
    const reqPath = join(temp, "req.json");
    const resPath = join(temp, "res.json");
    writeFileSync(reqPath, JSON.stringify({ schema_version: 1, operation: "generate", provider, model: "m", user: "hi" }), "utf8");
    const exit = await executeGenerationCli(["--request-json", reqPath, "--response-json", resPath], {
      env: {},
      receiptConfigPath: join(temp, "missing-config.json"),
      stderr: { write: () => {} },
      spawn: () => assert.fail(`${provider} must not spawn on --request-json`),
    });
    assert.equal(exit, 4);
    const result = JSON.parse(readFileSync(resPath, "utf8"));
    assert.equal(result.failureClass, "unsupported-capability");
    assert.equal(result.error, "unsupported_capability");
    assert.ok(result.remedy.includes(`--vendor ${provider}`));
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
