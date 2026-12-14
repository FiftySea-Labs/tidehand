import { createEffect, createSignal, Show } from 'solid-js';
import { usePreferences } from '../../../i18n/preferences';
import { Action, ChoiceGroup } from '../../../ui/components';
import { SwitchField } from '../../../ui/live';
import {
  OFFICIAL_RELAY_URLS,
  type FeedbackMessage,
  type PendingPinConfirmation,
  type PushNotificationLevel,
  type RelayEnvironment,
  type RelayMode,
  type RelayProxyMode,
  type RemoteDesktopState,
} from './types';

export function RemoteHostTransportSection(props: {
  current: RemoteDesktopState;
  pending: boolean;
  hostNameDraft: string;
  hostNameDirty: boolean;
  onHostNameInput: (value: string) => void;
  onSaveHostName: () => void;
  onToggleEnabled: (enabled: boolean) => void;
  onToggleKeepAwake: (enabled: boolean) => void;
  onToggleAllowPrivilegeElevation: (enabled: boolean) => void;
  relayModeDraft?: RelayMode;
  customRelayDraft: string;
  customRelaySecretDraft: string;
  showCustomRelaySecret: boolean;
  pendingPinConfirmation?: PendingPinConfirmation;
  probeFeedback?: FeedbackMessage;
  onRelayModeSelect: (mode: RelayMode) => void;
  onCustomRelayInput: (value: string) => void;
  onCustomRelaySecretInput: (value: string) => void;
  onRevealCustomRelaySecret: () => void;
  onClearCustomRelaySecret: () => void;
  onTrustDiscoveredPin: (pending: PendingPinConfirmation) => void;
  onProbeCustomRelay: () => void;
  onSaveCustomRelay: () => void;
  onStopRelayMigrationBridge: () => void;
  onChangeRelayProxyMode: (mode: RelayProxyMode) => void;
  onToggleCustomBlindPush: (enabled: boolean) => void;
  envProbeFeedback?: FeedbackMessage;
  onChangeRelayEnv: (env: RelayEnvironment) => void;
  onProbeOfficialEnv: (env: RelayEnvironment) => void;
  testPushFeedback?: FeedbackMessage;
  onChangePushNotificationLevel: (level: PushNotificationLevel) => void;
  onSendTestMobilePush: () => void;
  onToggleOverlayDirect: (enabled: boolean) => void;
  onTogglePublicIpv6Direct: (enabled: boolean) => void;
  customDirectDraft: string;
  customDirectDirty: boolean;
  directFeedback?: FeedbackMessage;
  onCustomDirectInput: (value: string) => void;
  onSaveCustomDirectEndpoints: () => void;
  onToggleLocalRelay: (enabled: boolean) => void;
}) {
  const { t } = usePreferences();
  const effectiveRelayMode = () => props.relayModeDraft ?? props.current.settings.relayMode;

  return (
    <div class="settings-rows">
      <div class="setting-row" data-setting-target="remote.access">
        <SwitchField
          label={t('desktop.settingsRemote.allowPhoneRemoteAccess')}
          checked={props.current.settings.enabled}
          disabled={props.pending}
          onChange={(checked) => props.onToggleEnabled(checked)}
        />
      </div>

      {/* Section 2: Host Name, Power & Transport Options */}
      <div class="setting-row">
        <div class="setting-label">
          <span>{t('desktop.settingsRemote.hostDisplayName')}</span>
          <small class="muted">
            {t('desktop.settingsRemote.fingerprint')} {props.current.identity.fingerprint}
          </small>
        </div>
        <div class="setting-inline-control">
          <input
            type="text"
            class="setting-input"
            value={props.hostNameDraft}
            maxlength={64}
            aria-label={t('desktop.settingsRemote.hostDisplayName')}
            onInput={(e) => props.onHostNameInput(e.currentTarget.value)}
          />
          <Action
            disabled={!props.hostNameDirty || !props.hostNameDraft.trim() || props.pending}
            onClick={() => props.onSaveHostName()}
          >
            {t('desktop.base.save')}
          </Action>
        </div>
      </div>

      <div class="setting-row">
        <SwitchField
          label={t('desktop.settingsRemote.keepMacAwakeWhileConnected')}
          description={t('desktop.settingsRemote.preventsIdleSystemSleepWhile')}
          checked={props.current.settings.keepAwakeWhileConnected}
          disabled={props.pending}
          onChange={(checked) => props.onToggleKeepAwake(checked)}
        />
      </div>

      <div class="setting-row" data-testid="remote-allow-privilege-elevation-row">
        <SwitchField
          label={t('desktop.settingsRemote.allowRemotePrivilegeElevation')}
          description={t('desktop.settingsRemote.allowRemotePrivilegeElevationDesc')}
          checked={props.current.settings.allowRemotePrivilegeElevation !== false}
          disabled={props.pending}
          onChange={(checked) => props.onToggleAllowPrivilegeElevation(checked)}
        />
      </div>

      <div class="setting-row">
        <div class="setting-label">
          <span>{t('desktop.settingsRemote.connectionPath')}</span>
          <small class="muted">
            {props.current.lan.listening && props.current.lan.lanHint
              ? t('desktop.settingsRemote.lan', { lanHint: props.current.lan.lanHint ?? '' })
              : t('desktop.settingsRemote.encryptedRelayFallbackWhenOff')}
          </small>
        </div>
        <ChoiceGroup
          label={t('desktop.settingsRemote.connectionPath')}
          value={effectiveRelayMode()}
          items={[
            { value: 'default', label: t('desktop.settingsRemote.defaultRelay') },
            { value: 'custom', label: t('desktop.settingsRemote.customRelay') },
            { value: 'lan_only', label: t('desktop.settingsRemote.lanOnly') },
          ]}
          onChange={(mode) => props.onRelayModeSelect(mode)}
        />
      </div>

      <Show when={effectiveRelayMode() !== 'lan_only'}>
        <div class="setting-row" data-testid="relay-proxy-mode-row">
          <div class="setting-label">
            <span>{t('desktop.settingsRemote.relayNetworkProxy')}</span>
          </div>
          <ChoiceGroup
            label={t('desktop.settingsRemote.relayNetworkProxy')}
            value={props.current.settings.relayProxyMode ?? props.current.relay.proxyMode ?? 'auto'}
            items={[
              { value: 'auto', label: t('domain.appearance.auto') },
              { value: 'direct', label: t('desktop.settingsRemote.direct') },
              { value: 'system', label: t('desktop.settingsRemote.systemProxy') },
            ]}
            onChange={(mode) => props.onChangeRelayProxyMode(mode)}
          />
        </div>
      </Show>

      <Show when={effectiveRelayMode() === 'custom'}>
        <div class="setting-row">
          <div class="setting-label">
            <span>{t('desktop.settingsRemote.selfHostedRelayUrl')}</span>
            <Show
              when={props.probeFeedback}
              fallback={
                <small class="muted">
                  {props.current.relay.pinShortCode
                    ? t('desktop.settingsRemote.pinnedFingerprintMeta', { code: props.current.relay.pinShortCode })
                    : t('desktop.settingsRemote.zeroRequestsAreSentTo')}
                </small>
              }
            >
              {(fb) => <small class={fb().ok ? 'remote-probe-ok' : 'danger-link'}>{fb().text}</small>}
            </Show>
            <Show
              when={
                !props.showCustomRelaySecret &&
                !props.current.relay.hasRegisterSecret &&
                props.current.relay.errorCode !== 'REGISTER_SECRET_REQUIRED' &&
                props.current.relay.errorCode !== 'REGISTER_SECRET_INVALID'
              }
            >
              <button
                type="button"
                class="text-link-inline"
                style={{
                  'align-self': 'flex-start',
                  padding: '0',
                  border: 'none',
                  background: 'transparent',
                  'font-size': '12px',
                  color: 'var(--text-muted)',
                  cursor: 'pointer',
                  'text-decoration': 'underline',
                  'text-underline-offset': '2px',
                }}
                onClick={() => props.onRevealCustomRelaySecret()}
              >
                {t('desktop.settingsRemote.hasAccessSecretLink')}
              </button>
            </Show>
          </div>
          <div class="setting-inline-control">
            <input
              type="text"
              class="setting-input"
              placeholder={t('desktop.settingsRemote.customRelayPlaceholder')}
              value={props.customRelayDraft}
              aria-label={t('desktop.settingsRemote.selfHostedRelayUrl')}
              onInput={(e) => props.onCustomRelayInput(e.currentTarget.value)}
            />
            <Action
              disabled={!props.customRelayDraft.trim() || props.pending}
              onClick={() => props.onProbeCustomRelay()}
            >
              {t('desktop.settingsRemote.test')}
            </Action>
            <Action
              primary
              disabled={!props.customRelayDraft.trim() || props.pending}
              onClick={() => props.onSaveCustomRelay()}
            >
              {t('desktop.base.save')}
            </Action>
          </div>
        </div>
        <Show when={props.pendingPinConfirmation}>
          {(pendingPin) => (
            <div
              class="setting-row"
              data-testid="custom-relay-tofu-confirm"
              style={{
                background: 'var(--surface-l2)',
                border: '1px solid var(--field-line)',
                'border-radius': '14px',
                padding: '12px 14px',
              }}
            >
              <div class="setting-label">
                <span>{t('desktop.settingsRemote.verifyRelayFingerprintTitle')}</span>
                <small class="muted">{t('desktop.settingsRemote.verifyRelayFingerprintDesc')}</small>
                <code
                  style={{
                    'font-variant-numeric': 'tabular-nums',
                    'font-size': '13px',
                    'font-weight': '600',
                    'letter-spacing': '0.04em',
                  }}
                >
                  {pendingPin().shortFingerprint}
                </code>
              </div>
              <div class="setting-inline-control">
                <Action neutral disabled={props.pending} onClick={() => props.onTrustDiscoveredPin(pendingPin())}>
                  {t('desktop.settingsRemote.trustAndSave')}
                </Action>
              </div>
            </div>
          )}
        </Show>
        <Show
          when={
            props.showCustomRelaySecret ||
            props.current.relay.hasRegisterSecret ||
            props.current.relay.errorCode === 'REGISTER_SECRET_REQUIRED' ||
            props.current.relay.errorCode === 'REGISTER_SECRET_INVALID'
          }
        >
          <div class="setting-row" data-testid="custom-relay-access-secret-row">
            <div class="setting-label">
              <span>{t('desktop.settingsRemote.relayAccessSecret')}</span>
              <Show
                when={
                  props.current.relay.errorCode === 'REGISTER_SECRET_REQUIRED' ||
                  props.current.relay.errorCode === 'REGISTER_SECRET_INVALID'
                }
              >
                <small class="danger-link">
                  {props.current.relay.errorCode === 'REGISTER_SECRET_INVALID'
                    ? t('desktop.settingsRemote.relayAccessSecretInvalidNotice')
                    : t('desktop.settingsRemote.relayAccessSecretRequiredNotice')}
                </small>
              </Show>
            </div>
            <div class="setting-inline-control">
              <input
                type="password"
                class="setting-input"
                autocomplete="off"
                placeholder={
                  props.current.relay.hasRegisterSecret
                    ? t('desktop.settingsRemote.relayAccessSecretSavedPlaceholder')
                    : t('desktop.settingsRemote.relayAccessSecretPlaceholder')
                }
                value={props.customRelaySecretDraft}
                aria-label={t('desktop.settingsRemote.relayAccessSecret')}
                onInput={(e) => props.onCustomRelaySecretInput(e.currentTarget.value)}
              />
              <Show when={props.current.relay.hasRegisterSecret}>
                <Action disabled={props.pending} onClick={() => props.onClearCustomRelaySecret()}>
                  {t('desktop.settingsRemote.clearAccessSecret')}
                </Action>
              </Show>
            </div>
          </div>
        </Show>
        <div class="setting-row" data-testid="custom-relay-blind-push-row">
          <SwitchField
            label={t('desktop.settingsRemote.allowEncryptedOfflinePushVia')}
            description={
              (props.current.settings.pushDeliveryMode ?? 'auto') !== 'disabled'
                ? t('desktop.settingsRemote.chatAndFilesStay100')
                : t('desktop.settingsRemote.zeroNetworkRequestsToTidehand')
            }
            checked={(props.current.settings.pushDeliveryMode ?? 'auto') !== 'disabled'}
            disabled={props.pending}
            onChange={(checked) => props.onToggleCustomBlindPush(checked)}
          />
        </div>
      </Show>

      <Show when={props.current.relay.migrationBridge}>
        {(bridge) => {
          const [nowMs, setNowMs] = createSignal(Date.now());
          createEffect(
            () => Boolean(props.current.relay.migrationBridge),
            (active) => {
              if (!active) return;
              setNowMs(Date.now());
              const timer = setInterval(() => setNowMs(Date.now()), 30_000);
              return () => clearInterval(timer);
            },
          );
          const remainingMin = () => Math.max(1, Math.ceil((bridge().expiresAt - nowMs()) / 60_000));
          return (
            <div class="setting-row" data-testid="relay-migration-bridge-row">
              <div class="setting-label">
                <span>{t('desktop.settingsRemote.relayMigrationBridgeTitle')}</span>
                <small class="muted">
                  {t('desktop.settingsRemote.relayMigrationBridgeDesc', {
                    count: bridge().remainingDeviceCount,
                    minutes: remainingMin(),
                  })}
                </small>
              </div>
              <div class="setting-inline-control">
                <Action disabled={props.pending} onClick={() => props.onStopRelayMigrationBridge()}>
                  {t('desktop.settingsRemote.stopMigrationBridge')}
                </Action>
              </div>
            </div>
          );
        }}
      </Show>

      <Show when={props.current.relay.testEntryEnabled}>
        <div class="setting-row" data-testid="desktop-test-env-entry">
          <div class="setting-label">
            <span>{t('desktop.settingsRemote.testEntryRelayEnvironment')}</span>
            <Show
              when={props.envProbeFeedback}
              fallback={<small class="muted">{OFFICIAL_RELAY_URLS[props.current.relay.env]}</small>}
            >
              {(fb) => <small class={fb().ok ? 'remote-probe-ok' : 'danger-link'}>{fb().text}</small>}
            </Show>
          </div>
          <div class="setting-inline-control">
            <ChoiceGroup
              label={t('desktop.settingsRemote.testEntryRelayEnvironment')}
              value={props.current.relay.env}
              items={[
                { value: 'production' as RelayEnvironment, label: t('desktop.settingsRemote.production') },
                { value: 'staging' as RelayEnvironment, label: t('desktop.settingsRemote.staging') },
              ]}
              onChange={(nextEnv) => props.onChangeRelayEnv(nextEnv)}
            />
            <Action disabled={props.pending} onClick={() => props.onProbeOfficialEnv(props.current.relay.env)}>
              {t('desktop.settingsRemote.test')}
            </Action>
          </div>
        </div>
      </Show>

      <Show when={props.current.relay.diagnostics?.suspectedProxyCut && props.current.relay.mode !== 'lan_only'}>
        <div class="setting-row" data-testid="remote-proxy-diagnostics-row">
          <div class="setting-label">
            <span>{t('desktop.settingsRemote.proxyStabilityNotice')}</span>
            <small class="danger-link">
              {props.current.relay.diagnostics?.periodicCutIntervalSec
                ? t('desktop.settingsRemote.detectedRepeatedRelayDropsAround', {
                    p0: props.current.relay.diagnostics?.periodicCutIntervalSec ?? 0,
                    p1: (() => {
                      try {
                        return new URL(props.current.relay.url).host;
                      } catch {
                        return 'relay.tidehand.app';
                      }
                    })(),
                  })
                : t('desktop.settingsRemote.detectedRepeatedRelayHandshakeTimeouts')}
            </small>
          </div>
        </div>
      </Show>

      <div class="setting-row" data-testid="remote-push-level-row">
        <div class="setting-label">
          <span>{t('desktop.settingsRemote.mobilePushNotifications')}</span>
          <Show
            when={props.testPushFeedback}
            fallback={<small class="muted">{t('desktop.settingsRemote.defaultSendsOnlyApprovalsInput')}</small>}
          >
            {(fb) => <small class={fb().ok ? 'remote-probe-ok' : 'danger-link'}>{fb().text}</small>}
          </Show>
        </div>
        <div class="setting-inline-control">
          <ChoiceGroup
            label={t('desktop.settingsRemote.mobilePushNotifications')}
            value={(props.current.settings.pushNotificationLevel ?? 'needs_me') as PushNotificationLevel}
            items={[
              { value: 'needs_me' as PushNotificationLevel, label: t('desktop.settingsRemote.needsMe') },
              { value: 'all' as PushNotificationLevel, label: t('desktop.settingsRemote.all') },
              { value: 'off' as PushNotificationLevel, label: t('common.state.off') },
            ]}
            onChange={(next) => props.onChangePushNotificationLevel(next)}
          />
          <Action disabled={props.pending} onClick={() => props.onSendTestMobilePush()}>
            {t('desktop.settingsRemote.sendTestPush')}
          </Action>
        </div>
      </div>

      <div class="setting-row" data-testid="remote-overlay-direct-row">
        <SwitchField
          label={t('desktop.settingsRemote.virtualLanDirectTailscaleWireguard')}
          description={(() => {
            const detectedTags: string[] = [];
            if (props.current.overlay?.tailscaleDetected) detectedTags.push('Tailscale');
            if (props.current.overlay?.easyTierDetected) detectedTags.push('EasyTier');
            if (props.current.lan.dualStackIpv6) detectedTags.push(t('desktop.settingsRemote.dualStackIpv6Badge'));
            const statusPrefix = detectedTags.length > 0 ? `${detectedTags.join(' · ')} · ` : '';
            const base =
              (props.current.overlay?.endpoints.length ?? 0) > 0
                ? t('desktop.settingsRemote.ownerDevicesCanConnectDirectly', {
                    endpoints0: props.current.overlay!.endpoints[0],
                  })
                : t('desktop.settingsRemote.automaticallyUsesTailscaleMagicdnsOr');
            return `${statusPrefix}${base}`;
          })()}
          checked={props.current.settings.allowOverlayDirect !== false}
          disabled={props.pending}
          onChange={(checked) => props.onToggleOverlayDirect(checked)}
        />
      </div>

      <Show when={props.current.settings.allowOverlayDirect !== false}>
        <div class="setting-row" data-testid="remote-public-ipv6-direct-row">
          <SwitchField
            label={t('desktop.settingsRemote.publicIpv6Direct')}
            description={
              props.current.settings.allowPublicIpv6Direct &&
              (props.current.overlay?.publicIpv6Endpoints?.length ?? 0) > 0
                ? t('desktop.settingsRemote.publicIpv6DirectActive', {
                    endpoint: props.current.overlay!.publicIpv6Endpoints![0],
                  })
                : t('desktop.settingsRemote.publicIpv6DirectDesc')
            }
            checked={props.current.settings.allowPublicIpv6Direct === true}
            disabled={props.pending}
            onChange={(checked) => props.onTogglePublicIpv6Direct(checked)}
          />
        </div>
        <div class="setting-row" data-testid="remote-custom-direct-row">
          <div class="setting-label">
            <span>{t('desktop.settingsRemote.customDirectEndpoints')}</span>
            <Show
              when={props.directFeedback}
              fallback={<small class="muted">{t('desktop.settingsRemote.optionalCommaSeparatedHostPort')}</small>}
            >
              {(fb) => <small class={fb().ok ? 'remote-probe-ok' : 'danger-link'}>{fb().text}</small>}
            </Show>
          </div>
          <div class="setting-inline-control">
            <input
              type="text"
              class="setting-input"
              placeholder="mac.tail1234.ts.net:49218"
              value={props.customDirectDraft}
              aria-label={t('desktop.settingsRemote.customDirectEndpoints2')}
              onInput={(e) => props.onCustomDirectInput(e.currentTarget.value)}
            />
            <Action
              disabled={!props.customDirectDirty || props.pending}
              onClick={() => props.onSaveCustomDirectEndpoints()}
            >
              {t('desktop.base.save')}
            </Action>
          </div>
        </div>
      </Show>

      <div class="setting-row">
        <SwitchField
          label={t('desktop.settingsRemote.embeddedLocalRelay')}
          description={
            props.current.relay.localRelay?.running && props.current.relay.localRelay?.httpUrl
              ? t('desktop.settingsRemote.runningOn', { httpUrl: props.current.relay.localRelay?.httpUrl ?? '' })
              : t('desktop.settingsRemote.startALightweightLoopbackRelay')
          }
          checked={props.current.relay.localRelay?.running === true}
          disabled={props.pending}
          onChange={(checked) => props.onToggleLocalRelay(checked)}
        />
      </div>
    </div>
  );
}
