import type { AttentionPresentation } from '@tidehand/remote-protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AttentionItem } from '../../src/renderer/features/operations/live-types';
import { AttentionCardView } from '../../src/renderer/shared/execution/AttentionCardView';
import { InlineAttentionCard } from '../../src/renderer/shared/execution/InlineAttentionCard';
import type { Run } from '../../src/shared/host';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

function makeShellApproval(
  options: { highRisk?: boolean; truncated?: boolean; withRememberScopes?: boolean } = {},
): AttentionItem {
  const highRisk = options.highRisk ?? false;
  const truncated = options.truncated ?? false;
  const presentation: AttentionPresentation = {
    schemaVersion: 1,
    category: 'shell',
    icon: 'terminal',
    intentTitle: { key: '', fallback: highRisk ? 'Delete workspace artifacts' : 'Run unit tests' },
    actorLabel: 'Builder BOT',
    risk: {
      level: highRisk ? 'high' : 'low',
      reasons: highRisk ? [{ key: '', fallback: 'Recursive deletion outside temp folder' }] : [],
    },
    preview: {
      kind: 'shell',
      command: highRisk ? 'rm -rf ./dist' : 'pnpm test',
      directory: '/workspace/app',
      sandboxed: !highRisk,
      allowNetwork: false,
    },
    capabilities: {
      requireStrongConfirm: highRisk,
      ...(options.withRememberScopes
        ? {
            sessionScope: {
              scopeKey: 'shell:pnpm-test',
              label: { key: '', fallback: 'pnpm test' },
              detail: { key: '', fallback: 'Allow pnpm test in this session' },
            },
            permanentRule: {
              scopeKey: 'shell:pnpm-test',
              label: { key: '', fallback: 'pnpm test' },
              detail: { key: '', fallback: 'Always allow pnpm test for Builder BOT' },
              executorKind: 'bot',
              executorName: 'Builder BOT',
            },
          }
        : {}),
    },
    technical: {
      toolName: 'exec_command',
      rawArguments: '{"command":"pnpm test"}',
      truncated,
      fullByteLength: truncated ? 48_000 : 24,
    },
    notification: {
      title: { key: '', fallback: highRisk ? 'Delete workspace artifacts' : 'Run unit tests' },
      body: { key: '', fallback: highRisk ? 'rm -rf ./dist' : 'pnpm test' },
      canQuickApprove: !highRisk && !truncated,
    },
  };
  return {
    id: 'att-shell-1',
    version: 1,
    runId: 'run-1',
    kind: 'approval',
    status: 'pending',
    createdAt: Date.now(),
    expiresAt: Date.now() + 10 * 60_000,
    details: {
      toolName: 'exec_command',
      presentation,
    },
  };
}

describe('AttentionCardView', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    view?.unmount();
    view = undefined;
  });

  it.each(['', 'Review this draft'])(
    'shows the outbound file before two-step approval with caption %s',
    async (caption) => {
      const item = makeShellApproval({ highRisk: true });
      const presentation = item.details.presentation as AttentionPresentation;
      Object.assign(presentation, {
        category: 'outbound_message',
        intentTitle: { key: '', fallback: 'Send file' },
        technical: { toolName: 'channel_send_file', truncated: false },
        preview: {
          kind: 'outbound_message',
          recipient: 'R&D Team',
          chatType: 'group',
          platform: 'Slack',
          messagePreview: caption,
          file: { name: 'Review.pdf', path: 'Drafts/Original.pdf', bytes: 2048 },
        },
      });
      item.details.toolName = 'channel_send_file';
      const onRespond = vi.fn();
      view = renderWithProviders(() => (
        <AttentionCardView item={item} surface="inline" pending={true} onRespond={onRespond} />
      ));
      await flushUi();
      const text = view.container.querySelector('.sem-preview-im')?.textContent;
      for (const field of ['Review.pdf', 'Drafts/Original.pdf', '2048', 'R&D Team', caption])
        expect(text).toContain(field);
      const allow = Array.from(
        view.container.querySelectorAll<HTMLButtonElement>('.inline-attention-actions button'),
      ).at(-1)!;
      allow.click();
      await flushUi();
      expect(onRespond).not.toHaveBeenCalled();
      allow.click();
      await flushUi();
      expect(onRespond).toHaveBeenCalledWith(item, 'allow', { answer: undefined });
    },
  );

  it('allows denying a legacy approval without a target but never grants it by keyboard or button', async () => {
    const item = makeShellApproval();
    item.details = { toolName: 'write_file' };
    const onRespond = vi.fn();
    view = renderWithProviders(() => (
      <AttentionCardView item={item} surface="inline" pending={true} onRespond={onRespond} />
    ));
    await flushUi();
    const card = view.container.querySelector('section.sem-attention-card')!;
    card.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await flushUi();
    expect(onRespond).not.toHaveBeenCalled();
    const actions = view.container.querySelectorAll<HTMLButtonElement>('.inline-attention-actions button');
    expect(actions).toHaveLength(1);
    actions[0]!.click();
    expect(onRespond).toHaveBeenCalledWith(item, 'deny');
  });

  it('blocks expired one-off and remembered approvals', async () => {
    const item = makeShellApproval({ withRememberScopes: true });
    item.expiresAt = Date.now() - 1;
    const onRespond = vi.fn();
    view = renderWithProviders(() => (
      <AttentionCardView item={item} surface="inline" pending={true} onRespond={onRespond} />
    ));
    await flushUi();
    const actions = view.container.querySelectorAll<HTMLButtonElement>(
      '.inline-attention-actions button, .inline-attention-secondary-links button',
    );
    expect(actions.length).toBeGreaterThan(1);
    for (const action of actions) if (!action.textContent?.includes('Deny')) action.click();
    expect(onRespond).not.toHaveBeenCalled();
  });

  it('enforces two-step arming for high-risk approvals and blocks Enter instant-approve', async () => {
    const onRespond = vi.fn();
    const item = makeShellApproval({ highRisk: true });

    view = renderWithProviders(() => (
      <AttentionCardView item={item} surface="inline" pending={true} onRespond={onRespond} />
    ));
    await flushUi();

    const card = view.container.querySelector('section.sem-attention-card') as HTMLElement;
    expect(card.classList.contains('is-danger')).toBe(true);
    expect(view.container.textContent).toContain('rm -rf ./dist');

    // Safety invariant: pressing Enter on a high-risk card must never trigger allow.
    card.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await flushUi();
    expect(onRespond).not.toHaveBeenCalled();

    // First click arms the dangerous action instead of immediately submitting.
    const actionButtons = Array.from(view.container.querySelectorAll('.inline-attention-actions button'));
    const primaryBtn = actionButtons.at(-1) as HTMLButtonElement;
    const step1Label = primaryBtn.textContent;
    primaryBtn.click();
    await flushUi();

    expect(onRespond).not.toHaveBeenCalled();
    expect(primaryBtn.textContent).not.toBe(step1Label);
    expect(primaryBtn.textContent).toContain('Allow once');
    const deadline = new Date(item.expiresAt!);
    const clock = [deadline.getHours(), deadline.getMinutes()].map((v) => String(v).padStart(2, '0')).join(':');
    expect(card.textContent).toContain(`Due ${deadline.getMonth() + 1}/${deadline.getDate()} ${clock}`);

    // Second click confirms and invokes onRespond('allow').
    primaryBtn.click();
    await flushUi();

    expect(onRespond).toHaveBeenCalledTimes(1);
    expect(onRespond).toHaveBeenCalledWith(item, 'allow', { answer: undefined });
  });

  it('supports Enter approve, Escape deny, Deny click, and session/permanent rule options on low-risk approvals', async () => {
    const onRespond = vi.fn();
    const item = makeShellApproval({ highRisk: false, withRememberScopes: true });

    view = renderWithProviders(() => (
      <AttentionCardView item={item} surface="inline" pending={true} onRespond={onRespond} />
    ));
    await flushUi();

    const card = view.container.querySelector('section.sem-attention-card') as HTMLElement;
    expect(card.classList.contains('is-danger')).toBe(false);

    // Positive control for keyboard listener: Enter instant-approves low-risk non-truncated cards.
    card.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await flushUi();
    expect(onRespond).toHaveBeenNthCalledWith(1, item, 'allow', { answer: undefined });

    // Escape denies non-flat cards.
    card.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flushUi();
    expect(onRespond).toHaveBeenNthCalledWith(2, item, 'deny');

    // Explicit Deny button click and session-scope button click.
    const actionButtons = Array.from(
      view.container.querySelectorAll('.inline-attention-actions button'),
    ) as HTMLButtonElement[];
    const denyBtn = actionButtons[0]!;
    const sessionScopeBtn = actionButtons[1]!;
    denyBtn.click();
    sessionScopeBtn.click();
    await flushUi();
    expect(onRespond).toHaveBeenNthCalledWith(3, item, 'deny');
    expect(onRespond).toHaveBeenNthCalledWith(4, item, 'allow', { rememberForSession: true });

    // Permanent rule link triggers rememberForSession + rememberRule.
    const permanentRuleBtn = view.container.querySelector('button.inline-attention-upgrade') as HTMLButtonElement;
    expect(permanentRuleBtn).not.toBeNull();
    permanentRuleBtn.click();
    await flushUi();
    expect(onRespond).toHaveBeenNthCalledWith(5, item, 'allow', {
      rememberForSession: true,
      rememberRule: true,
    });
  });

  it('locks truncated approval payloads until full arguments are loaded via host IPC', async () => {
    const onRespond = vi.fn();
    const item = makeShellApproval({ truncated: true });

    view = renderWithProviders(
      () => <AttentionCardView item={item} surface="inline" pending={true} onRespond={onRespond} />,
      {
        handlers: {
          'attention.getFullPayload': () => ({
            rawArguments: '{"command":"pnpm test --full-arguments"}',
            truncated: false,
            capped: false,
          }),
        },
      },
    );
    await flushUi();

    const actionButtons = Array.from(view.container.querySelectorAll('.inline-attention-actions button'));
    const primaryBtn = actionButtons.at(-1) as HTMLButtonElement;
    expect(primaryBtn.disabled).toBe(true);

    const loadFullBtn = view.container.querySelector('button.sem-truncate-btn') as HTMLButtonElement;
    expect(loadFullBtn).not.toBeNull();
    loadFullBtn.click();
    await flushUi();

    expect(view.bridge.calls.some((call) => call.action === 'attention.getFullPayload')).toBe(true);
    expect(view.container.querySelector('pre.sem-tech-json')?.textContent).toContain('--full-arguments');
    expect(primaryBtn.disabled).toBe(false);

    primaryBtn.click();
    await flushUi();
    expect(onRespond).toHaveBeenCalledTimes(1);
    expect(onRespond).toHaveBeenCalledWith(item, 'allow', { answer: undefined });
  });

  it('requires non-empty input answer before submitting free-text input requests', async () => {
    const onRespond = vi.fn();
    const item: AttentionItem = {
      id: 'att-input-1',
      version: 1,
      runId: 'run-2',
      kind: 'input',
      status: 'pending',
      createdAt: Date.now(),
      details: {
        prompt: 'What headline should we use?',
      },
    };

    view = renderWithProviders(() => (
      <AttentionCardView item={item} surface="inbox" pending={true} onRespond={onRespond} />
    ));
    await flushUi();

    const actionButtons = Array.from(view.container.querySelectorAll('.inline-attention-actions button'));
    const submitBtn = actionButtons.at(-1) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);

    const textarea = view.container.querySelector('textarea') as HTMLTextAreaElement;
    textarea.value = 'v0.2.0 reliability milestone';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    expect(submitBtn.disabled).toBe(false);
    submitBtn.click();
    await flushUi();

    expect(onRespond).toHaveBeenCalledWith(item, 'allow', { answer: 'v0.2.0 reliability milestone' });
  });

  it('shows delegated provenance and Flow-targeted Trusted upgrade when a child Flow approval bubbles into a trusted BOT chat', async () => {
    const onRespond = vi.fn();
    const onUpgradeTrusted = vi.fn();
    const childFlowItem: AttentionItem = {
      id: 'att-flow-bubbled',
      version: 1,
      runId: 'run-flow-child',
      kind: 'approval',
      status: 'pending',
      createdAt: Date.now(),
      expiresAt: Date.now() + 10 * 60_000,
      details: {
        type: 'object_action',
        toolName: 'invoke_bot',
        destination: { name: 'Reader BOT' },
        flowId: 'flow-daily-sync',
        flowName: 'Daily Reading Sync',
        executor: { kind: 'flow', id: 'flow-daily-sync' },
        executorPermissionPolicy: 'workspace_auto',
        riskLevel: 'medium',
        reason: 'TOOL_APPROVAL_REQUIRED',
      },
    };
    const parentBot = {
      id: 'bot-root',
      version: 1,
      name: 'Coordinator Bot',
      role: 'Coordinates migrations',
      archived: false,
      permissionPolicy: 'trusted' as const,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    view = renderWithProviders(() => (
      <AttentionCardView
        item={childFlowItem}
        surface="inline"
        bot={parentBot}
        delegatedFromLabel="Daily Reading Sync"
        pending={true}
        onRespond={onRespond}
        onUpgradeTrusted={onUpgradeTrusted}
      />
    ));
    await flushUi();

    expect(view.container.querySelector('.sem-attention-actor')?.textContent).toContain('Daily Reading Sync');
    const upgradeBtn = view.container.querySelector('button.inline-attention-upgrade') as HTMLButtonElement | null;
    expect(upgradeBtn).not.toBeNull();
    expect(upgradeBtn?.textContent).toContain('Switch Flow to Full access');

    upgradeBtn?.click();
    await flushUi();

    const modalBody = document.body.textContent ?? '';
    expect(modalBody).toContain('Daily Reading Sync');
    const confirmBtns = Array.from(document.querySelectorAll('.dialog-footer-actions button')) as HTMLButtonElement[];
    confirmBtns.at(-1)?.click();
    await flushUi();

    expect(onUpgradeTrusted).toHaveBeenCalledTimes(1);
    expect(onUpgradeTrusted).toHaveBeenCalledWith(childFlowItem);
  });

  it('never offers parent BOT upgrade when a grandchild BOT approval bubbles into the parent BOT chat', async () => {
    const onRespond = vi.fn();
    const onUpgradeTrusted = vi.fn();
    const grandchildBotItem: AttentionItem = {
      id: 'att-grandchild-bot',
      version: 1,
      runId: 'run-grandchild',
      kind: 'approval',
      status: 'pending',
      createdAt: Date.now(),
      details: {
        type: 'local_mcp_tool',
        toolName: 'notion-update-page',
        botId: 'bot-worker',
        botName: 'Reader Bot',
        executor: { kind: 'bot', id: 'bot-worker' },
        executorPermissionPolicy: 'workspace_auto',
        riskLevel: 'medium',
        reason: 'TOOL_APPROVAL_REQUIRED',
      },
    };
    const parentBot = {
      id: 'bot-root',
      version: 1,
      name: 'Coordinator Bot',
      role: 'Coordinates migrations',
      archived: false,
      permissionPolicy: 'workspace_auto' as const,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    view = renderWithProviders(() => (
      <AttentionCardView
        item={grandchildBotItem}
        surface="inline"
        bot={parentBot}
        delegatedFromLabel="Daily Reading Sync → Reader Bot"
        pending={true}
        onRespond={onRespond}
        onUpgradeTrusted={onUpgradeTrusted}
      />
    ));
    await flushUi();

    expect(view.container.querySelector('.sem-attention-actor')?.textContent).toContain(
      'Daily Reading Sync → Reader Bot',
    );
    expect(view.container.querySelector('button.inline-attention-upgrade')).toBeNull();
  });

  it('hides Flow Trusted upgrade on explicit flow_approval checkpoints and native group chat child Flow approvals', async () => {
    const onRespond = vi.fn();
    const onUpgradeTrusted = vi.fn();

    const checkpointItem: AttentionItem = {
      id: 'att-flow-checkpoint',
      version: 1,
      runId: 'run-flow-1',
      kind: 'approval',
      status: 'pending',
      createdAt: Date.now(),
      details: {
        type: 'flow_approval',
        toolName: 'flow_request_approval',
        flowId: 'flow-1',
        flowName: 'Release Flow',
        executor: { kind: 'flow', id: 'flow-1' },
        executorPermissionPolicy: 'workspace_auto',
        prompt: 'Proceed with release?',
      },
    };
    view = renderWithProviders(() => (
      <AttentionCardView
        item={checkpointItem}
        surface="inline"
        pending={true}
        onRespond={onRespond}
        onUpgradeTrusted={onUpgradeTrusted}
      />
    ));
    await flushUi();
    expect(view.container.querySelector('button.inline-attention-upgrade')).toBeNull();
    view.unmount();

    const groupChildFlowItem: AttentionItem = {
      id: 'att-group-flow',
      version: 1,
      runId: 'run-flow-in-group',
      kind: 'approval',
      status: 'pending',
      createdAt: Date.now(),
      details: {
        type: 'object_action',
        toolName: 'invoke_bot',
        destination: { name: 'Reader BOT' },
        flowId: 'flow-2',
        flowName: 'Group Sub Flow',
        executor: { kind: 'flow', id: 'flow-2' },
        executorPermissionPolicy: 'workspace_auto',
        rootGroupChatId: 'grp-1',
        rootGroupSessionId: 'gsess-1',
        riskLevel: 'medium',
      },
    };
    view = renderWithProviders(() => (
      <AttentionCardView
        item={groupChildFlowItem}
        surface="inline"
        pending={true}
        onRespond={onRespond}
        onUpgradeTrusted={onUpgradeTrusted}
      />
    ));
    await flushUi();
    expect(view.container.querySelector('button.inline-attention-upgrade')).toBeNull();
  });

  it('InlineAttentionCard completes Flow Trusted upgrade cleanly when host auto-settles and fallback returns ATTENTION_INACTIVE', async () => {
    let settled = false;
    const childFlowItem: AttentionItem = {
      id: 'att-inline-flow-upgrade',
      version: 1,
      runId: 'run-flow-child-2',
      kind: 'approval',
      status: 'pending',
      createdAt: Date.now(),
      details: {
        type: 'object_action',
        toolName: 'invoke_bot',
        destination: { name: 'Reader BOT' },
        flowId: 'flow-daily-sync',
        flowName: 'Daily Reading Sync',
        executor: { kind: 'flow', id: 'flow-daily-sync' },
        executorPermissionPolicy: 'workspace_auto',
        parentRunId: 'run-root-2',
        rootRunId: 'run-root-2',
        ancestorRunIds: ['run-root-2'],
        rootBotId: 'bot-root',
        rootSessionId: 'sess-root',
        delegationChain: [
          { kind: 'bot', id: 'bot-root', name: 'Coordinator Bot', runId: 'run-root-2' },
          { kind: 'flow', id: 'flow-daily-sync', name: 'Daily Reading Sync', runId: 'run-flow-child-2' },
        ],
        riskLevel: 'medium',
      },
    };
    const rootRun = {
      id: 'run-root-2',
      status: 'running',
      createdAt: Date.now(),
      request: {
        requestId: 'r-root',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-root' },
        target: { sessionId: 'sess-root' },
        input: {},
      },
    } as unknown as Run;

    view = renderWithProviders(
      () => (
        <InlineAttentionCard sessionRuns={[rootRun]} lineageScope={{ botId: 'bot-root', sessionId: 'sess-root' }} />
      ),
      {
        handlers: {
          'attention.list': () => (settled ? [{ ...childFlowItem, status: 'approved', version: 2 }] : [childFlowItem]),
          'flows.get': () => ({
            id: 'flow-daily-sync',
            version: 3,
            name: 'Daily Reading Sync',
            goal: 'Sync stats',
            steps: [],
            inputFields: [],
            output: 'JSON',
            archived: false,
            permissionPolicy: 'workspace_auto',
          }),
          'flows.save': () => {
            settled = true;
            return { id: 'flow-daily-sync', version: 4, permissionPolicy: 'trusted' };
          },
          'attention.respond': () => {
            throw new Error('ATTENTION_INACTIVE');
          },
        },
      },
    );
    await flushUi();

    const upgradeBtn = view.container.querySelector('button.inline-attention-upgrade') as HTMLButtonElement | null;
    expect(upgradeBtn).not.toBeNull();
    upgradeBtn?.click();
    await flushUi();

    const confirmBtns = Array.from(document.querySelectorAll('.dialog-footer-actions button')) as HTMLButtonElement[];
    confirmBtns.at(-1)?.click();
    await flushUi();
    await flushUi();

    expect(view.bridge.calls.some((c) => c.action === 'flows.save')).toBe(true);
    expect(view.container.querySelector('.error-notice')).toBeNull();
  });

  it('shows Always allow (Switch to Trusted) on eligible high-risk shell/external approvals while hiding it on hard floors', async () => {
    const onRespond = vi.fn();
    const onUpgradeTrusted = vi.fn();
    const bot = {
      id: 'bot-ops',
      version: 2,
      name: 'Ops Bot',
      role: 'DevOps',
      archived: false,
      permissionPolicy: 'workspace_auto' as const,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    const highRiskShellItem: AttentionItem = {
      id: 'att-shell-net',
      version: 1,
      runId: 'run-shell-1',
      kind: 'approval',
      status: 'pending',
      createdAt: Date.now(),
      details: {
        type: 'controlled_shell',
        toolName: 'run_shell',
        command: 'curl https://example.org',
        botId: 'bot-ops',
        executor: { kind: 'bot', id: 'bot-ops' },
        riskLevel: 'high',
        destructive: true,
        reason: 'SHELL_NETWORK_ACCESS_REVIEW',
      },
    };

    view = renderWithProviders(() => (
      <AttentionCardView
        item={highRiskShellItem}
        surface="inline"
        bot={bot}
        pending={true}
        onRespond={onRespond}
        onUpgradeTrusted={onUpgradeTrusted}
      />
    ));
    await flushUi();

    const upgradeBtn = view.container.querySelector('button.inline-attention-upgrade') as HTMLButtonElement | null;
    expect(upgradeBtn).not.toBeNull();
    expect(upgradeBtn?.textContent).toContain('Always allow (Switch to Full access)');
    upgradeBtn?.click();
    await flushUi();
    const confirmBtns = Array.from(document.querySelectorAll('.dialog-footer-actions button')) as HTMLButtonElement[];
    confirmBtns.at(-1)?.click();
    await flushUi();
    expect(onUpgradeTrusted).toHaveBeenCalledTimes(1);
    expect(onUpgradeTrusted).toHaveBeenCalledWith(highRiskShellItem);
    view.unmount();

    // Privilege escalation & untrusted workspace skill approvals must never offer Trusted upgrade.
    for (const blockedDetails of [
      {
        type: 'bot_lifecycle',
        toolName: 'update_bot',
        botId: 'bot-ops',
        executor: { kind: 'bot', id: 'bot-ops' },
        riskLevel: 'high',
        safetyFloorCategory: 'privilege_escalation',
        nonBypassableOnTrustedUpgrade: true,
        reason: 'BOT_PERMISSION_WIDEN_CONFIRMATION',
      },
      {
        type: 'tool_approval',
        toolName: 'read_skill',
        botId: 'bot-ops',
        executor: { kind: 'bot', id: 'bot-ops' },
        riskLevel: 'medium',
        nonBypassableOnTrustedUpgrade: true,
        reason: 'UNTRUSTED_WORKSPACE_SKILL_READ',
      },
    ]) {
      const blockedItem: AttentionItem = {
        id: `att-blocked-${String(blockedDetails.reason)}`,
        version: 1,
        runId: 'run-blocked',
        kind: 'approval',
        status: 'pending',
        createdAt: Date.now(),
        details: blockedDetails,
      };
      view = renderWithProviders(() => (
        <AttentionCardView
          item={blockedItem}
          surface="inline"
          bot={bot}
          pending={true}
          onRespond={onRespond}
          onUpgradeTrusted={onUpgradeTrusted}
        />
      ));
      await flushUi();
      expect(view.container.querySelector('button.inline-attention-upgrade')).toBeNull();
      view.unmount();
    }
  });
});
