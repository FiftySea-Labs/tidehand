import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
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
import { checkedMemoryDirectory, checkedProjectFile, readProjectText } from './guarded-read';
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

export function listProjectMemoryMetadata(rootPath: string, excluded?: (name: string) => boolean) {
  const dir = checkedMemoryDirectory(rootPath);
  const entries: Pick<ProjectMemoryFileEntry, 'fileName' | 'bytes' | 'updatedAt' | 'isIndex'>[] = [];
  if (!existsSync(dir)) return entries;
  for (const name of readdirSync(dir)) {
    if (!SAFE_MEMORY_FILENAME.test(name) || excluded?.(name)) continue;
    try {
      const info = checkedProjectFile(join(dir, name));
      if (info)
        entries.push({
          fileName: name,
          bytes: info.size,
          updatedAt: Math.round(info.mtimeMs),
          isIndex: name === PROJECT_MEMORY_INDEX_FILE,
        });
    } catch {
      // Unsafe or transient entries are not visible.
    }
  }
  if (checkedMemoryDirectory(rootPath) !== dir) throw new HostError('SENSITIVE_PATH_BLOCKED');
  return entries.sort(
    (a, b) =>
      Number(b.isIndex) - Number(a.isIndex) || b.updatedAt - a.updatedAt || a.fileName.localeCompare(b.fileName),
  );
}

export function listProjectMemoryFiles(rootPath: string): ProjectMemoryFileEntry[] {
  const entries: ProjectMemoryFileEntry[] = [];
  for (const entry of listProjectMemoryMetadata(rootPath)) {
    try {
      const file = readProjectMemoryFile(rootPath, entry.fileName);
      if (!file.exists) continue;
      entries.push({
        ...entry,
        relPath: `${PROJECT_METADATA_DIR}/${PROJECT_MEMORY_DIR}/${entry.fileName}`,
        bytes: file.bytes,
        sha256: file.sha256,
        preview: file.content.replace(/\s+/g, ' ').trim().slice(0, 180),
      });
    } catch {
      // Skip unreadable or transiently removed files.
    }
  }
  return entries;
}

export function readProjectMemoryFile(
  rootPath: string,
  fileName?: string,
): { fileName: string; content: string; sha256: string; bytes: number; exists: boolean } {
  const safeName = normalizeMemoryFileName(fileName);
  const content = readProjectText(rootPath, safeName, MAX_TOPIC_MEMORY_BYTES);
  if (content === undefined) {
    return { fileName: safeName, content: '', sha256: '', bytes: 0, exists: false };
  }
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

  const dir = checkedMemoryDirectory(project.rootPath);
  checkedProjectFile(join(dir, safeName));
  mkdirSync(dir, { recursive: true });
  const nowMs = params.nowMs ?? Date.now();
  const savedRecently = listProjectMemoryMetadata(project.rootPath)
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
  const full = join(checkedMemoryDirectory(project.rootPath), safeName);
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
  let trimmed: string;
  try {
    trimmed = readProjectMemoryFile(project.rootPath, PROJECT_MEMORY_INDEX_FILE).content.trim();
  } catch {
    // Never inject inaccessible memory or block an otherwise valid conversation.
    return undefined;
  }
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
