/**
 * Daily Journal handlers (`projects-v10`):
 * - `projects.journal.openOrCreate`: idempotently opens or creates a date's daily note using the
 *   project's configured daily template (or `.obsidian/daily-notes.json` template fallback).
 * - `projects.journal.neighbors`: computes prev/next existing daily notes and unfinished tasks
 *   from the most recent prior daily note for 1-click carryover.
 * - `projects.journal.rolloverTasks`: appends selected unfinished tasks into the target daily note
 *   atomically with Local File History snapshot and ACL / immutableDirs enforcement.
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { HostError, type Data, type Handlers, type Store } from '../../../shared/host';
import {
  DEFAULT_PROJECT_DAILY_NOTE_PATH_TEMPLATE,
  isProjectDailyNoteEnabled,
  type ProjectDocumentTemplate,
  type ProjectFileIndexRecord,
  type ProjectJournalNeighborsResult,
  type ProjectJournalOpenResult,
  type ProjectJournalUnfinishedCarryover,
  type ProjectManifestV1,
  type ProjectRecord,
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
import { optionalText, text } from '../common';
import { buildTemplateDateVars, interpolateTemplateString, renderProjectDocumentTemplate } from './document-templates';
import { captureProjectFileSnapshot, type ProjectFileHistorySource } from './file-history';
import { resolveSafeProjectPath } from './files';
import { invalidateProjectIndexCache, syncProjectIndex } from './indexer-core';
import { readProjectManifest, writeFileAtomicChecked } from './manifest';
import { extractMarkdownTasks } from './markdown-extractors';
import { readObsidianTemplateFile, readObsidianVaultConfig } from './obsidian-compat';

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function formatLocalIsoDate(d = new Date()): string {
  const yyyy = String(d.getFullYear());
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function parseIsoDateToLocalDate(isoDate: string): Date {
  const [y, m, d] = isoDate.split('-').map((n) => Number.parseInt(n, 10));
  return new Date(y!, (m ?? 1) - 1, d ?? 1, 12, 0, 0, 0);
}

function isValidCalendarIsoDate(isoDate: string): boolean {
  if (!ISO_DATE_RE.test(isoDate)) return false;
  return formatLocalIsoDate(parseIsoDateToLocalDate(isoDate)) === isoDate;
}

function resolveHistorySourceFromInput(input: Data): ProjectFileHistorySource {
  const origin = input.origin as Data | undefined;
  if (origin && (origin.remote === true || origin.clientKind === 'mobile' || typeof origin.transport === 'string')) {
    return 'mobile';
  }
  return 'desktop';
}

export function resolveEffectiveDailyNoteTemplate(
  rootPath: string,
  manifest?: ProjectManifestV1,
): { pathTemplate: string; titleTemplate?: string; obsidianTemplateRelPath?: string } {
  const configured = manifest?.dailyNote?.pathTemplate?.trim();
  if (configured) {
    return {
      pathTemplate: configured,
      titleTemplate: manifest?.dailyNote?.titleTemplate,
    };
  }
  const obs = readObsidianVaultConfig(rootPath);
  if (obs.dailyNotesPathTemplate) {
    return {
      pathTemplate: obs.dailyNotesPathTemplate,
      titleTemplate: manifest?.dailyNote?.titleTemplate,
      obsidianTemplateRelPath: obs.dailyNotesTemplateRelPath,
    };
  }
  return {
    pathTemplate: DEFAULT_PROJECT_DAILY_NOTE_PATH_TEMPLATE,
    titleTemplate: manifest?.dailyNote?.titleTemplate,
  };
}

export function expandDailyNotePathForIsoDate(pathTemplate: string, isoDate: string): string {
  const dateObj = parseIsoDateToLocalDate(isoDate);
  const vars = buildTemplateDateVars(dateObj);
  let expanded = interpolateTemplateString(pathTemplate, vars)
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '');
  if (!/\.(md|markdown|txt)$/i.test(expanded)) expanded = `${expanded}.md`;
  return normalizeProjectRelPath(expanded);
}

function escapeRegexLiteral(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Matches a project relative path against the daily note path template (including segmented
 * templates like `Journal/{{YYYY}}/{{MM}}/{{DD}}.md`) to extract its validated `YYYY-MM-DD`.
 */
export function extractDateFromDailyNoteRelPath(relPath: string, pathTemplate: string): string | undefined {
  const cleanRel = normalizeProjectRelPath(relPath);
  let cleanTpl = pathTemplate.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!/\.(md|markdown|txt)$/i.test(cleanTpl)) cleanTpl = `${cleanTpl}.md`;

  const tokenOrder: string[] = [];
  const pattern = cleanTpl
    .split(/(\{\{\s*(?:YYYY-MM-DD|YYYY-MM|YYYY|MM|DD|date)\s*\}\})/g)
    .map((part) => {
      const m = /^\{\{\s*(YYYY-MM-DD|YYYY-MM|YYYY|MM|DD|date)\s*\}\}$/.exec(part);
      if (!m?.[1]) return escapeRegexLiteral(part);
      const tok = m[1];
      tokenOrder.push(tok);
      if (tok === 'YYYY-MM-DD' || tok === 'date') return '(\\d{4}-\\d{2}-\\d{2})';
      if (tok === 'YYYY-MM') return '(\\d{4}-\\d{2})';
      if (tok === 'YYYY') return '(\\d{4})';
      return '(\\d{2})';
    })
    .join('');

  const match = new RegExp(`^${pattern}$`, 'i').exec(cleanRel);
  if (!match) return undefined;

  let yyyy: string | undefined;
  let mm: string | undefined;
  let dd: string | undefined;
  for (let i = 0; i < tokenOrder.length; i += 1) {
    const tok = tokenOrder[i];
    const val = match[i + 1];
    if (!val) continue;
    if (tok === 'YYYY-MM-DD' || tok === 'date') {
      const [y, m, d] = val.split('-');
      yyyy = yyyy ?? y;
      mm = mm ?? m;
      dd = dd ?? d;
    } else if (tok === 'YYYY-MM') {
      const [y, m] = val.split('-');
      yyyy = yyyy ?? y;
      mm = mm ?? m;
    } else if (tok === 'YYYY') {
      yyyy = yyyy ?? val;
    } else if (tok === 'MM') {
      mm = mm ?? val;
    } else if (tok === 'DD') {
      dd = dd ?? val;
    }
  }
  if (!yyyy || !mm || !dd) return undefined;
  const candidateDate = `${yyyy}-${mm}-${dd}`;
  if (!isValidCalendarIsoDate(candidateDate)) return undefined;
  const expected = expandDailyNotePathForIsoDate(pathTemplate, candidateDate);
  return expected.toLowerCase() === cleanRel.toLowerCase() ? candidateDate : undefined;
}

function findMatchingDailyDocumentTemplate(manifest?: ProjectManifestV1): ProjectDocumentTemplate | undefined {
  const templates = manifest?.documentTemplates ?? [];
  if (manifest?.dailyNote?.templateId) {
    const byId = templates.find((item) => item.id === manifest.dailyNote?.templateId);
    if (byId) return byId;
  }
  return (
    templates.find((item) => item.id === 'daily-journal') ??
    templates.find((item) => item.onExists === 'open_or_append' && !item.fileNameTemplate.includes('{{title}}'))
  );
}

function initialDailyNote(
  project: ProjectRecord,
  relPath: string,
  isoDate: string,
  manifest: ProjectManifestV1 | undefined,
  effective: ReturnType<typeof resolveEffectiveDailyNoteTemplate>,
  excludedSubdirs: readonly string[],
): string {
  const dateObj = parseIsoDateToLocalDate(isoDate);
  const vars = buildTemplateDateVars(dateObj);
  let content: string | undefined;

  const matchingDocTpl = findMatchingDailyDocumentTemplate(manifest);
  if (matchingDocTpl) {
    const rendered = renderProjectDocumentTemplate({
      rootPath: project.rootPath,
      parentRelDir: dirname(relPath) === '.' ? '' : dirname(relPath),
      template: matchingDocTpl,
      now: dateObj,
    });
    content = rendered.content;
  } else if (
    effective.obsidianTemplateRelPath &&
    (excludedSubdirs.length === 0 ||
      !isPathInExcludedSubdir(project.rootPath, effective.obsidianTemplateRelPath, excludedSubdirs))
  ) {
    const rawObsTpl = readObsidianTemplateFile(project.rootPath, effective.obsidianTemplateRelPath);
    if (rawObsTpl !== undefined) {
      content = interpolateTemplateString(rawObsTpl.replace(/\{\{\s*title\s*\}\}/gi, vars.date), vars);
    }
  }
  if (!content) {
    const heading = effective.titleTemplate ? interpolateTemplateString(effective.titleTemplate, vars) : isoDate;
    content = `---\ndate: ${isoDate}\ntags:\n  - journal\n---\n\n# ${heading}\n\n`;
  }

  return content;
}

export function prepareJournalAppend(
  project: ProjectRecord,
  relPath: string,
  isoDate: string,
  excludedSubdirs: readonly string[],
) {
  const manifest = readProjectManifest(project.rootPath).data;
  const effective = resolveEffectiveDailyNoteTemplate(project.rootPath, manifest);
  if (
    !isProjectDailyNoteEnabled(manifest?.dailyNote) ||
    !isValidCalendarIsoDate(isoDate) ||
    expandDailyNotePathForIsoDate(effective.pathTemplate, isoDate) !== relPath
  ) {
    throw new HostError('INVALID_FIELD', { field: 'journalDate' });
  }
  return () => initialDailyNote(project, relPath, isoDate, manifest, effective, excludedSubdirs);
}

function buildDailyNoteNeighborsAndCarryover(params: {
  store: Store;
  project: ProjectRecord;
  date: string;
  targetRelPath: string;
  pathTemplate: string;
  rolloverEnabled: boolean;
  excludedSubdirs: readonly string[];
  dataRoot?: string;
}): Pick<
  ProjectJournalNeighborsResult,
  'prevDate' | 'prevRelPath' | 'nextDate' | 'nextRelPath' | 'unfinishedFromPrev'
> {
  syncProjectIndex(params.store, params.project, { dataRoot: params.dataRoot });
  const records = params.store
    .list<ProjectFileIndexRecord>(STORE_TABLES.project_file_index)
    .filter((rec) => rec.projectId === params.project.id);

  const dated: Array<{ date: string; relPath: string; rec: ProjectFileIndexRecord }> = [];
  for (const rec of records) {
    if (
      params.excludedSubdirs.length > 0 &&
      isPathInExcludedSubdir(params.project.rootPath, rec.relPath, params.excludedSubdirs)
    ) {
      continue;
    }
    const parsedDate = extractDateFromDailyNoteRelPath(rec.relPath, params.pathTemplate);
    if (parsedDate) dated.push({ date: parsedDate, relPath: rec.relPath, rec });
  }
  dated.sort((a, b) => a.date.localeCompare(b.date));

  let prev: { date: string; relPath: string; rec: ProjectFileIndexRecord } | undefined;
  let next: { date: string; relPath: string; rec: ProjectFileIndexRecord } | undefined;
  for (const entry of dated) {
    if (entry.date < params.date) prev = entry;
    else if (entry.date > params.date && !next) next = entry;
  }

  let unfinishedFromPrev: ProjectJournalUnfinishedCarryover | undefined;
  if (params.rolloverEnabled && prev) {
    let openTasks = (prev.rec.tasks ?? []).filter((t) => !t.checked);
    if (openTasks.length === 0 && prev.rec.indexSchemaRev !== 2) {
      try {
        const safePrev = resolveSafeProjectPath(params.project.rootPath, prev.relPath, { mustExist: true });
        if (existsSync(safePrev.absPath)) {
          openTasks = extractMarkdownTasks(readFileSync(safePrev.absPath, 'utf8')).filter((t) => !t.checked);
        }
      } catch {
        // Ignore unreadable previous journal files.
      }
    }
    if (openTasks.length > 0) {
      // Exclude tasks already present verbatim in targetRelPath so the banner disappears after carryover.
      let targetText = '';
      try {
        const safeTarget = resolveSafeProjectPath(params.project.rootPath, params.targetRelPath, { mustExist: false });
        if (existsSync(safeTarget.absPath)) targetText = readFileSync(safeTarget.absPath, 'utf8');
      } catch {
        // Target may not exist yet.
      }
      const remaining = openTasks
        .filter((task) => !targetText.includes(task.text))
        .slice(0, 20)
        .map((task) => ({ lineNumber: task.lineNumber, text: task.text }));
      if (remaining.length > 0) {
        unfinishedFromPrev = {
          sourceRelPath: prev.relPath,
          sourceDate: prev.date,
          tasks: remaining,
        };
      }
    }
  }

  return {
    ...(prev ? { prevDate: prev.date, prevRelPath: prev.relPath } : {}),
    ...(next ? { nextDate: next.date, nextRelPath: next.relPath } : {}),
    ...(unfinishedFromPrev ? { unfinishedFromPrev } : {}),
  };
}

export interface CreateProjectJournalHandlersOptions {
  store: Store;
  aclStore: Pick<RemoteAclStore, 'resolvePolicy'>;
  dataRoot?: string;
  getProject: (projectId: string) => ProjectRecord;
  markInternalWrite: (projectId: string, relPath: string) => void;
  scheduleDelta: (project: ProjectRecord, relPaths: string[], fullRefresh?: boolean) => void;
  now: () => number;
}

export function createProjectJournalHandlers(opts: CreateProjectJournalHandlersOptions): Handlers {
  function excludedFor(input: Data, projectId: string): string[] {
    const pid = resolveCallerPrincipalId(input);
    return pid === OWNER_PRINCIPAL_ID ? [] : getProjectExcludedSubdirs(opts.aclStore.resolvePolicy(pid), projectId);
  }

  return {
    'projects.journal.openOrCreate': (input): ProjectJournalOpenResult => {
      const projectId = text(input.projectId, 'projectId', 200);
      const project = opts.getProject(projectId);
      const excludedSubdirs = excludedFor(input, projectId);
      const rawDate = optionalText(input.date, 'date', 32)?.trim();
      if (rawDate && !isValidCalendarIsoDate(rawDate)) {
        throw new HostError('INVALID_FIELD', {
          field: 'date',
          reason: 'date must be a valid YYYY-MM-DD calendar date.',
        });
      }
      const isoDate = rawDate ?? formatLocalIsoDate(new Date(opts.now()));

      const manifest = readProjectManifest(project.rootPath).data;
      const effective = resolveEffectiveDailyNoteTemplate(project.rootPath, manifest);
      const targetRelPath = expandDailyNotePathForIsoDate(effective.pathTemplate, isoDate);
      const safe = resolveSafeProjectPath(project.rootPath, targetRelPath, { mustExist: false });
      if (excludedSubdirs.length > 0 && isPathInExcludedSubdir(safe.realRoot, safe.absPath, excludedSubdirs)) {
        throw new HostError('FILE_NOT_FOUND', { relPath: targetRelPath });
      }

      let created = false;
      if (!existsSync(safe.absPath)) {
        const callerId = resolveCallerPrincipalId(input);
        const immutableDirs = readProjectImmutableDirsSync(project.rootPath);
        if (
          callerId !== OWNER_PRINCIPAL_ID &&
          isPathInImmutableDir(safe.realRoot, safe.absPath, immutableDirs).blocked
        ) {
          throw new HostError('FILE_READ_ONLY', { relPath: safe.relPath });
        }

        const content = initialDailyNote(project, safe.relPath, isoDate, manifest, effective, excludedSubdirs);
        opts.markInternalWrite(projectId, safe.relPath);
        writeFileAtomicChecked(safe.absPath, content);
        invalidateProjectIndexCache(projectId);
        opts.scheduleDelta(project, [safe.relPath], false);
        created = true;
      }

      const neighbors = buildDailyNoteNeighborsAndCarryover({
        store: opts.store,
        project,
        date: isoDate,
        targetRelPath: safe.relPath,
        pathTemplate: effective.pathTemplate,
        rolloverEnabled: manifest?.dailyNote?.rolloverUnfinishedTasks === true,
        excludedSubdirs,
        dataRoot: opts.dataRoot,
      });

      return {
        relPath: safe.relPath,
        created,
        date: isoDate,
        ...neighbors,
      };
    },

    'projects.journal.neighbors': (input): ProjectJournalNeighborsResult => {
      const projectId = text(input.projectId, 'projectId', 200);
      const relPath = text(input.relPath, 'relPath', 1000);
      const project = opts.getProject(projectId);
      const excludedSubdirs = excludedFor(input, projectId);
      if (excludedSubdirs.length > 0 && isPathInExcludedSubdir(project.rootPath, relPath, excludedSubdirs)) {
        return { isDailyNote: false };
      }
      const manifest = readProjectManifest(project.rootPath).data;
      const effective = resolveEffectiveDailyNoteTemplate(project.rootPath, manifest);
      const date = extractDateFromDailyNoteRelPath(relPath, effective.pathTemplate);
      if (!date) return { isDailyNote: false };

      const neighbors = buildDailyNoteNeighborsAndCarryover({
        store: opts.store,
        project,
        date,
        targetRelPath: normalizeProjectRelPath(relPath),
        pathTemplate: effective.pathTemplate,
        rolloverEnabled: manifest?.dailyNote?.rolloverUnfinishedTasks === true,
        excludedSubdirs,
        dataRoot: opts.dataRoot,
      });
      return {
        isDailyNote: true,
        date,
        ...neighbors,
      };
    },

    'projects.journal.rolloverTasks': (input) => {
      const projectId = text(input.projectId, 'projectId', 200);
      const targetRelPath = text(input.targetRelPath, 'targetRelPath', 1000);
      const rawTasks = Array.isArray(input.tasks)
        ? input.tasks
            .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
            .map((item) => item.trim().slice(0, 280))
            .slice(0, 30)
        : [];
      if (rawTasks.length === 0) {
        throw new HostError('INVALID_FIELD', { field: 'tasks', reason: 'At least one task is required.' });
      }
      const project = opts.getProject(projectId);
      const excludedSubdirs = excludedFor(input, projectId);
      const safe = resolveSafeProjectPath(project.rootPath, targetRelPath, { mustExist: true });
      if (excludedSubdirs.length > 0 && isPathInExcludedSubdir(safe.realRoot, safe.absPath, excludedSubdirs)) {
        throw new HostError('FILE_NOT_FOUND', { relPath: targetRelPath });
      }
      const callerId = resolveCallerPrincipalId(input);
      const immutableDirs = readProjectImmutableDirsSync(project.rootPath);
      if (callerId !== OWNER_PRINCIPAL_ID && isPathInImmutableDir(safe.realRoot, safe.absPath, immutableDirs).blocked) {
        throw new HostError('FILE_READ_ONLY', { relPath: safe.relPath });
      }

      const current = readFileSync(safe.absPath, 'utf8');
      const toAdd = rawTasks.filter((t) => !current.includes(t));
      if (toAdd.length === 0) {
        return { relPath: safe.relPath, addedCount: 0 };
      }

      const sep = current.length === 0 ? '' : current.endsWith('\n\n') ? '' : current.endsWith('\n') ? '\n' : '\n\n';
      const sourceDate = optionalText(input.sourceDate, 'sourceDate', 32)?.trim();
      const heading = sourceDate ? `## Carried over from ${sourceDate}` : '## Carried over';
      const block = `${heading}\n${toAdd.map((t) => `- [ ] ${t}`).join('\n')}\n`;
      const nextContent = `${current}${sep}${block}`;

      if (opts.dataRoot) {
        captureProjectFileSnapshot({
          dataRoot: opts.dataRoot,
          project,
          relPath: safe.relPath,
          beforeContent: current,
          afterContent: nextContent,
          source: resolveHistorySourceFromInput(input),
          nowMs: opts.now(),
        });
      }

      opts.markInternalWrite(projectId, safe.relPath);
      const written = writeFileAtomicChecked(safe.absPath, nextContent);
      invalidateProjectIndexCache(projectId);
      opts.scheduleDelta(project, [safe.relPath], false);
      return {
        relPath: safe.relPath,
        addedCount: toAdd.length,
        sha256: written.sha256,
      };
    },
  };
}
