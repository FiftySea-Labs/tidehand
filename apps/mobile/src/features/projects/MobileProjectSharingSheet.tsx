import type { ProjectConversationMode } from '@tidehand/remote-protocol';
import { useEffect, useState } from 'react';
import { ActivityIndicator, Alert, Pressable, StyleSheet, Text, View } from 'react-native';
import { Reicon } from '../../components/Reicon';
import { mobileToast } from '../../components/toast';
import { tMobile, type MobileLanguage } from '../../i18n';
import type { MobileTheme } from '../../theme/tokens';
import { getAclPresetLabel } from '../security/aclPermissions';
import {
  SettingsActionRow,
  SettingsInfoRow,
  SettingsNavRow,
  SettingsOptionList,
  SettingsSection,
  SettingsSwitchRow,
} from '../settings/components/SettingsPrimitives';
import { MobileProjectDirectoryPickerContent } from './MobileProjectDirectoryPickerSheet';
import type { MobileProjectDirResponse } from './projectClient';
import type { MobileProjectSharingMember } from './projectV3Client';

interface SharingDraft {
  mode: 'none' | 'view_only' | 'collaborate';
  conversationMode: ProjectConversationMode;
  excludedSubdirs: string[];
  syncBaseExecutors: boolean;
}

export function MobileProjectSharingPanel(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  projectId: string;
  onRegisterBackHandler?: (handler: (() => boolean) | null) => void;
  onListDir: (relDir: string) => Promise<MobileProjectDirResponse>;
  onListSharing: () => Promise<{ members: MobileProjectSharingMember[] }>;
  onUpdateSharing: (params: {
    principalId: string;
    expectedVersion?: number;
    mode: 'none' | 'view_only' | 'collaborate';
    conversationMode?: ProjectConversationMode;
    excludedSubdirs?: string[];
    syncBaseExecutors?: boolean;
    confirmSharePrivacyIsolated?: boolean;
  }) => Promise<{ member: MobileProjectSharingMember }>;
}) {
  const { theme, language, projectId } = props;
  const c = theme.colors;
  const [loading, setLoading] = useState(true);
  const [members, setMembers] = useState<MobileProjectSharingMember[]>([]);
  const [drafts, setDrafts] = useState<Record<string, SharingDraft>>({});
  const [savingId, setSavingId] = useState<string | null>(null);
  const [activeMemberId, setActiveMemberId] = useState<string | null>(null);
  const [pickerMemberId, setPickerMemberId] = useState<string | null>(null);
  const { onRegisterBackHandler } = props;

  useEffect(() => {
    if (!onRegisterBackHandler) return;
    onRegisterBackHandler(() => {
      if (pickerMemberId) {
        setPickerMemberId(null);
        return true;
      }
      if (activeMemberId) {
        setActiveMemberId(null);
        return true;
      }
      return false;
    });
    return () => onRegisterBackHandler(null);
  }, [activeMemberId, onRegisterBackHandler, pickerMemberId]);

  const load = async () => {
    setLoading(true);
    try {
      const res = await props.onListSharing();
      setMembers(res.members ?? []);
      setDrafts({});
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code === 'VERSION_CONFLICT') {
        mobileToast.info(tMobile(language, 'mobile.projects.sharingVersionConflictToast'));
        await load();
      } else {
        Alert.alert(
          tMobile(language, 'mobile.projects.settingsTabSharing'),
          err instanceof Error ? err.message : String(err),
        );
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, [projectId]);

  const getDraft = (m: MobileProjectSharingMember): SharingDraft => {
    const existing = drafts[m.principalId];
    if (existing) return existing;
    const mode = m.mode === 'view_only' || m.mode === 'collaborate' ? m.mode : 'none';
    return {
      mode,
      conversationMode: m.conversationMode === 'shared' ? 'shared' : 'isolated',
      excludedSubdirs: [...m.excludedSubdirs],
      syncBaseExecutors: m.missingBoundExecutorsCount > 0,
    };
  };

  const patchDraft = (m: MobileProjectSharingMember, fn: (cur: SharingDraft) => SharingDraft) => {
    setDrafts((prev) => ({ ...prev, [m.principalId]: fn(prev[m.principalId] ?? getDraft(m)) }));
  };

  const handleSave = async (m: MobileProjectSharingMember, confirmSharePrivacyIsolated = false) => {
    const draft = getDraft(m);
    setSavingId(m.principalId);
    try {
      const res = await props.onUpdateSharing({
        principalId: m.principalId,
        expectedVersion: m.version,
        mode: draft.mode,
        conversationMode: draft.conversationMode,
        excludedSubdirs: draft.excludedSubdirs,
        syncBaseExecutors: draft.syncBaseExecutors,
        ...(confirmSharePrivacyIsolated ? { confirmSharePrivacyIsolated: true } : {}),
      });
      setMembers((prev) => prev.map((row) => (row.principalId === m.principalId ? res.member : row)));
      setDrafts((prev) => {
        const next = { ...prev };
        delete next[m.principalId];
        return next;
      });
      mobileToast.success(tMobile(language, 'mobile.projects.sharingSavedToast', { name: m.displayName }));
      setActiveMemberId(null);
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code === 'PROJECT_PRIVACY_ISOLATED_SHARING_BLOCKED' && !confirmSharePrivacyIsolated) {
        Alert.alert(
          tMobile(language, 'mobile.projects.privacyIsolatedShareConfirmTitle'),
          tMobile(language, 'mobile.projects.privacyIsolatedShareConfirmDesc', { name: m.displayName }),
          [
            { text: tMobile(language, 'mobile.projects.cancel'), style: 'cancel' },
            {
              text: tMobile(language, 'mobile.projects.privacyIsolatedShareConfirmAction'),
              style: 'destructive',
              onPress: () => void handleSave(m, true),
            },
          ],
        );
      } else if (code === 'VERSION_CONFLICT') {
        mobileToast.info(tMobile(language, 'mobile.projects.sharingVersionConflictToast'));
        await load();
      } else {
        Alert.alert(
          tMobile(language, 'mobile.projects.settingsTabSharing'),
          err instanceof Error ? err.message : String(err),
        );
      }
    } finally {
      setSavingId(null);
    }
  };

  const modeLabel = (mode: MobileProjectSharingMember['mode']) => {
    if (mode === 'manage') return tMobile(language, 'mobile.projects.sharingManagedOnDesktop');
    if (mode === 'collaborate') return tMobile(language, 'mobile.projects.sharingCollaborate');
    if (mode === 'view_only') return tMobile(language, 'mobile.projects.sharingViewOnly');
    return tMobile(language, 'mobile.projects.sharingNone');
  };

  if (loading) {
    return (
      <View style={styles.loadingWrap}>
        <ActivityIndicator color={c.accent} />
      </View>
    );
  }

  if (members.length === 0) {
    return (
      <SettingsSection
        title={tMobile(language, 'mobile.projects.settingsTabSharing')}
        footer={tMobile(language, 'mobile.projects.sharingEmpty')}
      >
        <SettingsInfoRow icon="users" label={tMobile(language, 'mobile.projects.settingsTabSharing')} value="0" />
      </SettingsSection>
    );
  }

  const pickerMember = pickerMemberId ? (members.find((m) => m.principalId === pickerMemberId) ?? null) : null;
  if (pickerMember) {
    return (
      <MobileProjectDirectoryPickerContent
        theme={theme}
        language={language}
        title={tMobile(language, 'mobile.projects.sharingExcludedLabel')}
        selectedDirs={getDraft(pickerMember).excludedSubdirs}
        multiSelect
        allowRoot={false}
        onListDir={props.onListDir}
        onToggleMulti={(dir) => {
          patchDraft(pickerMember, (cur) => {
            const exists = cur.excludedSubdirs.some((d) => d.toLowerCase() === dir.toLowerCase());
            if (exists) {
              return {
                ...cur,
                excludedSubdirs: cur.excludedSubdirs.filter((d) => d.toLowerCase() !== dir.toLowerCase()),
              };
            }
            if (cur.excludedSubdirs.length >= 64) return cur;
            return { ...cur, excludedSubdirs: [...cur.excludedSubdirs, dir] };
          });
        }}
        onDone={() => setPickerMemberId(null)}
      />
    );
  }

  const activeMember = activeMemberId ? (members.find((m) => m.principalId === activeMemberId) ?? null) : null;
  if (activeMember) {
    const isDesktopManaged = activeMember.mode === 'manage';
    const draft = getDraft(activeMember);
    const shared = draft.mode !== 'none';

    return (
      <View style={styles.root} testID={`projectSharing.member.${activeMember.principalId}`}>
        <Pressable onPress={() => setActiveMemberId(null)} style={styles.memberBackRow}>
          <Reicon name="chevronLeft" color={c.accent} size={16} boxSize={18} />
          <Text style={[styles.memberBackText, { color: c.accent }]}>
            {tMobile(language, 'mobile.projects.settingsTabSharing')}
          </Text>
        </Pressable>

        <SettingsSection title={`${activeMember.displayName} · ${getAclPresetLabel(activeMember.preset, language)}`}>
          {isDesktopManaged ? (
            <SettingsInfoRow
              icon="shieldCheck"
              label={tMobile(language, 'mobile.projects.settingsAccessRole')}
              value={tMobile(language, 'mobile.projects.sharingManagedOnDesktop')}
            />
          ) : (
            <SettingsOptionList
              options={[
                { value: 'none', label: tMobile(language, 'mobile.projects.sharingNone') },
                { value: 'view_only', label: tMobile(language, 'mobile.projects.sharingViewOnly') },
                { value: 'collaborate', label: tMobile(language, 'mobile.projects.sharingCollaborate') },
              ]}
              selectedValue={draft.mode}
              onSelect={(mode) => patchDraft(activeMember, (cur) => ({ ...cur, mode }))}
            />
          )}
        </SettingsSection>

        {!isDesktopManaged && shared ? (
          <>
            <SettingsSection title={tMobile(language, 'mobile.projects.sharingConvLabel')}>
              <SettingsOptionList
                options={[
                  { value: 'isolated', label: tMobile(language, 'mobile.projects.sharingConvIsolated') },
                  { value: 'shared', label: tMobile(language, 'mobile.projects.sharingConvShared') },
                ]}
                selectedValue={draft.conversationMode}
                onSelect={(cm) => patchDraft(activeMember, (cur) => ({ ...cur, conversationMode: cm }))}
              />
            </SettingsSection>

            <SettingsSection>
              <SettingsNavRow
                icon="folder"
                title={tMobile(language, 'mobile.projects.sharingExcludedLabel')}
                value={
                  draft.excludedSubdirs.length > 0
                    ? String(draft.excludedSubdirs.length)
                    : tMobile(language, 'mobile.projects.noneConfigured')
                }
                onPress={() => setPickerMemberId(activeMember.principalId)}
              />
              <SettingsSwitchRow
                title={tMobile(language, 'mobile.projects.sharingSyncExecutors')}
                value={draft.syncBaseExecutors}
                onValueChange={(v) => patchDraft(activeMember, (cur) => ({ ...cur, syncBaseExecutors: v }))}
              />
            </SettingsSection>
          </>
        ) : null}

        {!isDesktopManaged ? (
          <SettingsSection>
            <SettingsActionRow
              title={tMobile(
                language,
                savingId === activeMember.principalId ? 'mobile.projects.saving' : 'mobile.projects.save',
              )}
              tone="accent"
              centered
              disabled={savingId === activeMember.principalId}
              onPress={() => void handleSave(activeMember)}
              testID={`projectSharing.save.${activeMember.principalId}`}
            />
          </SettingsSection>
        ) : null}
      </View>
    );
  }

  return (
    <SettingsSection title={tMobile(language, 'mobile.projects.settingsTabSharing')}>
      {members.map((m) => (
        <SettingsNavRow
          key={m.principalId}
          icon="users"
          title={m.displayName}
          value={modeLabel(drafts[m.principalId]?.mode ?? m.mode)}
          onPress={() => setActiveMemberId(m.principalId)}
          testID={`projectSharing.member.${m.principalId}`}
        />
      ))}
    </SettingsSection>
  );
}

const styles = StyleSheet.create({
  root: { gap: 16 },
  loadingWrap: { padding: 24, alignItems: 'center' },
  memberBackRow: { flexDirection: 'row', alignItems: 'center', gap: 4, paddingVertical: 2 },
  memberBackText: { fontSize: 13.5, fontWeight: '500' },
});
