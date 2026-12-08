/**
 * Sanitizes unpaired UTF-16 surrogates in strings and serialized JSON payloads
 * so strict upstream JSON parsers (e.g., DeepSeek, Anthropic, OpenAI) never
 * reject outbound requests with HTTP 400 "lone leading/trailing surrogate".
 */

const REPLACEMENT_CHAR = '\uFFFD';
const REPLACEMENT_ESCAPE = '\\ufffd';
const HEX4_RE = /^[0-9a-fA-F]{4}$/;

/**
 * Replaces any unpaired UTF-16 surrogate code units in a JS string with U+FFFD,
 * preserving valid surrogate pairs (emoji, CJK Extension B, etc.).
 */
export function sanitizeLoneSurrogates(value: string): string {
  if (typeof value.toWellFormed === 'function') {
    return value.toWellFormed();
  }
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += value[i]! + value[i + 1]!;
        i += 1;
      } else {
        out += REPLACEMENT_CHAR;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += REPLACEMENT_CHAR;
    } else {
      out += value[i]!;
    }
  }
  return out;
}

/**
 * Serializes a value to JSON while replacing any lone UTF-16 surrogates in both
 * string values and object keys with U+FFFD so strict JSON parsers never fail.
 */
export function safeJsonStringify(value: unknown): string {
  const raw = JSON.stringify(value, (_key, entry) =>
    typeof entry === 'string' ? sanitizeLoneSurrogates(entry) : entry,
  );
  return typeof raw === 'string' ? sanitizeJsonSurrogateEscapes(raw) : '';
}

function parseHex4(text: string, start: number): number | undefined {
  if (start + 4 > text.length) return undefined;
  const slice = text.slice(start, start + 4);
  if (!HEX4_RE.test(slice)) return undefined;
  return Number.parseInt(slice, 16);
}

/**
 * Sanitizes an already-serialized JSON string so it contains neither raw lone
 * UTF-16 surrogates nor unpaired `\uD800`–`\uDFFF` hex escapes inside JSON
 * string literals. Valid surrogate pairs (`\uD83D\uDE80`) and escaped
 * backslashes (`\\uD83D`) are preserved verbatim.
 */
export function sanitizeJsonSurrogateEscapes(rawJson: string): string {
  const wellFormed = sanitizeLoneSurrogates(rawJson);
  if (!wellFormed.includes('\\u')) {
    return wellFormed;
  }

  let out = '';
  let lastFlush = 0;
  let inString = false;

  for (let i = 0; i < wellFormed.length; i += 1) {
    const ch = wellFormed.charCodeAt(i);
    if (!inString) {
      if (ch === 0x22 /* " */) {
        inString = true;
      }
      continue;
    }

    if (ch === 0x22 /* " */) {
      inString = false;
      continue;
    }

    if (ch !== 0x5c /* \ */) {
      continue;
    }

    const next = wellFormed.charCodeAt(i + 1);
    if (next !== 0x75 /* u */) {
      // Skip the escaped character (including `\\` and `\"`) so we never misread `\\uD800`.
      i += 1;
      continue;
    }

    const code = parseHex4(wellFormed, i + 2);
    if (code === undefined) {
      i += 1;
      continue;
    }

    if (code >= 0xd800 && code <= 0xdbff) {
      // High surrogate escape: valid only when immediately followed by a low surrogate escape.
      const isPair =
        wellFormed.charCodeAt(i + 6) === 0x5c &&
        wellFormed.charCodeAt(i + 7) === 0x75 &&
        (() => {
          const low = parseHex4(wellFormed, i + 8);
          return low !== undefined && low >= 0xdc00 && low <= 0xdfff;
        })();
      if (isPair) {
        i += 11; // Advance past both \uXXXX\uYYYY (12 chars total; loop adds +1).
        continue;
      }
      out += wellFormed.slice(lastFlush, i) + REPLACEMENT_ESCAPE;
      i += 5; // Advance past \uXXXX (6 chars total; loop adds +1).
      lastFlush = i + 1;
      continue;
    }

    if (code >= 0xdc00 && code <= 0xdfff) {
      // Unpaired low surrogate escape.
      out += wellFormed.slice(lastFlush, i) + REPLACEMENT_ESCAPE;
      i += 5;
      lastFlush = i + 1;
      continue;
    }

    i += 5;
  }

  if (lastFlush === 0) return wellFormed;
  return out + wellFormed.slice(lastFlush);
}
