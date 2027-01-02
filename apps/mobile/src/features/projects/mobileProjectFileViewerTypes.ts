import type { MobileResolvedLocalImage } from '../../components/rich-content/MobileMarkdownImage';
import type { MobileLanguage } from '../../i18n';
import type { MobileTheme } from '../../theme/tokens';
import type { MobileProjectSaveResult } from './editor/mobileEditorDomainHelpers';
import type { MobilePropertyFieldSchema } from './editor/MobileFrontmatterEditor';
import type { MobileProjectDocTab } from './navigation/useMobileProjectTabs';
import type {
  MobileProjectBacklinkEntry,
  MobileProjectConversationSummary,
  MobileProjectDirResponse,
  MobileProjectFileReadResult,
  MobileProjectFrontmatterValue,
} from './projectClient';
import type { ProjectCacheSecurityFence } from './projectOfflineCache';
import type {
  MobileProjectHtmlRenderResult,
  MobileProjectOcrPdfPagesResult,
  MobileProjectPdfAnnotation,
  MobileProjectPdfHighlightColor,
  MobileProjectPdfHighlightRect,
  MobileProjectPdfInfoResult,
  MobileProjectRichPreviewResult,
  MobileProjectSpreadsheetCellReadResult,
  MobileProjectSpreadsheetEditCellResult,
  MobileProjectSpreadsheetSheetResult,
} from './projectMediaClient';

export interface MobileProjectFileViewerProps {
  theme: MobileTheme;
  language: MobileLanguage;
  scopeKey?: string;
  hostId?: string;
  cacheFence?: ProjectCacheSecurityFence | null;
  projectId?: string;
  projectName?: string;
  file: MobileProjectFileReadResult;
  zenMode?: boolean;
  tabs?: readonly MobileProjectDocTab[];
  closedTabs?: readonly string[];
  secondaryRelPath?: string | null;
  canDualDocSplit?: boolean;
  dualDocRatio?: number;
  pdfNotesWidth?: number;
  contextRailOpen?: boolean;
  showDockedContextRail?: boolean;
  showContextAsSheet?: boolean;
  contextRailWidth?: number;
  supportsV10?: boolean;
  fsRevision?: unknown;
  canHistoryBack?: boolean;
  canHistoryForward?: boolean;
  historyBackName?: string;
  historyForwardName?: string;
  onHistoryBack?: () => void;
  onHistoryForward?: () => void;
  onSelectTab?: (relPath: string) => void;
  onCloseTab?: (relPath: string) => void;
  onOpenSecondary?: (relPath: string) => void;
  onCloseSecondary?: () => void;
  onCloseOtherTabs?: (keepRelPath: string) => void;
  onCloseTabsToRight?: (anchorRelPath: string) => void;
  onCloseAllTabs?: () => void;
  onReopenClosedTab?: () => void;
  onChangeDualDocRatio?: (nextRatio: number) => void;
  onChangePdfNotesWidth?: (nextWidth: number) => void;
  onToggleContextRail?: () => void;
  onReloadCurrentFile?: () => void;
  onOpenFileAtLine?: (relPath: string, lineNumber?: number) => void;
  onListDir?: (relDir: string) => Promise<MobileProjectDirResponse>;
  onOpenFolderView?: (relDir: string) => void;
  onRevealInTree?: (relPath: string) => void;
  onCreateInDir?: (relDir: string) => void;
  onRenameCurrentFile?: () => void;
  onQuoteCurrentDocInChat?: () => void;
  padShowSplitChat?: boolean;
  padChatFloating?: boolean;
  floatingChatClearance?: boolean;
  dailyNoteEnabled?: boolean;
  onExtractSelectionToNewNote?: (params: {
    parentRelDir: string;
    fileName: string;
    content: string;
  }) => Promise<{ relPath: string } | null>;
  onAppendSelectionToDaily?: (selectedText: string) => Promise<void>;
  onFactCheckSelection?: (selectedText: string) => void;
  transcribeProgress?: {
    relPath: string;
    completedSegments: number;
    totalSegments: number;
    percent: number;
  };
  schemaFields?: readonly MobilePropertyFieldSchema[];
  backlinks?: MobileProjectBacklinkEntry[];
  offlineCached?: boolean;
  relatedConversations: MobileProjectConversationSummary[];
  canEdit: boolean;
  canInsertImage?: boolean;
  supportsV2?: boolean;
  supportsV9?: boolean;
  isOnline?: boolean;
  uploadingImage?: boolean;
  isOwner?: boolean;
  isWide?: boolean;
  isFocused?: boolean;
  saving: boolean;
  resetEditSeq?: number;
  targetPage?: number;
  targetPageSeq?: number;
  targetLine?: number;
  targetLineEnd?: number;
  targetLineSeq?: number;
  splitToggleLabel?: string;
  onToggleSplit?: () => void;
  onBack: () => void;
  onSaveContent: (content: string, baseSha256: string) => Promise<boolean | MobileProjectSaveResult>;
  onRegisterLeaveGuard?: (guard: ((proceed: () => void) => void) | null) => void;
  onPatchFrontmatter?: (
    patch: Record<string, MobileProjectFrontmatterValue | null>,
    targetRelPath?: string,
  ) => Promise<boolean | undefined>;
  onPickInsertImage?: (source: 'camera' | 'photos') => Promise<string | null>;
  onResolveLocalImage?: (path: string) => Promise<MobileResolvedLocalImage | null>;
  onOpenDraftConflict?: (localDraft: string) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onToggleTaskCheckbox?: (taskIndex: number) => void;
  onOpenCompanionNotes?: (relPath: string, exists: boolean) => void;
  onDownloadProjectPdf?: (relPath: string, onProgress: (percent: number) => void) => Promise<{ localUri: string }>;
  onDownloadProjectMedia?: (relPath: string, onProgress: (percent: number) => void) => Promise<{ localUri: string }>;
  onLoadPdfInfo?: (relPath: string) => Promise<MobileProjectPdfInfoResult>;
  pdfAnnotations?: readonly MobileProjectPdfAnnotation[];
  onCreatePdfHighlight?: (params: {
    page: number;
    quote: string;
    rects: MobileProjectPdfHighlightRect[];
    color: MobileProjectPdfHighlightColor;
  }) => Promise<void>;
  onUpdatePdfHighlight?: (
    ann: MobileProjectPdfAnnotation,
    patch: { color?: MobileProjectPdfHighlightColor; note?: string; syncToCompanionNotes?: boolean },
  ) => Promise<void>;
  onDeletePdfHighlight?: (ann: MobileProjectPdfAnnotation) => Promise<void>;
  onOcrPdfPages?: (relPath: string, pages: number[]) => Promise<MobileProjectOcrPdfPagesResult>;
  onExtractPdfTableWithAi?: (relPath: string, page: number) => void;
  onAskPdfPrompt?: (prompt: string) => void;
  onAnalyzeImage?: (relPath: string) => Promise<{ companionNotesRelPath: string }>;
  onTranscribeAudio?: (relPath: string) => Promise<{ companionNotesRelPath: string }>;
  onLoadRichPreview?: (relPath: string, sheet?: string, chapter?: number) => Promise<MobileProjectRichPreviewResult>;
  onReadSpreadsheetSheet?: (relPath: string, sheetIndex?: number) => Promise<MobileProjectSpreadsheetSheetResult>;
  onReadSpreadsheetCell?: (
    relPath: string,
    sheetIndex: number,
    row: number,
    col: number,
  ) => Promise<MobileProjectSpreadsheetCellReadResult>;
  onEditSpreadsheetCell?: (params: {
    relPath: string;
    sheetIndex: number;
    row: number;
    col: number;
    input: string;
    expectedSha256: string;
  }) => Promise<MobileProjectSpreadsheetEditCellResult>;
  onRenderHtml?: (relPath: string, draftHtml?: string) => Promise<MobileProjectHtmlRenderResult>;
  onSearchWikiTargets?: (query: string) => Promise<Array<{ relPath: string; title: string }>>;
  onRunAiInlineEdit?: (params: {
    relPath: string;
    selectionText: string;
    instruction: string;
    prefixContext?: string;
    suffixContext?: string;
    requestId: string;
  }) => Promise<{ rewrittenText: string }>;
  onCancelAiInlineEdit?: (requestId: string) => Promise<void>;
  onAskAiSelection?: (selectedText: string) => void;
  onReadCompanionNotes?: (relPath: string) => Promise<MobileProjectFileReadResult | null>;
  onSaveCompanionNotes?: (
    relPath: string,
    content: string,
    expectedSha256?: string,
  ) => Promise<boolean | { ok: boolean; sha256?: string; content?: string }>;
  onOpenPdfCitation?: (cite: { fileName?: string; page: number; endPage?: number }) => void;
  onOpenWikiLink?: (target: string) => void;
  onOpenLinkedFile?: (relPath: string) => void;
  onOpenSiblingFile?: (relPath: string) => void;
  onRefreshDir?: () => Promise<void>;
  onSelectConversation: (conv: MobileProjectConversationSummary) => void;
}
