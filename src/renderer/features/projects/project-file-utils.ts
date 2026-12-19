import type { ProjectDirectoryPropertySchema, ProjectManifestV1 } from '../../../shared/projects';
import type { ProjectFileReadResult } from './live-types';

export const AUDIO_EXTS = new Set(['.mp3', '.wav', '.m4a', '.ogg', '.flac', '.aac']);
export const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif', '.bmp', '.heic']);
export const VIDEO_EXTS = new Set(['.mp4', '.mov', '.webm', '.m4v', '.mkv']);
export const RICH_PREVIEW_EXTS = new Set(['.docx', '.xlsx', '.xls', '.pptx', '.html', '.htm', ...VIDEO_EXTS]);

export type DocStageMode = 'read' | 'live_preview' | 'source';

export interface OutlineHeading {
  level: number;
  text: string;
  line: number;
}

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
  if (!content.startsWith('---\n') && !content.startsWith('---\r\n')) return content;
  const endMatch = content.slice(3).match(/\r?\n---(?:\r?\n|$)/);
  if (!endMatch || endMatch.index === undefined) return content;
  return content.slice(3 + endMatch.index + endMatch[0].length);
}

export function preprocessProjectReadingMarkdown(content: string): string {
  const body = stripMarkdownFrontmatter(content);
  return body.replace(/\[\[([^\]|\n]+?)(?:\|([^\]\n]+?))?\]\]/g, (_m, rawTarget: string, rawLabel?: string) => {
    const target = rawTarget.trim();
    const label = (rawLabel ?? target).trim();
    return `[${label}](#project-link:${encodeURIComponent(target)})`;
  });
}

export function extractOutlineHeadings(content: string): OutlineHeading[] {
  const lines = content.split(/\r?\n/);
  const out: OutlineHeading[] = [];
  let inFence = false;
  let inFrontmatter = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (i === 0 && line.trim() === '---') {
      inFrontmatter = true;
      continue;
    }
    if (inFrontmatter) {
      if (line.trim() === '---') inFrontmatter = false;
      continue;
    }
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = line.match(/^(#{1,4})\s+(.+?)\s*#*\s*$/);
    if (m?.[1] && m[2]) {
      out.push({ level: m[1].length, text: m[2].trim(), line: i + 1 });
    }
  }
  return out;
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

export function draftStorageKey(projectId: string, relPath: string): string {
  return `tidehand:proj-draft:${projectId}:${relPath}`;
}
