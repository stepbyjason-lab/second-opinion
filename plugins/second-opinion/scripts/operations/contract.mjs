export function validateOperation(operation) {
  if (!operation || typeof operation !== "object") {
    throw new TypeError("operation must be an object");
  }
  if (typeof operation.name !== "string" || !operation.name.trim()) {
    throw new TypeError("operation.name must be a non-empty string");
  }
  if (typeof operation.allowsMode !== "function") {
    throw new TypeError(`operation ${operation.name}: allowsMode must be a function`);
  }
  if (typeof operation.validateOptions !== "function") {
    throw new TypeError(`operation ${operation.name}: validateOptions must be a function`);
  }
  if (typeof operation.isAnalyze !== "boolean") {
    throw new TypeError(`operation ${operation.name}: isAnalyze must be a boolean`);
  }
  return operation;
}
