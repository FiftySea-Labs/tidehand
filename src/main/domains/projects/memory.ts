import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { HostError } from '../../../shared/host';
import {
  PROJECT_MEMORY_DIR,
  PROJECT_MEMORY_HARD_BYTES,
  PROJECT_MEMORY_INDEX_FILE,
  PROJECT_METADATA_DIR,
  type ProjectMemoryFileEntry,
  type ProjectRecord,
} from '../../../shared/projects';
import { sha256Utf8, writeFileAtomicChecked } from './manifest';

const MAX_TOPIC_MEMORY_BYTES = 64 * 1024;
const SAFE_MEMORY_FILENAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}\.md$/u;
const RECENT_WINDOW_MS = 24 * 60 * 60 * 1000;

export function projectMemoryDirPath(rootPath: string): string {
  return join(rootPath, PROJECT_METADATA_DIR, PROJECT_MEMORY_DIR);
}

export function normalizeMemoryFileName(raw?: string): string {
  const clean = (raw ?? PROJECT_MEMORY_INDEX_FILE).trim();
  const base = basename(clean);
  if (!base || base !== clean || !SAFE_MEMORY_FILENAME.test(base)) {
    throw new HostError('INVALID_FIELD', {
      field: 'fileName',
      reason: 'Memory file name must be a plain `.md` filename without directory separators.',
    });
  }
  return base;
}

export interface ProjectMemoryWriteAuth {
  /** True when the owner directly edits project memory from the UI. */
  isOwnerUiEdit?: boolean;
  /** Executing BOT id for tool-initiated writes. */
  callerBotId?: string;
  /** True when executing inside a group chat turn (specialist members are read-only). */
  isGroupChatRun?: boolean;
  /** True when executing inside an ephemeral subagent (always read-only). */
  isEphemeralSubagent?: boolean;
  /** True when executing on behalf of a non-owner principal (always read-only). */
  isNonOwner?: boolean;
}

/**
 * Enforces the Single-Writer principle on `.tidehand/memory/`:
 * - Direct owner UI edits and the project's `leadBotId` (in owner 1:1 / approved turns) may write.
 * - Specialist BOTs, group chat turns, ephemeral subagents, and non-owner callers are strictly read-only.
 */
export function assertProjectMemoryWritable(project: ProjectRecord, auth: ProjectMemoryWriteAuth): void {
  if (auth.isNonOwner || auth.isEphemeralSubagent || auth.isGroupChatRun) {
    throw new HostError('PROJECT_MEMORY_READ_ONLY', {
      projectId: project.id,
      reason: 'Project shared memory is read-only for group turns, subagents, and guest sessions.',
    });
  }
  if (auth.isOwnerUiEdit) return;
  if (auth.callerBotId && auth.callerBotId === project.leadBotId) return;
  throw new HostError('PROJECT_MEMORY_READ_ONLY', {
    projectId: project.id,
    leadBotId: project.leadBotId,
    reason: 'Only the project lead BOT or the owner may write project shared memory directly.',
  });
}

export function listProjectMemoryFiles(rootPath: string): ProjectMemoryFileEntry[] {
  const dir = projectMemoryDirPath(rootPath);
  if (!existsSync(dir)) return [];

  const entries: ProjectMemoryFileEntry[] = [];
  for (const name of readdirSync(dir)) {
    if (!SAFE_MEMORY_FILENAME.test(name)) continue;
    const full = join(dir, name);
    try {
      const info = statSync(full);
      if (!info.isFile()) continue;
      const content = readFileSync(full, 'utf8');
      const preview = content.replace(/\s+/g, ' ').trim().slice(0, 180);
      entries.push({
        fileName: name,
        relPath: `${PROJECT_METADATA_DIR}/${PROJECT_MEMORY_DIR}/${name}`,
        isIndex: name === PROJECT_MEMORY_INDEX_FILE,
        bytes: Buffer.byteLength(content, 'utf8'),
        sha256: sha256Utf8(content),
        updatedAt: Math.round(info.mtimeMs),
        preview,
      });
    } catch {
      // Skip unreadable or transiently removed memory files.
    }
  }
  return entries.sort((a, b) => {
    if (a.isIndex !== b.isIndex) return a.isIndex ? -1 : 1;
    return b.updatedAt - a.updatedAt || a.fileName.localeCompare(b.fileName);
  });
}

export function readProjectMemoryFile(
  rootPath: string,
  fileName?: string,
): { fileName: string; content: string; sha256: string; bytes: number; exists: boolean } {
  const safeName = normalizeMemoryFileName(fileName);
  const full = join(projectMemoryDirPath(rootPath), safeName);
  if (!existsSync(full)) {
    return { fileName: safeName, content: '', sha256: '', bytes: 0, exists: false };
  }
  const content = readFileSync(full, 'utf8');
  return {
    fileName: safeName,
    content,
    sha256: sha256Utf8(content),
    bytes: Buffer.byteLength(content, 'utf8'),
    exists: true,
  };
}

export function writeProjectMemoryFile(
  project: ProjectRecord,
  params: {
    fileName?: string;
    content: string;
    expectedSha256?: string;
    auth: ProjectMemoryWriteAuth;
    nowMs?: number;
  },
): {
  fileName: string;
  sha256: string;
  bytes: number;
  savedRecently: string[];
} {
  assertProjectMemoryWritable(project, params.auth);
  const safeName = normalizeMemoryFileName(params.fileName);
  const text = params.content.replace(/\r\n/g, '\n');
  const bytes = Buffer.byteLength(text, 'utf8');
  const limit = safeName === PROJECT_MEMORY_INDEX_FILE ? PROJECT_MEMORY_HARD_BYTES : MAX_TOPIC_MEMORY_BYTES;

  if (bytes > limit) {
    throw new HostError('PROJECT_MEMORY_BUDGET_EXCEEDED', {
      fileName: safeName,
      bytes,
      limitBytes: limit,
      reason: `${safeName} exceeds the ${limit} byte budget.`,
    });
  }

  const dir = projectMemoryDirPath(project.rootPath);
  mkdirSync(dir, { recursive: true });
  const nowMs = params.nowMs ?? Date.now();
  const savedRecently = listProjectMemoryFiles(project.rootPath)
    .filter((entry) => entry.fileName !== safeName && nowMs - entry.updatedAt <= RECENT_WINDOW_MS)
    .map((entry) => entry.fileName);

  const written = writeFileAtomicChecked(join(dir, safeName), text, params.expectedSha256);
  return {
    fileName: safeName,
    sha256: written.sha256,
    bytes: written.bytes,
    savedRecently,
  };
}

export function deleteProjectMemoryFile(
  project: ProjectRecord,
  fileName: string,
  auth: ProjectMemoryWriteAuth,
): { deleted: boolean; fileName: string } {
  assertProjectMemoryWritable(project, auth);
  const safeName = normalizeMemoryFileName(fileName);
  const full = join(projectMemoryDirPath(project.rootPath), safeName);
  if (!existsSync(full)) return { deleted: false, fileName: safeName };
  rmSync(full, { force: true });
  return { deleted: true, fileName: safeName };
}

/**
 * Formats the frozen `.tidehand/memory/MEMORY.md` index for prompt injection, clearly
 * distinguishing single-writer lead BOT privileges from read-only specialist access.
 */
export function renderProjectMemoryPromptBlock(
  project: ProjectRecord,
  options: { writable: boolean },
): string | undefined {
  const index = readProjectMemoryFile(project.rootPath, PROJECT_MEMORY_INDEX_FILE);
  const trimmed = index.content.trim();
  if (!trimmed) return undefined;

  const bounded =
    Buffer.byteLength(trimmed, 'utf8') > PROJECT_MEMORY_HARD_BYTES
      ? `${trimmed.slice(0, PROJECT_MEMORY_HARD_BYTES)}\n[Truncated to 6 KB project memory budget.]`
      : trimmed;
  const modeNote = options.writable
    ? 'Project shared memory (shared across all members of this project; you are the lead BOT and may update it).'
    : 'Project shared memory (read-only for your role; follow these shared rules without overwriting them directly).';

  return [`<project_memory project="${project.name}">`, modeNote, bounded, '</project_memory>'].join('\n');
}
