export interface RedactableVaultSecret {
  name: string;
  value: string;
}

export const STATIC_SECRET_PATTERN =
  /\b(?:sk-[a-zA-Z0-9_-]{16,}|gh[pousr]_[a-zA-Z0-9]{20,}|xox[baprs]-[a-zA-Z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|Bearer\s+[a-zA-Z0-9._-]{16,})\b/g;

interface RedactionCandidate {
  needle: string;
  replacement: string;
}

function buildCandidates(secrets: readonly RedactableVaultSecret[]): RedactionCandidate[] {
  const seen = new Set<string>();
  const candidates: RedactionCandidate[] = [];

  const push = (needle: string, name: string, minLength: number) => {
    if (needle.length < minLength || seen.has(needle)) return;
    seen.add(needle);
    candidates.push({ needle, replacement: `[REDACTED:VAULT:${name}]` });
  };

  for (const secret of secrets) {
    if (!secret.value) continue;
    const raw = secret.value;
    const trimmed = raw.trim();
    push(raw, secret.name, 4);
    push(trimmed, secret.name, 4);

    if (trimmed.length >= 6) {
      try {
        const urlEncoded = encodeURIComponent(trimmed);
        if (urlEncoded !== trimmed) push(urlEncoded, secret.name, 6);
      } catch {
        // Ignore malformed surrogate sequences.
      }
      const b64 = Buffer.from(trimmed, 'utf8').toString('base64');
      if (b64 !== trimmed) push(b64, secret.name, 8);
    }
  }

  // Replace longest matches first so partial substrings cannot break longer encodings.
  candidates.sort((a, b) => b.needle.length - a.needle.length);
  return candidates;
}

/**
 * Dynamically scrubs injected Vault secret values (raw, trimmed, URL-encoded,
 * and Base64-encoded variants) plus common static token formats from tool output.
 */
export function redactVaultSecrets(
  text: string,
  secrets?: readonly RedactableVaultSecret[],
  options: { applyStaticPatterns?: boolean } = {},
): string {
  let out = text;
  if (secrets && secrets.length > 0 && out.length > 0) {
    for (const candidate of buildCandidates(secrets)) {
      if (out.includes(candidate.needle)) {
        out = out.split(candidate.needle).join(candidate.replacement);
      }
    }
  }
  if (options.applyStaticPatterns !== false) {
    out = out.replace(STATIC_SECRET_PATTERN, '[REDACTED]');
  }
  return out;
}

/**
 * Redacts Vault secret values across a flat response header map.
 */
export function redactHeaderRecord(
  headers: Record<string, string>,
  secrets?: readonly RedactableVaultSecret[],
): Record<string, string> {
  const cleaned: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    cleaned[key] = redactVaultSecrets(value, secrets);
  }
  return cleaned;
}
