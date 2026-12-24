import { validateOperation } from "./contract.mjs";
import { TEXT_OPERATION } from "./text.mjs";
import { IMAGE_ANALYZE_OPERATION } from "./image-analyze.mjs";
import { MEDIA_ANALYZE_OPERATION } from "./media-analyze.mjs";
import { IMAGE_GENERATE_OPERATION } from "./image-generate.mjs";

export function createOperationRegistry(operations = []) {
  const byName = new Map();
  const list = [];
  for (const op of operations) {
    validateOperation(op);
    if (byName.has(op.name)) {
      throw new Error(`duplicate operation registration: ${op.name}`);
    }
    byName.set(op.name, op);
    list.push(op);
  }
  const names = Object.freeze(list.map((op) => op.name));
  return Object.freeze({
    names,
    list: () => [...list],
    get: (name) => byName.get(name) ?? null,
    has: (name) => byName.has(name),
    isAnalyze: (name) => Boolean(byName.get(name)?.isAnalyze),
  });
}

export const DEFAULT_OPERATION_REGISTRY = createOperationRegistry([
  TEXT_OPERATION,
  IMAGE_ANALYZE_OPERATION,
  MEDIA_ANALYZE_OPERATION,
  IMAGE_GENERATE_OPERATION,
]);

export const OPERATIONS = DEFAULT_OPERATION_REGISTRY.names;

export function isAnalyzeOperation(operation) {
  return DEFAULT_OPERATION_REGISTRY.isAnalyze(operation);
}
