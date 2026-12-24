import { basename } from "node:path";

const PURE_INFO_FLAGS = new Set(["--version", "-version", "-v", "--help", "-h", "-help"]);
const HELP_FLAGS = new Set(["--help", "-h", "-help", "--version", "-version", "-v"]);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const TRANSPARENT_WRAPPERS = new Set(["timeout", "env", "nice", "nohup", "stdbuf", "time", "command", "&"]);
const SHELL_WRAPPERS = new Set(["bash", "sh", "zsh", "cmd", "cmd.exe", "powershell", "pwsh", "powershell.exe", "pwsh.exe"]);
const PACKAGE_RUNNERS = new Set(["npx", "pnpx", "pnpm", "yarn", "bunx", "npm", "bun"]);
const RUNNER_EXEC_SUBCMDS = new Set(["exec", "x", "dlx"]);

function stripEq(token) {
  return String(token).split("=")[0].toLowerCase();
}

/** Strip heredoc bodies (data, not commands): <<EOF / <<-EOF, quoted or
 *  hyphenated/dotted delimiters, multiple heredocs per line. Excludes `<<<`
 *  here-strings. Not quote/comment aware (disclosed limit). */
export function stripHeredocBodies(command) {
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

export function tokenizeShell(command) {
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

function execBase(token) {
  return commandBase(token).replace(/\.(exe|cmd|bat|ps1)$/, "");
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
  const marker = rest.findIndex((value) => ["-c", "-lc", "-command", "--command"].includes(value.toLowerCase()));
  return marker >= 0 ? rest.slice(marker + 1).join(" ") : null;
}

/** Index of the first positional token (skipping flags and neutral value pairs). */
export function firstPositionalIndex(args, valueFlags) {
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

export function createDirectInferenceDetector(getSpecs) {
  const findSpecByCommand = (token, specs) => {
    const normalized = String(token).trim().replace(/^&\s*/, "").replace(/^"|"$/g, "").toLowerCase();
    for (const spec of specs) {
      if (spec.variablePattern?.test(normalized)) return spec;
    }
    const base = execBase(normalized);
    for (const spec of specs) {
      if (spec.commandNames.includes(base)) return spec;
    }
    return null;
  };

  const findSpecByPackage = (token, specs) => {
    const specText = String(token).replace(/^@[^/]+\//, "").replace(/@[^@]*$/, "");
    const base = execBase(specText).replace(/\.(js|mjs)$/, "");
    for (const spec of specs) {
      if (spec.commandNames.includes(base)) return spec;
    }
    return null;
  };

  const packageRunnerTarget = (tokens, start, specs) => {
    const runner = execBase(tokens[start]);
    if (!PACKAGE_RUNNERS.has(runner)) return null;
    let i = start + 1;
    while (i < tokens.length) {
      const t = tokens[i];
      if (t === "--") { i += 1; continue; }
      if (t.startsWith("-")) { i += 1; continue; }
      if (RUNNER_EXEC_SUBCMDS.has(t.toLowerCase())) { i += 1; continue; }
      break;
    }
    if (i >= tokens.length) return null;
    const spec = findSpecByPackage(tokens[i], specs);
    return spec ? [spec, ...tokens.slice(i + 1)] : null;
  };

  const classifyArgs = (spec, args, depth) => {
    const optionRegion = (() => {
      const end = args.indexOf("--");
      return end === -1 ? args : args.slice(0, end);
    })();
    if (optionRegion.some((t) => HELP_FLAGS.has(stripEq(t)))) return null;
    if (args.some((t) => spec.inferenceFlags.has(stripEq(t)))) return spec.vendor;

    const pi = firstPositionalIndex(args, spec.valueFlags);
    const positional = pi < args.length ? args[pi] : null;
    if (positional === null) {
      const nonEmpty = args.filter((t) => t !== "");
      if (nonEmpty.length > 0 && nonEmpty.every((t) => PURE_INFO_FLAGS.has(stripEq(t)))) return null;
      return spec.vendor;
    }

    const sub = positional.toLowerCase();
    const after = args.slice(pi + 1);
    if (spec.management.has(sub)) {
      if (typeof spec.classifyManagementSubcommand === "function") {
        return spec.classifyManagementSubcommand(sub, after, {
          depth,
          detect: (cmd, nextDepth) => detect(cmd, nextDepth),
          firstPositionalIndex: (list) => firstPositionalIndex(list, spec.valueFlags),
        });
      }
      return null;
    }
    if (after.length > 0 && after.every((t) => PURE_INFO_FLAGS.has(stripEq(t)))) return null;
    return spec.vendor;
  };

  const detectSegment = (tokens, depth, specs) => {
    const index = skipToCommand(tokens);
    if (index >= tokens.length) return null;

    const nested = shellPayload(tokens, index);
    if (nested && depth < 4) return detect(nested, depth + 1);

    const viaRunner = packageRunnerTarget(tokens, index, specs);
    if (viaRunner) return classifyArgs(viaRunner[0], viaRunner.slice(1), depth);

    const spec = findSpecByCommand(tokens[index], specs);
    if (!spec) return null;
    return classifyArgs(spec, tokens.slice(index + 1), depth);
  };

  const detect = (command, depth = 0) => {
    if (typeof command !== "string") return null;
    const specs = getSpecs();
    const source = depth === 0 ? stripHeredocBodies(command) : command;
    for (const segment of tokenizeShell(source)) {
      const vendor = detectSegment(segment, depth, specs);
      if (vendor) return vendor;
    }
    return null;
  };

  return detect;
}
