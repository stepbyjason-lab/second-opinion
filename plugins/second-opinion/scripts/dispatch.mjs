// second-opinion dispatcher — the single entry point for external vendor calls.
//
// Run `node dispatch.mjs --help` for flags, per-vendor rules, examples, exit codes,
// and receipt field definitions. Flag, vendor, and operation names are rendered
// directly from parser constants; never hardcode a versioned install directory.
import { spawn } from "node:child_process";
import {
  CODEX_AUDIO_DISCLOSURE,
  CODEX_VIDEO_DISCLOSURE,
  IMAGE_BACKGROUNDS,
  OPERATIONS,
  VENDOR_IMAGE_ASPECT_RATIOS,
} from "./vendor-policy.mjs";
import { MAX_EXPECT_OUTPUTS, MAX_EXPECT_TOTAL, MAX_FREE_STRING } from "./portable-receipt.mjs";
import {
  CliError,
  MAX_BRIEF_BYTES,
  MAX_INLINE_MEDIA_BYTES as MAX_CODEX_INLINE_MEDIA_BYTES,
  MAX_MEDIA_IMAGES as MAX_CODEX_MEDIA_IMAGES,
  MAX_MEDIA_SOURCE_BYTES as MAX_CODEX_MEDIA_SOURCE_BYTES,
  MAX_VENDOR_USAGE_BYTES,
  MAX_VIDEO_KEYFRAMES as MAX_CODEX_VIDEO_KEYFRAMES,
  isMainModule,
} from "./core/constants.mjs";
import { generationPathConfigError } from "./core/io-guards.mjs";
import { resolveReceiptSinks, writeApiDispatchReceipts } from "./core/receipt.mjs";
import { usageText as renderUsageText } from "./help-text.mjs";
import { appendStderrTail } from "./core/process-runner.mjs";
import {
  computeCenterCrop,
  enhanceImageGeneratePrompt,
  inspectImageFile,
  inspectImageHeader,
  parseAspectRatio,
} from "./operations/image-generate.mjs";
import { agyHeadlessDenial, gemini4Request } from "./adapters/agy.mjs";
import { cleanupCodexMediaTempRoot } from "./adapters/codex.mjs";
import { DEFAULT_ADAPTER_REGISTRY } from "./adapters/registry.mjs";
import { splitModelEffort } from "./core/resolve.mjs";
import { HELP_FLAGS, SINGLE_OPTIONS } from "./core/cli-parser.mjs";
import { createOrchestrator } from "./core/orchestrator.mjs";
import { executeGenerationCli } from "./generation-dispatch.mjs";
import { listModels } from "./release-model-catalog.mjs";

export {
  CliError,
  MAX_BRIEF_BYTES,
  MAX_CODEX_INLINE_MEDIA_BYTES,
  MAX_CODEX_MEDIA_IMAGES,
  MAX_CODEX_MEDIA_SOURCE_BYTES,
  MAX_VENDOR_USAGE_BYTES,
  MAX_CODEX_VIDEO_KEYFRAMES,
  generationPathConfigError,
  resolveReceiptSinks,
  appendStderrTail,
  computeCenterCrop,
  inspectImageFile,
  inspectImageHeader,
  parseAspectRatio,
  agyHeadlessDenial,
  cleanupCodexMediaTempRoot,
  gemini4Request,
  writeApiDispatchReceipts,
  splitModelEffort,
};

const VENDOR_INPUTS = Object.freeze([...DEFAULT_ADAPTER_REGISTRY.acceptedInputs]);

export function usageText() {
  return renderUsageText({
    singleOptions: SINGLE_OPTIONS,
    vendorInputs: VENDOR_INPUTS,
    operations: OPERATIONS,
    helpFlags: HELP_FLAGS,
    codexVideoDisclosure: CODEX_VIDEO_DISCLOSURE,
    codexAudioDisclosure: CODEX_AUDIO_DISCLOSURE,
    vendorImageAspectRatios: VENDOR_IMAGE_ASPECT_RATIOS,
    imageBackgrounds: IMAGE_BACKGROUNDS,
    maxFreeString: MAX_FREE_STRING,
    maxExpectOutputs: MAX_EXPECT_OUTPUTS,
    maxExpectTotal: MAX_EXPECT_TOTAL,
  });
}

// Raw spawned rows record the vector actually handed to the child (core/receipt.mjs).
// The closed portable emitter (portable-receipt.mjs) replaces dispatcher-owned config paths with stable bundled labels.
const orchestrator = createOrchestrator({
  usageText,
  executeGenerationCli,
  listModels,
  promptEnhancer: enhanceImageGeneratePrompt,
});

export const resolveVendorModelAlias = orchestrator.modelResolver.resolveVendorModelAlias;
export const resolveCodexModelAlias = orchestrator.modelResolver.resolveLocalModelAlias;
export const resolveModelRoute = orchestrator.modelResolver.resolveModelRoute;
export const resolveVendorForModel = orchestrator.modelResolver.resolveVendorForModel;
export const parseCli = orchestrator.parseCli;
export const run = (options, deps = { spawn }) => orchestrator.run(options, deps);
export const executeCli = orchestrator.executeCli;

async function main() {
  process.exitCode = await executeCli(process.argv.slice(2));
}

// Compare real paths so junction/symlink invocation still reaches main().
function invokedAsMain() {
  return isMainModule(import.meta.url);
}

// The catch keeps a rejected main() fatal on its own terms: `void` would route the
// rejection through --unhandled-rejections policy, where `warn` turns a failed
// dispatch into a silent exit 0.
if (invokedAsMain()) main().catch((error) => { process.exitCode = 1; console.error(error); });
