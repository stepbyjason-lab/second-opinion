import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPTS_DIR, "../../..");
const MAKE_DIST_SOURCE = join(REPO_ROOT, "scripts", "make-dist.sh");
const PLUGIN_REL_PATH = join("plugins", "second-opinion", ".claude-plugin", "plugin.json");

// Locate a usable bash executable; prefer Git Bash on Windows over a WSL stub.
function findBash() {
  if (process.platform === "win32") {
    const gitBash = "C:\\Program Files\\Git\\bin\\bash.exe";
    if (existsSync(gitBash)) return gitBash;
  }
  const probe = spawnSync("bash", ["--version"], { stdio: "ignore" });
  return probe.status === 0 ? "bash" : null;
}

const BASH_BIN = findBash();

function skipReason() {
  if (!existsSync(MAKE_DIST_SOURCE)) return "scripts/make-dist.sh is absent outside the source repository";
  if (!BASH_BIN) return "bash executable is not available";
  return null;
}

function runGit(cwd, args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`);
}

function setupFixtureRepo({ pluginVersion, changelog, versionFile }) {
  const dir = mkdtempSync(join(tmpdir(), "second-opinion-dist-ver-"));
  mkdirSync(join(dir, "scripts"), { recursive: true });
  mkdirSync(join(dir, "plugins", "second-opinion", ".claude-plugin"), { recursive: true });
  copyFileSync(MAKE_DIST_SOURCE, join(dir, "scripts", "make-dist.sh"));
  writeFileSync(join(dir, ".gitattributes"), ".handoff/ export-ignore\ndocs/ export-ignore\n", "utf8");
  writeFileSync(join(dir, PLUGIN_REL_PATH), JSON.stringify({ name: "second-opinion", version: pluginVersion }, null, 2) + "\n", "utf8");
  writeFileSync(join(dir, "CHANGELOG.md"), changelog, "utf8");
  if (versionFile !== undefined) {
    writeFileSync(join(dir, "VERSION"), versionFile, "utf8");
  }
  writeFileSync(join(dir, "README.md"), "# Fixture\n", "utf8");
  writeFileSync(join(dir, "LICENSE"), "MIT\n", "utf8");

  runGit(dir, ["init"]);
  runGit(dir, ["config", "user.name", "Test Author"]);
  runGit(dir, ["config", "user.email", "test@example.invalid"]);
  runGit(dir, ["config", "core.autocrlf", "false"]);
  runGit(dir, ["add", "-A"]);
  runGit(dir, ["commit", "-m", "fixture commit"]);
  return dir;
}

function listTarballs(repoDir) {
  const distDir = join(repoDir, "dist");
  if (!existsSync(distDir)) return [];
  return readdirSync(distDir).filter((name) => name.startsWith("second-opinion-") && name.endsWith(".tar.gz"));
}

function runMakeDist(repoDir) {
  return spawnSync(BASH_BIN, ["scripts/make-dist.sh"], { cwd: repoDir, encoding: "utf8" });
}

test("make-dist passes when Unreleased has no planned line and top release matches plugin.json", (t) => {
  const reason = skipReason();
  if (reason) return t.skip(reason);
  const repoDir = setupFixtureRepo({
    pluginVersion: "0.9.31",
    changelog: "# Changelog\n\n## Unreleased\n\n- Pending change.\n\n## 0.9.31 — 2026-12-24\n\n- Released change.\n",
  });
  try {
    const result = runMakeDist(repoDir);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(listTarballs(repoDir).length, 1);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test("make-dist passes when top release heading directly matches plugin.json", (t) => {
  const reason = skipReason();
  if (reason) return t.skip(reason);
  const repoDir = setupFixtureRepo({
    pluginVersion: "0.9.31",
    changelog: "# Changelog\n\n## 0.9.31 — 2026-12-24\n\n- Released change.\n",
  });
  try {
    const result = runMakeDist(repoDir);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(listTarballs(repoDir).length, 1);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test("make-dist passes when Planned release version matches plugin.json", (t) => {
  const reason = skipReason();
  if (reason) return t.skip(reason);
  const repoDir = setupFixtureRepo({
    pluginVersion: "0.9.32",
    changelog: "# Changelog\n\n## Unreleased\n\n> Planned release version: 0.9.32\n\n- Next change.\n\n## 0.9.31 — 2026-12-24\n\n- Previous release.\n",
  });
  try {
    const result = runMakeDist(repoDir);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(listTarballs(repoDir).length, 1);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test("make-dist fails when Planned release version does not match plugin.json", (t) => {
  const reason = skipReason();
  if (reason) return t.skip(reason);
  const repoDir = setupFixtureRepo({
    pluginVersion: "0.9.31",
    changelog: "# Changelog\n\n## Unreleased\n\nPlanned release version: 0.9.32\n\n## 0.9.31 — 2026-12-24\n\n- Previous release.\n",
  });
  try {
    const result = runMakeDist(repoDir);
    assert.notEqual(result.status, 0);
    assert.equal(listTarballs(repoDir).length, 0);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test("make-dist fails when top release heading lags behind plugin.json", (t) => {
  const reason = skipReason();
  if (reason) return t.skip(reason);
  const repoDir = setupFixtureRepo({
    pluginVersion: "0.9.31",
    changelog: "# Changelog\n\n## Unreleased\n\n- Pending change.\n\n## 0.9.30 — 2026-12-15\n\n- Older release.\n",
  });
  try {
    const result = runMakeDist(repoDir);
    assert.notEqual(result.status, 0);
    assert.equal(listTarballs(repoDir).length, 0);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test("make-dist fails when root VERSION file mismatches plugin.json", (t) => {
  const reason = skipReason();
  if (reason) return t.skip(reason);
  const repoDir = setupFixtureRepo({
    pluginVersion: "0.9.31",
    versionFile: "0.9.32\n",
    changelog: "# Changelog\n\n## 0.9.31 — 2026-12-24\n\n- Released change.\n",
  });
  try {
    const result = runMakeDist(repoDir);
    assert.notEqual(result.status, 0);
    assert.equal(listTarballs(repoDir).length, 0);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test("make-dist fails when Unreleased contains duplicate Planned release version lines", (t) => {
  const reason = skipReason();
  if (reason) return t.skip(reason);
  const repoDir = setupFixtureRepo({
    pluginVersion: "0.9.32",
    changelog: "# Changelog\n\n## Unreleased\n\nPlanned release version: 0.9.32\nPlanned release version: 0.9.32\n\n## 0.9.31 — 2026-12-24\n\n- Previous release.\n",
  });
  try {
    const result = runMakeDist(repoDir);
    assert.notEqual(result.status, 0);
    assert.equal(listTarballs(repoDir).length, 0);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test("make-dist fails when CHANGELOG.md has no release version heading", (t) => {
  const reason = skipReason();
  if (reason) return t.skip(reason);
  const repoDir = setupFixtureRepo({
    pluginVersion: "0.9.31",
    changelog: "# Changelog\n\nNo version headings here.\n",
  });
  try {
    const result = runMakeDist(repoDir);
    assert.notEqual(result.status, 0);
    assert.equal(listTarballs(repoDir).length, 0);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test("make-dist validates HEAD rather than uncommitted working tree edits", (t) => {
  const reason = skipReason();
  if (reason) return t.skip(reason);
  const repoDir = setupFixtureRepo({
    pluginVersion: "0.9.31",
    changelog: "# Changelog\n\n## 0.9.30 — 2026-12-15\n\n- Older committed release.\n",
  });
  try {
    // Fix only the working tree; HEAD still carries the mismatched version.
    writeFileSync(join(repoDir, "CHANGELOG.md"), "# Changelog\n\n## 0.9.31 — 2026-12-24\n\n- Uncommitted fix.\n", "utf8");
    const result = runMakeDist(repoDir);
    assert.notEqual(result.status, 0);
    assert.equal(listTarballs(repoDir).length, 0);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});
