import { DEFAULT_ADAPTER_REGISTRY } from "../adapters/registry.mjs";
import { DEFAULT_API_PROVIDER_REGISTRY } from "../adapters/api/registry.mjs";

export function createProviderRegistry({
  adapterRegistry = DEFAULT_ADAPTER_REGISTRY,
  apiRegistry = DEFAULT_API_PROVIDER_REGISTRY,
} = {}) {
  const subscriptionAdapters = () => adapterRegistry
    .list()
    .filter((adapter) => adapter.subscriptionGeneration?.supported === true);
  const subscriptionProviderNames = Object.freeze(
    subscriptionAdapters().map((adapter) => adapter.name),
  );

  return Object.freeze({
    adapterRegistry,
    apiRegistry,
    subscriptionProviderNames,
    get(name) {
      const apiEntry = apiRegistry.get(name);
      if (apiEntry) return { transport: "api", entry: apiEntry };
      const adapter = adapterRegistry.get(name);
      if (adapter?.subscriptionGeneration) {
        return { transport: "subscription", adapter, spec: adapter.subscriptionGeneration };
      }
      return null;
    },
    has(name) {
      return this.get(name) !== null;
    },
    remedyNames() {
      const apiNames = apiRegistry.remedyNames();
      const subNames = subscriptionAdapters()
        .filter((adapter) => adapter.subscriptionGeneration.listedInRemedy !== false)
        .map((adapter) => adapter.name);
      return [...apiNames, ...subNames];
    },
    collectSecretValues(env = {}) {
      return apiRegistry.collectSecretValues(env);
    },
    toLegacyHttpProvidersMap() {
      return apiRegistry.toLegacyMap();
    },
  });
}

export const DEFAULT_PROVIDER_REGISTRY = createProviderRegistry();
