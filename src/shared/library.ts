import type { EntityAvatarConfig } from '@tidehand/avatar-kit';
import type { AttachmentMeta } from './host-primitives';
import type { Run } from './host-run';

export const LIBRARY_CATEGORIES = [
  'document',
  'pdf',
  'spreadsheet',
  'presentation',
  'image',
  'media',
  'other',
] as const;

export type LibraryCategory = (typeof LIBRARY_CATEGORIES)[number];

export type LibraryOrigin = 'upload' | 'deliverable' | 'generated' | 'annotation' | 'artifact' | 'workspace_doc';

export type LibrarySourceKind = 'bot' | 'group' | 'flow';

export type LibrarySortMode = 'newest' | 'largest' | 'name';

export type LibraryEntryKind = 'attachment' | 'artifact' | 'workspace_doc';

export interface LibraryProvenance {
  sourceKind: LibrarySourceKind;
  sourceId: string;
  sourceName: string;
  sourceArchived?: boolean;
  sourceAvatar?: EntityAvatarConfig;
  sourceAvatarColor?: string;
  sessionId?: string;
  sessionTitle?: string;
  messageId?: string;
  runId?: string;
  runStatus?: Run['status'];
  workspaceRelPath?: string;
}

export interface LibraryItem {
  id: string;
  entryKind: LibraryEntryKind;
  origin: LibraryOrigin;
  name: string;
  category: LibraryCategory;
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
  provenance: LibraryProvenance;
}

export interface LibrarySourceFacet {
  kind: LibrarySourceKind;
  id: string;
  name: string;
  count: number;
  archived?: boolean;
  avatar?: EntityAvatarConfig;
  avatarColor?: string;
}

export interface LibraryListResponse {
  items: LibraryItem[];
  nextCursor?: string;
  facets: {
    total: number;
    byCategory: Record<LibraryCategory, number>;
    byOrigin: Partial<Record<LibraryOrigin, number>>;
    sources: LibrarySourceFacet[];
  };
}

export interface LibraryPreviewSheetData {
  sheets: string[];
  activeSheet: string;
  rows: string[][];
  totalRows: number;
  truncated: boolean;
}

export type LibraryPreviewDocxBlock =
  | { kind: 'heading'; level: 1 | 2 | 3 | 4 | 5 | 6; text: string }
  | { kind: 'paragraph'; text: string; listLevel?: number }
  | { kind: 'table'; rows: string[][]; hasHeaderRow?: boolean }
  | { kind: 'comment'; author?: string; text: string };

export interface LibraryPreviewDocxData {
  paragraphs: string[];
  truncated: boolean;
  totalBlocks?: number;
  blocks?: LibraryPreviewDocxBlock[];
}

export interface LibraryPreviewPptxSlide {
  index: number;
  title: string;
  lines: string[];
  tables?: string[][][];
  notes?: string;
  imageCount?: number;
}

export interface LibraryPreviewPptxData {
  slides: LibraryPreviewPptxSlide[];
  truncated: boolean;
  totalSlides?: number;
}

export type LibraryPreviewEpubBlock =
  | { kind: 'heading'; level: 1 | 2 | 3 | 4 | 5 | 6; text: string }
  | { kind: 'paragraph'; text: string }
  | { kind: 'blockquote'; text: string }
  | { kind: 'list_item'; text: string; depth?: number }
  | { kind: 'table'; rows: string[][]; hasHeaderRow?: boolean }
  | { kind: 'code'; text: string };

export interface LibraryPreviewEpubTocItem {
  title: string;
  chapterIndex: number;
  depth: number;
}

export interface LibraryPreviewEpubData {
  title: string;
  author?: string;
  language?: string;
  totalChapters: number;
  activeChapter: number;
  chapterTitle: string;
  toc: LibraryPreviewEpubTocItem[];
  blocks: LibraryPreviewEpubBlock[];
  truncated: boolean;
}

export type LibraryPreviewPayload = {
  item: LibraryItem;
  previewKind:
    | 'image'
    | 'video'
    | 'audio'
    | 'pdf'
    | 'epub'
    | 'markdown'
    | 'text'
    | 'html'
    | 'sheet'
    | 'docx'
    | 'pptx'
    | 'unsupported';
  dataUrl?: string;
  previewUrl?: string;
  text?: string;
  language?: string;
  truncated?: boolean;
  sheet?: LibraryPreviewSheetData;
  docx?: LibraryPreviewDocxData;
  pptx?: LibraryPreviewPptxData;
  epub?: LibraryPreviewEpubData;
  reason?: string;
};

export interface LibraryStageToTargetResult {
  targetKind: 'bot' | 'group';
  targetId: string;
  attachment: AttachmentMeta;
}

const DOCUMENT_EXTS = new Set(['.md', '.markdown', '.docx', '.doc', '.epub', '.txt', '.rtf', '.pages']);
const SPREADSHEET_EXTS = new Set(['.xlsx', '.xls', '.csv', '.tsv', '.numbers']);
const PRESENTATION_EXTS = new Set(['.pptx', '.ppt', '.key']);
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif', '.svg']);
const MEDIA_EXTS = new Set(['.mp4', '.mov', '.webm', '.m4v', '.mp3', '.wav', '.m4a', '.ogg', '.flac']);

const WORKSPACE_LIBRARY_WHITELIST_EXTS = new Set([
  '.md',
  '.markdown',
  '.txt',
  '.pdf',
  '.epub',
  '.docx',
  '.xlsx',
  '.pptx',
  '.csv',
  '.tsv',
  '.rtf',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.svg',
  '.mp3',
  '.wav',
  '.m4a',
  '.mp4',
  '.mov',
  '.webm',
  '.html',
  '.htm',
  '.zip',
]);

function extractLowerExt(name: string): string {
  const clean = name.trim();
  const dot = clean.lastIndexOf('.');
  if (dot <= 0 || dot === clean.length - 1) return '';
  return clean.slice(dot).toLowerCase();
}

export function classifyLibraryCategory(name: string, mimeType?: string): LibraryCategory {
  const ext = extractLowerExt(name);
  const mime = (mimeType ?? '').toLowerCase();

  if (ext === '.pdf' || mime === 'application/pdf') return 'pdf';
  if (IMAGE_EXTS.has(ext) || mime.startsWith('image/')) return 'image';
  if (MEDIA_EXTS.has(ext) || mime.startsWith('video/') || mime.startsWith('audio/')) return 'media';
  if (
    SPREADSHEET_EXTS.has(ext) ||
    mime === 'text/csv' ||
    mime === 'text/tab-separated-values' ||
    mime.includes('spreadsheetml') ||
    mime === 'application/vnd.ms-excel'
  ) {
    return 'spreadsheet';
  }
  if (PRESENTATION_EXTS.has(ext) || mime.includes('presentationml') || mime === 'application/vnd.ms-powerpoint') {
    return 'presentation';
  }
  if (
    DOCUMENT_EXTS.has(ext) ||
    mime === 'text/markdown' ||
    mime === 'text/plain' ||
    mime === 'application/epub+zip' ||
    mime.includes('wordprocessingml') ||
    mime === 'application/msword' ||
    mime === 'application/rtf'
  ) {
    return 'document';
  }
  return 'other';
}

export function isWorkspaceLibraryWhitelistFile(name: string): boolean {
  const ext = extractLowerExt(name);
  return Boolean(ext && WORKSPACE_LIBRARY_WHITELIST_EXTS.has(ext));
}

export function emptyCategoryCounts(): Record<LibraryCategory, number> {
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
