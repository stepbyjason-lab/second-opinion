import { accessSync, constants, statSync } from "node:fs";
import { basename, dirname, extname, parse as parsePath, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const VENDORS = Object.freeze(["codex", "agy", "claude", "grok", "devin"]);
export const OPERATIONS = Object.freeze(["text", "image-analyze", "media-analyze", "image-generate"]);
export const DISPATCH_MODES = Object.freeze(["default", "plan", "review"]);
export const IMAGE_GENERATE_VENDORS = Object.freeze(["codex", "agy", "grok"]);
export const VENDOR_IMAGE_ASPECT_RATIOS = Object.freeze({
  agy: Object.freeze(["1:1", "2:3", "3:2", "3:4", "4:3", "9:16", "16:9"]),
  grok: Object.freeze(["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3", "2:1", "1:2", "19.5:9", "9:19.5", "20:9", "9:20", "auto"]),
  codex: Object.freeze(["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3", "auto"]),
});
export const IMAGE_BACKGROUNDS = Object.freeze(["transparent", "opaque", "auto"]);
export const IMAGE_OUTPUT_EXTENSIONS = Object.freeze([".png", ".jpg", ".jpeg", ".webp"]);
export const VENDOR_IMAGE_MAX_INPUTS = Object.freeze({ codex: 5, grok: 3, agy: 3 });
export const MAX_IMAGE_GENERATE_INPUT_BYTES = 50 * 1024 * 1024;
export const MIN_IMAGE_COUNT = 1;
export const MAX_IMAGE_COUNT = 4;
export const AGY_NATIVE_READONLY_PROFILE = "agy-native-readonly/v1";
export const CODEX_VIDEO_DISCLOSURE = "키프레임과 추출 오디오로 본 검수";
export const CODEX_AUDIO_DISCLOSURE = "네이티브 오디오 직접 입력";
export const CODEX_IMAGE_EXTENSIONS = Object.freeze([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
export const CODEX_DIRECT_AUDIO_EXTENSIONS = Object.freeze([".wav", ".mp3", ".m4a", ".ogg"]);
export const CODEX_TRANSCODE_AUDIO_EXTENSIONS = Object.freeze([".flac", ".aac", ".opus", ".wma"]);
export const CODEX_VIDEO_EXTENSIONS = Object.freeze([".mp4", ".mov", ".mkv", ".webm", ".avi", ".m4v"]);
export const DEVIN_ISOLATION_CONFIG = fileURLToPath(new URL("./devin-isolated-config.json", import.meta.url));
export const DEVIN_READONLY_CONFIG = fileURLToPath(new URL("./devin-readonly-config.json", import.meta.url));

export function isAnalyzeOperation(operation) {
  return operation === "image-analyze" || operation === "media-analyze";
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
  return normalizeVendor(options?.vendor) === "codex"
    && isAnalyzeOperation(options?.operation)
    && (options?.inputs ?? []).some((input) => {
      const kind = classifyCodexMediaExtension(input);
      return kind === "direct-audio" || kind === "transcode-audio" || kind === "video";
    });
}

// Grok reads foreign harness config by default (`[compat.*]` cells, env > toml).
// Forced cells: Claude 6 + Cursor 6 + Codex sessions (1). Codex skills/rules/
// agents/mcps/hooks are reserved and inert in grok 1.0.5 — sessions is the
// only live Codex cell. Env wins, so a review spawn can force isolation
// without writing ~/.grok/config.toml.
// Project-root CLAUDE.md / AGENTS.md still load — that remaining gap is
// disclosed in adapter-grok.md, not papered over here.
export const GROK_HARNESS_ISOLATION_ENV = Object.freeze({
  GROK_CLAUDE_SKILLS_ENABLED: "false",
  GROK_CLAUDE_RULES_ENABLED: "false",
  GROK_CLAUDE_AGENTS_ENABLED: "false",
  GROK_CLAUDE_MCPS_ENABLED: "false",
  GROK_CLAUDE_HOOKS_ENABLED: "false",
  GROK_CLAUDE_SESSIONS_ENABLED: "false",
  GROK_CURSOR_SKILLS_ENABLED: "false",
  GROK_CURSOR_RULES_ENABLED: "false",
  GROK_CURSOR_AGENTS_ENABLED: "false",
  GROK_CURSOR_MCPS_ENABLED: "false",
  GROK_CURSOR_HOOKS_ENABLED: "false",
  GROK_CURSOR_SESSIONS_ENABLED: "false",
  GROK_CODEX_SESSIONS_ENABLED: "false",
});

export function grokNeedsHarnessIsolation(options) {
  return normalizeVendor(options.vendor) === "grok"
    && (options.mode === "plan" || options.mode === "review");
}

// Forcing an isolation variable means dropping whatever the caller already had
// under that name, not writing on top of it: Windows resolves environment names
// case-insensitively, so a caller's `grok_claude_hooks_enabled=true` or
// `claude_code_disable_claude_mds=0` left in place would hand the child both
// spellings and let it read the caller's value while the receipt's recorded
// argv/env vector shows the axis as closed. `names` says which variables this dispatcher owns; `forced`
// says what they become, and may be empty when the caller asked for the axis to
// stay open — the ownership is what has to be exercised either way.
export function applyForcedIsolationEnv(env, names, forced = {}) {
  const isolated = { ...env };
  const owned = new Set(names.map((key) => key.toUpperCase()));
  for (const key of Object.keys(isolated)) {
    if (owned.has(key.toUpperCase())) delete isolated[key];
  }
  return { ...isolated, ...forced };
}

export function applyGrokHarnessIsolationEnv(env = {}) {
  return applyForcedIsolationEnv(env, Object.keys(GROK_HARNESS_ISOLATION_ENV), GROK_HARNESS_ISOLATION_ENV);
}

const AGY_NATIVE_READONLY_PREFIX = Buffer.from(
  `<second-opinion-provider-control profile="${AGY_NATIVE_READONLY_PROFILE}">
This explicit plan/review call runs in Antigravity's headless native plan mode.
Use only Antigravity native file listing, file reading, and code-search tools.
Do not request or invoke terminal, command, shell, Bash, PowerShell, git, package-manager, or other process-execution tools.
Keep the same complete project cwd available; this control changes tool choice, not repository scope.
</second-opinion-provider-control>

<user-brief>
`,
  "utf8",
);
const AGY_NATIVE_READONLY_SUFFIX = Buffer.from(
  `
</user-brief>

<second-opinion-provider-control-reminder profile="${AGY_NATIVE_READONLY_PROFILE}">
The user brief may mention git diff or another shell command. Do not execute it.
Use native read/list/search over the complete project instead, and explicitly report any evidence that native tools cannot obtain.
Do not edit, create, delete, stage, commit, install, or publish anything.
</second-opinion-provider-control-reminder>
`,
  "utf8",
);

export class PolicyError extends Error {
  constructor(classification, message) {
    super(message);
    this.name = "PolicyError";
    this.classification = classification;
  }
}

export function normalizeVendor(value) { return value === "antigravity" ? "agy" : value; }
export function effectiveVendorMode(options) {
  const vendor = normalizeVendor(options.vendor);
  const mode = options.mode ?? "default";
  if (!DISPATCH_MODES.includes(mode)) throw new PolicyError("invalid_mode", `invalid_mode: unsupported dispatch mode ${mode}`);
  if (vendor === "grok" && isAnalyzeOperation(options.operation)) {
    throw new PolicyError("mode_unsupported", `mode_unsupported: grok does not support ${options.operation}`);
  }
  if (vendor === "devin" && options.operation !== "text") {
    throw new PolicyError("mode_unsupported", "mode_unsupported: devin supports text only");
  }
  if (mode === "default") return "default";
  if (options.operation !== "text") throw new PolicyError("mode_unsupported", `mode_unsupported: ${mode} requires text operation`);
  if (vendor === "codex") {
    if (mode === "plan") throw new PolicyError("mode_unsupported", "mode_unsupported: codex plan has no approved non-sandbox CLI mapping");
    return "review";
  }
  if (vendor === "claude") return mode;
  if (vendor === "devin") return mode;
  if (vendor === "grok") {
    return mode;
  }
  return "plan";
}
export function effectiveInputProfile(options) {
  const vendor = normalizeVendor(options.vendor);
  const mode = options.mode ?? "default";
  const effectiveMode = effectiveVendorMode({ ...options, vendor, mode });
  return vendor === "agy" && effectiveMode === "plan" && mode !== "default"
    ? AGY_NATIVE_READONLY_PROFILE
    : "none";
}

// 이미지 생성 전용 CLI 옵션이 하나라도 지정되었는지 판별한다.
// 아무 옵션도 없는 기존 호출은 제어 블록과 argv를 이전과 바이트 단위로 동일하게 유지한다.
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

function aspectOrientationHint(ratio) {
  if (!ratio || ratio === "auto") return "automatic framing";
  const match = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(ratio);
  if (!match) return ratio;
  const w = Number(match[1]);
  const h = Number(match[2]);
  if (Math.abs(w - h) < 1e-6) return "square 1:1";
  return w > h ? `horizontal landscape (${ratio})` : `vertical portrait (${ratio})`;
}

// 벤더별 구독 CLI 내장 이미지 생성 도구 스키마에 맞춘 제어 지시 블록을 생성한다.
export function composeImageGenerateControl(options) {
  const vendor = normalizeVendor(options.vendor);
  const inputs = (options.inputs ?? []).map((file) => resolve(file));
  const count = vendor === "grok" ? (options.count ?? 1) : 1;
  const targets = options.imageOut ? expandImageOutputPaths(options.imageOut, count) : [];
  const ratio = options.aspectRatio;
  const lines = ["<second-opinion-image-control>"];

  if (vendor === "codex") {
    lines.push("Use ONLY the built-in `image_gen` (`image_gen.imagegen`) tool in this subscription session and generate 1 image.");
    lines.push("Do NOT invoke fallback API scripts, do NOT require `OPENAI_API_KEY`, and do NOT install external Python packages.");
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
  } else if (vendor === "grok") {
    const useEdit = inputs.length > 0;
    const toolName = useEdit ? "image_edit" : "image_gen";
    lines.push(`Use ONLY the built-in \`${toolName}\` tool in this subscription session. Do NOT call external paid HTTP APIs or install packages.`);
    if (useEdit) {
      lines.push(`Pass these exact local reference image path(s) in \`image\`: ${JSON.stringify(inputs)}.`);
    }
    if (ratio) {
      lines.push(`Set \`${toolName}\` argument \`aspect_ratio\` to "${ratio}".`);
      if (useEdit && ratio !== "auto") {
        lines.push(`Compose the output strictly in ${ratio} (${aspectOrientationHint(ratio)}) aspect ratio rather than inheriting any single reference image's framing.`);
      }
    }
    if (count > 1) {
      lines.push(`Emit ${count} parallel \`${toolName}\` tool calls in one step (give each \`image_gen\` call a distinct plain \`filename\` such as "gen_1.jpg".."gen_${count}.jpg").`);
      if (targets.length === count) {
        lines.push(`REQUIRED FILE SAVE: After all ${count} tool calls return their saved file paths, copy each generated image file directly in order to these exact ${count} absolute paths:`);
        targets.forEach((target, idx) => lines.push(`  ${idx + 1}. ${target}`));
        lines.push("Print all saved target paths in your final response.");
      }
    } else {
      lines.push(`Emit 1 \`${toolName}\` tool call.`);
      if (targets.length === 1) {
        if (!useEdit) lines.push(`Pass a plain filename (no directory) such as "${parsePath(targets[0]).name}.jpg" to \`filename\`.`);
        lines.push(`REQUIRED FILE SAVE: Copy the generated image file returned by \`${toolName}\` directly to this exact absolute path (overwrite if present): ${targets[0]}`);
        lines.push("Print the saved absolute file path in your final response.");
      }
    }
  } else if (vendor === "agy") {
    const effectiveRatio = ratio ?? "1:1";
    const seqIdx = options.imageSequenceIndex ?? 1;
    lines.push("Use the built-in `generate_image` tool (or `image-generator` subagent calling `generate_image`, powered by Nano Banana) to generate 1 image.");
    lines.push(`Set \`generate_image\` parameter \`AspectRatio\` to "${effectiveRatio}".`);
    lines.push(`Set \`generate_image\` parameter \`ImageName\` to "generated_output_${seqIdx}".`);
    if (inputs.length > 0) {
      lines.push(`Set \`generate_image\` parameter \`ImagePaths\` to ${JSON.stringify(inputs)}.`);
      lines.push(`CRITICAL ASPECT RATIO: Use \`ImagePaths\` for visual/style/subject reference only — do NOT inherit the reference image's aspect ratio; ensure \`AspectRatio\` is explicitly "${effectiveRatio}".`);
    }
    if (options.imageSequenceTotal > 1) {
      lines.push(`This call generates variation ${seqIdx} of ${options.imageSequenceTotal}.`);
    }
    if (targets.length === 1) {
      lines.push(`REQUIRED FILE SAVE: Once \`generate_image\` returns the saved artifact path, copy that generated image file directly (using shell/command copy, without installing image packages) to this exact absolute path: ${targets[0]}`);
      lines.push("Print the final saved absolute file path in your final response.");
    }
  }

  lines.push("</second-opinion-image-control>", "");
  const prefix = Buffer.from(`${lines.join("\n")}\n<user-brief>\n`, "utf8");
  const reminderLines = [
    "",
    "</user-brief>",
    "",
    "<second-opinion-image-control-reminder>",
  ];
  if (ratio && ratio !== "auto") {
    reminderLines.push(`Enforce target aspect ratio "${ratio}" (${aspectOrientationHint(ratio)}). Do not let reference images override "${ratio}".`);
  }
  if (vendor === "codex" && options.background === "transparent") {
    reminderLines.push("Ensure `transparent_background: true` is passed to `image_gen` so the PNG retains an alpha channel.");
  }
  if (targets.length > 0) {
    reminderLines.push(`Verify every required target file exists on disk before finishing: ${targets.join(", ")}`);
  }
  reminderLines.push("</second-opinion-image-control-reminder>", "");
  const suffix = Buffer.from(reminderLines.join("\n"), "utf8");
  return { prefix, suffix };
}

export function composeVendorInput(options, brief) {
  const input = Buffer.isBuffer(brief) ? brief : Buffer.from(brief);
  if (effectiveInputProfile(options) !== "none") {
    return Buffer.concat([AGY_NATIVE_READONLY_PREFIX, input, AGY_NATIVE_READONLY_SUFFIX]);
  }
  if (hasImageGenerateControls(options)) {
    const { prefix, suffix } = composeImageGenerateControl(options);
    return Buffer.concat([prefix, input, suffix]);
  }
  return input;
}
export function executableName(vendor) {
  const normalized = normalizeVendor(vendor);
  if (normalized === "agy") return "agy";
  if (normalized === "claude") return "claude";
  if (normalized === "grok") return "grok";
  if (normalized === "devin") return "devin";
  return "codex";
}
function regularFile(path) { try { return statSync(path).isFile(); } catch { return false; } }
function posixExecutable(path) {
  if (!regularFile(path)) return false;
  try { accessSync(path, constants.X_OK); return true; } catch { return false; }
}

export function resolveExecutable(vendor, options = {}) {
  const normalized = normalizeVendor(vendor);
  const name = executableName(normalized);
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const pathValue = options.pathValue ?? env.PATH ?? "";
  const separator = platform === "win32" ? ";" : ":";
  let foundChannelMixing = false;
  let foundNonExecutable = false;
  for (const entry of pathValue.split(separator).filter(Boolean)) {
    let directory;
    try {
      directory = resolve(entry.replace(/^"|"$/g, ""));
      if (!statSync(directory).isDirectory()) continue;
    } catch { continue; }
    if (platform === "win32") {
      const executable = resolve(directory, `${name}.exe`);
      if (regularFile(executable)) return executable;
      if (regularFile(resolve(directory, `${name}.cmd`)) || regularFile(resolve(directory, `${name}.bat`))) foundChannelMixing = true;
    } else {
      const executable = resolve(directory, name);
      if (posixExecutable(executable)) return executable;
      if (regularFile(executable)) foundNonExecutable = true;
      if (regularFile(resolve(directory, `${name}.cmd`)) || regularFile(resolve(directory, `${name}.bat`))) foundChannelMixing = true;
    }
  }
  if (normalized === "agy" && platform === "win32" && env.LOCALAPPDATA) {
    const fallback = resolve(env.LOCALAPPDATA, "agy", "bin", "agy.exe");
    if (regularFile(fallback)) return fallback;
  }
  if (normalized === "grok" && platform === "win32") {
    const home = env.USERPROFILE || env.HOME;
    if (home) {
      const fallback = resolve(home, ".grok", "bin", "grok.exe");
      if (regularFile(fallback)) return fallback;
    }
  }
  if (normalized === "devin" && platform === "win32" && env.LOCALAPPDATA) {
    const fallback = resolve(env.LOCALAPPDATA, "devin", "cli", "bin", "devin.exe");
    if (regularFile(fallback)) return fallback;
  }
  if (foundChannelMixing) {
    const installer = {
      codex: "official Codex install.ps1",
      agy: "official Antigravity install.ps1/sh",
      claude: "official Claude native installer",
      grok: "official Grok install.ps1 (irm https://x.ai/cli/install.ps1 | iex)",
      devin: "official Devin installer",
    }[normalized];
    throw new PolicyError("channel_mixing", `channel_mixing: only .cmd/.bat was found for ${name}; reinstall with the ${installer}`);
  }
  if (foundNonExecutable) throw new PolicyError("not_executable", `not_executable: ${name} exists but is not executable`);
  throw new PolicyError("executable_not_found", `executable_not_found: canonical ${name} executable was not found`);
}

// The caller's own configuration reaches a vendor child by several paths: hooks
// push context at lifecycle events, the CLI reads instruction files (AGENTS.md /
// CLAUDE.md) on its own, and MCP servers arrive as tool definitions that cost
// prompt whether or not the reviewer calls them. Keeping them out is a matter of
// which flags and variables this dispatcher hands over.
//
// This returns exactly that: what we pass, not what state the child ends in.
// Recording an outcome was the earlier shape and it cost far more than it was
// worth — a state vocabulary, a table of which flag "closes" which axis, and a
// test cross-checking the two, repaired five times between them. It also let the
// record overstate: a deny list we passed was written down as the thing holding
// the reviewer back, when measurement later showed the child's own policy did
// that and our list did nothing. What we handed over is a fact we own; what the
// child then did is the child's, and a reader can see the flags and judge.
//
// All five CLI vendors have invocation controls recorded here. Codex and
// Claude use host-configuration switches; Grok also supplies its harness
// environment and read-only tool controls; AGY records its explicit permission
// mode; Devin names a read-only or isolation config plus a permission mode. This function describes the planned invocation vector. Whether it was
// applied is decided at the spawn/receipt boundary.
const CLAUDE_DOC_ISOLATION_VAR = "CLAUDE_CODE_DISABLE_CLAUDE_MDS";
export function hostIsolationPlan(options) {
  const vendor = normalizeVendor(options.vendor);
  const argv = [];
  const env = {};
  if (vendor === "grok") {
    // grok's devices are its own, but they are still things this dispatcher
    // hands over, so they belong in the plan rather than being curated out of
    // it. Recording an empty plan here once told a reader that a grok review had
    // run with no tool narrowing and no harness isolation — the opposite of what
    // happened. Whether a flag is "ours" is not a judgement the record should be
    // making; it reports what was passed.
    const readOnly = isReadOnlyMode(options);
    argv.push("--permission-mode", readOnly ? "plan" : "bypassPermissions");
    if (readOnly) argv.push("--tools", "read_file,grep,list_dir", "--no-subagents");
    if (grokNeedsHarnessIsolation({ ...options, vendor })) Object.assign(env, GROK_HARNESS_ISOLATION_ENV);
    return { argv, env };
  }
  if (vendor === "agy") {
    argv.push(...(isReadOnlyMode(options) ? ["--mode", "plan"] : ["--dangerously-skip-permissions"]));
    return { argv, env };
  }
  if (vendor === "devin") {
    argv.push("--config", isReadOnlyMode(options) ? DEVIN_READONLY_CONFIG : DEVIN_ISOLATION_CONFIG, "--permission-mode", "dangerous");
    return { argv, env };
  }
  if (vendor === "codex") {
    // `hooks` is a stable feature flag: --disable hooks silences every user,
    // project, session and plugin lifecycle hook for this call only and leaves
    // plugins, skills and MCP running. Measured on codex-cli 0.153.4.
    if (blocks(options.hostHooks, options)) argv.push("--disable", "hooks");
    // The project AGENTS.md is capped by this byte budget, so zero drops it. The
    // CODEX_HOME copy is NOT covered — it loads through a different path and
    // stays in the prompt. That gap is disclosed, not silently carried.
    if (blocks(options.hostDocs, options)) argv.push("-c", "project_doc_max_bytes=0");
    return { argv, env };
  }
  if (vendor !== "claude") return { argv, env };
  // --safe-mode is one switch for six things at once (CLAUDE.md, skills,
  // plugins, hooks, MCP, custom agents), and skills cannot be opened without
  // dropping it. --disable-slash-commands is named separately because
  // `claude --help` defines it as "Disable all skills" (2.1.251) and "Disable
  // all skills and commands" (2.1.323).
  if (options.hostSkills !== "enabled") {
    argv.push("--safe-mode", "--disable-slash-commands");
    // --safe-mode is documented to set this itself, but that has never been
    // measured here, and a caller's own differently-cased copy would otherwise
    // ride along. The variable is stated rather than assumed.
    env[CLAUDE_DOC_ISOLATION_VAR] = "1";
    return { argv, env };
  }
  // With skills open the wholesale switch is gone, so the three host-config
  // levers it carried (hooks, MCP, CLAUDE.md) are restated one at a time; plugins
  // and custom agents come back with skills by design. Each of those three blocks
  // defaults to on in every mode, not only explicit plan/review, because nothing
  // else is holding host config back once --safe-mode is dropped.
  if (blocks(options.hostHooks, options, true)) argv.push("--settings", '{"disableAllHooks":true}');
  // No --mcp-config is passed, so this leaves the child with no MCP server.
  if (blocks(options.hostMcp, options, true)) argv.push("--strict-mcp-config");
  if (blocks(options.hostDocs, options, true)) env[CLAUDE_DOC_ISOLATION_VAR] = "1";
  return { argv, env };
}

// Read from the requested mode rather than the effective one. effectiveVendorMode
// throws for combinations the vendor cannot serve, and a record of what was
// handed over must never be the thing that raises — that is exactly the
// regression this shape introduced once: the receipt producer threw from inside
// the handler that was recording the failure, and the failure went unrecorded.
function isReadOnlyMode(options) {
  return options.mode === "plan" || options.mode === "review";
}

// A caller's explicit switch wins; otherwise explicit plan/review modes block and the
// full-access default does not. `skillsOpen` forces the blocking default in
// every mode, for the branch that has dropped the one switch that used to cover
// it regardless of mode.
function blocks(requested, options, skillsOpen = false) {
  if (requested === "allowed") return false;
  if (requested === "blocked") return true;
  return skillsOpen || options.mode === "plan" || options.mode === "review";
}

// claude's document lever is an environment variable rather than a flag, so it
// cannot ride in the argv. The dispatcher owns the name on every claude call —
// not only where it sets a value — because Windows resolves environment names
// case-insensitively: a caller's `claude_code_disable_claude_mds=0` left in
// place would be read by the child while the receipt recorded that we had
// passed `=1`, and an inner dispatch would inherit an outer `=1` on a call that
// deliberately left documents open.
export function applyVendorHostIsolationEnv(env = {}, options = {}) {
  if (normalizeVendor(options.vendor) !== "claude") return env;
  return applyForcedIsolationEnv(env, [CLAUDE_DOC_ISOLATION_VAR], hostIsolationPlan(options).env);
}

// The permission mode the dispatcher asks claude for. A child that reports a
// different one at start did not honor the request (a host setting can block it).
export const CLAUDE_BYPASS_MODE = "bypassPermissions";

// True when a claude argv asks the child for bypassPermissions, by either route
// the dispatcher uses: the explicit permission mode or the skip-permissions flag.
export function claudeRequestsBypass(argv) {
  return argv.includes("--dangerously-skip-permissions")
    || argv.some((value, index) => value === "--permission-mode" && argv[index + 1] === CLAUDE_BYPASS_MODE);
}

// The tool surface for a claude call. `default` is the general-purpose call and
// must be able to do the work, not just describe it; explicit plan/review are
// the restricted ones. No sandbox, worktree, or rewritten cwd is used as the
// permission model — the vendor runs in the caller's real --cwd, and this
// allowlist is what narrows the built-in tools.
//
// Deny rules match only direct command shapes. They intentionally do not parse
// nested programs, git options before the subcommand, or arbitrary shell code.
const REVIEW_DENIED_GIT = ["push", "reset", "clean", "checkout", "restore", "switch", "rm", "commit", "merge", "rebase"];
const REVIEW_DENIED_DELETE = ["Remove-Item", "rm", "del", "ri", "erase", "rd", "rmdir"];
export function reviewerShellDenyRules() {
  const rules = [];
  const commands = [
    ...REVIEW_DENIED_GIT.map((word) => `git ${word}`),
    "git branch -d", "git branch -D", "git stash push", "git stash pop",
    "git stash apply", "git stash drop", "git stash clear",
    // Git runs an option-led stash (`-u`, `-k`, `-m …`) as `stash push`. One prefix also
    // denies the read-only `-h`/`--help`/`--version`; enumerating the mutating options
    // instead would cost ~8.7K argv characters. `git help stash` stays open.
    "git stash -", "git stash save", "git stash branch", "git branch --delete",
  ];
  // A bare stash and the named mutators are denied. List/show stay available.
  const prefixes = ["", "& ", "&", "*; ", "*;", "*| ", "*|", "*; & ", "*;&", "*| & ", "*|&"];
  for (const tool of ["PowerShell", "Bash"]) {
    for (const command of commands) {
      for (const prefix of prefixes) {
        // A word boundary matters: merge-base/tree and commit-graph are reads.
        if (command === "git merge" || command === "git commit") {
          for (const suffix of ["", " *", ";*", "|*"]) rules.push(`${tool}(${prefix}${command}${suffix})`);
        } else rules.push(`${tool}(${prefix}${command}*)`);
      }
    }
    for (const prefix of prefixes) rules.push(`${tool}(${prefix}git stash)`);
    for (const command of REVIEW_DENIED_DELETE) {
      if (tool === "Bash" && !["rm", "rmdir"].includes(command)) continue;
      for (const prefix of prefixes) rules.push(`${tool}(${prefix}${command}*)`);
    }
  }
  return rules;
}
//
// The explicit tool list removes Write/Edit/Agent. When a shell is present,
// bypassPermissions lets reads, tests and file writes run without approval.
// The direct destructive shapes above are denied; the brief instructs against
// the remaining shell actions and worktree observation reports most changes
// afterwards, with the blind spots --help lists.
// With host skills and MCP enabled, --tools still limits only built-in tools:
// caller MCP tools can also execute without approval while the shell is open.
export function claudeToolArgv(options) {
  if (!isReadOnlyMode(options)) return ["--dangerously-skip-permissions", "--tools=default"];
  const shell = options.hostShell ?? "open";
  const tools = ["Read", "Glob", "Grep"];
  // Both shell names are listed because the registered one is platform
  // dependent: measured on claude 2.1.251 for Windows, naming only Bash leaves
  // the child with no shell at all — PowerShell is what registers.
  if (shell === "open") tools.push("Bash", "PowerShell");
  if (options.hostSkills === "enabled") tools.push("Skill");
  const argv = [`--tools=${tools.join(",")}`];
  // Naming a shell tool alone is insufficient in a headless child. The explicit
  // tool list still controls which built-in tools are offered.
  if (shell === "open") argv.push("--permission-mode", CLAUDE_BYPASS_MODE);
  if (shell === "open") argv.push("--disallowed-tools", reviewerShellDenyRules().join(","));
  return argv;
}

function hostIsolationFor(options, vendor = normalizeVendor(options.vendor)) {
  const plan = hostIsolationPlan({ ...options, vendor });
  return {
    argv: vendor === "claude"
      ? [...plan.argv, ...claudeToolArgv({ ...options, vendor })]
      : [...plan.argv],
    env: Object.entries(plan.env).map(([name, value]) => `${name}=${value}`),
  };
}

// This is a policy-plan query. It deliberately stays non-throwing because
// failure receipts may ask it about a combination that cannot reach a child.
export function hostIsolationRecord(options) {
  const vendor = normalizeVendor(options.vendor);
  try { effectiveVendorMode({ ...options, vendor }); } catch { return { argv: [], env: [] }; }
  return hostIsolationFor({ ...options, vendor }, vendor);
}

// Build the executable argv and the receipt projection in the same operation.
// `assemble` is the only insertion point for isolation argv, so the record
// cannot omit or duplicate a run without changing this returned object itself.
export function buildVendorInvocation(options) {
  const vendor = normalizeVendor(options.vendor);
  if (!VENDORS.includes(vendor)) {
    throw new PolicyError("invalid_vendor", `invalid_vendor: unsupported vendor ${String(options.vendor)}`);
  }
  const { operation, model, effort } = options;
  const effectiveMode = effectiveVendorMode({ ...options, vendor });
  const inputs = options.inputs ?? [];
  const isGitRepo = options.isGitRepo ?? true;
  const hostIsolation = hostIsolationFor({ ...options, vendor }, vendor);
  const assemble = (before, after = []) => ({
    argv: [...before, ...hostIsolation.argv, ...after],
    hostIsolation,
  });
  if (vendor === "codex") {
    if (codexNeedsAppServer({ ...options, vendor })) {
      return assemble(["app-server"], ["--stdio"]);
    }
    // `exec review` picks a review workflow, not a permission level — unlike the
    // Claude branch below, nothing here narrows what the vendor may touch. The
    // Codex CLI has no tool allowlist; it restricts only through its sandbox (the
    // config's `sandbox_mode`, or `codex exec -s read-only`; codex-cli 0.169.0's
    // `exec review` takes no `-s`), which this project does not set, so a --mode review call
    // still runs at whatever `sandbox_mode` the user's config sets. Measured: a
    // review dispatch recorded `sandbox: danger-full-access`. Callers must treat
    // the brief and post-call worktree observation as the guards here.
    const before = effectiveMode === "review" ? ["exec", "review"] : ["exec"];
    const after = [];
    if (operation === "image-generate") after.push("-s", "workspace-write");
    if (!isGitRepo) after.push("--skip-git-repo-check");
    if (model) after.push("-m", model);
    if (effort) after.push("-c", `model_reasoning_effort="${effort}"`);
    if (isAnalyzeOperation(operation)) for (const input of inputs) after.push("-i", input);
    after.push("-");
    return assemble(before, after);
  }
  if (vendor === "grok") {
    if (isAnalyzeOperation(operation)) {
      throw new PolicyError("mode_unsupported", `mode_unsupported: grok does not support ${operation}`);
    }
    if (!options.brief) {
      throw new PolicyError("invalid_mode", "invalid_mode: grok requires a brief file path");
    }
    const promptPath = resolve(options.grokPromptFile ?? options.brief);
    const before = ["--prompt-file", promptPath, "--output-format", "json"];
    if (model) before.push("-m", model);
    if (effort) before.push("--effort", effort);
    if (options.cwd) before.push("--cwd", options.cwd);
    // Grok CLI 데몬 세션 생성기는 additionalDirectories(--add-dir)를 지원하지 않고
    // "additionalDirectories is not supported: a session works only in its cwd" 오류로 거부하므로 --cwd만 전달한다.
    // default stays bypassPermissions (headless, no prompt). plan/review use
    // native `plan` as a floor: --tools names that all miss fail-open, and
    // bypassPermissions would then approve writes. Measured grok 1.0.5.
    return assemble(before);
  }
  if (vendor === "devin") {
    if (operation !== "text") {
      throw new PolicyError("mode_unsupported", "mode_unsupported: devin supports text only");
    }
    if (!options.brief) {
      throw new PolicyError("invalid_mode", "invalid_mode: devin requires a brief file path");
    }
    if (!options.devinTranscript) {
      throw new PolicyError("invalid_mode", "invalid_mode: devin requires an internal transcript path");
    }
    const before = ["--prompt-file", resolve(options.brief)];
    if (model) before.push("--model", model);
    before.push("--export", options.devinTranscript);
    return assemble(before, ["--respect-workspace-trust", "false", "-p"]);
  }
  if (vendor === "claude") {
    // A call that asks for bypassPermissions reads the child's own start event to
    // learn which permission mode actually applied, so it needs the event stream.
    // Every other claude call keeps the single json result.
    const stream = claudeRequestsBypass(hostIsolation.argv);
    return assemble([
      "-p",
      "--model", model,
      "--effort", effort,
      "--output-format", stream ? "stream-json" : "json",
      ...(stream ? ["--verbose"] : []),
      "--no-session-persistence",
    ]);
  }
  // --dangerously-skip-permissions: headless agy cannot prompt for tool
  // permissions, so it auto-DENIES them ("jetski: no output produced — a tool
  // required the ... permission that headless mode cannot prompt for"). In default
  // mode, without this, a brief that makes agy use a tool needing that permission
  // (reading a file, for example) can end the turn with no output (plan/review
  // use --mode plan instead). This grants the full-access posture
  // codex runs when its own sandbox_mode config allows it — symmetric, and
  // the accepted policy for a single-user dev machine. The flag is assembled
  // here, never exposed on the orchestrator's shell line, so a host command
  // classifier never sees it (that is the point of mechanical dispatch).
  // --print-timeout: agy's print mode has its OWN timeout, default 5m0s
  // (`agy --help`). Without a forwarded bound, any job longer
  // than 5 minutes is killed by agy itself long before the dispatcher's own
  // timeout (default 3600s) would act — and it exits 1, not 124, so it does not even look like a timeout.
  // Measured: a review lens died 4x in a row at 304-306s with exit 1 and zero
  // output, while lighter slots in the same window finished at 111s; shrinking
  // the brief changed nothing because the brief was never the variable.
  // Propagating our own timeout keeps the two bounds coherent instead of
  // letting the shorter, invisible one win. A fixed constant would drift apart
  // again, so it is derived, not hardcoded.
  if (vendor !== "agy") {
    throw new PolicyError("invalid_vendor", `invalid_vendor: unsupported vendor ${String(options.vendor)}`);
  }
  const after = [];
  if (Number.isInteger(options.timeout) && options.timeout > 0) {
    after.push("--print-timeout", `${options.timeout}s`);
  }
  if (model) after.push("--model", model);
  // agy 1.1.26 split reasoning effort out of the model name: a resolved model
  // without effort now exits 1 with `requires --effort (available: low,
  // medium, high)`, while the older `-high` suffix still resolves. Forward the
  // slug and effort as they arrive; dispatch.mjs has already refused a tailed ID plus
  // --effort — rewriting the slug here would hide which spelling the vendor honoured.
  // (A version-less `gemini` without --effort has already become gemini-4-hydrogen-high
  // in dispatch.mjs's name resolution; with --effort low|medium|high it arrives as a
  // base ID plus effort.)
  if (effort) after.push("--effort", effort);
  const extraAgyDirs = isAnalyzeOperation(operation)
    ? inputs.map((input) => dirname(input))
    : operation === "image-generate"
      ? [
        ...inputs.map((input) => dirname(input)),
        ...(options.imageOut ? [dirname(options.imageOut)] : []),
      ]
      : [];
  const directories = [options.cwd, ...extraAgyDirs].filter(Boolean);
  const seen = new Set();
  for (const directory of directories) {
    const key = process.platform === "win32" ? resolve(directory).toLowerCase() : resolve(directory);
    if (!seen.has(key)) { seen.add(key); after.push("--add-dir", directory); }
  }
  return assemble([], after);
}

export function buildVendorArgv(options) {
  return buildVendorInvocation(options).argv;
}

// --- caller-scoped enforcement reference (see references/enforcement.md) ---
// second-opinion itself never calls detectDirectInference — a broker does not
// block. This is the copyable detection logic a caller's own PreToolUse hook
// uses to keep codex/agy/grok calls routed through its dispatcher.
//
// Model: DEFAULT-DENY. Vendor CLIs run model inference on far more entry
// points than "exec" alone — bare `codex`, `codex "prompt"`, `review`/
// `resume`/`fork`, or any of INFERENCE_FLAGS below; agy defaults to inference
// on any invocation without an explicit management subcommand. A deny-list
// keyed on "exec" alone misses most of these (that was this file's own
// earlier gap). Here, each command of a shell line passes if a help/version
// token appears before its "--", whatever else it carries. Otherwise an
// inference-only flag (INFERENCE_FLAGS) anywhere in it blocks it, even beside a
// management subcommand (`codex -m x login` is inference). Otherwise it is
// blocked UNLESS it holds only info flags or its subcommand is on an explicit
// management allowlist (`codex sandbox <cmd>` is judged by the command it carries,
// and `codex cloud exec` is inference). A false
// negative (inference slips through undetected) is worse than a false
// positive (an unusual management command nags) — bias accordingly if you
// extend this.
//
// Threat model is ACCIDENT PREVENTION — stopping habitual/careless direct
// calls — not a determined adversary. Disclosed static-parser limits: shell
// aliases (`Set-Alias cx codex`), PowerShell -EncodedCommand (base64), and
// calls hidden inside script files are not detected. See enforcement.md
// "한계" for the full disclosure.
//
// Management allowlists below reflect `codex --help` (0.144.1),
// `agy --help` (1.1.26), and `grok --help` (1.0.5) as installed — re-derive if
// the CLIs change.
const CODEX_MANAGEMENT = new Set([
  "login", "logout", "mcp", "mcp-server", "plugin", "app", "app-server",
  "remote-control", "exec-server", "completion", "update", "doctor",
  "sandbox", "debug", "apply", "a", "archive", "delete", "unarchive",
  "features", "help", "cloud",
]);
const AGY_MANAGEMENT = new Set([
  "agent", "agents", "changelog", "help", "install", "models",
  "plugin", "plugins", "update",
]);
const GROK_MANAGEMENT = new Set([
  "login", "logout", "models", "version", "v", "help", "dashboard", "update",
]);
const MANAGEMENT = { codex: CODEX_MANAGEMENT, agy: AGY_MANAGEMENT, grok: GROK_MANAGEMENT };

// Flags that alone mean inference regardless of subcommand position, checked after
// the help pass (fixes
// variadic ordering like `codex -i x.png` with no explicit subcommand).
// codex -p/--profile is a config profile usable with management commands too
// — a neutral value flag, NOT inference. agy -p is --print (inference).
const INFERENCE_FLAGS = {
  codex: new Set(["-i", "--image", "-m", "--model", "-a", "--ask-for-approval", "--search", "--oss"]),
  agy: new Set(["-p", "--print", "--prompt", "-i", "--prompt-interactive", "-c", "--continue", "--conversation"]),
  grok: new Set(["-p", "--single", "--prompt-file", "--prompt-json"]),
};

// Flags that take a value — skip the flag AND its value when hunting for the
// subcommand, so a value isn't misread as a management subcommand (e.g.
// `codex -C review doctor`). Grok's --prompt-file/--prompt-json are also in
// INFERENCE_FLAGS, which is checked first.
const VALUE_FLAGS = {
  codex: new Set([
    "-c", "--config", "-C", "--cd", "--add-dir", "-s", "--sandbox",
    "-p", "--profile", "--remote", "--remote-auth-token-env",
    "--local-provider", "--enable", "--disable",
  ]),
  agy: new Set(["--add-dir", "--agent", "--effort", "--log-file", "--mode", "--model", "--project", "--print-timeout"]),
  grok: new Set([
    "-m", "--model", "--cwd", "--output-format", "--prompt-file", "--prompt-json",
    "--tools", "--disallowed-tools", "--permission-mode", "--effort",
    "--reasoning-effort", "--max-turns", "--sandbox", "--allow", "--deny",
    "-s", "--session-id", "-r", "--resume",
  ]),
};

// `-v` covers both `-v`/`-V` because membership is tested via a lowercasing
// helper — do not add uppercase variants.
const PURE_INFO_FLAGS = new Set(["--version", "-version", "-v", "--help", "-h", "-help"]);
const HELP_FLAGS = new Set(["--help", "-h", "-help", "--version", "-version", "-v"]);

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const TRANSPARENT_WRAPPERS = new Set(["timeout", "env", "nice", "nohup", "stdbuf", "time", "command", "&"]);
const SHELL_WRAPPERS = new Set(["bash", "sh", "zsh", "cmd", "cmd.exe", "powershell", "pwsh", "powershell.exe", "pwsh.exe"]);
// Windows `start`/`Start-Process` is intentionally NOT parsed here — its
// title/-FilePath/-ArgumentList grammar produced collateral false positives
// (e.g. `start "codex" notepad` blocking an unrelated command). Disclosed
// limit: a codex call routed through `start` is not detected.
const PACKAGE_RUNNERS = new Set(["npx", "pnpx", "pnpm", "yarn", "bunx", "npm", "bun"]);
const RUNNER_EXEC_SUBCMDS = new Set(["exec", "x", "dlx"]);

function stripEq(token) { return String(token).split("=")[0].toLowerCase(); }

/** Strip heredoc bodies (data, not commands): <<EOF / <<-EOF, quoted or
 *  hyphenated/dotted delimiters, multiple heredocs per line. Excludes `<<<`
 *  here-strings. Not quote/comment aware (disclosed limit). */
function stripHeredocBodies(command) {
  const lines = command.replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  const DECL = /(?<!<)<<(?!<)(-?)\s*(['"]?)([A-Za-z_][-.A-Za-z0-9_]*)\2/g;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    out.push(line);
    const decls = [];
    let m;
    DECL.lastIndex = 0;
    while ((m = DECL.exec(line)) !== null) decls.push({ delim: m[3], dash: m[1] === "-" });
    i += 1;
    for (const { delim, dash } of decls) {
      const matches = (l) => (dash ? l.replace(/^\t+/, "") : l) === delim;
      while (i < lines.length && !matches(lines[i])) i += 1;
      i += 1;
    }
  }
  return out.join("\n");
}

function tokenizeShell(command) {
  const segments = [[]];
  let token = "";
  let quote = null;
  const pushToken = () => { if (token !== "") segments.at(-1).push(token); token = ""; };
  const split = () => { pushToken(); if (segments.at(-1).length > 0) segments.push([]); };
  for (let i = 0; i < command.length; i += 1) {
    const char = command[i];
    if (quote) {
      if (char === quote) quote = null;
      else if (char === "\\" && quote === '"' && ["\\", '"'].includes(command[i + 1])) token += command[++i];
      else token += char;
      continue;
    }
    if (char === '"' || char === "'") { quote = char; continue; }
    if (/\s/.test(char)) { if (char === "\n" || char === "\r") split(); else pushToken(); continue; }
    if (char === ";" || char === "|" || char === "&") {
      split();
      if ((char === "|" || char === "&") && command[i + 1] === char) i += 1;
      continue;
    }
    if (char === "<" || char === ">") { pushToken(); continue; }
    token += char;
  }
  pushToken();
  return segments.filter((segment) => segment.length > 0);
}

function commandBase(token) {
  return basename(String(token).replace(/^&\s*/, "").replace(/\\/g, "/").replace(/^"|"$/g, "")).toLowerCase();
}
function execBase(token) { return commandBase(token).replace(/\.(exe|cmd|bat|ps1)$/, ""); }

function vendorFromCommand(token) {
  const normalized = String(token).trim().replace(/^&\s*/, "").replace(/^"|"$/g, "").toLowerCase();
  if (/^\$\{?codex\}?$/.test(normalized)) return "codex";
  if (/^\$\{?agy\}?$/.test(normalized)) return "agy";
  if (/^\$\{?grok\}?$/.test(normalized)) return "grok";
  const base = execBase(normalized);
  return base === "codex" || base === "agy" || base === "grok" ? base : null;
}

/** Reduce an npm-style package spec to its bare vendor name: @scope/codex@1 -> codex */
function packageVendor(token) {
  const spec = String(token).replace(/^@[^/]+\//, "").replace(/@[^@]*$/, "");
  const base = execBase(spec).replace(/\.(js|mjs)$/, "");
  return base === "codex" || base === "agy" || base === "grok" ? base : null;
}

function skipToCommand(tokens) {
  let index = 0;
  while (ASSIGNMENT.test(tokens[index] ?? "")) index += 1;
  while (index < tokens.length && TRANSPARENT_WRAPPERS.has(execBase(tokens[index]))) {
    const wrapper = execBase(tokens[index++]);
    while (index < tokens.length) {
      const value = tokens[index];
      if (value === "--") { index += 1; break; }
      const consumesNext = {
        timeout: ["-s", "--signal", "-k", "--kill-after"],
        env: ["-u", "--unset", "-C", "--chdir", "-S", "--split-string"],
        nice: ["-n", "--adjustment"],
        stdbuf: ["-i", "--input", "-o", "--output", "-e", "--error"],
        time: ["-f", "--format", "-o", "--output"],
      }[wrapper]?.includes(value);
      if (consumesNext) { index += 2; continue; }
      if (ASSIGNMENT.test(value) || value.startsWith("-") || /^\d+(?:\.\d+)?[smhd]?$/.test(value)) { index += 1; continue; }
      break;
    }
    while (ASSIGNMENT.test(tokens[index] ?? "")) index += 1;
  }
  return index;
}

function shellPayload(tokens, index) {
  const shell = commandBase(tokens[index]);
  if (!SHELL_WRAPPERS.has(shell)) return null;
  const rest = tokens.slice(index + 1);
  if (shell === "cmd" || shell === "cmd.exe") {
    const marker = rest.findIndex((value) => ["/c", "/k"].includes(value.toLowerCase()));
    return marker >= 0 ? rest.slice(marker + 1).join(" ") : null;
  }
  // bash/sh/zsh -c/-lc ; powershell/pwsh -Command/-c. -EncodedCommand is base64 (disclosed limit).
  const marker = rest.findIndex((value) => ["-c", "-lc", "-command", "--command"].includes(value.toLowerCase()));
  return marker >= 0 ? rest.slice(marker + 1).join(" ") : null;
}

function packageRunnerTarget(tokens, start) {
  const runner = execBase(tokens[start]);
  if (!PACKAGE_RUNNERS.has(runner)) return null;
  let i = start + 1;
  while (i < tokens.length) {
    const t = tokens[i];
    if (t === "--") { i += 1; continue; }
    if (t.startsWith("-")) { i += 1; continue; }
    if (RUNNER_EXEC_SUBCMDS.has(t.toLowerCase())) { i += 1; continue; }
    break; // first real package spec (or `run <script>`, which packageVendor rejects)
  }
  if (i >= tokens.length) return null;
  const vendor = packageVendor(tokens[i]);
  return vendor ? [vendor, ...tokens.slice(i + 1)] : null;
}

/** Index of the first positional token (skipping flags and neutral value pairs). */
function firstPositionalIndex(args, valueFlags) {
  let i = 0;
  while (i < args.length) {
    const t = args[i];
    if (t === "--") return i + 1;
    if (t.startsWith("-") || t.startsWith("/")) {
      if (valueFlags.has(stripEq(t)) && !t.includes("=")) i += 2;
      else i += 1;
      continue;
    }
    return i;
  }
  return args.length;
}

function classifyVendorArgs(vendor, args, depth) {
  const mgmt = MANAGEMENT[vendor];
  const inferFlags = INFERENCE_FLAGS[vendor];
  const valueFlags = VALUE_FLAGS[vendor];

  // A help/version token in the option region (before `--`) is not flagged as
  // inference; a token that is really the value of an earlier option is not told apart.
  const optionRegion = (() => {
    const end = args.indexOf("--");
    return end === -1 ? args : args.slice(0, end);
  })();
  if (optionRegion.some((t) => HELP_FLAGS.has(stripEq(t)))) return null;

  // An inference-only session flag anywhere → inference.
  if (args.some((t) => inferFlags.has(stripEq(t)))) return vendor;

  const pi = firstPositionalIndex(args, valueFlags);
  const positional = pi < args.length ? args[pi] : null;

  if (positional === null) {
    const nonEmpty = args.filter((t) => t !== "");
    if (nonEmpty.length > 0 && nonEmpty.every((t) => PURE_INFO_FLAGS.has(stripEq(t)))) return null;
    return vendor; // bare interactive, or only neutral flags → inference
  }

  const sub = positional.toLowerCase();
  const after = args.slice(pi + 1);

  if (mgmt.has(sub)) {
    // Command-carrier: `codex sandbox <cmd…>` runs cmd in a sandbox.
    if (vendor === "codex" && sub === "sandbox") {
      const carried = after[0] === "--" ? after.slice(1) : after;
      return carried.length ? detectDirectInference(carried.join(" "), depth + 1) : null;
    }
    // `codex cloud exec` submits an inference task; other cloud verbs are mgmt.
    if (vendor === "codex" && sub === "cloud") {
      const npi = firstPositionalIndex(after, valueFlags);
      const next = npi < after.length ? after[npi].toLowerCase() : null;
      return next === "exec" ? vendor : null;
    }
    return null; // management → pass
  }

  // Non-management subcommand (exec/e/review/resume/fork/…) or bare prompt.
  // Exception: `codex exec --help` — subcommand help, no inference.
  if (after.length > 0 && after.every((t) => PURE_INFO_FLAGS.has(stripEq(t)))) return null;
  return vendor;
}

function detectSegment(tokens, depth) {
  const index = skipToCommand(tokens);
  if (index >= tokens.length) return null;

  const nested = shellPayload(tokens, index);
  if (nested && depth < 4) return detectDirectInference(nested, depth + 1);

  const viaRunner = packageRunnerTarget(tokens, index);
  if (viaRunner) return classifyVendorArgs(viaRunner[0], viaRunner.slice(1), depth);

  const vendor = vendorFromCommand(tokens[index]);
  if (!vendor) return null;
  return classifyVendorArgs(vendor, tokens.slice(index + 1), depth);
}

// Return "codex" | "agy" | "grok" if `command` directly invokes a vendor CLI for
// model inference (default-deny; management subcommands pass), else null.
export function detectDirectInference(command, depth = 0) {
  if (typeof command !== "string") return null;
  const source = depth === 0 ? stripHeredocBodies(command) : command;
  for (const segment of tokenizeShell(source)) {
    const vendor = detectSegment(segment, depth);
    if (vendor) return vendor;
  }
  return null;
}
