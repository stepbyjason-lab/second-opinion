import { CliError } from "./constants.mjs";
import { normalizeEffort, normalizeModelKey, stripModelDecoration, uniqueStrings } from "./model-catalog.mjs";

export const MODEL_SHORTHAND_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max", "ultra"]);
export const MODEL_EFFORT_TAILS = Object.freeze(["none", "low", "medium", "high", "xhigh", "max", "ultra"]);
export const MODEL_VARIANT_TAILS = new Set([...MODEL_EFFORT_TAILS, "fast", "priority"]);
export const MODEL_STAGE_TAILS = new Set(["preview", "exp", "experimental", "beta", "alpha", "rc"]);

export function splitModelEffort(model, effort) {
  if (model === undefined || effort !== undefined) return { model, effort };
  const separator = model.lastIndexOf("@");
  if (separator <= 0) return { model, effort };
  const candidate = model.slice(separator + 1).toLowerCase();
  const normalized = normalizeEffort(candidate);
  if (!MODEL_SHORTHAND_EFFORTS.has(normalized)) return { model, effort };
  return { model: model.slice(0, separator), effort: normalized };
}

export function modelLineage(canonical) {
  const tokens = normalizeModelKey(String(canonical).replace(/^.*\//, "")).split(" ").filter(Boolean);
  const tail = [];
  const stage = [];
  while (tokens.length > 1) {
    const last = tokens.at(-1);
    if (MODEL_VARIANT_TAILS.has(last)) tail.unshift(tokens.pop());
    else if (MODEL_STAGE_TAILS.has(last)) stage.unshift(tokens.pop());
    else break;
  }
  if (tokens.length > 1 && /^(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/.test(tokens.at(-1))) tokens.pop();
  const line = [];
  const version = [];
  for (const token of tokens) {
    if (/^\d{8}$/.test(token)) continue;
    if (/^\d+$/.test(token)) version.push(Number(token));
    else line.push(token);
  }
  return { line, version, tail, stage };
}

export function compareVersions(left, right) {
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

export function withoutEffortTail(canonical) {
  return canonical.replace(new RegExp(`(?:[-_. ]+(?:${MODEL_EFFORT_TAILS.join("|")}))+$`, "i"), "");
}

export function winningMatches(matches) {
  const rank = Math.max(-1, ...matches.map((match) => match.rank));
  return matches.filter((match) => match.rank === rank);
}

export function modelNameMatches(requested, available) {
  const alias = normalizeModelKey(requested);
  const candidate = normalizeModelKey(available);
  if (!alias || !candidate) return false;
  if (candidate === alias || candidate.endsWith(` ${alias}`) || candidate.startsWith(`${alias} `)) return true;
  const firstSeparator = candidate.indexOf(" ");
  return firstSeparator >= 0 && candidate.slice(firstSeparator + 1).startsWith(`${alias} `);
}

export function isBareModelQuery(model) {
  return /^[a-z]+$/i.test(stripModelDecoration(model));
}

export function createModelResolver({
  catalogVendors = [],
  optionalRoutingVendors = [],
  directOnlyVendors = [],
  vendorPrefixes = [],
  availableVendorCatalog,
  discoverModelCatalogs,
  defaultModelByVendor = {},
  familySlugMatch = null,
  stripEffortTailVendors = [],
  preferredFamilyPrefixes = [],
  autoRouteExcludeBareByVendor = {},
  localResolverVendor = null,
  localResolverVendors = localResolverVendor ? [localResolverVendor] : [],
  readLocalCatalog = null,
} = {}) {
  const optionalSet = new Set(optionalRoutingVendors);
  const directOnlySet = new Set(directOnlyVendors);
  const stripTailSet = new Set(stripEffortTailVendors);
  const preferredPrefixes = Array.isArray(preferredFamilyPrefixes)
    ? preferredFamilyPrefixes
      .filter((prefix) => typeof prefix === "string")
      .map((prefix) => prefix.trim().toLowerCase())
      .filter(Boolean)
    : [];
  const autoRouteExcludeBareSets = new Map(
    Object.entries(autoRouteExcludeBareByVendor)
      .filter(([, tokens]) => Array.isArray(tokens) && tokens.length > 0)
      .map(([vendor, tokens]) => [vendor, new Set(tokens.map((token) => normalizeModelKey(token)).filter(Boolean))]),
  );
  const localResolverList = Array.isArray(localResolverVendors) ? localResolverVendors.filter(Boolean) : [];
  const localResolverSet = new Set(localResolverList);

  function requestedRouteHint(model) {
    const source = stripModelDecoration(model).toLowerCase();
    for (const [prefix, vendor] of vendorPrefixes) {
      if (source.startsWith(prefix)) return { vendor, model: normalizeModelKey(source.slice(prefix.length)) };
    }
    return { vendor: undefined, model: normalizeModelKey(source) };
  }

  function rankedCatalogMatches(requested, vendor, catalog) {
    const hint = requestedRouteHint(requested);
    if (hint.vendor && hint.vendor !== vendor) return [];
    const key = hint.model;
    if (!key) return [];
    const matches = [];
    for (const record of catalog) {
      const aliases = record.aliases.map(normalizeModelKey);
      if (aliases.includes(key)) {
        matches.push({ vendor, model: record.canonical, rank: 100, record });
        continue;
      }
      if (familySlugMatch) {
        const slug = familySlugMatch(vendor, record, key);
        if (slug) {
          matches.push({ vendor, model: slug, rank: 70, record });
          continue;
        }
      }
      const namespace = aliases.some((alias) => alias.endsWith(` ${key}`));
      if (namespace || aliases.some((alias) => alias.startsWith(`${key} `))) {
        matches.push({ vendor, model: record.canonical, rank: 40, record, boundary: namespace ? "namespace" : "variant" });
      }
    }
    return matches;
  }

  function latestBareModel(vendor, requested, catalog) {
    const hint = requestedRouteHint(requested);
    if ((hint.vendor && hint.vendor !== vendor) || !/^[a-z]+$/.test(hint.model)) return null;
    const exactMatches = rankedCatalogMatches(requested, vendor, catalog).filter((match) => match.rank === 100);
    const exact = new Set(exactMatches.map((match) => match.model));
    const candidates = catalog
      .map((record) => ({ record, ...modelLineage(record.canonical) }))
      .filter((candidate) => candidate.line.includes(hint.model));
    if (exact.size === 1) {
      const only = exactMatches[0];
      const onlyLineage = modelLineage(only.record.canonical);
      const onlyKey = onlyLineage.line.join(" ");
      const onlyTail = onlyLineage.tail.join(" ");
      // A synthetic trailing-token alias must not hide a stage-tailed version of the same base line.
      const hasStageSibling = normalizeModelKey(only.record.canonical) !== hint.model
        && candidates.some((candidate) => candidate.record.canonical !== only.record.canonical
          && candidate.stage.length > 0
          && candidate.line.join(" ") === onlyKey
          && candidate.tail.join(" ") === onlyTail);
      if (!hasStageSibling) return null;
    }
    if (candidates.length === 0) return null;
    const shortest = Math.min(...candidates.map((candidate) => candidate.line.length));
    const shortestLines = candidates.filter((candidate) => candidate.line.length === shortest);
    let narrowedLines = shortestLines;
    if (new Set(narrowedLines.map((candidate) => candidate.line.join(" "))).size !== 1) {
      // Narrow multi-line ties using caller-configured prefixes before falling back to ambiguity.
      if (preferredPrefixes.length > 0) {
        const prefixMatches = shortestLines.filter((candidate) => {
          const baseName = String(candidate.record.canonical).replace(/^.*\//, "").toLowerCase();
          return preferredPrefixes.some((prefix) => baseName.startsWith(prefix));
        });
        if (prefixMatches.length > 0) narrowedLines = prefixMatches;
      }
      if (new Set(narrowedLines.map((candidate) => candidate.line.join(" "))).size !== 1) return { model: undefined };
    }
    const stripTail = stripTailSet.has(vendor);
    const plain = narrowedLines.filter((candidate) => candidate.tail.length === 0);
    // Prefer tailless base entries before comparing versions when effort is not stripped.
    const pool = !stripTail && plain.length > 0 ? plain : narrowedLines;
    const newest = pool.reduce((best, candidate) => compareVersions(candidate.version, best) > 0 ? candidate.version : best, pool[0].version);
    const current = pool.filter((candidate) => compareVersions(candidate.version, newest) === 0);
    // Stage tails share the base line for version comparison; prefer stable entries on ties.
    const stable = current.filter((candidate) => candidate.stage.length === 0);
    const preferred = stable.length > 0 ? stable : current;
    const names = [...new Set(preferred.map((candidate) => stripTail ? withoutEffortTail(candidate.record.canonical) : candidate.record.canonical))];
    if (names.length !== 1) return { model: undefined };
    return { model: names[0], efforts: uniqueStrings(preferred.flatMap((candidate) => candidate.record.efforts ?? [])).map(normalizeEffort) };
  }

  function uniqueCatalogModel(vendor, model, catalog) {
    const matches = rankedCatalogMatches(model, vendor, catalog)
      .filter((match) => match.boundary !== "variant");
    const resolved = [...new Set(winningMatches(matches).map((match) => match.model))];
    return resolved.length === 1 ? resolved[0] : model;
  }

  function resolveVendorModelAlias(vendor, model, deps = {}) {
    if (directOnlySet.has(vendor)) return model;
    const hint = requestedRouteHint(model);
    const defaultSpec = defaultModelByVendor[vendor];
    const usesDefault = Boolean(defaultSpec)
      && (model == null || ((!hint.vendor || hint.vendor === vendor) && hint.model === defaultSpec.token));
    try {
      const catalog = availableVendorCatalog(vendor, deps, Boolean(model) && !usesDefault);
      if (usesDefault) return defaultSpec.model;
      if (!model) return model;
      const latest = latestBareModel(vendor, model, catalog);
      if (latest) return latest.model ?? model;
      return uniqueCatalogModel(vendor, model, catalog);
    } catch {
      return usesDefault ? defaultSpec.model : model;
    }
  }

  function resolveLocalModelAlias(model, env = process.env, vendor = undefined) {
    const targetVendor = vendor === undefined ? (localResolverList[0] ?? null) : (localResolverSet.has(vendor) ? vendor : null);
    if (!model || !targetVendor || !readLocalCatalog) return model;
    try {
      return uniqueCatalogModel(targetVendor, model, readLocalCatalog(targetVendor, env));
    } catch {
      return model;
    }
  }

  function matchModelRoute(model, catalogs) {
    const requiredVendors = catalogVendors.filter((vendor) => !optionalSet.has(vendor));
    const unavailable = requiredVendors.filter((vendor) => catalogs[vendor]?.available !== true);
    if (unavailable.length > 0) {
      throw new CliError(`model catalog unavailable for automatic vendor routing: ${unavailable.join(", ")} (pass --vendor explicitly)`);
    }
    const routingVendors = catalogVendors.filter((vendor) => catalogs[vendor]?.available === true);
    const matches = winningMatches(routingVendors.flatMap((vendor) => rankedCatalogMatches(model, vendor, catalogs[vendor].models)));
    const vendors = [...new Set(matches.map((match) => match.vendor))];
    if (vendors.length === 1) {
      const onlyVendor = vendors[0];
      const defaultSpec = defaultModelByVendor[onlyVendor];
      if (defaultSpec && requestedRouteHint(model).model === defaultSpec.token) {
        return { vendor: onlyVendor, model: defaultSpec.model, efforts: [] };
      }
      const latest = latestBareModel(onlyVendor, model, catalogs[onlyVendor].models);
      if (latest?.model) return { vendor: onlyVendor, model: latest.model, efforts: latest.efforts };
      const sameVendor = matches.filter((match) => match.vendor === onlyVendor);
      const models = [...new Set(sameVendor.map((match) => match.model))];
      if (models.length === 1) {
        return {
          vendor: onlyVendor,
          model: models[0],
          efforts: uniqueStrings(sameVendor.flatMap((match) => match.record.efforts ?? [])).map(normalizeEffort),
        };
      }
      if (stripTailSet.has(onlyVendor) && models.length > 1 && sameVendor.every((match) => match.boundary === "variant")) {
        const bases = [...new Set(sameVendor.map((match) => withoutEffortTail(match.model)))];
        if (bases.length === 1) {
          return {
            vendor: onlyVendor,
            model: bases[0],
            efforts: uniqueStrings(sameVendor.flatMap((match) => match.record.efforts ?? [])).map(normalizeEffort),
          };
        }
      }
    }
    if (matches.length === 0) {
      const hint = requestedRouteHint(model);
      const bareFallback = [];
      for (const vendor of routingVendors) {
        if (hint.vendor && hint.vendor !== vendor) continue;
        if (autoRouteExcludeBareSets.get(vendor)?.has(hint.model)) continue;
        const latest = latestBareModel(vendor, model, catalogs[vendor].models);
        if (latest !== null) bareFallback.push({ vendor, latest });
      }
      if (bareFallback.length === 1 && bareFallback[0].latest.model) {
        return {
          vendor: bareFallback[0].vendor,
          model: bareFallback[0].latest.model,
          efforts: bareFallback[0].latest.efforts,
        };
      }
      if (bareFallback.length > 1) {
        throw new CliError(`ambiguous model for automatic vendor routing: ${model} (${bareFallback.map((entry) => `${entry.vendor}:${entry.latest.model ?? model}`).join(", ")})`);
      }
      return null;
    }
    throw new CliError(`ambiguous model for automatic vendor routing: ${model} (${matches.map((match) => `${match.vendor}:${match.model}`).join(", ")})`);
  }

  function resolveModelRouteDetailed(model, deps = {}) {
    const route = matchModelRoute(model, discoverModelCatalogs(deps));
    if (!route) throw new CliError(`unknown model for automatic vendor routing: ${model}`);
    return route;
  }

  function resolveModelRoute(model, deps = {}) {
    const { vendor, model: routedModel } = resolveModelRouteDetailed(model, deps);
    return { vendor, model: routedModel };
  }

  function resolveVendorForModel(model, deps = {}) {
    return resolveModelRouteDetailed(model, deps).vendor;
  }

  return {
    requestedRouteHint,
    rankedCatalogMatches,
    winningMatches,
    modelNameMatches,
    latestBareModel,
    uniqueCatalogModel,
    resolveVendorModelAlias,
    resolveLocalModelAlias,
    matchModelRoute,
    resolveModelRouteDetailed,
    resolveModelRoute,
    resolveVendorForModel,
  };
}

export function resolveLatestBareModel(vendor, requested, catalog, { stripEffortTail = false, preferredFamilyPrefixes = [] } = {}) {
  if (!isBareModelQuery(requested) || !Array.isArray(catalog) || catalog.length === 0) return null;
  const resolver = createModelResolver({
    stripEffortTailVendors: stripEffortTail ? [vendor] : [],
    preferredFamilyPrefixes,
  });
  return resolver.latestBareModel(vendor, requested, catalog);
}
