import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert } from 'react-native';
import { tMobile, type MobileLanguage } from '../../i18n';
import type { MobileProjectDetail } from './projectClient';
import {
  shareCompiledProjectExport,
  type MobileProjectCompileExportResult,
  type MobileProjectCompileFormat,
  type MobileProjectWordCountSummary,
} from './projectV6Client';

export function resolveDailyNoteTemplatePath(template: string, isoDate: string): string {
  const [yyyy = '', mm = '', dd = ''] = isoDate.split('-');
  return template
    .replaceAll('{{YYYY}}', yyyy)
    .replaceAll('{{YYYY-MM}}', `${yyyy}-${mm}`)
    .replaceAll('{{YYYY-MM-DD}}', isoDate)
    .replaceAll('{{date}}', isoDate)
    .replaceAll('{{MM}}', mm)
    .replaceAll('{{DD}}', dd)
    .replace(/^\/+/, '');
}

export function useProjectV6Features(params: {
  projectId?: string;
  relDir: string;
  dirVersionKey: unknown;
  detail: MobileProjectDetail | null;
  isOnline: boolean;
  supportsV6: boolean;
  supportsV10?: boolean;
  language: MobileLanguage;
  getProjectWordCountSummary: (p: { projectId: string; relDir?: string }) => Promise<MobileProjectWordCountSummary>;
  openOrCreateProjectJournal?: (p: { projectId: string; date?: string }) => Promise<{ relPath: string }>;
  compileProjectExport: (p: {
    projectId: string;
    relDir?: string;
    format: MobileProjectCompileFormat;
    includeToc?: boolean;
    pageBreakBetweenChapters?: boolean;
  }) => Promise<MobileProjectCompileExportResult>;
  createProjectEntry: (p: {
    projectId: string;
    parentRelDir?: string;
    name: string;
    kind: 'md';
    initialContent?: string;
    onExists?: 'error' | 'open_or_append';
  }) => Promise<{ relPath: string }>;
  refreshDir: () => Promise<void>;
  openFileRelPath: (relPath: string, createNotesIfMissing?: boolean) => Promise<unknown>;
}) {
  const {
    projectId,
    relDir,
    dirVersionKey,
    detail,
    isOnline,
    supportsV6,
    supportsV10,
    language,
    getProjectWordCountSummary,
    openOrCreateProjectJournal,
    compileProjectExport,
    createProjectEntry,
    refreshDir,
    openFileRelPath,
  } = params;

  const [wordCountSummary, setWordCountSummary] = useState<MobileProjectWordCountSummary | null>(null);
  const creatingDailyRef = useRef(false);

  useEffect(() => {
    if (!projectId || !isOnline || !supportsV6) {
      setWordCountSummary(null);
      return;
    }
    let cancelled = false;
    void getProjectWordCountSummary({ projectId, relDir })
      .then((res) => {
        if (!cancelled) setWordCountSummary(res);
      })
      .catch(() => {
        if (!cancelled) setWordCountSummary(null);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, relDir, isOnline, supportsV6, getProjectWordCountSummary, dirVersionKey]);

  const activeDirDefaultView = useMemo(() => {
    const schemas = detail?.manifest?.propertySchemas;
    if (!schemas || !relDir) return undefined;
    const clean = relDir.replace(/^\/+|\/+$/g, '');
    if (schemas[clean]?.defaultView) return schemas[clean]?.defaultView;
    for (const [k, s] of Object.entries(schemas)) {
      const ck = k.replace(/^\/+|\/+$/g, '');
      if (ck && s.defaultView && (clean === ck || clean.startsWith(`${ck}/`))) return s.defaultView;
    }
    return undefined;
  }, [detail?.manifest?.propertySchemas, relDir]);

  const handleCompileShare = useCallback(
    async (format: MobileProjectCompileFormat, targetRelDir?: string) => {
      if (!projectId) return;
      try {
        const res = await compileProjectExport({
          projectId,
          relDir: targetRelDir ?? relDir,
          format,
          includeToc: true,
          pageBreakBetweenChapters: true,
        });
        await shareCompiledProjectExport(res);
      } catch (err) {
        Alert.alert(
          tMobile(language, 'mobile.projects.compileFailed'),
          err instanceof Error ? err.message : String(err),
        );
      }
    },
    [projectId, relDir, compileProjectExport, language],
  );

  const handleCreateDailyForDate = useCallback(
    async (isoDate: string) => {
      const tpl = detail?.manifest?.dailyNote?.pathTemplate;
      if (!projectId || (!tpl && !supportsV10) || creatingDailyRef.current) return;
      creatingDailyRef.current = true;
      try {
        if (supportsV10 && openOrCreateProjectJournal) {
          const res = await openOrCreateProjectJournal({ projectId, date: isoDate });
          await refreshDir();
          void openFileRelPath(res.relPath, false);
          return;
        }
        if (!tpl) return;
        const targetRel = resolveDailyNoteTemplatePath(tpl, isoDate);
        const slash = targetRel.lastIndexOf('/');
        const res = await createProjectEntry({
          projectId,
          parentRelDir: slash > 0 ? targetRel.slice(0, slash) : '',
          name: slash >= 0 ? targetRel.slice(slash + 1) : targetRel,
          kind: 'md',
          initialContent: `---\ndate: ${isoDate}\n---\n\n# ${isoDate}\n\n`,
          onExists: 'open_or_append',
        });
        await refreshDir();
        void openFileRelPath(res.relPath, false);
      } catch (err) {
        Alert.alert(tMobile(language, 'mobile.projects.title'), err instanceof Error ? err.message : String(err));
      } finally {
        creatingDailyRef.current = false;
      }
    },
    [
      projectId,
      detail?.manifest?.dailyNote?.pathTemplate,
      supportsV10,
      openOrCreateProjectJournal,
      createProjectEntry,
      refreshDir,
      openFileRelPath,
      language,
    ],
  );

  return {
    wordCountSummary,
    activeDirDefaultView,
    handleCompileShare,
    handleCreateDailyForDate,
  };
}
