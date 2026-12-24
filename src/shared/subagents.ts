import type { Data, Item, RunErrorDetail } from './host-primitives';

export type SubagentPreset = 'researcher' | 'reviewer' | 'planner' | 'worker';

export type SubagentToolProfile = 'none' | 'web_only' | 'workspace_read' | 'research' | 'workspace_write' | 'inherit';

export type SubagentContextMode = 'fresh' | 'parent_summary';

export type SubagentModelTier = 'subagent_default' | 'fast' | 'inherit';

export type SubagentEffortTier = 'low' | 'medium' | 'high';

export type SubagentExecutionMode = 'sync' | 'async';

export type SubagentIsolationMode = 'auto' | 'inherit' | 'worktree';

export type SubagentNotificationTier = 'L0_silent' | 'L1_ambient' | 'L2_interrupt';

export type AsyncTaskKind = 'bot_delegation' | 'side_task' | 'subagent';

export type SubagentDeliveryCheckKind =
  | 'non_empty_output'
  | 'expected_files'
  | 'write_activity'
  | 'placeholder_scan'
  | 'truncation_guard';

export interface SubagentDeliveryCheckResult {
  passed: boolean;
  checksRun: SubagentDeliveryCheckKind[];
  missingDeliverables?: string[];
  emptyWriteWarning?: boolean;
  suspiciousPlaceholders?: string[];
  truncatedOutput?: boolean;
  autoReworkAttempted?: boolean;
  summaryLine: string;
}

export type SubagentWorktreeState =
  | 'provisioning'
  | 'active'
  | 'ready_to_merge'
  | 'conflict'
  | 'merged'
  | 'retained'
  | 'discarded'
  | 'cleaned_empty'
  | 'failed';

export interface SubagentWorktreeFileStat {
  path: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  insertions: number;
  deletions: number;
}

export interface SubagentWorktreeMeta {
  path: string;
  branch: string;
  baseRef: string;
  baseHead: string;
  state: SubagentWorktreeState;
  dependencyMode?: 'cow' | 'symlink' | 'none';
  hydratedIncludeFiles?: string[];
  filesChanged: number;
  insertions: number;
  deletions: number;
  canCleanMerge?: boolean;
  conflictFiles?: string[];
  files?: SubagentWorktreeFileStat[];
  mergedAt?: number;
  mergeStrategy?: 'squash' | 'merge';
  savepointRef?: string;
}

export interface SubagentRuntimePolicy {
  toolProfile: SubagentToolProfile;
  readOnlyOnly: boolean;
  mountWorkspace: boolean;
  allowedTools?: string[];
  disallowedTools?: string[];
  hasCustomToolFilter: boolean;
}

export interface SubagentConfigOrigin {
  subagentId: string;
  batchId: string;
  role: string;
  preset?: SubagentPreset;
  instructions?: string;
  toolProfile: SubagentToolProfile;
  contextMode: SubagentContextMode;
  includeWorkspaceDocs: boolean;
  modelTier: SubagentModelTier;
  requestedHarness?: string;
  requestedModel?: string;
  requestedRouteId?: string;
  isolation?: SubagentIsolationMode;
  baseRef?: string;
  expectedDeliverables?: string[];
  effort?: SubagentEffortTier;
  maxSteps: number;
  maxOutputChars: number;
  timeoutSeconds: number;
  mode: SubagentExecutionMode;
}

export interface RunStepSubagentMeta {
  subagentId: string;
  batchId: string;
  childRunId: string;
  role: string;
  preset?: SubagentPreset;
  toolProfile: SubagentToolProfile;
  mode: SubagentExecutionMode;
  readOnly: boolean;
  harnessKind?: string;
  modelId?: string;
  stepsCount?: number;
  maxSteps?: number;
  latestActivity?: string;
  waitingAttentionId?: string;
  deliveryCheckPassed?: boolean;
  deliveryCheckSummary?: string;
  reworkAttempted?: boolean;
  worktreeBranch?: string;
  worktreeState?: SubagentWorktreeState;
  worktreeFilesChanged?: number;
  worktreeInsertions?: number;
  worktreeDeletions?: number;
  worktreeCanCleanMerge?: boolean;
  worktreeConflictCount?: number;
  worktreeConflictFiles?: string[];
  stepLimitReached?: boolean;
  timedOut?: boolean;
}

export interface SubagentExecutionRecord extends Item {
  id: string;
  batchId: string;
  parentBotId: string;
  parentSessionId?: string;
  parentRunId: string;
  childRunId: string;
  role: string;
  preset?: SubagentPreset;
  toolProfile: SubagentToolProfile;
  readOnly: boolean;
  mode: SubagentExecutionMode;
  modelTier: SubagentModelTier;
  harnessKind?: string;
  requestedHarness?: string;
  requestedModel?: string;
  requestedRouteId?: string;
  effort?: SubagentEffortTier;
  maxSteps: number;
  stepsCount?: number;
  status: string;
  requestSummary: string;
  resultExcerpt?: string;
  modelId?: string;
  waitingAttentionId?: string;
  deliveryCheck?: SubagentDeliveryCheckResult;
  reworkAttempted?: boolean;
  worktree?: SubagentWorktreeMeta;
  inputTokens?: number;
  outputTokens?: number;
  durationMs?: number;
  stepLimitReached?: boolean;
  timedOut?: boolean;
  error?: string;
  errorDetail?: RunErrorDetail;
  createdAt: number;
  updatedAt: number;
  endedAt?: number;
  configSnapshot?: Data;
}
