/**
 * RPC handlers for `projects-v6` long-form writing & Calendar/Timeline features:
 * - `projects.files.wordCountSummary`
 * - `projects.files.listTimeline`
 * - `projects.files.compileExport`
 */

import { HostError, type Data, type Handlers, type Store } from '../../../shared/host';
import type { ProjectCompileExportFormat, ProjectRecord } from '../../../shared/projects';
import { optionalText, text } from '../common';
import { createElectronOffscreenRenderer } from '../html-offscreen-renderer';
import { compileProjectDocuments } from './compile-export';
import type { ProjectIndexer } from './indexer';
import type { ProjectCallerAccess } from './search-media-handlers';
import { getProjectWordCountSummary, listProjectTimeline } from './word-count-and-timeline';

const VALID_COMPILE_FORMATS = new Set<ProjectCompileExportFormat>(['md', 'html', 'pdf', 'docx', 'epub']);

export interface ProjectWritingCalendarHandlerDeps {
  store: Store;
  dataRoot?: string;
  getProject: (projectId: string) => ProjectRecord;
  resolveCallerAccess: (input: Data, projectId: string) => ProjectCallerAccess;
  indexer: ProjectIndexer;
  markInternalWrite: (projectId: string, relPath: string) => void;
  nowFn: () => number;
  notify: () => void;
}

export function createProjectWritingAndCalendarHandlers(deps: ProjectWritingCalendarHandlerDeps): Handlers {
  return {
    'projects.files.wordCountSummary': (input) => {
      const project = deps.getProject(text(input.projectId, 'projectId', 200));
      const access = deps.resolveCallerAccess(input, project.id);
      return getProjectWordCountSummary(deps.store, project, {
        relDir: optionalText(input.relDir, 'relDir', 600),
        excludedSubdirs: access.excludedSubdirs,
        dataRoot: deps.dataRoot,
        nowMs: deps.nowFn(),
      });
    },

    'projects.files.listTimeline': (input) => {
      const project = deps.getProject(text(input.projectId, 'projectId', 200));
      const access = deps.resolveCallerAccess(input, project.id);
      return listProjectTimeline(deps.store, project, {
        relDir: optionalText(input.relDir, 'relDir', 600),
        dateField: optionalText(input.dateField, 'dateField', 64),
        dateFrom: optionalText(input.dateFrom, 'dateFrom', 32),
        dateTo: optionalText(input.dateTo, 'dateTo', 32),
        limit: typeof input.limit === 'number' && Number.isFinite(input.limit) ? Math.floor(input.limit) : undefined,
        excludedSubdirs: access.excludedSubdirs,
        dataRoot: deps.dataRoot,
        nowMs: deps.nowFn(),
      });
    },

    'projects.files.compileExport': async (input) => {
      const project = deps.getProject(text(input.projectId, 'projectId', 200));
      const access = deps.resolveCallerAccess(input, project.id);
      const rawFormat = optionalText(input.format, 'format', 16) ?? 'md';
      if (!VALID_COMPILE_FORMATS.has(rawFormat as ProjectCompileExportFormat)) {
        throw new HostError('INVALID_FIELD', { field: 'format', reason: 'Expected md, html, pdf, docx, or epub.' });
      }
      const format = rawFormat as ProjectCompileExportFormat;
      const outputRelPath = optionalText(input.outputRelPath, 'outputRelPath', 600);
      if (outputRelPath && !access.canWrite) {
        throw new HostError('FORBIDDEN', {
          reason: 'Project collaborate permission is required to write outputRelPath.',
        });
      }
      const relPaths = Array.isArray(input.relPaths)
        ? input.relPaths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
        : undefined;

      const returnRawBytes = input._returnRawBytes === true && !outputRelPath;
      const compiled = await compileProjectDocuments({
        project,
        relDir: optionalText(input.relDir, 'relDir', 600),
        relPaths,
        format,
        title: optionalText(input.title, 'title', 200),
        includeToc: input.includeToc === true,
        pageBreakBetweenChapters: input.pageBreakBetweenChapters !== false,
        stripFrontmatter: input.stripFrontmatter !== false,
        includeNotes: input.includeNotes === true,
        outputRelPath,
        omitInlinePayload: returnRawBytes,
        onBeforeWrite: (writtenRelPath) => deps.markInternalWrite(project.id, writtenRelPath),
        excludedSubdirs: access.excludedSubdirs,
        isOwner: access.isOwner,
        renderHtmlToPdf:
          format === 'pdf'
            ? async ({ html, title }) => {
                const renderer = createElectronOffscreenRenderer();
                return renderer.renderHtmlToPdf({ html, title, pageSize: 'A4', printBackground: true });
              }
            : undefined,
      });

      if (compiled.result.outputRelPath) {
        await deps.indexer.indexFileNow(project, compiled.result.outputRelPath);
        deps.notify();
      }
      if (returnRawBytes) {
        return { ...compiled.result, _rawBytes: compiled.bytes };
      }
      return compiled.result;
    },
  };
}
