import type { EntityAvatarConfig } from '@tidehand/avatar-kit';
import type { RemoteRpcClient } from '@tidehand/remote-protocol';

export const MOBILE_LIBRARY_CATEGORIES = [
  'document',
  'pdf',
  'spreadsheet',
  'presentation',
  'image',
  'media',
  'other',
] as const;

export type MobileLibraryCategory = (typeof MOBILE_LIBRARY_CATEGORIES)[number];

export type MobileLibraryOrigin = 'upload' | 'deliverable' | 'generated' | 'annotation' | 'artifact' | 'workspace_doc';

export type MobileLibrarySourceKind = 'bot' | 'group' | 'flow';

export type MobileLibrarySortMode = 'newest' | 'largest' | 'name';

export type MobileLibraryEntryKind = 'attachment' | 'artifact' | 'workspace_doc';

export interface MobileLibraryProvenance {
  sourceKind: MobileLibrarySourceKind;
  sourceId: string;
  sourceName: string;
  sourceArchived?: boolean;
  sourceAvatar?: EntityAvatarConfig;
  sourceAvatarColor?: string;
  sessionId?: string;
  sessionTitle?: string;
  messageId?: string;
  runId?: string;
  runStatus?: string;
  workspaceRelPath?: string;
}

export interface MobileLibraryItem {
  id: string;
  entryKind: MobileLibraryEntryKind;
  origin: MobileLibraryOrigin;
  name: string;
  category: MobileLibraryCategory;
  mimeType: string;
  bytes: number;
  sha256: string;
  width?: number;
  height?: number;
  dangerous?: boolean;
  caption?: string;
  originalAttachmentId?: string;
  createdAt: number;
  status: 'available' | 'missing';
  provenance: MobileLibraryProvenance;
}

export interface MobileLibrarySourceFacet {
  kind: MobileLibrarySourceKind;
  id: string;
  name: string;
  count: number;
  archived?: boolean;
  avatar?: EntityAvatarConfig;
  avatarColor?: string;
}

export interface MobileLibraryListResponse {
  items: MobileLibraryItem[];
  nextCursor?: string;
  facets: {
    total: number;
    byCategory: Record<MobileLibraryCategory, number>;
    byOrigin: Partial<Record<MobileLibraryOrigin, number>>;
    sources: MobileLibrarySourceFacet[];
  };
}

export interface MobileLibraryPreviewSheetData {
  sheets: string[];
  activeSheet: string;
  rows: string[][];
  totalRows: number;
  truncated: boolean;
}

export interface MobileLibraryPreviewDocxData {
  paragraphs: string[];
  truncated: boolean;
}

export interface MobileLibraryPreviewPptxSlide {
  index: number;
  title: string;
  lines: string[];
}

export interface MobileLibraryPreviewPptxData {
  slides: MobileLibraryPreviewPptxSlide[];
  truncated: boolean;
}

export interface MobileLibraryPreviewPayload {
  item: MobileLibraryItem;
  previewKind: 'image' | 'pdf' | 'markdown' | 'text' | 'html' | 'sheet' | 'docx' | 'pptx' | 'unsupported';
  dataUrl?: string;
  text?: string;
  language?: string;
  truncated?: boolean;
  sheet?: MobileLibraryPreviewSheetData;
  docx?: MobileLibraryPreviewDocxData;
  pptx?: MobileLibraryPreviewPptxData;
  reason?: string;
}

export interface MobileLibraryStagedAttachment {
  id: string;
  name: string;
  mimeType: string;
  bytes: number;
  kind: string;
}

export interface MobileLibraryStageToTargetResult {
  targetKind: 'bot' | 'group';
  targetId: string;
  attachment: MobileLibraryStagedAttachment;
}

export interface MobileLibraryListParams {
  query?: string;
  sourceKind?: MobileLibrarySourceKind;
  sourceId?: string;
  origin?: MobileLibraryOrigin;
  category?: MobileLibraryCategory;
  includeWorkspaceDocs?: boolean;
  sort?: MobileLibrarySortMode;
  cursor?: string;
  limit?: number;
  refresh?: boolean;
}

export type MobileLibraryTimeBucket = 'today' | 'yesterday' | 'thisWeek' | 'earlier';

export interface MobileLibraryTimeGroup {
  bucket: MobileLibraryTimeBucket;
  items: MobileLibraryItem[];
}

export type ParsedLibraryRawId =
  | { kind: 'attachment'; attachmentId: string; owner?: { kind: 'bot' | 'flow'; id: string } }
  | { kind: 'artifact'; artifactId: string; runId: string }
  | { kind: 'workspace_doc'; botId: string; relPath?: string };

export function emptyMobileCategoryCounts(): Record<MobileLibraryCategory, number> {
  return {
    document: 0,
    pdf: 0,
    spreadsheet: 0,
    presentation: 0,
    image: 0,
    media: 0,
    other: 0,
  };
}

export async function listRemoteLibrary(
  client: RemoteRpcClient,
  params: MobileLibraryListParams = {},
): Promise<MobileLibraryListResponse> {
  const payload: Record<string, unknown> = {};
  if (params.query?.trim()) payload.query = params.query.trim();
  if (params.sourceKind) payload.sourceKind = params.sourceKind;
  if (params.sourceId) payload.sourceId = params.sourceId;
  if (params.origin) payload.origin = params.origin;
  if (params.category) payload.category = params.category;
  if (params.includeWorkspaceDocs !== undefined) payload.includeWorkspaceDocs = params.includeWorkspaceDocs;
  if (params.sort) payload.sort = params.sort;
  if (params.cursor) payload.cursor = params.cursor;
  if (params.limit !== undefined) payload.limit = params.limit;
  if (params.refresh) payload.refresh = true;

  const raw = await client.invoke<Partial<MobileLibraryListResponse>>('library.list', payload);
  return {
    items: Array.isArray(raw?.items) ? raw.items : [],
    ...(typeof raw?.nextCursor === 'string' && raw.nextCursor ? { nextCursor: raw.nextCursor } : {}),
    facets: {
      total: typeof raw?.facets?.total === 'number' ? raw.facets.total : 0,
      byCategory: {
        ...emptyMobileCategoryCounts(),
        ...(raw?.facets?.byCategory ?? {}),
      },
      byOrigin: raw?.facets?.byOrigin ?? {},
      sources: Array.isArray(raw?.facets?.sources) ? raw.facets.sources : [],
    },
  };
}

export async function getRemoteLibraryItem(client: RemoteRpcClient, itemId: string): Promise<MobileLibraryItem> {
  return client.invoke<MobileLibraryItem>('library.get', { itemId });
}

export async function previewRemoteLibraryItem(
  client: RemoteRpcClient,
  itemId: string,
  sheet?: string,
): Promise<MobileLibraryPreviewPayload> {
  return client.invoke<MobileLibraryPreviewPayload>('library.preview', {
    itemId,
    ...(sheet ? { sheet } : {}),
  });
}

export async function stageRemoteLibraryToBot(
  client: RemoteRpcClient,
  itemId: string,
  botId: string,
): Promise<MobileLibraryStageToTargetResult> {
  return client.invoke<MobileLibraryStageToTargetResult>('library.stageToTarget', {
    itemId,
    targetKind: 'bot',
    targetId: botId,
  });
}

export function formatLibraryBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb >= 100 ? Math.round(kb) : Math.round(kb * 10) / 10} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb >= 100 ? Math.round(mb) : Math.round(mb * 10) / 10} MB`;
  const gb = mb / 1024;
  return `${Math.round(gb * 10) / 10} GB`;
}

export function resolveLibraryTimeBucket(timestamp: number, nowMs = Date.now()): MobileLibraryTimeBucket {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return 'earlier';
  const now = new Date(nowMs);
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfYesterday = startOfToday - 86_400_000;
  const startOfWeek = startOfToday - 6 * 86_400_000;

  if (timestamp >= startOfToday) return 'today';
  if (timestamp >= startOfYesterday) return 'yesterday';
  if (timestamp >= startOfWeek) return 'thisWeek';
  return 'earlier';
}

export function groupLibraryItemsByTime(
  items: readonly MobileLibraryItem[],
  nowMs = Date.now(),
): MobileLibraryTimeGroup[] {
  const buckets: Record<MobileLibraryTimeBucket, MobileLibraryItem[]> = {
    today: [],
    yesterday: [],
    thisWeek: [],
    earlier: [],
  };
  for (const item of items) {
    buckets[resolveLibraryTimeBucket(item.createdAt, nowMs)].push(item);
  }
  const order: readonly MobileLibraryTimeBucket[] = ['today', 'yesterday', 'thisWeek', 'earlier'];
  const groups: MobileLibraryTimeGroup[] = [];
  for (const bucket of order) {
    if (buckets[bucket].length > 0) {
      groups.push({ bucket, items: buckets[bucket] });
    }
  }
  return groups;
}

export function formatLibraryRelativeTime(timestamp: number, locale: string, nowMs = Date.now()): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return '';
  const date = new Date(timestamp);
  const bucket = resolveLibraryTimeBucket(timestamp, nowMs);
  if (bucket === 'today') {
    return date.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
  }
  if (bucket === 'yesterday') {
    return date.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
  }
  if (bucket === 'thisWeek') {
    return date.toLocaleDateString(locale, { weekday: 'short', hour: '2-digit', minute: '2-digit' });
  }
  const sameYear = date.getFullYear() === new Date(nowMs).getFullYear();
  return date.toLocaleDateString(
    locale,
    sameYear ? { month: 'short', day: 'numeric' } : { year: 'numeric', month: 'short', day: 'numeric' },
  );
}

/**
 * Computes the deterministic Expo Router destination for jumping back to a
 * library item's provenance (BOT conversation, BOT workspace files, Group Chat,
 * or Flow Run Detail).
 */
export function resolveLibraryProvenanceRoute(item: MobileLibraryItem): string | null {
  const prov = item.provenance;
  const sourceId = prov.sourceId?.trim();
  if (!sourceId) return null;

  if (prov.sourceKind === 'flow') {
    if (prov.runId) {
      return `/flows/${encodeURIComponent(sourceId)}/runs/${encodeURIComponent(prov.runId)}`;
    }
    return `/flows/${encodeURIComponent(sourceId)}`;
  }

  if (prov.sourceKind === 'group') {
    if (prov.sessionId) {
      return `/groups/${encodeURIComponent(sourceId)}?sessionId=${encodeURIComponent(prov.sessionId)}`;
    }
    return `/groups/${encodeURIComponent(sourceId)}`;
  }

  // BOT source
  if (item.entryKind === 'workspace_doc') {
    return `/bots/${encodeURIComponent(sourceId)}?openFiles=1`;
  }
  if (prov.sessionId) {
    return `/bots/${encodeURIComponent(sourceId)}?sessionId=${encodeURIComponent(prov.sessionId)}`;
  }
  return `/bots/${encodeURIComponent(sourceId)}`;
}

/**
 * Extracts raw transfer identifiers from a LibraryItem so Mobile can pull full
 * encrypted bytes via `downloadAttachmentChunked` or `downloadArtifactChunked`.
 */
export function parseLibraryItemRawId(item: MobileLibraryItem): ParsedLibraryRawId | null {
  if (item.id.startsWith('att:')) {
    const attachmentId = item.id.slice(4).trim();
    if (!attachmentId) return null;
    const owner =
      item.provenance.sourceKind === 'bot' || item.provenance.sourceKind === 'flow'
        ? { kind: item.provenance.sourceKind, id: item.provenance.sourceId }
        : undefined;
    return { kind: 'attachment', attachmentId, ...(owner ? { owner } : {}) };
  }
  if (item.id.startsWith('art:')) {
    const artifactId = item.id.slice(4).trim();
    const runId = item.provenance.runId?.trim();
    if (!artifactId || !runId) return null;
    return { kind: 'artifact', artifactId, runId };
  }
  if (item.entryKind === 'workspace_doc' || item.id.startsWith('ws:')) {
    return {
      kind: 'workspace_doc',
      botId: item.provenance.sourceId,
      ...(item.provenance.workspaceRelPath ? { relPath: item.provenance.workspaceRelPath } : {}),
    };
  }
  return null;
}

export function canTransferDownloadLibraryItem(item: MobileLibraryItem, allowDownload: boolean): boolean {
  if (!allowDownload || item.status !== 'available') return false;
  const parsed = parseLibraryItemRawId(item);
  return parsed?.kind === 'attachment' || parsed?.kind === 'artifact';
}

export function extractDataUrlBase64(dataUrl: string | undefined): { mimeType: string; base64: string } | null {
  if (!dataUrl?.startsWith('data:')) return null;
  const marker = ';base64,';
  const idx = dataUrl.indexOf(marker);
  if (idx <= 5) return null;
  const mimeType = dataUrl.slice(5, idx).trim() || 'application/octet-stream';
  const base64 = dataUrl.slice(idx + marker.length).trim();
  if (!base64) return null;
  return { mimeType, base64 };
}

export function sanitizeCacheFileName(name: string, fallback = 'library-file'): string {
  const base = name.split(/[\\/]/).pop()?.trim() ?? '';
  const safe = base.replace(/[^a-zA-Z0-9._\-\u4e00-\u9fa5]/g, '_').replace(/^\.+/, '');
  return safe.slice(0, 100) || fallback;
}
