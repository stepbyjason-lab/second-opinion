export function normalizeUsage(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const prompt = raw.prompt_tokens ?? raw.input_tokens ?? raw.inputTokens ?? raw.promptTokenCount;
  const completion = raw.completion_tokens ?? raw.output_tokens ?? raw.outputTokens ?? raw.candidatesTokenCount;
  const total = raw.total_tokens ?? raw.totalTokens ?? raw.totalTokenCount;
  const normalized = {};
  if (Number.isFinite(prompt)) normalized.prompt_tokens = prompt;
  if (Number.isFinite(completion)) normalized.completion_tokens = completion;
  if (Number.isFinite(total)) normalized.total_tokens = total;
  else if (Number.isFinite(prompt) && Number.isFinite(completion)) normalized.total_tokens = prompt + completion;
  return Object.keys(normalized).length ? normalized : null;
}
