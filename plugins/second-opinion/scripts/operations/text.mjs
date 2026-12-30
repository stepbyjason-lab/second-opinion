import { CliError } from "../core/constants.mjs";

export const TEXT_OPERATION = Object.freeze({
  name: "text",
  isAnalyze: false,
  allowsInputs: false,
  allowsImageFlags: false,
  allowsMode(mode) {
    return mode === "default" || mode === "plan" || mode === "review";
  },
  validateOptions(options) {
    if ((options.inputs?.length ?? 0) > 0) {
      throw new CliError("--input is supported only for image-analyze, media-analyze, or image-generate");
    }
    if (options.aspectRatio !== undefined || options.background !== undefined || options.imageOut !== undefined || options.count !== undefined) {
      throw new CliError("image generation options require --operation image-generate");
    }
    if (options.imageEnhance === false) {
      throw new CliError("--no-image-enhance requires --operation image-generate");
    }
  },
});
