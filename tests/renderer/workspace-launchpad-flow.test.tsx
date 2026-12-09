import { afterEach, describe, expect, it } from 'vitest';
import { WorkspaceLaunchpad } from '../../src/renderer/features/onboarding/WorkspaceLaunchpad';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

const MOCK_FLOW_TEMPLATES = [
  {
    id: 'code-risk-audit',
    category: 'dev',
    name: 'Code & Change Risk Audit',
    description: 'Audit code risks',
    goal: 'Inspect target files and report risks.',
    steps: [{ id: 's1', instruction: 'Read files', required: true, kind: 'instruction' }],
    inputFields: [{ name: 'targetDir', type: 'directory', required: false }],
    output: 'JSON array',
    outputMode: 'table',
    completion: 'Evidence-backed',
    silentWhenNoUpdate: false,
  },
  {
    id: 'weekly-workspace-digest',
    category: 'office',
    name: 'Weekly Workspace Digest',
    description: 'Weekly digest',
    goal: 'Summarize weekly progress.',
    steps: [{ id: 's1', instruction: 'Review docs', required: true, kind: 'instruction' }],
    inputFields: [],
    output: 'Markdown summary',
    outputMode: 'markdown',
    completion: 'Structured sections',
    silentWhenNoUpdate: false,
  },
  {
    id: 'docs-freshness-audit',
    category: 'office',
    name: 'Docs Freshness Check',
    description: 'Check docs freshness',
    goal: 'Audit docs for stale entries.',
    steps: [{ id: 's1', instruction: 'Inspect docs', required: true, kind: 'instruction' }],
    inputFields: [],
    output: 'Issue table',
    outputMode: 'table',
    completion: 'Flagged items',
    silentWhenNoUpdate: true,
  },
  {
    id: 'topic-intelligence-radar',
    category: 'radar',
    name: 'Topic Intelligence Radar',
    description: 'Track topic updates',
    goal: 'Collect updates on topic.',
    steps: [{ id: 's1', instruction: 'Gather updates', required: true, kind: 'instruction' }],
    inputFields: [
      { name: 'topic', type: 'text', required: true },
      { name: 'referenceFile', type: 'file', required: false },
    ],
    output: 'Digest',
    outputMode: 'markdown',
    completion: 'Grounded',
    silentWhenNoUpdate: true,
  },
];

describe('WorkspaceLaunchpad Flow context & refine preservation', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    view?.unmount();
    view = undefined;
  });

  it('pre-selects Flow when initialPreferredKind="flow", exposes all 4 Flow templates, and preserves Flow kind on refine', async () => {
    const planCalls: Array<Record<string, unknown>> = [];
    const commitCalls: Array<Record<string, unknown>> = [];

    view = renderWithProviders(
      () => (
        <WorkspaceLaunchpad
          desktop
          modalMode
          initialPreferredKind="flow"
          onNewManualBot={() => {}}
          onNewManualFlow={() => {}}
        />
      ),
      {
        handlers: {
          'onboarding.probe': () => ({
            workspaceEmpty: false,
            activeBotCount: 1,
            activeFlowCount: 0,
            activeGroupChatCount: 0,
            modelReadiness: {
              readyCount: 1,
              defaultModelLabel: 'Test Model',
              isFreeDefault: false,
              detectedLocalReadyCount: 0,
            },
            candidates: [],
            localImportCount: 0,
            localImportSources: [],
            probedAt: Date.now(),
          }),
          'onboarding.templates': () => ({
            bots: [
              {
                id: 'general-partner',
                category: 'general',
                name: 'General Partner',
                summary: 'All-round assistant',
                role: 'Help with everyday work.',
                avatar: { kind: 'tidekin', shape: 'tide', tone: 'coral', expression: 'calm' },
                avatarColor: 'coral',
                starterPrompts: ['Help me plan'],
                permissionPolicy: 'workspace_auto',
              },
            ],
            flows: MOCK_FLOW_TEMPLATES,
          }),
          'onboarding.planBlueprint': (input) => {
            const rec = (input ?? {}) as Record<string, unknown>;
            planCalls.push(rec);
            const refineFrom = rec.refineFrom as Record<string, unknown>;
            return {
              blueprint: refineFrom,
              durationMs: 5,
            };
          },
          'onboarding.commitBlueprint': (input) => {
            const rec = (input ?? {}) as Record<string, unknown>;
            commitCalls.push(rec);
            return {
              kind: 'flow',
              id: 'flow-radar-1',
              name: 'Topic Intelligence Radar',
              targetRoute: 'flows/flow-radar-1',
            };
          },
        },
      },
    );

    await flushUi(6);

    // Flow mode radio pill should be active and all 4 Flow templates should be visible (BOT templates hidden).
    const flowRadio = Array.from(view.container.querySelectorAll<HTMLButtonElement>('button[role="radio"]')).find(
      (btn) => btn.textContent?.trim() === 'Flow',
    );
    expect(flowRadio?.getAttribute('aria-checked')).toBe('true');

    const templateButtons = Array.from(
      view.container.querySelectorAll<HTMLButtonElement>('button.onboarding-template-chip'),
    );
    expect(templateButtons.length).toBe(4);
    const radarBtn = templateButtons.find((btn) => btn.textContent?.includes('Topic Intelligence Radar'));
    expect(radarBtn).toBeTruthy();

    // Selecting the 4th template (with `file` input field) enters preview as a Flow.
    radarBtn!.click();
    await flushUi(5);

    // Refining inside preview must preserve `preferredKind: 'flow'` (never revert to 'auto').
    const refineInput = view.container.querySelector<HTMLInputElement>('form.onboarding-refine-bar input');
    expect(refineInput).toBeTruthy();
    refineInput!.value = 'Keep summary concise';
    refineInput!.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi(2);
    const refineBtn = view.container.querySelector<HTMLButtonElement>('button.onboarding-refine-btn');
    expect(refineBtn).toBeTruthy();
    expect(refineBtn!.disabled).toBe(false);
    refineBtn!.click();
    await flushUi(5);

    expect(planCalls.length).toBe(1);
    expect(planCalls[0]?.preferredKind).toBe('flow');

    // Committing sends the Flow blueprint with `file` input field intact.
    const commitBtn = view.container.querySelector<HTMLButtonElement>('.onboarding-preview-actions button');
    expect(commitBtn).toBeTruthy();
    commitBtn!.click();
    await flushUi(5);

    expect(commitCalls.length).toBe(1);
    const committedBp = commitCalls[0]?.blueprint as {
      recommendedKind: string;
      flow?: { inputFields?: Array<{ name: string; type: string }> };
    };
    expect(committedBp.recommendedKind).toBe('flow');
    expect(committedBp.flow?.inputFields?.some((f) => f.name === 'referenceFile' && f.type === 'file')).toBe(true);
  });
});
