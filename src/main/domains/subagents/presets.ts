import type { SubagentPreset, SubagentToolProfile } from '../../../shared/subagents';

export interface SubagentPresetDefinition {
  readonly id: SubagentPreset;
  readonly defaultRole: string;
  readonly defaultToolProfile: SubagentToolProfile;
  readonly defaultIncludeWorkspaceDocs: boolean;
  readonly defaultMaxSteps: number;
  readonly anchorInstructions: string;
}

export const SUBAGENT_PRESETS: Readonly<Record<SubagentPreset, SubagentPresetDefinition>> = {
  researcher: {
    id: 'researcher',
    defaultRole: 'Researcher',
    defaultToolProfile: 'research',
    defaultIncludeWorkspaceDocs: false,
    defaultMaxSteps: 10,
    anchorInstructions:
      'Focus on evidence-based investigation and fact gathering. Cite concrete file paths, line ranges, or source URLs for every factual claim, explicitly note gaps or uncertainties, and never attempt file or state mutations.',
  },
  reviewer: {
    id: 'reviewer',
    defaultRole: 'Reviewer',
    defaultToolProfile: 'workspace_read',
    defaultIncludeWorkspaceDocs: true,
    defaultMaxSteps: 8,
    anchorInstructions:
      'Perform a rigorous read-only review. Rank findings by severity (critical, high, medium, low), specify exact locations, explain root causes and concrete fixes, and never modify workspace files.',
  },
  planner: {
    id: 'planner',
    defaultRole: 'Planner',
    defaultToolProfile: 'workspace_read',
    defaultIncludeWorkspaceDocs: true,
    defaultMaxSteps: 8,
    anchorInstructions:
      'Produce a clear, actionable implementation plan with clear scope boundaries, explicit architectural trade-offs, failure handling, and verifiable acceptance criteria. Do not execute mutations.',
  },
  worker: {
    id: 'worker',
    defaultRole: 'Worker',
    defaultToolProfile: 'workspace_write',
    defaultIncludeWorkspaceDocs: true,
    defaultMaxSteps: 16,
    anchorInstructions:
      'Execute the bounded implementation task cleanly within the requested scope. Verify your changes before reporting back, summarize modified files and checks concisely, and avoid out-of-scope edits or privilege changes.',
  },
};

export function resolveDefaultMaxSteps(profile: SubagentToolProfile, preset?: SubagentPreset): number {
  if (preset) return SUBAGENT_PRESETS[preset].defaultMaxSteps;
  if (profile === 'none') return 2;
  if (profile === 'workspace_write' || profile === 'inherit') return 16;
  return 10;
}

export function isReadOnlyToolProfile(profile: SubagentToolProfile): boolean {
  return profile === 'none' || profile === 'web_only' || profile === 'workspace_read' || profile === 'research';
}

export function mountsWorkspaceForProfile(profile: SubagentToolProfile): boolean {
  return profile !== 'none' && profile !== 'web_only';
}
