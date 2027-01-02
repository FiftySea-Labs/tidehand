/**
 * AST-guided 7-bit ASCII Rollup/Vite chunk transformer for main-process and
 * headless-server `.cjs` bundles.
 *
 * Keeping production `.cjs` bundles strictly 7-bit ASCII (`0x00..0x7F`) allows V8
 * to retain OneByte (Latin-1) external/internal source string representation instead
 * of widening multi-megabyte bundles to TwoByte UTF-16 when CJK/emoji literals appear,
 * while preserving exact runtime string, template-literal, identifier, and RegExp
 * (`/u`, `/v`, and non-Unicode) semantics.
 */

import vm from 'node:vm';
import ts from 'typescript';

const NON_ASCII_RE = /[^\x00-\x7f]/;
const NON_ASCII_GLOBAL_RE = /[^\x00-\x7f]/g;

function hex4(codeUnit) {
  return `\\u${codeUnit.toString(16).padStart(4, '0')}`;
}

function escapeStringInteriorToAscii(inner) {
  let out = '';
  let i = 0;
  while (i < inner.length) {
    const ch = inner[i];
    if (ch === '\\' && i + 1 < inner.length) {
      const nextCode = inner.charCodeAt(i + 1);
      if (nextCode < 0x80) {
        out += `\\${inner[i + 1]}`;
      } else {
        out += hex4(nextCode);
      }
      i += 2;
      continue;
    }
    const code = inner.charCodeAt(i);
    if (code >= 0x80) {
      out += hex4(code);
    } else {
      out += ch;
    }
    i += 1;
  }
  return out;
}

function escapeRegexPatternToAscii(pattern, unicodeMode) {
  let out = '';
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === '\\' && i + 1 < pattern.length) {
      const c1 = pattern.charCodeAt(i + 1);
      if (c1 < 0x80) {
        out += `\\${pattern[i + 1]}`;
        i += 2;
        continue;
      }
      if (unicodeMode && c1 >= 0xd800 && c1 <= 0xdbff && i + 2 < pattern.length) {
        const c2 = pattern.charCodeAt(i + 2);
        if (c2 >= 0xdc00 && c2 <= 0xdfff) {
          const cp = ((c1 - 0xd800) << 10) + (c2 - 0xdc00) + 0x10000;
          out += `\\u{${cp.toString(16)}}`;
          i += 3;
          continue;
        }
      }
      out += hex4(c1);
      i += 2;
      continue;
    }
    const c1 = pattern.charCodeAt(i);
    if (c1 >= 0x80) {
      if (unicodeMode && c1 >= 0xd800 && c1 <= 0xdbff && i + 1 < pattern.length) {
        const c2 = pattern.charCodeAt(i + 1);
        if (c2 >= 0xdc00 && c2 <= 0xdfff) {
          const cp = ((c1 - 0xd800) << 10) + (c2 - 0xdc00) + 0x10000;
          out += `\\u{${cp.toString(16)}}`;
          i += 2;
          continue;
        }
      }
      out += hex4(c1);
      i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function escapeIdentifierToAscii(raw) {
  let out = '';
  let i = 0;
  while (i < raw.length) {
    const c1 = raw.charCodeAt(i);
    if (c1 >= 0x80) {
      if (c1 >= 0xd800 && c1 <= 0xdbff && i + 1 < raw.length) {
        const c2 = raw.charCodeAt(i + 1);
        if (c2 >= 0xdc00 && c2 <= 0xdfff) {
          const cp = ((c1 - 0xd800) << 10) + (c2 - 0xdc00) + 0x10000;
          out += `\\u{${cp.toString(16)}}`;
          i += 2;
          continue;
        }
      }
      out += hex4(c1);
      i += 1;
      continue;
    }
    out += raw[i];
    i += 1;
  }
  return out;
}

function escapeGapTriviaToAscii(segment) {
  if (!NON_ASCII_RE.test(segment)) return segment;
  return segment.replace(NON_ASCII_GLOBAL_RE, (ch) => {
    const code = ch.charCodeAt(0);
    // Preserve ECMAScript LineTerminator semantics (\u2028 LS / \u2029 PS) as ASCII newline,
    // and normalize non-ASCII WhiteSpace (\u00A0 NBSP, \uFEFF BOM, \u3000, etc.) to ASCII space
    // so inter-token whitespace outside comments never turns into an invalid \uXXXX token.
    if (code === 0x2028 || code === 0x2029) return '\n';
    if (/\s/u.test(ch)) return ' ';
    return hex4(code);
  });
}

function isStringRawTag(tag) {
  return (
    ts.isPropertyAccessExpression(tag) &&
    ts.isIdentifier(tag.expression) &&
    tag.expression.text === 'String' &&
    tag.name.text === 'raw'
  );
}

function toAsciiJsonStringLiteral(str) {
  return escapeStringInteriorToAscii(JSON.stringify(str));
}

/**
 * Escapes all code units `>= 0x80` in a JavaScript source string into 7-bit ASCII
 * `\uXXXX` / `\u{XXXXX}` escapes and verifies the resulting chunk parses cleanly via `vm.Script`.
 */
export function escapeNonAsciiJs(code, chunkName = 'chunk.cjs') {
  if (!NON_ASCII_RE.test(code)) return code;

  const sf = ts.createSourceFile(chunkName, code, ts.ScriptTarget.ESNext, false, ts.ScriptKind.JS);
  const replacements = [];

  function visit(node) {
    if (ts.isTaggedTemplateExpression(node) && isStringRawTag(node.tag)) {
      const tplStart = node.template.getStart(sf);
      const tplEnd = node.template.getEnd();
      const rawTpl = code.slice(tplStart, tplEnd);
      if (NON_ASCII_RE.test(rawTpl)) {
        if (ts.isNoSubstitutionTemplateLiteral(node.template)) {
          // String.raw`...` with no substitutions evaluates identically to a JSON string of rawText.
          const rawVal = node.template.rawText ?? rawTpl.slice(1, -1);
          replacements.push({
            start: node.getStart(sf),
            end: node.getEnd(),
            text: toAsciiJsonStringLiteral(rawVal),
          });
          return;
        }
        if (ts.isTemplateExpression(node.template)) {
          // Transform String.raw`head${e1}mid${e2}tail` into String.raw({ raw: [...] }, e1, e2)
          // so `.raw` preserves unescaped backslashes while containing zero non-ASCII bytes.
          const rawSegments = [
            toAsciiJsonStringLiteral(node.template.head.rawText ?? ''),
            ...node.template.templateSpans.map((span) => toAsciiJsonStringLiteral(span.literal.rawText ?? '')),
          ];
          const exprTexts = node.template.templateSpans.map((span) => {
            const exprCode = code.slice(span.expression.getStart(sf), span.expression.getEnd());
            return escapeNonAsciiJs(exprCode, chunkName);
          });
          replacements.push({
            start: node.getStart(sf),
            end: node.getEnd(),
            text: `String.raw({ raw: [${rawSegments.join(', ')}] }, ${exprTexts.join(', ')})`,
          });
          return;
        }
      }
    }

    if (ts.isStringLiteral(node)) {
      const start = node.getStart(sf);
      const end = node.getEnd();
      const raw = code.slice(start, end);
      if (NON_ASCII_RE.test(raw)) {
        const quote = raw[0];
        replacements.push({
          start,
          end,
          text: `${quote}${escapeStringInteriorToAscii(raw.slice(1, -1))}${quote}`,
        });
      }
      return;
    }

    if (ts.isNoSubstitutionTemplateLiteral(node)) {
      const start = node.getStart(sf);
      const end = node.getEnd();
      const raw = code.slice(start, end);
      if (NON_ASCII_RE.test(raw)) {
        replacements.push({
          start,
          end,
          text: `\`${escapeStringInteriorToAscii(raw.slice(1, -1))}\``,
        });
      }
      return;
    }

    if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node)) {
      const start = node.getStart(sf);
      const end = node.getEnd();
      const raw = code.slice(start, end);
      if (NON_ASCII_RE.test(raw)) {
        const open = raw[0];
        replacements.push({
          start,
          end,
          text: `${open}${escapeStringInteriorToAscii(raw.slice(1, -2))}\${`,
        });
      }
      return;
    }

    if (ts.isTemplateTail(node)) {
      const start = node.getStart(sf);
      const end = node.getEnd();
      const raw = code.slice(start, end);
      if (NON_ASCII_RE.test(raw)) {
        replacements.push({
          start,
          end,
          text: `}${escapeStringInteriorToAscii(raw.slice(1, -1))}\``,
        });
      }
      return;
    }

    if (ts.isRegularExpressionLiteral(node)) {
      const start = node.getStart(sf);
      const end = node.getEnd();
      const raw = code.slice(start, end);
      if (NON_ASCII_RE.test(raw)) {
        const lastSlash = raw.lastIndexOf('/');
        const pattern = raw.slice(1, lastSlash);
        const flags = raw.slice(lastSlash + 1);
        const unicodeMode = flags.includes('u') || flags.includes('v');
        replacements.push({
          start,
          end,
          text: `/${escapeRegexPatternToAscii(pattern, unicodeMode)}/${flags}`,
        });
      }
      return;
    }

    if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) {
      const start = node.getStart(sf);
      const end = node.getEnd();
      const raw = code.slice(start, end);
      if (NON_ASCII_RE.test(raw)) {
        replacements.push({
          start,
          end,
          text: escapeIdentifierToAscii(raw),
        });
      }
      return;
    }

    ts.forEachChild(node, visit);
  }

  visit(sf);
  replacements.sort((a, b) => a.start - b.start);

  const parts = [];
  let cursor = 0;
  for (const rep of replacements) {
    if (rep.start > cursor) {
      parts.push(escapeGapTriviaToAscii(code.slice(cursor, rep.start)));
    }
    parts.push(rep.text);
    cursor = rep.end;
  }
  if (cursor < code.length) {
    parts.push(escapeGapTriviaToAscii(code.slice(cursor)));
  }

  const output = parts.join('');
  if (NON_ASCII_RE.test(output)) {
    throw new Error(`[vite-ascii-plugin] Non-ASCII byte remained in ${chunkName} after escaping.`);
  }
  // Parse-check the transformed bundle to guarantee 0 broken string, template, or regex tokens.
  new vm.Script(output, { filename: chunkName });
  return output;
}

export function viteAsciiPlugin() {
  return {
    name: 'tidehand:cjs-ascii-escape',
    renderChunk(code, chunk) {
      if (!chunk.fileName.endsWith('.cjs')) return null;
      const escaped = escapeNonAsciiJs(code, chunk.fileName);
      if (escaped === code) return null;
      return { code: escaped, map: null };
    },
    generateBundle(_options, bundle) {
      for (const [fileName, entry] of Object.entries(bundle)) {
        if (entry && entry.type === 'chunk' && fileName.endsWith('.cjs') && typeof entry.code === 'string') {
          // Re-apply after minification because Oxc/Rolldown minifiers fold \uXXXX escapes back into UTF-8 literals.
          entry.code = escapeNonAsciiJs(entry.code, fileName);
        }
      }
    },
  };
}
