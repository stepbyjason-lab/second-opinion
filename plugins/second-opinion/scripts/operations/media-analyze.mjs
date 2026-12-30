import { CliError } from "../core/constants.mjs";

export function createAnalyzeOperation(name) {
  return Object.freeze({
    name,
    isAnalyze: true,
    allowsInputs: true,
    allowsImageFlags: false,
    allowsMode(mode) {
      return mode === "default";
    },
    validateOptions(options) {
      if ((options.inputs?.length ?? 0) === 0) {
        throw new CliError(`--operation ${name} requires at least one --input`);
      }
      if (options.aspectRatio !== undefined || options.background !== undefined || options.imageOut !== undefined || options.count !== undefined) {
        throw new CliError("image generation options require --operation image-generate");
      }
      if (options.imageEnhance === false) {
        throw new CliError("--no-image-enhance requires --operation image-generate");
      }
    },
  });
}

export const MEDIA_ANALYZE_OPERATION = createAnalyzeOperation("media-analyze");
