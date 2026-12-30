import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { executeCli, parseCli, run, usageText } from "./dispatch.mjs";
import {
  IMAGE_ENHANCE_TEMPLATE_PATH,
  enhanceImageGeneratePrompt,
  loadImageCraftTemplate,
} from "./operations/image-generate.mjs";
import { buildPortableReceipt, PortableReceiptError } from "./portable-receipt.mjs";

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const DISPATCH_PATH = join(SCRIPTS_DIR, "dispatch.mjs");

function makeMemoryWriter() {
  const stream = new PassThrough();
  const chunks = [];
  stream.on("data", (chunk) => {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  });
  return {
    stream,
    value: () => Buffer.concat(chunks).toString("utf8"),
  };
}

function readJsonLines(filePath) {
  return readFileSync(filePath, "utf8").trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
}

function buildMinimalPng(width, height) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8;
  ihdrData[9] = 2;
  const len = Buffer.alloc(4);
  len.writeUInt32BE(13, 0);
  const type = Buffer.from("IHDR", "ascii");
  const crc = Buffer.alloc(4);
  return Buffer.concat([sig, len, type, ihdrData, crc]);
}

function buildMinimalJpeg(width, height) {
  return Buffer.from([
    0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x01, 0x01, 0x11, 0x00, 0xff, 0xd9,
  ]);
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
    child.stdin.on("end", () => {
      const outcome = handler({ exe, argv, spawnOpts, stdinBuf }) ?? {};
      child.emit("spawn");
      if (outcome.stdout !== undefined) child.stdout.end(outcome.stdout);
      else child.stdout.end();
      if (outcome.stderr !== undefined) child.stderr.end(outcome.stderr);
      else child.stderr.end();
      queueMicrotask(() => child.emit("close", outcome.exit ?? 0, null));
    });
    child.stdin.resume();
    return child;
  };
}

function grokSuccessEnvelope(text, model = "grok-4") {
  return JSON.stringify({
    text,
    modelUsage: { [model]: { input_tokens: 10, output_tokens: 4 } },
    usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
  });
}

function emptyCatalogPath(dir) {
  const path = join(dir, "catalog.json");
  const emptyVendor = { available: false, models: [] };
  writeFileSync(path, JSON.stringify({
    schemaVersion: 1,
    checkedAt: Date.now(),
    degraded: false,
    vendors: { codex: emptyVendor, agy: emptyVendor, claude: emptyVendor, grok: emptyVendor },
  }), "utf8");
  return path;
}

const EMPTY_MODEL_CATALOGS = Object.freeze({ codex: [], agy: [], claude: [], grok: [] });

function basePortableArgs() {
  return [
    "2026-01-01T00:00:00.000Z",
    "codex",
    "image-generate",
    "default",
    "default",
    "none",
    "gpt-6.3-luna",
    "gpt-6.3-luna",
    null,
    0,
    0.5,
    true,
    true,
    true,
    null,
    "not-invoked",
    "not-requested",
    "cli",
    null,
    null,
    1,
    1,
    [0],
    { requested: null, status: "not-applicable-cli" },
    null,
    null,
    null,
    {},
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
  ];
}

function extractUserBriefBytes(composedBuf) {
  const open = Buffer.from("<user-brief>\n", "utf8");
  const close = Buffer.from("\n</user-brief>", "utf8");
  const openIdx = composedBuf.indexOf(open);
  assert.ok(openIdx >= 0, "composed prompt must contain <user-brief> opener");
  const closeIdx = composedBuf.indexOf(close, openIdx + open.length);
  assert.ok(closeIdx >= 0, "composed prompt must contain </user-brief> closer");
  return composedBuf.subarray(openIdx + open.length, closeIdx);
}

test("image-craft.md template hash matches LF-normalized original and wrapper embeds full guide with conflict rules", () => {
  const rawContent = readFileSync(IMAGE_ENHANCE_TEMPLATE_PATH, "utf8");
  const lfContent = rawContent.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const expectedSha = createHash("sha256").update(lfContent, "utf8").digest("hex");
  const loaded = loadImageCraftTemplate();
  assert.equal(loaded.sha256, expectedSha);
  assert.equal(loaded.id, `image-craft@${expectedSha.slice(0, 12)}`);
  assert.equal(loaded.text, lfContent);
  // 원본 image-craft.md(LF, 0줄 수정)의 raw 작업 트리 해시를 고정한다.
  const rawFileSha = createHash("sha256").update(readFileSync(IMAGE_ENHANCE_TEMPLATE_PATH)).digest("hex").toUpperCase();
  assert.equal(rawFileSha, "EBF31F8114CE46768FA0EC096878FF5EDEDE1AC31BDDE1EC4A39E546F76CBF58");

  const original = Buffer.from("A ceramic mug on a walnut table, no trailing newline", "utf8");
  const result = enhanceImageGeneratePrompt(original, { options: { operation: "image-generate" } });
  const text = result.brief.toString("utf8");
  assert.equal(result.imageEnhance.enabled, true);
  assert.equal(result.imageEnhance.applied, true);
  assert.equal(result.imageEnhance.reason, "default");
  assert.equal(result.imageEnhance.template, `image-craft@${expectedSha.slice(0, 12)}`);
  assert.equal(result.imageEnhance.templateSha256, expectedSha);
  assert.equal((text.match(/<second-opinion-image-enhance\b/g) ?? []).length, 1);
  assert.equal((text.match(/<user-brief>/g) ?? []).length, 1);
  assert.equal((text.match(/<\/user-brief>/g) ?? []).length, 1);
  assert.ok(text.includes(lfContent.trimEnd()));
  assert.match(text, /do not forcibly inject empty resolution buzzwords/i);
  assert.match(text, /apply camera lens \(mm\), aperture \(f-stop\), depth-of-field, and film-stock vocabulary only when the request is photographic/i);
  assert.match(text, /do not over-specify unrequested historical materials or techniques/i);
  assert.match(text, /CLI option precedence/i);
  assert.deepEqual(extractUserBriefBytes(result.brief), original);
});

test("default ON applies across codex, agy, and grok (with and without CLI flags) and avoids double <user-brief>", async () => {
  const dir = mkdtempSync(join(tmpdir(), "second-opinion-h2-vendors-"));
  const tmpBase = join(dir, "tmp");
  mkdirSync(tmpBase, { recursive: true });
  const missingConfig = join(dir, "missing-config.json");
  const briefPath = join(dir, "brief.txt");
  const originalBytes = Buffer.from("Minimal pour-over coffee dripper in morning sunlight", "utf8");
  writeFileSync(briefPath, originalBytes);
  const expectedSha = loadImageCraftTemplate().sha256;
  const expectedTemplate = `image-craft@${expectedSha.slice(0, 12)}`;

  try {
    // 1) Codex, AGY, Grok WITHOUT optional CLI image flags.
    for (const vendor of ["codex", "agy", "grok"]) {
      const rawReceipt = join(dir, `${vendor}-plain.raw.jsonl`);
      const portableReceipt = join(dir, `${vendor}-plain.portable.jsonl`);
      const outPath = join(dir, `${vendor}-plain.out`);
      const errPath = join(dir, `${vendor}-plain.err`);
      let captured = Buffer.alloc(0);
      let grokPromptPath = "";
      const code = await run({
        vendor,
        operation: "image-generate",
        mode: "default",
        model: vendor === "codex" ? "gpt-6.3-luna" : vendor === "agy" ? "gemini-4-hydrogen-high" : "grok-4",
        brief: briefPath,
        cwd: dir,
        out: outPath,
        err: errPath,
        inputs: [],
        timeout: 60,
        dryRun: false,
        isGitRepo: false,
      }, {
        env: { SECOND_OPINION_RECEIPT: rawReceipt, SECOND_OPINION_PORTABLE_RECEIPT: portableReceipt },
        configPath: missingConfig,
        baseTmpDir: tmpBase,
        stdout: makeMemoryWriter().stream,
        stderr: makeMemoryWriter().stream,
        spawn: makeFakeSpawn(({ argv, stdinBuf }) => {
          if (vendor === "grok") {
            grokPromptPath = argv[argv.indexOf("--prompt-file") + 1];
            captured = readFileSync(grokPromptPath);
            const imgPath = join(dir, "grok-plain.jpg");
            writeFileSync(imgPath, buildMinimalJpeg(512, 512));
            return { stdout: grokSuccessEnvelope(`Saved ${imgPath}`), exit: 0 };
          }
          captured = stdinBuf;
          return { stdout: "done\n", exit: 0 };
        }),
      });
      assert.equal(code, 0, `${vendor} plain image-generate failed`);
      const capturedText = captured.toString("utf8");
      assert.equal((capturedText.match(/<second-opinion-image-enhance\b/g) ?? []).length, 1);
      assert.equal((capturedText.match(/<user-brief>/g) ?? []).length, 1);
      assert.equal((capturedText.match(/<\/user-brief>/g) ?? []).length, 1);
      assert.deepEqual(extractUserBriefBytes(captured), originalBytes);
      if (vendor === "grok") {
        assert.notEqual(resolve(grokPromptPath), resolve(briefPath), "grok default ON must use isolated temp prompt-file");
        assert.equal(existsSync(grokPromptPath), false, "grok temp prompt-file must be cleaned up");
        assert.equal(readdirSync(tmpBase).length, 0, "temp base must be empty after grok run");
      }
      assert.deepEqual(readFileSync(briefPath), originalBytes, "original brief file must never be mutated");
      for (const sink of [rawReceipt, portableReceipt]) {
        const [row] = readJsonLines(sink);
        assert.equal(row.promptBytes, captured.byteLength);
        assert.equal(Object.hasOwn(row, "composedBrief"), false);
        assert.equal(Object.hasOwn(row, "composedBriefModified"), false);
        assert.deepEqual(row.imageEnhance, {
          enabled: true,
          applied: true,
          reason: "default",
          template: expectedTemplate,
          templateSha256: expectedSha,
        });
      }
    }

    // 2) Codex, AGY, Grok WITH CLI control flags (--aspect-ratio + --image-out):
    // order must be [control-header] -> [enhance-header] -> <user-brief>raw</user-brief> -> [control-reminder].
    for (const vendor of ["codex", "agy", "grok"]) {
      const targetImg = join(dir, `${vendor}-ctrl.${vendor === "grok" ? "jpg" : "png"}`);
      let captured = Buffer.alloc(0);
      const code = await run({
        vendor,
        operation: "image-generate",
        mode: "default",
        model: vendor === "codex" ? "gpt-6.3-luna" : vendor === "agy" ? "gemini-4-hydrogen-high" : "grok-4",
        aspectRatio: "1:1",
        imageOut: targetImg,
        brief: briefPath,
        cwd: dir,
        out: join(dir, `${vendor}-ctrl.out`),
        err: join(dir, `${vendor}-ctrl.err`),
        inputs: [],
        timeout: 60,
        dryRun: false,
        isGitRepo: false,
      }, {
        env: {},
        configPath: missingConfig,
        baseTmpDir: tmpBase,
        stdout: makeMemoryWriter().stream,
        stderr: makeMemoryWriter().stream,
        spawn: makeFakeSpawn(({ argv, stdinBuf }) => {
          captured = vendor === "grok" ? readFileSync(argv[argv.indexOf("--prompt-file") + 1]) : stdinBuf;
          writeFileSync(targetImg, vendor === "grok" ? buildMinimalJpeg(512, 512) : buildMinimalPng(512, 512));
          return { stdout: vendor === "grok" ? grokSuccessEnvelope(`Saved ${targetImg}`) : `Saved ${targetImg}\n`, exit: 0 };
        }),
      });
      assert.equal(code, 0, `${vendor} controlled image-generate failed`);
      const text = captured.toString("utf8");
      const ctrlIdx = text.indexOf("<second-opinion-image-control>");
      const enhIdx = text.indexOf("<second-opinion-image-enhance");
      const briefIdx = text.indexOf("<user-brief>");
      const remIdx = text.indexOf("<second-opinion-image-control-reminder>");
      assert.ok(ctrlIdx >= 0 && ctrlIdx < enhIdx && enhIdx < briefIdx && briefIdx < remIdx, `${vendor}: wrong wrapper ordering`);
      assert.equal((text.match(/<user-brief>/g) ?? []).length, 1, `${vendor}: <user-brief> must appear once`);
      assert.equal((text.match(/<\/user-brief>/g) ?? []).length, 1, `${vendor}: </user-brief> must appear once`);
      assert.deepEqual(extractUserBriefBytes(captured), originalBytes);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--no-image-enhance, config.json imageEnhance:false, precedence, and corrupt/non-boolean fail-open ON", async () => {
  const dir = mkdtempSync(join(tmpdir(), "second-opinion-h2-config-"));
  const tmpBase = join(dir, "tmp");
  mkdirSync(tmpBase, { recursive: true });
  const catPath = emptyCatalogPath(dir);
  const briefPath = join(dir, "brief.txt");
  const originalBytes = Buffer.from("Flat editorial gouache bookstore illustration", "utf8");
  writeFileSync(briefPath, originalBytes);

  const cfgFalse = join(dir, "cfg-false.json");
  const cfgTrue = join(dir, "cfg-true.json");
  const cfgCorrupt = join(dir, "cfg-corrupt.json");
  const cfgString = join(dir, "cfg-string.json");
  const cfgArray = join(dir, "cfg-array.json");
  const cfgMissing = join(dir, "cfg-missing.json");
  writeFileSync(cfgFalse, JSON.stringify({ imageEnhance: false }));
  writeFileSync(cfgTrue, JSON.stringify({ imageEnhance: true }));
  writeFileSync(cfgCorrupt, "{broken json");
  writeFileSync(cfgString, JSON.stringify({ imageEnhance: "false" }));
  writeFileSync(cfgArray, JSON.stringify([false]));

  try {
    // CLI parsing: omitted -> key absent; flag -> false; duplicates & values refused.
    const parseDeps = { cachePath: catPath, modelCatalogs: EMPTY_MODEL_CATALOGS, launchCatalogRefresh: () => {} };
    const omitted = parseCli(["--vendor", "codex", "--operation", "image-generate", "--brief", briefPath], dir, parseDeps);
    assert.equal(Object.hasOwn(omitted, "imageEnhance"), false);
    const disabled = parseCli(["--vendor", "codex", "--operation", "image-generate", "--brief", briefPath, "--no-image-enhance"], dir, parseDeps);
    assert.equal(disabled.imageEnhance, false);
    assert.throws(
      () => parseCli(["--vendor", "codex", "--operation", "image-generate", "--brief", briefPath, "--no-image-enhance", "--no-image-enhance"], dir, parseDeps),
      /duplicate option: --no-image-enhance/,
    );
    assert.throws(
      () => parseCli(["--vendor", "codex", "--operation", "image-generate", "--brief", briefPath, "--no-image-enhance", "false"], dir, parseDeps),
      /unknown argument: false/,
    );
    assert.throws(
      () => parseCli(["--vendor", "codex", "--operation", "image-generate", "--brief", briefPath, "--no-image-enhance=false"], dir, parseDeps),
      /unknown argument: --no-image-enhance=false/,
    );

    // 1) --no-image-enhance via executeCli overrides config true and keeps grok brief path untouched.
    const cliRaw = join(dir, "cli-flag.raw.jsonl");
    const cliPortable = join(dir, "cli-flag.portable.jsonl");
    let seenGrokPf = "";
    const cliExit = await executeCli([
      "--vendor", "grok", "--operation", "image-generate", "--model", "grok-4",
      "--brief", briefPath, "--cwd", dir, "--out", join(dir, "g.out"), "--err", join(dir, "g.err"),
      "--no-image-enhance",
    ], {
      cwd: dir,
      cachePath: catPath,
      modelCatalogs: EMPTY_MODEL_CATALOGS,
      launchCatalogRefresh: () => {},
      configPath: cfgTrue,
      baseTmpDir: tmpBase,
      env: { SECOND_OPINION_RECEIPT: cliRaw, SECOND_OPINION_PORTABLE_RECEIPT: cliPortable },
      stdout: makeMemoryWriter().stream,
      stderr: makeMemoryWriter().stream,
      spawn: makeFakeSpawn(({ argv }) => {
        seenGrokPf = argv[argv.indexOf("--prompt-file") + 1];
        const imgPath = join(dir, "grok-cli-flag.jpg");
        writeFileSync(imgPath, buildMinimalJpeg(512, 512));
        return { stdout: grokSuccessEnvelope(`Saved ${imgPath}`), exit: 0 };
      }),
    });
    assert.equal(cliExit, 0);
    assert.equal(resolve(seenGrokPf), resolve(briefPath));
    for (const sink of [cliRaw, cliPortable]) {
      const [row] = readJsonLines(sink);
      assert.deepEqual(row.imageEnhance, {
        enabled: false,
        applied: false,
        reason: "cli-flag",
        template: null,
        templateSha256: null,
      });
    }

    // 2) config.json imageEnhance: false via receiptConfigPath alias disables enhancement.
    const cfgRaw = join(dir, "cfg-off.raw.jsonl");
    const cfgPortable = join(dir, "cfg-off.portable.jsonl");
    let seenCodexStdin = Buffer.alloc(0);
    const cfgExit = await run({
      vendor: "codex", operation: "image-generate", mode: "default", model: "gpt-6.3-luna",
      brief: briefPath, cwd: dir, inputs: [], timeout: 60, dryRun: false, isGitRepo: false,
    }, {
      receiptConfigPath: cfgFalse,
      env: { SECOND_OPINION_RECEIPT: cfgRaw, SECOND_OPINION_PORTABLE_RECEIPT: cfgPortable },
      stdout: makeMemoryWriter().stream,
      stderr: makeMemoryWriter().stream,
      spawn: makeFakeSpawn(({ stdinBuf }) => {
        seenCodexStdin = stdinBuf;
        return { stdout: "ok\n", exit: 0 };
      }),
    });
    assert.equal(cfgExit, 0);
    assert.deepEqual(seenCodexStdin, originalBytes);
    for (const sink of [cfgRaw, cfgPortable]) {
      assert.deepEqual(readJsonLines(sink)[0].imageEnhance, {
        enabled: false,
        applied: false,
        reason: "config",
        template: null,
        templateSha256: null,
      });
    }

    // 3) Explicit run({ imageEnhance: true }) overrides config.json imageEnhance: false.
    const overrideRaw = join(dir, "override.raw.jsonl");
    const overrideExit = await run({
      vendor: "codex", operation: "image-generate", mode: "default", model: "gpt-6.3-luna",
      imageEnhance: true, brief: briefPath, cwd: dir, inputs: [], timeout: 60, dryRun: false, isGitRepo: false,
    }, {
      configPath: cfgFalse,
      env: { SECOND_OPINION_RECEIPT: overrideRaw },
      stdout: makeMemoryWriter().stream,
      stderr: makeMemoryWriter().stream,
      spawn: makeFakeSpawn(({ stdinBuf }) => {
        assert.equal((stdinBuf.toString("utf8").match(/<second-opinion-image-enhance\b/g) ?? []).length, 1);
        return { stdout: "ok\n", exit: 0 };
      }),
    });
    assert.equal(overrideExit, 0);
    assert.equal(readJsonLines(overrideRaw)[0].imageEnhance.applied, true);
    assert.equal(readJsonLines(overrideRaw)[0].imageEnhance.reason, "default");

    // 4) Missing, corrupt, non-boolean, and array configs fail open to default ON.
    for (const [label, path] of [
      ["missing", cfgMissing],
      ["corrupt", cfgCorrupt],
      ["string", cfgString],
      ["array", cfgArray],
    ]) {
      const dryOut = makeMemoryWriter();
      const dryExit = await executeCli([
        "--vendor", "codex", "--operation", "image-generate", "--model", "gpt-6.3-luna",
        "--brief", briefPath, "--cwd", dir, "--dry-run",
      ], {
        cwd: dir,
        cachePath: catPath,
        modelCatalogs: EMPTY_MODEL_CATALOGS,
        launchCatalogRefresh: () => {},
        configPath: path,
        env: {},
        stdout: dryOut.stream,
        stderr: makeMemoryWriter().stream,
      });
      assert.equal(dryExit, 0, label);
      const dry = JSON.parse(dryOut.value());
      assert.equal(dry.imageEnhance.enabled, true, label);
      assert.equal(dry.imageEnhance.applied, true, label);
      assert.equal(dry.imageEnhance.reason, "default", label);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("already-wrapped inputs pass through idempotently and count>=2 wraps once per iteration", async () => {
  const dir = mkdtempSync(join(tmpdir(), "second-opinion-h2-wrap-"));
  const missingConfig = join(dir, "missing-config.json");
  const controlWrappedBrief = join(dir, "control-wrapped.txt");
  const enhanceWrappedBrief = join(dir, "enhance-wrapped.txt");
  const plainBrief = join(dir, "plain.txt");
  const controlBytes = Buffer.from("<second-opinion-image-control>\ncustom\n</second-opinion-image-control>\n<user-brief>\nhi\n</user-brief>\n", "utf8");
  const enhanceInput = enhanceImageGeneratePrompt(Buffer.from("hanok pavilion in rain", "utf8"), { options: { operation: "image-generate" } }).brief;
  const plainBytes = Buffer.from("simple minimalist lamp", "utf8");
  writeFileSync(controlWrappedBrief, controlBytes);
  writeFileSync(enhanceWrappedBrief, enhanceInput);
  writeFileSync(plainBrief, plainBytes);

  try {
    // 1) Already-wrapped markers skip enhancement byte-for-byte.
    for (const [label, filePath, expectedBytes] of [
      ["image-control", controlWrappedBrief, controlBytes],
      ["image-enhance", enhanceWrappedBrief, enhanceInput],
    ]) {
      const rawReceipt = join(dir, `${label}.raw.jsonl`);
      const portableReceipt = join(dir, `${label}.portable.jsonl`);
      let seen = Buffer.alloc(0);
      const code = await run({
        vendor: "codex", operation: "image-generate", mode: "default", model: "gpt-6.3-luna",
        brief: filePath, cwd: dir, inputs: [], timeout: 60, dryRun: false, isGitRepo: false,
      }, {
        configPath: missingConfig,
        env: { SECOND_OPINION_RECEIPT: rawReceipt, SECOND_OPINION_PORTABLE_RECEIPT: portableReceipt },
        stdout: makeMemoryWriter().stream,
        stderr: makeMemoryWriter().stream,
        spawn: makeFakeSpawn(({ stdinBuf }) => {
          seen = stdinBuf;
          return { stdout: "ok\n", exit: 0 };
        }),
      });
      assert.equal(code, 0, label);
      assert.deepEqual(seen, expectedBytes, `${label}: bytes must be untouched`);
      for (const sink of [rawReceipt, portableReceipt]) {
        assert.deepEqual(readJsonLines(sink)[0].imageEnhance, {
          enabled: true,
          applied: false,
          reason: "already-wrapped",
          template: null,
          templateSha256: null,
        });
      }
    }

    // 2) Already-enhanced brief + CLI --aspect-ratio does not add a second enhance wrapper.
    let combinedSeen = "";
    const ctrlAlreadyExit = await run({
      vendor: "codex", operation: "image-generate", mode: "default", model: "gpt-6.3-luna",
      aspectRatio: "1:1", brief: enhanceWrappedBrief, cwd: dir, inputs: [], timeout: 60, dryRun: false, isGitRepo: false,
    }, {
      configPath: missingConfig,
      env: {},
      stdout: makeMemoryWriter().stream,
      stderr: makeMemoryWriter().stream,
      spawn: makeFakeSpawn(({ stdinBuf }) => {
        combinedSeen = stdinBuf.toString("utf8");
        return { stdout: "ok\n", exit: 0 };
      }),
    });
    assert.equal(ctrlAlreadyExit, 0);
    assert.equal((combinedSeen.match(/<second-opinion-image-enhance\b/g) ?? []).length, 1);

    // 3) Sequential count=2 wraps exactly once per iteration and preserves receipt metadata.
    const seqRaw = join(dir, "seq.raw.jsonl");
    const seqPortable = join(dir, "seq.portable.jsonl");
    const seqPrompts = [];
    const seqExit = await run({
      vendor: "codex", operation: "image-generate", mode: "default", model: "gpt-6.3-luna",
      count: 2, brief: plainBrief, cwd: dir, inputs: [], timeout: 60, dryRun: false, isGitRepo: false,
    }, {
      configPath: missingConfig,
      env: { SECOND_OPINION_RECEIPT: seqRaw, SECOND_OPINION_PORTABLE_RECEIPT: seqPortable },
      stdout: makeMemoryWriter().stream,
      stderr: makeMemoryWriter().stream,
      spawn: makeFakeSpawn(({ stdinBuf }) => {
        seqPrompts.push(stdinBuf);
        return { stdout: "ok\n", exit: 0 };
      }),
    });
    assert.equal(seqExit, 0);
    assert.equal(seqPrompts.length, 2);
    for (const buf of seqPrompts) {
      const text = buf.toString("utf8");
      assert.equal((text.match(/<second-opinion-image-enhance\b/g) ?? []).length, 1);
      assert.equal((text.match(/<user-brief>/g) ?? []).length, 1);
      assert.deepEqual(extractUserBriefBytes(buf), plainBytes);
    }
    const expectedSha = loadImageCraftTemplate().sha256;
    for (const sink of [seqRaw, seqPortable]) {
      const [row] = readJsonLines(sink);
      assert.equal(row.promptBytes, seqPrompts[0].byteLength + seqPrompts[1].byteLength);
      assert.deepEqual(row.imageEnhance, {
        enabled: true,
        applied: true,
        reason: "default",
        template: `image-craft@${expectedSha.slice(0, 12)}`,
        templateSha256: expectedSha,
      });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("non-image-generate ops stay byte-unchanged without imageEnhance and reject --no-image-enhance / non-boolean exit 2", async () => {
  const dir = mkdtempSync(join(tmpdir(), "second-opinion-h2-nonimg-"));
  const catPath = emptyCatalogPath(dir);
  const briefPath = join(dir, "brief.txt");
  const imgInput = join(dir, "in.png");
  const rawBytes = Buffer.from("Inspect this input strictly as written.\n", "utf8");
  writeFileSync(briefPath, rawBytes);
  writeFileSync(imgInput, buildMinimalPng(32, 32));

  try {
    for (const op of ["text", "image-analyze", "media-analyze"]) {
      const rawReceipt = join(dir, `${op}.raw.jsonl`);
      const portableReceipt = join(dir, `${op}.portable.jsonl`);
      const inputs = op === "text" ? [] : [imgInput];
      let seen = Buffer.alloc(0);
      const code = await run({
        vendor: "codex", operation: op, mode: "default", model: "gpt-6.3-sol",
        brief: briefPath, cwd: dir, inputs, timeout: 60, dryRun: false, isGitRepo: false,
      }, {
        configPath: join(dir, "missing.json"),
        env: { SECOND_OPINION_RECEIPT: rawReceipt, SECOND_OPINION_PORTABLE_RECEIPT: portableReceipt },
        stdout: makeMemoryWriter().stream,
        stderr: makeMemoryWriter().stream,
        spawn: makeFakeSpawn(({ stdinBuf }) => {
          seen = stdinBuf;
          return { stdout: "OK\n", exit: 0 };
        }),
      });
      assert.equal(code, 0, op);
      assert.deepEqual(seen, rawBytes, `${op}: input bytes must remain unchanged`);
      for (const sink of [rawReceipt, portableReceipt]) {
        const [row] = readJsonLines(sink);
        assert.equal(Object.hasOwn(row, "imageEnhance"), false, `${op}: receipt must omit imageEnhance`);
      }

      // CLI --no-image-enhance rejected before spawn.
      let spawns = 0;
      const errBuf = makeMemoryWriter();
      const cliArgs = ["--vendor", "codex", "--operation", op, "--brief", briefPath, "--no-image-enhance", ...(op === "text" ? [] : ["--input", imgInput])];
      const badCli = await executeCli(cliArgs, {
        cwd: dir,
        cachePath: catPath,
        modelCatalogs: EMPTY_MODEL_CATALOGS,
        launchCatalogRefresh: () => {},
        env: {},
        stdout: makeMemoryWriter().stream,
        stderr: errBuf.stream,
        spawn: () => { spawns += 1; throw new Error("must not spawn"); },
      });
      assert.equal(badCli, 2, op);
      assert.equal(spawns, 0, op);
      assert.match(errBuf.value(), /--no-image-enhance requires --operation image-generate/);

      // Direct run() imageEnhance: false rejected before spawn.
      const runErr = makeMemoryWriter();
      const badRun = await run({
        vendor: "codex", operation: op, mode: "default", model: "gpt-6.3-sol",
        imageEnhance: false, brief: briefPath, cwd: dir, inputs, timeout: 60, dryRun: false, isGitRepo: false,
      }, {
        env: {},
        stdout: makeMemoryWriter().stream,
        stderr: runErr.stream,
        spawn: () => { spawns += 1; throw new Error("must not spawn"); },
      });
      assert.equal(badRun, 2, op);
      assert.equal(spawns, 0, op);
      assert.match(runErr.value(), /--no-image-enhance requires --operation image-generate/);
    }

    // Non-boolean imageEnhance rejected before spawn.
    for (const badVal of ["false", 0, null, {}]) {
      let spawns = 0;
      const runErr = makeMemoryWriter();
      const badRun = await run({
        vendor: "codex", operation: "image-generate", mode: "default", model: "gpt-6.3-luna",
        imageEnhance: badVal, brief: briefPath, cwd: dir, inputs: [], timeout: 60, dryRun: false, isGitRepo: false,
      }, {
        env: {},
        stdout: makeMemoryWriter().stream,
        stderr: runErr.stream,
        spawn: () => { spawns += 1; throw new Error("must not spawn"); },
      });
      assert.equal(badRun, 2);
      assert.equal(spawns, 0);
      assert.match(runErr.value(), /imageEnhance must be a boolean/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("missing or empty template fails closed with exit 3 when enabled and skips read when disabled", async () => {
  const dir = mkdtempSync(join(tmpdir(), "second-opinion-h2-template-err-"));
  const briefPath = join(dir, "brief.txt");
  const missingTemplate = join(dir, "does-not-exist.md");
  const emptyTemplate = join(dir, "empty.md");
  writeFileSync(briefPath, "draw a pine tree", "utf8");
  writeFileSync(emptyTemplate, "   \n\n", "utf8");

  try {
    for (const [label, templatePath, dryRun] of [
      ["missing-live", missingTemplate, false],
      ["missing-dry", missingTemplate, true],
      ["empty-live", emptyTemplate, false],
    ]) {
      const rawReceipt = join(dir, `${label}.raw.jsonl`);
      const portableReceipt = join(dir, `${label}.portable.jsonl`);
      let spawns = 0;
      const stderr = makeMemoryWriter();
      const code = await run({
        vendor: "codex", operation: "image-generate", mode: "default", model: "gpt-6.3-luna",
        brief: briefPath, cwd: dir, inputs: [], timeout: 60, dryRun, isGitRepo: false,
      }, {
        configPath: join(dir, "missing-cfg.json"),
        imageEnhanceTemplatePath: templatePath,
        env: { SECOND_OPINION_RECEIPT: rawReceipt, SECOND_OPINION_PORTABLE_RECEIPT: portableReceipt },
        stdout: makeMemoryWriter().stream,
        stderr: stderr.stream,
        spawn: () => { spawns += 1; throw new Error("must not spawn"); },
      });
      assert.equal(code, 3, label);
      assert.equal(spawns, 0, label);
      assert.match(stderr.value(), /image enhancement template/i, label);
      for (const sink of [rawReceipt, portableReceipt]) {
        const [row] = readJsonLines(sink);
        assert.equal(row.exit, 3, label);
        assert.equal(row.invoked, false, label);
        assert.deepEqual(row.imageEnhance, {
          enabled: true,
          applied: false,
          reason: "default",
          template: null,
          templateSha256: null,
        });
      }
    }

    // When disabled via --no-image-enhance, missing template does not fail.
    const offExit = await run({
      vendor: "codex", operation: "image-generate", mode: "default", model: "gpt-6.3-luna",
      imageEnhance: false, brief: briefPath, cwd: dir, inputs: [], timeout: 60, dryRun: false, isGitRepo: false,
    }, {
      configPath: join(dir, "missing-cfg.json"),
      imageEnhanceTemplatePath: missingTemplate,
      env: {},
      stdout: makeMemoryWriter().stream,
      stderr: makeMemoryWriter().stream,
      spawn: makeFakeSpawn(() => ({ stdout: "ok\n", exit: 0 })),
    });
    assert.equal(offExit, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("direct run() receipt path conflicts return exit 2 without appending when imageEnhance validation fails", async () => {
  const dir = mkdtempSync(join(tmpdir(), "second-opinion-h2-conflict-"));
  const briefPath = join(dir, "brief.txt");
  const originalBrief = Buffer.from("Keep this brief byte-for-byte intact.\n", "utf8");
  writeFileSync(briefPath, originalBrief);

  try {
    const cases = [
      {
        label: "portable-non-boolean",
        opts: { operation: "image-generate", imageEnhance: "false" },
        env: { SECOND_OPINION_PORTABLE_RECEIPT: briefPath },
      },
      {
        label: "portable-non-image-op",
        opts: { operation: "text", imageEnhance: false },
        env: { SECOND_OPINION_PORTABLE_RECEIPT: briefPath },
      },
      {
        label: "raw-non-boolean",
        opts: { operation: "image-generate", imageEnhance: "false" },
        env: { SECOND_OPINION_RECEIPT: briefPath },
      },
      {
        label: "raw-non-image-op",
        opts: { operation: "text", imageEnhance: false },
        env: { SECOND_OPINION_RECEIPT: briefPath },
      },
    ];
    for (const tc of cases) {
      let spawns = 0;
      const stderr = makeMemoryWriter();
      const code = await run({
        vendor: "codex",
        mode: "default",
        model: "gpt-6.3-luna",
        brief: briefPath,
        cwd: dir,
        inputs: [],
        timeout: 60,
        dryRun: false,
        isGitRepo: false,
        ...tc.opts,
      }, {
        configPath: join(dir, "missing.json"),
        env: tc.env,
        stdout: makeMemoryWriter().stream,
        stderr: stderr.stream,
        spawn: () => { spawns += 1; throw new Error("must not spawn"); },
      });
      assert.equal(code, 2, tc.label);
      assert.equal(spawns, 0, tc.label);
      assert.deepEqual(readFileSync(briefPath), originalBrief, `${tc.label}: brief must not be mutated or appended`);
      assert.match(stderr.value(), /SECOND_OPINION_(PORTABLE_)?RECEIPT/, tc.label);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("portable-receipt closed imageEnhance validator keeps schemaVersion 2 and rejects malformed values", () => {
  const sha = "a".repeat(64);
  const validOn = {
    enabled: true,
    applied: true,
    reason: "default",
    template: `image-craft@${sha.slice(0, 12)}`,
    templateSha256: sha,
  };
  const validOff = {
    enabled: false,
    applied: false,
    reason: "cli-flag",
    template: null,
    templateSha256: null,
  };
  const validPreFailureDefault = {
    enabled: true,
    applied: false,
    reason: "default",
    template: null,
    templateSha256: null,
  };
  const validAlreadyWrapped = {
    enabled: true,
    applied: false,
    reason: "already-wrapped",
    template: null,
    templateSha256: null,
  };
  const rowOn = buildPortableReceipt(...basePortableArgs(), validOn);
  assert.equal(rowOn.schemaVersion, 2);
  assert.deepEqual(rowOn.imageEnhance, validOn);
  const rowOff = buildPortableReceipt(...basePortableArgs(), validOff);
  assert.equal(rowOff.schemaVersion, 2);
  assert.deepEqual(rowOff.imageEnhance, validOff);
  assert.deepEqual(buildPortableReceipt(...basePortableArgs(), validPreFailureDefault).imageEnhance, validPreFailureDefault);
  assert.deepEqual(buildPortableReceipt(...basePortableArgs(), validAlreadyWrapped).imageEnhance, validAlreadyWrapped);

  const invalidCases = [
    { ...validOn, extra: "nope" },
    { enabled: true, applied: true, reason: "default", template: validOn.template },
    { ...validOn, enabled: "true" },
    { ...validOn, applied: "true" },
    { ...validOn, reason: "heuristic" },
    { ...validOn, reason: "cli-flag" },
    { ...validOn, reason: "config" },
    { ...validOn, reason: "already-wrapped" },
    { ...validOff, reason: "default" },
    { ...validOff, reason: "already-wrapped" },
    { enabled: true, applied: false, reason: "cli-flag", template: null, templateSha256: null },
    { enabled: true, applied: false, reason: "config", template: null, templateSha256: null },
    { ...validOn, template: "references/image-craft.md" },
    { ...validOn, template: "image-craft@bbbbbbbbbbbb" },
    { ...validOn, templateSha256: "short" },
    { ...validOn, enabled: false },
    { ...validOff, template: validOn.template, templateSha256: sha },
    { ...validOn, template: null },
  ];
  for (const bad of invalidCases) {
    assert.throws(
      () => buildPortableReceipt(...basePortableArgs(), bad),
      (err) => err instanceof PortableReceiptError && err.code === "INVALID_RECORD",
      `must reject invalid imageEnhance: ${JSON.stringify(bad)}`,
    );
  }
});

test("dispatch.mjs --help advertises --no-image-enhance, config imageEnhance, and default-ON contract", () => {
  const rendered = usageText();
  const proc = spawnSync(process.execPath, [DISPATCH_PATH, "--help"], { encoding: "utf8", shell: false, windowsHide: true });
  assert.equal(proc.status, 0);
  assert.equal(proc.stdout.trim(), rendered.trim());
  assert.match(proc.stdout, /  flags      : [^\n]*--no-image-enhance[^\n]*\n/);
  assert.match(proc.stdout, /--no-image-enhance: image-generate only; disables the default image-craft prompt enhancement wrapper; any other operation exits 2/);
  const flat = proc.stdout.replace(/\s+/g, " ");
  assert.match(flat, /Prompt enhancement : wraps the user brief non-destructively inside <user-brief> with references\/image-craft\.md by default/);
  assert.match(flat, /reads the intended feeling from a short brief/);
  assert.match(flat, /camera height\/angle, distance\/framing, composition, light, and background/);
  assert.match(flat, /omits optical terms on non-photo pictures/);
  assert.match(flat, /precedence: CLI options > user brief > guide/);
  assert.match(flat, /adds no unrequested props or people/);
  assert.doesNotMatch(flat, /restrains empty 8K\/UHD buzzwords/);
  assert.match(proc.stdout, /"imageEnhance": false/);
  assert.match(proc.stdout, /already-wrapped/);
  assert.match(proc.stdout, /exit 3/);
});
