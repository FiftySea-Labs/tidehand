import type { PrepareWrite } from './project-receipts';
/**
 * Declarative document template renderer for TideHand Projects.
 *
 * Supports date/time placeholders (`{{YYYY}}`, `{{MM}}`, `{{DD}}`, `{{date}}`, `{{datetime}}`),
 * user variables (`{{title}}`), and auto-incrementing chapter/item sequence numbers (`{{seq}}`).
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { HostError } from '../../../shared/host';
import {
  MAX_PROJECT_REMOTE_EDIT_BYTES,
  type ProjectDocumentTemplate,
  type ProjectFrontmatterValue,
  type ProjectRecord,
} from '../../../shared/projects';
import {
  isPathInExcludedSubdir,
  isPathInImmutableDir,
  normalizeProjectRelPath,
  readProjectImmutableDirsSync,
} from '../../policy/project-scope';
import { applyFrontmatterPatch } from './frontmatter';
import { writeFileAtomicChecked } from './manifest';

const MAX_LOCAL_TEMPLATE_BYTES = 2 * 1024 * 1024;

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function pad3(n: number): string {
  return String(n).padStart(3, '0');
}

export function buildTemplateDateVars(now = new Date()): Record<string, string> {
  const YYYY = String(now.getFullYear());
  const MM = pad2(now.getMonth() + 1);
  const DD = pad2(now.getDate());
  const HH = pad2(now.getHours());
  const mm = pad2(now.getMinutes());
  return {
    YYYY,
    MM,
    DD,
    HH,
    mm,
    'YYYY-MM': `${YYYY}-${MM}`,
    'YYYY-MM-DD': `${YYYY}-${MM}-${DD}`,
    date: `${YYYY}-${MM}-${DD}`,
    datetime: `${YYYY}-${MM}-${DD} ${HH}:${mm}`,
    time: `${HH}:${mm}`,
  };
}

const RESERVED_TEMPLATE_VARS = new Set([
  'YYYY',
  'MM',
  'DD',
  'HH',
  'mm',
  'YYYY-MM',
  'YYYY-MM-DD',
  'date',
  'datetime',
  'time',
  'seq',
  'slug',
]);

/**
 * Scans `absDir` for leading or explicit chapter/section numeric prefixes
 * (e.g. `Ch012-...md`, `003-note.md`, `Chapter-04.md`) while ignoring ISO dates like `2026-12-22.md`,
 * and returns the next 3-digit sequence string (`013`, `004`).
 */
export function computeNextSequenceNumber(absDir: string): string {
  if (!existsSync(absDir)) return '001';
  let maxNum = 0;
  try {
    for (const name of readdirSync(absDir)) {
      if (/^\d{4}-\d{2}(?:-\d{2})?(?:\b|[^0-9])/.test(name)) continue;
      const m = /^(?:(?:ch|chapter|ep|episode|part|sec|vol|scene|\u7b2c)[_\-\s]*)?0*(\d{1,5})(?:[^0-9]|$)/i.exec(name);
      if (m?.[1]) {
        const n = Number.parseInt(m[1], 10);
        if (Number.isFinite(n) && n > maxNum && n < 99_999) {
          maxNum = n;
        }
      }
    }
  } catch {
    return '001';
  }
  return pad3(maxNum + 1);
}

export function interpolateTemplateString(template: string, vars: Readonly<Record<string, string>>): string {
  return template.replace(/\{\{\s*([a-zA-Z0-9_-]+)\s*\}\}/g, (_full, key: string) => {
    return Object.hasOwn(vars, key) ? vars[key]! : '';
  });
}

function sanitizeFileSlug(raw: string): string {
  return raw
    .trim()
    .replace(/\.\./g, '-')
    .replace(/[/\\:*?"<>|\u0000-\u001f]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 80);
}

function sanitizeExtraTemplateVars(extra?: Record<string, string>): Record<string, string> {
  if (!extra) return {};
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(extra)) {
    if (!/^[a-zA-Z0-9_-]{1,48}$/.test(k) || RESERVED_TEMPLATE_VARS.has(k)) continue;
    if (typeof v !== 'string') continue;
    clean[k] = v.replace(/\0/g, '').slice(0, 240);
  }
  return clean;
}

export function renderProjectDocumentTemplate(params: {
  rootPath: string;
  parentRelDir?: string;
  template: ProjectDocumentTemplate;
  title?: string;
  extraVars?: Record<string, string>;
  now?: Date;
  resolveSafeScanDir?: (relDir: string) => string | undefined;
}): { relPath: string; content: string } {
  const now = params.now ?? new Date();
  const baseDir = normalizeProjectRelPath(params.parentRelDir ?? params.template.defaultDir ?? '');
  const dateVars = buildTemplateDateVars(now);
  const safeExtra = sanitizeExtraTemplateVars(params.extraVars);

  // Determine the exact target folder for {{seq}} scanning (including any static subdir in fileNameTemplate).
  const templateDirPrefix = params.template.fileNameTemplate.includes('/')
    ? normalizeProjectRelPath(
        interpolateTemplateString(
          params.template.fileNameTemplate.slice(0, params.template.fileNameTemplate.lastIndexOf('/')),
          dateVars,
        ),
      )
    : '';
  const seqRelDir = normalizeProjectRelPath([baseDir, templateDirPrefix].filter(Boolean).join('/'));
  let seqAbsDir: string | undefined;
  if (params.resolveSafeScanDir) {
    seqAbsDir = params.resolveSafeScanDir(seqRelDir);
  } else if (!seqRelDir.includes('..')) {
    seqAbsDir = seqRelDir ? join(params.rootPath, seqRelDir) : params.rootPath;
  }
  const seq = seqAbsDir ? computeNextSequenceNumber(seqAbsDir) : '001';

  const rawTitle = (params.title ?? '').trim() || params.template.label;
  const slugTitle = sanitizeFileSlug(rawTitle) || 'untitled';

  const vars: Record<string, string> = {
    ...safeExtra,
    ...dateVars,
    seq,
    title: rawTitle,
    slug: slugTitle,
  };

  // For filenames, sanitize user-supplied vars with slug rules to prevent path traversal or OS-invalid chars.
  const fileVars: Record<string, string> = { ...dateVars, seq, title: slugTitle, slug: slugTitle };
  for (const [k, v] of Object.entries(safeExtra)) {
    fileVars[k] = sanitizeFileSlug(v) || 'item';
  }

  let renderedFileRel = interpolateTemplateString(params.template.fileNameTemplate, fileVars)
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .replace(/-+\.md$/i, '.md');
  if (!renderedFileRel || renderedFileRel === '.md') {
    renderedFileRel = `${vars.date}-${slugTitle}.md`;
  }
  if (!/\.(md|markdown|txt|csv)$/i.test(renderedFileRel)) {
    renderedFileRel = `${renderedFileRel}.md`;
  }

  const relPath = normalizeProjectRelPath(baseDir ? `${baseDir}/${renderedFileRel}` : renderedFileRel);
  let content = interpolateTemplateString(params.template.bodyTemplate, vars);

  if (params.template.frontmatter && Object.keys(params.template.frontmatter).length > 0) {
    const resolvedFm: Record<string, ProjectFrontmatterValue> = {};
    for (const [k, v] of Object.entries(params.template.frontmatter)) {
      if (typeof v === 'string') {
        resolvedFm[k] = interpolateTemplateString(v, vars);
      } else if (Array.isArray(v)) {
        resolvedFm[k] = v.map((item) => interpolateTemplateString(String(item), vars));
      } else {
        resolvedFm[k] = v;
      }
    }
    content = applyFrontmatterPatch(content, resolvedFm);
  }

  return { relPath, content };
}

export function createProjectFileFromTemplate(params: {
  prepareWrite?: PrepareWrite;
  project: ProjectRecord;
  template: ProjectDocumentTemplate;
  parentRelDir?: string;
  title?: string;
  templateBody?: string;
  initialContent?: string;
  templateVars?: Record<string, string>;
  onExists?: 'error' | 'open_or_append';
  isRemote?: boolean;
  isOwner?: boolean;
  excludedSubdirs?: readonly string[];
  resolveSafePath: (
    rootPath: string,
    relPath: string,
    options?: { allowEmpty?: boolean },
  ) => { realRoot: string; relPath: string; absPath: string };
}): { relPath: string; kind: 'file'; sha256: string; existed?: boolean } {
  const { project, template } = params;
  // Validate parentRelDir through resolveSafePath BEFORE scanning directory for {{seq}}.
  if (params.parentRelDir?.trim()) {
    const safeParent = params.resolveSafePath(project.rootPath, params.parentRelDir, { allowEmpty: true });
    if (
      params.excludedSubdirs &&
      params.excludedSubdirs.length > 0 &&
      safeParent.relPath &&
      isPathInExcludedSubdir(safeParent.realRoot, safeParent.absPath, params.excludedSubdirs)
    ) {
      throw new HostError('FILE_NOT_FOUND', { relPath: safeParent.relPath });
    }
  }
  const rendered = renderProjectDocumentTemplate({
    rootPath: project.rootPath,
    parentRelDir: params.parentRelDir,
    template,
    title: params.title,
    extraVars: params.templateVars,
    resolveSafeScanDir: (scanRel) => {
      try {
        const safe = params.resolveSafePath(project.rootPath, scanRel, { allowEmpty: true });
        if (
          params.excludedSubdirs &&
          params.excludedSubdirs.length > 0 &&
          safe.relPath &&
          isPathInExcludedSubdir(safe.realRoot, safe.absPath, params.excludedSubdirs)
        ) {
          return undefined;
        }
        return safe.absPath;
      } catch {
        return undefined;
      }
    },
  });
  const relPath = rendered.relPath;
  if (
    params.excludedSubdirs &&
    params.excludedSubdirs.length > 0 &&
    isPathInExcludedSubdir(project.rootPath, relPath, params.excludedSubdirs)
  ) {
    throw new HostError('FILE_NOT_FOUND', { relPath });
  }
  const { realRoot, relPath: canonicalRelPath, absPath } = params.resolveSafePath(project.rootPath, relPath);
  if (isPathInExcludedSubdir(realRoot, absPath, params.excludedSubdirs)) {
    throw new HostError('FILE_NOT_FOUND', { relPath: canonicalRelPath });
  }
  const onExistsMode = params.onExists ?? template.onExists ?? 'error';
  if (existsSync(absPath)) {
    // An existing file is an open-only result. A pending body must never be acknowledged as written.
    if (onExistsMode === 'open_or_append' && !params.templateBody?.trim() && params.initialContent === undefined) {
      const existingBuf = readFileSync(absPath);
      return {
        relPath: canonicalRelPath,
        kind: 'file',
        sha256: createHash('sha256').update(existingBuf).digest('hex'),
        existed: true,
      };
    }
    throw new HostError('FILE_ALREADY_EXISTS', { relPath: canonicalRelPath });
  }
  const immutableDirs = readProjectImmutableDirsSync(realRoot);
  if (!params.isOwner && isPathInImmutableDir(realRoot, absPath, immutableDirs).blocked) {
    throw new HostError('IMMUTABLE_SOURCE_DIR', { relPath: canonicalRelPath });
  }
  const content =
    params.initialContent ??
    (params.templateBody?.trim() ? rendered.content.trimEnd() + '\n\n' + params.templateBody + '\n' : rendered.content);
  const byteLen = Buffer.byteLength(content, 'utf8');
  const maxBytes = params.isRemote ? MAX_PROJECT_REMOTE_EDIT_BYTES : MAX_LOCAL_TEMPLATE_BYTES;
  if (byteLen > maxBytes) {
    throw new HostError('FILE_TOO_LARGE', { relPath: canonicalRelPath, bytes: byteLen, maxBytes });
  }
  mkdirSync(dirname(absPath), { recursive: true });
  params.prepareWrite?.(canonicalRelPath, '', content);
  const written = writeFileAtomicChecked(absPath, content, undefined, canonicalRelPath);
  return { relPath: canonicalRelPath, kind: 'file', sha256: written.sha256 };
}
