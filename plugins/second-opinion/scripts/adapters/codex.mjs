import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, parse as parsePath, resolve } from "node:path";
import {
  CliError,
  IMAGE_BACKGROUNDS,
  MAX_INLINE_MEDIA_BYTES as MAX_CODEX_INLINE_MEDIA_BYTES,
  MAX_MEDIA_IMAGES as MAX_CODEX_MEDIA_IMAGES,
  MAX_MEDIA_SOURCE_BYTES as MAX_CODEX_MEDIA_SOURCE_BYTES,
  MAX_VENDOR_USAGE_BYTES,
  MAX_VIDEO_KEYFRAMES as MAX_CODEX_VIDEO_KEYFRAMES,
  PolicyError,
  SESSION_ID,
} from "../core/constants.mjs";
import { assertRegularFile, readBoundedRegularFile, samePath } from "../core/io-guards.mjs";
import { normalizeEffort, normalizeModelKey, stripModelDecoration, uniqueStrings } from "../core/model-catalog.mjs";
import { isAnalyzeOperation } from "../operations/registry.mjs";
import {
  aspectOrientationHint,
  buildImageControlBuffers,
  expandImageOutputPaths,
  isolationBlocks,
  normalizeCachedCatalogRecord,
} from "./contract.mjs";

export const CODEX_VIDEO_DISCLOSURE = "키프레임과 추출 오디오로 본 검수";
export const CODEX_AUDIO_DISCLOSURE = "네이티브 오디오 직접 입력";
export const CODEX_IMAGE_EXTENSIONS = Object.freeze([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
export const CODEX_DIRECT_AUDIO_EXTENSIONS = Object.freeze([".wav", ".mp3", ".m4a", ".ogg"]);
export const CODEX_TRANSCODE_AUDIO_EXTENSIONS = Object.freeze([".flac", ".aac", ".opus", ".wma"]);
export const CODEX_VIDEO_EXTENSIONS = Object.freeze([".mp4", ".mov", ".mkv", ".webm", ".avi", ".m4v"]);
const SUPPORTED_CODEX_ANALYZE_EXTENSIONS = Object.freeze([
  ...CODEX_IMAGE_EXTENSIONS,
  ...CODEX_DIRECT_AUDIO_EXTENSIONS,
  ...CODEX_TRANSCODE_AUDIO_EXTENSIONS,
  ...CODEX_VIDEO_EXTENSIONS,
]);

const CODEX_MEDIA_TEMP_PREFIX = "second-opinion-codex-media-";
const CODEX_MEDIA_OWNER = "second-opinion";
const OWNED_CODEX_MEDIA_TEMP_ROOT = Symbol("ownedCodexMediaTempRoot");
const CODEX_MEDIA_OMISSION_RE = /\b(?:audio|image) content omitted\b|could not read the local (?:audio|image)|cannot attach audio/i;
const CODEX_INPUT_TOO_LARGE_RE = /\binput_too_large\b|input exceeds .*?(?:character|token|length) limit/i;
const CODEX_MODELS_CACHE_CORRUPT_RE = /supports_reasoning_summaries|(?:models_cache\.json.{0,240}(?:missing field|deserialize|invalid|corrupt|parse|schema|unknown field|expected))|(?:(?:missing field|failed to (?:read|parse|load|deserialize)|invalid|corrupt).{0,240}models_cache\.json)/is;

// Classify CLI failures from stderr and app-server error context (guidance only; never mutates cache or retries).
function classifyCodexFailure({ stderrText = "", turnErrorMessage = "", protocolError = "" } = {}) {
  const haystack = [stderrText, turnErrorMessage, protocolError].filter(Boolean).join("\n");
  if (!haystack) return null;
  if (CODEX_INPUT_TOO_LARGE_RE.test(haystack)) {
    return {
      failureClass: "bad-invocation",
      failureActor: "caller",
      remedy: "The Codex input exceeded the model character limit (input_too_large); shorten or split the brief before retrying.",
    };
  }
  if (CODEX_MODELS_CACHE_CORRUPT_RE.test(haystack)) {
    return {
      failureClass: "vendor-state-corrupt",
      failureActor: "dispatcher",
      remedy: "Codex models_cache.json appears corrupt or incompatible; back it up and remove it manually (PowerShell: Move-Item \"$env:USERPROFILE\\.codex\\models_cache.json\" \"$env:USERPROFILE\\.codex\\models_cache.json.bak\"; POSIX: mv ~/.codex/models_cache.json ~/.codex/models_cache.json.bak), respecting CODEX_HOME if set, then re-run.",
    };
  }
  return null;
}

export function classifyCodexMediaExtension(filePath) {
  const ext = extname(String(filePath ?? "")).toLowerCase();
  if (CODEX_IMAGE_EXTENSIONS.includes(ext)) return "image";
  if (CODEX_DIRECT_AUDIO_EXTENSIONS.includes(ext)) return "direct-audio";
  if (CODEX_TRANSCODE_AUDIO_EXTENSIONS.includes(ext)) return "transcode-audio";
  if (CODEX_VIDEO_EXTENSIONS.includes(ext)) return "video";
  return null;
}

export function codexNeedsAppServer(options) {
  const vendor = options?.vendor === "antigravity" ? "agy" : options?.vendor;
  return vendor === "codex"
    && isAnalyzeOperation(options?.operation)
    && (options?.inputs ?? []).some((input) => {
      const kind = classifyCodexMediaExtension(input);
      return kind === "direct-audio" || kind === "transcode-audio" || kind === "video";
    });
}

// Temporary media extraction folder guard: removes only a real direct child
// directory of baseTmpDir whose prefix and .owner marker both match.
export function cleanupCodexMediaTempRoot(targetDir, baseTmpDir = tmpdir()) {
  if (typeof targetDir !== "string" || !targetDir.trim() || !isAbsolute(targetDir)) {
    return { removed: false, reason: "non-absolute-target" };
  }
  if (targetDir.split(/[\\/]+/).includes("..")) {
    return { removed: false, reason: "traversal-segment" };
  }
  if (typeof baseTmpDir !== "string" || !baseTmpDir.trim() || !isAbsolute(baseTmpDir)) {
    return { removed: false, reason: "invalid-base-tmpdir" };
  }
  const resolvedBase = resolve(baseTmpDir);
  const resolvedTarget = resolve(targetDir);
  const rootPath = parsePath(resolvedTarget).root;
  if (
    samePath(resolvedTarget, rootPath)
    || samePath(resolvedTarget, resolvedBase)
    || samePath(resolvedTarget, resolve(homedir()))
    || samePath(resolvedTarget, resolve(process.cwd()))
  ) {
    return { removed: false, reason: "protected-root" };
  }
  if (!samePath(dirname(resolvedTarget), resolvedBase)) {
    return { removed: false, reason: "outside-base-tmpdir" };
  }
  const folderName = basename(resolvedTarget);
  if (!folderName.startsWith(CODEX_MEDIA_TEMP_PREFIX) || folderName.length <= CODEX_MEDIA_TEMP_PREFIX.length) {
    return { removed: false, reason: "prefix-mismatch" };
  }
  const stat = lstatSync(resolvedTarget, { throwIfNoEntry: false });
  if (!stat) return { removed: false, reason: "missing" };
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    return { removed: false, reason: "not-real-directory" };
  }
  const ownerFile = join(resolvedTarget, ".owner");
  const ownerStat = lstatSync(ownerFile, { throwIfNoEntry: false });
  if (!ownerStat || ownerStat.isSymbolicLink() || !ownerStat.isFile() || ownerStat.size > 256) {
    return { removed: false, reason: "missing-owner" };
  }
  let firstLine = "";
  try {
    firstLine = readFileSync(ownerFile, "utf8").split(/\r?\n/)[0].trim();
  } catch {
    return { removed: false, reason: "unreadable-owner" };
  }
  if (firstLine !== CODEX_MEDIA_OWNER) {
    return { removed: false, reason: "owner-mismatch" };
  }
  rmSync(resolvedTarget, { recursive: true, force: true });
  return { removed: true };
}

// opencodex, a proxy that fronts other providers through Codex, writes its routes
// into Codex's own model cache — most of its entries, each a
// provider-namespaced slug (`anthropic/<model>`, `xai/<model>`) described
// as "Routed via opencodex → <provider>". None of them is a Codex model and the
// dispatcher never picks one as a route, so they never enter the Codex catalog.
export function isOpencodexEntry(value) {
  const slug = typeof value === "string" ? value : value?.slug ?? value?.canonical;
  if (typeof slug === "string" && slug.includes("/")) return true;
  return typeof value?.description === "string" && /^\s*Routed via opencodex\b/i.test(value.description);
}

export function normalizeCodexCatalogRecord(value) {
  if (isOpencodexEntry(value)) return null;
  if (typeof value === "string") value = { slug: value };
  if (!value || typeof value !== "object") return null;
  if (value.canonical && Array.isArray(value.aliases)) {
    return normalizeCachedCatalogRecord(value, { stripModelDecoration, normalizeModelKey, normalizeEffort, uniqueStrings });
  }
  const canonical = stripModelDecoration(value.slug);
  if (!canonical) return null;
  const withoutProvider = canonical.replace(/^gpt[-_. ]+/i, "");
  const lastPart = normalizeModelKey(withoutProvider).split(" ").at(-1);
  return {
    canonical,
    aliases: uniqueStrings([canonical, value.display_name, withoutProvider, lastPart && !/^\d+$/.test(lastPart) ? lastPart : ""]),
    efforts: uniqueStrings((value.supported_reasoning_levels ?? []).map((row) => row?.effort)).map(normalizeEffort),
    ...(Array.isArray(value.input_modalities)
      ? { inputModalities: uniqueStrings(value.input_modalities).map((m) => m.toLowerCase()) }
      : {}),
  };
}

export function codexModelCatalog(env = process.env) {
  const root = env.CODEX_HOME?.trim() || join(homedir(), ".codex");
  const payload = JSON.parse(readFileSync(join(root, "models_cache.json"), "utf8"));
  return Array.isArray(payload?.models)
    ? payload.models.map((entry) => normalizeCodexCatalogRecord(entry)).filter(Boolean)
    : [];
}

function assertCodexAudioModality(model, deps = {}, helpers = {}) {
  if (!model) {
    throw new CliError("codex audio/video inspection requires an explicit --model whose catalog entry advertises audio input_modalities (for example --model astra)");
  }
  let catalog = [];
  try {
    catalog = typeof helpers.availableVendorCatalog === "function"
      ? helpers.availableVendorCatalog("codex", deps, true)
      : codexModelCatalog(deps.env ?? process.env);
  } catch { catalog = []; }
  if (catalog.length === 0) {
    throw new CliError(`codex model catalog is unavailable to verify audio input_modalities for --model ${model}`);
  }
  const lowered = model.toLowerCase();
  let matched = catalog.find((record) => record.canonical.toLowerCase() === lowered);
  if (!matched && typeof helpers.rankedCatalogMatches === "function" && typeof helpers.winningMatches === "function") {
    const winners = helpers.winningMatches(helpers.rankedCatalogMatches(model, "codex", catalog).filter((m) => m.boundary !== "variant"));
    const uniqueCanonicals = [...new Set(winners.map((m) => m.model))];
    if (uniqueCanonicals.length === 1) matched = winners[0].record;
  }
  if (!matched || !Array.isArray(matched.inputModalities) || !matched.inputModalities.includes("audio")) {
    const advertised = matched && Array.isArray(matched.inputModalities)
      ? `${matched.canonical} advertises [${matched.inputModalities.join(", ")}]`
      : `${model} has no catalogued audio input_modalities`;
    throw new CliError(`codex audio/video inspection requires a model with audio input_modalities; ${advertised} (try --model astra)`);
  }
}

export function validateCodexAnalyzeInputs(options, deps = {}, helpers = {}) {
  const inputs = options.inputs ?? [];
  if (inputs.length === 0) throw new CliError(`${options.operation} requires at least one --input`);
  if (inputs.length > MAX_CODEX_MEDIA_IMAGES) {
    throw new CliError(`codex ${options.operation} accepts at most ${MAX_CODEX_MEDIA_IMAGES} --input files`);
  }
  const needsAppServer = codexNeedsAppServer(options);
  for (const input of inputs) {
    assertRegularFile(input, "input");
    const kind = classifyCodexMediaExtension(input);
    if (!kind) {
      throw new CliError(`unsupported codex ${options.operation} --input extension for ${basename(input)} (supported: ${SUPPORTED_CODEX_ANALYZE_EXTENSIONS.join(", ")})`);
    }
    const size = statSync(input).size;
    if (kind === "image") {
      if (needsAppServer && size <= 0) throw new CliError(`input must not be empty: ${input}`);
      if (size > MAX_CODEX_INLINE_MEDIA_BYTES) {
        throw new CliError(`image --input exceeds 20MB inline limit: ${basename(input)}`);
      }
    } else {
      if (size <= 0) throw new CliError(`media --input must not be empty: ${input}`);
      if (size > MAX_CODEX_MEDIA_SOURCE_BYTES) {
        throw new CliError(`media --input exceeds 512MB source limit: ${basename(input)}`);
      }
    }
  }
  if (needsAppServer) assertCodexAudioModality(options.model, deps, helpers);
}

function composeCodexImageControl(options) {
  const inputs = (options.inputs ?? []).map((file) => resolve(file));
  const targets = options.imageOut ? expandImageOutputPaths(options.imageOut, 1) : [];
  const ratio = options.aspectRatio;
  const lines = [
    "Use ONLY the built-in `image_gen` (`image_gen.imagegen`) tool in this subscription session and generate 1 image.",
    "Do NOT invoke fallback API scripts, do NOT require `OPENAI_API_KEY`, and do NOT install external Python packages.",
  ];
  if (options.background === "transparent") {
    lines.push("Set built-in `image_gen` argument `transparent_background: true` (output must preserve transparent RGBA alpha).");
  } else if (options.background === "opaque") {
    lines.push("Set built-in `image_gen` argument `transparent_background: false`.");
  }
  if (inputs.length > 0) {
    lines.push(`Pass these exact local reference image path(s) in \`referenced_image_paths\` (omit \`num_last_images_to_include\`): ${JSON.stringify(inputs)}.`);
  }
  if (ratio && ratio !== "auto") {
    lines.push(`CRITICAL ASPECT RATIO: Compose and generate the output canvas strictly in ${ratio} (${aspectOrientationHint(ratio)}) aspect ratio.`);
    if (inputs.length > 0) {
      lines.push(`Do NOT inherit or copy the aspect ratio or canvas dimensions of the reference image(s); use them for subject/style content only and reframe the output canvas to ${ratio}.`);
    }
  }
  if (options.imageSequenceTotal > 1) {
    lines.push(`This call generates variation ${options.imageSequenceIndex ?? 1} of ${options.imageSequenceTotal}.`);
  }
  if (targets.length === 1) {
    lines.push(`REQUIRED FILE SAVE: Copy the generated image file bytes directly from Codex's generated_images folder to this exact absolute path (overwrite if present): ${targets[0]}`);
    lines.push("Print the saved absolute file path in your final response.");
  }
  const extraReminders = options.background === "transparent"
    ? ["Ensure `transparent_background: true` is passed to `image_gen` so the PNG retains an alpha channel."]
    : [];
  return buildImageControlBuffers({ lines, targets, ratio, extraReminders });
}

function initialCodexMediaInspection(options) {
  if (!codexNeedsAppServer(options)) return undefined;
  const hasVideo = (options.inputs ?? []).some((input) => classifyCodexMediaExtension(input) === "video");
  return hasVideo
    ? { mode: "video-keyframes-audio", disclosure: CODEX_VIDEO_DISCLOSURE, keyframesExtracted: 0, audioAttached: false }
    : { mode: "native-audio", disclosure: CODEX_AUDIO_DISCLOSURE, keyframesExtracted: 0, audioAttached: false };
}

function runMediaTool(spawnSyncImpl, tool, args, actionLabel, purposeLabel = "Codex video/transcoded-audio analysis") {
  const result = spawnSyncImpl(tool, args, {
    shell: false,
    windowsHide: true,
    encoding: "utf8",
    timeout: 120_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result?.error) {
    if (result.error.code === "ENOENT") {
      throw new PolicyError("executable_not_found", `executable_not_found: ${tool} is required for ${purposeLabel}`);
    }
    throw new PolicyError("invalid_media", `invalid_media: ${tool} failed during ${actionLabel} (${result.error.code ?? result.error.message})`);
  }
  if (result?.status !== 0) {
    const firstErr = String(result?.stderr ?? "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean).at(-1) ?? `exit ${result?.status}`;
    throw new PolicyError("invalid_media", `invalid_media: ${tool} failed during ${actionLabel} (${firstErr.slice(0, 160)})`);
  }
  return result;
}

function probeMediaStreams(spawnSyncImpl, inputPath) {
  const result = runMediaTool(spawnSyncImpl, "ffprobe", [
    "-v", "error",
    "-show_entries", "stream=codec_type",
    "-show_entries", "format=duration",
    "-of", "json",
    inputPath,
  ], `probing ${basename(inputPath)}`);
  let payload;
  try { payload = JSON.parse(String(result.stdout ?? "{}")); }
  catch { throw new PolicyError("invalid_media", `invalid_media: ffprobe returned invalid JSON for ${basename(inputPath)}`); }
  const streams = Array.isArray(payload?.streams) ? payload.streams : [];
  const hasVideo = streams.some((stream) => stream?.codec_type === "video");
  const hasAudio = streams.some((stream) => stream?.codec_type === "audio");
  const rawDuration = Number(payload?.format?.duration);
  const durationSec = Number.isFinite(rawDuration) && rawDuration > 0 ? rawDuration : 0;
  if (!hasVideo && !hasAudio) {
    throw new PolicyError("invalid_media", `invalid_media: ${basename(inputPath)} contains neither video nor audio streams`);
  }
  return { hasVideo, hasAudio, durationSec };
}

function parseShowinfoTimestamps(stderrText) {
  const times = [];
  const pattern = /pts_time:([0-9]+(?:\.[0-9]+)?)/g;
  let match;
  while ((match = pattern.exec(String(stderrText ?? ""))) !== null) {
    const value = Number(match[1]);
    if (Number.isFinite(value) && value >= 0) times.push(value);
  }
  return times;
}

function listExtractedFrames(dir, prefix) {
  return readdirSync(dir)
    .filter((name) => name.startsWith(prefix) && name.endsWith(".jpg"))
    .sort()
    .map((name) => join(dir, name));
}

function prepareCodexMediaRun(options, deps = {}) {
  const initialInspection = initialCodexMediaInspection(options);
  if (!initialInspection) return options;
  if (options.dryRun) return { ...options, mediaInspection: initialInspection };
  const spawnSyncImpl = deps.spawnSync ?? spawnSync;
  const baseTmpDir = resolve(deps.baseTmpDir ?? tmpdir());
  let mediaTempRoot = null;
  const ensureMediaTempRoot = () => {
    if (!mediaTempRoot) {
      mkdirSync(baseTmpDir, { recursive: true });
      mediaTempRoot = mkdtempSync(join(baseTmpDir, CODEX_MEDIA_TEMP_PREFIX));
      writeFileSync(join(mediaTempRoot, ".owner"), `${CODEX_MEDIA_OWNER}\n`, "utf8");
    }
    return mediaTempRoot;
  };
  try {
    const codexTurnInputs = [];
    const manifestLines = [];
    let totalImages = 0;
    let totalKeyframes = 0;
    let audioAttached = false;
    let sawVideoStream = false;

    for (let index = 0; index < options.inputs.length; index += 1) {
      const inputPath = options.inputs[index];
      const kind = classifyCodexMediaExtension(inputPath);
      const size = statSync(inputPath).size;

      if (kind === "image") {
        if (size <= 0 || size > MAX_CODEX_INLINE_MEDIA_BYTES) {
          throw new PolicyError("invalid_media", `invalid_media: image ${basename(inputPath)} must be between 1B and 20MB`);
        }
        totalImages += 1;
        if (totalImages > MAX_CODEX_MEDIA_IMAGES) {
          throw new PolicyError("invalid_media", `invalid_media: total attached images/keyframes cannot exceed ${MAX_CODEX_MEDIA_IMAGES}`);
        }
        codexTurnInputs.push({ type: "localImage", path: inputPath });
        continue;
      }

      if (kind === "direct-audio" && size <= MAX_CODEX_INLINE_MEDIA_BYTES) {
        if (size <= 0) throw new PolicyError("invalid_media", `invalid_media: audio ${basename(inputPath)} is empty`);
        codexTurnInputs.push({ type: "localAudio", path: inputPath });
        audioAttached = true;
        continue;
      }

      if (kind === "transcode-audio" || (kind === "direct-audio" && size > MAX_CODEX_INLINE_MEDIA_BYTES)) {
        const dir = ensureMediaTempRoot();
        const outAudio = join(dir, `a${index}-audio.mp3`);
        runMediaTool(spawnSyncImpl, "ffmpeg", [
          "-hide_banner", "-nostdin", "-y", "-i", inputPath,
          "-vn", "-ac", "1", "-ar", "24000", "-c:a", "libmp3lame", "-b:a", "64k",
          outAudio,
        ], `transcoding audio ${basename(inputPath)}`);
        const outSize = statSync(outAudio, { throwIfNoEntry: false })?.size ?? 0;
        if (outSize <= 0) throw new PolicyError("invalid_media", `invalid_media: transcoded audio is empty for ${basename(inputPath)}`);
        if (outSize > MAX_CODEX_INLINE_MEDIA_BYTES) {
          throw new PolicyError("invalid_media", `invalid_media: transcoded audio exceeds 20MB limit for ${basename(inputPath)}`);
        }
        codexTurnInputs.push({ type: "localAudio", path: outAudio });
        audioAttached = true;
        continue;
      }

      const { hasVideo, hasAudio, durationSec } = probeMediaStreams(spawnSyncImpl, inputPath);
      if (!hasVideo && hasAudio) {
        if (inputPath.toLowerCase().endsWith(".webm") && size <= MAX_CODEX_INLINE_MEDIA_BYTES) {
          codexTurnInputs.push({ type: "localAudio", path: inputPath });
        } else {
          const dir = ensureMediaTempRoot();
          const outAudio = join(dir, `a${index}-audio.mp3`);
          runMediaTool(spawnSyncImpl, "ffmpeg", [
            "-hide_banner", "-nostdin", "-y", "-i", inputPath,
            "-vn", "-ac", "1", "-ar", "24000", "-c:a", "libmp3lame", "-b:a", "64k",
            outAudio,
          ], `extracting audio ${basename(inputPath)}`);
          const outSize = statSync(outAudio, { throwIfNoEntry: false })?.size ?? 0;
          if (outSize <= 0 || outSize > MAX_CODEX_INLINE_MEDIA_BYTES) {
            throw new PolicyError("invalid_media", `invalid_media: extracted audio out of bounds for ${basename(inputPath)}`);
          }
          codexTurnInputs.push({ type: "localAudio", path: outAudio });
        }
        audioAttached = true;
        continue;
      }

      sawVideoStream = true;
      const dir = ensureMediaTempRoot();
      const maxFrames = Math.min(MAX_CODEX_VIDEO_KEYFRAMES, MAX_CODEX_MEDIA_IMAGES - totalImages);
      if (maxFrames < 1) {
        throw new PolicyError("invalid_media", `invalid_media: total attached images/keyframes cannot exceed ${MAX_CODEX_MEDIA_IMAGES}`);
      }

      const scenePrefix = `v${index}-scene-`;
      const sceneResult = runMediaTool(spawnSyncImpl, "ffmpeg", [
        "-hide_banner", "-nostdin", "-y", "-i", inputPath, "-an",
        "-vf", "select='eq(n\\,0)+gt(scene\\,0.25)',scale='min(1280\\,iw)':-2,showinfo",
        "-fps_mode", "vfr", "-frames:v", String(maxFrames), "-q:v", "3",
        join(dir, `${scenePrefix}%02d.jpg`),
      ], `extracting scene keyframes from ${basename(inputPath)}`);
      let frames = listExtractedFrames(dir, scenePrefix);
      let timestamps = parseShowinfoTimestamps(sceneResult.stderr);

      if (frames.length < 2 && maxFrames >= 2) {
        const uniformPrefix = `v${index}-uniform-`;
        const fps = durationSec > 0 ? Math.min(4, maxFrames / Math.max(durationSec, 0.25)) : 1;
        const uniformResult = runMediaTool(spawnSyncImpl, "ffmpeg", [
          "-hide_banner", "-nostdin", "-y", "-i", inputPath, "-an",
          "-vf", `fps=${fps.toFixed(6)},scale='min(1280\\,iw)':-2,showinfo`,
          "-frames:v", String(maxFrames), "-q:v", "3",
          join(dir, `${uniformPrefix}%02d.jpg`),
        ], `extracting uniform keyframes from ${basename(inputPath)}`);
        const uniformFrames = listExtractedFrames(dir, uniformPrefix);
        if (uniformFrames.length >= frames.length && uniformFrames.length > 0) {
          for (const oldFrame of frames) { try { unlinkSync(oldFrame); } catch { /* ignore */ } }
          frames = uniformFrames;
          timestamps = parseShowinfoTimestamps(uniformResult.stderr);
        } else {
          for (const unused of uniformFrames) { try { unlinkSync(unused); } catch { /* ignore */ } }
        }
      }

      if (frames.length === 0) {
        const singlePath = join(dir, `v${index}-fallback-01.jpg`);
        runMediaTool(spawnSyncImpl, "ffmpeg", [
          "-hide_banner", "-nostdin", "-y", "-i", inputPath, "-an",
          "-vf", "scale='min(1280\\,iw)':-2", "-frames:v", "1", "-q:v", "3",
          singlePath,
        ], `extracting first frame from ${basename(inputPath)}`);
        if (statSync(singlePath, { throwIfNoEntry: false })?.size > 0) {
          frames = [singlePath];
          timestamps = [0];
        }
      }
      if (frames.length === 0) {
        throw new PolicyError("invalid_media", `invalid_media: ffmpeg extracted 0 keyframes from ${basename(inputPath)}`);
      }
      for (const framePath of frames) {
        const frameSize = statSync(framePath, { throwIfNoEntry: false })?.size ?? 0;
        if (frameSize <= 0 || frameSize > MAX_CODEX_INLINE_MEDIA_BYTES) {
          throw new PolicyError("invalid_media", `invalid_media: extracted keyframe size out of bounds for ${basename(inputPath)}`);
        }
        codexTurnInputs.push({ type: "localImage", path: framePath });
      }
      totalImages += frames.length;
      totalKeyframes += frames.length;

      if (hasAudio) {
        const outAudio = join(dir, `v${index}-audio.mp3`);
        runMediaTool(spawnSyncImpl, "ffmpeg", [
          "-hide_banner", "-nostdin", "-y", "-i", inputPath,
          "-vn", "-ac", "1", "-ar", "24000", "-c:a", "libmp3lame", "-b:a", "64k",
          outAudio,
        ], `extracting audio track from ${basename(inputPath)}`);
        const outSize = statSync(outAudio, { throwIfNoEntry: false })?.size ?? 0;
        if (outSize <= 0) throw new PolicyError("invalid_media", `invalid_media: extracted audio track is empty for ${basename(inputPath)}`);
        if (outSize > MAX_CODEX_INLINE_MEDIA_BYTES) {
          throw new PolicyError("invalid_media", `invalid_media: extracted audio track exceeds 20MB limit for ${basename(inputPath)}`);
        }
        codexTurnInputs.push({ type: "localAudio", path: outAudio });
        audioAttached = true;
      }

      const timeLabels = frames.map((_, idx) => Number.isFinite(timestamps[idx]) ? `~${timestamps[idx].toFixed(2)}s` : `#${idx + 1}`).join(", ");
      const durationLabel = durationSec > 0 ? `, duration ${durationSec.toFixed(2)}s` : "";
      const audioLabel = hasAudio ? "extracted audio track attached (mono 24kHz 64kbps MP3)" : "audio: none (silent video)";
      manifestLines.push(`- input #${index + 1} (${basename(inputPath)}${durationLabel}): ${frames.length} keyframe(s) [${timeLabels}], ${audioLabel}`);
    }

    const mediaInspection = sawVideoStream
      ? { mode: "video-keyframes-audio", disclosure: CODEX_VIDEO_DISCLOSURE, keyframesExtracted: totalKeyframes, audioAttached }
      : { mode: "native-audio", disclosure: CODEX_AUDIO_DISCLOSURE, keyframesExtracted: 0, audioAttached };
    const codexMediaManifest = sawVideoStream
      ? `[${CODEX_VIDEO_DISCLOSURE}]\nMedia attachment manifest:\n${manifestLines.join("\n")}`
      : null;

    return {
      ...options,
      mediaInspection,
      codexTurnInputs,
      codexMediaManifest,
      ...(mediaTempRoot ? { codexMediaTempRoot: mediaTempRoot, codexMediaBaseTmpDir: baseTmpDir, [OWNED_CODEX_MEDIA_TEMP_ROOT]: true } : {}),
    };
  } catch (error) {
    if (mediaTempRoot) cleanupCodexMediaTempRoot(mediaTempRoot, baseTmpDir);
    throw error;
  }
}

function cleanupCodexRun(options) {
  if (options?.[OWNED_CODEX_MEDIA_TEMP_ROOT] && options.codexMediaTempRoot) {
    try { cleanupCodexMediaTempRoot(options.codexMediaTempRoot, options.codexMediaBaseTmpDir ?? tmpdir()); } catch { /* best effort */ }
  }
}

function detectCodexMediaOmission(text) {
  if (typeof text !== "string" || !text) return null;
  const match = CODEX_MEDIA_OMISSION_RE.exec(text);
  return match ? match[0] : null;
}

// codex app-server --stdio non-interactive single-turn JSON-RPC client.
function createCodexAppServerSession({ options, briefText, sendLine, closeStdin, onSessionId, onTurnDone }) {
  let pending = [];
  let pendingBytes = 0;
  let skipping = false;
  let lastServerError = null;
  const finalAnswerTexts = [];
  const allAgentTexts = [];
  const deltaChunks = [];
  const session = {
    threadId: null,
    turnCompleted: false,
    turnStatus: null,
    turnErrorMessage: null,
    omissionWarning: null,
    protocolError: null,
    start,
    push,
    end,
    finalText,
  };

  function sendJson(payload) {
    sendLine(`${JSON.stringify(payload)}\n`);
  }

  function failProtocol(message) {
    if (!session.protocolError) session.protocolError = message;
    closeStdin();
    onTurnDone?.();
  }

  function recordOmissionCandidate(text) {
    if (session.omissionWarning) return;
    const hit = detectCodexMediaOmission(text);
    if (hit) session.omissionWarning = hit;
  }

  function start() {
    sendJson({
      id: 1,
      method: "initialize",
      params: {
        clientInfo: { name: "second-opinion", version: "0.9.32" },
        capabilities: { experimentalApi: false },
      },
    });
  }

  function handleServerRequest(msg) {
    const method = msg.method;
    if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval") {
      sendJson({ id: msg.id, result: { decision: "decline" } });
    } else if (method === "item/tool/requestUserInput") {
      sendJson({ id: msg.id, result: { answers: {} } });
    } else if (method === "execCommandApproval" || method === "applyPatchApproval") {
      sendJson({ id: msg.id, result: { decision: "denied" } });
    } else {
      sendJson({ id: msg.id, error: { code: -32000, message: "headless media dispatch declines interactive server requests" } });
    }
  }

  function extractItemTexts(items) {
    if (!Array.isArray(items)) return [];
    const texts = [];
    for (const item of items) {
      if (item?.type === "agentMessage" && typeof item.text === "string" && item.text.length > 0) {
        texts.push(item.text);
      }
    }
    return texts;
  }

  let turnItemsFallback = [];

  function handleLine(lineBuf) {
    let msg;
    try { msg = JSON.parse(lineBuf.toString("utf8")); }
    catch { return; }
    if (!msg || typeof msg !== "object") return;

    if (typeof msg.method === "string" && Object.hasOwn(msg, "id") && msg.id !== undefined) {
      handleServerRequest(msg);
      return;
    }

    if (Object.hasOwn(msg, "id") && typeof msg.method !== "string") {
      if (msg.error) {
        failProtocol(`${msg.error.message ?? `rpc error ${msg.error.code ?? ""}`}`.trim());
        return;
      }
      if (msg.id === 1) {
        sendJson({ method: "initialized" });
        const blockDocs = options.hostDocs === "blocked"
          || (Array.isArray(options.hostIsolation?.argv) && options.hostIsolation.argv.includes("project_doc_max_bytes=0"));
        sendJson({
          id: 2,
          method: "thread/start",
          params: {
            cwd: options.cwd,
            approvalPolicy: "never",
            ...(options.model ? { model: options.model } : {}),
            ...(blockDocs ? { config: { project_doc_max_bytes: 0 } } : {}),
            ephemeral: false,
          },
        });
        return;
      }
      if (msg.id === 2) {
        const tid = typeof msg.result?.thread?.id === "string" ? msg.result.thread.id.trim() : "";
        if (!tid) {
          failProtocol("thread/start returned no thread.id");
          return;
        }
        session.threadId = tid;
        onSessionId?.(tid);
        const promptText = options.codexMediaManifest
          ? `${options.codexMediaManifest}\n\n${briefText}`
          : briefText;
        sendJson({
          id: 3,
          method: "turn/start",
          params: {
            threadId: tid,
            cwd: options.cwd,
            ...(options.model ? { model: options.model } : {}),
            ...(options.effort ? { effort: options.effort } : {}),
            input: [...(options.codexTurnInputs ?? []), { type: "text", text: promptText }],
          },
        });
        return;
      }
      if (msg.id === 3) return;
    }

    if (typeof msg.method !== "string") return;
    const method = msg.method;
    const params = msg.params;

    if (method === "warning" || method === "configWarning" || method === "error") {
      const candidate = typeof params?.message === "string" ? params.message
        : typeof params?.warning === "string" ? params.warning
          : typeof params?.error?.message === "string" ? params.error.message
            : JSON.stringify(params ?? "");
      recordOmissionCandidate(candidate);
    }

    if (method === "error" && params?.willRetry !== true) {
      const errText = params?.error?.message ?? params?.message;
      if (typeof errText === "string" && errText.trim()) lastServerError = errText.trim();
      return;
    }
    if (method === "item/agentMessage/delta") {
      if (typeof params?.delta === "string") deltaChunks.push(params.delta);
      return;
    }
    if (method === "item/completed") {
      const item = params?.item;
      if (item?.type === "agentMessage" && typeof item.text === "string" && item.text.length > 0) {
        allAgentTexts.push(item.text);
        if (item.phase === "final_answer") finalAnswerTexts.push(item.text);
      }
      return;
    }
    if (method === "turn/completed") {
      session.turnCompleted = true;
      session.turnStatus = typeof params?.turn?.status === "string" ? params.turn.status : "completed";
      const turnErr = params?.turn?.error?.message;
      if (typeof turnErr === "string" && turnErr.trim()) {
        recordOmissionCandidate(turnErr);
        session.turnErrorMessage = turnErr.trim();
      } else {
        session.turnErrorMessage = lastServerError;
      }
      turnItemsFallback = extractItemTexts(params?.turn?.items);
      closeStdin();
      onTurnDone?.();
    }
  }

  function push(chunk) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    let offset = 0;
    while (offset < buf.length) {
      const newline = buf.indexOf(0x0a, offset);
      const endIndex = newline === -1 ? buf.length : newline;
      const slice = buf.subarray(offset, endIndex);
      if (!skipping) {
        if (pendingBytes + slice.length > MAX_VENDOR_USAGE_BYTES) {
          pending = [];
          pendingBytes = 0;
          skipping = true;
          session.protocolError ??= "app-server JSON-RPC line exceeded size limit";
        } else if (slice.length > 0) {
          pending.push(slice);
          pendingBytes += slice.length;
        }
      }
      if (newline === -1) break;
      if (skipping) skipping = false;
      else {
        const line = pending.length === 1 ? pending[0] : Buffer.concat(pending, pendingBytes);
        pending = [];
        pendingBytes = 0;
        handleLine(line);
      }
      offset = newline + 1;
    }
  }

  function end() {
    if (!skipping && pendingBytes > 0) {
      const line = pending.length === 1 ? pending[0] : Buffer.concat(pending, pendingBytes);
      pending = [];
      pendingBytes = 0;
      handleLine(line);
    }
  }

  function finalText() {
    if (finalAnswerTexts.length > 0) return finalAnswerTexts.join("\n\n");
    if (allAgentTexts.length > 0) return allAgentTexts.join("\n\n");
    if (turnItemsFallback.length > 0) return turnItemsFallback.join("\n\n");
    return deltaChunks.join("");
  }

  return session;
}

function allSessionIds(stderr) {
  const ids = [];
  for (const match of stderr.matchAll(/^session id:\s*(.*?)\s*$/gim)) {
    const value = match[1]?.trim();
    if (value && SESSION_ID.test(value) && !ids.includes(value)) ids.push(value);
  }
  return ids;
}

function rolloutFiles(root, sessionId) {
  const found = [];
  const name = new RegExp(`^rollout-.*-${sessionId}\\.jsonl$`, "i");
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (name.test(entry.name)) found.push(path);
        else walk(path);
      } else if (name.test(entry.name)) found.push(path);
    }
  };
  try { walk(join(root, "sessions")); return { files: found }; }
  catch (error) { return error?.code === "ENOENT" ? { files: found } : { status: "read-failed" }; }
}

function lastTokenCount(data) {
  let last = null;
  for (const line of data.split(/\r?\n/)) {
    try {
      const event = JSON.parse(line);
      if (event?.payload?.type === "token_count") last = event.payload;
    } catch { /* A partially flushed JSONL line must not hide an earlier valid event. */ }
  }
  return last;
}

function rolloutObservedModels(data) {
  const models = [];
  for (const line of data.split(/\r?\n/)) {
    try {
      const event = JSON.parse(line);
      const raw = event?.type === "token_usage_record" && typeof event?.payload?.model === "string"
        ? stripModelDecoration(event.payload.model)
        : "";
      if (raw && !/[\x00-\x1f\x7f]/.test(raw) && !models.includes(raw) && models.length < 16) models.push(raw);
    } catch { /* Ignore partial JSONL lines. */ }
  }
  return models;
}

function usageFromTokenCount(payload, actualModels = []) {
  const usage = payload?.info?.total_token_usage;
  const values = [usage?.input_tokens, usage?.cached_input_tokens, usage?.output_tokens, usage?.reasoning_output_tokens, usage?.total_tokens];
  if (!values.every(Number.isFinite)) return null;
  const optionalNumber = (value) => Number.isFinite(value) ? value : null;
  return {
    source: "codex-rollout",
    ...(actualModels.length > 0 ? { actualModels } : {}),
    inputTokens: usage.input_tokens,
    cachedInputTokens: usage.cached_input_tokens,
    outputTokens: usage.output_tokens,
    reasoningOutputTokens: usage.reasoning_output_tokens,
    totalTokens: usage.total_tokens,
    contextWindow: optionalNumber(payload.info.model_context_window),
    quotaUsedPercent: optionalNumber(payload.rate_limits?.primary?.used_percent),
  };
}

function waitForRollout() { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50); }

function collectCodexUsage(options, invoked, env, observation) {
  if (!invoked) return { usage: null, status: "not-invoked" };
  const explicitSessionId = observation?.sessionId && SESSION_ID.test(observation.sessionId) ? observation.sessionId : null;
  if (!explicitSessionId && !options.err) return { usage: null, status: "no-err-file" };
  let result = { usage: null, status: "no-session-id", retry: true };
  for (let attempt = 0; attempt < 4; attempt += 1) {
    let sessionIds = explicitSessionId ? [explicitSessionId] : [];
    if (sessionIds.length === 0) {
      const stderr = readBoundedRegularFile(options.err, MAX_VENDOR_USAGE_BYTES);
      if (stderr.status) return { usage: null, status: stderr.status };
      sessionIds = allSessionIds(stderr.data);
    }
    if (sessionIds.length === 0) result = { usage: null, status: "no-session-id", retry: true };
    else {
      const root = env.CODEX_HOME?.trim() || join(homedir(), ".codex");
      const collected = [];
      let terminalError = null;
      let needsRetry = false;
      for (const sessionId of sessionIds) {
        const matches = rolloutFiles(root, sessionId);
        if (matches.status) { terminalError = { usage: null, status: matches.status }; break; }
        if (matches.files.length === 0) { result = { usage: null, status: "no-rollout-file", retry: true }; needsRetry = true; break; }
        if (matches.files.length > 1) { terminalError = { usage: null, status: "ambiguous-rollout-file" }; break; }
        const rollout = readBoundedRegularFile(matches.files[0], MAX_VENDOR_USAGE_BYTES);
        if (rollout.status) { terminalError = { usage: null, status: rollout.status }; break; }
        const tokenCount = lastTokenCount(rollout.data);
        if (!tokenCount) { result = { usage: null, status: "no-token-count", retry: true }; needsRetry = true; break; }
        const usage = usageFromTokenCount(tokenCount, rolloutObservedModels(rollout.data));
        if (!usage) { terminalError = { usage: null, status: "invalid-token-fields" }; break; }
        collected.push(usage);
      }
      if (terminalError) return terminalError;
      if (!needsRetry && collected.length === sessionIds.length) {
        if (collected.length === 1) return { usage: collected[0], status: "ok" };
        const mergedModels = [];
        for (const item of collected) {
          for (const m of item.actualModels ?? []) {
            if (!mergedModels.includes(m) && mergedModels.length < 16) mergedModels.push(m);
          }
        }
        const last = collected.at(-1);
        return {
          status: "ok",
          usage: {
            source: "codex-rollout",
            ...(mergedModels.length > 0 ? { actualModels: mergedModels } : {}),
            inputTokens: collected.reduce((sum, item) => sum + item.inputTokens, 0),
            cachedInputTokens: collected.reduce((sum, item) => sum + item.cachedInputTokens, 0),
            outputTokens: collected.reduce((sum, item) => sum + item.outputTokens, 0),
            reasoningOutputTokens: collected.reduce((sum, item) => sum + item.reasoningOutputTokens, 0),
            totalTokens: collected.reduce((sum, item) => sum + item.totalTokens, 0),
            contextWindow: last.contextWindow,
            quotaUsedPercent: last.quotaUsedPercent,
          },
        };
      }
    }
    if (attempt < 3) waitForRollout();
  }
  return { usage: null, status: result.status };
}

const CODEX_MANAGEMENT = new Set([
  "login", "logout", "mcp", "mcp-server", "plugin", "app", "app-server",
  "remote-control", "exec-server", "completion", "update", "doctor",
  "sandbox", "debug", "apply", "a", "archive", "delete", "unarchive",
  "features", "help", "cloud",
]);
const CODEX_INFERENCE_FLAGS = new Set(["-i", "--image", "-m", "--model", "-a", "--ask-for-approval", "--search", "--oss"]);
const CODEX_VALUE_FLAGS = new Set([
  "-c", "--config", "-C", "--cd", "--add-dir", "-s", "--sandbox",
  "-p", "--profile", "--remote", "--remote-auth-token-env",
  "--local-provider", "--enable", "--disable",
]);

export const CODEX_ENFORCEMENT_SPEC = Object.freeze({
  vendor: "codex",
  commandNames: Object.freeze(["codex"]),
  variablePattern: /^\$\{?codex\}?$/,
  management: CODEX_MANAGEMENT,
  inferenceFlags: CODEX_INFERENCE_FLAGS,
  valueFlags: CODEX_VALUE_FLAGS,
  classifyManagementSubcommand(sub, after, { depth, detect, firstPositionalIndex }) {
    if (sub === "sandbox") {
      const carried = after[0] === "--" ? after.slice(1) : after;
      return carried.length ? detect(carried.join(" "), depth + 1) : null;
    }
    if (sub === "cloud") {
      const npi = firstPositionalIndex(after);
      const next = npi < after.length ? after[npi].toLowerCase() : null;
      return next === "exec" ? "codex" : null;
    }
    return null;
  },
});

export const CODEX_ADAPTER = Object.freeze({
  name: "codex",
  displayLabel: "Codex",
  aliases: Object.freeze([]),
  transport: "cli",
  catalogMode: "local-per-call",
  requiredForAutoRoute: true,
  supportsSubscriptionGeneration: true,
  subscriptionGeneration: Object.freeze({
    supported: true,
    listedInRemedy: true,
    effortEnvVar: "CODEX_EFFORT",
    streamMode: "live",
  }),
  routeHintPrefixes: Object.freeze(["codex "]),
  supportedOperations: Object.freeze(["text", "image-analyze", "media-analyze", "image-generate"]),
  executable: Object.freeze({
    binaryName: "codex",
    installerHint: "official Codex install.ps1",
  }),
  models: Object.freeze({
    supportsEffortFlag: true,
    defaultEfforts: Object.freeze(["low", "medium", "high", "xhigh", "max", "ultra"]),
    normalizeCatalogRecord: normalizeCodexCatalogRecord,
    readLocalCatalog: codexModelCatalog,
    liveCatalog(deps = {}) {
      try {
        const models = codexModelCatalog(deps.env ?? process.env);
        return { available: models.length > 0, models };
      } catch {
        return { available: false, models: [] };
      }
    },
  }),
  validation: Object.freeze({
    validateAnalyzeInputs: validateCodexAnalyzeInputs,
  }),
  modes: Object.freeze({
    effectiveMode(options) {
      const mode = options.mode === undefined ? "default" : options.mode;
      if (isAnalyzeOperation(options.operation) && mode !== "default") {
        throw new PolicyError("mode_unsupported", `mode_unsupported: ${options.operation} only supports default mode`);
      }
      if (options.operation === "image-generate" && mode !== "default") {
        throw new PolicyError("mode_unsupported", "mode_unsupported: image-generate only supports default mode");
      }
      if (mode === "plan") {
        throw new PolicyError("mode_unsupported", "mode_unsupported: codex does not support native plan mode");
      }
      return mode;
    },
    inputProfile: () => "none",
  }),
  isolation: Object.freeze({
    supportedFlags: new Set(["hooks", "docs"]),
    hasActiveIsolation: (options) => isolationBlocks(options.hostHooks, options) || isolationBlocks(options.hostDocs, options),
    plan(options) {
      // Override approval_policy per call so headless exec and app-server runs
      // never stall on approval prompts from user config.toml.
      const argv = ["-c", 'approval_policy="never"'];
      if (isolationBlocks(options.hostHooks, options)) argv.push("--disable", "hooks");
      if (isolationBlocks(options.hostDocs, options)) argv.push("-c", "project_doc_max_bytes=0");
      return { argv, env: {} };
    },
    applyEnv: (env) => env,
  }),
  imageGenerate: Object.freeze({
    aspectRatios: Object.freeze(["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3", "auto"]),
    defaultAspectRatio: "auto",
    maxInputs: 5,
    inputExtensions: CODEX_IMAGE_EXTENSIONS,
    supportsBackground: true,
    allowedBackgrounds: IMAGE_BACKGROUNDS,
    countStrategy: "sequential",
    usesIsolatedPromptFile: false,
    requiresCountMatch: false,
    composeControl: composeCodexImageControl,
  }),
  invocation: Object.freeze({
    stdinMode: (options) => codexNeedsAppServer(options) ? "none" : "brief-file",
    capturesStderrTail: () => true,
    usesCustomTransport: (options) => codexNeedsAppServer(options),
    usesAppServerMode: (options) => codexNeedsAppServer(options),
    customTransportLabel: "app-server",
    initialMediaInspection: initialCodexMediaInspection,
    prepareRun: prepareCodexMediaRun,
    cleanupRun: cleanupCodexRun,
    createAppServerSession: createCodexAppServerSession,
    detectMediaOmission: detectCodexMediaOmission,
    needsSequentialImageCount: (options) => options.operation === "image-generate" && (options.count ?? 1) > 1,
    imageTargetCount: () => 1,
    buildInvocation(options, hostIsolation) {
      if (codexNeedsAppServer(options)) {
        return {
          argv: ["app-server", ...hostIsolation.argv, "--stdio"],
          hostIsolation,
        };
      }
      const effectiveMode = CODEX_ADAPTER.modes.effectiveMode(options);
      const before = effectiveMode === "review" ? ["exec", "review"] : ["exec"];
      const after = [];
      if (options.operation === "image-generate") after.push("-s", "workspace-write");
      if (!(options.isGitRepo ?? true)) after.push("--skip-git-repo-check");
      if (options.model) after.push("-m", options.model);
      if (options.effort) after.push("-c", `model_reasoning_effort="${options.effort}"`);
      if (isAnalyzeOperation(options.operation)) {
        for (const input of options.inputs ?? []) after.push("-i", input);
      }
      after.push("-");
      return {
        argv: [...before, ...hostIsolation.argv, ...after],
        hostIsolation,
      };
    },
  }),
  usage: Object.freeze({
    collectUsage: collectCodexUsage,
  }),
  diagnostics: Object.freeze({
    classifyFailure: classifyCodexFailure,
  }),
  enforcement: CODEX_ENFORCEMENT_SPEC,
});
