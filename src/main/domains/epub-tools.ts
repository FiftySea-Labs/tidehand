/**
 * Built-in read-only `.epub` inspection tool (`docs_read_epub`), paginated by chapter.
 */

import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import { z } from 'zod';
import { HostError, type Data, type Execution, type Store } from '../../shared/host';
import type { PrincipalAclPolicy } from '../remote/acl';
import { MAX_EPUB_READ_BYTES, parseEpubDocumentCached, renderEpubBlocksToMarkdown } from './epub-reader';
import { DEFAULT_FS_READ_TIMEOUT_MS, withFsTimeout } from './fs-async-guard';
import { resolveReadableDocPath } from './office-docs-path';
import { defineBuiltinTool, parseToolArguments, type BuiltinToolSpec } from './tool-registry';
import type { ReadGrantRow } from './workspace-tools';

export const docsReadEpubSchema = z.strictObject({
  path: z
    .string()
    .trim()
    .min(1)
    .max(4096)
    .describe('Workspace-relative or authorized absolute path to an .epub ebook file.'),
  chapterIndex: z.number().int().min(1).max(1_500).optional().describe('1-based starting chapter index (default 1).'),
  endChapter: z
    .number()
    .int()
    .min(1)
    .max(1_500)
    .optional()
    .describe('Optional 1-based inclusive end chapter (at most 10 chapters per call).'),
  includeToc: z.boolean().optional().describe('Include table of contents entries (default true).'),
  maxChars: z
    .number()
    .int()
    .min(1_000)
    .max(48_000)
    .optional()
    .describe('Max Markdown output characters per call (default 16000, max 48000).'),
});

export const DOCS_READ_EPUB_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'docs_read_epub',
  domain: 'docs',
  description:
    'Read table of contents, metadata, and chapter-paginated structured Markdown from a local DRM-free .epub ebook within authorized workspace roots (read-only).',
  searchAlias: 'docs_read_epub read epub ebook book chapter toc novel textbook',
  schema: docsReadEpubSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
  spillEligible: true,
});

export async function runDocsReadEpub(deps: {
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
    DOCS_READ_EPUB_SPEC.name,
    docsReadEpubSchema,
    input,
    DOCS_READ_EPUB_SPEC.inputSchema,
  );
  const { realPath, relPath, size } = await resolveReadableDocPath(
    store,
    execution,
    activeGrants,
    parsed.path,
    principalPolicy,
    dataRoot,
    MAX_EPUB_READ_BYTES,
  );
  if (extname(realPath).toLowerCase() !== '.epub') {
    throw new HostError('INVALID_FIELD', { field: 'path', reason: 'Expected an .epub file.' });
  }
  intent();
  const rawBuf = await withFsTimeout(() => readFile(realPath), {
    targetPath: realPath,
    timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
    signal: execution.signal,
  });
  const book = parseEpubDocumentCached(new Uint8Array(rawBuf));
  const totalChapters = book.chapters.length;
  const startChapter = Math.max(1, Math.min(totalChapters, parsed.chapterIndex ?? 1));
  const requestedEnd = parsed.endChapter ?? startChapter;
  const cappedEnd = Math.min(totalChapters, Math.max(startChapter, Math.min(requestedEnd, startChapter + 9)));
  const maxChars = Math.max(1_000, Math.min(48_000, parsed.maxChars ?? 16_000));

  const outChapters: Array<{ index: number; title: string; markdown: string }> = [];
  let charCount = 0;
  let truncatedByChars = false;
  for (let idx = startChapter; idx <= cappedEnd; idx++) {
    const ch = book.chapters[idx - 1];
    if (!ch) continue;
    const md = renderEpubBlocksToMarkdown(ch.blocks);
    if (outChapters.length > 0 && charCount + md.length > maxChars) {
      truncatedByChars = true;
      break;
    }
    const cappedMd = md.length > maxChars ? `${md.slice(0, maxChars)}\n…[truncated]` : md;
    if (md.length > maxChars) truncatedByChars = true;
    outChapters.push({ index: ch.index, title: ch.title, markdown: cappedMd });
    charCount += cappedMd.length;
  }

  const lastReturnedChapter = outChapters.length > 0 ? outChapters[outChapters.length - 1]!.index : startChapter - 1;
  const hasMore = truncatedByChars || lastReturnedChapter < totalChapters;

  return {
    path: relPath,
    bytes: size,
    title: book.title,
    ...(book.author ? { author: book.author } : {}),
    ...(book.language ? { language: book.language } : {}),
    totalChapters,
    startChapter,
    endChapter: lastReturnedChapter,
    hasMore,
    ...(parsed.includeToc !== false ? { toc: book.toc.slice(0, 120) } : {}),
    chapters: outChapters,
  };
}
