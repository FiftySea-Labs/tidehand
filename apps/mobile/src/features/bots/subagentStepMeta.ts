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

export interface MobileStepSubagentMeta {
  subagentId: string;
  batchId: string;
  childRunId: string;
  role: string;
  preset?: string;
  toolProfile: string;
  mode: 'sync' | 'async';
  readOnly: boolean;
  modelId?: string;
  stepsCount?: number;
  maxSteps?: number;
  latestActivity?: string;
  stepLimitReached?: boolean;
  timedOut?: boolean;
}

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
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const subagentId = typeof obj.subagentId === 'string' && obj.subagentId.trim() ? obj.subagentId.trim() : '';
  const batchId = typeof obj.batchId === 'string' && obj.batchId.trim() ? obj.batchId.trim() : '';
  const childRunId = typeof obj.childRunId === 'string' && obj.childRunId.trim() ? obj.childRunId.trim() : '';
  const role = typeof obj.role === 'string' && obj.role.trim() ? obj.role.trim() : '';
  if (!subagentId || !batchId || !childRunId || !role) return undefined;
  return {
    subagentId,
    batchId,
    childRunId,
    role,
    ...(typeof obj.preset === 'string' && obj.preset.trim() ? { preset: obj.preset.trim() } : {}),
    toolProfile: typeof obj.toolProfile === 'string' && obj.toolProfile.trim() ? obj.toolProfile.trim() : 'research',
    mode: obj.mode === 'async' ? 'async' : 'sync',
    readOnly: obj.readOnly === true,
    ...(typeof obj.modelId === 'string' && obj.modelId.trim() ? { modelId: obj.modelId.trim() } : {}),
    ...(typeof obj.stepsCount === 'number' && Number.isFinite(obj.stepsCount) ? { stepsCount: obj.stepsCount } : {}),
    ...(typeof obj.maxSteps === 'number' && Number.isFinite(obj.maxSteps) ? { maxSteps: obj.maxSteps } : {}),
    ...(typeof obj.latestActivity === 'string' && obj.latestActivity.trim()
      ? { latestActivity: obj.latestActivity.trim() }
      : {}),
    ...(obj.stepLimitReached === true ? { stepLimitReached: true } : {}),
    ...(obj.timedOut === true ? { timedOut: true } : {}),
  };
}
