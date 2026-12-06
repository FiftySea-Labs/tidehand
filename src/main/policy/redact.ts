/**
 * Canonical inline secret token redaction shared across context compaction,
 * memory extraction, Flow DAG handoffs, workspace search, and cross-provider handoffs.
 */

export const SECRET_CREDENTIAL_RE =
  /\b(?:sk-[a-zA-Z0-9_-]{16,}|gh[pousr]_[a-zA-Z0-9]{20,}|xox[baprs]-[a-zA-Z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|Bearer\s+[a-zA-Z0-9._-]{16,})(?=$|[^a-zA-Z0-9._-])/;

export function redactInlineSecrets(text: string, replacement = '[redacted]'): string {
  return text.replace(new RegExp(SECRET_CREDENTIAL_RE.source, 'g'), replacement);
}
