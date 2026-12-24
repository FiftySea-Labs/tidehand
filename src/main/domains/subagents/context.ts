import type { PromptSegmentBlock, SystemSegments } from '../../../shared/host';
import type { SubagentConfigOrigin, SubagentRuntimePolicy } from '../../../shared/subagents';
import type { AssembledSystemContext } from '../../context/assemblers';
import { createSystemSegments, promptBlock } from '../../context/segments';
import { SUBAGENT_PRESETS } from './presets';

export interface AssembleSubagentSystemContextInput {
  readonly config: SubagentConfigOrigin;
  readonly policy: SubagentRuntimePolicy;
  readonly parentBotName: string;
  readonly workspacePath?: string;
  readonly workspaceDoc?: { fileName: string; content: string };
  readonly runtimeEnvLines: readonly string[];
  readonly parentSummary?: string;
  readonly verbatimUserPrompt?: string;
  readonly hardConstraints?: readonly string[];
  readonly handoffFileNames?: readonly string[];
}

function finalize(segments: SystemSegments): AssembledSystemContext {
  const stableTier = segments.stable.map((block) => block.content);
  const contextTier = segments.context.map((block) => block.content);
  const volatileTier = segments.volatile.map((block) => block.content);
  return {
    stableTier,
    contextTier,
    volatileTier,
    allBlocks: [...stableTier, ...contextTier, ...volatileTier],
    segments,
  };
}

/**
 * Builds a compact, prefix-cache-friendly system prompt for an ephemeral
 * subagent. Intentionally omits parent BOT long-term persona, memory snapshots,
 * workspace rosters, and unrelated skill catalogs to preserve role purity and
 * reduce prompt token overhead.
 */
export function assembleSubagentSystemContext(input: AssembleSubagentSystemContextInput): AssembledSystemContext {
  const { config, policy } = input;
  const presetDef = config.preset ? SUBAGENT_PRESETS[config.preset] : undefined;

  const stable: Array<PromptSegmentBlock | undefined> = [
    promptBlock(
      'subagent:identity',
      'identity',
      `You are an ephemeral subagent acting as "${config.role}" for a single bounded task delegated by ${input.parentBotName}.`,
    ),
    presetDef ? promptBlock('subagent:preset', 'identity', presetDef.anchorInstructions) : undefined,
    config.instructions ? promptBlock('subagent:instructions', 'identity', config.instructions) : undefined,
    promptBlock(
      'subagent:rules',
      'anchor',
      [
        'Operating rules:',
        '- Complete only the requested task cleanly and return a concise, self-contained result for the parent assistant.',
        '- Never attempt to ask the user directly or spawn nested subagents; if critical information or permissions are missing, report them clearly in your final response.',
        policy.readOnlyOnly
          ? '- Read-only mode is enforced: do not attempt file edits, shell mutations, or external writes.'
          : '- Stay strictly inside the requested scope and avoid unrelated changes.',
      ].join('\n'),
    ),
  ];

  const context: Array<PromptSegmentBlock | undefined> = [];
  if (policy.mountWorkspace && input.workspacePath) {
    const scopeNote = policy.readOnlyOnly
      ? 'Read-only workspace inspection only.'
      : 'Use workspace tools strictly within authorized boundaries.';
    context.push(
      promptBlock('subagent:workspace', 'workspace', `Bound workspace directory: ${input.workspacePath}\n${scopeNote}`),
    );
  }
  if (policy.mountWorkspace && config.includeWorkspaceDocs && input.workspaceDoc) {
    context.push(
      promptBlock(
        'subagent:workspace_doc',
        'workspace_instructions',
        `Workspace instructions (${input.workspaceDoc.fileName}):\n${input.workspaceDoc.content}`,
      ),
    );
  }
  input.runtimeEnvLines.forEach((line, index) => {
    context.push(promptBlock(`subagent:env:${index}`, 'runtime_env', line));
  });
  if (input.verbatimUserPrompt) {
    context.push(
      promptBlock(
        'subagent:verbatim_user_prompt',
        'handoff',
        `Authoritative user request (verbatim — preserve all explicit intent and constraints):\n${input.verbatimUserPrompt}`,
      ),
    );
  }
  if (input.hardConstraints?.length) {
    context.push(
      promptBlock(
        'subagent:hard_constraints',
        'anchor',
        `Host-enforced hard constraints:\n${input.hardConstraints.map((line) => `- ${line}`).join('\n')}`,
      ),
    );
  }
  if (input.parentSummary) {
    context.push(
      promptBlock(
        'subagent:parent_summary',
        'handoff',
        `Sanitized parent conversation excerpt (read-only context):\n${input.parentSummary}`,
      ),
    );
  }
  if (input.handoffFileNames?.length) {
    context.push(
      promptBlock(
        'subagent:handoff_files',
        'handoff',
        `Read-only files handed off for this task: ${input.handoffFileNames.join(', ')}`,
      ),
    );
  }

  const volatile: Array<PromptSegmentBlock | undefined> = [
    promptBlock(
      'subagent:budget',
      'runtime_state',
      `Execution budget: maxSteps=${config.maxSteps}, maxOutputChars=${config.maxOutputChars}, toolProfile=${policy.toolProfile}. Keep your final response within ${config.maxOutputChars} characters.`,
    ),
  ];

  const segments = createSystemSegments({ stable, context, volatile });
  return finalize(segments);
}
