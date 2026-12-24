import type { Data, Item, RunErrorDetail } from './host-primitives';

export type SubagentPreset = 'researcher' | 'reviewer' | 'planner' | 'worker';

export type SubagentToolProfile = 'none' | 'web_only' | 'workspace_read' | 'research' | 'workspace_write' | 'inherit';

export type SubagentContextMode = 'fresh' | 'parent_summary';

export type SubagentModelTier = 'subagent_default' | 'fast' | 'inherit';

export type SubagentEffortTier = 'low' | 'medium' | 'high';

export type SubagentExecutionMode = 'sync' | 'async';

export type AsyncTaskKind = 'bot_delegation' | 'side_task' | 'subagent';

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
  modelId?: string;
  stepsCount?: number;
  maxSteps?: number;
  latestActivity?: string;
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
  effort?: SubagentEffortTier;
  maxSteps: number;
  stepsCount?: number;
  status: string;
  requestSummary: string;
  resultExcerpt?: string;
  modelId?: string;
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
