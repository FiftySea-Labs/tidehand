import {
  extractDocumentOutline,
  resolveProjectRelativeHref,
  type DocumentOutlineHeading,
} from '@tidehand/composer-kit';
import type { ProjectDirectoryPropertySchema, ProjectManifestV1 } from '../../../shared/projects';
import type { ProjectFileReadResult } from './live-types';

export const AUDIO_EXTS = new Set(['.mp3', '.wav', '.m4a', '.ogg', '.opus', '.flac', '.aac']);
export const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif', '.bmp', '.heic']);
export const VIDEO_EXTS = new Set(['.mp4', '.mov', '.webm', '.m4v', '.mkv']);
export const RICH_PREVIEW_EXTS = new Set(['.docx', '.xlsx', '.xls', '.pptx', '.epub', ...VIDEO_EXTS]);

export function isHtmlFileExt(ext?: string): boolean {
  const lower = (ext ?? '').toLowerCase();
  return lower === '.html' || lower === '.htm';
}

/**
 * Extracts a lowercase file extension (including leading dot) from a project-relative path
 * so parallel queries (`backlinks`, `preview`) can start immediately before `projects.files.read` resolves.
 */
export function extractRelPathExt(relPath: string): string {
  const base = relPath.slice(relPath.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot).toLowerCase() : '';
}

export function resolveProjectSelectionExt(
  selection: { kind: 'dir' | 'file'; relPath: string },
  file?: ProjectFileReadResult,
): string {
  if (file && file.relPath === selection.relPath) return file.ext.toLowerCase();
  return selection.kind === 'file' ? extractRelPathExt(selection.relPath) : '';
}

export function isRichPreviewSelection(params: {
  ext: string;
  isSpreadsheet: boolean;
  relPath: string;
  file?: ProjectFileReadResult;
}): boolean {
  if (!params.ext || AUDIO_EXTS.has(params.ext) || params.isSpreadsheet) return false;
  if (params.ext === '.webm') {
    return Boolean(params.file && params.file.relPath === params.relPath && !isAudioFile(params.file));
  }
  return RICH_PREVIEW_EXTS.has(params.ext);
}

export type DocStageMode = 'read' | 'live_preview' | 'split' | 'source';

export type OutlineHeading = DocumentOutlineHeading;

export function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

export function isAudioFile(file: ProjectFileReadResult): boolean {
  const ext = file.ext.toLowerCase();
  if (AUDIO_EXTS.has(ext)) return true;
  return ext === '.webm' && Boolean(file.mimeType?.startsWith('audio/'));
}

export function stripMarkdownFrontmatter(content: string): string {
  const clean = content.startsWith('\uFEFF') ? content.slice(1) : content;
  const openMatch = /^---[ \t]*\r?\n/.exec(clean);
  if (!openMatch) return content;
  const rest = clean.slice(openMatch[0].length);
  const endMatch = /(?:^|\r?\n)---[ \t]*(?:\r?\n|$)/.exec(rest);
  if (!endMatch || endMatch.index === undefined) return content;
  return rest.slice(endMatch.index + endMatch[0].length);
}

function replaceOutsideCode(input: string, replacer: (segment: string) => string): string {
  const lines = input.split('\n');
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;
  return lines
    .map((line) => {
      const fenceMatch = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(line);
      if (fenceMatch?.[1]) {
        const ch = fenceMatch[1][0] as '`' | '~';
        const len = fenceMatch[1].length;
        if (!fenceChar) {
          fenceChar = ch;
          fenceLen = len;
          return line;
        }
        if (fenceChar === ch && len >= fenceLen && /^[ \t]*$/.test(line.slice(fenceMatch[0].length))) {
          fenceChar = null;
          fenceLen = 0;
        }
        return line;
      }
      if (fenceChar) return line;
      let out = '';
      let cursor = 0;
      while (cursor < line.length) {
        const tickStart = line.indexOf('`', cursor);
        if (tickStart === -1) {
          out += replacer(line.slice(cursor));
          break;
        }
        if (tickStart > cursor) out += replacer(line.slice(cursor, tickStart));
        let tickEnd = tickStart;
        while (tickEnd < line.length && line[tickEnd] === '`') tickEnd += 1;
        const delim = line.slice(tickStart, tickEnd);
        const closeIdx = line.indexOf(delim, tickEnd);
        if (closeIdx === -1) {
          out += line.slice(tickStart);
          break;
        }
        out += line.slice(tickStart, closeIdx + delim.length);
        cursor = closeIdx + delim.length;
      }
      return out;
    })
    .join('\n');
}

/**
 * Prepares project Markdown for `MarkdownContent` reading/split preview:
 * - strips YAML frontmatter (shown in the Properties panel),
 * - normalizes project-relative image paths (`../assets/a.png` -> `assets/a.png`) so
 *   `classifyLocalImageHref` accepts nested-subfolder assets safely without allowing escapes,
 * - converts `[[wiki-links]]` into `#project-link:` interactive links.
 */
export function preprocessProjectReadingMarkdown(content: string, currentRelPath = ''): string {
  const body = stripMarkdownFrontmatter(content);
  const withNormalizedImages = currentRelPath
    ? body.replace(
        /!\[([^\]]*)\]\(\s*(<[^>]+>|[^\s)]+)((?:\s+(?:"[^"]*"|'[^']*'))?)\s*\)/g,
        (full, alt: string, rawHref: string, titlePart: string) => {
          const unwrapped =
            rawHref.startsWith('<') && rawHref.endsWith('>') && rawHref.length > 2 ? rawHref.slice(1, -1) : rawHref;
          if (/^(?:https?:|data:|blob:|mailto:)/i.test(unwrapped)) return full;
          const normalized = resolveProjectRelativeHref(currentRelPath, unwrapped);
          if (!normalized) return full;
          const encodedHref = normalized.includes(' ') ? `<${normalized}>` : normalized;
          return `![${alt}](${encodedHref}${titlePart ?? ''})`;
        },
      )
    : body;

  return replaceOutsideCode(withNormalizedImages, (segment) =>
    segment
      .replace(/^[ \t]*<!--\s*\/?tidehand:hl:[a-zA-Z0-9_-]+\s*-->[ \t]*(?:\r?\n|$)/gm, '')
      .replace(/\[\[([^\]|\n]+?)(?:\|([^\]\n]+?))?\]\]/g, (_m, rawTarget: string, rawLabel?: string) => {
        const target = rawTarget.trim();
        const label = (rawLabel ?? target).trim();
        const encoded = encodeURIComponent(target).replace(/\(/g, '%28').replace(/\)/g, '%29');
        return `[${label}](#project-link:${encoded})`;
      }),
  );
}

export function extractOutlineHeadings(content: string): OutlineHeading[] {
  return extractDocumentOutline(content);
}

export function resolveSchemaForRelPath(
  manifest: ProjectManifestV1 | undefined,
  relPath: string,
): ProjectDirectoryPropertySchema | undefined {
  const schemas = manifest?.propertySchemas;
  if (!schemas) return undefined;
  let bestLen = -1;
  let best: ProjectDirectoryPropertySchema | undefined;
  for (const [dir, spec] of Object.entries(schemas)) {
    const cleanDir = dir.replace(/^\/+|\/+$/g, '');
    if (!cleanDir || relPath === cleanDir || relPath.startsWith(`${cleanDir}/`)) {
      if (cleanDir.length > bestLen) {
        bestLen = cleanDir.length;
        best = spec;
      }
    }
  }
  return best;
}

export function serializeCsv(headers: string[], rows: string[][]): string {
  const escapeCell = (cell: string) => (/[",\n\r]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell);
  return `${[headers.map(escapeCell).join(','), ...rows.map((r) => r.map(escapeCell).join(','))].join('\n')}\n`;
}

export function parseCsvContent(raw: string): { headers: string[]; rows: string[][] } {
  const clean = raw.startsWith('\uFEFF') ? raw.slice(1) : raw;
  const records: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;
  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && clean[i + 1] === '\n') i += 1;
      row.push(cell);
      records.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    records.push(row);
  }
  while (records.length > 0 && records[records.length - 1]!.length === 1 && records[records.length - 1]![0] === '') {
    records.pop();
  }
  const [headers = [], ...rows] = records;
  const width = Math.max(headers.length, ...rows.map((r) => r.length), 0);
  const normHeaders = width === 0 ? [] : Array.from({ length: width }, (_, idx) => headers[idx] ?? `Column ${idx + 1}`);
  const normRows = rows.map((r) => Array.from({ length: normHeaders.length }, (_, idx) => r[idx] ?? ''));
  return { headers: normHeaders, rows: normRows };
}
