import { normalizeProjectFolderRelDir } from '@tidehand/composer-kit';

export function sanitizeProjectShareFileStem(rawStem: string, fallback: string): string {
  return (
    rawStem
      .replace(/[\\/:*?"<>|#%\u0000-\u001f]+/g, '_')
      .replace(/^[\s.]+/, '')
      .trim()
      .slice(0, 64) || fallback
  );
}

export function buildProjectShareCacheUri(
  cacheDir: string,
  rawStem: string,
  fallback: string,
  ext: string,
  nowMs: number = Date.now(),
): string {
  const safeStem = sanitizeProjectShareFileStem(rawStem, fallback);
  const safeExt = ext.replace(/[^a-zA-Z0-9]+/g, '') || 'txt';
  return `${cacheDir}${encodeURIComponent(`${safeStem}-${nowMs}.${safeExt}`)}`;
}

export const MAX_AI_INLINE_REWRITE_CHARS = 12_000;

export type MobileProjectSaveResult = { ok: true; content: string; sha256: string } | { ok: false };

export function reconcileInPlaceSaveBaseline(params: {
  snapshotDraft: string;
  currentDraft: string;
  savedContent: string;
  savedSha256: string;
}): {
  nextBase: { content: string; sha256: string };
  nextDraft: string;
  stillDirty: boolean;
} {
  const nextBase = { content: params.savedContent, sha256: params.savedSha256 };
  if (params.currentDraft === params.snapshotDraft) {
    return {
      nextBase,
      nextDraft: params.savedContent,
      stillDirty: false,
    };
  }
  return {
    nextBase,
    nextDraft: params.currentDraft,
    stillDirty: params.currentDraft !== params.savedContent,
  };
}

export interface ProgrammaticSliceEditMeta {
  nextValue: string;
  selectionStart: number;
  selectionEnd: number;
  changeFrom?: number;
  changeTo?: number;
  insertedLength?: number;
}

export function reconcileActiveSliceAfterProgrammaticEdit(
  currentSlice: { start: number; end: number } | null,
  edit: ProgrammaticSliceEditMeta,
): {
  slice: { start: number; end: number };
  localSelection: { start: number; end: number };
} {
  const len = edit.nextValue.length;
  const clampedStart = Math.max(0, Math.min(edit.selectionStart, len));
  const clampedEnd = Math.max(clampedStart, Math.min(edit.selectionEnd, len));

  if (len === 0) {
    return {
      slice: { start: 0, end: 0 },
      localSelection: { start: 0, end: 0 },
    };
  }

  if (
    currentSlice &&
    typeof edit.changeFrom === 'number' &&
    typeof edit.changeTo === 'number' &&
    typeof edit.insertedLength === 'number' &&
    edit.changeFrom >= currentSlice.start &&
    edit.changeTo <= currentSlice.end
  ) {
    const delta = edit.insertedLength - (edit.changeTo - edit.changeFrom);
    const nextEnd = Math.max(currentSlice.start, Math.min(len, currentSlice.end + delta));
    if (clampedStart >= currentSlice.start && clampedEnd <= nextEnd) {
      return {
        slice: { start: currentSlice.start, end: nextEnd },
        localSelection: {
          start: clampedStart - currentSlice.start,
          end: clampedEnd - currentSlice.start,
        },
      };
    }
  }

  const blocks = splitMarkdownIntoEditableBlocks(edit.nextValue);
  const hit = blocks.find((b) => clampedStart >= b.start && clampedStart <= b.end) ??
    blocks[blocks.length - 1] ?? { start: 0, end: len };
  const sliceStart = Math.max(0, Math.min(hit.start, clampedStart));
  const sliceEnd = Math.min(len, Math.max(hit.end, clampedEnd));
  return {
    slice: { start: sliceStart, end: sliceEnd },
    localSelection: {
      start: Math.max(0, clampedStart - sliceStart),
      end: Math.max(0, clampedEnd - sliceStart),
    },
  };
}

export type EditableBlockKind = 'heading1' | 'heading2' | 'heading3' | 'code_or_table' | 'prose';

export interface EditableMarkdownBlock {
  index: number;
  start: number;
  end: number;
  raw: string;
  sep: string;
  kind: EditableBlockKind;
}

export function classifyBlockKind(raw: string): EditableBlockKind {
  const trimmed = raw.trimStart();
  if (/^#\s+/.test(trimmed)) return 'heading1';
  if (/^##\s+/.test(trimmed)) return 'heading2';
  if (/^###+\s+/.test(trimmed)) return 'heading3';
  if (/^(?:```|~~~|\|)/.test(trimmed)) return 'code_or_table';
  return 'prose';
}

/**
 * Losslessly partitions Markdown body text into top-level editable blocks while keeping
 * fenced code blocks (` ``` ` / ` ~~~ `) and display math blocks (`$$`) intact.
 *
 * Invariant: `blocks.map((b) => b.raw + b.sep).join('') === source` for every input string.
 */
export function splitMarkdownIntoEditableBlocks(source: string): EditableMarkdownBlock[] {
  if (!source) return [];

  const lines = source.match(/[^\n]*\n|[^\n]+/g) ?? [];
  const groups: string[] = [];
  let buf = '';
  let inFence: '`' | '~' | '$' | null = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (inFence) {
      buf += line;
      if (
        (inFence === '`' && /^`{3,}\s*$/.test(trimmed)) ||
        (inFence === '~' && /^~{3,}\s*$/.test(trimmed)) ||
        (inFence === '$' && /^\$\$\s*$/.test(trimmed))
      ) {
        inFence = null;
      }
      continue;
    }

    if (/^`{3,}/.test(trimmed)) {
      buf += line;
      inFence = '`';
      continue;
    }
    if (/^~{3,}/.test(trimmed)) {
      buf += line;
      inFence = '~';
      continue;
    }
    if (/^\$\$/.test(trimmed) && !/^\$\$.+\$\$\s*$/.test(trimmed)) {
      buf += line;
      inFence = '$';
      continue;
    }

    if (trimmed.length === 0) {
      buf += line;
      continue;
    }

    if (buf.length > 0 && (/\n[ \t]*\r?\n$/.test(buf) || /^#{1,6}\s+[^\n]*\r?\n$/.test(buf))) {
      groups.push(buf);
      buf = line;
    } else {
      buf += line;
    }
  }
  if (buf.length > 0) groups.push(buf);

  const blocks: EditableMarkdownBlock[] = [];
  let cursor = 0;
  for (let i = 0; i < groups.length; i++) {
    const chunk = groups[i]!;
    const trailingMatch = i < groups.length - 1 ? /(\r?\n(?:[ \t]*\r?\n)*)$/.exec(chunk) : null;
    const sep = trailingMatch ? trailingMatch[1]! : '';
    const raw = sep ? chunk.slice(0, chunk.length - sep.length) : chunk;
    const start = cursor;
    const end = start + raw.length;
    blocks.push({
      index: i,
      start,
      end,
      raw,
      sep,
      kind: classifyBlockKind(raw),
    });
    cursor += chunk.length;
  }
  return blocks;
}

export function suggestExtractedNoteName(selectionText: string): string {
  const firstLine =
    selectionText
      .trim()
      .split(/\r?\n/)
      .map((l) => l.replace(/^[#>*\-\d.\s[\]xX]+/, '').trim())
      .find((l) => l.length > 0) ?? 'extracted-note';
  const sanitized = firstLine
    .replace(/[\\/:*?"<>|#[\]]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 36);
  const stem = sanitized || 'extracted-note';
  return stem.toLowerCase().endsWith('.md') ? stem : `${stem}.md`;
}

export function resolveExtractedNoteCollision(
  parentRelDir: string,
  rawName: string,
  sourceRelPath: string,
):
  | { ok: true; fileName: string; targetRelPath: string; wikiStem: string }
  | { ok: false; reason: 'empty' | 'same_as_source' } {
  const cleanName = rawName.trim().replace(/[\\/]+/g, '-');
  if (!cleanName || cleanName.startsWith('.') || cleanName === '.md' || cleanName === '.markdown') {
    return { ok: false, reason: 'empty' };
  }
  const stemCheck = cleanName.replace(/\.(md|markdown)$/i, '').trim();
  if (!stemCheck || stemCheck === '.' || stemCheck === '..' || stemCheck.startsWith('.')) {
    return { ok: false, reason: 'empty' };
  }
  const fileName = /\.(md|markdown)$/i.test(cleanName) ? cleanName : `${cleanName}.md`;
  const cleanParent = normalizeProjectFolderRelDir(parentRelDir);
  const targetRelPath = cleanParent ? `${cleanParent}/${fileName}` : fileName;
  if (
    normalizeProjectFolderRelDir(targetRelPath).toLowerCase() ===
    normalizeProjectFolderRelDir(sourceRelPath).toLowerCase()
  ) {
    return { ok: false, reason: 'same_as_source' };
  }
  const wikiStem = targetRelPath.replace(/\.(md|markdown)$/i, '');
  return { ok: true, fileName, targetRelPath, wikiStem };
}
