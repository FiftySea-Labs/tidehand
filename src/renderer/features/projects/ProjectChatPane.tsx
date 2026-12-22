import type { StructuredContextRef } from '@tidehand/composer-kit';
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js';
import type { ProjectQuickAction } from '../../../shared/projects';
import { resolveScenarioPackLabel } from '../../../shared/scenario-packs';
import { createHostQuery, invoke } from '../../app/host';
import { go } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { AnchoredMenuPortal } from '../../ui/AnchoredMenuPortal';
import { Action, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { SelectMenu } from '../../ui/SelectMenu';
import { StreamingIndicator } from '../../ui/StreamingIndicator';
import { toast } from '../../ui/toast';
import { Avatar } from '../bots/Avatar';
import { EmbeddedBotChatPane } from '../bots/EmbeddedBotChatPane';
import { isWorkspaceMentionDrag, readWorkspaceMentionFromDrop } from '../bots/files/file-format';
import type { Bot } from '../bots/live-types';
import { EmbeddedGroupChatPane } from '../groups/EmbeddedGroupChatPane';
import { GroupAvatar } from '../groups/GroupAvatar';
import type { GroupChat, GroupDispatchMode } from '../groups/live-types';
import type {
  ProjectActiveEntity,
  ProjectActiveSelection,
  ProjectChatMode,
  ProjectConversationSummary,
  ProjectCrossTopicNudge,
  ProjectDetailResponse,
  ProjectRecord,
  ProjectTopTab,
} from './live-types';
import { ProjectStudioLanding } from './ProjectStudioLanding';
import { isProjectSessionEmptyForCreation, resolveDefaultProjectSessionId } from './project-conversations';

const SAFE_FM_KEY_RE = /^[a-zA-Z0-9_-]{1,64}$/;

function formatLocalYmd(now = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function formatLocalTimeHm(now = new Date()): string {
  const h = String(now.getHours()).padStart(2, '0');
  const m = String(now.getMinutes()).padStart(2, '0');
  return `${h}:${m}`;
}

function expandLocalDateTemplate(tpl: string, now = new Date()): string {
  const YYYY = String(now.getFullYear());
  const MM = String(now.getMonth() + 1).padStart(2, '0');
  const DD = String(now.getDate()).padStart(2, '0');
  return tpl
    .replace(/\{\{\s*YYYY-MM-DD\s*\}\}/g, `${YYYY}-${MM}-${DD}`)
    .replace(/\{\{\s*YYYY-MM\s*\}\}/g, `${YYYY}-${MM}`)
    .replace(/\{\{\s*date\s*\}\}/g, `${YYYY}-${MM}-${DD}`)
    .replace(/\{\{\s*YYYY\s*\}\}/g, YYYY)
    .replace(/\{\{\s*MM\s*\}\}/g, MM)
    .replace(/\{\{\s*DD\s*\}\}/g, DD);
}

interface ActiveRunLike {
  id: string;
  status: string;
  request?: {
    target?: { sessionId?: string; groupSessionId?: string };
  };
}

export function ProjectChatPane(props: {
  project: ProjectRecord;
  detail?: ProjectDetailResponse;
  bots: readonly Bot[];
  groupChats: readonly GroupChat[];
  activeEntity: ProjectActiveEntity;
  onChangeEntity: (entity: ProjectActiveEntity) => void;
  activeSessionId?: string;
  onChangeSession: (sessionId: string | undefined) => void;
  onCreateFreshSession?: () => void;
  selection: ProjectActiveSelection | undefined;
  actions?: readonly ProjectQuickAction[];
  inboxDir?: string;
  externalInsert?: { nonce: number; text?: string; fileRelPath?: string };
  onOpenTab?: (tab: ProjectTopTab) => void;
  onSelectEntry?: (sel: ProjectActiveSelection) => void;
  onOpenSettings?: () => void;
  onFilesMutated?: () => void;
  onOpenPdfCitation?: (cite: { fileName?: string; page: number; endPage?: number }) => void;
  pendingPrompt?: { seq: number; prompt: string; sendImmediately?: boolean };
  chatMode: ProjectChatMode;
  onChangeChatMode: (mode: ProjectChatMode) => void;
  splitWidth?: number;
}) {
  const { t, language } = usePreferences();
  const [switcherOpen, setSwitcherOpen] = createSignal(false);
  const [switcherQuery, setSwitcherQuery] = createSignal('');
  const [captureDialog, setCaptureDialog] = createSignal<{
    title: string;
    targetDir: string;
    text: string;
    templateId?: string;
    captureMode?: ProjectQuickAction['captureMode'];
    targetPathTemplate?: string;
    fields?: NonNullable<ProjectQuickAction['fields']>;
    fieldValues: Record<string, string>;
  }>();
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
  const [attachedRefs, setAttachedRefs] = createSignal<Array<{ relPath: string; label: string }>>([]);
  const [focusDismissedFor, setFocusDismissedFor] = createSignal<string>();
  const [nudgeDismissedFor, setNudgeDismissedFor] = createSignal<string>();
  const [nudge, setNudge] = createSignal<ProjectCrossTopicNudge>();
  const [rolledOverHint, setRolledOverHint] = createSignal<{ sessionId: string; fromSessionId: string }>();
  const [floatOffset, setFloatOffset] = createSignal({ x: 0, y: 0 });
  const [draggingFloat, setDraggingFloat] = createSignal(false);
  const [dropActive, setDropActive] = createSignal(false);
  let draftSetter: ((value: string) => void) | undefined;
  let promptSender: ((value: string) => void) | undefined;
  let emptyStateChecker: (() => boolean) | undefined;
  let pendingGroupDispatch: { mode: GroupDispatchMode; groupId?: string; armedAtSessionId?: string } | undefined;
  let handledPromptSeq = 0;
  let handledInsertNonce = 0;
  let stopDragListeners: (() => void) | undefined;

  onCleanup(() => stopDragListeners?.());

  // Deliver contextual prompts from ProjectPdfReader (Ask Lead BOT / Extract table with AI).
  createEffect(
    () => props.pendingPrompt,
    (req) => {
      if (!req || req.seq <= handledPromptSeq) return;
      handledPromptSeq = req.seq;
      const deliver = () => {
        if (req.sendImmediately && promptSender) {
          promptSender(req.prompt);
        } else {
          draftSetter?.(req.prompt);
        }
      };
      queueMicrotask(deliver);
    },
  );

  // Handle external inserts (editor selection AI actions or "@ Mention in chat").
  createEffect(
    () => props.externalInsert,
    (ins) => {
      if (!ins || ins.nonce <= handledInsertNonce) return;
      handledInsertNonce = ins.nonce;
      if (ins.fileRelPath) {
        const rel = ins.fileRelPath;
        setAttachedRefs((prev) =>
          prev.some((r) => r.relPath === rel) ? prev : [...prev, { relPath: rel, label: rel.split('/').pop() ?? rel }],
        );
      }
      if (ins.text) {
        const text = ins.text;
        queueMicrotask(() => draftSetter?.(text));
      }
      if (props.chatMode === 'minimized') {
        props.onChangeChatMode('floating');
      }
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
    () => ({ projectId: props.project.id, entityId: props.activeEntity.id, includeArchived: true, limit: 60 }),
    true,
  );

  const effectiveSessionId = createMemo(
    () =>
      props.activeSessionId ??
      resolveDefaultProjectSessionId(projectConversations.data()?.conversations ?? [], props.activeEntity),
  );

  const currentConvMeta = createMemo(() =>
    projectConversations.data()?.conversations?.find((c) => c.sessionId === effectiveSessionId()),
  );

  // Only query active runs when minimized so the minimized pill can show a live streaming indicator.
  const minimizedRunsQuery = createHostQuery<ActiveRunLike[] | { runs?: ActiveRunLike[] }>(
    'runs.list',
    () => (props.chatMode === 'minimized' && effectiveSessionId() ? {} : undefined),
    true,
  );

  const isMinimizedStreaming = createMemo(() => {
    if (props.chatMode !== 'minimized') return false;
    const sid = effectiveSessionId();
    if (!sid) return false;
    const raw = minimizedRunsQuery.data();
    const list = Array.isArray(raw) ? raw : (raw?.runs ?? []);
    return list.some(
      (r) =>
        (r.status === 'queued' || r.status === 'running' || r.status === 'waiting_input') &&
        (r.request?.target?.sessionId === sid || r.request?.target?.groupSessionId === sid),
    );
  });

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

  // Clear one-shot quick-action dispatch mode override when switching project, entity, or session.
  createEffect(
    () => `${props.project.id}:${props.activeEntity.kind}:${props.activeEntity.id}:${effectiveSessionId() ?? ''}`,
    (_key, prev) => {
      if (prev === undefined || !pendingGroupDispatch) return;
      const sid = effectiveSessionId();
      if (
        props.activeEntity.kind !== 'group' ||
        (pendingGroupDispatch.groupId && props.activeEntity.id !== pendingGroupDispatch.groupId) ||
        (sid && pendingGroupDispatch.armedAtSessionId && sid !== pendingGroupDispatch.armedAtSessionId)
      ) {
        pendingGroupDispatch = undefined;
      } else if (sid && !pendingGroupDispatch.armedAtSessionId) {
        pendingGroupDispatch = { ...pendingGroupDispatch, armedAtSessionId: sid };
      }
    },
  );

  // Evaluate cross-directory gentle nudge whenever the opened file changes.
  createEffect(
    () => ({ sel: props.selection, conv: currentConvMeta() }),
    ({ sel, conv }) => {
      if (sel?.kind !== 'file' || !conv) {
        setNudge(undefined);
        return;
      }
      let cancelled = false;
      void invoke<ProjectCrossTopicNudge>('projects.conversations.evaluateNudge', {
        sessionReferencedRelPaths: conv.referencedRelPaths,
        turnCount: Math.floor(conv.messageCount / 2),
        openedFileRelPath: sel.relPath,
      })
        .then((res) => {
          if (!cancelled) setNudge(res.shouldNudge ? res : undefined);
        })
        .catch(() => {
          if (!cancelled) setNudge(undefined);
        });
      return () => {
        cancelled = true;
      };
    },
  );

  const activeFocusRelPath = () => {
    const sel = props.selection;
    if (sel?.kind !== 'file') return undefined;
    if (focusDismissedFor() === sel.relPath) return undefined;
    return sel.relPath;
  };

  const extraContextRefs = (): StructuredContextRef[] => {
    const map = new Map<string, StructuredContextRef>();
    const focus = activeFocusRelPath();
    if (focus) {
      map.set(focus, { kind: 'file', id: focus, label: focus.split('/').pop() ?? focus });
    }
    for (const ref of attachedRefs()) {
      map.set(ref.relPath, { kind: 'file', id: ref.relPath, label: ref.label });
    }
    return [...map.values()];
  };

  let creatingSession = false;

  async function createFreshSession(): Promise<string | undefined> {
    if (creatingSession) return undefined;
    const currentId = effectiveSessionId();
    const meta = currentConvMeta();
    const isEmpty = emptyStateChecker
      ? emptyStateChecker()
      : !currentId || (meta !== undefined && isProjectSessionEmptyForCreation(meta));
    if (isEmpty) {
      toast.info(t('common.session.alreadyEmptyHint'), { id: 'empty-session-guard' });
      return currentId;
    }
    if (props.onCreateFreshSession) {
      props.onCreateFreshSession();
      return undefined;
    }
    creatingSession = true;
    try {
      if (props.activeEntity.kind === 'bot') {
        const res = await invoke<{ id?: string; session?: { id: string } }>('conversations.create', {
          botId: props.activeEntity.id,
          projectId: props.project.id,
        });
        const id = res.session?.id ?? res.id;
        if (id) {
          props.onChangeSession(id);
          projectConversations.refresh();
        }
        return id;
      }
      const res = await invoke<{ id?: string; session?: { id: string } }>('groupChats.sessions.create', {
        groupChatId: props.activeEntity.id,
        projectId: props.project.id,
      });
      const id = res.session?.id ?? res.id;
      if (id) {
        props.onChangeSession(id);
        projectConversations.refresh();
      }
      return id;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
      return undefined;
    } finally {
      creatingSession = false;
    }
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
    setAttachedRefs([]);
    projectConversations.refresh();
  }

  function triggerQuickAction(qa: ProjectQuickAction) {
    if (qa.kind === 'prompt_bot' && qa.promptTemplate) {
      pendingGroupDispatch = undefined;
      draftSetter?.(qa.promptTemplate);
      return;
    }
    if (qa.kind === 'dispatch_group') {
      const boundGroup =
        props.groupChats.find((g) => qa.groupKey && g.id === qa.groupKey) ??
        props.groupChats.find((g) => props.project.groupChatIds.includes(g.id));
      const targetGroupId = boundGroup?.id ?? (props.activeEntity.kind === 'group' ? props.activeEntity.id : undefined);
      pendingGroupDispatch = qa.dispatchMode ? { mode: qa.dispatchMode, groupId: targetGroupId } : undefined;
      if (boundGroup) {
        props.onChangeEntity({ kind: 'group', id: boundGroup.id });
        props.onChangeSession(undefined);
      }
      if (qa.promptTemplate) {
        queueMicrotask(() => draftSetter?.(qa.promptTemplate!));
      }
      return;
    }
    if (qa.kind === 'a2ui_form' && (!qa.fields || qa.fields.length === 0)) {
      if (qa.promptTemplate) {
        draftSetter?.(qa.promptTemplate);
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
        targetDir: qa.targetDir ?? props.inboxDir ?? '',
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
      if (!title) return;
      setCaptureDialog(undefined);
      try {
        const res = await invoke<{ relPath: string }>('projects.files.createEntry', {
          projectId: props.project.id,
          parentRelDir: dlg.targetDir,
          name: title,
          kind: 'md',
          templateId: dlg.templateId,
        });
        props.onFilesMutated?.();
        props.onSelectEntry?.({ kind: 'file', relPath: res.relPath });
        toast.success(t('desktop.projects.saved'));
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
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
      prev.some((r) => r.relPath === rel) ? prev : [...prev, { relPath: rel, label: dropped.name || rel }],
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

  const hasNudge = () => Boolean(nudge()?.shouldNudge && nudgeDismissedFor() !== nudge()?.newFileRelPath);
  const hasCollar = () => Boolean(hasNudge() || activeFocusRelPath() || attachedRefs().length > 0);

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
        <For each={attachedRefs()}>
          {(ref) => (
            <span class="project-collar-chip">
              <Icon name="file" size="xs" />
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
                onClick={() => setFocusDismissedFor(rel())}
              >
                <Icon name="close" size="xs" />
              </button>
            </span>
          )}
        </Show>
        <Show when={hasNudge()}>
          <span class="project-collar-item">
            <span>{t('desktop.projects.nudgePrefix', { dir: nudge()?.currentFocusDir ?? '' })}</span>
            <button
              type="button"
              class="project-ghost-btn"
              onClick={() => {
                setNudgeDismissedFor(nudge()?.newFileRelPath);
                void createFreshSession();
              }}
            >
              {t('desktop.projects.nudgeNewChat', { dir: nudge()?.newTargetDir ?? '' })}
            </button>
            <button
              type="button"
              class="project-ghost-btn"
              onClick={() => setNudgeDismissedFor(nudge()?.newFileRelPath)}
            >
              {t('desktop.projects.nudgeStay')}
            </button>
          </span>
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
    <Show
      when={props.chatMode !== 'minimized'}
      fallback={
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
          <Show when={isMinimizedStreaming()} fallback={<Icon name="expand" size="xs" />}>
            <StreamingIndicator />
          </Show>
        </button>
      }
    >
      <section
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
              onClick={() => void createFreshSession()}
            >
              <Icon name="plus" size="sm" />
            </button>
            <Show when={props.selection}>
              <button
                type="button"
                class="icon-button"
                title={t(props.chatMode === 'split' ? 'desktop.projects.modeFloating' : 'desktop.projects.modeSplit')}
                onClick={() => props.onChangeChatMode(props.chatMode === 'split' ? 'floating' : 'split')}
              >
                <Icon name={props.chatMode === 'split' ? 'layers' : 'split'} size="sm" />
              </button>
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

        <Show
          when={currentBot()}
          fallback={
            <Show when={currentGroup()}>
              {(gc) => (
                <EmbeddedGroupChatPane
                  groupChat={gc()}
                  sessionId={effectiveSessionId()}
                  allBots={props.bots}
                  projectId={props.project.id}
                  compactMode={props.chatMode !== 'full'}
                  registerGlobalJump={false}
                  toastAnchorId={props.chatMode === 'floating' ? '' : 'project-group-composer'}
                  extraContextRefs={extraContextRefs}
                  composerCollarSlot={composerCollarSlot()}
                  quickActionsSlot={quickActionsSlot()}
                  rolloverNoticeSlot={rolloverNoticeSlot()}
                  onSelectSession={(sid) => props.onChangeSession(sid)}
                  onSessionResolved={handleSessionResolved}
                  onOpenPdfCitation={props.onOpenPdfCitation}
                  onRegisterDraftSetter={(setter) => {
                    draftSetter = setter;
                  }}
                  onRegisterEmptyStateCheck={(checker) => {
                    emptyStateChecker = checker;
                  }}
                  consumeDispatchModeOverride={() => {
                    const next = pendingGroupDispatch?.mode;
                    pendingGroupDispatch = undefined;
                    return next;
                  }}
                  onDraftCleared={() => {
                    pendingGroupDispatch = undefined;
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
              sessionId={effectiveSessionId()}
              projectId={props.project.id}
              compactMode={props.chatMode !== 'full'}
              showSpeechCollar={props.chatMode !== 'floating'}
              registerGlobalJump={false}
              toastAnchorId={props.chatMode === 'floating' ? '' : 'project-bot-composer'}
              extraContextRefs={extraContextRefs}
              composerCollarSlot={composerCollarSlot()}
              quickActionsSlot={quickActionsSlot()}
              rolloverNoticeSlot={rolloverNoticeSlot()}
              onSelectSession={(sid) => props.onChangeSession(sid)}
              onSessionResolved={handleSessionResolved}
              onOpenPdfCitation={props.onOpenPdfCitation}
              onRegisterDraftSetter={(setter) => {
                draftSetter = setter;
              }}
              onRegisterPromptSender={(sender) => {
                promptSender = sender;
              }}
              onRegisterEmptyStateCheck={(checker) => {
                emptyStateChecker = checker;
              }}
            />
          )}
        </Show>

        <Show when={captureDialog()}>
          {(dlg) => (
            <Modal title={dlg().title} onClose={() => setCaptureDialog(undefined)}>
              <form class="form" onSubmit={(e) => void submitCaptureDialog(e)}>
                <Show
                  when={(dlg().fields?.length ?? 0) > 0}
                  fallback={
                    <textarea
                      class="project-editor-textarea"
                      style={{ 'min-height': dlg().templateId ? '56px' : '140px' }}
                      placeholder={t('desktop.projects.capturePlaceholder')}
                      value={dlg().text}
                      onInput={(e) =>
                        setCaptureDialog((cur) => (cur ? { ...cur, text: e.currentTarget.value } : undefined))
                      }
                    />
                  }
                >
                  <For each={dlg().fields ?? []}>
                    {(field) => {
                      const fieldLabel = () => resolveScenarioPackLabel(language(), field.labelKey, field.label);
                      return (
                        <div class="field">
                          <span class="field-label">{fieldLabel()}</span>
                          <Show
                            when={field.type === 'select' && (field.options?.length ?? 0) > 0}
                            fallback={
                              <Show
                                when={field.type === 'textarea'}
                                fallback={
                                  <input
                                    class="field-input"
                                    type={field.type === 'date' ? 'date' : field.type === 'number' ? 'number' : 'text'}
                                    required={field.required}
                                    value={dlg().fieldValues[field.key] ?? ''}
                                    onInput={(e) => {
                                      const val = e.currentTarget.value;
                                      setCaptureDialog((cur) =>
                                        cur
                                          ? { ...cur, fieldValues: { ...cur.fieldValues, [field.key]: val } }
                                          : undefined,
                                      );
                                    }}
                                  />
                                }
                              >
                                <textarea
                                  class="project-editor-textarea"
                                  style={{ 'min-height': '100px' }}
                                  required={field.required}
                                  value={dlg().fieldValues[field.key] ?? ''}
                                  onInput={(e) => {
                                    const val = e.currentTarget.value;
                                    setCaptureDialog((cur) =>
                                      cur
                                        ? { ...cur, fieldValues: { ...cur.fieldValues, [field.key]: val } }
                                        : undefined,
                                    );
                                  }}
                                />
                              </Show>
                            }
                          >
                            <SelectMenu
                              value={dlg().fieldValues[field.key] ?? ''}
                              options={(field.options ?? []).map((opt) => ({ value: opt, label: opt }))}
                              ariaLabel={fieldLabel()}
                              onChange={(val) => {
                                setCaptureDialog((cur) =>
                                  cur ? { ...cur, fieldValues: { ...cur.fieldValues, [field.key]: val } } : undefined,
                                );
                              }}
                            />
                          </Show>
                        </div>
                      );
                    }}
                  </For>
                </Show>
                <div class="project-modal-actions">
                  <Action onClick={() => setCaptureDialog(undefined)}>{t('desktop.projects.cancelEdit')}</Action>
                  <button
                    type="submit"
                    class="project-neutral-cta"
                    disabled={
                      (dlg().fields?.length ?? 0) > 0
                        ? (dlg().fields ?? []).some((f) => f.required && !(dlg().fieldValues[f.key] ?? '').trim())
                        : !dlg().text.trim()
                    }
                  >
                    {t('desktop.projects.saveFile')}
                  </button>
                </div>
              </form>
            </Modal>
          )}
        </Show>
      </section>
    </Show>
  );
}
