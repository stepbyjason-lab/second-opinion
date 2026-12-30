const WHITESPACE_OR_CONTROL = /[\s\x00-\x1f\x7f-\x9f]/;
const WHITESPACE_OR_CONTROL_RUN = /[\s\x00-\x1f\x7f-\x9f]+/g;

// Merges whitespace/control-char (including C1) variants and overlapping secret spans into single [REDACTED] markers.
export function redactSecrets(text, secrets = []) {
  const value = String(text);
  let view = "";
  const from = [];
  const to = [];
  for (let index = 0; index < value.length;) {
    let next = index + 1;
    if (WHITESPACE_OR_CONTROL.test(value[index])) {
      while (next < value.length && WHITESPACE_OR_CONTROL.test(value[next])) next += 1;
      view += " ";
    } else {
      view += value[index];
    }
    from.push(index);
    to.push(next);
    index = next;
  }
  const needles = new Set();
  for (const secret of secrets) {
    if (!secret) continue;
    const normalized = String(secret).replace(WHITESPACE_OR_CONTROL_RUN, " ");
    const trimmed = normalized.trim();
    if (!trimmed) continue;
    needles.add(normalized);
    needles.add(trimmed);
  }
  const spans = [];
  for (const needle of needles) {
    if (!needle) continue;
    for (let at = view.indexOf(needle); at !== -1; at = view.indexOf(needle, at + 1)) {
      spans.push([at, at + needle.length]);
    }
  }
  if (spans.length === 0) return value;
  spans.sort((left, right) => left[0] - right[0]);
  const merged = [];
  for (const [start, end] of spans) {
    const last = merged.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  let result = "";
  let cursor = 0;
  for (const [start, end] of merged) {
    result += `${value.slice(cursor, from[start])}[REDACTED]`;
    cursor = to[end - 1];
  }
  return `${result}${value.slice(cursor)}`;
}

export function redactDeep(value, secrets) {
  if (typeof value === "string") return redactSecrets(value, secrets);
  if (Array.isArray(value)) return value.map((item) => redactDeep(item, secrets));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactDeep(item, secrets)]));
  }
  return value;
}

// Redact before truncating so secret prefixes cannot survive the cut,
// then collapse control characters to spaces for single-line portable receipt safety.
export function sanitizeDiagnosticText(text, secrets = [], maxLength = 1024) {
  const redacted = redactSecrets(text ?? "", secrets);
  return redacted.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, maxLength);
}
