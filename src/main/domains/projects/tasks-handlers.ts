/**
 * Cross-file Markdown Tasks handlers (`projects-v10`):
 * - `projects.tasks.list`: aggregates `- [ ]` / `- [x]` tasks across indexed project Markdown files,
 *   strictly respecting `excludedSubdirs`, with status/dir/tag filtering and due-date sorting.
 * - `projects.tasks.toggle`: atomically toggles a task checkbox on an exact 1-based line number,
 *   enforcing `collaborate` ACL, `immutableDirs`, `excludedSubdirs`, and capturing File History.
 */

import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { HostError, type Data, type Handlers, type Store } from '../../../shared/host';
import type {
  ProjectFileIndexRecord,
  ProjectRecord,
  ProjectTaskAggregateItem,
  ProjectTasksListResult,
} from '../../../shared/projects';
import { STORE_TABLES } from '../../../shared/store-tables';
import {
  isPathInExcludedSubdir,
  isPathInImmutableDir,
  normalizeProjectRelPath,
  readProjectImmutableDirsSync,
} from '../../policy/project-scope';
import { OWNER_PRINCIPAL_ID, getProjectExcludedSubdirs, type RemoteAclStore } from '../../remote/acl';
import { resolveCallerPrincipalId } from '../entity-list-enrichment';
import { integer, optionalText, text } from '../common';
import { captureProjectFileSnapshot, type ProjectFileHistorySource } from './file-history';
import { resolveSafeProjectPath } from './files';
import { invalidateProjectIndexCache, syncProjectIndex } from './indexer-core';
import { sha256Utf8, writeFileAtomicChecked } from './manifest';
import { collectAllTagsForRecord, tagMatchesFilter } from './markdown-extractors';

const TASK_TOGGLE_LINE_RE = /^(\s*(?:[-*+]|\d+[.)])\s+)\[([ xX])\](\s+.*)$/;

function formatLocalIsoToday(nowMs: number): string {
  const d = new Date(nowMs);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export interface CreateProjectTasksHandlersOptions {
  store: Store;
  aclStore: Pick<RemoteAclStore, 'resolvePolicy'>;
  dataRoot?: string;
  getProject: (projectId: string) => ProjectRecord;
  markInternalWrite: (projectId: string, relPath: string) => void;
  scheduleDelta: (project: ProjectRecord, relPaths: string[], fullRefresh?: boolean) => void;
  now: () => number;
}

export function createProjectTasksHandlers(opts: CreateProjectTasksHandlersOptions): Handlers {
  function excludedFor(input: Data, projectId: string): string[] {
    const pid = resolveCallerPrincipalId(input);
    return pid === OWNER_PRINCIPAL_ID ? [] : getProjectExcludedSubdirs(opts.aclStore.resolvePolicy(pid), projectId);
  }

  return {
    'projects.tasks.list': (input): ProjectTasksListResult => {
      const projectId = text(input.projectId, 'projectId', 200);
      const status =
        input.status === 'done' || input.status === 'all' || input.status === 'open' ? input.status : 'open';
      const relDirRaw = optionalText(input.relDir, 'relDir', 500);
      const relDir = relDirRaw ? normalizeProjectRelPath(relDirRaw) : '';
      const tagFilter = optionalText(input.tag, 'tag', 80)?.trim() ?? '';
      const limit = Math.max(1, Math.min(300, Math.floor(typeof input.limit === 'number' ? input.limit : 150)));

      const project = opts.getProject(projectId);
      const excludedSubdirs = excludedFor(input, projectId);
      syncProjectIndex(opts.store, project, { dataRoot: opts.dataRoot });

      const today = formatLocalIsoToday(opts.now());
      const records = opts.store
        .list<ProjectFileIndexRecord>(STORE_TABLES.project_file_index)
        .filter((rec) => rec.projectId === project.id && Array.isArray(rec.tasks) && rec.tasks.length > 0);

      let totalOpen = 0;
      let totalDone = 0;
      let overdueCount = 0;
      let todayCount = 0;
      const items: ProjectTaskAggregateItem[] = [];

      for (const rec of records) {
        if (excludedSubdirs.length > 0 && isPathInExcludedSubdir(project.rootPath, rec.relPath, excludedSubdirs)) {
          continue;
        }
        if (relDir && rec.relPath !== relDir && !rec.relPath.startsWith(`${relDir}/`)) continue;
        const fileTags = collectAllTagsForRecord(rec.frontmatter, rec.inlineTags);
        const fileTitle = rec.title ?? basename(rec.relPath);

        for (const task of rec.tasks ?? []) {
          if (tagFilter) {
            const combinedTags = [...fileTags, ...(task.tags ?? [])];
            if (!combinedTags.some((t) => tagMatchesFilter(t, tagFilter))) continue;
          }
          if (task.checked) {
            totalDone += 1;
          } else {
            totalOpen += 1;
            if (task.dueDate) {
              if (task.dueDate < today) overdueCount += 1;
              else if (task.dueDate === today) todayCount += 1;
            }
          }
          if (status === 'open' && task.checked) continue;
          if (status === 'done' && !task.checked) continue;
          items.push({
            relPath: rec.relPath,
            fileTitle,
            sourceSha256: rec.sha256,
            lineNumber: task.lineNumber,
            text: task.text,
            checked: task.checked,
            ...(task.dueDate ? { dueDate: task.dueDate } : {}),
            ...(task.tags ? { tags: task.tags } : {}),
            mtimeMs: rec.mtimeMs,
          });
        }
      }

      items.sort((a, b) => {
        if (a.checked !== b.checked) return a.checked ? 1 : -1;
        if (a.dueDate && b.dueDate && a.dueDate !== b.dueDate) return a.dueDate.localeCompare(b.dueDate);
        if (a.dueDate && !b.dueDate) return -1;
        if (!a.dueDate && b.dueDate) return 1;
        return b.mtimeMs - a.mtimeMs || a.lineNumber - b.lineNumber;
      });

      return {
        totalOpen,
        totalDone,
        overdueCount,
        todayCount,
        items: items.slice(0, limit),
        truncated: items.length > limit,
      };
    },

    'projects.tasks.toggle': (input) => {
      const projectId = text(input.projectId, 'projectId', 200);
      const relPath = text(input.relPath, 'relPath', 1000);
      const lineNumber = integer(input.lineNumber, 'lineNumber', 1, 200_000);
      const expectedChecked = typeof input.expectedChecked === 'boolean' ? input.expectedChecked : undefined;

      const project = opts.getProject(projectId);
      const excludedSubdirs = excludedFor(input, projectId);
      const safe = resolveSafeProjectPath(project.rootPath, relPath, { mustExist: true });
      if (excludedSubdirs.length > 0 && isPathInExcludedSubdir(safe.realRoot, safe.absPath, excludedSubdirs)) {
        throw new HostError('FILE_NOT_FOUND', { relPath });
      }
      const callerId = resolveCallerPrincipalId(input);
      const immutableDirs = readProjectImmutableDirsSync(project.rootPath);
      if (callerId !== OWNER_PRINCIPAL_ID && isPathInImmutableDir(safe.realRoot, safe.absPath, immutableDirs).blocked) {
        throw new HostError('FILE_READ_ONLY', { relPath: safe.relPath });
      }

      const raw = readFileSync(safe.absPath, 'utf8');
      const sha = sha256Utf8(raw);
      if (input.expectedSha256 !== undefined && input.expectedSha256 !== sha) {
        invalidateProjectIndexCache(projectId);
        throw new HostError('FILE_CONFLICT', { relPath: safe.relPath });
      }
      const lines = raw.split(/(?<=\n)/);
      const idx = lineNumber - 1;
      if (idx < 0 || idx >= lines.length) {
        throw new HostError('FILE_CONFLICT', { relPath: safe.relPath, reason: 'Task line out of range.' });
      }
      const line = lines[idx]!;
      const eol = line.match(/\r?\n$/)?.[0] ?? '';
      const match = TASK_TOGGLE_LINE_RE.exec(line.slice(0, line.length - eol.length));
      if (!match) {
        throw new HostError('FILE_CONFLICT', {
          relPath: safe.relPath,
          reason: 'Target line is no longer a Markdown task checkbox.',
        });
      }
      const currentlyChecked = match[2]!.toLowerCase() === 'x';
      if (expectedChecked !== undefined && currentlyChecked !== expectedChecked) {
        throw new HostError('FILE_CONFLICT', {
          relPath: safe.relPath,
          reason: 'Task state changed on disk since it was loaded.',
        });
      }

      const nextChecked = !currentlyChecked;
      lines[idx] = `${match[1]}[${nextChecked ? 'x' : ' '}]${match[3]}${eol}`;
      const nextContent = lines.join('');
      const origin = input.origin as Data | undefined;
      const historySource: ProjectFileHistorySource =
        origin && (origin.remote === true || origin.clientKind === 'mobile' || typeof origin.transport === 'string')
          ? 'mobile'
          : 'desktop';
      if (opts.dataRoot) {
        captureProjectFileSnapshot({
          dataRoot: opts.dataRoot,
          project,
          relPath: safe.relPath,
          beforeContent: raw,
          afterContent: nextContent,
          source: historySource,
          nowMs: opts.now(),
        });
      }

      opts.markInternalWrite(projectId, safe.relPath);
      const written = writeFileAtomicChecked(safe.absPath, nextContent, sha);
      invalidateProjectIndexCache(projectId);
      opts.scheduleDelta(project, [safe.relPath], false);
      return {
        relPath: safe.relPath,
        lineNumber,
        checked: nextChecked,
        sha256: written.sha256,
      };
    },
  };
}
