import { validateCliAdapter } from "./contract.mjs";
import { CODEX_ADAPTER } from "./codex.mjs";
import { AGY_ADAPTER } from "./agy.mjs";
import { CLAUDE_ADAPTER } from "./claude.mjs";
import { GROK_ADAPTER } from "./grok.mjs";
import { DEVIN_ADAPTER } from "./devin.mjs";

export function createAdapterRegistry(adapters = []) {
  const byName = new Map();
  const byAlias = new Map();
  const list = [];
  for (const adapter of adapters) {
    validateCliAdapter(adapter);
    if (byName.has(adapter.name)) {
      throw new Error(`duplicate adapter registration: ${adapter.name}`);
    }
    byName.set(adapter.name, adapter);
    byAlias.set(adapter.name, adapter.name);
    for (const alias of adapter.aliases) {
      byAlias.set(alias, adapter.name);
    }
    list.push(adapter);
  }
  const names = Object.freeze(list.map((adapter) => adapter.name));
  const acceptedInputs = Object.freeze([...names, ...list.flatMap((adapter) => adapter.aliases)]);
  return Object.freeze({
    names,
    acceptedInputs,
    list: () => [...list],
    normalize: (value) => byAlias.get(value) ?? value,
    get: (value) => {
      const name = byAlias.get(value) ?? value;
      return byName.get(name) ?? null;
    },
    has: (value) => byName.has(byAlias.get(value) ?? value),
    enforcementSpecs: () => list.map((adapter) => adapter.enforcement).filter(Boolean),
    catalogVendors: () => Object.freeze(list.filter((adapter) => adapter.catalogMode !== "direct-only").map((adapter) => adapter.name)),
  });
}

export const DEFAULT_ADAPTER_REGISTRY = createAdapterRegistry([
  CODEX_ADAPTER,
  AGY_ADAPTER,
  CLAUDE_ADAPTER,
  GROK_ADAPTER,
  DEVIN_ADAPTER,
]);

export const VENDORS = DEFAULT_ADAPTER_REGISTRY.names;
