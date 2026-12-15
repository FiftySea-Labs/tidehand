import { afterEach, describe, expect, it } from 'vitest';
import { clearAllQueryCache } from '../../src/renderer/app/query-cache';
import type { RemoteHostPublicEntry } from '../../src/renderer/features/remote/remote-clients-types';
import { ChannelSettings } from '../../src/renderer/features/settings/ChannelSettings';
import { SkillSettings } from '../../src/renderer/features/settings/SkillSettings';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

function makeGuestRemoteHost(): RemoteHostPublicEntry {
  return {
    hostId: 'host-remote-guest',
    alias: 'Team Mac',
    hostName: 'Team Mac',
    fingerprint: 'abcd1234ef56',
    relayUrl: 'https://relay.tidehand.app',
    pairedAt: 1_760_000_000_000,
    connectionState: { kind: 'online', route: 'relay', connectedAt: 1_760_000_000_000 },
    route: 'relay',
    subscriptionMode: 'full',
    pendingAttentionCount: 0,
    capabilities: ['delta-sync-v1', 'sync-v1', 'compress-v1'],
    effectiveAcl: {
      principalId: 'guest-1',
      displayName: 'Guest',
      preset: 'custom',
      isOwner: false,
      aclVersion: 1,
      botModes: {},
      flowModes: {},
      capabilities: {
        canApproveTools: 'none',
        workspaceBrowseAndDiff: false,
        workspaceApplyUndo: false,
        artifactDownload: false,
        attachmentUpload: false,
        canSelectBotModel: false,
        canToggleSchedules: false,
      },
    },
  };
}

describe('Phase 2 CR renderer regressions (T3-P1-6, T3-P2-1)', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    view?.unmount();
    view = undefined;
    clearAllQueryCache();
  });

  it('T3-P1-6: editing an existing Slack channel with appToken alone submits appToken without dropping it', async () => {
    const savedChannel = {
      id: 'ch-slack-edit',
      version: 2,
      platform: 'slack',
      name: 'Workspace Slack',
      enabled: true,
      status: 'connected',
      defaultBotId: 'bot-1',
      ownerUserId: 'U_OWNER',
      allowedUsers: [],
      groupPolicy: 'mention_only',
      pushSchedules: false,
      pushScheduleApprovals: false,
      pushFollowUps: false,
      secretNames: ['botToken'],
      updatedAt: 1_760_000_000_000,
    };

    view = renderWithProviders(() => <ChannelSettings />, {
      handlers: {
        'channels.list': () => [savedChannel],
        'bots.list': () => [{ id: 'bot-1', name: 'Helper BOT', archived: false }],
        'channels.save': () => ({ ...savedChannel, version: 3, secretNames: ['botToken', 'appToken'] }),
      },
    });
    await flushUi();

    const editBtn = Array.from(view.container.querySelectorAll('button')).find((b) =>
      /edit/i.test(b.textContent ?? ''),
    );
    expect(editBtn).toBeTruthy();
    editBtn!.click();
    await flushUi();

    const passwordInputs = Array.from(document.querySelectorAll<HTMLInputElement>('input[type="password"]'));
    expect(passwordInputs.length).toBeGreaterThanOrEqual(2);
    const appTokenInput = passwordInputs[1]!;
    appTokenInput.value = 'xapp-1-socket-token-added';
    appTokenInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    const form = appTokenInput.closest('form');
    expect(form).toBeTruthy();
    form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushUi();

    const saveCall = view.bridge.calls.find((c) => c.action === 'channels.save');
    expect(saveCall).toBeTruthy();
    expect(saveCall?.input?.credentials).toEqual({ appToken: 'xapp-1-socket-token-added' });
  });

  it('T3-P2-1: SkillSettings does not query skills.suggestions.settings when remote.canManage() is false', async () => {
    const guestHost = makeGuestRemoteHost();
    view = renderWithProviders(() => <SkillSettings />, {
      remoteHost: guestHost,
      canManage: false,
      handlers: {
        'skills.list': () => [],
        'skills.listSystem': () => [],
        'bots.list': () => [],
        'flows.list': () => [],
      },
    });
    await flushUi();

    const learningCalls = view.bridge.calls.filter((c) => c.action === 'skills.suggestions.settings');
    expect(learningCalls).toHaveLength(0);
    const suggestionListCalls = view.bridge.calls.filter((c) => c.action === 'skills.suggestions.list');
    expect(suggestionListCalls).toHaveLength(0);
  });
});
