/**
 * Built-in read-only `.docx` and `.pptx` inspection tools (`docs_read_docx`, `docs_read_pptx`),
 * extracted from `office-docs-tools.ts` to keep each module focused and maintainable.
 */

import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import { z } from 'zod';
import { HostError, type Data, type Execution, type Store } from '../../shared/host';
import type { PrincipalAclPolicy } from '../remote/acl';
import { DEFAULT_FS_READ_TIMEOUT_MS, withFsTimeout } from './fs-async-guard';
import {
  parseDocxDocument,
  parsePptxPresentation,
  renderDocxBlocksToMarkdown,
  renderPptxSlideToMarkdown,
  type DocxStructuredBlock,
} from './office-docs-ooxml-reader';
import { resolveReadableDocPath } from './office-docs-path';
import { defineBuiltinTool, parseToolArguments, type BuiltinToolSpec } from './tool-registry';
import type { ReadGrantRow } from './workspace-tools';

export const docsReadDocxSchema = z.strictObject({
  path: z
    .string()
    .trim()
    .min(1)
    .max(4096)
    .describe('Workspace-relative or authorized absolute path to a .docx document.'),
  startBlock: z.number().int().min(1).max(100_000).optional().describe('1-based starting block index (default 1).'),
  maxBlocks: z
    .number()
    .int()
    .min(1)
    .max(120)
    .optional()
    .describe('Max structured blocks to return (default 60, max 120).'),
  maxChars: z
    .number()
    .int()
    .min(1_000)
    .max(48_000)
    .optional()
    .describe('Max Markdown output characters per call (default 16000, max 48000).'),
  includeComments: z.boolean().optional().describe('Include Word review comments (default true).'),
  includeTables: z.boolean().optional().describe('Include Word tables formatted as Markdown (default true).'),
});

export const docsReadPptxSchema = z.strictObject({
  path: z
    .string()
    .trim()
    .min(1)
    .max(4096)
    .describe('Workspace-relative or authorized absolute path to a .pptx presentation.'),
  startSlide: z.number().int().min(1).max(10_000).optional().describe('1-based starting slide number (default 1).'),
  endSlide: z
    .number()
    .int()
    .min(1)
    .max(10_000)
    .optional()
    .describe('Optional 1-based inclusive end slide (at most 30 slides per call).'),
  maxChars: z
    .number()
    .int()
    .min(1_000)
    .max(48_000)
    .optional()
    .describe('Max Markdown output characters per call (default 16000, max 48000).'),
  includeNotes: z.boolean().optional().describe('Include speaker notes when present (default true).'),
});

export const DOCS_READ_DOCX_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'docs_read_docx',
  domain: 'docs',
  description:
    'Read structured headings, paragraphs, tables, comments, and footnotes from a local .docx Word document within authorized workspace roots (read-only, paginated).',
  searchAlias: 'docs_read_docx read word docx document report essay thesis',
  schema: docsReadDocxSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
  spillEligible: true,
});

export const DOCS_READ_PPTX_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'docs_read_pptx',
  domain: 'docs',
  description:
    'Read presentation-ordered slides, tables, speaker notes, and embedded image counts from a local .pptx slide deck within authorized workspace roots (read-only, paginated).',
  searchAlias: 'docs_read_pptx read powerpoint pptx slides deck lecture presentation',
  schema: docsReadPptxSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
  spillEligible: true,
});

export async function runDocsReadDocx(deps: {
  store: Store;
  execution: Execution;
  activeGrants: readonly ReadGrantRow[];
  input: Data;
  intent: () => void;
  principalPolicy?: PrincipalAclPolicy;
  dataRoot?: string;
}): Promise<Data> {
  const { store, execution, activeGrants, input, intent, principalPolicy, dataRoot } = deps;
  const parsed = parseToolArguments(
    DOCS_READ_DOCX_SPEC.name,
    docsReadDocxSchema,
    input,
    DOCS_READ_DOCX_SPEC.inputSchema,
  );
  const { realPath, relPath, size } = await resolveReadableDocPath(
    store,
    execution,
    activeGrants,
    parsed.path,
    principalPolicy,
    dataRoot,
  );
  if (extname(realPath).toLowerCase() !== '.docx') {
    throw new HostError('INVALID_FIELD', { field: 'path', reason: 'Expected a .docx file.' });
  }
  intent();
  const rawBuf = await withFsTimeout(() => readFile(realPath), {
    targetPath: realPath,
    timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
    signal: execution.signal,
  });
  const doc = parseDocxDocument(new Uint8Array(rawBuf), {
    includeComments: parsed.includeComments !== false,
    includeTables: parsed.includeTables !== false,
  });
  const startBlock = Math.max(1, parsed.startBlock ?? 1);
  const maxBlocks = Math.max(1, Math.min(120, parsed.maxBlocks ?? 60));
  const maxChars = Math.max(1_000, Math.min(48_000, parsed.maxChars ?? 16_000));
  const slice = doc.blocks.slice(startBlock - 1, startBlock - 1 + maxBlocks);
  const chosen: DocxStructuredBlock[] = [];
  let charCount = 0;
  let truncatedByChars = false;
  for (const block of slice) {
    const rendered = renderDocxBlocksToMarkdown([block]);
    const addLen = rendered.length + (chosen.length > 0 ? 2 : 0);
    if (chosen.length > 0 && charCount + addLen > maxChars) {
      truncatedByChars = true;
      break;
    }
    chosen.push(block);
    charCount += addLen;
  }
  const markdown = renderDocxBlocksToMarkdown(chosen);
  const cappedMarkdown = markdown.length > maxChars ? `${markdown.slice(0, maxChars)}\n…[truncated]` : markdown;
  const returnedBlocks = chosen.length;
  const hasMore = truncatedByChars || startBlock - 1 + returnedBlocks < doc.blocks.length;
  return {
    path: relPath,
    bytes: size,
    totalBlocks: doc.blocks.length,
    startBlock,
    returnedBlocks,
    hasMore,
    outline: doc.outline.slice(0, 80),
    markdown: cappedMarkdown,
    commentCount: doc.commentCount,
    tableCount: doc.tableCount,
  };
}

export async function runDocsReadPptx(deps: {
  store: Store;
  execution: Execution;
  activeGrants: readonly ReadGrantRow[];
  input: Data;
  intent: () => void;
  principalPolicy?: PrincipalAclPolicy;
  dataRoot?: string;
}): Promise<Data> {
  const { store, execution, activeGrants, input, intent, principalPolicy, dataRoot } = deps;
  const parsed = parseToolArguments(
    DOCS_READ_PPTX_SPEC.name,
    docsReadPptxSchema,
    input,
    DOCS_READ_PPTX_SPEC.inputSchema,
  );
  const { realPath, relPath, size } = await resolveReadableDocPath(
    store,
    execution,
    activeGrants,
    parsed.path,
    principalPolicy,
    dataRoot,
  );
  if (extname(realPath).toLowerCase() !== '.pptx') {
    throw new HostError('INVALID_FIELD', { field: 'path', reason: 'Expected a .pptx file.' });
  }
  intent();
  const rawBuf = await withFsTimeout(() => readFile(realPath), {
    targetPath: realPath,
    timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
    signal: execution.signal,
  });
  const pres = parsePptxPresentation(new Uint8Array(rawBuf), {
    includeNotes: parsed.includeNotes !== false,
  });
  const startSlide = Math.max(1, parsed.startSlide ?? 1);
  const requestedEnd = parsed.endSlide ?? startSlide + 19;
  const cappedEnd = Math.min(pres.totalSlides, Math.max(startSlide, Math.min(requestedEnd, startSlide + 29)));
  const maxChars = Math.max(1_000, Math.min(48_000, parsed.maxChars ?? 16_000));
  const windowSlides = pres.slides.slice(startSlide - 1, cappedEnd);
  const outSlides: Array<{ index: number; title: string; markdown: string; notes?: string; imageCount: number }> = [];
  let charCount = 0;
  let truncatedByChars = false;
  for (const slide of windowSlides) {
    const md = renderPptxSlideToMarkdown(slide);
    if (outSlides.length > 0 && charCount + md.length > maxChars) {
      truncatedByChars = true;
      break;
    }
    outSlides.push({
      index: slide.index,
      title: slide.title,
      markdown: md.length > maxChars ? `${md.slice(0, maxChars)}\n…[truncated]` : md,
      ...(slide.notes ? { notes: slide.notes } : {}),
      imageCount: slide.imageCount ?? 0,
    });
    charCount += md.length;
  }
  const lastReturnedSlide = outSlides.length > 0 ? outSlides[outSlides.length - 1]!.index : startSlide - 1;
  const hasMore = truncatedByChars || lastReturnedSlide < pres.totalSlides;
  return {
    path: relPath,
    bytes: size,
    totalSlides: pres.totalSlides,
    startSlide,
    endSlide: lastReturnedSlide,
    hasMore,
    slides: outSlides,
  };
}
