import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  MODEL_CATALOG_FILENAME,
  MODEL_CATALOG_LOCK_STALE_MS,
  MODEL_CATALOG_REFRESH_ARG,
  MODEL_CATALOG_SCHEMA,
  MODEL_CATALOG_TAKEOVER_STALE_MS,
  MODEL_CATALOG_TTL_MS,
} from "./constants.mjs";

export function normalizeEffort(value) {
  const normalized = String(value).trim().toLowerCase().replace(/[\s_-]+/g, " ");
  return ({ light: "low", "very high": "xhigh", maximum: "max" })[normalized] ?? normalized.replace(/ /g, "");
}

export function stripModelDecoration(value) {
  return String(value ?? "").replace(/(?:\x1b\[[0-9;]*m|\[[0-9;]*m\])/g, "").trim();
}

export function normalizeModelKey(value) {
  return stripModelDecoration(value).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().replace(/\s+/g, " ");
}

export function uniqueStrings(values) {
  return [...new Set(values.map(stripModelDecoration).filter(Boolean))];
}

export function modelCatalogCachePath(deps = {}) {
  return deps.cachePath ?? join(homedir(), ".second-opinion", MODEL_CATALOG_FILENAME);
}

export function modelCatalogLockPath(deps = {}) {
  return `${modelCatalogCachePath(deps)}.lock`;
}

export function pathOlderThan(path, ageMs) {
  try { return Date.now() - statSync(path).mtimeMs >= ageMs; } catch { return false; }
}

export function releaseCatalogRefresh(lockPath) {
  try { rmSync(lockPath, { recursive: true, force: true }); } catch { /* a stale lock expires on its own */ }
}

export function claimCatalogRefresh(lockPath) {
  try { mkdirSync(dirname(lockPath), { recursive: true }); } catch { return false; }
  try {
    mkdirSync(lockPath);
    return true;
  } catch (error) {
    if (error?.code !== "EEXIST") return false;
  }
  if (!pathOlderThan(lockPath, MODEL_CATALOG_LOCK_STALE_MS)) return false;
  const takeover = `${lockPath}.takeover`;
  if (pathOlderThan(takeover, MODEL_CATALOG_TAKEOVER_STALE_MS)) releaseCatalogRefresh(takeover);
  try { mkdirSync(takeover); } catch { return false; }
  try {
    if (!pathOlderThan(lockPath, MODEL_CATALOG_LOCK_STALE_MS)) return false;
    rmSync(lockPath, { recursive: true, force: true });
    mkdirSync(lockPath);
    return true;
  } catch {
    return false;
  } finally {
    releaseCatalogRefresh(takeover);
  }
}

export function commandModelCatalog(command, args, parse, deps = {}, input = undefined) {
  try {
    const result = (deps.spawnSync ?? spawnSync)(command, args, {
      shell: false,
      encoding: "utf8",
      windowsHide: true,
      env: deps.env ?? process.env,
      input,
      timeout: deps.catalogTimeoutMs ?? 20_000,
      killSignal: "SIGKILL",
      maxBuffer: 8 * 1024 * 1024,
    });
    if (result.error?.code === "ENOENT") return { available: false, models: [], absent: true };
    if (result.status !== 0 || result.error || result.signal) return { available: false, models: [] };
    const models = parse(`${result.stdout ?? ""}\n${result.stderr ?? ""}`);
    return { available: models.length > 0, models };
  } catch { return { available: false, models: [] }; }
}

export function spawnCatalogRefresh({ cachePath, lockPath, env, refreshEntrypointPath }) {
  const entrypoint = refreshEntrypointPath ?? fileURLToPath(new URL("../dispatch.mjs", import.meta.url));
  const child = spawn(process.execPath, [entrypoint, MODEL_CATALOG_REFRESH_ARG, cachePath], {
    cwd: dirname(cachePath),
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    shell: false,
    env,
  });
  child.once("error", () => releaseCatalogRefresh(lockPath));
  child.unref();
}

export function createModelCatalogManager({
  catalogVendors = [],
  localCatalogVendors = [],
  normalizeRecord = (_vendor, value) => value,
  readLocalCatalog = () => [],
  liveCatalogs = () => ({}),
} = {}) {
  const localSet = new Set(localCatalogVendors);

  function normalizeCatalog(vendor, catalog) {
    const source = Array.isArray(catalog) ? catalog : catalog?.models;
    const models = Array.isArray(source) ? source.map((value) => normalizeRecord(vendor, value)).filter(Boolean) : [];
    return { available: (Array.isArray(catalog) || catalog?.available === true) && models.length > 0, models };
  }

  function readCatalogCache(deps = {}) {
    try {
      const payload = JSON.parse(readFileSync(modelCatalogCachePath(deps), "utf8"));
      if (payload?.schemaVersion !== MODEL_CATALOG_SCHEMA || !Number.isFinite(payload.checkedAt)) return null;
      const catalogs = Object.fromEntries(catalogVendors.map((vendor) => [vendor, normalizeCatalog(vendor, payload.vendors?.[vendor])]));
      const invalid = catalogVendors.some((vendor) => payload.vendors?.[vendor]?.available === true && catalogs[vendor].available !== true);
      return { checkedAt: payload.checkedAt, degraded: payload.degraded === true, invalid, catalogs };
    } catch { return null; }
  }

  // Preserve one fail-open backup (<cache>.bak-<timestamp>) when overwriting a corrupt cache
  // (invalid JSON, schemaVersion mismatch, or non-finite checkedAt).
  function backupCorruptCatalogCache(path, now) {
    let raw;
    try {
      if (!statSync(path, { throwIfNoEntry: false })?.isFile()) return;
      raw = readFileSync(path);
    } catch { return; }
    let corrupt = false;
    try {
      const payload = JSON.parse(raw.toString("utf8"));
      if (payload?.schemaVersion !== MODEL_CATALOG_SCHEMA || !Number.isFinite(payload.checkedAt)) {
        corrupt = true;
      }
    } catch {
      corrupt = true;
    }
    if (!corrupt) return;
    const stamp = Math.floor(Number.isFinite(now) ? now : Date.now());
    try {
      writeFileSync(`${path}.bak-${stamp}`, raw, { flag: "wx" });
    } catch { /* Backup failure must not block cache recovery (fail-open). */ }
  }

  function writeCatalogCache(catalogs, now, degraded, deps = {}) {
    const path = modelCatalogCachePath(deps);
    const temp = `${path}.${process.pid}.tmp`;
    const vendors = Object.fromEntries(catalogVendors.map((vendor) => [vendor, {
      available: catalogs[vendor]?.available === true,
      models: catalogs[vendor]?.models ?? [],
    }]));
    try {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(temp, `${JSON.stringify({ schemaVersion: MODEL_CATALOG_SCHEMA, checkedAt: now, degraded, vendors }, null, 2)}\n`, "utf8");
      backupCorruptCatalogCache(path, now);
      renameSync(temp, path);
    } catch {
      try { rmSync(temp, { force: true }); } catch { /* cache failure must not block routing */ }
    }
  }

  function launchCatalogRefresh(deps = {}) {
    const lockPath = modelCatalogLockPath(deps);
    if (!claimCatalogRefresh(lockPath)) return false;
    try {
      const starter = deps.launchCatalogRefresh ?? spawnCatalogRefresh;
      starter({
        cachePath: modelCatalogCachePath(deps),
        lockPath,
        env: deps.env ?? process.env,
        refreshEntrypointPath: deps.refreshEntrypointPath,
      });
      return true;
    } catch {
      releaseCatalogRefresh(lockPath);
      return false;
    }
  }

  function refreshModelCatalogs(deps = {}) {
    const lastGood = readCatalogCache(deps)?.catalogs;
    const live = liveCatalogs(deps);
    let degraded = false;
    const catalogs = Object.fromEntries(catalogVendors.map((vendor) => {
      if (live[vendor]?.available) return [vendor, live[vendor]];
      if (!localSet.has(vendor) && live[vendor]?.absent !== true) degraded = true;
      if (!localSet.has(vendor) && lastGood?.[vendor]?.available) return [vendor, lastGood[vendor]];
      return [vendor, { available: false, models: [] }];
    }));
    const checkedAt = deps.now?.() ?? Date.now();
    writeCatalogCache(catalogs, checkedAt, degraded, deps);
    return { checkedAt, degraded, invalid: false, catalogs };
  }

  function unifiedCatalogForCall(deps = {}, waitIfMissing = true) {
    const cached = readCatalogCache(deps);
    if (!cached) {
      if (waitIfMissing) return refreshModelCatalogs(deps);
      launchCatalogRefresh(deps);
      return null;
    }
    const age = (deps.now?.() ?? Date.now()) - cached.checkedAt;
    if (cached.degraded || cached.invalid || !(age >= 0 && age < MODEL_CATALOG_TTL_MS)) launchCatalogRefresh(deps);
    return cached;
  }

  function refreshModelCatalogsInBackground(cachePath, deps = {}) {
    const refreshDeps = {
      env: deps.env,
      spawnSync: deps.spawnSync,
      now: deps.now,
      cachePath,
      refreshEntrypointPath: deps.refreshEntrypointPath,
    };
    try { refreshModelCatalogs(refreshDeps); }
    finally { releaseCatalogRefresh(modelCatalogLockPath(refreshDeps)); }
  }

  function currentLocalCatalog(vendor, deps = {}) {
    try {
      const models = readLocalCatalog(vendor, deps.env ?? process.env);
      return { available: models.length > 0, models };
    } catch { return { available: false, models: [] }; }
  }

  function availableVendorCatalog(vendor, deps = {}, readsCatalog = true) {
    if (deps.modelCatalogs) return normalizeCatalog(vendor, deps.modelCatalogs[vendor]).models;
    const isLocal = localSet.has(vendor);
    const unified = unifiedCatalogForCall(deps, readsCatalog && !isLocal);
    if (!readsCatalog) return [];
    if (isLocal) return readLocalCatalog(vendor, deps.env ?? process.env);
    const cached = unified?.catalogs?.[vendor];
    return cached?.available === true ? cached.models : [];
  }

  function discoverModelCatalogs(deps = {}) {
    if (deps.modelCatalogs) {
      return Object.fromEntries(catalogVendors.map((vendor) => [vendor, normalizeCatalog(vendor, deps.modelCatalogs[vendor])]));
    }
    const merged = { ...unifiedCatalogForCall(deps, true).catalogs };
    for (const vendor of localCatalogVendors) {
      merged[vendor] = currentLocalCatalog(vendor, deps);
    }
    return merged;
  }

  return {
    normalizeCatalog,
    readCatalogCache,
    writeCatalogCache,
    launchCatalogRefresh,
    refreshModelCatalogs,
    unifiedCatalogForCall,
    refreshModelCatalogsInBackground,
    availableVendorCatalog,
    discoverModelCatalogs,
  };
}
