import type { PrepareWrite } from './project-receipts';
/**
 * Atomic, idempotent Markdown append helper for TideHand Projects (`projects.files.append`).
 *
 * Designed for low-friction desktop & mobile capture (e.g. appending timestamped fragments
 * into `01-Daily/YYYY/YYYY-MM/YYYY-MM-DD.md`), auto-creating missing parent directories and
 * optional YAML frontmatter while preventing duplicate writes across weak-network retries
 * via a bounded per-project `clientMutationId` deduplication LRU.
 */

import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { HostError } from '../../../shared/host';
import {
  MAX_PROJECT_REMOTE_EDIT_BYTES,
  type ProjectFrontmatterValue,
  type ProjectRecord,
} from '../../../shared/projects';
import {
  classifyProjectFileCapability,
  isPathInExcludedSubdir,
  isPathInImmutableDir,
  normalizeProjectRelPath,
  readProjectImmutableDirsSync,
} from '../../policy/project-scope';
import { resolveSafeProjectPath } from './files';
import { applyFrontmatterPatch } from './frontmatter';
import { prepareJournalAppend } from './journal-handlers';
import { appendToJournalSection } from './journal-section';
import { sha256Utf8, writeFileAtomicChecked } from './manifest';

const MAX_LOCAL_APPEND_BYTES = 2 * 1024 * 1024;
const MUTATION_DEDUP_TTL_MS = 24 * 60 * 60 * 1000;
const MUTATION_DEDUP_MAX_PER_PROJECT = 100;

export interface ProjectFileAppendResult {
  relPath: string;
  sha256: string;
  bytes: number;
  mtimeMs: number;
  created: boolean;
  deduplicated?: boolean;
}

interface DedupEntry {
  result: ProjectFileAppendResult;
  recordedAt: number;
}

const dedupByProject = new Map<string, Map<string, DedupEntry>>();

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function expandAppendPathDatePlaceholders(rawRelPath: string, now = new Date()): string {
  const YYYY = String(now.getFullYear());
  const MM = pad2(now.getMonth() + 1);
  const DD = pad2(now.getDate());
  const vars: Record<string, string> = {
    YYYY,
    MM,
    DD,
    'YYYY-MM': `${YYYY}-${MM}`,
    'YYYY-MM-DD': `${YYYY}-${MM}-${DD}`,
    date: `${YYYY}-${MM}-${DD}`,
  };
  return rawRelPath.replace(/\{\{\s*([a-zA-Z0-9_-]+)\s*\}\}/g, (full, key: string) =>
    Object.hasOwn(vars, key) ? vars[key]! : full,
  );
}

function dedupKey(principalId: string | undefined, mutationId: string): string {
  const cleanPrincipal = principalId?.trim() || 'owner';
  return `${cleanPrincipal}\u0000${mutationId}`;
}

function getDedupHit(
  projectId: string,
  principalId: string | undefined,
  mutationId: string,
  nowMs: number,
): ProjectFileAppendResult | undefined {
  const bucket = dedupByProject.get(projectId);
  if (!bucket) return undefined;
  const key = dedupKey(principalId, mutationId);
  const entry = bucket.get(key);
  if (!entry) return undefined;
  if (nowMs - entry.recordedAt > MUTATION_DEDUP_TTL_MS) {
    bucket.delete(key);
    return undefined;
  }
  return { ...entry.result, deduplicated: true };
}

function recordDedupHit(
  projectId: string,
  principalId: string | undefined,
  mutationId: string,
  result: ProjectFileAppendResult,
  nowMs: number,
): void {
  let bucket = dedupByProject.get(projectId);
  if (!bucket) {
    bucket = new Map();
    dedupByProject.set(projectId, bucket);
  }
  const key = dedupKey(principalId, mutationId);
  bucket.delete(key);
  bucket.set(key, { result, recordedAt: nowMs });
  while (bucket.size > MUTATION_DEDUP_MAX_PER_PROJECT) {
    const oldest = bucket.keys().next().value;
    if (!oldest) break;
    bucket.delete(oldest);
  }
}

export function clearProjectAppendDedupForTest(): void {
  dedupByProject.clear();
}

export function appendProjectFile(
  project: ProjectRecord,
  params: {
    relPath: string;
    content: string;
    sectionHeading?: string;
    journalDate?: string;
    expectedSha256?: string;
    insertAt?: number;
    exactMarkdown?: boolean;
    prepareWrite?: PrepareWrite;
    createIfMissing?: boolean;
    initialTitle?: string;
    initialFrontmatter?: Record<string, ProjectFrontmatterValue>;
    clientMutationId?: string;
    principalId?: string;
    isRemote?: boolean;
    isOwner?: boolean;
    excludedSubdirs?: readonly string[];
    now?: Date;
  },
): ProjectFileAppendResult {
  const now = params.now ?? new Date();
  const nowMs = now.getTime();
  const mutationId = params.clientMutationId?.trim();
  const principalId = params.principalId?.trim() || (params.isOwner ? 'owner' : 'remote');
  const expandedRel = normalizeProjectRelPath(expandAppendPathDatePlaceholders(params.relPath, now));
  if (!expandedRel) {
    throw new HostError('INVALID_FIELD', { field: 'relPath' });
  }
  if (
    params.excludedSubdirs &&
    params.excludedSubdirs.length > 0 &&
    isPathInExcludedSubdir(project.rootPath, expandedRel, params.excludedSubdirs)
  ) {
    throw new HostError('FILE_NOT_FOUND', { relPath: expandedRel });
  }

  const { realRoot, relPath, absPath } = resolveSafeProjectPath(project.rootPath, expandedRel);
  if (isPathInExcludedSubdir(realRoot, absPath, params.excludedSubdirs)) {
    throw new HostError('FILE_NOT_FOUND', { relPath });
  }

  const immutableDirs = readProjectImmutableDirsSync(realRoot);
  const cap = classifyProjectFileCapability({
    rootPath: realRoot,
    relPath,
    sizeBytes: Buffer.byteLength(params.content, 'utf8'),
    immutableDirs,
    isRemote: params.isRemote,
    canWrite: true,
  });
  if (cap.tier !== 'editable') {
    throw new HostError('FILE_NOT_EDITABLE', { relPath, tier: cap.tier });
  }
  if (!params.isOwner && (cap.aiReadOnly || isPathInImmutableDir(realRoot, absPath, immutableDirs).blocked)) {
    throw new HostError('IMMUTABLE_SOURCE_DIR', {
      relPath,
      reason: 'Files inside protected source directories cannot be modified by non-owner collaborators.',
    });
  }

  if (mutationId) {
    const existingHit = getDedupHit(project.id, principalId, mutationId, nowMs);
    if (existingHit && existingHit.relPath === relPath) {
      return existingHit;
    }
  }

  const trimmedAppend = params.content.trim();
  if (!trimmedAppend) {
    throw new HostError('INVALID_FIELD', { field: 'content', reason: 'Append content must be non-empty.' });
  }

  const block = params.sectionHeading?.trim()
    ? `${params.sectionHeading.trim()}\n\n${trimmedAppend}\n`
    : `${trimmedAppend}\n`;

  const maxBytes = params.isRemote ? MAX_PROJECT_REMOTE_EDIT_BYTES : MAX_LOCAL_APPEND_BYTES;
  const existed = existsSync(absPath);
  if (!existed && params.createIfMissing === false) {
    throw new HostError('FILE_NOT_FOUND', { relPath });
  }

  const dailySeed = params.journalDate
    ? prepareJournalAppend(project, relPath, params.journalDate, params.excludedSubdirs ?? [])
    : undefined;
  let undoBase = '';
  let nextContent: string;
  let expectedSha: string;
  if (existed) {
    const existingStat = statSync(absPath);
    if (!existingStat.isFile()) {
      throw new HostError('INVALID_FIELD', { field: 'relPath', reason: 'Target path is not a regular file.' });
    }
    if (existingStat.size > maxBytes) {
      throw new HostError('FILE_TOO_LARGE', { relPath, bytes: existingStat.size, maxBytes });
    }
    const prevText = readFileSync(absPath, 'utf8');
    undoBase = prevText;
    expectedSha = sha256Utf8(prevText);
    const sep = prevText.length === 0 ? '' : prevText.endsWith('\n\n') ? '' : prevText.endsWith('\n') ? '\n' : '\n\n';
    nextContent = dailySeed ? prevText : `${prevText}${sep}${block}`;
  } else if (dailySeed) {
    expectedSha = '';
    nextContent = dailySeed();
    undoBase = nextContent;
  } else {
    expectedSha = '';
    const title =
      params.initialTitle?.trim() ||
      relPath
        .split('/')
        .pop()
        ?.replace(/\.(md|markdown)$/i, '') ||
      'Notes';
    nextContent = `# ${title}\n\n${block}`;
    if (params.initialFrontmatter && Object.keys(params.initialFrontmatter).length > 0) {
      nextContent = applyFrontmatterPatch(nextContent, params.initialFrontmatter);
    }
  }

  if (params.expectedSha256 !== undefined && expectedSha !== params.expectedSha256)
    throw new HostError('FILE_CONFLICT');
  if (params.exactMarkdown) {
    if (!existed || !params.expectedSha256 || dailySeed || !/\.(?:md|markdown)$/i.test(relPath))
      throw new HostError('FILE_CONFLICT');
    const at = params.insertAt ?? undoBase.length;
    if (
      !Number.isSafeInteger(at) ||
      at < 0 ||
      at > undoBase.length ||
      (at < undoBase.length && at > 0 && undoBase[at - 1] !== '\n')
    )
      throw new HostError('INVALID_FIELD', { field: 'insertAt' });
    const eol = undoBase.includes('\r\n') ? '\r\n' : '\n';
    const head = undoBase.slice(0, at);
    const sep = !head || head.endsWith(eol + eol) ? '' : head.endsWith(eol) ? eol : eol + eol;
    const body = params.content.replace(/\r?\n/g, eol);
    nextContent =
      head + sep + body + (body.endsWith(eol) ? '' : eol) + (at === undoBase.length ? '' : eol) + undoBase.slice(at);
  } else if (dailySeed) {
    nextContent = appendToJournalSection(nextContent, params.sectionHeading, trimmedAppend);
  }
  const totalBytes = Buffer.byteLength(nextContent, 'utf8');
  if (totalBytes > maxBytes) {
    throw new HostError('FILE_TOO_LARGE', { relPath, bytes: totalBytes, maxBytes });
  }

  if (!existed) {
    mkdirSync(dirname(absPath), { recursive: true });
  }
  params.prepareWrite?.(relPath, undoBase, nextContent);
  const written = writeFileAtomicChecked(absPath, nextContent, expectedSha, existed ? undefined : relPath);
  const st = statSync(absPath);
  const result: ProjectFileAppendResult = {
    relPath,
    sha256: written.sha256,
    bytes: written.bytes,
    mtimeMs: st.mtimeMs,
    created: !existed,
  };
  if (mutationId) {
    recordDedupHit(project.id, principalId, mutationId, result, nowMs);
  }
  return result;
}
