import { copyFileSync, existsSync, mkdirSync, openSync, readSync, readdirSync, renameSync, rmSync, statSync, closeSync, unlinkSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, dirname, extname, isAbsolute, join, parse as parsePath, resolve } from "node:path";
import {
  CliError,
  IMAGE_BACKGROUNDS,
  IMAGE_OUTPUT_EXTENSIONS,
  MAX_IMAGE_COUNT,
  MAX_IMAGE_GENERATE_INPUT_BYTES,
  MIN_IMAGE_COUNT,
} from "../core/constants.mjs";
import { assertRegularFile, samePath } from "../core/io-guards.mjs";

export const IMAGE_GENERATE_VENDORS = Object.freeze(["codex", "agy", "grok"]);
export const VENDOR_IMAGE_ASPECT_RATIOS = Object.freeze({
  agy: Object.freeze(["1:1", "2:3", "3:2", "3:4", "4:3", "9:16", "16:9"]),
  grok: Object.freeze(["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3", "2:1", "1:2", "19.5:9", "9:19.5", "20:9", "9:20", "auto"]),
  codex: Object.freeze(["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3", "auto"]),
});
export const VENDOR_IMAGE_MAX_INPUTS = Object.freeze({ codex: 5, grok: 3, agy: 3 });
const CODEX_IMAGE_EXTENSIONS = Object.freeze([".png", ".jpg", ".jpeg", ".webp", ".gif"]);

// 이미지 생성 전용 CLI 옵션이 하나라도 지정되었는지 판별한다.
// 아무 옵션도 없으면 제어 블록을 붙이지 않는다.
export function hasImageGenerateControls(options) {
  return options?.operation === "image-generate" && Boolean(
    (options.inputs?.length ?? 0) > 0
    || options.aspectRatio !== undefined
    || options.background !== undefined
    || options.imageOut !== undefined
    || options.count !== undefined,
  );
}

// --image-out과 --count(1..4)에 대응하는 최종 이미지 저장 경로 배열을 계산한다.
export function expandImageOutputPaths(imageOut, count = 1) {
  const resolved = resolve(imageOut);
  const total = count ?? 1;
  if (total <= 1) return [resolved];
  const parsed = parsePath(resolved);
  return Array.from({ length: total }, (_, index) => resolve(parsed.dir, `${parsed.name}-${index + 1}${parsed.ext}`));
}

// 가운데 자르기(center crop) 전 원본 이미지를 옆에 보존할 파일 경로(<stem>.original<ext>)를 반환한다.
export function originalImageBackupPath(targetPath) {
  const parsed = parsePath(resolve(targetPath));
  return resolve(parsed.dir, `${parsed.name}.original${parsed.ext}`);
}

function normalizeVendor(value) { return value === "antigravity" ? "agy" : value; }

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
const GROK_SINGLE_INPUT_RATIO_TOLERANCE = 0.01;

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

// 외부 의존성 없이 PNG, JPEG, GIF, WebP 바이너리 헤더에서 픽셀 크기와 알파 채널 유무를 판독한다.
export function inspectImageHeader(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 10) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A + IHDR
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
  // GIF: GIF87a / GIF89a
  const gifSig = buffer.subarray(0, 6).toString("ascii");
  if ((gifSig === "GIF87a" || gifSig === "GIF89a") && buffer.length >= 10) {
    const width = buffer.readUInt16LE(6);
    const height = buffer.readUInt16LE(8);
    if (width <= 0 || height <= 0) return null;
    return { format: "gif", width, height, hasAlpha: false };
  }
  // WebP: RIFF....WEBP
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
  // JPEG: FF D8 ... SOFn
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

export function validateImageGenerateOptions(options) {
  const vendor = normalizeVendor(options.vendor);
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
  if (!IMAGE_GENERATE_VENDORS.includes(vendor)) {
    throw new CliError(`${vendor} does not support --operation image-generate (supported vendors: ${IMAGE_GENERATE_VENDORS.join(", ")})`);
  }
  if (options.aspectRatio !== undefined) {
    const allowedRatios = VENDOR_IMAGE_ASPECT_RATIOS[vendor] ?? [];
    if (!allowedRatios.includes(options.aspectRatio)) {
      throw new CliError(`invalid --aspect-ratio: ${options.aspectRatio} (${vendor} accepts ${allowedRatios.join(", ")})`);
    }
  }
  if (options.background !== undefined) {
    if (vendor !== "codex") {
      throw new CliError(`--background is supported only for codex (codex accepts ${IMAGE_BACKGROUNDS.join(", ")}; ${vendor} image-generate accepts --aspect-ratio, --input, --image-out, --count)`);
    }
    if (!IMAGE_BACKGROUNDS.includes(options.background)) {
      throw new CliError(`invalid --background: ${options.background} (codex accepts ${IMAGE_BACKGROUNDS.join(", ")})`);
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
    const maxInputs = VENDOR_IMAGE_MAX_INPUTS[vendor] ?? 3;
    if (inputs.length > maxInputs) {
      throw new CliError(`${vendor} --operation image-generate accepts at most ${maxInputs} --input reference images (got ${inputs.length})`);
    }
    const inputHeaders = [];
    for (const input of inputs) {
      assertRegularFile(input, "input");
      const ext = extname(input).toLowerCase();
      if (!CODEX_IMAGE_EXTENSIONS.includes(ext)) {
        throw new CliError(`unsupported image-generate --input extension ${ext || "<none>"} for ${basename(input)} (accepted: ${CODEX_IMAGE_EXTENSIONS.join(", ")})`);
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
    if (vendor === "grok" && inputs.length === 1 && options.aspectRatio !== undefined && options.aspectRatio !== "auto") {
      const target = parseAspectRatio(options.aspectRatio);
      const source = inputHeaders[0];
      if (target && source) {
        const inputRatio = source.width / source.height;
        const diff = Math.abs(inputRatio - target.value) / target.value;
        if (diff > GROK_SINGLE_INPUT_RATIO_TOLERANCE) {
          throw new CliError(
            `grok single-image edit locks output to the input image's aspect ratio (${source.width}x${source.height}, requested --aspect-ratio ${options.aspectRatio}). `
            + "Pass 2 or more --input images, or use --vendor codex or --vendor agy (2+ input images, or use codex / antigravity; 입력 그림 2장 이상, 또는 Codex/AGY 사용)",
          );
        }
      }
    }
  }
}

function pathLookupKey(filePath) {
  const resolved = resolve(filePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

// spawn 직전 목표 파일들의 기존 상태(mtimeMs, size, sha256)를 기록해 미갱신 stale 파일 거짓 통과를 차단한다.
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
    } catch { /* 호출 전 미존재 또는 비정규 항목 */ }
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

export function recoverSavedImagePathsFromOutput(text, options, startedAt, excludedPaths = []) {
  if (typeof text !== "string" || !text.trim()) return [];
  const excludedSet = new Set([
    ...(options.inputs ?? []),
    ...(options.excludeRecoveredPaths ?? []),
    ...excludedPaths,
  ].map((f) => pathLookupKey(f)));
  const candidates = [];
  const pattern = /(?:[A-Za-z]:[\\/][^\s"'`<>|*?]+|\/[^\s"'`<>|*?]+|[A-Za-z0-9_./\\-][^\s"'`<>|*?:]*)\.(?:png|jpe?g|webp)/gi;
  let match;
  while ((match = pattern.exec(text)) !== null) {
    const rawCandidate = match[0].replace(/[.,;:)\]]+$/, "");
    const resolved = isAbsolute(rawCandidate) ? resolve(rawCandidate) : resolve(options.cwd, rawCandidate);
    const key = pathLookupKey(resolved);
    if (excludedSet.has(key)) continue;
    if (candidates.some((c) => samePath(c, resolved))) continue;
    try {
      const info = statSync(resolved);
      if (info.isFile() && info.size >= 10 && info.mtimeMs >= startedAt - 50) {
        candidates.push(resolved);
      }
    } catch { /* ignore non-existent path tokens */ }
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
  if (!existsSync(filePath)) {
    throw new ImageValidationError(`expected generated image was not created: ${filePath}`);
  }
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

export function finalizeImageGenerateOutputs(options, { stdoutText, jsonEnvelopeBuf, grokEnvelopeBuf, startedAt, spawnSyncImpl, preExistingTargets = null }) {
  const count = options.vendor === "grok" ? (options.count ?? 1) : 1;
  let textToScan = stdoutText ?? "";
  const envelopeBuf = jsonEnvelopeBuf ?? grokEnvelopeBuf;
  if (options.vendor === "grok" && Buffer.isBuffer(envelopeBuf) && envelopeBuf.length > 0) {
    try {
      const parsed = JSON.parse(envelopeBuf.toString("utf8").trim());
      if (typeof parsed?.text === "string") textToScan = parsed.text;
    } catch { /* ignore */ }
  }
  let targetPaths;
  if (options.imageOut) {
    targetPaths = expandImageOutputPaths(options.imageOut, count);
    const isUnfulfilled = (target) => !existsSync(target) || isStalePreExistingImageTarget(target, preExistingTargets);
    const unfulfilledTargets = targetPaths.filter(isUnfulfilled);
    if (unfulfilledTargets.length > 0) {
      // 에이전트가 내장 도구로 세션 폴더에 이미지를 생성하고 응답에 경로만 출력한 채 복사를 생략한 경우,
      // stale target 자신과 백업 경로는 제외한 신선한 세션 산출물만 회수 복사한다.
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
    if (options.vendor === "grok" && count > 1 && targetPaths.length < count) {
      throw new ImageValidationError(`expected ${count} generated images for --count ${count}, found ${targetPaths.length}`);
    }
  }
  const outputs = [];
  for (const filePath of targetPaths) {
    try {
      if (options.imageOut && isStalePreExistingImageTarget(filePath, preExistingTargets)) {
        throw new ImageValidationError(`expected generated image was not updated (pre-existing stale file): ${filePath}`);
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

export const IMAGE_GENERATE_OPERATION = Object.freeze({
  name: "image-generate",
  isAnalyze: false,
  allowsInputs: true,
  allowsImageFlags: true,
  allowsMode(mode) {
    return mode === "default";
  },
  validateOptions(options) {
    validateImageGenerateOptions(options);
  },
});
