/**
 * Strictly read-only `.obsidian/` configuration reader for seamless Obsidian Vault interop.
 *
 * Security & non-intrusion guarantees:
 * - Never creates, modifies, or deletes any file inside `.obsidian/`.
 * - Rejects symlinks escaping `realRoot`, files larger than 64 KiB, and path traversal values.
 * - Any missing or malformed `.obsidian/*.json` degrades softly without errors.
 */

import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import type { ProjectObsidianCompatConfig } from '../../../shared/projects';
import { normalizeProjectRelPath } from '../../policy/project-scope';

const MAX_OBSIDIAN_JSON_BYTES = 64 * 1024;

function isWithinRoot(realRoot: string, candidate: string): boolean {
  const rel = relative(realRoot, candidate);
  return rel === '' || (!isAbsolute(rel) && !rel.startsWith('..') && !rel.startsWith(`..${sep}`));
}

function readSafeObsidianJson(realRoot: string, fileName: string): Record<string, unknown> | undefined {
  const candidate = join(realRoot, '.obsidian', fileName);
  if (!existsSync(candidate)) return undefined;
  try {
    const realFile = realpathSync(candidate);
    if (!isWithinRoot(realRoot, realFile)) return undefined;
    const st = statSync(realFile);
    if (!st.isFile() || st.size > MAX_OBSIDIAN_JSON_BYTES) return undefined;
    const parsed = JSON.parse(readFileSync(realFile, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    return parsed as Record<string, unknown>;
  } catch {
    // Malformed or unreadable external Obsidian config must never block project opening.
    return undefined;
  }
}

function sanitizeObsidianRelPath(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '');
  if (!trimmed || trimmed.length > 200 || trimmed.includes('\0') || /^[a-zA-Z]:/.test(trimmed)) return undefined;
  const segs = trimmed.split('/');
  for (const seg of segs) {
    const lower = seg.toLowerCase();
    if (!seg || seg === '.' || seg === '..' || lower === '.obsidian' || lower === '.tidehand' || lower === '.git') {
      return undefined;
    }
  }
  return normalizeProjectRelPath(trimmed);
}

/**
 * Converts common Obsidian Moment.js daily note date formats (e.g. `YYYY/YYYY-MM/YYYY-MM-DD`,
 * `YYYY-MM-DD`) into TideHand's declarative `{{YYYY}}` / `{{MM}}` / `{{DD}}` template tokens.
 */
export function convertObsidianDateFormatToTemplate(rawFormat: unknown): string {
  const clean = typeof rawFormat === 'string' ? rawFormat.trim().replace(/\\/g, '/') : '';
  if (!clean || clean.includes('..') || clean.startsWith('/') || /[\u0000-\u001f]/.test(clean)) {
    return '{{YYYY-MM-DD}}';
  }
  const tokens = clean.replace(/YYYY-MM-DD|YYYY-MM|YYYY|MM|DD/g, (tok) => {
    switch (tok) {
      case 'YYYY-MM-DD':
        return '{{YYYY-MM-DD}}';
      case 'YYYY-MM':
        return '{{YYYY-MM}}';
      case 'YYYY':
        return '{{YYYY}}';
      case 'MM':
        return '{{MM}}';
      case 'DD':
        return '{{DD}}';
      default:
        return tok;
    }
  });
  return tokens.includes('{{') ? tokens : '{{YYYY-MM-DD}}';
}

export function readObsidianVaultConfig(rootPath: string): ProjectObsidianCompatConfig {
  let realRoot: string;
  try {
    realRoot = realpathSync(rootPath);
  } catch {
    return { detected: false };
  }
  const obsidianDir = join(realRoot, '.obsidian');
  if (!existsSync(obsidianDir)) return { detected: false };
  try {
    const realObs = realpathSync(obsidianDir);
    if (!isWithinRoot(realRoot, realObs) || !statSync(realObs).isDirectory()) {
      return { detected: false };
    }
  } catch {
    return { detected: false };
  }

  const dailyJson = readSafeObsidianJson(realRoot, 'daily-notes.json');
  const templatesJson = readSafeObsidianJson(realRoot, 'templates.json');
  const appJson = readSafeObsidianJson(realRoot, 'app.json');

  let dailyNotesPathTemplate: string | undefined;
  let dailyNotesTemplateRelPath: string | undefined;
  if (dailyJson) {
    const folder = sanitizeObsidianRelPath(dailyJson.folder);
    const fmt = convertObsidianDateFormatToTemplate(dailyJson.format);
    const rawRel = folder ? `${folder}/${fmt}.md` : `${fmt}.md`;
    dailyNotesPathTemplate = rawRel.replace(/\.md\.md$/i, '.md');
    const tplRaw = sanitizeObsidianRelPath(dailyJson.template);
    if (tplRaw) {
      dailyNotesTemplateRelPath = /\.(md|markdown)$/i.test(tplRaw) ? tplRaw : `${tplRaw}.md`;
    }
  }

  const templatesDir = templatesJson ? sanitizeObsidianRelPath(templatesJson.folder) : undefined;

  let attachmentFolderPath: string | undefined;
  let newFileFolderPath: string | undefined;
  if (appJson) {
    const rawAttach = typeof appJson.attachmentFolderPath === 'string' ? appJson.attachmentFolderPath.trim() : '';
    if (rawAttach && !rawAttach.startsWith('./')) {
      attachmentFolderPath = sanitizeObsidianRelPath(rawAttach);
    }
    if (appJson.newFileLocation === 'folder') {
      newFileFolderPath = sanitizeObsidianRelPath(appJson.newFileFolderPath);
    }
  }

  return {
    detected: true,
    ...(dailyNotesPathTemplate ? { dailyNotesPathTemplate } : {}),
    ...(dailyNotesTemplateRelPath ? { dailyNotesTemplateRelPath } : {}),
    ...(templatesDir ? { templatesDir } : {}),
    ...(attachmentFolderPath ? { attachmentFolderPath } : {}),
    ...(newFileFolderPath ? { newFileFolderPath } : {}),
  };
}

/**
 * Reads an Obsidian template markdown file safely (strictly confined inside `realRoot`).
 */
export function readObsidianTemplateFile(rootPath: string, templateRelPath: string): string | undefined {
  const safeRel = sanitizeObsidianRelPath(templateRelPath);
  if (!safeRel) return undefined;
  try {
    const realRoot = realpathSync(rootPath);
    const candidate = join(realRoot, safeRel);
    if (!existsSync(candidate)) return undefined;
    const realFile = realpathSync(candidate);
    if (!isWithinRoot(realRoot, realFile)) return undefined;
    const st = statSync(realFile);
    if (!st.isFile() || st.size > MAX_OBSIDIAN_JSON_BYTES) return undefined;
    return readFileSync(realFile, 'utf8');
  } catch {
    // Ignore unreadable template files and fall back cleanly.
    return undefined;
  }
}
