// second-opinion dispatcher — the one canonical way to call an external vendor.
//
// Run `node dispatch.mjs --help` first — it lists the flags, the per-combination
// requirements, and the two path bases. The flag/vendor/operation names there are
// printed from the same constants the parser enforces; the conditional rules are
// prose and must be kept in step by hand when validation changes.
// This header is a shortcut for someone who already has the file open — the
// hard part is usually finding the file at all, so start here:
//
//   FINDING THIS FILE — never hardcode a version directory. That is how a caller
//   silently pins an old build: one stayed on 0.8.2 and kept hitting agy's
//   5-minute internal timeout long after 0.8.3 fixed it.
//     Claude Code : "$CLAUDE_PLUGIN_ROOT/scripts/dispatch.mjs"
//                   or read plugins["second-opinion@second-opinion"][0].installPath
//                   from ~/.claude/plugins/installed_plugins.json
//     other hosts : use the exact path from that host's available-skills
//                   catalog. Join its root alias and relative path literally;
//                   repeated marketplace/plugin names are normal and must not
//                   be flattened. Codex, for example, installs under
//                   <CODEX_HOME>/plugins/cache/second-opinion/second-opinion/<version>.
//                   Only if the host provides no catalog or manifest should a
//                   caller discover the current version in that host's own cache.
//
//   CALLING IT (brief is a file; Codex/AGY/Claude receive its contents on stdin,
//   while Grok/Devin receive the file path. Exceptions: Codex audio/video sends it
//   in the app-server turn, and Grok with image options receives a temporary
//   prompt file.
//   --operation is omitted below because omitting it means text; image-analyze,
//   media-analyze and image-generate have to be named.)
//     node <dispatch> --vendor codex  --brief b.txt --cwd <dir> --out o.txt --err e.txt
//     node <dispatch> --vendor agy    --brief b.txt --cwd <dir> --model gemini --effort medium --out o.txt --err e.txt
//     node <dispatch> --vendor claude --brief b.txt --cwd <dir> --model sonnet --effort low --out o.txt --err e.txt
//     node <dispatch> --vendor grok   --brief b.txt --cwd <dir> --model grok --effort medium --out o.txt --err e.txt
//     node <dispatch> --vendor devin  --brief b.txt --cwd <dir> --model swe-2-max --out o.txt --err e.txt
//
//   RECEIPTS — SECOND_OPINION_RECEIPT remains private and keeps its raw v1
//   locators. SECOND_OPINION_PORTABLE_RECEIPT is an independent, optional JSONL
//   sink. Its closed emitter excludes dispatcher-owned locator fields, but free-
//   form vendor vocabulary can still contain sensitive text, so review portable
//   content before public sharing. A non-empty environment variable wins over the
//   matching `receipt`/`portableReceipt` key in ~/.second-opinion/config.json (an
//   empty or whitespace-only one falls back to the config value); malformed or
//   absent config is ignored, and no default path is invented. Each sink is attempted independently
//   after a dispatch; receipt I/O remains fail-open. The base exit set remains
//   0, 2, 3, 4, 124 (a failed vendor child keeps its own code, for example 1; a
//   Codex audio/video app-server protocol or turn failure exits 1 unless the child
//   itself ended non-zero); plan/review worktree observation additionally uses
//   exits 5 (changed) and 6 (observation failed) after child success. A claude call
//   that requested bypassPermissions exits 7 after child success when the permission
//   mode the child reported differs or was not reported; 7 comes before 5 and 6.
//   `ts` is only a timestamp, not a correlation key. A dispatch
//   is not guaranteed to write two rows.
//
//   --help lists the main per-vendor rules in prose; validation is authoritative
//   and names what is missing when a call is wrong. Every prose copy of a rule
//   must be kept in step with the checks by hand.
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
