import { parseSubagentStepMeta, type OverlaySubagentMeta } from '@tidehand/remote-protocol';
import type { MobileRunErrorDetail } from './botChatStore';

export interface MobileAsyncBotTask {
  id: string;
  parentBotId: string;
  parentSessionId?: string;
  parentRunId: string;
  targetBotId: string;
  targetBotName: string;
  childRunId: string;
  requestSummary: string;
  taskKind?: 'bot_delegation' | 'side_task' | 'subagent';
  subagentRole?: string;
  currentStepSummary?: string;
  status: string;
  createdAt: number;
  updatedAt: number;
  endedAt?: number;
  durationMs?: number;
  resultExcerpt?: string;
  error?: string;
  errorDetail?: MobileRunErrorDetail;
  needsVerification?: boolean;
}

export type MobileStepSubagentMeta = OverlaySubagentMeta;

export interface MobileSubagentSheetItem {
  id: string;
  title: string;
  status: string;
  summary?: string;
  error?: string;
  errorDetail?: string;
  subagent: MobileStepSubagentMeta;
}

export function extractMobileSubagentMeta(raw: unknown): MobileStepSubagentMeta | undefined {
  return parseSubagentStepMeta(raw);
}
