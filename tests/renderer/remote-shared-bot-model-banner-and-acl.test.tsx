import { afterEach, describe, expect, it } from 'vitest';
import type { Run } from '../../src/shared/host';
import { BotTranscriptBody } from '../../src/renderer/features/bots/page/BotTranscriptBody';
import { ComposerModelControl } from '../../src/renderer/features/bots/composer/ComposerModelControl';
import { PermissionPolicyPill } from '../../src/renderer/features/bots/PermissionPolicyPill';
import type { Bot, Conversation } from '../../src/renderer/features/bots/live-types';
import type { RemoteHostPublicEntry } from '../../src/renderer/features/remote/remote-clients-types';
import { isModelSelectionUnavailable, modelLabel } from '../../src/renderer/features/settings/ModelPicker';
import type { ModelDirectory } from '../../src/renderer/features/settings/model-types';
import { ChatTurnErrorCard } from '../../src/renderer/shared/execution/ChatTurnErrorCard';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

function makeScopedMemberHost(canSelectBotModel: boolean): RemoteHostPublicEntry {
  return {
    hostId: 'remote-host-1',
    alias: 'Mac mini',
    hostName: 'Mac mini',
    fingerprint: 'fp-remote-1',
    relayUrl: 'https://relay.tidehand.app',
    pairedAt: 1,
    connectionState: { kind: 'online', route: 'relay', connectedAt: 1 },
    subscriptionMode: 'full',
    pendingAttentionCount: 0,
    effectiveAcl: {
      principalId: 'member:alice',
      displayName: 'Alice',
      preset: 'family',
      isOwner: false,
      aclVersion: 3,
      botModes: { 'bot-shared': 'chat_isolated' },
      flowModes: {},
      capabilities: {
        canApproveTools: 'delegate_to_owner',
        workspaceBrowseAndDiff: false,
        workspaceApplyUndo: false,
        artifactDownload: true,
        attachmentUpload: true,
        canSelectBotModel,
        canToggleSchedules: false,
      },
    },
  };
}

const SHARED_BOT: Bot = {
  id: 'bot-shared',
  version: 2,
  name: 'Collector',
  role: 'Archive links to Notion.',
  archived: false,
  permissionPolicy: 'trusted',
  updatedAt: 1_700_000_000_000,
};

const SESSION: Conversation = {
  id: 'sess-1',
  version: 1,
  botId: 'bot-shared',
  title: 'Hello',
  purpose: 'chat',
  archived: false,
  updatedAt: 1_700_000_000_000,
};

const SCRUBBED_MODELS: ModelDirectory = {
  connections: [],
  connectionsScrubbed: true,
  models: [
    {
      id: 'gpt-4o',
      modelId: 'gpt-4o',
      connectionId: 'conn-owner-1',
      name: 'GPT-4o',
      modelKey: 'gpt-4o',
    },
    {
      id: 'claude-sonnet',
      modelId: 'claude-sonnet',
      connectionId: 'conn-owner-2',
      name: 'Claude Sonnet',
      modelKey: 'claude-sonnet',
    },
  ],
  routes: [],
};

describe('Remote shared BOT model setup banner and ACL gates', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    view?.unmount();
    view = undefined;
  });

  it('renders cold-start banner strictly by mode: none for member, read-only for remote owner, link for local', async () => {
    const baseProps = {
      bot: SHARED_BOT,
      botsById: new Map([[SHARED_BOT.id, SHARED_BOT]]),
      session: SESSION,
      sessionId: SESSION.id,
      splitActive: false,
      queryError: undefined,
      loading: false,
      hasOlder: false,
      loadOlderPending: false,
      loadOlderError: undefined,
      onRetryQueries: () => {},
      onLoadOlder: () => {},
      transcript: [],
      runsById: new Map<string, Run>(),
      changeSetsByRunId: new Map(),
      controlActionsByRunId: new Map(),
      inProgress: false,
      interim: '',
      dismissedFailedRunId: null,
      botLiveState: 'idle' as const,
      isStepCommittedConnection: false,
      starterSending: false,
      actionPending: false,
      findMatchSet: new Set<string>(),
      onSendStarterPrompt: () => {},
      onReply: () => {},
      onFork: () => {},
      onRewind: () => {},
      onRetryRun: () => {},
      onEditResend: () => {},
      onEditFailedUserDraft: () => {},
      onDelete: () => {},
      onPreviewAttachment: () => {},
      onInspectDiff: () => {},
      onSideQuestion: () => {},
      onA2uiAction: async () => {},
      onSendMessage: () => {},
      onInsertDraft: () => {},
      onDismissFailedRun: () => {},
      onNotice: () => {},
    };

    view = renderWithProviders(() => <BotTranscriptBody {...baseProps} modelSetupBannerMode="none" />, {
      remoteHost: makeScopedMemberHost(false),
      canManage: false,
    });
    await flushUi();
    expect(view.container.querySelector('.cold-start-banner')).toBeNull();
    view.unmount();

    view = renderWithProviders(() => <BotTranscriptBody {...baseProps} modelSetupBannerMode="remote_owner" />);
    await flushUi();
    const remoteBanner = view.container.querySelector('.cold-start-banner');
    expect(remoteBanner).not.toBeNull();
    expect(remoteBanner?.classList.contains('is-readonly')).toBe(true);
    expect(remoteBanner?.querySelector('a.cold-start-link')).toBeNull();
    view.unmount();

    view = renderWithProviders(() => <BotTranscriptBody {...baseProps} modelSetupBannerMode="local" />);
    await flushUi();
    const localBanner = view.container.querySelector('.cold-start-banner');
    expect(localBanner).not.toBeNull();
    expect(localBanner?.querySelector('a.cold-start-link')?.getAttribute('href')).toContain('settings/models');
  });

  it('keeps ComposerModelControl and PermissionPolicyPill read-only for scoped member without privileges', async () => {
    let opened = false;
    view = renderWithProviders(
      () => (
        <div>
          <ComposerModelControl
            bot={SHARED_BOT}
            session={SESSION}
            models={{ connections: [], connectionsScrubbed: true, models: [], routes: [] }}
            draftOverride={undefined}
            onDraftOverrideChange={() => {}}
            open={false}
            onOpenChange={(next) => {
              opened = next;
            }}
          />
          <PermissionPolicyPill bot={SHARED_BOT} session={SESSION} />
        </div>
      ),
      {
        remoteHost: makeScopedMemberHost(false),
        canManage: false,
      },
    );
    await flushUi();

    const modelBtn = view.container.querySelector<HTMLButtonElement>('.model-link:not(.composer-policy-pill)');
    expect(modelBtn).not.toBeNull();
    expect(modelBtn?.disabled).toBe(true);
    expect(modelBtn?.classList.contains('is-readonly')).toBe(true);
    modelBtn!.click();
    await flushUi();
    expect(opened).toBe(false);

    const policyBtn = view.container.querySelector<HTMLButtonElement>('.composer-policy-pill');
    expect(policyBtn).not.toBeNull();
    expect(policyBtn?.disabled).toBe(true);
    expect(policyBtn?.classList.contains('is-readonly')).toBe(true);
    expect(policyBtn?.getAttribute('aria-haspopup')).toBeNull();
    policyBtn!.click();
    await flushUi();
    expect(view.container.querySelector('.composer-policy-menu')).toBeNull();
    expect(view.bridge.calls.some((c) => c.action === 'bots.save')).toBe(false);
  });

  it('renders selectable models in ModelPicker for scoped member with canSelectBotModel even when connections are scrubbed', async () => {
    const selectedOverride = { kind: 'direct' as const, connectionId: 'conn-owner-1', modelId: 'gpt-4o' };
    expect(modelLabel(SCRUBBED_MODELS, selectedOverride)).toBe('GPT-4o');
    expect(isModelSelectionUnavailable(SCRUBBED_MODELS, selectedOverride)).toBe(false);

    view = renderWithProviders(
      () => (
        <ComposerModelControl
          bot={SHARED_BOT}
          session={{ ...SESSION, modelOverride: selectedOverride }}
          models={SCRUBBED_MODELS}
          draftOverride={undefined}
          onDraftOverrideChange={() => {}}
          open
          onOpenChange={() => {}}
        />
      ),
      {
        remoteHost: makeScopedMemberHost(true),
        canManage: false,
        handlers: {
          'models.list': () => SCRUBBED_MODELS,
        },
      },
    );
    await flushUi();

    const overrideGroup = view.container.querySelector('.composer-model-override');
    expect(overrideGroup).not.toBeNull();
    expect(overrideGroup?.classList.contains('is-unavailable')).toBe(false);
    expect(overrideGroup?.textContent).toContain('GPT-4o');

    const options = [...document.querySelectorAll('.picker-option-btn')].map((el) => el.textContent?.trim() ?? '');
    expect(options.some((text) => text.includes('GPT-4o'))).toBe(true);
    expect(options.some((text) => text.includes('Claude Sonnet'))).toBe(true);
    // Routing settings link and local-only favorite star are hidden for remote non-owners.
    expect(document.querySelector('a[href*="settings/models/routes"]')).toBeNull();
    expect(document.querySelector('.picker-star-btn')).toBeNull();
  });

  it('hides Model Settings dead-end link in ChatTurnErrorCard for remote non-owners', async () => {
    const failedRun: Run = {
      id: 'run-err-1',
      status: 'failed',
      lastSeq: 1,
      text: '',
      error: 'MODEL_NO_ELIGIBLE_CANDIDATE',
      createdAt: 1_700_000_000_000,
      startedAt: 1_700_000_000_000,
      endedAt: 1_700_000_001_000,
      request: {
        requestId: 'req-err-1',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: SHARED_BOT.id },
        target: { sessionId: SESSION.id },
      },
      steps: [],
    };

    view = renderWithProviders(() => <ChatTurnErrorCard run={failedRun} onRetry={() => {}} />, {
      remoteHost: makeScopedMemberHost(false),
      canManage: false,
    });
    await flushUi();

    expect(view.container.querySelector('a[href*="settings/models"]')).toBeNull();
  });
});
