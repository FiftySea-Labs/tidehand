import { ProjectDraftContext, type ProjectChatDraft } from '../../shared/composer/project-chat-draft';
import type { ProjectChatVisit } from './project-chat-visit';
import { ProjectCaptureDialog, type ProjectCaptureState } from './ProjectCaptureDialog';
import { useRemoteContext } from '../../app/remote-context';
import {
  projectTopicKey,
  projectTopicLabels,
  projectTopicSuggestion,
  type StructuredContextRef,
} from '@tidehand/composer-kit';
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js';
import type { ProjectQuickAction } from '../../../shared/projects';
import { resolveScenarioPackLabel } from '../../../shared/scenario-packs';
import { createHostQuery, invoke } from '../../app/host';
import { go } from '../../app/navigation';
import { matchesAppShortcut } from '../../app/shortcuts';
import { usePreferences } from '../../i18n/preferences';
import { AnchoredMenuPortal } from '../../ui/AnchoredMenuPortal';
import { Icon } from '../../ui/icons';
import { StreamingIndicator } from '../../ui/StreamingIndicator';
import { createKeyedEffect } from '../../ui/reactivity';
import { toast } from '../../ui/toast';
import { Avatar } from '../bots/Avatar';
import { EmbeddedBotChatPane } from '../bots/EmbeddedBotChatPane';
import { isWorkspaceMentionDrag, readWorkspaceMentionFromDrop } from '../bots/files/file-format';
import type { Bot } from '../bots/live-types';
import { EmbeddedGroupChatPane } from '../groups/EmbeddedGroupChatPane';
import { GroupAvatar } from '../groups/GroupAvatar';
import type { GroupChat } from '../groups/live-types';
import type {
  ProjectActiveEntity,
  ProjectActiveSelection,
  ProjectChatMode,
  ProjectConversationSummary,
  ProjectDetailResponse,
  ProjectRecord,
  ProjectTopTab,
} from './live-types';
import { ProjectStudioLanding } from './ProjectStudioLanding';
import { expandLocalDateTemplate, formatLocalTimeHm, formatLocalYmd } from './project-date-utils';
import { isProjectSessionEmptyForCreation, resolveDefaultProjectSessionId } from './project-conversations';

const SAFE_FM_KEY_RE = /^[a-zA-Z0-9_-]{1,64}$/;

export function ProjectChatPane(props: {
  project: ProjectRecord;
  detail?: ProjectDetailResponse;
  bots: readonly Bot[];
  groupChats: readonly GroupChat[];
  activeEntity: ProjectActiveEntity;
  onChangeEntity: (entity: ProjectActiveEntity) => void;
  activeSessionId?: string;
  onChangeSession: (sessionId: string | undefined) => void;
  onCreateFreshSession: () => Promise<string | undefined>;
  hasSecondary?: boolean;
  selection: ProjectActiveSelection | undefined;
  actions?: readonly ProjectQuickAction[];
  inboxDir?: string;
  visit: ProjectChatVisit;
  suspended: boolean;
  onOpenTab?: (tab: ProjectTopTab) => void;
  onSelectEntry?: (sel: ProjectActiveSelection) => void;
  onOpenSettings?: () => void;
  onFilesMutated?: () => void;
  onOpenLocalPath?: (path: string, senderBotId?: string) => Promise<boolean> | boolean;
  onOpenPdfCitation?: (cite: { fileName?: string; page: number; endPage?: number }) => void;
  chatMode: ProjectChatMode;
  onChangeChatMode: (mode: ProjectChatMode) => void;
  splitWidth?: number;
}) {
  const { t, language, formatError } = usePreferences();
  const [switcherOpen, setSwitcherOpen] = createSignal(false);
  const [switcherQuery, setSwitcherQuery] = createSignal('');
  const remote = useRemoteContext();
  const [creatingDocument, setCreatingDocument] = createSignal(false);
  let submittingTemplate = false;
  let disposed = false;
  const [captureDialog, setCaptureDialog] = createSignal<ProjectCaptureState>();
  const canEditProjectFiles = createMemo(() => {
    const mode = props.detail?.remoteGrantMode ?? props.project.remoteGrantMode;
    return mode !== 'view_only' && mode !== 'none';
  });
  const visibleActions = createMemo(() => {
    const raw = props.actions ?? [];
    if (canEditProjectFiles()) return raw;
    return raw.filter(
      (qa) =>
        qa.kind !== 'capture_modal' &&
        !(qa.kind === 'a2ui_form' && ((qa.fields && qa.fields.length > 0) || Boolean(qa.templateId))),
    );
  });
  const [composing, setComposing] = createSignal(false);
  const [rolledOverHint, setRolledOverHint] = createSignal<{ sessionId: string; fromSessionId: string }>();
  const [floatOffset, setFloatOffset] = createSignal({ x: 0, y: 0 });
  const [draggingFloat, setDraggingFloat] = createSignal(false);
  const [dropActive, setDropActive] = createSignal(false);
  const [receiver, setReceiver] = createSignal<{
    draft: ProjectChatDraft;
    insert?: (value: string) => void;
    send?: (value: string, source: string) => void;
  }>();
  function register(
    target: ProjectChatDraft,
    handlers: { insert?: (value: string) => void; send?: (value: string, source: string) => void },
  ) {
    setReceiver((prev) => ({ ...(prev?.draft === target ? prev : { draft: target }), ...handlers }));
  }
  let emptyStateChecker: (() => boolean) | undefined;
  let stopDragListeners: (() => void) | undefined;

  const onProjectNewConvKeyDown = (event: KeyboardEvent) => {
    if (
      document.body.dataset.shortcutRecording !== 'true' &&
      !props.suspended &&
      props.chatMode !== 'minimized' &&
      matchesAppShortcut(event, 'newConversation') &&
      !document.querySelector('dialog[open]')
    ) {
      event.preventDefault();
      void createFreshSession();
    }
  };
  document.addEventListener('keydown', onProjectNewConvKeyDown);
  onCleanup(() => {
    disposed = true;
    stopDragListeners?.();
    document.removeEventListener('keydown', onProjectNewConvKeyDown);
  });

  createKeyedEffect(
    () => props.visit.scope,
    () => {
      setCaptureDialog(undefined);
      setComposing(false);
    },
  );

  let switcherBtnRef: HTMLButtonElement | undefined;
  const botsById = createMemo(() => new Map(props.bots.map((b) => [b.id, b])));
  const leadBot = createMemo(() => props.bots.find((b) => b.id === props.project.leadBotId));
  const boundBots = createMemo(() => {
    const ids = new Set([props.project.leadBotId, ...(props.project.memberBotIds ?? [])]);
    return props.bots.filter((b) => ids.has(b.id) && !b.archived);
  });
  const boundGroups = createMemo(() =>
    props.groupChats.filter((g) => props.project.groupChatIds?.includes(g.id) && !g.archived),
  );

  const currentBot = createMemo(() =>
    props.activeEntity.kind === 'bot' ? props.bots.find((b) => b.id === props.activeEntity.id) : undefined,
  );
  const currentGroup = createMemo(() =>
    props.activeEntity.kind === 'group' ? props.groupChats.find((g) => g.id === props.activeEntity.id) : undefined,
  );
  const currentName = () => currentBot()?.name ?? currentGroup()?.name ?? props.project.name;

  const projectConversations = createHostQuery<{ conversations: ProjectConversationSummary[] }>(
    'projects.conversations.list',
    () => ({ projectId: props.project.id, entityId: props.activeEntity.id, includeArchived: true, limit: 200 }),
    true,
    { partition: () => props.visit.scope },
  );

  const effectiveSessionId = createMemo(
    () =>
      props.activeSessionId ??
      props.visit.defaultSession(
        props.activeEntity,
        resolveDefaultProjectSessionId(projectConversations.data()?.conversations ?? [], props.activeEntity),
      ),
  );

  // Pin the initial selection after restore. Refreshes must not navigate away from a draft.
  createEffect(
    () => ({
      selected: props.activeSessionId,
      sid: effectiveSessionId(),
      entity: props.activeEntity,
      visit: props.visit,
      blocked: props.suspended || !!props.visit.pending(),
    }),
    ({ selected, sid, entity, visit, blocked }) => {
      if (!sid || blocked) return;
      if (!selected) props.onChangeSession(sid);
      else visit.finishSelecting(entity, selected);
    },
  );

  const draft = createMemo(() => props.visit.draft(props.activeEntity, effectiveSessionId()));
  const attachedRefs = () => draft().files[0]();
  const setAttachedRefs = (
    value:
      | ReturnType<typeof attachedRefs>
      | ((prev: ReturnType<typeof attachedRefs>) => ReturnType<typeof attachedRefs>),
  ) => draft().files[1](value);
  function insertPrompt(prompt: string, groupId?: string) {
    props.visit.request({
      entity: groupId ? { kind: 'group', id: groupId } : props.activeEntity,
      sessionId: groupId ? undefined : props.activeSessionId,
      source: props.selection?.relPath,
      prompt,
    });
  }
  // Consume before invoking the editor. Neither a refresh nor a new pane may replay a request.
  createEffect(
    () => ({
      action: props.visit.pending(),
      target: draft(),
      dest: receiver(),
      entity: props.activeEntity,
      file: props.selection?.relPath,
      sid: props.activeSessionId,
      visible: !props.suspended && props.chatMode !== 'minimized',
      ready: !!props.activeSessionId || !!projectConversations.data(),
      failed: projectConversations.error(),
    }),
    ({ action, target, dest, entity, file, sid, visible, ready, failed }) => {
      if (
        !action ||
        !visible ||
        action.source !== file ||
        action.entity.kind !== entity.kind ||
        action.entity.id !== entity.id ||
        action.sessionId !== sid
      )
        return;
      if (failed && !ready) {
        if (props.visit.consume(action)) toast.error(formatError(failed).message);
        return;
      }
      if (!ready || (action.prompt && (dest?.draft !== target || !(action.sendImmediately ? dest.send : dest.insert))))
        return;
      if (!props.visit.consume(action)) return;
      if (action.sendImmediately) {
        if (action.prompt && file) dest?.send?.(action.prompt, file);
        return;
      }
      if (action.entries?.length) {
        target.files[1]((prev) => {
          const refs = new Map(prev.map((item) => [item.relPath, item]));
          for (const { kind, relPath } of action.entries ?? [])
            refs.set(relPath, { kind, relPath, label: relPath.split('/').pop() || relPath });
          return [...refs.values()];
        });
      }
      if (action.prompt) dest?.insert?.(action.prompt);
    },
  );

  const currentConvMeta = createMemo(() =>
    projectConversations.data()?.conversations?.find((c) => c.sessionId === effectiveSessionId()),
  );

  createEffect(
    () => props.chatMode,
    (mode) => {
      if (mode === 'minimized') setComposing(false);
    },
  );

  const minimizedState = () =>
    !remote.isRemote() || remote.activeHost()?.connectionState?.kind === 'online'
      ? currentConvMeta()?.runtimeSummary?.state
      : undefined;
  const isMinimizedStreaming = () => minimizedState() === 'running';

  const rolloverFromSessionId = createMemo(() => {
    const sid = effectiveSessionId();
    if (!sid) return undefined;
    const hint = rolledOverHint();
    if (hint && hint.sessionId === sid) return hint.fromSessionId;
    return currentConvMeta()?.rolloverFromSessionId;
  });

  const showRolloverNotice = createMemo(() => Boolean(rolloverFromSessionId() || currentConvMeta()?.hasHandoffSummary));
  const isEmptyStudio = createMemo(
    () =>
      !props.selection &&
      props.chatMode === 'full' &&
      !showRolloverNotice() &&
      (!effectiveSessionId() || (currentConvMeta()?.messageCount ?? 0) === 0),
  );

  const resolveGroupMembers = (gc: GroupChat) =>
    gc.memberBotIds.map((id) => botsById().get(id)).filter((b): b is Bot => Boolean(b));

  const activeFocusRelPath = () => {
    const sel = props.selection;
    if (sel?.kind !== 'file') return undefined;
    if (draft().dismissedFile[0]() === sel.relPath) return undefined;
    return sel.relPath;
  };

  const extraContextRefs = (): StructuredContextRef[] => {
    const map = new Map<string, StructuredContextRef>();
    const focus = activeFocusRelPath();
    if (focus) {
      map.set(focus, { kind: 'file', id: focus, label: focus.split('/').pop() ?? focus });
    }
    for (const ref of attachedRefs()) {
      map.set(ref.relPath, { kind: ref.kind, id: ref.relPath, label: ref.label });
    }
    return [...map.values()];
  };

  async function createFreshSession(): Promise<string | undefined> {
    const currentId = effectiveSessionId();
    const meta = currentConvMeta();
    const isEmpty = emptyStateChecker
      ? emptyStateChecker()
      : !currentId || (meta !== undefined && isProjectSessionEmptyForCreation(meta));
    if (isEmpty) {
      toast.info(t('common.session.alreadyEmptyHint'), { id: 'empty-session-guard' });
      return undefined;
    }
    return props.onCreateFreshSession();
  }

  function handleSessionResolved(
    sessionId: string,
    meta?: { rolledOverFromSessionId?: string; rolloverReason?: 'daily_idle' | 'context_threshold' },
  ) {
    if (meta?.rolledOverFromSessionId) {
      setRolledOverHint({ sessionId, fromSessionId: meta.rolledOverFromSessionId });
    }
    if (sessionId !== props.activeSessionId) {
      props.onChangeSession(sessionId);
    }
    projectConversations.refresh();
  }

  function triggerQuickAction(qa: ProjectQuickAction) {
    if (qa.kind === 'prompt_bot' && qa.promptTemplate) {
      insertPrompt(qa.promptTemplate);
      return;
    }
    if (qa.kind === 'dispatch_group') {
      const boundGroup =
        props.groupChats.find((g) => qa.groupKey && g.id === qa.groupKey) ??
        props.groupChats.find((g) => props.project.groupChatIds.includes(g.id));
      if (boundGroup) {
        props.onChangeEntity({ kind: 'group', id: boundGroup.id });
        props.onChangeSession(undefined);
      }
      if (qa.promptTemplate) {
        insertPrompt(qa.promptTemplate, boundGroup?.id);
      }
      return;
    }
    if (qa.kind === 'a2ui_form' && (!qa.fields || qa.fields.length === 0)) {
      if (qa.promptTemplate) {
        insertPrompt(qa.promptTemplate);
      }
      return;
    }
    if (qa.kind === 'capture_modal' || qa.kind === 'a2ui_form') {
      if (!canEditProjectFiles()) return;
      if (qa.templateId && (!qa.fields || qa.fields.length === 0)) {
        const tpl = props.detail?.manifest?.documentTemplates?.find((item) => item.id === qa.templateId);
        // 1-click daily note open/create when template has open_or_append and no title input is required.
        if (tpl && tpl.onExists === 'open_or_append' && !tpl.fileNameTemplate.includes('{{title}}')) {
          void invoke<{ relPath: string }>('projects.files.createEntry', {
            projectId: props.project.id,
            parentRelDir: qa.targetDir ?? tpl.defaultDir ?? '',
            name: '',
            kind: 'md',
            templateId: qa.templateId,
            onExists: 'open_or_append',
          })
            .then((res) => {
              props.onFilesMutated?.();
              props.onSelectEntry?.({ kind: 'file', relPath: res.relPath });
            })
            .catch((err) => {
              toast.error(err instanceof Error ? err.message : String(err));
            });
          return;
        }
      }
      const today = formatLocalYmd();
      const initValues: Record<string, string> = {};
      for (const f of qa.fields ?? []) {
        if (f.defaultValue !== undefined) {
          initValues[f.key] = Array.isArray(f.defaultValue) ? f.defaultValue.join(', ') : String(f.defaultValue);
        } else if (f.type === 'date') {
          initValues[f.key] = today;
        } else {
          initValues[f.key] = '';
        }
      }
      setCaptureDialog({
        title: resolveScenarioPackLabel(language(), qa.labelKey, qa.label),
        targetDir:
          qa.targetDir ??
          props.detail?.manifest?.documentTemplates?.find((template) => template.id === qa.templateId)?.defaultDir ??
          props.inboxDir ??
          '',
        text: '',
        ...(qa.templateId ? { templateId: qa.templateId } : {}),
        ...(qa.captureMode ? { captureMode: qa.captureMode } : {}),
        ...(qa.targetPathTemplate ? { targetPathTemplate: qa.targetPathTemplate } : {}),
        ...(qa.fields && qa.fields.length > 0 ? { fields: qa.fields } : {}),
        fieldValues: initValues,
      });
      return;
    }
    if (qa.kind === 'run_flow') {
      props.onOpenTab?.('flows');
      return;
    }
    if (qa.kind === 'run_automation') {
      props.onOpenTab?.('schedules');
    }
  }

  async function submitCaptureDialog(e: Event) {
    e.preventDefault();
    const dlg = captureDialog();
    if (!dlg) return;

    if (dlg.templateId && (!dlg.fields || dlg.fields.length === 0)) {
      const title = dlg.text.trim();
      if (!title || submittingTemplate || !canEditProjectFiles() || (dlg.duplicate && dlg.body?.trim())) return;
      if (
        remote.isRemote() &&
        !remote.activeHost()?.capabilities?.includes('project-template-body-v1') &&
        dlg.body?.trim()
      ) {
        toast.info(t('desktop.projects.templateRemoteTitle'));
        return;
      }
      submittingTemplate = true;
      setCreatingDocument(true);
      const projectId = props.project.id;
      const active = () =>
        !disposed && props.project.id === projectId && captureDialog() === dlg && canEditProjectFiles();
      try {
        const res = await invoke<{ relPath: string; existed?: boolean }>('projects.files.createEntry', {
          projectId,
          parentRelDir: dlg.targetDir,
          name: title,
          ...(dlg.body?.trim() ? { templateBody: dlg.body } : {}),
          kind: 'md',
          templateId: dlg.templateId,
        });
        if (!active()) return;
        if (res.existed && dlg.body?.trim()) {
          setCaptureDialog({ ...dlg, duplicate: true, existingPath: res.relPath });
          return;
        }
        setCaptureDialog(undefined);
        if (!res.existed) {
          props.onFilesMutated?.();
          toast.success(t('desktop.projects.saved'));
        }
        props.onSelectEntry?.({ kind: 'file', relPath: res.relPath });
      } catch (err) {
        if (!active()) return;
        if (err instanceof Error && err.message === 'FILE_ALREADY_EXISTS') {
          const path = (err as { details?: { relPath?: string } }).details?.relPath;
          setCaptureDialog({ ...dlg, duplicate: true, existingPath: typeof path === 'string' ? path : undefined });
        } else toast.error(err instanceof Error ? err.message : String(err));
      } finally {
        submittingTemplate = false;
        setCreatingDocument(false);
      }
      return;
    }

    if (dlg.fields && dlg.fields.length > 0) {
      const missingReq = dlg.fields.find((f) => f.required && !(dlg.fieldValues[f.key] ?? '').trim());
      if (missingReq) return;
      setCaptureDialog(undefined);
      const now = new Date();
      const todayLocal = formatLocalYmd(now);
      const timeHm = formatLocalTimeHm(now);
      const stamp = `${todayLocal}-${timeHm.replace(':', '-')}`;

      if (dlg.captureMode === 'append_daily') {
        const metaParts: string[] = [];
        const bodyLines: string[] = [];
        for (const f of dlg.fields) {
          const raw = (dlg.fieldValues[f.key] ?? '').trim();
          if (!raw) continue;
          if (f.placement === 'body') {
            bodyLines.push(raw);
          } else {
            metaParts.push(`${f.label}: ${raw}`);
          }
        }
        const summaryLine = [
          `- **${timeHm}**`,
          ...(metaParts.length > 0 ? [metaParts.join(' · ')] : []),
          ...(bodyLines.length > 0 ? [bodyLines.join('\n  ')] : []),
        ].join(' — ');
        const pathTpl =
          dlg.targetPathTemplate ??
          props.detail?.manifest?.dailyNote?.pathTemplate ??
          `${dlg.targetDir ? `${dlg.targetDir}/` : ''}${todayLocal}.md`;
        try {
          let targetRelPath: string | undefined;
          try {
            const appended = await invoke<{ relPath: string }>('projects.files.append', {
              projectId: props.project.id,
              relPath: pathTpl,
              content: summaryLine,
              createIfMissing: true,
              clientMutationId: `capture-${now.getTime()}-${Math.random().toString(36).slice(2, 8)}`,
            });
            targetRelPath = appended.relPath;
          } catch (appendErr) {
            // Fallback when host does not yet expose `projects.files.append`: open_or_append + expectedSha256 write.
            const errMsg = appendErr instanceof Error ? appendErr.message : String(appendErr);
            if (!/ACTION_UNAVAILABLE|METHOD_NOT_FOUND|ACTION_NOT_ALLOWED|UNKNOWN_ACTION|NOT_FOUND/i.test(errMsg)) {
              throw appendErr;
            }
            const resolvedRel = expandLocalDateTemplate(pathTpl, now);
            const dailyTpl = props.detail?.manifest?.documentTemplates?.find(
              (item) => item.onExists === 'open_or_append' && !item.fileNameTemplate.includes('{{title}}'),
            );
            if (dailyTpl) {
              const ensured = await invoke<{ relPath: string }>('projects.files.createEntry', {
                projectId: props.project.id,
                parentRelDir: dailyTpl.defaultDir ?? '',
                name: '',
                kind: 'md',
                templateId: dailyTpl.id,
                onExists: 'open_or_append',
              });
              targetRelPath = ensured.relPath;
            } else {
              const lastSlash = resolvedRel.lastIndexOf('/');
              const parentDir = lastSlash > 0 ? resolvedRel.slice(0, lastSlash) : '';
              const fileName = lastSlash > 0 ? resolvedRel.slice(lastSlash + 1) : resolvedRel;
              try {
                const created = await invoke<{ relPath: string }>('projects.files.createEntry', {
                  projectId: props.project.id,
                  parentRelDir: parentDir,
                  name: fileName,
                  kind: 'md',
                  initialContent: `# ${todayLocal}\n\n${summaryLine}\n`,
                });
                targetRelPath = created.relPath;
                props.onFilesMutated?.();
                props.onSelectEntry?.({ kind: 'file', relPath: targetRelPath });
                toast.success(t('desktop.projects.saved'));
                return;
              } catch (createErr) {
                if (!/FILE_ALREADY_EXISTS/i.test(createErr instanceof Error ? createErr.message : String(createErr))) {
                  throw createErr;
                }
                targetRelPath = resolvedRel;
              }
            }
            for (let attempt = 0; attempt < 2; attempt += 1) {
              const loaded = await invoke<{ content?: string; sha256?: string }>('projects.files.read', {
                projectId: props.project.id,
                relPath: targetRelPath,
              });
              const cur = loaded.content ?? '';
              const sep = cur.length === 0 ? '' : cur.endsWith('\n') ? '\n' : '\n\n';
              try {
                await invoke('projects.files.write', {
                  projectId: props.project.id,
                  relPath: targetRelPath,
                  content: `${cur}${sep}${summaryLine}\n`,
                  expectedSha256: loaded.sha256,
                });
                break;
              } catch (writeErr) {
                if (
                  attempt === 1 ||
                  !/FILE_CONFLICT/i.test(writeErr instanceof Error ? writeErr.message : String(writeErr))
                ) {
                  throw writeErr;
                }
              }
            }
          }
          if (targetRelPath) {
            props.onFilesMutated?.();
            props.onSelectEntry?.({ kind: 'file', relPath: targetRelPath });
          }
          toast.success(t('desktop.projects.saved'));
        } catch (err) {
          toast.error(err instanceof Error ? err.message : String(err));
        }
        return;
      }

      const fmLines: string[] = [];
      const bodyParts: string[] = [];
      let titleVal = '';
      for (const f of dlg.fields) {
        const raw = (dlg.fieldValues[f.key] ?? '').trim();
        if (!raw) continue;
        if (f.key === 'title') titleVal = raw;
        if (f.placement === 'body') {
          bodyParts.push(`## ${f.label}\n\n${raw}`);
        } else if (!SAFE_FM_KEY_RE.test(f.key)) {
          bodyParts.push(`- **${f.label}**: ${raw}`);
        } else if (f.type === 'number' && Number.isFinite(Number(raw))) {
          fmLines.push(`${f.key}: ${Number(raw)}`);
        } else if (f.type === 'tags') {
          const items = raw
            .split(/[,，]/)
            .map((s) => s.trim())
            .filter(Boolean);
          fmLines.push(`${f.key}: [${items.map((x) => JSON.stringify(x)).join(', ')}]`);
        } else {
          fmLines.push(`${f.key}: ${JSON.stringify(raw)}`);
        }
      }
      const header = titleVal || `${dlg.title} ${stamp}`;
      const content = [
        ...(fmLines.length > 0 ? ['---', ...fmLines, '---', ''] : []),
        `# ${header}`,
        '',
        ...bodyParts,
        '',
      ].join('\n');
      const slug = titleVal
        .replace(/[/\\:*?"<>|]+/g, '-')
        .replace(/\s+/g, '-')
        .slice(0, 48);
      const fileName = slug ? `${slug}-${todayLocal}.md` : `capture-${stamp}.md`;
      try {
        const res = await invoke<{ relPath: string }>('projects.files.createEntry', {
          projectId: props.project.id,
          parentRelDir: dlg.targetDir,
          name: fileName,
          kind: 'md',
          initialContent: content,
        });
        props.onFilesMutated?.();
        props.onSelectEntry?.({ kind: 'file', relPath: res.relPath });
        toast.success(t('desktop.projects.saved'));
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      }
      return;
    }

    const text = dlg.text.trim();
    if (!text) return;
    setCaptureDialog(undefined);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 16);
    try {
      await invoke('projects.files.createEntry', {
        projectId: props.project.id,
        parentRelDir: dlg.targetDir,
        name: `capture-${stamp}.md`,
        kind: 'md',
        initialContent: `# Capture ${stamp}\n\n${text}\n`,
      });
      props.onFilesMutated?.();
      toast.success(t('desktop.projects.saved'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  function startFloatingDrag(e: PointerEvent) {
    if (props.chatMode !== 'floating' || e.button !== 0) return;
    if ((e.target as HTMLElement).closest('button')) return;
    stopDragListeners?.();
    setDraggingFloat(true);
    const startX = e.clientX;
    const startY = e.clientY;
    const base = floatOffset();
    const maxLeft = -Math.max(0, window.innerWidth - 468);
    const maxTop = -Math.max(0, window.innerHeight - 630);
    const onMove = (ev: PointerEvent) => {
      setFloatOffset({
        x: Math.min(0, Math.max(maxLeft, base.x + (ev.clientX - startX))),
        y: Math.min(0, Math.max(maxTop, base.y + (ev.clientY - startY))),
      });
    };
    const cleanup = () => {
      setDraggingFloat(false);
      const cur = floatOffset();
      const snappedX = Math.abs(cur.x) < 48 ? 0 : Math.abs(cur.x - maxLeft) < 48 ? maxLeft : cur.x;
      const snappedY = Math.abs(cur.y) < 48 ? 0 : Math.abs(cur.y - maxTop) < 48 ? maxTop : cur.y;
      setFloatOffset({ x: snappedX, y: snappedY });
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', cleanup);
      window.removeEventListener('pointercancel', cleanup);
      stopDragListeners = undefined;
    };
    stopDragListeners = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', cleanup);
    window.addEventListener('pointercancel', cleanup);
  }

  function handleDragOver(e: DragEvent) {
    if (!isWorkspaceMentionDrag(e.dataTransfer)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    setDropActive(true);
  }

  function handleDrop(e: DragEvent) {
    setDropActive(false);
    const dropped = readWorkspaceMentionFromDrop(e.dataTransfer);
    if (!dropped) return;
    e.preventDefault();
    const rel = dropped.relPath;
    setAttachedRefs((prev) =>
      prev.some((r) => r.relPath === rel)
        ? prev
        : [...prev, { kind: dropped.kind, relPath: rel, label: dropped.name || rel }],
    );
  }

  const filteredBots = () => {
    const q = switcherQuery().trim().toLowerCase();
    return boundBots().filter((b) => !q || b.name.toLowerCase().includes(q));
  };
  const filteredGroups = () => {
    const q = switcherQuery().trim().toLowerCase();
    return boundGroups().filter((g) => !q || g.name.toLowerCase().includes(q));
  };

  const nudge = createMemo(() => {
    if (!composing() || props.chatMode === 'minimized') return;
    const conv = currentConvMeta();
    const suggestion = projectTopicSuggestion(conv, activeFocusRelPath());
    if (!conv || !suggestion || conv.archived) return;
    const host = remote.activeHost();
    if (host && host.connectionState?.kind !== 'online') return;
    const scope = JSON.stringify([host?.hostId, host?.effectiveAcl, props.project.id, conv.kind, conv.entityId]);
    const key = projectTopicKey(scope, conv.sessionId, suggestion.newTargetDir);
    return props.visit.dismissals().has(key) ? undefined : { ...suggestion, key };
  });
  function dismissTopic(key: string) {
    props.visit.setDismissals((previous) => new Set(previous).add(key));
  }
  const hasAlternate = () => props.visit.hasAlternate(props.activeEntity, effectiveSessionId());
  const hasCollar = () => Boolean(hasAlternate() || nudge() || activeFocusRelPath() || attachedRefs().length > 0);

  const rolloverNoticeSlot = () => {
    if (showRolloverNotice()) {
      return (
        <div class="project-rollover-rail">
          <span>{t('desktop.projects.rolloverShort')}</span>
          <Show when={rolloverFromSessionId()}>
            {(prevId) => (
              <>
                <span aria-hidden="true">·</span>
                <button type="button" class="project-rollover-link" onClick={() => props.onChangeSession(prevId())}>
                  <span>{t('desktop.projects.rolloverViewPrev')}</span>
                  <Icon name="next" size="xs" />
                </button>
              </>
            )}
          </Show>
        </div>
      );
    }
    if (isEmptyStudio()) {
      return (
        <ProjectStudioLanding
          project={props.project}
          detail={props.detail}
          leadBot={leadBot()}
          actions={visibleActions()}
          onTriggerAction={triggerQuickAction}
          onSelectEntry={props.onSelectEntry}
          onOpenSettings={props.onOpenSettings}
        />
      );
    }
    return undefined;
  };

  const composerCollarSlot = () =>
    hasCollar() ? (
      <div class="project-embedded-collar">
        <Show when={hasAlternate()}>
          <button
            type="button"
            class="project-ghost-btn project-switch-draft"
            onClick={() => props.visit.switchDraft(props.activeEntity, effectiveSessionId())}
          >
            {t('desktop.projects.switchDraft')}
          </button>
        </Show>
        <For each={attachedRefs()}>
          {(ref) => (
            <span class="project-collar-chip">
              <Icon name={ref.kind === 'dir' ? 'folder' : 'file'} size="xs" />
              <span>@{ref.label}</span>
              <button
                type="button"
                class="project-collar-dismiss"
                aria-label={t('desktop.base.close')}
                onClick={() => setAttachedRefs((prev) => prev.filter((x) => x.relPath !== ref.relPath))}
              >
                <Icon name="close" size="xs" />
              </button>
            </span>
          )}
        </For>
        <Show when={activeFocusRelPath()}>
          {(rel) => (
            <span class="project-collar-item">
              <Icon name="file" size="xs" />
              <span>
                {t('desktop.projects.readingFocus')}: {rel()}
              </span>
              <button
                type="button"
                class="project-collar-dismiss"
                aria-label={t('desktop.base.close')}
                onClick={() => draft().dismissedFile[1](rel())}
              >
                <Icon name="close" size="xs" />
              </button>
            </span>
          )}
        </Show>
        <Show when={nudge()}>
          {(item) => {
            const question = () =>
              t('desktop.projects.nudgePrefix', { dir: item().currentFocusDir, target: item().newTargetDir });
            return (
              <span class="project-collar-item project-topic-suggestion">
                <span title={question()} aria-label={question()}>
                  {t('desktop.projects.nudgePrefix', projectTopicLabels(item().currentFocusDir, item().newTargetDir))}
                </span>
                <button type="button" class="project-ghost-btn" onClick={() => dismissTopic(item().key)}>
                  {t('desktop.projects.nudgeStay')}
                </button>
                <button
                  type="button"
                  class="project-ghost-btn"
                  onClick={async () => {
                    const key = item().key;
                    if (await createFreshSession()) dismissTopic(key);
                  }}
                >
                  {t('desktop.projects.nudgeNewChat')}
                </button>
              </span>
            );
          }}
        </Show>
      </div>
    ) : undefined;

  const quickActionsSlot = () =>
    visibleActions().length > 0 && props.chatMode === 'full' && !isEmptyStudio() ? (
      <div class="project-quick-actions-row">
        <For each={visibleActions()}>
          {(qa) => (
            <button type="button" class="project-ghost-btn" onClick={() => triggerQuickAction(qa)}>
              <Icon name={qa.kind === 'capture_modal' ? 'plus' : 'sparkles'} size="xs" />
              <span>{resolveScenarioPackLabel(language(), qa.labelKey, qa.label)}</span>
            </button>
          )}
        </For>
      </div>
    ) : undefined;

  return (
    <>
      <Show when={props.chatMode === 'minimized'}>
        <button
          type="button"
          class={['project-chat-minimized-pill', { 'is-streaming': isMinimizedStreaming() }]}
          onClick={() => props.onChangeChatMode('floating')}
        >
          <Show
            when={currentBot()}
            fallback={
              <Show when={currentGroup()}>
                {(gc) => <GroupAvatar members={resolveGroupMembers(gc())} size="small" />}
              </Show>
            }
          >
            {(bot) => <Avatar bot={bot()} size="sm" />}
          </Show>
          <span>{currentName()}</span>
          <Show when={minimizedState() === 'awaiting'}>
            <span class="session-status-pill is-awaiting">{t('common.session.statusAwaiting')}</span>
          </Show>
          <Show when={minimizedState() === 'unread_done'}>
            <span class="session-state-dot is-unread_done" />
          </Show>
          <Show when={minimizedState() === 'error'}>
            <Icon name="alertCircle" size="xs" />
          </Show>
          <Show when={isMinimizedStreaming()} fallback={<Icon name="expand" size="xs" />}>
            <StreamingIndicator />
          </Show>
        </button>
      </Show>
      <section
        hidden={props.chatMode === 'minimized'}
        class={[
          'project-chat-pane',
          `is-${props.chatMode}`,
          { 'is-dragging': draggingFloat(), 'is-drop-active': dropActive() },
        ]}
        style={
          props.chatMode === 'floating'
            ? { transform: `translate3d(${floatOffset().x}px, ${floatOffset().y}px, 0)` }
            : props.chatMode === 'split' && props.splitWidth
              ? { width: `${props.splitWidth}px` }
              : undefined
        }
        onFocusIn={(event) => {
          if (event.target instanceof HTMLElement && event.target.matches('.rich-composer-editor,textarea'))
            setComposing(true);
        }}
        onFocusOut={(event) => {
          if (!(event.relatedTarget instanceof Element && event.relatedTarget.closest('.project-topic-suggestion')))
            setComposing(false);
        }}
        onDragOver={handleDragOver}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropActive(false);
        }}
        onDrop={handleDrop}
      >
        <div class="project-chat-topbar" onPointerDown={startFloatingDrag}>
          <div class="project-entity-cluster">
            <button
              type="button"
              class="project-avatar-btn"
              title={t('desktop.projects.editEntityInfo')}
              onClick={() => {
                if (props.activeEntity.kind === 'bot') go(`bots/${props.activeEntity.id}`);
                else go(`groups/${props.activeEntity.id}`);
              }}
            >
              <Show
                when={currentBot()}
                fallback={
                  <Show when={currentGroup()}>
                    {(gc) => <GroupAvatar members={resolveGroupMembers(gc())} size="small" />}
                  </Show>
                }
              >
                {(bot) => <Avatar bot={bot()} size="sm" />}
              </Show>
            </button>

            <button
              ref={switcherBtnRef}
              type="button"
              class="project-entity-switcher-btn"
              aria-expanded={switcherOpen() ? 'true' : 'false'}
              aria-haspopup="dialog"
              title={t('desktop.projects.switchEntity')}
              onClick={() => setSwitcherOpen((v) => !v)}
            >
              <span class="project-tree-name">{currentName()}</span>
              <Icon name="down" size="xs" />
            </button>

            <AnchoredMenuPortal
              open={switcherOpen()}
              anchorEl={switcherBtnRef}
              align="start"
              minWidth={248}
              role="dialog"
              class="project-portal-menu"
              onClose={() => setSwitcherOpen(false)}
            >
              <div class="project-conv-search" style={{ padding: '4px 4px 6px' }}>
                <input
                  type="search"
                  value={switcherQuery()}
                  placeholder={t('desktop.projects.switchEntity')}
                  onInput={(e) => setSwitcherQuery(e.currentTarget.value)}
                />
              </div>
              <For each={filteredBots()}>
                {(bot) => (
                  <button
                    type="button"
                    class={[
                      'project-popover-item',
                      { 'is-selected': props.activeEntity.kind === 'bot' && props.activeEntity.id === bot.id },
                    ]}
                    onClick={() => {
                      setSwitcherOpen(false);
                      props.onChangeEntity({ kind: 'bot', id: bot.id });
                      props.onChangeSession(undefined);
                    }}
                  >
                    <Avatar bot={bot} size="sm" />
                    <span class="project-tree-name">{bot.name}</span>
                  </button>
                )}
              </For>
              <For each={filteredGroups()}>
                {(gc) => (
                  <button
                    type="button"
                    class={[
                      'project-popover-item',
                      { 'is-selected': props.activeEntity.kind === 'group' && props.activeEntity.id === gc.id },
                    ]}
                    onClick={() => {
                      setSwitcherOpen(false);
                      props.onChangeEntity({ kind: 'group', id: gc.id });
                      props.onChangeSession(undefined);
                    }}
                  >
                    <GroupAvatar members={resolveGroupMembers(gc)} size="small" />
                    <span class="project-tree-name">{gc.name}</span>
                  </button>
                )}
              </For>
            </AnchoredMenuPortal>
          </div>

          <div class="project-file-actions">
            <button
              type="button"
              class="icon-button"
              title={t('desktop.projects.newConversation')}
              aria-label={t('desktop.projects.newConversation')}
              onClick={() => void createFreshSession()}
            >
              <Icon name="squarePen" size="sm" />
            </button>
            <Show when={props.selection}>
              <Show when={!props.hasSecondary}>
                <button
                  type="button"
                  class="icon-button"
                  title={t(props.chatMode === 'split' ? 'desktop.projects.modeFloating' : 'desktop.projects.modeSplit')}
                  onClick={() => props.onChangeChatMode(props.chatMode === 'split' ? 'floating' : 'split')}
                >
                  <Icon name={props.chatMode === 'split' ? 'layers' : 'split'} size="sm" />
                </button>
              </Show>
              <button
                type="button"
                class="icon-button"
                title={t('desktop.projects.modeMinimize')}
                aria-label={t('desktop.projects.modeMinimize')}
                onClick={() => props.onChangeChatMode('minimized')}
              >
                <Icon name="down" size="sm" />
              </button>
            </Show>
          </div>
        </div>

        <Show when={draft()} keyed>
          {(target) => (
            <ProjectDraftContext value={target}>
              <Show
                when={currentBot()}
                fallback={
                  <Show when={currentGroup()}>
                    {(gc) => (
                      <EmbeddedGroupChatPane
                        groupChat={gc()}
                        sessionId={target.sessionId}
                        allBots={props.bots}
                        projectId={props.project.id}
                        compactMode={props.chatMode !== 'full'}
                        registerGlobalJump={false}
                        minimized={props.suspended || props.chatMode === 'minimized'}
                        toastAnchorId={
                          props.chatMode === 'floating' || props.chatMode === 'minimized'
                            ? ''
                            : 'project-group-composer'
                        }
                        extraContextRefs={extraContextRefs}
                        composerCollarSlot={composerCollarSlot()}
                        quickActionsSlot={quickActionsSlot()}
                        rolloverNoticeSlot={rolloverNoticeSlot()}
                        onSelectSession={(sid) => props.onChangeSession(sid)}
                        onProjectNewConversation={() => void createFreshSession()}
                        onSessionResolved={handleSessionResolved}
                        onOpenLocalPath={props.onOpenLocalPath}
                        onOpenPdfCitation={props.onOpenPdfCitation}
                        onRegisterDraftSetter={(setter) => {
                          register(target, { insert: setter });
                        }}
                        onRegisterEmptyStateCheck={(checker) => {
                          emptyStateChecker = checker;
                        }}
                      />
                    )}
                  </Show>
                }
              >
                {(bot) => (
                  <EmbeddedBotChatPane
                    bot={bot()}
                    botsById={botsById()}
                    sessionId={target.sessionId}
                    projectId={props.project.id}
                    compactMode={props.chatMode !== 'full'}
                    showSpeechCollar={props.chatMode !== 'floating'}
                    registerGlobalJump={false}
                    minimized={props.suspended || props.chatMode === 'minimized'}
                    toastAnchorId={
                      props.chatMode === 'floating' || props.chatMode === 'minimized' ? '' : 'project-bot-composer'
                    }
                    extraContextRefs={extraContextRefs}
                    composerCollarSlot={composerCollarSlot()}
                    quickActionsSlot={quickActionsSlot()}
                    rolloverNoticeSlot={rolloverNoticeSlot()}
                    onSelectSession={(sid) => props.onChangeSession(sid)}
                    onProjectNewConversation={() => void createFreshSession()}
                    onSessionResolved={handleSessionResolved}
                    onOpenLocalPath={props.onOpenLocalPath}
                    onOpenPdfCitation={props.onOpenPdfCitation}
                    onRegisterDraftSetter={(setter) => {
                      register(target, { insert: setter });
                    }}
                    onRegisterPromptSender={(sender) => {
                      register(target, { send: sender });
                    }}
                    onRegisterEmptyStateCheck={(checker) => {
                      emptyStateChecker = checker;
                    }}
                  />
                )}
              </Show>
            </ProjectDraftContext>
          )}
        </Show>
        <Show when={captureDialog()}>
          {(dlg) => (
            <ProjectCaptureDialog
              projectId={props.project.id}
              canWrite={canEditProjectFiles()}
              onUpdated={() => props.onFilesMutated?.()}
              onOpen={(path) => props.onSelectEntry?.({ kind: 'file', relPath: path })}
              value={dlg()}
              saving={creatingDocument()}
              onChange={setCaptureDialog}
              onSubmit={submitCaptureDialog}
            />
          )}
        </Show>
      </section>
    </>
  );
}
