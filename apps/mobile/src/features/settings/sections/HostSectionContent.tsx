import { useEffect, useRef, useState } from 'react';
import { Alert, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { HOST_UPDATE_CAPABILITY } from '@tidehand/remote-protocol';
import {
  ConnectionDot,
  mobileConnectionBadgeColors,
  mobileConnectionStatusLabel,
} from '../../../components/ConnectionDot';
import { HostOverviewCard } from '../../../components/HostOverviewCard';
import { Reicon } from '../../../components/Reicon';
import { useVisualConnectionIndicator } from '../../../components/useVisualConnectionIndicator';
import { useRemoteActions } from '../../../context/RemoteAppContext';
import { tMobile, translateMobile } from '../../../i18n';
import { useHostSessionStore } from '../../../stores/remoteStores';
import { useMobileTheme } from '../../../theme/ThemeProvider';
import { resolveMobileWeixinStatus } from '../../bots/controlAndInsightsStore';
import { formatHostHealthSummary } from '../../hosts/hostHealth';
import { estimateMobileOfflineCacheBytes } from '../../media/hostMediaCache';
import {
  canInspectCapabilitiesOnHost,
  canViewUsageOnHost,
  getAclRoleLabel,
  isOwnerAcl,
} from '../../security/aclPermissions';
import { isHostUpdateRestarting, useHostUpdateStore } from '../../updates/hostUpdateStore';
import { SettingsActionRow, SettingsInfoRow, SettingsSection } from '../components/SettingsPrimitives';
import { HostUpdateSection } from './HostUpdateSection';
import { useSettingsRemoteDataStore, useSyncHostSettingsRemoteData } from '../settingsDataStore';

export interface HostSectionContentProps {
  onOpenHostSwitcher: () => void;
  onOpenUsage?: () => void;
  onOpenCapabilities?: () => void;
}

/**
 * Host overview, connection details, WeChat channels, and M18 ACL permissions.
 * Shared between `/settings/host` (phone/medium) and the iPad expanded split detail pane.
 */
export function HostSectionContent({ onOpenHostSwitcher, onOpenUsage, onOpenCapabilities }: HostSectionContentProps) {
  const { theme } = useMobileTheme();
  const language = useHostSessionStore((s) => s.language);
  const activeHost = useHostSessionStore((s) => s.activeHost);
  const hostSummary = useHostSessionStore((s) => s.hostSummary);
  const effectiveAcl = useHostSessionStore((s) => s.effectiveAcl);
  const hostCapabilities = useHostSessionStore((s) => s.hostCapabilities);
  const hostPoolEntries = useHostSessionStore((s) => s.hostPoolEntries);
  const connectionState = useHostSessionStore((s) => s.connectionState);

  const hostOverview = useSettingsRemoteDataStore((s) => s.hostOverview);
  const hostOverviewLoading = useSettingsRemoteDataStore((s) => s.hostOverviewLoading);
  const channels = useSettingsRemoteDataStore((s) => s.channels);
  const weixinChannels = useSettingsRemoteDataStore((s) => s.weixinChannels);
  const displayedChannels = channels.length > 0 ? channels : weixinChannels;
  const { refreshOverview } = useSyncHostSettingsRemoteData();
  const { clearLocalOfflineCache, getUserProfile, saveUserProfile } = useRemoteActions();
  const [cacheBytes, setCacheBytes] = useState<number | null>(null);
  const [clearingCache, setClearingCache] = useState(false);
  const [cacheNotice, setCacheNotice] = useState<string | null>(null);
  const [profileState, setProfileState] = useState<{
    version: number;
    displayName: string;
    supportsDisplayName: boolean;
  } | null>(null);
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState('');
  const [savingName, setSavingName] = useState(false);
  const [profileNotice, setProfileNotice] = useState<{ text: string; tone: 'success' | 'danger' } | null>(null);
  const [hostUpdateFocusTrigger, setHostUpdateFocusTrigger] = useState(0);
  const hostUpdateEntry = useHostUpdateStore((s) => (activeHost?.hostId ? s.byHost[activeHost.hostId] : undefined));
  const isHostRestarting = isHostUpdateRestarting(hostUpdateEntry);
  const supportsHostUpdate = hostCapabilities.has(HOST_UPDATE_CAPABILITY);

  useEffect(() => {
    let active = true;
    void estimateMobileOfflineCacheBytes()
      .then((bytes) => {
        if (active) setCacheBytes(bytes);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [activeHost?.hostId]);

  const formatCacheBytes = (bytes: number | null): string | undefined => {
    if (bytes === null) return undefined;
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  };

  const confirmClearCache = () => {
    Alert.alert(
      tMobile(language, 'mobile.settings.clearOfflineCacheConfirmTitle'),
      tMobile(language, 'mobile.settings.clearOfflineCacheConfirmBody'),
      [
        { text: tMobile(language, 'common.action.cancel'), style: 'cancel' },
        {
          text: tMobile(language, 'mobile.settings.clearOfflineCacheAction'),
          style: 'destructive',
          onPress: () => {
            setClearingCache(true);
            setCacheNotice(null);
            void clearLocalOfflineCache()
              .then(async () => {
                const nextBytes = await estimateMobileOfflineCacheBytes().catch(() => 0);
                setCacheBytes(nextBytes);
                setCacheNotice(tMobile(language, 'mobile.settings.clearOfflineCacheDone'));
              })
              .finally(() => {
                setClearingCache(false);
              });
          },
        },
      ],
    );
  };

  const isOnline = connectionState.kind === 'online';
  const ownerAccess = isOwnerAcl(effectiveAcl);
  const activeHostIdRef = useRef<string | undefined>(activeHost?.hostId);
  activeHostIdRef.current = activeHost?.hostId;

  useEffect(() => {
    setEditingName(false);
    setSavingName(false);
    setProfileNotice(null);
    const targetHostId = activeHost?.hostId;
    if (!targetHostId || !isOnline || !ownerAccess) {
      setProfileState(null);
      return;
    }
    let active = true;
    void getUserProfile().then((res) => {
      if (!active || activeHostIdRef.current !== targetHostId) return;
      if (res?.supportsDisplayName) {
        setProfileState({
          version: res.version,
          displayName: res.displayName,
          supportsDisplayName: true,
        });
        setNameDraft(res.displayName);
      } else {
        setProfileState(null);
      }
    });
    return () => {
      active = false;
    };
  }, [activeHost?.hostId, getUserProfile, isOnline, ownerAccess]);

  const handleSaveDisplayName = () => {
    const targetHostId = activeHost?.hostId;
    if (!targetHostId || !profileState || savingName) return;
    const trimmed = nameDraft.trim();
    if (trimmed === profileState.displayName.trim()) {
      setEditingName(false);
      return;
    }
    setSavingName(true);
    setProfileNotice(null);
    void saveUserProfile({ displayName: trimmed, expectedVersion: profileState.version })
      .then((saved) => {
        if (activeHostIdRef.current !== targetHostId) return;
        if (saved) {
          setProfileState({
            version: saved.version,
            displayName: saved.displayName,
            supportsDisplayName: true,
          });
          setNameDraft(saved.displayName);
          setEditingName(false);
          setProfileNotice({ text: tMobile(language, 'mobile.settings.yourNameSaved'), tone: 'success' });
        } else {
          setProfileNotice({ text: tMobile(language, 'mobile.settings.yourNameSaveFailed'), tone: 'danger' });
        }
      })
      .catch(() => {
        if (activeHostIdRef.current !== targetHostId) return;
        setProfileNotice({ text: tMobile(language, 'mobile.settings.yourNameSaveFailed'), tone: 'danger' });
        // Refresh the host's latest profile version so VERSION_CONFLICT never deadlocks retries,
        // while keeping the user's current nameDraft intact for immediate re-submission.
        void getUserProfile().then((fresh) => {
          if (activeHostIdRef.current !== targetHostId) return;
          if (fresh?.supportsDisplayName) {
            setProfileState({
              version: fresh.version,
              displayName: fresh.displayName,
              supportsDisplayName: true,
            });
          }
        });
      })
      .finally(() => {
        if (activeHostIdRef.current === targetHostId) {
          setSavingName(false);
        }
      });
  };
  const allowViewUsage = canViewUsageOnHost(hostCapabilities);
  const allowInspectCaps = canInspectCapabilitiesOnHost(effectiveAcl, hostCapabilities);
  const indicator = useVisualConnectionIndicator(connectionState);
  const badgeStatus = isHostRestarting && !isOnline ? 'connecting' : indicator.status;
  const badgePalette = mobileConnectionBadgeColors(theme, badgeStatus);
  const hostHealthLine = formatHostHealthSummary(hostSummary, language);

  let routeEndpoint = isHostRestarting
    ? tMobile(language, 'mobile.settings.hostUpdateStatusRestartingHint')
    : translateMobile(language, 'statusHostOffline');
  if (activeHost) {
    const activeEntry = hostPoolEntries.find((e) => e.profile.hostId === activeHost.hostId);
    const activeLanAddr = activeEntry?.profile.dynamicLanHint ?? activeHost.lanHint;
    const activeDirectAddr = activeEntry?.profile.activeEndpoint;
    let relayHostLabel = activeHost.relayUrl;
    try {
      relayHostLabel = new URL(activeHost.relayUrl).host || activeHost.relayUrl;
    } catch {
      // Keep raw URL when not parseable.
    }
    if (isOnline) {
      routeEndpoint =
        connectionState.route === 'lan'
          ? (activeDirectAddr ?? activeLanAddr ?? translateMobile(language, 'settingsRouteLan'))
          : connectionState.route === 'overlay'
            ? (activeDirectAddr ??
              activeEntry?.profile.overlayHints?.[0] ??
              activeHost.overlayHints?.[0] ??
              translateMobile(language, 'settingsRouteOverlay'))
            : relayHostLabel;
    }
  }

  const permissionItems = [
    effectiveAcl?.isOwner
      ? tMobile(language, 'mobile.settings.fullManagement')
      : effectiveAcl?.capabilities?.canCreateDedicatedBot
        ? tMobile(language, 'mobile.settings.dedicatedBotSlots', {
            p0: effectiveAcl.capabilities.remainingDedicatedBotSlots ?? 0,
          })
        : tMobile(language, 'mobile.settings.grantedBotsOnly'),
    effectiveAcl?.capabilities?.canApproveTools === 'full'
      ? tMobile(language, 'mobile.settings.toolApprovals')
      : effectiveAcl?.capabilities?.canApproveTools === 'self_high_risk'
        ? tMobile(language, 'mobile.settings.ownHighRiskApprovals')
        : effectiveAcl?.capabilities?.canApproveTools === 'low_risk_only'
          ? tMobile(language, 'mobile.settings.lowRiskApprovals')
          : tMobile(language, 'mobile.settings.approvalsDelegatedToOwner'),
    effectiveAcl?.capabilities?.workspaceBrowseAndDiff ? tMobile(language, 'mobile.settings.workspaceBrowse') : null,
    effectiveAcl?.capabilities?.memoryAccess === 'full'
      ? tMobile(language, 'mobile.settings.fullMemory')
      : effectiveAcl?.capabilities?.memoryAccess === 'member_isolated'
        ? tMobile(language, 'mobile.settings.personalIsolatedMemory')
        : effectiveAcl?.capabilities?.memoryAccess === 'dedicated_only'
          ? tMobile(language, 'mobile.settings.dedicatedMemory')
          : null,
    !effectiveAcl?.isOwner && effectiveAcl?.capabilities?.skillAccess === 'bound_safe'
      ? tMobile(language, 'mobile.settings.boundSafeSkills')
      : !effectiveAcl?.isOwner && effectiveAcl?.capabilities?.skillAccess === 'bound_all'
        ? tMobile(language, 'mobile.settings.boundAllSkills')
        : null,
    !effectiveAcl?.isOwner && effectiveAcl?.capabilities?.shellAccess === 'sandboxed'
      ? tMobile(language, 'mobile.settings.sandboxedShell')
      : !effectiveAcl?.isOwner && effectiveAcl?.capabilities?.shellAccess === 'unsandboxed'
        ? tMobile(language, 'mobile.settings.unsandboxedShell')
        : null,
    !effectiveAcl?.isOwner && effectiveAcl?.capabilities?.canManagePersonalSchedules
      ? tMobile(language, 'mobile.settings.personalSchedules')
      : null,
    !effectiveAcl?.isOwner && effectiveAcl?.capabilities?.allowHostUpdates
      ? tMobile(language, 'mobile.settings.remoteHostUpdates')
      : null,
  ].filter((x): x is string => Boolean(x));

  return (
    <View style={styles.stack}>
      <SettingsSection
        title={tMobile(language, 'mobile.settings.sectionConnection')}
        footer={
          isOnline && connectionState.route === 'relay' ? translateMobile(language, 'settingsLocalNetworkHint') : null
        }
      >
        <View style={styles.hostHeaderRow}>
          <View style={styles.hostTitleCol}>
            <Text style={[styles.hostName, { color: theme.colors.text }]} numberOfLines={1}>
              {activeHost?.hostName ?? tMobile(language, 'mobile.settings.notConnected')}
            </Text>
            {hostHealthLine ? (
              <Text
                style={[styles.healthText, { color: theme.colors.muted }]}
                numberOfLines={1}
                testID="settings.hostHealth"
              >
                {hostHealthLine}
              </Text>
            ) : null}
          </View>
          <View style={[styles.statusBadge, { backgroundColor: badgePalette.bg, borderRadius: theme.radius.pill }]}>
            <ConnectionDot status={badgeStatus} size={7} />
            <Text style={[styles.statusBadgeText, { color: badgePalette.fg }]}>
              {isHostRestarting && !isOnline
                ? tMobile(language, 'mobile.settings.hostUpdateStatusRestartingBadge')
                : mobileConnectionStatusLabel(language, indicator.status)}
            </Text>
          </View>
        </View>
        {activeHost ? (
          <SettingsInfoRow
            icon="wifi"
            label={tMobile(language, 'mobile.settings.sectionRoute')}
            value={routeEndpoint}
          />
        ) : null}
        {activeHost ? (
          <SettingsInfoRow
            icon="lock"
            label={tMobile(language, 'mobile.settings.sectionEncryption')}
            value="Ed25519 · X25519 · AES-256-GCM"
          />
        ) : null}
        <SettingsActionRow
          icon="refresh"
          title={tMobile(language, 'mobile.settings.managePairedHosts')}
          value={tMobile(language, 'mobile.settings.hostCountSummary', { count: hostPoolEntries.length })}
          tone="accent"
          onPress={onOpenHostSwitcher}
          testID="settings.host.manageHosts"
        />
      </SettingsSection>

      {activeHost && isOnline && ownerAccess && hostOverview ? (
        <HostOverviewCard
          language={language}
          snapshot={hostOverview}
          refreshing={hostOverviewLoading}
          onRefresh={refreshOverview}
          onOpenUsage={allowViewUsage ? onOpenUsage : undefined}
          onOpenCapabilities={allowInspectCaps ? onOpenCapabilities : undefined}
          onOpenHostUpdate={supportsHostUpdate ? () => setHostUpdateFocusTrigger((n) => n + 1) : undefined}
        />
      ) : null}

      <HostUpdateSection focusTrigger={hostUpdateFocusTrigger} />

      {ownerAccess && displayedChannels.length > 0 ? (
        <SettingsSection
          title={tMobile(language, 'mobile.settings.sectionExternalChannels')}
          footer={tMobile(language, 'mobile.settings.channelsDesktopManageHint')}
        >
          {displayedChannels.map((ch) => {
            const statusInfo = resolveMobileWeixinStatus(ch);
            const badgeColor =
              statusInfo.tone === 'success'
                ? theme.colors.success
                : statusInfo.tone === 'danger'
                  ? theme.colors.danger
                  : statusInfo.tone === 'warning'
                    ? theme.colors.warning
                    : theme.colors.muted;
            const showAlertIcon = statusInfo.tone === 'danger' || statusInfo.tone === 'warning';
            const platformBadge =
              ch.platform === 'weixin'
                ? tMobile(language, 'mobile.settings.channelPlatformWeixin')
                : ch.platform === 'feishu'
                  ? tMobile(language, 'mobile.settings.channelPlatformFeishu')
                  : ch.platform === 'telegram'
                    ? 'Telegram'
                    : ch.platform === 'slack'
                      ? 'Slack'
                      : ch.platform === 'discord'
                        ? 'Discord'
                        : ch.platform === 'dingtalk'
                          ? tMobile(language, 'mobile.settings.channelPlatformDingtalk')
                          : ch.platform === 'wecom'
                            ? tMobile(language, 'mobile.settings.channelPlatformWecom')
                            : ch.platform;
            return (
              <View key={ch.id} style={styles.wxRow} testID={`settings.weixinChannel.${ch.id}`}>
                <Reicon
                  name={showAlertIcon ? 'alertCircle' : 'send'}
                  color={showAlertIcon ? badgeColor : theme.colors.textSecondary}
                  size={17}
                  boxSize={22}
                />
                <View style={styles.wxBody}>
                  <View style={styles.wxTopLine}>
                    <Text style={[styles.wxName, { color: theme.colors.text }]} numberOfLines={1}>
                      {ch.name || `${platformBadge}`}
                    </Text>
                    <View
                      style={[
                        styles.statusBadge,
                        { backgroundColor: theme.colors.quiet, borderRadius: theme.radius.pill },
                      ]}
                    >
                      <Text style={[styles.wxBadgeText, { color: theme.colors.muted }]}>{platformBadge}</Text>
                      <View style={[styles.wxDot, { backgroundColor: badgeColor }]} />
                      <Text style={[styles.wxBadgeText, { color: theme.colors.textSecondary }]}>
                        {tMobile(language, statusInfo.labelKey)}
                      </Text>
                    </View>
                  </View>
                  {showAlertIcon ? (
                    <Text
                      style={[
                        styles.wxHint,
                        { color: statusInfo.tone === 'danger' ? theme.colors.dangerFg : theme.colors.warningFg },
                      ]}
                    >
                      {ch.platform === 'weixin'
                        ? tMobile(language, statusInfo.hintKey)
                        : tMobile(language, 'mobile.settings.channelsDesktopManageHint')}
                    </Text>
                  ) : null}
                </View>
              </View>
            );
          })}
        </SettingsSection>
      ) : null}

      {activeHost &&
      ((ownerAccess && isOnline && profileState?.supportsDisplayName) ||
        (!ownerAccess && effectiveAcl?.displayName)) ? (
        <SettingsSection
          title={tMobile(language, 'mobile.settings.sectionProfile')}
          footer={ownerAccess ? tMobile(language, 'mobile.settings.yourNameFooter') : null}
          messages={profileNotice ? [{ text: profileNotice.text, tone: profileNotice.tone }] : []}
        >
          {ownerAccess && profileState ? (
            editingName ? (
              <View style={styles.profileEditWrap}>
                <TextInput
                  style={[
                    styles.profileInput,
                    {
                      color: theme.colors.text,
                      backgroundColor: theme.colors.quiet,
                      borderColor: theme.colors.border,
                      borderRadius: theme.radius.md,
                    },
                  ]}
                  value={nameDraft}
                  onChangeText={setNameDraft}
                  placeholder={tMobile(language, 'mobile.settings.yourNamePlaceholder')}
                  placeholderTextColor={theme.colors.muted}
                  maxLength={64}
                  autoFocus
                  returnKeyType="done"
                  editable={!savingName}
                  onSubmitEditing={handleSaveDisplayName}
                  testID="settings.profile.nameInput"
                />
                <View style={styles.profileActionsRow}>
                  <Pressable
                    style={[
                      styles.profileBtn,
                      { backgroundColor: theme.colors.quiet, borderRadius: theme.radius.pill },
                    ]}
                    disabled={savingName}
                    onPress={() => {
                      setNameDraft(profileState.displayName);
                      setEditingName(false);
                    }}
                  >
                    <Text style={[styles.profileBtnText, { color: theme.colors.textSecondary }]}>
                      {tMobile(language, 'common.action.cancel')}
                    </Text>
                  </Pressable>
                  <Pressable
                    style={[
                      styles.profileBtn,
                      { backgroundColor: theme.colors.ctaNeutral, borderRadius: theme.radius.pill },
                    ]}
                    disabled={savingName}
                    onPress={handleSaveDisplayName}
                    testID="settings.profile.saveName"
                  >
                    <Text style={[styles.profileBtnText, { color: theme.colors.onCtaNeutral }]}>
                      {tMobile(language, 'common.action.save')}
                    </Text>
                  </Pressable>
                </View>
              </View>
            ) : (
              <SettingsActionRow
                icon="users"
                title={tMobile(language, 'mobile.settings.yourNameLabel')}
                value={profileState.displayName || tMobile(language, 'mobile.settings.yourNameNotSet')}
                onPress={() => {
                  setNameDraft(profileState.displayName);
                  setProfileNotice(null);
                  setEditingName(true);
                }}
                testID="settings.profile.editName"
              />
            )
          ) : (
            <SettingsInfoRow
              icon="users"
              label={tMobile(language, 'mobile.settings.yourNameLabel')}
              value={effectiveAcl?.displayName ?? ''}
              valueTone="text"
            />
          )}
        </SettingsSection>
      ) : null}

      {activeHost ? (
        <SettingsSection
          title={tMobile(language, 'mobile.settings.accessRolePermissions')}
          footer={tMobile(language, 'mobile.settings.managingMembersAclPermissionsPaired')}
        >
          <SettingsInfoRow
            icon="shieldCheck"
            label={tMobile(language, 'mobile.settings.diagRoleLabel')}
            value={getAclRoleLabel(effectiveAcl, language)}
            valueTone="text"
          />
          <View style={styles.aclPillsWrap}>
            {permissionItems.map((pill) => (
              <View key={pill} style={[styles.aclPill, { backgroundColor: theme.colors.quiet }]}>
                <Text style={[styles.aclPillText, { color: theme.colors.textSecondary }]}>{pill}</Text>
              </View>
            ))}
          </View>
        </SettingsSection>
      ) : null}

      <SettingsSection
        title={tMobile(language, 'mobile.settings.sectionOfflineCache')}
        footer={tMobile(language, 'mobile.settings.clearOfflineCacheFooter')}
        messages={cacheNotice ? [{ text: cacheNotice, tone: 'success', testID: 'settings.cacheClearedNotice' }] : []}
      >
        <SettingsActionRow
          icon="refresh"
          title={tMobile(language, 'mobile.settings.clearOfflineCacheTitle')}
          value={formatCacheBytes(cacheBytes)}
          tone="danger"
          disabled={clearingCache}
          onPress={confirmClearCache}
          testID="settings.clearOfflineCache"
        />
      </SettingsSection>
    </View>
  );
}

const styles = StyleSheet.create({
  stack: { gap: 20 },
  hostHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 14,
    gap: 12,
  },
  hostTitleCol: { flex: 1, minWidth: 0, gap: 3 },
  hostName: { fontSize: 16, fontWeight: '600' },
  healthText: { fontSize: 12.5 },
  statusBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 4,
    flexShrink: 0,
  },
  statusBadgeText: { fontSize: 12, fontWeight: '600' },
  wxRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    paddingHorizontal: 16,
    paddingVertical: 13,
    gap: 12,
  },
  wxBody: { flex: 1, minWidth: 0, gap: 4 },
  wxTopLine: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  wxName: { flex: 1, minWidth: 0, fontSize: 15, fontWeight: '500' },
  wxDot: { width: 6, height: 6, borderRadius: 3 },
  wxBadgeText: { fontSize: 11.5, fontWeight: '600' },
  wxHint: { fontSize: 12, lineHeight: 17 },
  aclPillsWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 12,
  },
  aclPill: {
    paddingHorizontal: 12,
    paddingVertical: 5,
    borderRadius: 999,
  },
  aclPillText: { fontSize: 12, fontWeight: '500' },
  profileEditWrap: {
    paddingHorizontal: 16,
    paddingVertical: 12,
    gap: 10,
  },
  profileInput: {
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 15,
  },
  profileActionsRow: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 8,
  },
  profileBtn: {
    paddingHorizontal: 14,
    paddingVertical: 7,
  },
  profileBtnText: {
    fontSize: 13,
    fontWeight: '600',
  },
});
