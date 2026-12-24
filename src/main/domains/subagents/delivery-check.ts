import { existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import type { Run, RunStep } from '../../../shared/host';
import type {
  SubagentDeliveryCheckKind,
  SubagentDeliveryCheckResult,
  SubagentPreset,
  SubagentToolProfile,
} from '../../../shared/subagents';
import { within } from '../skills';

const WRITE_STEP_NAME_RE = /(?:write|edit|patch|create|save|apply|mkdir|move|delete|rm|run_shell|run_command|bash)/iu;
const CLAIMED_EDIT_RE =
  /\b(?:updated|modified|edited|created|wrote|implemented|fixed|added|saved|refactored)\b|\u5df2(?:\u4fee\u6539|\u66f4\u65b0|\u521b\u5efa|\u5199\u5165|\u5b9e\u73b0|\u4fee\u590d|\u65b0\u589e|\u4fdd\u5b58|\u91cd\u6784)/iu;
const PLACEHOLDER_PATTERNS: readonly { label: string; regex: RegExp }[] = [
  { label: 'TODO(implement)', regex: /\bTODO\s*\(\s*implement\s*\)/iu },
  { label: 'FIXME placeholder', regex: /\bFIXME\s*:\s*(?:implement|placeholder|stub)\b/iu },
  {
    label: 'omitted code placeholder',
    regex:
      /(?:\.\.\.\s*(?:rest of (?:file|code|implementation)|existing code unchanged)\s*\.\.\.|\/\/\s*\.\.\.\s*omitted)/iu,
  },
];
const MAX_SCAN_FILE_BYTES = 128 * 1024;

export interface ZeroTokenDeliveryCheckInput {
  readonly run: Run;
  readonly rawOutput: string;
  readonly toolProfile: SubagentToolProfile;
  readonly preset?: SubagentPreset;
  readonly readOnly: boolean;
  readonly workspacePath?: string;
  readonly expectedDeliverables?: readonly string[];
  readonly stepLimitReached: boolean;
  readonly timedOut: boolean;
  readonly autoReworkAttempted?: boolean;
}

/**
 * Line-by-line CommonMark fenced code block checker.
 * Tracks fence marker character (` or ~) and length (>=3) with 0..3 leading spaces so
 * inline triple-backtick mentions (e.g. `` `/```/g` ``) or nested fences never false-positive.
 */
function hasUnclosedCodeFence(text: string): boolean {
  let openChar: '`' | '~' | null = null;
  let openLen = 0;
  for (const rawLine of text.split(/\r?\n/)) {
    if (!openChar) {
      const openMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(rawLine);
      if (!openMatch) continue;
      const marker = openMatch[1]!;
      const info = openMatch[2] ?? '';
      if (marker[0] === '`' && info.includes('`')) continue;
      openChar = marker[0] as '`' | '~';
      openLen = marker.length;
    } else {
      const closeRe = openChar === '`' ? /^ {0,3}(`{3,})[ \t]*$/ : /^ {0,3}(~{3,})[ \t]*$/;
      const closeMatch = closeRe.exec(rawLine);
      if (closeMatch && closeMatch[1]!.length >= openLen) {
        openChar = null;
        openLen = 0;
      }
    }
  }
  return openChar !== null;
}

function hasAnyWriteStep(steps: readonly RunStep[] | undefined): boolean {
  if (!steps?.length) return false;
  return steps.some((step) => {
    if (step.status === 'failed') return false;
    return WRITE_STEP_NAME_RE.test(step.name) || WRITE_STEP_NAME_RE.test(step.label);
  });
}

function resolveDeliverablePath(workspacePath: string | undefined, rawPath: string): string | undefined {
  const trimmed = rawPath.trim();
  if (!trimmed) return undefined;
  if (isAbsolute(trimmed)) {
    if (workspacePath && !within(workspacePath, trimmed)) return undefined;
    return trimmed;
  }
  if (!workspacePath) return undefined;
  const candidate = resolve(workspacePath, trimmed);
  return within(workspacePath, candidate) ? candidate : undefined;
}

function scanPlaceholdersInText(text: string): string[] {
  const found: string[] = [];
  for (const { label, regex } of PLACEHOLDER_PATTERNS) {
    if (regex.test(text)) found.push(label);
  }
  return found;
}

/**
 * Deterministic, zero-token delivery verification run before settling a subagent.
 * Catches high-confidence incomplete deliveries (empty output, truncation, missing
 * expected deliverables, claimed edits with zero write tool activity, or obvious
 * placeholder stubs) without spending model tokens.
 */
export function runZeroTokenDeliveryCheck(input: ZeroTokenDeliveryCheckInput): SubagentDeliveryCheckResult {
  const checksRun: SubagentDeliveryCheckKind[] = ['non_empty_output', 'truncation_guard', 'placeholder_scan'];
  const missingDeliverables: string[] = [];
  const suspiciousPlaceholders = new Set<string>();

  const trimmed = input.rawOutput.trim();
  // Keep `stepLimitReached` separate from abnormal truncation so clean budget wrap-ups never trigger 2x rework.
  const truncatedOutput = input.timedOut || trimmed.length === 0 || hasUnclosedCodeFence(trimmed);

  for (const marker of scanPlaceholdersInText(trimmed)) {
    suspiciousPlaceholders.add(`output:${marker}`);
  }

  if (input.expectedDeliverables?.length) {
    checksRun.push('expected_files');
    for (const rel of input.expectedDeliverables) {
      const resolved = resolveDeliverablePath(input.workspacePath, rel);
      if (!resolved || !existsSync(resolved)) {
        missingDeliverables.push(rel);
        continue;
      }
      try {
        const st = statSync(resolved);
        if (st.isFile() && st.size <= MAX_SCAN_FILE_BYTES) {
          const content = readFileSync(resolved, 'utf8');
          for (const marker of scanPlaceholdersInText(content)) {
            suspiciousPlaceholders.add(`${rel}:${marker}`);
          }
        }
      } catch {
        // Ignore unreadable binary/permission edge cases during lightweight scan.
      }
    }
  }

  let emptyWriteWarning = false;
  if (!input.readOnly && (input.toolProfile === 'workspace_write' || input.preset === 'worker')) {
    checksRun.push('write_activity');
    if (trimmed.length > 0 && CLAIMED_EDIT_RE.test(trimmed) && !hasAnyWriteStep(input.run.steps)) {
      emptyWriteWarning = true;
    }
  }

  const issues: string[] = [];
  if (trimmed.length === 0) issues.push('empty output');
  else if (truncatedOutput) issues.push('truncated or budget-cutoff output');
  if (missingDeliverables.length > 0) issues.push(`missing deliverables: ${missingDeliverables.join(', ')}`);
  if (emptyWriteWarning) issues.push('claimed edits without observed write tool calls');
  if (suspiciousPlaceholders.size > 0) {
    issues.push(`placeholder markers: ${[...suspiciousPlaceholders].slice(0, 3).join(', ')}`);
  }

  const passed = issues.length === 0;
  return {
    passed,
    checksRun,
    ...(missingDeliverables.length > 0 ? { missingDeliverables } : {}),
    ...(emptyWriteWarning ? { emptyWriteWarning: true } : {}),
    ...(suspiciousPlaceholders.size > 0 ? { suspiciousPlaceholders: [...suspiciousPlaceholders] } : {}),
    ...(truncatedOutput ? { truncatedOutput: true } : {}),
    ...(input.autoReworkAttempted ? { autoReworkAttempted: true } : {}),
    summaryLine: passed ? 'Delivery check passed' : `Delivery check flagged: ${issues.join('; ')}`,
  };
}

/**
 * Decides whether a failed zero-token delivery check warrants a single L0 silent rework.
 * Restricted strictly to high-confidence hard defects so good results are never degraded.
 */
export function shouldTriggerSilentRework(params: {
  readonly check: SubagentDeliveryCheckResult;
  readonly reworkAttempt: number;
  readonly runStatus: string;
  readonly timedOut: boolean;
  readonly stepLimitReached?: boolean;
  readonly remainingBudgetMs: number;
}): boolean {
  if (params.reworkAttempt >= 1) return false;
  if (params.timedOut || params.stepLimitReached === true) return false;
  if (params.runStatus === 'cancelled' || params.runStatus === 'interrupted') return false;
  if (params.remainingBudgetMs < 15_000) return false;
  if (params.check.passed) return false;

  const hasHardDefect =
    Boolean(params.check.missingDeliverables?.length) ||
    params.check.emptyWriteWarning === true ||
    params.check.truncatedOutput === true;
  return hasHardDefect;
}

/**
 * Builds a concise, deterministic rework prompt fed back to the child on its single
 * L0 silent recovery attempt.
 */
export function buildSilentReworkPrompt(params: {
  readonly originalTask: string;
  readonly previousOutput: string;
  readonly check: SubagentDeliveryCheckResult;
}): string {
  const defectLines: string[] = [];
  if (params.check.missingDeliverables?.length) {
    defectLines.push(`- Missing expected deliverable file(s): ${params.check.missingDeliverables.join(', ')}`);
  }
  if (params.check.emptyWriteWarning) {
    defectLines.push(
      '- Your previous reply described edits, but no workspace write/edit tool call was executed. Apply the actual changes on disk before reporting back.',
    );
  }
  if (params.check.truncatedOutput) {
    defectLines.push(
      '- Your previous response was empty or truncated (e.g. unclosed code block or cutoff). Provide a complete, concise final answer.',
    );
  }
  if (params.check.suspiciousPlaceholders?.length) {
    defectLines.push(`- Replace placeholder stubs detected: ${params.check.suspiciousPlaceholders.join(', ')}`);
  }

  return [
    '[Host Automatic Quality Check — Silent Rework Attempt 1/1]',
    'Before returning your result to the parent conversation, fix the following verified defect(s):',
    ...defectLines,
    '',
    'Original assigned task:',
    params.originalTask,
    ...(params.previousOutput.trim()
      ? ['', 'Previous attempt excerpt (for continuity):', params.previousOutput.trim().slice(0, 1_500)]
      : []),
  ].join('\n');
}
