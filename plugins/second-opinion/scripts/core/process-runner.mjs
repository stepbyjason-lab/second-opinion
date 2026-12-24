import { spawnSync } from "node:child_process";
import { closeSync, openSync } from "node:fs";

export const STDERR_TAIL_LIMIT = 16 * 1024;

export function meaningfulCliPayload(chunk) {
  const text = (Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk)).trim();
  if (!text) return false;
  const lines = text.split(/\r?\n/).filter(Boolean);
  return lines.some((line) => {
    try {
      const parsed = JSON.parse(line);
      const marker = parsed?.type ?? parsed?.event ?? parsed?.kind;
      return !(typeof marker === "string" && /^(?:heartbeat|ping|keep-?alive)$/i.test(marker.trim()));
    } catch {
      return true;
    }
  });
}

// Keeps only the last limit bytes in an allocation of its own: a subarray of
// a larger concat would pin that whole backing buffer, and Buffer.from/concat
// may land in the shared pool.
export function appendStderrTail(tail, chunk, limit = STDERR_TAIL_LIMIT) {
  const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
  const fromData = Math.min(data.length, limit);
  const fromTail = Math.min(tail.length, limit - fromData);
  const kept = Buffer.allocUnsafeSlow(fromTail + fromData);
  tail.copy(kept, 0, tail.length - fromTail);
  data.copy(kept, fromTail, data.length - fromData);
  return kept;
}

// Bounded termination: on Windows taskkill /T /F kills the tree (best effort),
// on POSIX SIGKILL goes to the direct child only.
export function terminateProcessTree(child, platform = process.platform) {
  const pid = child?.pid;
  if (platform === "win32") {
    if (Number.isInteger(pid) && pid > 0) {
      try {
        spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { shell: false, windowsHide: true });
      } catch { /* best effort */ }
    }
  } else {
    try {
      child.kill("SIGKILL");
    } catch { /* already gone */ }
  }
}

export async function waitForReadableOutputs(paths, { attempts = 10, delayMs = 20 } = {}) {
  for (const target of paths.filter(Boolean)) {
    let readable = false;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        const fd = openSync(target, "r");
        closeSync(fd);
        readable = true;
        break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
    if (!readable) return false;
  }
  return true;
}
