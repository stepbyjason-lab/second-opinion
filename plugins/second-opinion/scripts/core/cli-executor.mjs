import { spawnSync } from "node:child_process";
import { closeSync, createWriteStream, openSync } from "node:fs";
import { finished } from "node:stream/promises";
import { TextDecoder } from "node:util";
import { FAILURE_ACTORS, FAILURE_CLASSES } from "../portable-receipt.mjs";
import { MAX_VENDOR_USAGE_BYTES, PORTABLE_UNCLASSIFIED_REMEDY } from "./constants.mjs";
import { hasEnvKey } from "./io-guards.mjs";
import { createOutputMarkerCheck } from "./output-checks.mjs";
import { answerExcerpt } from "./receipt.mjs";
import {
  appendStderrTail,
  meaningfulCliPayload,
  terminateProcessTree as defaultForceKill,
} from "./process-runner.mjs";
import {
  appendWorktreePreservationLog,
  beginWorktreeObservation,
  finishWorktreeObservation,
} from "./worktree-observation.mjs";

const WORKTREE_CHANGED_EXIT = 5;
const WORKTREE_FAILED_EXIT = 6;
const PERMISSION_MODE_EXIT = 7;
const JSON_EXCERPT_LIMIT_BYTES = 1024 * 1024;
// Operation stdout is buffered only up to this limit; dropping any later chunk marks the
// capture truncated so callers refuse to print partial excerpts that could leak split secrets.
const IMAGE_STDOUT_CAPTURE_BYTES = 1024 * 1024;

function retainObservationFailure(error, snapshots) {
  return {
    status: "failed",
    reason: String(error?.message ?? error).replace(/[\r\n]+/g, " "),
    ...(snapshots ? { preservationRoot: snapshots } : {}),
  };
}

function receiptPathFromSinks(sinks) {
  return sinks?.receipt;
}

function openOutput(path) {
  const fd = openSync(path, "w");
  try {
    return createWriteStream(path, { fd, autoClose: true });
  } catch (error) {
    try { closeSync(fd); } catch { /* best effort */ }
    throw error;
  }
}

export async function executeChildInvocation(context) {
  const {
    executable,
    argv,
    brief,
    adapter,
    op,
    deps,
    spawnImpl,
    parentStdout,
    parentStderr,
    onStdoutChunk,
    env,
    resolvedReceiptSinks,
    receiptWriters,
    internalReceipt,
    registry,
    startedAt,
    expectedOutputTokens,
    hooks,
    writeDispatchReceipts,
  } = context;
  let { options, outputCheckStatus } = context;
  let vendorObservation = null;

  const {
    cleanupVendorRun,
    usesJsonStdout,
    usesJsonEnvelope,
    usesAppServerMode,
    usesEventStream,
    createEventStreamReader,
    permissionModeNotice,
    createAppServerSession,
    detectMediaOmission,
    inspectJsonOutput,
    jsonVendorLabel,
    detectHeadlessDenial,
    capturesStderrTail,
    closesStdinEmpty,
    stripVendorEnv,
    needsHostIsolationEnv,
    applyHostIsolationEnv,
    applyVendorHostIsolationEnv,
    imageTargetCount,
  } = hooks;

  const opRunState = typeof op?.prepareRunState === "function"
    ? op.prepareRunState(options, imageTargetCount(options, adapter))
    : null;
  const worktreeObservation = beginWorktreeObservation(options, resolvedReceiptSinks);
  let stdoutStream;
  let stderrStream;
  try {
    stdoutStream = options.out ? openOutput(options.out) : null;
    stderrStream = options.err ? openOutput(options.err) : null;
  } catch (error) {
    stdoutStream?.destroy();
    stderrStream?.destroy();
    if (worktreeObservation) options.worktreeObservation = appendWorktreePreservationLog(
      options, worktreeObservation.result ?? retainObservationFailure(error, worktreeObservation.snapshots),
    );
    parentStderr.write(`dispatch internal error: unable to open output file (${error.code ?? "open_failed"})\n`);
    writeDispatchReceipts(parentStderr, {
      ...options,
      failureClass: "bad-invocation",
      failureActor: "caller",
      remedy: "Unable to open --out or --err; verify parent directory and file permissions.",
      portableRemedy: "Unable to open --out or --err; verify parent directory and file permissions.",
    }, 3, startedAt, false, outputCheckStatus, env, undefined, receiptWriters, internalReceipt, resolvedReceiptSinks, registry);
    cleanupVendorRun(options, adapter);
    return 3;
  }

  return await new Promise((resolveRun) => {
    let settled = false;
    let timedOut = false;
    let invoked = false;
    let child;
    let timer, silenceTimer, escalateTimer, reapTimer, customTransportCloseTimer;
    let timeoutDeadlineMs = null;
    let silenceDeadlineMs = null;
    const validateExplicitOutput = options.mode !== "default";
    const jsonStdoutVendor = usesJsonStdout(options, adapter);
    const customTransportMode = usesAppServerMode(options, adapter);
    const transportLabel = adapter?.invocation?.customTransportLabel ?? "custom-transport";
    const captureOpStdout = Boolean(op?.capturesStdout);
    const captureStdout = Boolean(stdoutStream || expectedOutputTokens.length || jsonStdoutVendor || validateExplicitOutput || customTransportMode || captureOpStdout);
    const opStdoutChunks = [];
    let opStdoutBytes = 0;
    let opStdoutTruncated = false;
    const eventStream = usesEventStream(options, argv, adapter) ? createEventStreamReader(adapter) : null;
    let streamSettled = false;
    let customStreamSettled = false;
    let customForcedClose = false;
    let sessionIdLogged = false;
    let outputBytes = 0;
    let stderrTail = Buffer.alloc(0);
    let customStderrTail = Buffer.alloc(0);
    const jsonOutputChunks = [];
    let jsonOutputBytes = 0;
    let jsonOutputTooLarge = false;
    let envelopeFailureHint = null;

    const customSession = customTransportMode
      ? createAppServerSession({
        options,
        briefText: brief.toString("utf8"),
        sendLine: (line) => {
          try { if (child?.stdin && !child.stdin.destroyed && child.stdin.writable) child.stdin.write(line); }
          catch (error) { streamError(error); }
        },
        closeStdin: () => {
          try { child?.stdin?.end(); } catch { /* already closed */ }
        },
        onSessionId: (sessionId) => {
          vendorObservation = { sessionId };
          if (stderrStream && !sessionIdLogged) {
            sessionIdLogged = true;
            stderrStream.write(`session id: ${sessionId}\n`);
          }
        },
        onTurnDone: () => {
          if (customTransportCloseTimer) clearTimeout(customTransportCloseTimer);
          customTransportCloseTimer = setTimeout(() => {
            if (settled) return;
            customForcedClose = true;
            try { child?.kill(); } catch { /* already gone */ }
          }, 1500);
        },
      }, adapter)
      : null;

    const markerCheck = createOutputMarkerCheck(expectedOutputTokens);
    const outputMatched = markerCheck.matched;
    const answerDecoder = new TextDecoder("utf-8");
    let markersSettled = false;

    const settleStream = () => {
      if (customSession && !customStreamSettled) {
        customStreamSettled = true;
        customSession.end();
        const finalText = customSession.finalText();
        if (finalText.trim().length > 0) {
          const textWithNewline = finalText.endsWith("\n") ? finalText : `${finalText}\n`;
          const resultBuf = Buffer.from(textWithNewline, "utf8");
          outputBytes += resultBuf.length;
          if (stdoutStream) stdoutStream.write(resultBuf);
          else parentStdout.write(resultBuf);
          if (expectedOutputTokens.length) markerCheck.push(textWithNewline);
          if (meaningfulCliPayload(resultBuf)) armSilenceTimer();
          try { onStdoutChunk?.(resultBuf); } catch { /* observation must not break dispatch */ }
        }
      }
      if (!eventStream || streamSettled) return;
      streamSettled = true;
      eventStream.end();
      jsonOutputTooLarge = eventStream.resultTooLarge;
      if (!eventStream.resultLine) return;
      const result = Buffer.concat([eventStream.resultLine, Buffer.from("\n")]);
      jsonOutputChunks.push(result);
      jsonOutputBytes += result.length;
      stdoutStream?.write(result);
      if (meaningfulCliPayload(result)) armSilenceTimer();
      try { onStdoutChunk?.(result); } catch { /* observation must not break dispatch */ }
    };

    const settleMarkers = () => {
      if (markersSettled || !expectedOutputTokens.length) return;
      markersSettled = true;
      if (jsonStdoutVendor) {
        vendorObservation ??= inspectJsonOutput(options, {
          data: Buffer.concat(jsonOutputChunks),
          tooLarge: jsonOutputTooLarge,
        }, adapter);
        if (vendorObservation.valid && typeof vendorObservation.authorText === "string") {
          markerCheck.push(vendorObservation.authorText);
        }
      } else if (!customSession) {
        markerCheck.push(answerDecoder.decode());
      }
      markerCheck.end();
    };

    const clearTimers = () => {
      for (const t of [timer, silenceTimer, escalateTimer, reapTimer, customTransportCloseTimer]) if (t) clearTimeout(t);
    };

    const finish = async (code) => {
      if (settled) return;
      settled = true;
      clearTimers();
      settleStream();
      settleMarkers();
      try {
        await Promise.all([stdoutStream, stderrStream].filter(Boolean).map((stream) => {
          child?.stdout?.unpipe(stream);
          child?.stderr?.unpipe(stream);
          const completion = finished(stream, { cleanup: true });
          stream.end();
          return completion;
        }));
      } catch (error) {
        parentStderr.write(`dispatch internal error: output flush failed (${error.code ?? "flush_failed"})\n`);
        if (code === 0) {
          code = 3;
          envelopeFailureHint = {
            failureClass: "unclassified",
            failureActor: "dispatcher",
            remedy: "Output stream flush failed; inspect stderr and disk availability.",
          };
        }
      }
      if (expectedOutputTokens.length) {
        options.outputChecks = expectedOutputTokens.map((token, index) => ({ token, status: outputMatched[index] ? "matched" : "missing" }));
      }
      if (jsonStdoutVendor && !vendorObservation) {
        vendorObservation = inspectJsonOutput(options, {
          data: Buffer.concat(jsonOutputChunks),
          tooLarge: jsonOutputTooLarge,
        }, adapter);
      }
      if (typeof op?.finalizeOutputs === "function") {
        code = op.finalizeOutputs(options, {
          code,
          stdoutText: Buffer.concat(opStdoutChunks).toString("utf8"),
          opStdoutTruncated,
          jsonEnvelopeBuf: usesJsonEnvelope(options, adapter) ? Buffer.concat(jsonOutputChunks) : null,
          vendorObservation,
          env,
          answerExcerpt,
          startedAt,
          spawnSyncImpl: deps.spawnSync ?? spawnSync,
          adapter,
          parentStderr,
        }, opRunState);
      }
      const modeNotice = eventStream ? permissionModeNotice(eventStream, code, adapter) : null;
      if (modeNotice) {
        options.permissionMode = modeNotice;
        const diffHint = adapter?.invocation?.permissionModeDiffHint;
        parentStderr.write(modeNotice.status === "different"
          ? `dispatch permission mode differs: requested ${modeNotice.requested}, the child reported ${modeNotice.actual}${diffHint ? `; ${diffHint}` : ""}\n`
          : `dispatch permission mode unconfirmed: requested ${modeNotice.requested}, the child's start event did not report a permission mode\n`);
      }
      const denial = capturesStderrTail(options, adapter) && captureStdout && outputBytes === 0 && !timedOut
        ? detectHeadlessDenial(stderrTail.toString("utf8"), options, adapter)
        : null;
      if (denial) {
        options.vendorDenial = denial;
        parentStderr.write(`dispatch ${options.vendor} permission denied: ${options.vendor} auto-denied ${denial.tool ? `the ${denial.tool} tool` : "a tool"} in headless mode and ended without output; plan/review read only inside --cwd, so put the needed files there or in the brief\n`);
      }
      options.worktreeObservation = appendWorktreePreservationLog(options, finishWorktreeObservation(worktreeObservation));
      if (options.worktreeObservation?.status === "changed") {
        parentStderr.write(`dispatch worktree changed: ${options.worktreeObservation.paths.length} path(s)${options.worktreeObservation.head ? ", HEAD changed" : ""}${options.worktreeObservation.branch ? ", branch changed" : ""}\n`);
      }
      if (options.worktreeObservation?.preservationLogError) {
        parentStderr.write(`dispatch worktree preservation log failed: ${options.worktreeObservation.preservationLogError}\n`);
      }
      if (options.worktreeObservation?.status === "failed") {
        parentStderr.write(`dispatch worktree observation failed: ${options.worktreeObservation.reason}\n`);
      }
      const finalCode = code === 0 && modeNotice ? PERMISSION_MODE_EXIT
        : code === 0 && options.worktreeObservation?.status === "changed" ? WORKTREE_CHANGED_EXIT
        : code === 0 && options.worktreeObservation?.status === "failed" ? WORKTREE_FAILED_EXIT : code;
      const resolveFailure = () => {
        if (finalCode === 0) return {};
        if (finalCode === 124) {
          return {
            failureClass: "no-output-timeout",
            failureActor: "caller",
            remedy: "CLI execution timed out before completion; increase --timeout or split the task (no automatic retry).",
          };
        }
        if (modeNotice) {
          const diffHint = adapter?.invocation?.permissionModeDiffHint;
          return {
            failureClass: "auth-failed",
            failureActor: "user",
            remedy: modeNotice.status === "different"
              ? `Requested permission mode ${modeNotice.requested} was overridden (${modeNotice.actual})${diffHint ? `; ${diffHint}` : ""}.`
              : `Requested permission mode ${modeNotice.requested} was unconfirmed${diffHint ? `; ${diffHint}` : ""}.`,
          };
        }
        if (denial) {
          return {
            failureClass: "auth-failed",
            failureActor: "caller",
            remedy: "The vendor auto-denied a tool in headless mode and ended without output; place needed files inside --cwd or include them in the brief.",
          };
        }
        if (finalCode === WORKTREE_CHANGED_EXIT) {
          return {
            failureClass: "unclassified",
            failureActor: "vendor",
            remedy: "Worktree changed during plan/review call; inspect changed paths and preserved before-content copies (no automatic restore).",
          };
        }
        if (finalCode === WORKTREE_FAILED_EXIT) {
          return {
            failureClass: "unclassified",
            failureActor: "dispatcher",
            remedy: "Worktree observation failed during plan/review call; inspect stderr and verify repository state manually.",
          };
        }
        const missingTokens = outputCheckStatus === "missing"
          ? (options.outputChecks ?? []).filter((check) => check.status === "missing").map((check) => check.token)
          : [];
        if (missingTokens.length > 0) {
          return {
            failureClass: "invalid-response",
            failureActor: "vendor",
            remedy: `Expected output token(s) missing: ${missingTokens.join(", ")}; verify the vendor response in --out before deciding to re-call.`,
          };
        }
        if (typeof adapter?.diagnostics?.classifyFailure === "function") {
          const jsonTooLarge = jsonOutputTooLarge || jsonOutputBytes > JSON_EXCERPT_LIMIT_BYTES;
          const jsonBuffer = !jsonTooLarge && jsonOutputBytes > 0 ? Buffer.concat(jsonOutputChunks) : null;
          const stderrText = (customSession && customStderrTail.length > 0 ? customStderrTail : stderrTail).toString("utf8");
          let diagnosed = null;
          try {
            diagnosed = adapter.diagnostics.classifyFailure({
              code: finalCode,
              stderrText,
              jsonBuffer,
              jsonTooLarge,
              turnErrorMessage: customSession?.turnErrorMessage ?? null,
              protocolError: customSession?.protocolError ?? null,
              vendorObservation,
              options,
            });
          } catch { diagnosed = null; }
          if (diagnosed && typeof diagnosed === "object") {
            const rawRemedy = typeof diagnosed.remedy === "string" && diagnosed.remedy.trim() ? diagnosed.remedy : null;
            if (rawRemedy) {
              const portableRemedy = typeof diagnosed.portableRemedy === "string" && diagnosed.portableRemedy.trim()
                ? diagnosed.portableRemedy
                : rawRemedy;
              return {
                failureClass: FAILURE_CLASSES.has(diagnosed.failureClass) ? diagnosed.failureClass : "unclassified",
                failureActor: FAILURE_ACTORS.has(diagnosed.failureActor) ? diagnosed.failureActor : "caller",
                remedy: rawRemedy,
                portableRemedy,
              };
            }
          }
        }
        if (jsonStdoutVendor && finalCode === 4 && vendorObservation && !vendorObservation.valid) {
          if (vendorObservation.status === "output-too-large") {
            return {
              failureClass: "oversized-response",
              failureActor: "vendor",
              remedy: "Vendor JSON output exceeded the capture limit; request a shorter response or inspect --out.",
            };
          }
          if (vendorObservation.status === "vendor-reported-error") {
            return {
              failureClass: "vendor-error",
              failureActor: "vendor",
              remedy: "Vendor reported an error in its JSON output; inspect --out and --err before retrying.",
            };
          }
          return {
            failureClass: "invalid-response",
            failureActor: "vendor",
            remedy: `Vendor JSON output validation failed (${vendorObservation.status}); inspect --out and --err before retrying.`,
          };
        }
        if (envelopeFailureHint) return envelopeFailureHint;
        const rawFallback = options.err
          ? `Inspect --err (${options.err}); no diagnosis was inferred.`
          : "No --err file was specified; inspect process stderr; no diagnosis was inferred.";
        return {
          failureClass: "unclassified",
          failureActor: "caller",
          remedy: rawFallback,
          portableRemedy: PORTABLE_UNCLASSIFIED_REMEDY,
        };
      };
      const receiptOptions = finalCode === 0 ? options : { ...options, ...resolveFailure() };
      writeDispatchReceipts(parentStderr, receiptOptions, finalCode === 124 ? "timeout" : finalCode, startedAt, invoked, outputCheckStatus, env, vendorObservation, receiptWriters, internalReceipt, resolvedReceiptSinks, registry);
      cleanupVendorRun(options, adapter);
      resolveRun(finalCode);
    };

    try {
      const spawnOptions = {
        cwd: options.cwd,
        shell: false,
        stdio: ["pipe", captureStdout ? "pipe" : "inherit", (stderrStream || customTransportMode) ? "pipe" : "inherit"],
        windowsHide: true,
      };
      const rawReceiptConfigured = Boolean(receiptPathFromSinks(resolvedReceiptSinks));
      const hasRawReceiptEnv = Object.keys(env ?? {}).some((k) => k.toUpperCase() === "SECOND_OPINION_RECEIPT" && String(env[k] ?? "").trim() !== "");
      const hasPortableReceiptEnv = hasEnvKey(env, "SECOND_OPINION_PORTABLE_RECEIPT");
      const stripRawReceipt = rawReceiptConfigured || hasRawReceiptEnv;
      const isolateVendor = needsHostIsolationEnv(options, adapter);
      const stripEnvRaw = stripVendorEnv(options, adapter);
      const stripEnvKeys = Array.isArray(stripEnvRaw)
        ? stripEnvRaw.map((k) => String(k).toUpperCase())
        : (typeof stripEnvRaw === "string" && stripEnvRaw ? [stripEnvRaw.toUpperCase()] : []);
      const hasStripEnv = stripEnvKeys.length > 0;
      if (stripRawReceipt || hasPortableReceiptEnv || hasStripEnv || isolateVendor) {
        spawnOptions.env = isolateVendor ? applyHostIsolationEnv(env, options, adapter) : { ...env };
        spawnOptions.env = applyVendorHostIsolationEnv(spawnOptions.env, options, adapter);
        for (const key of Object.keys(spawnOptions.env)) {
          const upper = key.toUpperCase();
          if (upper === "SECOND_OPINION_PORTABLE_RECEIPT"
            || (stripRawReceipt && upper === "SECOND_OPINION_RECEIPT")
            || stripEnvKeys.includes(upper)) {
            delete spawnOptions.env[key];
          }
        }
      }
      child = spawnImpl(executable, argv, spawnOptions);
    } catch (error) {
      stdoutStream?.destroy();
      stderrStream?.destroy();
      parentStderr.write(`dispatch internal error: spawn failed (${error.code ?? "spawn_failed"})\n`);
      envelopeFailureHint = (error?.code === "ENOENT" || error?.code === "EACCES")
        ? { failureClass: "executable-not-found", failureActor: "user", remedy: "Failed to spawn the vendor executable; verify installation and permissions." }
        : { failureClass: "unclassified", failureActor: "dispatcher", remedy: "Failed to spawn the vendor executable; inspect stderr." };
      finish(3);
      return;
    }

    const graceMs = options.killGraceMs ?? 5000;
    const reapMs = options.reapMs ?? 3000;
    const forceKill = options.forceKill ?? defaultForceKill;

    const finishOutputCheck = () => {
      settleMarkers();
      const missing = expectedOutputTokens.filter((_token, index) => !outputMatched[index]);
      outputCheckStatus = missing.length ? "missing" : "matched";
      if (missing.length) parentStderr.write(`dispatch output check failed: missing token${missing.length === 1 ? "" : "s"}: ${missing.join(", ")}\n`);
      const mentionedOnly = expectedOutputTokens.filter((_token, index) => !outputMatched[index] && markerCheck.mentioned[index]);
      if (mentionedOnly.length) parentStderr.write(`dispatch output check failed: mentioned without marker line: ${mentionedOnly.join(", ")}\n`);
      return missing.length ? 4 : 0;
    };

    const triggerTimeout = () => {
      if (settled || timedOut) return;
      const kind = silenceDeadlineMs !== null
        && (timeoutDeadlineMs === null || silenceDeadlineMs <= timeoutDeadlineMs)
        ? "silence"
        : "backstop";
      timedOut = true;
      try { deps.onTimeout?.(kind); } catch { /* timeout attribution must not change termination */ }
      if (timer) clearTimeout(timer);
      if (silenceTimer) clearTimeout(silenceTimer);
      try { child.kill(); } catch { /* already gone */ }
      escalateTimer = setTimeout(() => {
        try { forceKill(child); } catch { /* best effort */ }
        reapTimer = setTimeout(() => finish(124), reapMs);
      }, graceMs);
    };

    const armSilenceTimer = (originMs = Date.now(), recordPayload = true) => {
      if (settled || timedOut) return;
      if (!Number.isFinite(options.silenceTimeout) || options.silenceTimeout <= 0) return;
      if (silenceTimer) clearTimeout(silenceTimer);
      silenceDeadlineMs = originMs + (options.silenceTimeout * 1000);
      if (recordPayload) {
        try { deps.onSilenceDeadline?.(originMs, silenceDeadlineMs); } catch { /* observation must not change termination */ }
      }
      silenceTimer = setTimeout(triggerTimeout, Math.max(1, silenceDeadlineMs - Date.now()));
    };

    child.once("spawn", () => { invoked = true; });
    const timerStartedAt = Date.now();
    timeoutDeadlineMs = options.timeoutDeadlineMs ?? timerStartedAt + (options.timeout * 1000);
    timer = setTimeout(triggerTimeout, Math.max(1, timeoutDeadlineMs - timerStartedAt));
    armSilenceTimer(options.silenceOriginMs ?? timerStartedAt, false);

    const streamError = (error) => {
      if (settled) return;
      parentStderr.write(`dispatch internal error: stdio failed (${error.code ?? "stdio_failed"})\n`);
      envelopeFailureHint = { failureClass: "unclassified", failureActor: "dispatcher", remedy: "Child stdio stream failed; inspect stderr." };
      child.kill();
      finish(3);
    };

    child.once("error", (error) => {
      parentStderr.write(`dispatch internal error: spawn failed (${error.code ?? "spawn_failed"})\n`);
      envelopeFailureHint = (error?.code === "ENOENT" || error?.code === "EACCES")
        ? { failureClass: "executable-not-found", failureActor: "user", remedy: "Failed to spawn the vendor executable; verify installation and permissions." }
        : { failureClass: "unclassified", failureActor: "dispatcher", remedy: "Failed to spawn the vendor executable; inspect stderr." };
      finish(3);
    });

    child.once("close", (code, signal) => {
      settleStream();
      if (timedOut) finish(124);
      else if (customSession) {
        const omission = customSession.omissionWarning ?? detectMediaOmission(customStderrTail.toString("utf8"), adapter);
        const label = jsonVendorLabel(options.vendor, adapter);
        if (omission) {
          parentStderr.write(`dispatch ${label} media validation failed: ${omission}\n`);
          envelopeFailureHint = { failureClass: "invalid-response", failureActor: "vendor", remedy: "Expected media content was omitted or unreadable by the vendor; inspect --err before retrying." };
          finish(4);
        } else if (customSession.protocolError) {
          parentStderr.write(`dispatch ${label} ${transportLabel} error: ${customSession.protocolError}\n`);
          finish(code && code !== 0 ? code : 1);
        } else if (!customSession.turnCompleted) {
          if (code !== null && code !== 0 && !customForcedClose) finish(code);
          else {
            parentStderr.write(`dispatch ${label} ${transportLabel} protocol failed: connection closed before turn/completed\n`);
            envelopeFailureHint = { failureClass: "unclassified", failureActor: "dispatcher", remedy: "Custom transport connection closed before turn completion; inspect --err and retry manually if appropriate." };
            finish(3);
          }
        } else if (customSession.turnStatus !== "completed") {
          parentStderr.write(`dispatch ${label} turn ${customSession.turnStatus}: ${customSession.turnErrorMessage ?? "turn failed"}\n`);
          finish(code && code !== 0 ? code : 1);
        } else if ((signal || code === null) && !customForcedClose) {
          finish(3);
        } else if (code !== 0 && code !== null && !customForcedClose) {
          finish(code);
        } else if (outputBytes === 0) {
          parentStderr.write(`dispatch ${label} output validation failed: empty-result\n`);
          envelopeFailureHint = { failureClass: "invalid-response", failureActor: "vendor", remedy: "Vendor exited without usable output; inspect --err before deciding to re-call." };
          finish(4);
        } else if (expectedOutputTokens.length) finish(finishOutputCheck());
        else finish(0);
      } else if (signal || code === null) finish(3);
      else if (code === 0 && jsonStdoutVendor) {
        vendorObservation = inspectJsonOutput(options, {
          data: Buffer.concat(jsonOutputChunks),
          tooLarge: jsonOutputTooLarge,
        }, adapter);
        if (!vendorObservation.valid) {
          parentStderr.write(`dispatch ${jsonVendorLabel(options.vendor, adapter)} output validation failed: ${vendorObservation.status}\n`);
          finish(4);
        } else if (expectedOutputTokens.length) finish(finishOutputCheck());
        else finish(0);
      } else if (code === 0 && expectedOutputTokens.length) finish(finishOutputCheck());
      else if (code === 0 && validateExplicitOutput && outputBytes === 0) {
        parentStderr.write("dispatch output validation failed: explicit mode returned empty output\n");
        envelopeFailureHint = { failureClass: "invalid-response", failureActor: "vendor", remedy: "Vendor exited without usable output; inspect --err before deciding to re-call." };
        finish(4);
      } else finish(code);
    });

    child.stdin.once("error", streamError);
    stdoutStream?.once("error", streamError);
    stderrStream?.once("error", streamError);

    // JSON-output vendors check only the validated author body, excluding wrappers and tool records.
    // Plain-output CLI vendors decode stdout incrementally and check line by line.
    if (expectedOutputTokens.length && !jsonStdoutVendor && !customSession) {
      child.stdout.on("data", (chunk) => {
        markerCheck.push(answerDecoder.decode(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk), { stream: true }));
      });
    }
    if (captureStdout) {
      child.stdout.on("data", (chunk) => {
        if (customSession) {
          if (meaningfulCliPayload(chunk)) armSilenceTimer();
          customSession.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          return;
        }
        outputBytes += chunk.length;
        if (captureOpStdout) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          if (opStdoutBytes < IMAGE_STDOUT_CAPTURE_BYTES) {
            opStdoutChunks.push(buf);
            opStdoutBytes += buf.length;
          } else if (buf.length > 0) {
            opStdoutTruncated = true;
          }
        }
        if (eventStream) return;
        if (meaningfulCliPayload(chunk)) armSilenceTimer();
        try { onStdoutChunk?.(chunk); } catch { /* observation must not break dispatch */ }
      });
    }
    if (eventStream) child.stdout.on("data", (chunk) => eventStream.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    else if (jsonStdoutVendor) {
      child.stdout.on("data", (chunk) => {
        if (jsonOutputTooLarge) return;
        const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        jsonOutputBytes += data.length;
        if (jsonOutputBytes > MAX_VENDOR_USAGE_BYTES) {
          jsonOutputTooLarge = true;
          jsonOutputChunks.length = 0;
        } else jsonOutputChunks.push(data);
      });
    }
    if (!customSession) {
      if (stdoutStream) { if (!eventStream) child.stdout.pipe(stdoutStream); }
      else if (captureStdout) child.stdout.pipe(parentStdout, { end: false });
    }
    if (stderrStream) {
      child.stderr.on("data", (chunk) => {
        if (meaningfulCliPayload(chunk)) armSilenceTimer();
        if (capturesStderrTail(options, adapter)) stderrTail = appendStderrTail(stderrTail, chunk);
        if (customSession) customStderrTail = appendStderrTail(customStderrTail, chunk);
      });
      child.stderr.pipe(stderrStream);
    } else if (customSession) {
      child.stderr.on("data", (chunk) => {
        if (meaningfulCliPayload(chunk)) armSilenceTimer();
        customStderrTail = appendStderrTail(customStderrTail, chunk);
      });
      child.stderr.pipe(parentStderr, { end: false });
    }
    try {
      if (customSession) customSession.start();
      else if (closesStdinEmpty(options, adapter)) child.stdin.end();
      else child.stdin.end(brief);
    } catch (error) { streamError(error); }
  });
}
