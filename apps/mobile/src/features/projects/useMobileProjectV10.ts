/**
 * Mobile `projects-v10` Daily Journal & Structured Quick-Action execution helper.
 * Keeps `apps/mobile/app/projects/[projectId]/index.tsx` focused and under the 1,200-line budget.
 */

import { Alert } from 'react-native';
import { mobileToast } from '../../components/toast';
import { tMobile, type MobileLanguage } from '../../i18n';
import type { MobileStructuredCaptureState } from './MobileProjectStructuredCaptureModal';
import type {
  MobileProjectCaptureFieldSpec,
  MobileProjectDetail,
  MobileProjectQuickAction,
  MobileProjectSummary,
} from './projectClient';

export function buildInitialMobileProjectDetail(
  rosterSummary: MobileProjectSummary | null,
): MobileProjectDetail | null {
  if (!rosterSummary) return null;
  const manifest =
    rosterSummary.inboxDir || rosterSummary.dailyNoteEnabled
      ? {
          schemaVersion: 1 as const,
          ...(rosterSummary.inboxDir ? { inboxDir: rosterSummary.inboxDir } : {}),
          ...(rosterSummary.dailyNoteEnabled ? { dailyNote: { enabled: true, pathTemplate: '' } } : {}),
        }
      : undefined;
  return {
    project: rosterSummary,
    folderLabel: rosterSummary.folderLabel,
    manifest,
    automations: [],
    remoteGrantMode: rosterSummary.remoteGrantMode,
  };
}
import { resolveQuickCaptureDailyNoteRelPath } from './quick-capture/quickCaptureActions';
import { resolveProjectQuickActionDispatch } from './useProjectQuickActions';
import { isMobileProjectDailyNoteEnabled } from './projectV10Client';

function formatLocalIsoDateMobile(now = new Date()): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

export function dispatchMobileProjectQuickAction(params: {
  action: MobileProjectQuickAction;
  projectId: string;
  detail: MobileProjectDetail | null;
  groupChats: ReadonlyArray<{ id: string; name: string }>;
  projectFlows: ReadonlyArray<{ id: string; name: string }>;
  isOnline: boolean;
  useWideSplit: boolean;
  language: MobileLanguage;
  activeEntity: { kind: 'bot' | 'group'; id: string } | null;
  setActiveEntity: (next: { kind: 'bot' | 'group'; id: string }) => void;
  setActiveSessionId: (next: string | undefined) => void;
  setPadShowSplitChat: (next: boolean) => void;
  setPhoneTab: (tab: 'chat' | 'files' | 'flows' | 'tasks') => void;
  setPadRailTab: (tab: 'files' | 'history' | 'flows' | 'tasks') => void;
  setCaptureSheet: (sheet: { title: string; targetDir: string; text: string } | null) => void;
  setStructuredCapture?: (state: MobileStructuredCaptureState | null) => void;
  createProjectEntry: (p: {
    projectId: string;
    parentRelDir?: string;
    name: string;
    kind: 'md';
    templateId?: string;
    onExists?: 'error' | 'open_or_append';
  }) => Promise<{ relPath: string }>;
  refreshDir: () => Promise<void>;
  openFileRelPath: (relPath: string, createNotesIfMissing?: boolean) => Promise<unknown>;
  handleRunProjectFlow: (flowId: string) => Promise<void>;
  onPrefillDraft: (prompt: string) => void;
}): void {
  const boundGroupChats = params.groupChats
    .filter((g) => params.detail?.project.groupChatIds?.includes(g.id))
    .map((g) => ({ id: g.id, name: g.name }));
  const dispatch = resolveProjectQuickActionDispatch({
    action: params.action,
    inboxDir: params.detail?.manifest?.inboxDir,
    leadBotId: params.detail?.project.leadBotId,
    boundGroupChats,
    boundFlows: params.projectFlows.map((f) => ({ id: f.id, name: f.name })),
  });
  if (dispatch.type === 'open_capture') {
    void runMobileQuickActionCapture({
      projectId: params.projectId,
      detail: params.detail,
      dispatch,
      language: params.language,
      createProjectEntry: params.createProjectEntry,
      refreshDir: params.refreshDir,
      openFileRelPath: params.openFileRelPath,
      onOpenSimpleCapture: params.setCaptureSheet,
      onOpenStructuredCapture: params.setStructuredCapture,
      onAfterOpenFile: () => {
        if (!params.useWideSplit) params.setPhoneTab('files');
      },
    });
    return;
  }
  if (dispatch.type === 'open_tasks') {
    if (params.useWideSplit) params.setPadRailTab('tasks');
    else params.setPhoneTab('tasks');
    return;
  }
  if (dispatch.type === 'open_flows') {
    if (dispatch.flowId && params.isOnline) {
      void params.handleRunProjectFlow(dispatch.flowId);
      return;
    }
    if (params.useWideSplit) params.setPadRailTab('flows');
    else params.setPhoneTab('flows');
    return;
  }
  if (dispatch.targetEntity) {
    const switchingEntity =
      params.activeEntity?.kind !== dispatch.targetEntity.kind || params.activeEntity?.id !== dispatch.targetEntity.id;
    if (switchingEntity) {
      params.setActiveEntity(dispatch.targetEntity);
      params.setActiveSessionId(undefined);
    }
  }
  if (params.useWideSplit) params.setPadShowSplitChat(true);
  else params.setPhoneTab('chat');
  setTimeout(() => params.onPrefillDraft(dispatch.prompt), 40);
}

export function buildMobileProjectTabOptions(language: MobileLanguage, pendingConsentCount: number) {
  return {
    phoneTabOptions: [
      { value: 'chat' as const, label: tMobile(language, 'mobile.projects.tabChat') },
      { value: 'files' as const, label: tMobile(language, 'mobile.projects.tabFiles') },
      { value: 'flows' as const, label: tMobile(language, 'mobile.projects.tabFlows') },
      { value: 'tasks' as const, label: tMobile(language, 'mobile.projects.tabTasks'), dot: pendingConsentCount > 0 },
    ],
    padRailOptions: [
      { value: 'files' as const, label: tMobile(language, 'mobile.projects.railFiles') },
      { value: 'history' as const, label: tMobile(language, 'mobile.projects.railConversations') },
      { value: 'flows' as const, label: tMobile(language, 'mobile.projects.tabFlows') },
      { value: 'tasks' as const, label: tMobile(language, 'mobile.projects.tabTasks'), dot: pendingConsentCount > 0 },
    ],
  };
}

export function isMobileProjectJournalVisible(
  detail: MobileProjectDetail | null,
  rosterDailyEnabled?: boolean,
): boolean {
  if (detail) return isMobileProjectDailyNoteEnabled(detail.manifest?.dailyNote);
  return Boolean(rosterDailyEnabled);
}

export async function runMobileOpenTodayJournal(params: {
  projectId: string;
  detail: MobileProjectDetail | null;
  supportsV10: boolean;
  language: MobileLanguage;
  openOrCreateProjectJournal: (p: { projectId: string; date?: string }) => Promise<{ relPath: string }>;
  createProjectEntry: (p: {
    projectId: string;
    parentRelDir?: string;
    name: string;
    kind: 'md';
    templateId?: string;
    initialContent?: string;
    onExists?: 'error' | 'open_or_append';
  }) => Promise<{ relPath: string }>;
  refreshDir: () => Promise<void>;
  openFileRelPath: (relPath: string, createNotesIfMissing?: boolean) => Promise<unknown>;
  onAfterOpen?: () => void;
}): Promise<void> {
  try {
    if (params.supportsV10) {
      const res = await params.openOrCreateProjectJournal({ projectId: params.projectId });
      await params.refreshDir();
      params.onAfterOpen?.();
      await params.openFileRelPath(res.relPath, false);
      return;
    }
    const dailyTpl = params.detail?.manifest?.documentTemplates?.find(
      (t) => t.id === 'daily-journal' || (t.onExists === 'open_or_append' && !t.fileNameTemplate.includes('{{title}}')),
    );
    if (dailyTpl) {
      const res = await params.createProjectEntry({
        projectId: params.projectId,
        parentRelDir: dailyTpl.defaultDir ?? '',
        name: '',
        kind: 'md',
        templateId: dailyTpl.id,
        onExists: 'open_or_append',
      });
      await params.refreshDir();
      params.onAfterOpen?.();
      await params.openFileRelPath(res.relPath, false);
      return;
    }
    const now = new Date();
    const rel = resolveQuickCaptureDailyNoteRelPath(now, params.detail?.manifest?.dailyNote?.pathTemplate);
    const slash = rel.lastIndexOf('/');
    const todayIso = formatLocalIsoDateMobile(now);
    const res = await params.createProjectEntry({
      projectId: params.projectId,
      parentRelDir: slash > 0 ? rel.slice(0, slash) : '',
      name: slash >= 0 ? rel.slice(slash + 1) : rel,
      kind: 'md',
      initialContent: `---\ndate: ${todayIso}\ntags:\n  - journal\n---\n\n# ${todayIso}\n\n`,
      onExists: 'open_or_append',
    });
    await params.refreshDir();
    params.onAfterOpen?.();
    await params.openFileRelPath(res.relPath, false);
  } catch (err) {
    Alert.alert(tMobile(params.language, 'mobile.projects.title'), err instanceof Error ? err.message : String(err));
  }
}

export async function runMobileQuickActionCapture(params: {
  projectId: string;
  detail: MobileProjectDetail | null;
  dispatch: {
    title: string;
    targetDir: string;
    templateId?: string;
    captureMode?: 'new_file' | 'append_daily';
    targetPathTemplate?: string;
    fields?: MobileProjectCaptureFieldSpec[];
  };
  language: MobileLanguage;
  createProjectEntry: (p: {
    projectId: string;
    parentRelDir?: string;
    name: string;
    kind: 'md';
    templateId?: string;
    onExists?: 'error' | 'open_or_append';
  }) => Promise<{ relPath: string }>;
  refreshDir: () => Promise<void>;
  openFileRelPath: (relPath: string, createNotesIfMissing?: boolean) => Promise<unknown>;
  onOpenSimpleCapture: (sheet: { title: string; targetDir: string; text: string }) => void;
  onOpenStructuredCapture?: (state: MobileStructuredCaptureState) => void;
  onAfterOpenFile?: () => void;
}): Promise<void> {
  const { dispatch, detail } = params;
  // 1-tap open_or_append template (e.g. Today's journal) with no user fields required
  if (dispatch.templateId && (!dispatch.fields || dispatch.fields.length === 0)) {
    const tpl = detail?.manifest?.documentTemplates?.find((item) => item.id === dispatch.templateId);
    if (tpl && tpl.onExists === 'open_or_append' && !tpl.fileNameTemplate.includes('{{title}}')) {
      try {
        const res = await params.createProjectEntry({
          projectId: params.projectId,
          parentRelDir: dispatch.targetDir || tpl.defaultDir || '',
          name: '',
          kind: 'md',
          templateId: dispatch.templateId,
          onExists: 'open_or_append',
        });
        await params.refreshDir();
        params.onAfterOpenFile?.();
        await params.openFileRelPath(res.relPath, false);
      } catch (err) {
        mobileToast.error(err instanceof Error ? err.message : String(err));
      }
      return;
    }
  }
  if (
    params.onOpenStructuredCapture &&
    ((dispatch.fields && dispatch.fields.length > 0) || dispatch.captureMode === 'append_daily')
  ) {
    const effectiveFields: MobileProjectCaptureFieldSpec[] =
      dispatch.fields && dispatch.fields.length > 0
        ? dispatch.fields
        : [{ key: 'note', label: dispatch.title, type: 'textarea', required: true, placement: 'body' }];
    params.onOpenStructuredCapture({
      title: dispatch.title,
      targetDir: dispatch.targetDir,
      captureMode: dispatch.captureMode,
      targetPathTemplate: dispatch.targetPathTemplate,
      fields: effectiveFields,
    });
    return;
  }
  params.onOpenSimpleCapture({ title: dispatch.title, targetDir: dispatch.targetDir, text: '' });
}
