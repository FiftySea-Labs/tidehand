import { parseSubagentStepMeta, type OverlaySubagentMeta } from '@tidehand/remote-protocol';
import type { MobileRunErrorDetail } from './botChatTypes';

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

export interface MobileSubagentInspectStep {
  id: string;
  name: string;
  label: string;
  status: string;
  summary?: string;
  error?: string;
  errorDetail?: unknown;
}

export interface MobileSubagentWorktreeFileStat {
  path: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  insertions: number;
  deletions: number;
}

export interface MobileSubagentWorktreeMeta {
  path: string;
  branch: string;
  baseRef: string;
  baseHead: string;
  state: string;
  filesChanged: number;
  insertions: number;
  deletions: number;
  canCleanMerge?: boolean;
  conflictFiles?: string[];
  files?: MobileSubagentWorktreeFileStat[];
  mergedAt?: number;
  mergeStrategy?: 'squash' | 'merge';
  savepointRef?: string;
}

export interface MobileSubagentDiffPayload {
  subagentId: string;
  childRunId: string;
  role: string;
  worktree: MobileSubagentWorktreeMeta;
  files: MobileSubagentWorktreeFileStat[];
  diff: string;
  diffTruncated: boolean;
}

export interface MobileSubagentInspectPayload {
  childRunId: string;
  execution?: {
    id: string;
    role: string;
    status: string;
    harnessKind?: string;
    modelId?: string;
    readOnly?: boolean;
    resultExcerpt?: string;
    reworkAttempted?: boolean;
    deliveryCheck?: {
      passed: boolean;
      summaryLine: string;
    };
    worktree?: MobileSubagentWorktreeMeta;
  };
  run?: {
    id: string;
    status: string;
    text?: string;
    error?: string;
    steps: MobileSubagentInspectStep[];
    actualModel?: { modelId?: string };
  };
  pendingAttention?: {
    id: string;
    kind?: string;
    title?: string;
    summary?: string;
    risk?: string;
  };
}

export type MobileSubagentInspectResult =
  | { readonly ok: true; readonly data: MobileSubagentInspectPayload }
  | { readonly ok: false; readonly retryable: boolean; readonly code?: string };

export function extractMobileSubagentMeta(raw: unknown): MobileStepSubagentMeta | undefined {
  return parseSubagentStepMeta(raw);
}
