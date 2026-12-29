import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import {
  HostError,
  type Execution,
  type Item,
  type Models,
  type ModelSelection,
  type Store,
} from '../../../shared/host';
import type { ProjectRecord } from '../../../shared/projects';
import { STORE_TABLES } from '../../../shared/store-tables';
import {
  classifyProjectFileCapability,
  isPathInExcludedSubdir,
  isPathInImmutableDir,
  normalizeProjectRelPath,
  readProjectImmutableDirsSync,
} from '../../policy/project-scope';
import { resolveSafeProjectPath } from './files';

export const MAX_INLINE_EDIT_SELECTION_CHARS = 12_000;
export const MAX_INLINE_EDIT_CONTEXT_CHARS = 2_000;
export const MAX_INLINE_EDIT_INSTRUCTION_CHARS = 1_000;

interface ActiveInlineEditEntry {
  controller: AbortController;
  projectId: string;
  principalId: string;
}

const activeInlineEditControllers = new Map<string, ActiveInlineEditEntry>();

function resolveProjectLeadSelection(store: Store, project: ProjectRecord): ModelSelection | undefined {
  const leadBot = store.get<Item & { modelSelection?: ModelSelection; selection?: ModelSelection }>(
    STORE_TABLES.bots,
    project.leadBotId,
  );
  return leadBot?.modelSelection ?? leadBot?.selection;
}

/**
 * Strips an accidental outer fenced code wrapper (` ```markdown\n...\n``` `) when the
 * user's original selection was not itself a fenced code block.
 */
function cleanModelRewriteOutput(rawOutput: string, originalSelection: string): string {
  const trimmed = rawOutput.trim();
  if (!trimmed) return '';
  const origStartsFence = /^\s*(`{3,}|~{3,})/.test(originalSelection);
  if (origStartsFence) return trimmed;
  const fenceMatch = trimmed.match(/^```(?:markdown|md|text)?\r?\n([\s\S]*?)\r?\n```$/i);
  if (fenceMatch?.[1] !== undefined) {
    return fenceMatch[1];
  }
  return trimmed;
}

/**
 * Cancels an in-flight inline rewrite strictly scoped to the matching `projectId` and caller
 * identity (`isOwner` or the originating `principalId`).
 */
export function cancelProjectAiInlineEdit(params: {
  requestId: string;
  projectId: string;
  principalId: string;
  isOwner: boolean;
}): { cancelled: boolean } {
  const cleanId = params.requestId.trim();
  const entry = activeInlineEditControllers.get(cleanId);
  if (!entry) return { cancelled: false };
  if (entry.projectId !== params.projectId) return { cancelled: false };
  if (!params.isOwner && entry.principalId !== params.principalId) return { cancelled: false };
  entry.controller.abort();
  activeInlineEditControllers.delete(cleanId);
  return { cancelled: true };
}

export interface ProjectAiInlineEditResult {
  requestId: string;
  relPath: string;
  rewrittenText: string;
}

/**
 * Executes a single-turn, ephemeral, tool-free AI rewrite over a selected Markdown excerpt.
 * Never persists chat messages and never mutates disk — the user reviews the inline diff
 * and explicitly accepts or discards the suggestion.
 */
export async function runProjectAiInlineEdit(params: {
  store: Store;
  models: Models;
  project: ProjectRecord;
  relPath: string;
  selectionText: string;
  instruction: string;
  prefixContext?: string;
  suffixContext?: string;
  requestId?: string;
  language?: string;
  insertMode?: boolean;
  principalId?: string;
  isOwner?: boolean;
  excludedSubdirs?: readonly string[];
  now?: () => number;
}): Promise<ProjectAiInlineEditResult> {
  const { store, models, project, excludedSubdirs } = params;
  if (
    excludedSubdirs &&
    excludedSubdirs.length > 0 &&
    isPathInExcludedSubdir(project.rootPath, params.relPath, excludedSubdirs)
  ) {
    throw new HostError('FILE_NOT_FOUND', { relPath: normalizeProjectRelPath(params.relPath) });
  }
  const { realRoot, relPath, absPath } = resolveSafeProjectPath(project.rootPath, params.relPath, {
    mustExist: false,
  });
  if (isPathInExcludedSubdir(realRoot, absPath, excludedSubdirs)) {
    throw new HostError('FILE_NOT_FOUND', { relPath });
  }
  const immutableDirs = readProjectImmutableDirsSync(realRoot);
  const cap = classifyProjectFileCapability({
    rootPath: realRoot,
    relPath,
    sizeBytes: Buffer.byteLength(params.selectionText, 'utf8'),
    immutableDirs,
    canWrite: true,
  });
  if (cap.tier !== 'editable') {
    throw new HostError('FILE_NOT_EDITABLE', { relPath, tier: cap.tier });
  }
  if (!params.isOwner && (cap.aiReadOnly || isPathInImmutableDir(realRoot, absPath, immutableDirs).blocked)) {
    throw new HostError('IMMUTABLE_SOURCE_DIR', { relPath });
  }

  const selectionText = params.selectionText;
  const isInsertMode = params.insertMode === true;
  if (!isInsertMode && !selectionText.trim()) {
    throw new HostError('INVALID_FIELD', { field: 'selectionText', reason: 'Selection text cannot be empty.' });
  }
  if (selectionText.length > MAX_INLINE_EDIT_SELECTION_CHARS) {
    throw new HostError('INVALID_FIELD', {
      field: 'selectionText',
      reason: `Selection exceeds ${MAX_INLINE_EDIT_SELECTION_CHARS} characters.`,
    });
  }
  const instruction = params.instruction.trim();
  if (!instruction || instruction.length > MAX_INLINE_EDIT_INSTRUCTION_CHARS) {
    throw new HostError('INVALID_FIELD', { field: 'instruction' });
  }

  const prefixContext = (params.prefixContext ?? '').slice(-MAX_INLINE_EDIT_CONTEXT_CHARS);
  const suffixContext = (params.suffixContext ?? '').slice(0, MAX_INLINE_EDIT_CONTEXT_CHARS);
  const reqId = params.requestId?.trim() || `inline-edit:${randomUUID()}`;
  const callerPrincipalId = params.principalId?.trim() || 'owner';

  // Reject colliding in-flight requestIds owned by another project/principal; abort same-principal duplicates cleanly.
  const existing = activeInlineEditControllers.get(reqId);
  if (existing) {
    if (existing.projectId !== project.id || (!params.isOwner && existing.principalId !== callerPrincipalId)) {
      throw new HostError('CONFLICT', { field: 'requestId', reason: 'Request ID is already in flight.' });
    }
    existing.controller.abort();
    activeInlineEditControllers.delete(reqId);
  }

  const controller = new AbortController();
  activeInlineEditControllers.set(reqId, {
    controller,
    projectId: project.id,
    principalId: callerPrincipalId,
  });

  const startedAt = (params.now ?? Date.now)();
  const runId = `project-inline-edit:${reqId}`;
  const selection = resolveProjectLeadSelection(store, project);
  const fileName = basename(relPath);
  const localeHint = params.language?.trim()
    ? ` Match the document's language (UI locale: ${params.language.trim()}) unless the instruction asks to translate.`
    : '';

  const userPrompt = isInsertMode
    ? [
        `File: ${fileName}`,
        `Instruction: ${instruction}`,
        prefixContext ? `\n<context_before>\n${prefixContext}\n</context_before>` : '',
        suffixContext ? `\n<context_after>\n${suffixContext}\n</context_after>` : '',
        '\nGenerate ONLY the Markdown text to insert at the cursor between <context_before> and <context_after>, without commentary, prefixes, or outer code fences.',
      ]
        .filter(Boolean)
        .join('\n')
    : [
        `File: ${fileName}`,
        `Instruction: ${instruction}`,
        prefixContext ? `\n<context_before>\n${prefixContext}\n</context_before>` : '',
        `\n<selected_markdown>\n${selectionText}\n</selected_markdown>`,
        suffixContext ? `\n<context_after>\n${suffixContext}\n</context_after>` : '',
        '\nReturn ONLY the replacement Markdown for <selected_markdown> without commentary, prefixes, or outer code fences.',
      ]
        .filter(Boolean)
        .join('\n');

  let streamed = '';
  const execution: Execution = {
    run: {
      id: runId,
      request: {
        requestId: reqId,
        trigger: 'bot_message',
        executor: { kind: 'bot', id: project.leadBotId || 'project-inline-edit' },
        target: {},
        input: { text: userPrompt },
      },
      status: 'running',
      lastSeq: 0,
      text: '',
      createdAt: startedAt,
      updatedAt: startedAt,
    },
    prepared: {
      selection,
      messages: [
        {
          role: 'system',
          content: `You are an inline Markdown editor assistant. Rewrite ONLY the provided <selected_markdown> span according to the user's instruction. Preserve Markdown formatting, links, citations, numbers, and factual accuracy.${localeHint} Output ONLY the replacement text with no explanations or surrounding wrapper fences.`,
        },
        {
          role: 'user',
          content: userPrompt,
        },
      ],
      tools: [],
      sessionMode: 'new_ephemeral',
      metadata: {
        projectId: project.id,
        projectInlineEdit: true,
      },
    },
    signal: controller.signal,
    attempt: () => `attempt:${runId}`,
    delta: (chunk) => {
      streamed += chunk;
    },
    phase: () => {},
    callTool: async () => {
      throw new HostError('INLINE_EDIT_TOOLS_DISABLED');
    },
    ask: async () => {
      throw new HostError('INLINE_EDIT_TOOLS_DISABLED');
    },
  };

  try {
    const res = await models.execute(execution);
    const rewrittenText = cleanModelRewriteOutput(res.text ?? streamed, selectionText);
    if (!rewrittenText) {
      throw new HostError('INLINE_EDIT_EMPTY_RESULT', { relPath });
    }
    return {
      requestId: reqId,
      relPath,
      rewrittenText,
    };
  } finally {
    if (activeInlineEditControllers.get(reqId)?.controller === controller) {
      activeInlineEditControllers.delete(reqId);
    }
  }
}
