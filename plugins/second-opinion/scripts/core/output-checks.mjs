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

// One token per line, because the producer is a composer writing an array and the
// consumer was a human retyping it — that retyping is what this flag removes, so
// the format has to survive whatever wrote the file. A Windows producer adds a BOM
// and CRLF, and an editor leaves trailing spaces; all three would otherwise die in
// the "no whitespace" check in cli-parser.mjs with the file looking correct to the caller.
// Trimming each line makes "ignore blank lines" a special case of one rule rather
// than a second rule. Zero tokens is refused rather than treated as "no check
// requested": the caller named a file, so an empty one is a mistake, not a choice.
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

// 저자 본문 텍스트만 이 검사기에 넣는다(JSON 래퍼나 도구 기록은 넣지 않는다).
// 후보 1줄과 언급 꼬리만 유지해 아주 긴 줄이 들어와도 메모리가 무한정 늘어나지 않는다.
export function createOutputMarkerCheck(tokens = []) {
  const list = Array.isArray(tokens) ? tokens : [];
  const matched = list.map(() => false);
  const mentioned = list.map(() => false);
  const maxToken = Math.max(0, ...list.map((token) => token.length));
  let mentionTail = "";
  let line = "";
  let trailingSpace = false;
  let invalidLine = false;
  const endLine = () => {
    if (!invalidLine) {
      for (let i = 0; i < list.length; i += 1) {
        if (line === list[i] || line === `\`${list[i]}\``) matched[i] = true;
      }
    }
    line = "";
    trailingSpace = false;
    invalidLine = false;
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
        if (invalidLine) continue;
        if (/\s/u.test(char)) { if (line) trailingSpace = true; continue; }
        if (trailingSpace || line.length >= maxToken + 2) { invalidLine = true; continue; }
        line += char;
      }
    },
    end: endLine,
  };
}
