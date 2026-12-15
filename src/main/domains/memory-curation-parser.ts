export type ParsedCurationOp =
  | { op: 'merge'; entries: number[]; text: string; reason?: string }
  | { op: 'retire'; entry: number; why: 'contradicted' | 'obsolete'; reason?: string }
  | { op: 'demote'; entry: number; reason?: string };

/**
 * Parses LLM JSON output from a memory curation run into normalized curation operations.
 */
export function parseCurationJson(rawText: string): ParsedCurationOp[] {
  const trimmed = rawText.trim();
  if (!trimmed) return [];

  let candidate = trimmed;
  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenceMatch?.[1]) {
    candidate = fenceMatch[1].trim();
  } else {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start !== -1 && end > start) {
      candidate = trimmed.slice(start, end + 1);
    }
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    // Malformed curation output fails safe to a no-op batch.
    return [];
  }

  const rawOps =
    parsed && typeof parsed === 'object' && Array.isArray((parsed as { ops?: unknown }).ops)
      ? (parsed as { ops: unknown[] }).ops
      : Array.isArray(parsed)
        ? parsed
        : [];

  const ops: ParsedCurationOp[] = [];
  for (const item of rawOps) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const op = typeof obj.op === 'string' ? obj.op.trim().toLowerCase() : '';
    const reason = typeof obj.reason === 'string' ? obj.reason.trim().slice(0, 120) : undefined;

    if (op === 'merge' && Array.isArray(obj.entries) && typeof obj.text === 'string') {
      const entries = [...new Set(obj.entries.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0))];
      const mergedText = obj.text.replace(/\s+/g, ' ').trim();
      if (entries.length >= 2 && mergedText) {
        ops.push({ op: 'merge', entries, text: mergedText, ...(reason ? { reason } : {}) });
      }
      continue;
    }

    const entry = Number(obj.entry);
    if (!Number.isInteger(entry) || entry <= 0) continue;

    if (op === 'retire') {
      const rawWhy = typeof obj.why === 'string' ? obj.why.trim().toLowerCase() : '';
      const why: 'contradicted' | 'obsolete' = rawWhy === 'contradicted' ? 'contradicted' : 'obsolete';
      ops.push({ op: 'retire', entry, why, ...(reason ? { reason } : {}) });
    } else if (op === 'demote') {
      ops.push({ op: 'demote', entry, ...(reason ? { reason } : {}) });
    }
  }

  return ops;
}
