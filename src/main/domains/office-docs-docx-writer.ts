/**
 * Zero-dependency OOXML `.docx` writer powered by `fflate` and `marked` lexer.
 *
 * Used by both built-in `docs_create_docx` (`office-docs-tools.ts`) and Project
 * multi-chapter Compile Export (`projects/compile-export.ts`).
 */

import { strToU8, zipSync } from 'fflate';
import { Marked, type Token, type Tokens } from 'marked';

const ILLEGAL_XML_10_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/g;

function escapeXml(value: unknown): string {
  const normalized = String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(ILLEGAL_XML_10_RE, '');
  const wellFormed = typeof normalized.toWellFormed === 'function' ? normalized.toWellFormed() : normalized;
  return wellFormed
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export interface SimpleDocxSectionInput {
  heading?: string;
  paragraphs?: string[];
  bullets?: string[];
  table?: string[][];
}

export interface SimpleDocxInput {
  title?: string;
  sections: SimpleDocxSectionInput[];
}

interface InlineRunStyle {
  bold?: boolean;
  italic?: boolean;
  code?: boolean;
  strike?: boolean;
  sizeHalfPt?: number;
  colorHex?: string;
}

function renderRunXml(text: string, style: InlineRunStyle = {}): string {
  if (!text) return '';
  const rPrParts: string[] = [];
  if (style.bold) rPrParts.push('<w:b/>');
  if (style.italic) rPrParts.push('<w:i/>');
  if (style.strike) rPrParts.push('<w:strike/>');
  if (style.code) {
    rPrParts.push('<w:rFonts w:ascii="Courier New" w:hAnsi="Courier New" w:cs="Courier New"/>');
    rPrParts.push('<w:shd w:val="clear" w:color="auto" w:fill="F3F1ED"/>');
  }
  if (style.sizeHalfPt) {
    rPrParts.push(`<w:sz w:val="${style.sizeHalfPt}"/><w:szCs w:val="${style.sizeHalfPt}"/>`);
  }
  if (style.colorHex) {
    rPrParts.push(`<w:color w:val="${style.colorHex}"/>`);
  }
  const rPr = rPrParts.length > 0 ? `<w:rPr>${rPrParts.join('')}</w:rPr>` : '';
  const normalized = String(text ?? '').replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length === 1) {
    return `<w:r>${rPr}<w:t xml:space="preserve">${escapeXml(normalized)}</w:t></w:r>`;
  }
  return lines
    .map((segment, idx) => {
      const br = idx > 0 ? '<w:br/>' : '';
      return `<w:r>${rPr}${br}<w:t xml:space="preserve">${escapeXml(segment)}</w:t></w:r>`;
    })
    .join('');
}

function renderInlineTokens(tokens: readonly Token[] | undefined, inherited: InlineRunStyle = {}): string {
  if (!tokens || tokens.length === 0) return '';
  const parts: string[] = [];
  for (const token of tokens) {
    switch (token.type) {
      case 'text': {
        const textTok = token as Tokens.Text;
        if (textTok.tokens && textTok.tokens.length > 0) {
          parts.push(renderInlineTokens(textTok.tokens, inherited));
        } else {
          parts.push(renderRunXml(textTok.text, inherited));
        }
        break;
      }
      case 'escape': {
        parts.push(renderRunXml((token as Tokens.Escape).text, inherited));
        break;
      }
      case 'strong': {
        const strongTok = token as Tokens.Strong;
        parts.push(renderInlineTokens(strongTok.tokens, { ...inherited, bold: true }));
        break;
      }
      case 'em': {
        const emTok = token as Tokens.Em;
        parts.push(renderInlineTokens(emTok.tokens, { ...inherited, italic: true }));
        break;
      }
      case 'del': {
        const delTok = token as Tokens.Del;
        parts.push(renderInlineTokens(delTok.tokens, { ...inherited, strike: true }));
        break;
      }
      case 'codespan': {
        const codeTok = token as Tokens.Codespan;
        parts.push(renderRunXml(codeTok.text, { ...inherited, code: true, sizeHalfPt: inherited.sizeHalfPt ?? 20 }));
        break;
      }
      case 'br': {
        parts.push('<w:r><w:br/></w:r>');
        break;
      }
      case 'link': {
        const linkTok = token as Tokens.Link;
        const inner = renderInlineTokens(linkTok.tokens, { ...inherited, colorHex: 'B83D28' });
        if (inner) parts.push(inner);
        else parts.push(renderRunXml(linkTok.text || linkTok.href, { ...inherited, colorHex: 'B83D28' }));
        break;
      }
      case 'image': {
        const imgTok = token as Tokens.Image;
        const label = imgTok.text?.trim() ? `[Image: ${imgTok.text.trim()}]` : '[Image]';
        parts.push(renderRunXml(label, { ...inherited, italic: true, colorHex: '666666' }));
        break;
      }
      default: {
        const raw = 'text' in token && typeof token.text === 'string' ? token.text : token.raw;
        if (raw) parts.push(renderRunXml(raw, inherited));
        break;
      }
    }
  }
  return parts.join('');
}

function paragraphXml(
  runsXml: string,
  opts: {
    spaceBefore?: number;
    spaceAfter?: number;
    indentLeft?: number;
    keepNext?: boolean;
    borderLeft?: boolean;
    shadingFill?: string;
    headingStyleId?: string;
  } = {},
): string {
  const pPrParts: string[] = [];
  if (opts.headingStyleId) pPrParts.push(`<w:pStyle w:val="${opts.headingStyleId}"/>`);
  if (opts.keepNext) pPrParts.push('<w:keepNext/>');
  if (opts.spaceBefore !== undefined || opts.spaceAfter !== undefined) {
    const before = opts.spaceBefore !== undefined ? ` w:before="${opts.spaceBefore}"` : '';
    const after = opts.spaceAfter !== undefined ? ` w:after="${opts.spaceAfter}"` : '';
    pPrParts.push(`<w:spacing${before}${after} w:line="312" w:lineRule="auto"/>`);
  }
  if (opts.indentLeft) {
    pPrParts.push(`<w:ind w:left="${opts.indentLeft}"/>`);
  }
  if (opts.borderLeft) {
    pPrParts.push('<w:pBdr><w:left w:val="single" w:sz="12" w:space="8" w:color="D6D2CA"/></w:pBdr>');
  }
  if (opts.shadingFill) {
    pPrParts.push(`<w:shd w:val="clear" w:color="auto" w:fill="${opts.shadingFill}"/>`);
  }
  const pPr = pPrParts.length > 0 ? `<w:pPr>${pPrParts.join('')}</w:pPr>` : '';
  return `<w:p>${pPr}${runsXml}</w:p>`;
}

function pageBreakXml(): string {
  return '<w:p><w:r><w:br w:type="page"/></w:r></w:p>';
}

function renderTableXml(headerCells: readonly string[], bodyRows: readonly (readonly string[])[]): string {
  const allRows: Array<{ isHeader: boolean; cells: readonly string[] }> = [];
  if (headerCells.length > 0) allRows.push({ isHeader: true, cells: headerCells });
  for (const row of bodyRows) allRows.push({ isHeader: false, cells: row });
  if (allRows.length === 0) return '';

  const colCount = allRows.reduce((max, row) => Math.max(max, row.cells.length), 0);
  if (colCount === 0) return '';

  const tblPr =
    '<w:tblPr>' +
    '<w:tblW w:w="9000" w:type="dxa"/>' +
    '<w:tblBorders>' +
    '<w:top w:val="single" w:sz="4" w:space="0" w:color="DEDAD4"/>' +
    '<w:left w:val="single" w:sz="4" w:space="0" w:color="DEDAD4"/>' +
    '<w:bottom w:val="single" w:sz="4" w:space="0" w:color="DEDAD4"/>' +
    '<w:right w:val="single" w:sz="4" w:space="0" w:color="DEDAD4"/>' +
    '<w:insideH w:val="single" w:sz="4" w:space="0" w:color="DEDAD4"/>' +
    '<w:insideV w:val="single" w:sz="4" w:space="0" w:color="DEDAD4"/>' +
    '</w:tblBorders>' +
    '</w:tblPr>';

  const colWidth = Math.max(1, Math.floor(9000 / colCount));
  const tblGrid = `<w:tblGrid>${`<w:gridCol w:w="${colWidth}"/>`.repeat(colCount)}</w:tblGrid>`;

  const rowsXml = allRows
    .map(({ isHeader, cells }) => {
      const tcParts: string[] = [];
      for (let i = 0; i < colCount; i += 1) {
        if (i < cells.length) {
          const tcPr = isHeader
            ? '<w:tcPr><w:shd w:val="clear" w:color="auto" w:fill="F5F3F0"/></w:tcPr>'
            : '<w:tcPr/>';
          tcParts.push(
            `<w:tc>${tcPr}<w:p><w:pPr><w:spacing w:before="60" w:after="60"/></w:pPr>${cells[i]}</w:p></w:tc>`,
          );
        } else {
          tcParts.push('<w:tc><w:p/></w:tc>');
        }
      }
      return `<w:tr>${tcParts.join('')}</w:tr>`;
    })
    .join('');

  return `<w:tbl>${tblPr}${tblGrid}${rowsXml}</w:tbl>`;
}

const MAX_LIST_DEPTH = 8;

function renderBlockquoteTokens(tokens: readonly Token[], out: string[], depth: number): void {
  const clampedDepth = Math.min(depth, MAX_LIST_DEPTH);
  const indentLeft = 360 * (clampedDepth + 1);
  const quoteStyle: InlineRunStyle = { italic: true, sizeHalfPt: 22, colorHex: '55524E' };

  for (const child of tokens) {
    switch (child.type) {
      case 'paragraph': {
        const p = child as Tokens.Paragraph;
        const runs = renderInlineTokens(p.tokens, quoteStyle) || renderRunXml(p.text, quoteStyle);
        out.push(paragraphXml(runs, { indentLeft, borderLeft: true, spaceBefore: 60, spaceAfter: 100 }));
        break;
      }
      case 'text': {
        const t = child as Tokens.Text;
        const runs = t.tokens ? renderInlineTokens(t.tokens, quoteStyle) : renderRunXml(t.text, quoteStyle);
        out.push(paragraphXml(runs, { indentLeft, borderLeft: true, spaceBefore: 60, spaceAfter: 100 }));
        break;
      }
      case 'heading': {
        const h = child as Tokens.Heading;
        const runs =
          renderInlineTokens(h.tokens, { ...quoteStyle, bold: true }) ||
          renderRunXml(h.text, { ...quoteStyle, bold: true });
        out.push(
          paragraphXml(runs, { indentLeft, borderLeft: true, spaceBefore: 80, spaceAfter: 100, keepNext: true }),
        );
        break;
      }
      case 'blockquote': {
        const nested = child as Tokens.Blockquote;
        renderBlockquoteTokens(nested.tokens ?? [], out, Math.min(clampedDepth + 1, MAX_LIST_DEPTH));
        break;
      }
      case 'list': {
        const list = child as Tokens.List;
        const start = typeof list.start === 'number' && Number.isFinite(list.start) ? list.start : 1;
        list.items.forEach((item, idx) => {
          const prefix = list.ordered ? `${start + idx}. ` : '• ';
          const prefixRun = renderRunXml(prefix, { ...quoteStyle, bold: list.ordered });
          const bodyRuns = item.tokens
            ? renderInlineTokens(
                item.tokens.flatMap((t) => ('tokens' in t && Array.isArray(t.tokens) ? t.tokens : [t])),
                quoteStyle,
              )
            : renderRunXml(item.text, quoteStyle);
          out.push(
            paragraphXml(`${prefixRun}${bodyRuns || renderRunXml(item.text, quoteStyle)}`, {
              indentLeft: indentLeft + 240,
              borderLeft: true,
              spaceAfter: 60,
            }),
          );
        });
        break;
      }
      case 'code': {
        const code = child as Tokens.Code;
        out.push(
          paragraphXml(renderRunXml(code.text, { code: true, sizeHalfPt: 19, colorHex: '55524E' }), {
            indentLeft,
            borderLeft: true,
            shadingFill: 'F6F4F0',
            spaceBefore: 60,
            spaceAfter: 100,
          }),
        );
        break;
      }
      case 'space':
        break;
      default: {
        if ('text' in child && typeof child.text === 'string' && child.text.trim()) {
          out.push(
            paragraphXml(renderRunXml(child.text.trim(), quoteStyle), {
              indentLeft,
              borderLeft: true,
              spaceBefore: 60,
              spaceAfter: 100,
            }),
          );
        }
        break;
      }
    }
  }
}

function renderBlockTokens(tokens: readonly Token[], out: string[], listDepth = 0): void {
  const clampedDepth = Math.min(listDepth, MAX_LIST_DEPTH);
  for (const token of tokens) {
    switch (token.type) {
      case 'heading': {
        const h = token as Tokens.Heading;
        const depth = Math.max(1, Math.min(4, h.depth));
        const sizeHalfPt = depth === 1 ? 34 : depth === 2 ? 28 : depth === 3 ? 24 : 22;
        const spaceBefore = depth === 1 ? 300 : depth === 2 ? 240 : 180;
        const runs = renderInlineTokens(h.tokens, { bold: true, sizeHalfPt });
        out.push(
          paragraphXml(runs || renderRunXml(h.text, { bold: true, sizeHalfPt }), {
            spaceBefore,
            spaceAfter: 100,
            keepNext: true,
            headingStyleId: `Heading${depth}`,
          }),
        );
        break;
      }
      case 'paragraph': {
        const p = token as Tokens.Paragraph;
        const runs = renderInlineTokens(p.tokens, { sizeHalfPt: 22 });
        out.push(paragraphXml(runs || renderRunXml(p.text, { sizeHalfPt: 22 }), { spaceAfter: 120 }));
        break;
      }
      case 'text': {
        const t = token as Tokens.Text;
        const runs = t.tokens
          ? renderInlineTokens(t.tokens, { sizeHalfPt: 22 })
          : renderRunXml(t.text, { sizeHalfPt: 22 });
        out.push(paragraphXml(runs, { spaceAfter: 80 }));
        break;
      }
      case 'list': {
        const list = token as Tokens.List;
        const start = typeof list.start === 'number' && Number.isFinite(list.start) ? list.start : 1;
        list.items.forEach((item, idx) => {
          const prefix = list.ordered ? `${start + idx}. ` : '• ';
          const indentLeft = 360 * (clampedDepth + 1);
          const itemTokens = item.tokens ?? [];
          const inlineParts: string[] = [];
          const nestedBlocks: Token[] = [];
          for (const child of itemTokens) {
            if (
              child.type === 'list' ||
              child.type === 'blockquote' ||
              child.type === 'code' ||
              child.type === 'table'
            ) {
              nestedBlocks.push(child);
            } else if (child.type === 'text' || child.type === 'paragraph') {
              const childTok = child as Tokens.Text | Tokens.Paragraph;
              inlineParts.push(
                childTok.tokens
                  ? renderInlineTokens(childTok.tokens, { sizeHalfPt: 22 })
                  : renderRunXml(childTok.text, { sizeHalfPt: 22 }),
              );
            } else {
              inlineParts.push(renderInlineTokens([child], { sizeHalfPt: 22 }));
            }
          }
          const prefixRun = renderRunXml(prefix, { bold: list.ordered, sizeHalfPt: 22 });
          const bodyRuns = inlineParts.join('') || renderRunXml(item.text, { sizeHalfPt: 22 });
          out.push(paragraphXml(`${prefixRun}${bodyRuns}`, { indentLeft, spaceAfter: 60 }));
          if (nestedBlocks.length > 0) {
            renderBlockTokens(nestedBlocks, out, Math.min(clampedDepth + 1, MAX_LIST_DEPTH));
          }
        });
        break;
      }
      case 'blockquote': {
        const bq = token as Tokens.Blockquote;
        const beforeLen = out.length;
        if (bq.tokens && bq.tokens.length > 0) {
          renderBlockquoteTokens(bq.tokens, out, clampedDepth);
        }
        if (out.length === beforeLen && bq.text.trim()) {
          out.push(
            paragraphXml(renderRunXml(bq.text.trim(), { italic: true, sizeHalfPt: 22, colorHex: '55524E' }), {
              indentLeft: 360 * (clampedDepth + 1),
              borderLeft: true,
              spaceBefore: 80,
              spaceAfter: 120,
            }),
          );
        }
        break;
      }
      case 'code': {
        const code = token as Tokens.Code;
        out.push(
          paragraphXml(renderRunXml(code.text, { code: true, sizeHalfPt: 19 }), {
            indentLeft: 200,
            shadingFill: 'F6F4F0',
            spaceBefore: 100,
            spaceAfter: 120,
          }),
        );
        break;
      }
      case 'table': {
        const tbl = token as Tokens.Table;
        const headers = tbl.header.map((cell) => renderInlineTokens(cell.tokens, { bold: true, sizeHalfPt: 20 }));
        const rows = tbl.rows.map((row) => row.map((cell) => renderInlineTokens(cell.tokens, { sizeHalfPt: 20 })));
        out.push(renderTableXml(headers, rows));
        break;
      }
      case 'hr': {
        out.push(
          '<w:p><w:pPr><w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="E6E2DC"/></w:pBdr>' +
            '<w:spacing w:before="120" w:after="120"/></w:pPr></w:p>',
        );
        break;
      }
      case 'space':
        break;
      default: {
        if ('text' in token && typeof token.text === 'string' && token.text.trim()) {
          out.push(paragraphXml(renderRunXml(token.text.trim(), { sizeHalfPt: 22 }), { spaceAfter: 100 }));
        }
        break;
      }
    }
  }
}

function buildStylesXml(): string {
  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
    `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/>` +
    `<w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="PingFang SC"/><w:sz w:val="22"/></w:rPr></w:style>` +
    `<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/>` +
    `<w:pPr><w:keepNext/></w:pPr><w:rPr><w:b/><w:sz w:val="34"/></w:rPr></w:style>` +
    `<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/>` +
    `<w:pPr><w:keepNext/></w:pPr><w:rPr><w:b/><w:sz w:val="28"/></w:rPr></w:style>` +
    `<w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:basedOn w:val="Normal"/>` +
    `<w:pPr><w:keepNext/></w:pPr><w:rPr><w:b/><w:sz w:val="24"/></w:rPr></w:style>` +
    `<w:style w:type="paragraph" w:styleId="Heading4"><w:name w:val="heading 4"/><w:basedOn w:val="Normal"/>` +
    `<w:pPr><w:keepNext/></w:pPr><w:rPr><w:b/><w:sz w:val="22"/></w:rPr></w:style>` +
    `</w:styles>`
  );
}

function packDocxXml(bodyBlocksXml: string): Uint8Array {
  const entries: Record<string, Uint8Array> = {
    '[Content_Types].xml': strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
        `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
        `<Default Extension="xml" ContentType="application/xml"/>` +
        `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
        `<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>` +
        `</Types>`,
    ),
    '_rels/.rels': strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>` +
        `</Relationships>`,
    ),
    'word/_rels/document.xml.rels': strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
        `</Relationships>`,
    ),
    'word/styles.xml': strToU8(buildStylesXml()),
    'word/document.xml': strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${bodyBlocksXml}<w:sectPr/></w:body></w:document>`,
    ),
  };
  return zipSync(entries, { level: 6 });
}

/**
 * Generates a standard OOXML `.docx` archive from structured sections (used by `docs_create_docx`).
 */
export function buildDocxBytes(doc: SimpleDocxInput): Uint8Array {
  const blocks: string[] = [];
  const addPara = (text: string, bold = false, sizeHalfPt?: number, headingStyleId?: string) => {
    blocks.push(
      paragraphXml(renderRunXml(text, { bold, sizeHalfPt }), {
        spaceAfter: 100,
        ...(headingStyleId ? { headingStyleId, keepNext: true } : {}),
      }),
    );
  };

  if (doc.title) addPara(doc.title, true, 36, 'Heading1');
  for (const sec of doc.sections) {
    if (sec.heading) addPara(sec.heading, true, 28, 'Heading2');
    for (const p of sec.paragraphs ?? []) addPara(p, false, 22);
    for (const b of sec.bullets ?? []) {
      blocks.push(paragraphXml(renderRunXml(`• ${b}`, { sizeHalfPt: 22 }), { indentLeft: 360, spaceAfter: 60 }));
    }
    if (sec.table && sec.table.length > 0) {
      const [head, ...rest] = sec.table;
      const headRuns = (head ?? []).map((cell) => renderRunXml(cell, { bold: true, sizeHalfPt: 20 }));
      const bodyRuns = rest.map((row) => row.map((cell) => renderRunXml(cell, { sizeHalfPt: 20 })));
      blocks.push(renderTableXml(headRuns, bodyRuns));
    }
  }

  return packDocxXml(blocks.join(''));
}

export interface MarkdownDocxChapterInput {
  title: string;
  markdown: string;
}

/**
 * Generates a rich OOXML `.docx` manuscript from one or more Markdown chapters
 * with full GFM AST support (H1-H4, inline emphasis/code, lists, tables, optional TOC, and page breaks).
 */
export function buildMarkdownDocxBytes(params: {
  title?: string;
  tocHeading?: string;
  includeToc?: boolean;
  pageBreakBetweenChapters?: boolean;
  chapters: readonly MarkdownDocxChapterInput[];
}): Uint8Array {
  const blocks: string[] = [];
  const lexer = new Marked({ gfm: true, breaks: false });

  if (params.title?.trim()) {
    blocks.push(
      paragraphXml(renderRunXml(params.title.trim(), { bold: true, sizeHalfPt: 40 }), {
        spaceBefore: 120,
        spaceAfter: 200,
        keepNext: true,
        headingStyleId: 'Heading1',
      }),
    );
  }

  if (params.includeToc && params.chapters.length > 1) {
    blocks.push(
      paragraphXml(renderRunXml(params.tocHeading?.trim() || 'Table of Contents', { bold: true, sizeHalfPt: 28 }), {
        spaceBefore: 120,
        spaceAfter: 120,
        keepNext: true,
        headingStyleId: 'Heading2',
      }),
    );
    params.chapters.forEach((chapter, idx) => {
      blocks.push(
        paragraphXml(renderRunXml(`${idx + 1}. ${chapter.title}`, { sizeHalfPt: 22 }), {
          indentLeft: 240,
          spaceAfter: 60,
        }),
      );
    });
    blocks.push(pageBreakXml());
  }

  params.chapters.forEach((chapter, idx) => {
    if (idx > 0 && params.pageBreakBetweenChapters) {
      blocks.push(pageBreakXml());
    }
    const tokens = lexer.lexer(chapter.markdown);
    const firstNonSpace = tokens.find((t) => t.type !== 'space');
    if (firstNonSpace?.type !== 'heading') {
      blocks.push(
        paragraphXml(renderRunXml(chapter.title, { bold: true, sizeHalfPt: 32 }), {
          spaceBefore: idx === 0 ? 120 : 240,
          spaceAfter: 120,
          keepNext: true,
          headingStyleId: 'Heading1',
        }),
      );
    }
    renderBlockTokens(tokens, blocks);
  });

  return packDocxXml(blocks.join(''));
}
