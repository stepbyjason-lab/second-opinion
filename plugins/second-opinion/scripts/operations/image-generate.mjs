import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, unlinkSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CliError,
  IMAGE_BACKGROUNDS,
  IMAGE_OUTPUT_EXTENSIONS,
  MAX_IMAGE_COUNT,
  MAX_IMAGE_GENERATE_INPUT_BYTES,
  MIN_IMAGE_COUNT,
  PORTABLE_UNCLASSIFIED_REMEDY,
} from "../core/constants.mjs";
import { assertRegularFile, samePath } from "../core/io-guards.mjs";
import {
  expandImageOutputPaths,
  hasImageGenerateControls,
  originalImageBackupPath,
} from "../adapters/contract.mjs";

const IMAGE_ANSWER_TRUNCATED = "answer exceeds the 1 MiB capture limit; not shown here";

export { expandImageOutputPaths, hasImageGenerateControls, originalImageBackupPath };

export const IMAGE_ENHANCE_TEMPLATE_NAME = "image-craft";
export const IMAGE_ENHANCE_TEMPLATE_PATH = fileURLToPath(
  new URL("../../skills/second-opinion/references/image-craft.md", import.meta.url),
);
export const IMAGE_ENHANCE_MARKER = "<second-opinion-image-enhance";
export const IMAGE_CONTROL_MARKER = "<second-opinion-image-control";

// Precedence: CLI flag (imageEnhance boolean) > config.json (imageEnhance === false) > default ON.
// Missing, corrupt, or non-boolean config values fail open to default ON.
export function resolveImageEnhanceSetting(options, config = {}) {
  if (options?.imageEnhance === false) {
    return { enabled: false, reason: "cli-flag" };
  }
  if (options?.imageEnhance === true) {
    return { enabled: true, reason: "default" };
  }
  if (config?.imageEnhance === false) {
    return { enabled: false, reason: "config" };
  }
  return { enabled: true, reason: "default" };
}

export function loadImageCraftTemplate(templatePath = IMAGE_ENHANCE_TEMPLATE_PATH) {
  let raw;
  try {
    raw = readFileSync(templatePath, "utf8");
  } catch (error) {
    throw new Error(`unable to read image enhancement template (${error?.code ?? "read_failed"})`);
  }
  const text = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (!text.trim()) {
    throw new Error("image enhancement template is empty");
  }
  const sha256 = createHash("sha256").update(text, "utf8").digest("hex");
  return {
    id: `${IMAGE_ENHANCE_TEMPLATE_NAME}@${sha256.slice(0, 12)}`,
    sha256,
    text,
  };
}

export function hasExistingImageWrapper(text) {
  return typeof text === "string" && (
    text.includes(IMAGE_ENHANCE_MARKER)
    || text.includes(IMAGE_CONTROL_MARKER)
  );
}

function buildImageEnhanceHeader(template) {
  const lines = [
    `<second-opinion-image-enhance template="${template.id}" sha256="${template.sha256}">`,
    "Apply the vendor-neutral image craft guide below non-destructively to the user request inside the user-brief block.",
    "Mandatory rules (these take precedence over any conflicting wording in the guide):",
    "1. Preserve intent: keep the subject, composition, requested text, exclusions, and explicit constraints from the user-brief block intact. Do not drop or contradict user wording.",
    "2. CLI option precedence: explicit dispatcher CLI options (aspect ratio, background, reference images, output path, count) in the image-control block take priority over any size or ratio guidance in the guide or brief.",
    "3. Quality descriptors: do not forcibly inject empty resolution buzzwords (such as \"8K\", \"UHD\", or similar), and do not strip or ban quality words already written in the user-brief block.",
    "4. Medium branching: apply camera lens (mm), aperture (f-stop), depth-of-field, and film-stock vocabulary only when the request is photographic. For non-photographic media (illustration, painting, gouache, vector, icon, 3D, diagram), describe viewpoint, framing, distance, lighting mood, and medium texture instead; do not force camera optics or film stocks onto non-photographic subjects. When the medium is ambiguous, preserve the cues in the user-brief block.",
    "5. Period and style register: follow an explicit period-authentic or contemporary reinterpretation cue when present in the user-brief block. When ambiguous, do not over-specify unrequested historical materials or techniques (such as \"sumi ink\", \"silk\", or \"paper grain\") to lock the image into a single era; keep interpretation and material detail internally consistent.",
    "6. Negative constraints: if the target image tool has no separate negative-prompt parameter, state exclusions briefly in plain text inside the generation prompt.",
    "",
    "<image-craft-reference>",
    template.text.endsWith("\n") ? template.text.slice(0, -1) : template.text,
    "</image-craft-reference>",
    "</second-opinion-image-enhance>",
    "",
    "",
  ];
  return Buffer.from(lines.join("\n"), "utf8");
}

// Non-destructive enhancement wrapper for image-generate only.
// Other operations return raw bytes unchanged with no imageEnhance receipt metadata.
export function enhanceImageGeneratePrompt(briefBytes, context = {}) {
  const rawBrief = Buffer.isBuffer(briefBytes) ? briefBytes : Buffer.from(briefBytes);
  const options = context.options;
  if (options?.operation !== "image-generate") return rawBrief;
  const setting = resolveImageEnhanceSetting(options, context.config);
  if (!setting.enabled) {
    return {
      brief: rawBrief,
      header: Buffer.alloc(0),
      rawBrief,
      wrapBrief: false,
      imageEnhance: {
        enabled: false,
        applied: false,
        reason: setting.reason,
        template: null,
        templateSha256: null,
      },
    };
  }
  const rawText = rawBrief.toString("utf8");
  if (hasExistingImageWrapper(rawText)) {
    return {
      brief: rawBrief,
      header: Buffer.alloc(0),
      rawBrief,
      wrapBrief: false,
      imageEnhance: {
        enabled: true,
        applied: false,
        reason: "already-wrapped",
        template: null,
        templateSha256: null,
      },
    };
  }
  const template = loadImageCraftTemplate(context.templatePath);
  const header = buildImageEnhanceHeader(template);
  const brief = Buffer.concat([
    header,
    Buffer.from("<user-brief>\n", "utf8"),
    rawBrief,
    Buffer.from("\n</user-brief>\n", "utf8"),
  ]);
  return {
    brief,
    header,
    rawBrief,
    wrapBrief: true,
    imageEnhance: {
      enabled: true,
      applied: true,
      reason: "default",
      template: template.id,
      templateSha256: template.sha256,
    },
  };
}

enhanceImageGeneratePrompt.resolveSetting = resolveImageEnhanceSetting;

const DEFAULT_IMAGE_INPUT_EXTENSIONS = Object.freeze([".png", ".jpg", ".jpeg", ".webp", ".gif"]);

function runMediaTool(spawnSyncImpl, tool, args, actionLabel, purposeLabel = "image post-processing") {
  const result = spawnSyncImpl(tool, args, {
    shell: false,
    windowsHide: true,
    encoding: "utf8",
    timeout: 120_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result?.error) {
    if (result.error.code === "ENOENT") {
      throw new CliError(`${tool} is required for ${purposeLabel}, but was not found on PATH`);
    }
    throw new CliError(`${actionLabel} failed: ${result.error.message}`);
  }
  if (result?.status !== 0) {
    const detail = String(result?.stderr ?? "").trim().slice(0, 400);
    throw new CliError(`${actionLabel} failed (exit ${result?.status ?? "unknown"})${detail ? `: ${detail}` : ""}`);
  }
  return result;
}

const ASPECT_RATIO_TOLERANCE = 0.005;

export class ImageValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = "ImageValidationError";
  }
}

export function defaultImageGenerateReceipt(options) {
  return {
    aspectRatio: options.aspectRatio ?? null,
    background: options.background ?? null,
    count: options.count ?? 1,
    inputCount: (options.inputs ?? []).length,
    imageOut: options.imageOut ?? null,
    outputs: [],
  };
}

export function parseAspectRatio(ratio) {
  if (ratio === undefined || ratio === null || ratio === "auto") return null;
  const match = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(String(ratio).trim());
  if (!match) return null;
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
  return { label: String(ratio).trim(), width, height, value: width / height };
}

export function inspectImageHeader(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 10) return null;
  if (
    buffer.length >= 26
    && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47
    && buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a
    && buffer.subarray(12, 16).toString("ascii") === "IHDR"
  ) {
    const width = buffer.readUInt32BE(16);
    const height = buffer.readUInt32BE(20);
    const colorType = buffer[25];
    if (width <= 0 || height <= 0) return null;
    let hasAlpha = colorType === 4 || colorType === 6;
    if (!hasAlpha) {
      let offset = 8;
      while (offset + 12 <= buffer.length) {
        const chunkLen = buffer.readUInt32BE(offset);
        const chunkType = buffer.subarray(offset + 4, offset + 8).toString("ascii");
        if (chunkType === "tRNS") { hasAlpha = true; break; }
        if (chunkType === "IDAT" || chunkType === "IEND") break;
        const next = offset + 12 + chunkLen;
        if (!Number.isFinite(next) || next <= offset) break;
        offset = next;
      }
    }
    return { format: "png", width, height, hasAlpha };
  }
  const gifSig = buffer.subarray(0, 6).toString("ascii");
  if ((gifSig === "GIF87a" || gifSig === "GIF89a") && buffer.length >= 10) {
    const width = buffer.readUInt16LE(6);
    const height = buffer.readUInt16LE(8);
    if (width <= 0 || height <= 0) return null;
    return { format: "gif", width, height, hasAlpha: false };
  }
  if (
    buffer.length >= 30
    && buffer.subarray(0, 4).toString("ascii") === "RIFF"
    && buffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    const chunk = buffer.subarray(12, 16).toString("ascii");
    if (chunk === "VP8 " && buffer[23] === 0x9d && buffer[24] === 0x01 && buffer[25] === 0x2a) {
      const width = buffer.readUInt16LE(26) & 0x3fff;
      const height = buffer.readUInt16LE(28) & 0x3fff;
      if (width > 0 && height > 0) return { format: "webp", width, height, hasAlpha: false };
    } else if (chunk === "VP8L" && buffer[20] === 0x2f) {
      const bits = buffer.readUInt32LE(21);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >>> 14) & 0x3fff) + 1;
      const hasAlpha = Boolean((bits >>> 28) & 1);
      if (width > 0 && height > 0) return { format: "webp", width, height, hasAlpha };
    } else if (chunk === "VP8X") {
      const flags = buffer[20];
      const hasAlpha = Boolean(flags & 0x10);
      const width = 1 + buffer.readUIntLE(24, 3);
      const height = 1 + buffer.readUIntLE(27, 3);
      if (width > 0 && height > 0) return { format: "webp", width, height, hasAlpha };
    }
    return null;
  }
  if (buffer[0] === 0xff && buffer[1] === 0xd8) {
    let offset = 2;
    while (offset + 4 <= buffer.length) {
      if (buffer[offset] !== 0xff) { offset += 1; continue; }
      while (offset < buffer.length && buffer[offset] === 0xff) offset += 1;
      if (offset >= buffer.length) break;
      const marker = buffer[offset];
      offset += 1;
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (marker === 0xd9 || marker === 0xda) break;
      if (offset + 2 > buffer.length) break;
      const segLen = buffer.readUInt16BE(offset);
      if (segLen < 2 || offset + segLen > buffer.length) break;
      const isSof = (
        (marker >= 0xc0 && marker <= 0xc3)
        || (marker >= 0xc5 && marker <= 0xc7)
        || (marker >= 0xc9 && marker <= 0xcb)
        || (marker >= 0xcd && marker <= 0xcf)
      );
      if (isSof) {
        if (segLen < 7 || offset + 7 > buffer.length) return null;
        const height = buffer.readUInt16BE(offset + 3);
        const width = buffer.readUInt16BE(offset + 5);
        if (width <= 0 || height <= 0) return null;
        return { format: "jpeg", width, height, hasAlpha: false };
      }
      offset += segLen;
    }
  }
  return null;
}

export function inspectImageFile(filePath) {
  try {
    const info = statSync(filePath);
    if (!info.isFile() || info.size < 10) return null;
    return inspectImageHeader(readFileSync(filePath));
  } catch {
    return null;
  }
}

export function computeCenterCrop(width, height, targetRatio) {
  const currentRatio = width / height;
  let cropW = width;
  let cropH = height;
  if (currentRatio > targetRatio) {
    cropW = Math.max(1, Math.min(width, Math.round(height * targetRatio)));
  } else {
    cropH = Math.max(1, Math.min(height, Math.round(width / targetRatio)));
  }
  const x = Math.max(0, Math.floor((width - cropW) / 2));
  const y = Math.max(0, Math.floor((height - cropH) / 2));
  return { cropW, cropH, x, y };
}

export function validateImageGenerateOptions(options, context = {}) {
  const registry = context.registry ?? null;
  const vendor = registry ? registry.normalize(options.vendor) : options.vendor;
  const adapter = context.adapter ?? registry?.get?.(vendor) ?? null;
  if (options.operation !== "image-generate") {
    const misplaced = [
      options.aspectRatio !== undefined ? "--aspect-ratio" : null,
      options.background !== undefined ? "--background" : null,
      options.imageOut !== undefined ? "--image-out" : null,
      options.count !== undefined ? "--count" : null,
    ].filter(Boolean);
    if (misplaced.length > 0) {
      throw new CliError(`${misplaced.join(", ")} require${misplaced.length === 1 ? "s" : ""} --operation image-generate (current: ${options.operation})`);
    }
    return;
  }
  const imageAdapters = registry
    ? registry.list().filter((item) => item.imageGenerate)
    : (adapter?.imageGenerate ? [adapter] : []);
  const spec = adapter?.imageGenerate ?? null;
  if (!spec) {
    const supportedNames = imageAdapters.map((item) => item.name);
    throw new CliError(`${vendor} does not support --operation image-generate (supported vendors: ${supportedNames.join(", ")})`);
  }
  if (options.aspectRatio !== undefined) {
    const allowedRatios = spec.aspectRatios ?? [];
    if (!allowedRatios.includes(options.aspectRatio)) {
      throw new CliError(`invalid --aspect-ratio: ${options.aspectRatio} (${vendor} accepts ${allowedRatios.join(", ")})`);
    }
  }
  if (options.background !== undefined) {
    const allowedBackgrounds = spec.allowedBackgrounds ?? IMAGE_BACKGROUNDS;
    if (!spec.supportsBackground) {
      const bgAdapters = imageAdapters.filter((item) => item.imageGenerate.supportsBackground);
      const bgNames = bgAdapters.map((item) => item.name);
      const bgValues = [...new Set(bgAdapters.flatMap((item) => item.imageGenerate.allowedBackgrounds ?? IMAGE_BACKGROUNDS))];
      const ownerLabel = bgNames.join(", ") || "supported vendors";
      const valuesLabel = (bgValues.length > 0 ? bgValues : IMAGE_BACKGROUNDS).join(", ");
      throw new CliError(`--background is supported only for ${ownerLabel} (${ownerLabel} accepts ${valuesLabel}; ${vendor} image-generate accepts --aspect-ratio, --input, --image-out, --count)`);
    }
    if (!allowedBackgrounds.includes(options.background)) {
      throw new CliError(`invalid --background: ${options.background} (${vendor} accepts ${allowedBackgrounds.join(", ")})`);
    }
  }
  if (options.count !== undefined) {
    if (!Number.isInteger(options.count) || options.count < MIN_IMAGE_COUNT || options.count > MAX_IMAGE_COUNT) {
      throw new CliError(`--count must be an integer from ${MIN_IMAGE_COUNT} to ${MAX_IMAGE_COUNT}`);
    }
  }
  if (options.imageOut !== undefined) {
    const outExt = extname(String(options.imageOut)).toLowerCase();
    if (!IMAGE_OUTPUT_EXTENSIONS.includes(outExt)) {
      throw new CliError(`unsupported --image-out extension ${outExt || "<none>"} (accepted: ${IMAGE_OUTPUT_EXTENSIONS.join(", ")})`);
    }
    if (options.background === "transparent" && (outExt === ".jpg" || outExt === ".jpeg")) {
      throw new CliError(`--background transparent cannot be saved to JPEG (--image-out ${basename(options.imageOut)}); use .png or .webp`);
    }
  }
  const inputs = options.inputs ?? [];
  if (inputs.length > 0) {
    const maxInputs = spec.maxInputs ?? 3;
    if (inputs.length > maxInputs) {
      throw new CliError(`${vendor} --operation image-generate accepts at most ${maxInputs} --input reference images (got ${inputs.length})`);
    }
    const inputExtensions = spec.inputExtensions ?? DEFAULT_IMAGE_INPUT_EXTENSIONS;
    const inputHeaders = [];
    for (const input of inputs) {
      assertRegularFile(input, "input");
      const ext = extname(input).toLowerCase();
      if (!inputExtensions.includes(ext)) {
        throw new CliError(`unsupported image-generate --input extension ${ext || "<none>"} for ${basename(input)} (accepted: ${inputExtensions.join(", ")})`);
      }
      const size = statSync(input).size;
      if (size <= 0) throw new CliError(`image-generate --input must not be empty: ${basename(input)}`);
      if (size > MAX_IMAGE_GENERATE_INPUT_BYTES) {
        throw new CliError(`image-generate --input exceeds 50MB limit: ${basename(input)}`);
      }
      const header = inspectImageFile(input);
      if (!header) {
        throw new CliError(`image-generate --input must be a valid PNG, JPEG, GIF, or WebP image: ${basename(input)}`);
      }
      inputHeaders.push(header);
    }
    spec.validateOptions?.({
      options: { ...options, vendor },
      inputHeaders,
      parseAspectRatio,
      adapter,
      registry,
      deps: context.deps,
    });
  } else {
    spec.validateOptions?.({
      options: { ...options, vendor },
      inputHeaders: [],
      parseAspectRatio,
      adapter,
      registry,
      deps: context.deps,
    });
  }
}

function pathLookupKey(filePath) {
  const resolved = resolve(filePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

// Snapshot target files before spawn (mtimeMs, size, sha256) to reject stale pre-existing outputs.
export function snapshotImageTargetState(targetPaths) {
  const map = new Map();
  for (const filePath of targetPaths) {
    const resolved = resolve(filePath);
    const key = pathLookupKey(resolved);
    try {
      const info = statSync(resolved);
      if (info.isFile()) {
        const sha256 = createHash("sha256").update(readFileSync(resolved)).digest("hex");
        map.set(key, { exists: true, mtimeMs: info.mtimeMs, size: info.size, sha256 });
        continue;
      }
    } catch { /* absent or non-regular before call */ }
    map.set(key, { exists: false, mtimeMs: 0, size: 0, sha256: null });
  }
  return map;
}

export function isStalePreExistingImageTarget(filePath, preSnapshots) {
  if (!existsSync(filePath) || !preSnapshots) return false;
  const resolved = resolve(filePath);
  const pre = preSnapshots.get(pathLookupKey(resolved));
  if (!pre?.exists) return false;
  try {
    const info = statSync(resolved);
    if (!info.isFile()) return true;
    if (info.mtimeMs > pre.mtimeMs) return false;
    if (info.size !== pre.size) return false;
    const sha256 = createHash("sha256").update(readFileSync(resolved)).digest("hex");
    return sha256 === pre.sha256;
  } catch {
    return true;
  }
}

const IMAGE_ARTIFACT_NONCE_PATTERN = /generated_output_\d+_[0-9a-f]{8}/i;

export function recoverSavedImagePathsFromOutput(text, options, startedAt, excludedPaths = []) {
  if (typeof text !== "string" || !text.trim()) return [];
  const excludedSet = new Set([
    ...(options.inputs ?? []),
    ...(options.excludeRecoveredPaths ?? []),
    ...excludedPaths,
  ].map((f) => pathLookupKey(f)));
  const ownName = typeof options?.imageArtifactName === "string" && options.imageArtifactName.length > 0
    ? options.imageArtifactName.toLowerCase()
    : null;
  const candidates = [];
  const pattern = /(?:[A-Za-z]:[\\/][^\s"'`<>|*?]+|\/[^\s"'`<>|*?]+|[A-Za-z0-9_./\\-][^\s"'`<>|*?:]*)\.(?:png|jpe?g|webp)/gi;
  let match;
  while ((match = pattern.exec(text)) !== null) {
    const rawCandidate = match[0].replace(/[.,;:)\]]+$/, "");
    const resolved = isAbsolute(rawCandidate) ? resolve(rawCandidate) : resolve(options.cwd, rawCandidate);
    const key = pathLookupKey(resolved);
    if (excludedSet.has(key)) continue;
    if (candidates.some((c) => samePath(c, resolved))) continue;
    if (ownName) {
      const base = basename(resolved).toLowerCase();
      // Skip unique-named outputs belonging to another call to avoid cross-call recovery.
      if (!base.includes(ownName) && IMAGE_ARTIFACT_NONCE_PATTERN.test(base)) continue;
    }
    try {
      const info = statSync(resolved);
      if (info.isFile() && info.size >= 10 && info.mtimeMs >= startedAt - 50) {
        candidates.push(resolved);
      }
    } catch { /* ignore non-existent path tokens */ }
  }
  if (ownName) {
    const ownMatches = candidates.filter((candidate) => basename(candidate).toLowerCase().includes(ownName));
    if (ownMatches.length > 0) return ownMatches;
  }
  return candidates;
}

function expectedFormatForExtension(ext) {
  if (ext === ".jpg" || ext === ".jpeg") return "jpeg";
  if (ext === ".webp") return "webp";
  if (ext === ".gif") return "gif";
  return "png";
}

function processSingleGeneratedImage(filePath, options, spawnSyncImpl) {
  const origHeader = inspectImageFile(filePath);
  if (!origHeader) {
    throw new ImageValidationError(`generated image is empty or unreadable header: ${filePath}`);
  }
  const targetRatio = options.aspectRatio ? parseAspectRatio(options.aspectRatio) : null;
  const origRatio = origHeader.width / origHeader.height;
  const ratioDiff = targetRatio ? Math.abs(origRatio - targetRatio.value) / targetRatio.value : 0;
  const needsCrop = Boolean(targetRatio && ratioDiff > ASPECT_RATIO_TOLERANCE);
  const ext = extname(filePath).toLowerCase();
  const expectedFormat = expectedFormatForExtension(ext);
  const needsFormatConvert = Boolean(ext && origHeader.format !== expectedFormat);

  let backupPath = null;
  if (needsCrop) {
    backupPath = originalImageBackupPath(filePath);
    copyFileSync(filePath, backupPath);
    const { cropW, cropH, x, y } = computeCenterCrop(origHeader.width, origHeader.height, targetRatio.value);
    const tmpPath = join(dirname(filePath), `.tmp-crop-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}${ext || ".png"}`);
    try {
      const ffArgs = ["-hide_banner", "-nostdin", "-y", "-i", backupPath, "-vf", `crop=${cropW}:${cropH}:${x}:${y}`, "-frames:v", "1"];
      if (expectedFormat === "jpeg") ffArgs.push("-q:v", "2");
      else if (expectedFormat === "png" && (origHeader.hasAlpha || options.background === "transparent")) ffArgs.push("-pix_fmt", "rgba");
      else if (expectedFormat === "webp") ffArgs.push("-lossless", "1");
      ffArgs.push(tmpPath);
      runMediaTool(spawnSyncImpl, "ffmpeg", ffArgs, `center-cropping ${basename(filePath)} to ${options.aspectRatio}`, "image post-processing");
      renameSync(tmpPath, filePath);
    } finally {
      try { if (existsSync(tmpPath)) unlinkSync(tmpPath); } catch { /* ignore */ }
    }
  } else if (needsFormatConvert) {
    const tmpPath = join(dirname(filePath), `.tmp-conv-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}${ext}`);
    try {
      const ffArgs = ["-hide_banner", "-nostdin", "-y", "-i", filePath, "-frames:v", "1"];
      if (expectedFormat === "jpeg") ffArgs.push("-q:v", "2");
      else if (expectedFormat === "png" && (origHeader.hasAlpha || options.background === "transparent")) ffArgs.push("-pix_fmt", "rgba");
      else if (expectedFormat === "webp") ffArgs.push("-lossless", "1");
      ffArgs.push(tmpPath);
      runMediaTool(spawnSyncImpl, "ffmpeg", ffArgs, `converting ${basename(filePath)} to ${expectedFormat}`, "image post-processing");
      renameSync(tmpPath, filePath);
    } finally {
      try { if (existsSync(tmpPath)) unlinkSync(tmpPath); } catch { /* ignore */ }
    }
  }

  const finalHeader = inspectImageFile(filePath);
  if (!finalHeader) {
    throw new ImageValidationError(`final image failed binary header verification: ${filePath}`);
  }
  if (targetRatio) {
    const finalDiff = Math.abs((finalHeader.width / finalHeader.height) - targetRatio.value) / targetRatio.value;
    const pixelFloor = 2 / Math.max(1, Math.min(finalHeader.width, finalHeader.height));
    if (finalDiff > Math.max(ASPECT_RATIO_TOLERANCE, pixelFloor)) {
      throw new ImageValidationError(`final image ${finalHeader.width}x${finalHeader.height} does not match requested --aspect-ratio ${options.aspectRatio}`);
    }
  }
  if (options.background === "transparent" && !finalHeader.hasAlpha) {
    throw new ImageValidationError(`--background transparent output lacks an alpha channel: ${filePath}`);
  }
  return {
    path: filePath,
    format: finalHeader.format,
    width: finalHeader.width,
    height: finalHeader.height,
    hasAlpha: finalHeader.hasAlpha,
    cropped: needsCrop,
    originalPath: needsCrop ? backupPath : null,
    ...(needsCrop ? { originalWidth: origHeader.width, originalHeight: origHeader.height } : {}),
  };
}

export function finalizeImageGenerateOutputs(options, { stdoutText, jsonEnvelopeBuf, authorText, startedAt, spawnSyncImpl, preExistingTargets = null, adapter = null }) {
  const spec = adapter?.imageGenerate ?? null;
  const count = spec?.countStrategy === "parallel-single-run" ? (options.count ?? 1) : 1;
  // Prefer the caller's validated envelope text so UTF-16 BOM envelopes are never reparsed as UTF-8.
  const extracted = typeof authorText === "string"
    ? authorText
    : (spec?.extractOutputText ? spec.extractOutputText({ envelopeBuf: jsonEnvelopeBuf, stdoutText }) : undefined);
  const textToScan = typeof extracted === "string" ? extracted : (stdoutText ?? "");
  // Attach the vendor answer only when no image was produced; refusal or quota details live there.
  const missingImage = (message) => Object.assign(new ImageValidationError(message), { vendorAnswer: textToScan });
  let targetPaths;
  if (options.imageOut) {
    targetPaths = expandImageOutputPaths(options.imageOut, count);
    const isUnfulfilled = (target) => !existsSync(target) || isStalePreExistingImageTarget(target, preExistingTargets);
    const unfulfilledTargets = targetPaths.filter(isUnfulfilled);
    if (unfulfilledTargets.length > 0) {
      // If the vendor wrote into a session directory and printed the path without copying,
      // recover fresh outputs while excluding target paths and .original backups.
      const excludedForRecovery = [
        ...targetPaths,
        ...targetPaths.map((target) => originalImageBackupPath(target)),
      ];
      const recovered = recoverSavedImagePathsFromOutput(textToScan, options, startedAt, excludedForRecovery);
      if (recovered.length >= unfulfilledTargets.length) {
        for (let idx = 0; idx < unfulfilledTargets.length; idx += 1) {
          mkdirSync(dirname(unfulfilledTargets[idx]), { recursive: true });
          copyFileSync(recovered[idx], unfulfilledTargets[idx]);
        }
      }
    }
  } else {
    targetPaths = recoverSavedImagePathsFromOutput(textToScan, options, startedAt);
    if (spec?.requiresCountMatch && targetPaths.length < count) {
      throw missingImage(`expected ${count} generated image${count === 1 ? "" : "s"} for --count ${count}, found ${targetPaths.length}`);
    }
  }
  const outputs = [];
  for (const filePath of targetPaths) {
    try {
      if (options.imageOut && isStalePreExistingImageTarget(filePath, preExistingTargets)) {
        throw missingImage(`expected generated image was not updated (pre-existing stale file): ${filePath}`);
      }
      if (!existsSync(filePath)) {
        throw missingImage(`expected generated image was not created: ${filePath}`);
      }
      outputs.push(processSingleGeneratedImage(filePath, options, spawnSyncImpl));
    } catch (error) {
      error.partialOutputs = outputs;
      throw error;
    }
  }
  return {
    aspectRatio: options.aspectRatio ?? null,
    background: options.background ?? null,
    count: options.count ?? 1,
    inputCount: (options.inputs ?? []).length,
    imageOut: options.imageOut ?? null,
    outputs,
  };
}

function memoryWriterForSeq() {
  return { write() {} };
}

export async function runImageGenerateSequence(options, deps, runSingleIteration, context) {
  const {
    startedAt,
    parentStdout,
    parentStderr,
    expectedOutputTokens = [],
    env,
    receiptWriters,
    internalReceipt,
    resolvedReceiptSinks,
    registry,
    writeDispatchReceipts,
    createOutputMarkerCheck,
  } = context;
  let outputCheckStatus = context.outputCheckStatus ?? (expectedOutputTokens.length ? "not-evaluated" : "not-requested");
  const total = options.count;
  const targets = options.imageOut ? expandImageOutputPaths(options.imageOut, total) : Array(total).fill(undefined);
  const seqTempRoot = mkdtempSync(join(resolve(deps.baseTmpDir ?? tmpdir()), "second-opinion-img-seq-"));
  const normalizedTempRoot = seqTempRoot.replace(/\\/g, "/").toLowerCase();
  const referencesSeqTemp = (text) => typeof text === "string" && (
    text.includes(seqTempRoot)
    || text.replace(/\\/g, "/").toLowerCase().includes(normalizedTempRoot)
  );
  const outerFallbackRemedy = options.err
    ? `Inspect --err (${options.err}); no diagnosis was inferred.`
    : "No --err file was specified; inspect process stderr; no diagnosis was inferred.";
  const sharedDeadlineMs = options.timeoutDeadlineMs ?? (startedAt + (options.timeout * 1000));
  const collectedOutputs = [];
  const stdoutParts = [];
  let executedAttempts = 0;
  let totalPromptBytes = 0;
  let lastImageEnhanceMeta = null;
  let seqFailure = null;
  let finalExit = 0;
  try {
    if (options.out) { mkdirSync(dirname(options.out), { recursive: true }); writeFileSync(options.out, ""); }
    if (options.err) { mkdirSync(dirname(options.err), { recursive: true }); writeFileSync(options.err, ""); }
    for (let idx = 0; idx < total; idx += 1) {
      const iterOut = join(seqTempRoot, `iter-${idx + 1}.out`);
      const iterErr = join(seqTempRoot, `iter-${idx + 1}.err`);
      let iterRecord = null;
      const iterCode = await runSingleIteration({
        ...options,
        _sequentialIteration: true,
        composedBrief: undefined,
        imageArtifactName: undefined,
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
      if (iterRecord?.resolvedOpts?.imageEnhanceMeta) {
        lastImageEnhanceMeta = iterRecord.resolvedOpts.imageEnhanceMeta;
      }
      if (iterCode !== 0) {
        const iterOpts = iterRecord?.resolvedOpts;
        const iterClass = typeof iterOpts?.failureClass === "string" ? iterOpts.failureClass : "unclassified";
        const iterActor = typeof iterOpts?.failureActor === "string" ? iterOpts.failureActor : "caller";
        const iterRemedy = typeof iterOpts?.remedy === "string" ? iterOpts.remedy : null;
        const iterPortableRemedy = typeof iterOpts?.portableRemedy === "string" ? iterOpts.portableRemedy : null;
        // Replace unclassified remedies or paths inside the ephemeral sequence temp dir with the caller --err pointer.
        const isUnclassified = iterClass === "unclassified";
        const needsOuterRemedy = isUnclassified || !iterRemedy || referencesSeqTemp(iterRemedy);
        const needsPortableFallback = isUnclassified || referencesSeqTemp(iterPortableRemedy) || (!iterPortableRemedy && needsOuterRemedy);
        seqFailure = {
          failureClass: iterClass,
          failureActor: iterActor,
          remedy: needsOuterRemedy ? outerFallbackRemedy : iterRemedy,
          portableRemedy: needsPortableFallback ? PORTABLE_UNCLASSIFIED_REMEDY : (iterPortableRemedy ?? iterRemedy),
        };
        finalExit = iterCode;
        break;
      }
    }
  } finally {
    try { rmSync(seqTempRoot, { recursive: true, force: true }); } catch { /* best effort */ }
  }
  if (expectedOutputTokens.length > 0) {
    // End each iteration's line so adjacent iteration outputs never merge across the boundary.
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
        const missingRemedy = `Expected output token(s) missing: ${missing.join(", ")}; verify the vendor response in --out before deciding to re-call.`;
        seqFailure = {
          failureClass: "invalid-response",
          failureActor: "vendor",
          remedy: missingRemedy,
          portableRemedy: missingRemedy,
        };
        finalExit = 4;
      }
    }
  }
  const anyInvoked = executedAttempts > 0;
  const resolvedImageEnhanceMeta = lastImageEnhanceMeta ?? options.imageEnhanceMeta ?? null;
  const seqOptions = {
    ...options,
    promptBytes: anyInvoked ? totalPromptBytes : 0,
    cliAttempts: anyInvoked ? executedAttempts : 0,
    cliAttemptWaitsMs: Array(anyInvoked ? executedAttempts : 0).fill(0),
    cliSuccessfulAttempt: anyInvoked && finalExit === 0 ? executedAttempts : null,
    ...(seqFailure ?? {}),
    ...(resolvedImageEnhanceMeta ? { imageEnhanceMeta: resolvedImageEnhanceMeta } : {}),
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

export const IMAGE_GENERATE_OPERATION = Object.freeze({
  name: "image-generate",
  isAnalyze: false,
  allowsInputs: true,
  allowsImageFlags: true,
  capturesStdout: true,
  allowsMode(mode) {
    return mode === "default";
  },
  hasControls(options) {
    return hasImageGenerateControls(options);
  },
  defaultReceipt(options) {
    return defaultImageGenerateReceipt(options);
  },
  prepareOutputDirs(options) {
    if (options.imageOut && !options.dryRun) {
      mkdirSync(dirname(options.imageOut), { recursive: true });
    }
  },
  prepareRunState(options, targetCount = 1) {
    return options.imageOut
      ? snapshotImageTargetState(expandImageOutputPaths(options.imageOut, targetCount))
      : null;
  },
  runSequence: runImageGenerateSequence,
  finalizeOutputs(options, context, runState) {
    const {
      code,
      stdoutText,
      opStdoutTruncated = false,
      jsonEnvelopeBuf,
      vendorObservation = null,
      env = process.env,
      answerExcerpt,
      startedAt,
      spawnSyncImpl,
      adapter,
      parentStderr,
    } = context;
    if (code === 0) {
      const authorText = jsonEnvelopeBuf !== null && vendorObservation?.valid && typeof vendorObservation.authorText === "string"
        ? vendorObservation.authorText
        : undefined;
      try {
        options.imageGenerate = finalizeImageGenerateOutputs(options, {
          stdoutText,
          jsonEnvelopeBuf,
          authorText,
          startedAt,
          spawnSyncImpl,
          preExistingTargets: runState ?? null,
          adapter,
        });
        return 0;
      } catch (error) {
        options.imageGenerate = {
          ...defaultImageGenerateReceipt(options),
          outputs: Array.isArray(error?.partialOutputs) ? error.partialOutputs : [],
        };
        parentStderr.write(`dispatch image validation failed: ${error.message ?? "image output verification failed"}\n`);
        // Never excerpt stdout truncated at the 1 MiB cap; validated envelope text is outside that cap.
        const answer = opStdoutTruncated && error?.vendorAnswer === stdoutText
          ? IMAGE_ANSWER_TRUNCATED
          : answerExcerpt(error?.vendorAnswer, env);
        if (answer) {
          parentStderr.write(`dispatch image answer (${options.vendor}, no image; full text in --out or stdout): ${answer}\n`);
        }
        return 4;
      }
    }
    options.imageGenerate ??= defaultImageGenerateReceipt(options);
    return code;
  },
  validateOptions(options, context) {
    validateImageGenerateOptions(options, context);
  },
});
