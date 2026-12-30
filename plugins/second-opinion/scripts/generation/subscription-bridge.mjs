import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_ADAPTER_REGISTRY } from "../adapters/registry.mjs";
import {
  GenerationDispatchError,
  emptyResponseFailure,
} from "./errors.mjs";
import { normalizeUsage } from "./usage.mjs";

function standardUsageFromRawReceipt(row) {
  return normalizeUsage(row?.vendorUsage);
}

function resolveSubscriptionSpec(provider, subscriptionSpec, adapterRegistry = DEFAULT_ADAPTER_REGISTRY) {
  return subscriptionSpec ?? adapterRegistry?.get?.(provider)?.subscriptionGeneration ?? null;
}

function subscriptionOutputText(provider, raw, subscriptionSpec = null, adapterRegistry = DEFAULT_ADAPTER_REGISTRY) {
  const spec = resolveSubscriptionSpec(provider, subscriptionSpec, adapterRegistry);
  if (typeof spec?.parseOutput === "function") return spec.parseOutput(raw);
  return raw;
}

export function createSubscriptionAdapter(runSubscription, { adapterRegistry = DEFAULT_ADAPTER_REGISTRY } = {}) {
  if (typeof runSubscription !== "function") throw new TypeError("runSubscription must be a function");
  return async (config, request, deps = {}) => {
    const activeRegistry = deps.providerRegistry?.adapterRegistry ?? adapterRegistry;
    const spec = resolveSubscriptionSpec(config.provider, config.subscriptionSpec, activeRegistry);
    const root = mkdtempSync(join(tmpdir(), "second-opinion-generation-"));
    const brief = join(root, "brief.md");
    const out = join(root, "out.txt");
    const err = join(root, "err.txt");
    const receipt = join(root, "receipt.jsonl");
    try {
      // The adapter API keeps the two roles as different fields.  This tagged
      // serialization is the explicit compatibility boundary for CLIs that take
      // one prompt input (stdin or --prompt-file); it is not reported as native role support.
      writeFileSync(brief, `<system>\n${request.system}\n</system>\n\n<user>\n${request.user}\n</user>\n`, "utf8");
      const pendingChunks = [];
      let timeoutKind = null;
      const onStdoutChunk = (chunk) => pendingChunks.push(Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk));
      const effortEnvVar = spec?.effortEnvVar;
      const resolvedEffort = effortEnvVar
        ? (deps.env?.[effortEnvVar] || process.env[effortEnvVar] || undefined)
        : undefined;
      const exit = await runSubscription({
        vendor: config.provider,
        operation: "text",
        mode: "default",
        brief,
        cwd: root,
        modelRequested: config.model,
        model: config.model,
        lensId: request.lensId,
        completionTokenLimit: { requested: request.maxCompletionTokens, status: "not-applicable-cli" },
        effort: resolvedEffort,
        inputs: [],
        timeout: request.timeoutSeconds,
        timeoutDeadlineMs: request.timing
          ? Math.min(request.timing.callerDeadlineMs ?? Number.POSITIVE_INFINITY, request.timing.costDeadlineMs)
          : undefined,
        silenceTimeout: request.silenceTimeoutMs / 1000,
        silenceOriginMs: request.timing?.lastPayloadAtMs,
        killGraceMs: 0,
        reapMs: 0,
        out,
        err,
        dryRun: false,
      }, {
        env: { ...(deps.env ?? process.env) },
        receiptSinks: deps.receiptSinks,
        internalReceiptPath: receipt,
        stdout: { write: () => true },
        stderr: deps.stderr,
        onStdoutChunk,
        onSilenceDeadline: (lastPayloadAtMs, silenceDeadlineMs) => {
          if (!request.timing) return;
          request.timing.lastPayloadAtMs = lastPayloadAtMs;
          request.timing.silenceDeadlineMs = silenceDeadlineMs;
        },
        onTimeout: (kind) => { timeoutKind = kind; },
      });
      if (exit !== 0) {
        const timeoutActor = timeoutKind === "silence"
          ? "vendor"
          : request.executionTimeoutActor ?? "dispatcher";
        throw new GenerationDispatchError(`${config.provider} adapter failed (exit=${exit})`, exit === 124 ? {
          retryable: timeoutActor === "vendor",
          code: timeoutActor === "vendor" ? "read_timeout" : "timeout",
          failureClass: "no-output-timeout",
          failureActor: timeoutActor,
          remedy: timeoutActor === "vendor"
            ? "Increase silence_timeout_seconds or retry the same provider after the silence clears."
            : timeoutActor === "caller"
              ? "Increase timeout_seconds or split the subscription request into smaller work."
              : "Split the work into smaller requests or ask for a shorter response before retrying.",
        } : {
          code: "subscription_failed",
          failureClass: "unclassified",
          failureActor: "caller",
          remedy: "Inspect the configured stderr sink; no diagnosis was inferred.",
        });
      }
      const text = subscriptionOutputText(config.provider, readFileSync(out, "utf8"), spec, activeRegistry);
      if (!text.trim()) throw emptyResponseFailure(
        `${config.provider} adapter returned no text`,
        "The provider returned no usable text; inspect the saved stderr and retry the same provider after backoff.",
      );
      const rows = readFileSync(receipt, "utf8").trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
      const row = rows.at(-1);
      const usage = standardUsageFromRawReceipt(row);
      if (!usage) {
        throw new GenerationDispatchError(`${config.provider} usage was not available from its dispatch receipt`, {
          code: "attribution_unavailable", failureClass: "attribution-unavailable", failureActor: "vendor",
          remedy: "Use a subscription execution that reports enough model evidence to attribute the response.",
        });
      }
      if (spec?.streamMode === "post-parse") deps.onChunk?.(text);
      else for (const chunk of pendingChunks) deps.onChunk?.(chunk);
      return {
        text,
        model: null,
        usage,
        finishReason: "stop",
        truncatedSuspected: false,
        providerStopSignals: { finish_reason: null, finishReason: null, incomplete_details: null },
      };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
}

export { standardUsageFromRawReceipt, subscriptionOutputText };
