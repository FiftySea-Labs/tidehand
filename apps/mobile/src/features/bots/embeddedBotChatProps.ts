import type React from 'react';
import type { StructuredContextRef } from '@tidehand/composer-kit';
export interface EmbeddedBotChatViewProps {
  botId: string;
  sessionId?: string;
  initialSend?: string;
  devMode?: string;
  openFilesParam?: string;
  inspectorParam?: string;
  /** Optional slots for embedding inside Projects (omits full-screen header/scrim when embedded). */
  embedded?: boolean;
  projectId?: string;
  extraContextRefs?: readonly StructuredContextRef[];
  composerCollarSlot?: React.ReactNode | ((focused: boolean) => React.ReactNode);
  quickActionsSlot?: React.ReactNode;
  rolloverNoticeSlot?: React.ReactNode;
  emptyStateSlot?: React.ReactNode;
  onSessionResolved?: (
    sessionId: string,
    meta?: { rolledOverFromSessionId?: string; rolloverReason?: 'daily_idle' | 'context_threshold' },
  ) => void;
  onRegisterDraftSetter?: (setter: (value: string) => void) => void;
  onOpenPdfCitation?: (cite: { fileName?: string; page: number; endPage?: number }) => void;
  onOpenLocalPath?: (path: string) => Promise<boolean> | boolean;
}
