import { readFileSync } from "node:fs";
import { TextDecoder } from "node:util";
import { CliError } from "./constants.mjs";
import { assertRegularFile } from "./io-guards.mjs";

export const MAX_EXPECT_OUTPUTS = 12;
export const MAX_EXPECT_TOTAL = 1000;
export const MAX_FREE_STRING = 1024;

export function parseExpectOutputToken(value, sourceLabel = "--expect-output", index = null) {
  const valid = typeof value === "string"
    && value.length > 0
    && value.length <= MAX_FREE_STRING
    && /^[\x21-\x7e]+$/.test(value);
  if (!valid) {
    const text = String(value ?? "");
    const preview = JSON.stringify(text.length > 40 ? `${text.slice(0, 40)}…` : text);
    const where = index === null ? "" : ` #${index + 1}`;
    throw new CliError(`${sourceLabel} token${where} ${preview} must be printable ASCII without spaces, 1..${MAX_FREE_STRING} chars`);
  }
  return value;
}

// One UTF-8 token per line (optional BOM, LF/CRLF, edges trimmed, blank lines ignored).
// An empty file is refused rather than treated as no check requested.
export function loadExpectOutputFile(filePath) {
  assertRegularFile(filePath, "--expect-output-file");
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(filePath));
  } catch {
    throw new CliError(`--expect-output-file must be a readable UTF-8 file: ${filePath}`);
  }
  const tokens = text.split("\n").map((line) => line.trim()).filter(Boolean);
  if (tokens.length === 0) throw new CliError(`--expect-output-file contains no tokens: ${filePath}`);
  return tokens;
}

// Feed only author answer text here (never JSON envelopes or tool records).
// Retains only one candidate line, mention tail, and O(1) quote/fence state to keep memory bounded on long lines.
export function createOutputMarkerCheck(tokens = []) {
  const list = Array.isArray(tokens) ? tokens : [];
  const matched = list.map(() => false);
  const mentioned = list.map(() => false);
  const maxToken = Math.max(0, ...list.map((token) => token.length));
  let mentionTail = "";
  let fence = null;
  let line = "";
  let trailingSpace = false;
  let invalidLine = false;
  let leadPhase = "lead";
  let leadAsciiSpaces = 0;
  // Tabs and non-ASCII leading whitespace do not count as CommonMark fence indentation.
  let seenOtherLeadSpace = false;
  let openChar = "";
  let runLen = 0;
  let seenExtraBacktick = false;
  let hasTrailingNonSpace = false;
  const resetLine = () => {
    line = "";
    trailingSpace = false;
    invalidLine = false;
    leadPhase = "lead";
    leadAsciiSpaces = 0;
    seenOtherLeadSpace = false;
    openChar = "";
    runLen = 0;
    seenExtraBacktick = false;
    hasTrailingNonSpace = false;
  };
  const endLine = () => {
    if (leadPhase !== "quote") {
      if (fence === null) {
        const opensFence = (leadPhase === "fence-run" && runLen >= 3)
          || (leadPhase === "fence-info" && (openChar === "~" || !seenExtraBacktick));
        if (opensFence) {
          fence = { char: openChar, len: runLen };
        } else if (!invalidLine) {
          for (let i = 0; i < list.length; i += 1) {
            if (line === list[i] || line === `\`${list[i]}\``) matched[i] = true;
          }
        }
      } else {
        const closesFence = openChar === fence.char
          && runLen >= fence.len
          && (leadPhase === "fence-run" || (leadPhase === "fence-close" && !hasTrailingNonSpace));
        if (closesFence) fence = null;
      }
    }
    resetLine();
  };
  return {
    matched,
    mentioned,
    push(text) {
      if (list.length === 0 || !text) return;
      const combined = mentionTail + text;
      for (let i = 0; i < list.length; i += 1) {
        if (combined.includes(list[i])) mentioned[i] = true;
      }
      mentionTail = maxToken > 1 ? combined.slice(-(maxToken - 1)) : "";
      for (const char of text) {
        if (char === "\n") { endLine(); continue; }
        // Advance quote/fence state even after invalidLine is set so long info strings still track fences.
        if (leadPhase === "lead") {
          if (char === " ") {
            leadAsciiSpaces += 1;
          } else if (/\s/u.test(char)) {
            seenOtherLeadSpace = true;
          } else if (char === ">") {
            leadPhase = "quote";
          } else if ((char === "`" || char === "~") && leadAsciiSpaces <= 3 && !seenOtherLeadSpace) {
            leadPhase = "fence-run";
            openChar = char;
            runLen = 1;
          } else {
            leadPhase = "body";
          }
        } else if (leadPhase === "fence-run") {
          if (char === openChar) {
            runLen += 1;
          } else if (fence === null) {
            if (runLen >= 3) {
              leadPhase = "fence-info";
              seenExtraBacktick = false;
            } else {
              leadPhase = "body";
            }
          } else if (openChar === fence.char && runLen >= fence.len) {
            leadPhase = "fence-close";
            hasTrailingNonSpace = !/\s/u.test(char);
          } else {
            leadPhase = "body";
          }
        } else if (leadPhase === "fence-info") {
          if (openChar === "`" && char === "`") seenExtraBacktick = true;
        } else if (leadPhase === "fence-close") {
          if (!/\s/u.test(char)) hasTrailingNonSpace = true;
        }
        if (invalidLine) continue;
        if (/\s/u.test(char)) { if (line) trailingSpace = true; continue; }
        if (trailingSpace || line.length >= maxToken + 2) { invalidLine = true; continue; }
        line += char;
      }
    },
    end() {
      endLine();
      // Reset cross-line fence and mention state so sequential calls sharing one checker stay isolated.
      fence = null;
      mentionTail = "";
    },
  };
}
