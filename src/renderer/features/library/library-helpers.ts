import type { DesktopTranslate } from '@tidehand/i18n/desktop';
import type { AttachmentMeta } from '../../../shared/host';
import type { LibraryCategory, LibraryItem } from '../../../shared/library';
import type { IconName } from '../../ui/icons';

export const JUMP_MESSAGE_STORAGE_KEY = 'tidehand:jump-message';
export const COMPOSER_HANDOFF_STORAGE_KEY = 'tidehand:composer-handoff';
export const OPEN_INSPECTOR_FILES_STORAGE_KEY = 'tidehand:open-inspector-files';

export interface ComposerHandoffPayload {
  botId: string;
  sessionId?: string;
  attachment: AttachmentMeta;
  note?: string;
}

export function categoryIcon(category: LibraryCategory): IconName {
  switch (category) {
    case 'pdf':
      return 'filePdf';
    case 'image':
      return 'image';
    case 'media':
      return 'film';
    case 'spreadsheet':
      return 'grid';
    case 'presentation':
      return 'monitor';
    case 'document':
      return 'file';
    case 'other':
      return 'attachment';
  }
}

export function formatShortRunId(runId: string): string {
  return runId.replace(/^run[-_]/i, '').slice(0, 8) || runId.slice(0, 8);
}

export function formatLibraryBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatLibraryTime(ts: number, locale: string): string {
  if (!ts) return '';
  const date = new Date(ts);
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
  if (sameDay) {
    return date.toLocaleTimeString(locale, {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  }
  return date.toLocaleDateString(locale, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

export type LibraryDayBucket = 'today' | 'yesterday' | 'thisWeek' | 'earlier';

export function classifyDayBucket(ts: number, nowMs = Date.now()): LibraryDayBucket {
  const now = new Date(nowMs);
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfYesterday = startOfToday - 24 * 60 * 60 * 1000;
  const startOfWeek = startOfToday - 6 * 24 * 60 * 60 * 1000;
  if (ts >= startOfToday) return 'today';
  if (ts >= startOfYesterday) return 'yesterday';
  if (ts >= startOfWeek) return 'thisWeek';
  return 'earlier';
}

export function groupItemsByDay(
  items: readonly LibraryItem[],
  t: DesktopTranslate,
): Array<{ bucket: LibraryDayBucket; label: string; items: LibraryItem[] }> {
  const buckets: Record<LibraryDayBucket, LibraryItem[]> = {
    today: [],
    yesterday: [],
    thisWeek: [],
    earlier: [],
  };
  const nowMs = Date.now();
  for (const item of items) {
    buckets[classifyDayBucket(item.createdAt, nowMs)].push(item);
  }
  const order: LibraryDayBucket[] = ['today', 'yesterday', 'thisWeek', 'earlier'];
  const labels: Record<LibraryDayBucket, string> = {
    today: t('desktop.library.group.today'),
    yesterday: t('desktop.library.group.yesterday'),
    thisWeek: t('desktop.library.group.thisWeek'),
    earlier: t('desktop.library.group.earlier'),
  };
  return order
    .filter((bucket) => buckets[bucket].length > 0)
    .map((bucket) => ({
      bucket,
      label: labels[bucket],
      items: buckets[bucket],
    }));
}

export function originBadgeLabel(item: LibraryItem, t: DesktopTranslate): string {
  if (item.origin === 'deliverable' && item.provenance.sourceKind === 'flow') {
    return t('desktop.library.badge.flowDeliverable');
  }
  switch (item.origin) {
    case 'deliverable':
      return t('desktop.library.badge.deliverable');
    case 'upload':
      return t('desktop.library.badge.upload');
    case 'generated':
      return t('desktop.library.badge.generated');
    case 'annotation':
      return t('desktop.library.badge.annotation');
    case 'artifact':
      return t('desktop.library.badge.artifact');
    case 'workspace_doc':
      return t('desktop.library.badge.workspace_doc');
  }
}

export function resolveProvenancePath(item: LibraryItem): string {
  const { provenance } = item;
  if (provenance.sourceKind === 'flow') {
    if (provenance.runId) return `flows/${provenance.sourceId}/runs/${provenance.runId}`;
    return `flows/${provenance.sourceId}`;
  }
  if (provenance.sourceKind === 'group') {
    if (provenance.sessionId) return `groups/${provenance.sourceId}/${provenance.sessionId}`;
    return `groups/${provenance.sourceId}`;
  }
  if (provenance.sessionId) return `bots/${provenance.sourceId}/${provenance.sessionId}`;
  return `bots/${provenance.sourceId}`;
}

export function prepareProvenanceJump(item: LibraryItem): string {
  const targetPath = resolveProvenancePath(item);
  try {
    if (item.provenance.messageId) {
      sessionStorage.setItem(JUMP_MESSAGE_STORAGE_KEY, item.provenance.messageId);
    }
    if (item.entryKind === 'workspace_doc') {
      sessionStorage.setItem(OPEN_INSPECTOR_FILES_STORAGE_KEY, item.provenance.sourceId);
    }
  } catch {
    // Ignore storage restrictions.
  }
  return targetPath;
}

export function stashComposerHandoff(payload: ComposerHandoffPayload): void {
  try {
    sessionStorage.setItem(COMPOSER_HANDOFF_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage restrictions.
  }
}

export function consumeComposerHandoff(botId: string, sessionId?: string): ComposerHandoffPayload | undefined {
  try {
    const raw = sessionStorage.getItem(COMPOSER_HANDOFF_STORAGE_KEY);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as ComposerHandoffPayload;
    if (!parsed || parsed.botId !== botId || !parsed.attachment?.id) return undefined;
    if (parsed.sessionId && sessionId && parsed.sessionId !== sessionId) return undefined;
    sessionStorage.removeItem(COMPOSER_HANDOFF_STORAGE_KEY);
    return parsed;
  } catch {
    return undefined;
  }
}

export function scheduleJumpMessage(messageId: string): void {
  try {
    sessionStorage.setItem(JUMP_MESSAGE_STORAGE_KEY, messageId);
  } catch {
    // Ignore storage restrictions.
  }
}

export function peekJumpMessage(): string | undefined {
  try {
    return sessionStorage.getItem(JUMP_MESSAGE_STORAGE_KEY) || undefined;
  } catch {
    return undefined;
  }
}

export function consumeJumpMessageIf(predicate: (messageId: string) => boolean): string | undefined {
  try {
    const id = sessionStorage.getItem(JUMP_MESSAGE_STORAGE_KEY);
    if (!id || !predicate(id)) return undefined;
    sessionStorage.removeItem(JUMP_MESSAGE_STORAGE_KEY);
    return id;
  } catch {
    return undefined;
  }
}

export function consumeJumpMessage(): string | undefined {
  try {
    const id = sessionStorage.getItem(JUMP_MESSAGE_STORAGE_KEY);
    if (!id) return undefined;
    sessionStorage.removeItem(JUMP_MESSAGE_STORAGE_KEY);
    return id;
  } catch {
    return undefined;
  }
}

export function consumeOpenInspectorFiles(botId: string): boolean {
  try {
    const target = sessionStorage.getItem(OPEN_INSPECTOR_FILES_STORAGE_KEY);
    if (target !== botId) return false;
    sessionStorage.removeItem(OPEN_INSPECTOR_FILES_STORAGE_KEY);
    return true;
  } catch {
    return false;
  }
}
