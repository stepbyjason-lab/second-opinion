import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

const WORKTREE_PRESERVATION_LOG = "worktree-preservations.jsonl";

function gitObservation(cwd, args, { optional = false } = {}) {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "buffer",
    shell: false,
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw new Error(`git ${args[0]}: ${result.error.message}`);
  if (result.status !== 0 && !optional) {
    throw new Error(`git ${args[0]}: ${result.stderr?.toString("utf8").trim() ?? result.status}`);
  }
  if (result.status !== 0 && args[1] === "--show-toplevel" && !/not a git repository/i.test(result.stderr?.toString("utf8") ?? "")) {
    throw new Error(`git ${args[0]}: ${result.stderr?.toString("utf8").trim() ?? result.status}`);
  }
  return result.status === 0 ? result.stdout : null;
}

function observationError(error) {
  return { status: "failed", reason: String(error?.message ?? error).replace(/[\r\n]+/g, " ") };
}

function retainObservationFailure(error, snapshots) {
  return { ...observationError(error), ...(snapshots ? { preservationRoot: snapshots } : {}) };
}

export function appendWorktreePreservationLog(options, observation) {
  const snapshots = observation?.status === "changed"
    ? observation.paths.filter((row) => row.beforePath).map((row) => row.beforePath)
    : observation?.status === "failed" && observation.preservationRoot
      ? [observation.preservationRoot]
      : [];
  if (!snapshots.length) return observation;
  const logPath = join(homedir(), ".second-opinion", WORKTREE_PRESERVATION_LOG);
  try {
    mkdirSync(dirname(logPath), { recursive: true });
    appendFileSync(logPath, `${JSON.stringify({ ts: new Date().toISOString(), cwd: options.cwd, status: observation.status, snapshots })}\n`);
    return { ...observation, preservationLog: logPath };
  } catch (error) {
    return { ...observation, preservationLogError: String(error?.message ?? error).replace(/[\r\n]+/g, " ") };
  }
}

function worktreeBytes(root, name) {
  const filePath = resolve(root, name);
  try {
    const stat = lstatSync(filePath);
    if (stat.isFile()) return readFileSync(filePath);
    if (stat.isSymbolicLink()) return Buffer.from(readlinkSync(filePath));
    // A directory has no file bytes to preserve: it is a nested repository or
    // submodule boundary, or a path that used to be a file.
    if (stat.isDirectory()) return null;
    throw new Error(`unsupported worktree entry: ${name}`);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function observationPathKey(name) {
  return process.platform === "win32" ? name.toLowerCase() : name;
}

function worktreeState(root, snapshots = null, excluded = () => false) {
  const status = new Map();
  for (const line of gitObservation(root, ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"])
    .toString("utf8").split("\0").filter(Boolean)) {
    const name = line.slice(3);
    if (!excluded(name) && !name.endsWith("/")) status.set(name, line.slice(0, 2));
  }
  const index = new Map();
  for (const line of gitObservation(root, ["ls-files", "-s", "-z"]).toString("utf8").split("\0").filter(Boolean)) {
    const separator = line.indexOf("\t");
    const name = line.slice(separator + 1);
    if (!excluded(name)) {
      // A conflicted path has multiple index stages. Preserve all of them so a
      // change to an earlier stage cannot disappear behind the last stage.
      const entry = line.slice(0, separator);
      index.set(name, index.has(name) ? `${index.get(name)}\0${entry}` : entry);
    }
  }
  // Git can report a submodule's dirty interior as a status row. Its contents
  // belong to another repository; only a changed gitlink in the index counts.
  for (const name of status.keys()) {
    const filePath = resolve(root, name);
    try {
      if (lstatSync(filePath).isDirectory() || index.get(name)?.startsWith("160000 ")) status.delete(name);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  const files = new Map();
  if (snapshots) {
    for (const name of new Set([...status.keys(), ...index.keys()])) {
      const indexEntry = index.get(name);
      if (!status.has(name) && indexEntry && !indexEntry.startsWith("160000 ")) {
        // A clean tracked file can be rebuilt from its committed blob on demand.
        // Do not copy thousands of unchanged files before the child starts.
        const bytes = worktreeBytes(root, name);
        files.set(name, bytes ? { blob: indexEntry.split(" ")[1], sha256: createHash("sha256").update(bytes).digest("hex") } : null);
        continue;
      }
      if (indexEntry?.startsWith("160000 ")) continue;
      const bytes = worktreeBytes(root, name);
      if (!bytes) {
        files.set(name, null);
        continue;
      }
      const snapshot = join(snapshots, `${files.size}.bin`);
      writeFileSync(snapshot, bytes);
      files.set(name, { sha256: createHash("sha256").update(bytes).digest("hex"), snapshot });
    }
  }
  return {
    files,
    index,
    status,
    head: gitObservation(root, ["rev-parse", "HEAD"], { optional: true })?.toString("utf8").trim() ?? null,
    branch: gitObservation(root, ["symbolic-ref", "--quiet", "--short", "HEAD"], { optional: true })?.toString("utf8").trim() ?? null,
  };
}

export function beginWorktreeObservation(options, receiptSinks) {
  if (options.dryRun || !["plan", "review"].includes(options.mode)) return null;
  let snapshots;
  try {
    const rootBuffer = gitObservation(options.cwd, ["rev-parse", "--show-toplevel"], { optional: true });
    if (!rootBuffer) return { result: { status: "unavailable" } };
    const root = rootBuffer.toString("utf8").trim();
    const sinkPaths = [options.out, options.err, receiptSinks?.receipt, receiptSinks?.portableReceipt].filter(Boolean);
    const excludedNames = new Set();
    const excludedIdentities = new Set();
    for (const filePath of sinkPaths) {
      const absolute = resolve(filePath);
      // Resolve the nearest existing parent too: a not-yet-created output can
      // still be reached through an existing junction or symlink directory.
      let ancestor = absolute;
      while (true) {
        try {
          const canonical = resolve(realpathSync(ancestor), relative(ancestor, absolute));
          for (const candidate of [absolute, canonical]) {
            const name = relative(root, candidate);
            if (name && !name.startsWith("..") && !isAbsolute(name)) {
              excludedNames.add(observationPathKey(name.replaceAll("\\", "/")));
            }
          }
          break;
        } catch (error) {
          if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
          const parent = dirname(ancestor);
          if (parent === ancestor) throw error;
          ancestor = parent;
        }
      }
      try {
        const info = statSync(absolute, { bigint: true });
        excludedIdentities.add(`${info.dev}:${info.ino}`);
      } catch (error) {
        if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
      }
    }
    const excluded = (name) => {
      if (excludedNames.has(observationPathKey(name))) return true;
      if (!excludedIdentities.size) return false;
      try {
        const info = statSync(resolve(root, name), { bigint: true });
        return excludedIdentities.has(`${info.dev}:${info.ino}`);
      } catch (error) {
        if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
        throw error;
      }
    };
    snapshots = mkdtempSync(join(tmpdir(), "second-opinion-worktree-"));
    return { root, snapshots, excluded, before: worktreeState(root, snapshots, excluded) };
  } catch (error) {
    return { result: retainObservationFailure(error, snapshots) };
  }
}

export function finishWorktreeObservation(observation) {
  if (!observation) return null;
  if (observation.result) return observation.result;
  const { root, snapshots, excluded, before } = observation;
  try {
    const after = worktreeState(root, null, excluded);
    const paths = [];
    const candidates = new Set([...before.files.keys(), ...before.status.keys(), ...after.status.keys()]);
    for (const name of new Set([...before.index.keys(), ...after.index.keys()])) {
      if (before.index.get(name) !== after.index.get(name)) candidates.add(name);
    }
    if (before.head !== after.head && after.head) {
      const delta = before.head
        ? gitObservation(root, ["diff", "--name-only", "--no-renames", "-z", before.head, after.head, "--"])
        : gitObservation(root, ["ls-tree", "-r", "--name-only", "-z", after.head]);
      for (const name of delta.toString("utf8").split("\0").filter(Boolean)) {
        if (!excluded(name)) candidates.add(name);
      }
    }
    for (const name of candidates) {
      const previous = before.files.get(name) ?? null;
      const currentBytes = worktreeBytes(root, name);
      const current = currentBytes ? { sha256: createHash("sha256").update(currentBytes).digest("hex") } : null;
      const kinds = [];
      if (!previous && current) kinds.push("created");
      else if (previous && !current) kinds.push("deleted");
      else if (previous && current && previous.sha256 !== current.sha256) kinds.push("modified");
      if (before.index.get(name) !== after.index.get(name)) kinds.push("staged");
      if (previous?.blob && kinds.some((kind) => kind === "modified" || kind === "deleted")) {
        // Preservation is reconstructed from the initial committed blob; Git's
        // filters may differ from the original working-tree bytes. Never use
        // the reconstruction as the before-content comparison hash.
        const bytes = gitObservation(root, ["cat-file", "--filters", `--path=${name}`, previous.blob]);
        previous.snapshot = join(snapshots, `commit-${createHash("sha256").update(name).digest("hex")}.bin`);
        writeFileSync(previous.snapshot, bytes);
      }
      if (kinds.length) {
        paths.push({
          path: name,
          kinds,
          ...(previous?.snapshot && kinds.some((kind) => kind === "modified" || kind === "deleted") ? { beforePath: previous.snapshot } : {}),
        });
      }
    }
    const changed = paths.length || before.head !== after.head || before.branch !== after.branch;
    const retained = new Set(paths.map((row) => row.beforePath).filter(Boolean));
    if (!retained.size) rmSync(snapshots, { recursive: true, force: true });
    else for (const file of before.files.values()) if (file?.snapshot && !retained.has(file.snapshot)) unlinkSync(file.snapshot);
    return changed ? {
      status: "changed",
      paths,
      head: before.head === after.head ? null : { before: before.head, after: after.head },
      branch: before.branch === after.branch ? null : { before: before.branch, after: after.branch },
    } : { status: "unchanged" };
  } catch (error) {
    return retainObservationFailure(error, snapshots);
  }
}
