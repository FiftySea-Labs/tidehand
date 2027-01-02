import type { Data, PromptMessage, PromptPart } from '../../shared/host';

const MAX_SANITIZE_DEPTH = 32;

/**
 * Strips embedded NUL (`\u0000`) code units from a string.
 * Fast-paths clean strings with zero allocations.
 */
export function stripNulChars(text: string): string {
  return text.includes('\u0000') ? text.replace(/\u0000+/gu, '') : text;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (Buffer.isBuffer(value) || ArrayBuffer.isView(value) || value instanceof Date || value instanceof RegExp) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function sanitizeNode(value: unknown, seen: WeakSet<object>, depth: number): unknown {
  if (typeof value === 'string') {
    return stripNulChars(value);
  }
  if (!value || typeof value !== 'object' || depth >= MAX_SANITIZE_DEPTH) {
    return value;
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) return value;
    seen.add(value);
    let mutated = false;
    const out = new Array<unknown>(value.length);
    for (let i = 0; i < value.length; i += 1) {
      const item = value[i];
      const nextItem = sanitizeNode(item, seen, depth + 1);
      out[i] = nextItem;
      if (nextItem !== item) mutated = true;
    }
    seen.delete(value);
    return mutated ? out : value;
  }
  if (!isPlainObject(value)) {
    return value;
  }
  if (seen.has(value)) return value;
  seen.add(value);
  let mutated = false;
  const out: Data = {};
  for (const [rawKey, entry] of Object.entries(value)) {
    const cleanKey = stripNulChars(rawKey);
    const nextEntry = sanitizeNode(entry, seen, depth + 1);
    out[cleanKey] = nextEntry;
    if (cleanKey !== rawKey || nextEntry !== entry) {
      mutated = true;
    }
  }
  seen.delete(value);
  return mutated ? out : value;
}

/**
 * Recursively strips `\u0000` code units from strings inside tool execution results
 * and wire payloads (such as UTF-16 `wsl.exe` or PowerShell output) before storing
 * or forwarding to model providers. Preserves object identity when clean.
 */
export function sanitizeToolOutputNul<T>(value: T): T {
  if (typeof value === 'string') {
    return stripNulChars(value) as unknown as T;
  }
  if (!value || typeof value !== 'object') {
    return value;
  }
  return sanitizeNode(value, new WeakSet<object>(), 0) as T;
}

/**
 * Sanitizes `\u0000` code units from a `PromptMessage` and its text parts
 * without allocating when clean.
 */
export function sanitizePromptMessageNul(message: PromptMessage): PromptMessage {
  const cleanContent = stripNulChars(message.content);
  let partsMutated = false;
  let nextParts: PromptPart[] | undefined = message.parts;
  if (Array.isArray(message.parts) && message.parts.length > 0) {
    const candidateParts = message.parts.map((part) => {
      if (part.type === 'text') {
        const cleanText = stripNulChars(part.text);
        if (cleanText !== part.text) {
          partsMutated = true;
          return { ...part, text: cleanText };
        }
      }
      return part;
    });
    if (partsMutated) nextParts = candidateParts;
  }
  if (cleanContent === message.content && !partsMutated) {
    return message;
  }
  return {
    ...message,
    content: cleanContent,
    ...(nextParts ? { parts: nextParts } : {}),
  };
}
