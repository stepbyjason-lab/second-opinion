import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const MAX_BRIEF_BYTES = 8 * 1024 * 1024;
export const MAX_VENDOR_USAGE_BYTES = 64 * 1024 * 1024;
export const MAX_INLINE_MEDIA_BYTES = 20 * 1024 * 1024;
export const MAX_MEDIA_SOURCE_BYTES = 512 * 1024 * 1024;
export const MAX_VIDEO_KEYFRAMES = 8;
export const MAX_MEDIA_IMAGES = 16;
export const MAX_IMAGE_GENERATE_INPUT_BYTES = 50 * 1024 * 1024;
export const MIN_IMAGE_COUNT = 1;
export const MAX_IMAGE_COUNT = 4;
export const IMAGE_BACKGROUNDS = Object.freeze(["transparent", "opaque", "auto"]);
export const IMAGE_OUTPUT_EXTENSIONS = Object.freeze([".png", ".jpg", ".jpeg", ".webp"]);
export const DEFAULT_TIMEOUT_SECONDS = 3600;
export const MIN_TIMEOUT_SECONDS = 1;
export const MAX_TIMEOUT_SECONDS = 3600;
export const DISPATCH_MODES = Object.freeze(["default", "plan", "review"]);
export const NO_ISOLATION_NOTICE = "격리 없음";
export const PORTABLE_UNCLASSIFIED_REMEDY = "Inspect the configured --err file or process stderr; no diagnosis was inferred.";

export const MODEL_CATALOG_FILENAME = "model-catalog-v1.json";
export const MODEL_CATALOG_SCHEMA = 1;
export const MODEL_CATALOG_TTL_MS = 24 * 60 * 60 * 1000;
// A background refresh runs three listings under a 20s timeout each, so a lock
// this old is presumed to belong to a refresh that died without releasing it
// (age is the only test; whether that process is still alive is not checked).
export const MODEL_CATALOG_LOCK_STALE_MS = 10 * 60 * 1000;
export const MODEL_CATALOG_TAKEOVER_STALE_MS = 60 * 1000;
export const MODEL_CATALOG_REFRESH_ARG = "--internal-refresh-model-catalog";
export const RECEIPT_CONFIG_FILENAME = "config.json";
export const MAX_RECEIPT_CONFIG_BYTES = 1024 * 1024;
export const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class CliError extends Error {
  constructor(message) {
    super(message);
    this.name = "CliError";
  }
}

export class PolicyError extends Error {
  constructor(classification, message) {
    super(message);
    this.name = "PolicyError";
    this.classification = classification;
  }
}

// Compare real paths so junction/symlink invocation still reaches main().
export function isMainModule(metaUrl, argv1 = process.argv[1]) {
  try {
    return !!argv1 &&
      realpathSync(fileURLToPath(metaUrl)) === realpathSync(resolve(argv1));
  } catch {
    try {
      const a = fileURLToPath(metaUrl);
      const b = resolve(argv1);
      const norm = (s) => (process.platform === "win32" || process.platform === "darwin") ? s.toLowerCase() : s;
      return !!argv1 && norm(a) === norm(b);
    } catch {
      return false;
    }
  }
}
