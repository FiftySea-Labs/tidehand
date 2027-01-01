import type { EffectiveAclView } from '@tidehand/remote-protocol';
import { canEditProjectRemotely, type MobileProjectSummary } from '../projectClient';
import type { ProjectCacheSecurityFence } from '../projectOfflineCache';
import type { ProjectOfflineQueueStore } from '../projectOfflineQueue';
import {
  filterWidgetEligibleProjects,
  markQuickCaptureDoneToday,
  resolveEffectiveProjectGrantMode,
} from './widgetSnapshotSync';

function resolveSharedProjectOfflineQueue(): ProjectOfflineQueueStore | null {
  try {
    const mod = require('../projectOfflineQueueRuntime') as {
      getSharedProjectOfflineQueue: () => ProjectOfflineQueueStore | null;
    };
    return mod.getSharedProjectOfflineQueue();
  } catch {
    return null;
  }
}

export const QUICK_CAPTURE_DAILY_NOTE_REL_PATH = '01-Daily/{{YYYY}}/{{YYYY-MM}}/{{YYYY-MM-DD}}.md';

/**
 * Expands `{{YYYY}}`, `{{YYYY-MM}}`, and `{{YYYY-MM-DD}}` using the capture-time
 * local calendar date so pre-midnight offline entries never drift into tomorrow's note.
 */
export function resolveQuickCaptureDailyNoteRelPath(nowDate = new Date(), pathTemplate?: string): string {
  const yyyy = String(nowDate.getFullYear());
  const mm = String(nowDate.getMonth() + 1).padStart(2, '0');
  const dd = String(nowDate.getDate()).padStart(2, '0');
  const rawTpl = pathTemplate?.trim() || QUICK_CAPTURE_DAILY_NOTE_REL_PATH;
  const resolved = rawTpl
    .replace(/\{\{\s*YYYY-MM-DD\s*\}\}/g, `${yyyy}-${mm}-${dd}`)
    .replace(/\{\{\s*date\s*\}\}/g, `${yyyy}-${mm}-${dd}`)
    .replace(/\{\{\s*YYYY-MM\s*\}\}/g, `${yyyy}-${mm}`)
    .replace(/\{\{\s*YYYY\s*\}\}/g, yyyy)
    .replace(/\{\{\s*MM\s*\}\}/g, mm)
    .replace(/\{\{\s*DD\s*\}\}/g, dd)
    .replace(/^\/+/, '');
  return /\.(md|markdown|txt)$/i.test(resolved) ? resolved : `${resolved}.md`;
}

/**
 * Pure guard deciding whether `/quick-capture` should auto-launch the native
 * voice recorder or document scanner.
 *
 * - Never auto-launches while AppLockGate is locked, host is hydrating, or no target project exists.
 * - Only auto-launches when the active mode still matches the unconsumed deep-link mode
 *   (manual segmented-control switches clear `pendingDeepLinkAutoLaunch`).
 */
export function shouldAutoLaunchQuickCaptureMode(params: {
  appLocked: boolean;
  isHydrating: boolean;
  hasTargetProject: boolean;
  mode: 'daily' | 'note' | 'voice' | 'scan';
  pendingDeepLinkAutoLaunch: 'voice' | 'scan' | null;
}): 'voice' | 'scan' | null {
  if (params.appLocked || params.isHydrating || !params.hasTargetProject) return null;
  if (params.pendingDeepLinkAutoLaunch !== params.mode) return null;
  return params.mode === 'voice' || params.mode === 'scan' ? params.mode : null;
}

export function listQuickCaptureWritableProjects(
  projects: readonly MobileProjectSummary[],
  effectiveAcl: EffectiveAclView | null | undefined,
): MobileProjectSummary[] {
  return projects.filter((p) => {
    if (p.archived) return false;
    const effectiveGrant = resolveEffectiveProjectGrantMode(p, effectiveAcl);
    return canEditProjectRemotely(effectiveAcl, effectiveGrant);
  });
}

/**
 * Resolves the target project for `/quick-capture`:
 * 1. Explicit `requestedProjectId` if writable and not archived.
 * 2. Preferred non-`privacyIsolated` default project.
 * 3. Most recently active non-`privacyIsolated` writable project.
 * 4. Fallback to first writable project only if all writable projects are privacy-isolated
 *    (user is already inside the unlocked foreground app past AppLockGate).
 */
export function resolveQuickCaptureTargetProject(params: {
  projects: readonly MobileProjectSummary[];
  effectiveAcl: EffectiveAclView | null | undefined;
  requestedProjectId?: string | null;
  preferredDefaultProjectId?: string | null;
}): MobileProjectSummary | null {
  const writable = listQuickCaptureWritableProjects(params.projects, params.effectiveAcl);
  if (writable.length === 0) return null;

  const requested = params.requestedProjectId?.trim();
  if (requested) {
    const exact = writable.find((p) => p.id === requested);
    if (exact) return exact;
  }

  const nonIsolated = filterWidgetEligibleProjects(params.projects, params.effectiveAcl);
  const preferred = params.preferredDefaultProjectId?.trim();
  if (preferred) {
    const match = nonIsolated.find((p) => p.id === preferred);
    if (match) return match;
  }

  if (nonIsolated.length > 0) {
    return [...nonIsolated].sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0))[0] ?? null;
  }

  return [...writable].sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0))[0] ?? null;
}

export function buildQuickCaptureMarkdownDoc(
  text: string,
  nowDate = new Date(),
): { fileName: string; content: string } {
  const stamp = nowDate.toISOString().replace(/[:.]/g, '-').slice(0, 16);
  const clean = text.trim();
  return {
    fileName: `capture-${stamp}.md`,
    content: `# Capture ${stamp}\n\n${clean}\n`,
  };
}

export interface SubmitQuickCaptureTextParams {
  mode: 'daily' | 'note';
  project: MobileProjectSummary;
  text: string;
  isOnline: boolean;
  cacheFence: ProjectCacheSecurityFence | null;
  appendProjectFile: (params: {
    projectId: string;
    relPath: string;
    content: string;
    sectionHeading?: string;
    createIfMissing?: boolean;
    clientMutationId?: string;
  }) => Promise<unknown>;
  createProjectEntry: (params: {
    projectId: string;
    parentRelDir?: string;
    name: string;
    kind: 'md';
    initialContent?: string;
  }) => Promise<unknown>;
  deps?: {
    queue?: ProjectOfflineQueueStore | null;
    now?: () => Date;
    onMarkTodayCaptured?: (nowMs: number) => void;
  };
}

export interface SubmitQuickCaptureTextOutcome {
  queuedOffline: boolean;
}

/**
 * Commits a quick-capture daily append or new note online, or durably enqueues it
 * into `projectOfflineQueue` when the Mac host is offline/sleeping or cold-start hydrating.
 */
export async function submitQuickCaptureText(
  params: SubmitQuickCaptureTextParams,
): Promise<SubmitQuickCaptureTextOutcome> {
  const cleanText = params.text.trim();
  if (!cleanText) {
    throw new Error('Quick capture text cannot be empty.');
  }

  const nowDate = params.deps?.now ? params.deps.now() : new Date();
  const hhmm = `${String(nowDate.getHours()).padStart(2, '0')}:${String(nowDate.getMinutes()).padStart(2, '0')}`;
  const dailyRelPath = resolveQuickCaptureDailyNoteRelPath(nowDate, params.project.dailyNotePathTemplate);
  const markCaptured = params.deps?.onMarkTodayCaptured ?? markQuickCaptureDoneToday;

  if (params.isOnline) {
    if (params.mode === 'daily') {
      await params.appendProjectFile({
        projectId: params.project.id,
        relPath: dailyRelPath,
        sectionHeading: `### ${hhmm}`,
        content: cleanText,
        createIfMissing: true,
        clientMutationId: `qc-daily-${nowDate.getTime().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      });
    } else {
      const doc = buildQuickCaptureMarkdownDoc(cleanText, nowDate);
      await params.createProjectEntry({
        projectId: params.project.id,
        parentRelDir: params.project.inboxDir ?? '',
        name: doc.fileName,
        kind: 'md',
        initialContent: doc.content,
      });
    }
    markCaptured(nowDate.getTime());
    return { queuedOffline: false };
  }

  const queue = params.deps?.queue !== undefined ? params.deps.queue : resolveSharedProjectOfflineQueue();
  const fence = params.cacheFence;
  if (!queue || !fence?.principalId) {
    throw new Error('Offline queue is unavailable until a paired host session is initialized.');
  }

  if (params.mode === 'daily') {
    await queue.enqueue({
      hostId: fence.hostId,
      principalId: fence.principalId,
      aclVersion: fence.aclVersion,
      projectId: params.project.id,
      projectName: params.project.name,
      kind: 'append_note',
      relPath: dailyRelPath,
      sectionHeading: `### ${hhmm}`,
      content: cleanText,
    });
  } else {
    const doc = buildQuickCaptureMarkdownDoc(cleanText, nowDate);
    await queue.enqueue({
      hostId: fence.hostId,
      principalId: fence.principalId,
      aclVersion: fence.aclVersion,
      projectId: params.project.id,
      projectName: params.project.name,
      kind: 'create_note',
      parentRelDir: params.project.inboxDir ?? '',
      fileName: doc.fileName,
      content: doc.content,
    });
  }

  markCaptured(nowDate.getTime());
  return { queuedOffline: true };
}
