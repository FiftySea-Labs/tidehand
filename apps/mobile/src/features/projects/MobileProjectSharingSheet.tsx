import type { ProjectConversationMode } from '@tidehand/remote-protocol';
import { useEffect, useState } from 'react';
import { ActivityIndicator, Alert, Pressable, StyleSheet, Switch, Text, View } from 'react-native';
import { mobileToast } from '../../components/toast';
import { tMobile, type MobileLanguage } from '../../i18n';
import { getAclPresetLabel } from '../security/aclPermissions';
import type { MobileTheme } from '../../theme/tokens';
import type { MobileProjectDirResponse } from './projectClient';
import { MobileProjectDirectoryPickerContent } from './MobileProjectDirectoryPickerSheet';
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
  const [pickerMemberId, setPickerMemberId] = useState<string | null>(null);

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

  if (loading) {
    return (
      <View style={{ padding: 24, alignItems: 'center' }}>
        <ActivityIndicator color={c.accent} />
      </View>
    );
  }

  if (members.length === 0) {
    return <Text style={[styles.empty, { color: c.muted }]}>{tMobile(language, 'mobile.projects.sharingEmpty')}</Text>;
  }

  const pickerMember = pickerMemberId ? (members.find((m) => m.principalId === pickerMemberId) ?? null) : null;

  // Render excluded-folder picker in-sheet inside Settings modal to avoid stacking a second native Modal on iOS.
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

  return (
    <View style={styles.root}>
      {members.map((m) => {
        const isDesktopManaged = m.mode === 'manage';
        const draft = getDraft(m);
        const shared = draft.mode !== 'none';
        return (
          <View
            key={m.principalId}
            style={[styles.memberCard, { backgroundColor: c.surfaceL2, borderColor: c.border }]}
            testID={`projectSharing.member.${m.principalId}`}
          >
            <View style={styles.memberHead}>
              <View style={{ flex: 1 }}>
                <Text style={[styles.name, { color: c.text }]}>{m.displayName}</Text>
                <Text style={[styles.meta, { color: c.muted }]}>{getAclPresetLabel(m.preset, language)}</Text>
              </View>
              {!isDesktopManaged ? (
                <Pressable
                  disabled={savingId === m.principalId}
                  onPress={() => void handleSave(m)}
                  style={[
                    styles.ctaBtn,
                    { backgroundColor: c.ctaNeutral, opacity: savingId === m.principalId ? 0.55 : 1 },
                  ]}
                  testID={`projectSharing.save.${m.principalId}`}
                >
                  <Text style={[styles.ctaText, { color: c.onCtaNeutral }]}>
                    {tMobile(language, savingId === m.principalId ? 'mobile.projects.saving' : 'mobile.projects.save')}
                  </Text>
                </Pressable>
              ) : null}
            </View>

            {isDesktopManaged ? (
              <View style={styles.pillRow}>
                <View style={[styles.pill, { backgroundColor: c.selected, borderColor: c.border }]}>
                  <Text style={[styles.pillText, { color: c.text }]}>
                    {tMobile(language, 'mobile.projects.sharingManagedOnDesktop')}
                  </Text>
                </View>
              </View>
            ) : (
              <>
                <View style={styles.pillRow}>
                  {(
                    [
                      ['none', 'mobile.projects.sharingNone'],
                      ['view_only', 'mobile.projects.sharingViewOnly'],
                      ['collaborate', 'mobile.projects.sharingCollaborate'],
                    ] as const
                  ).map(([mode, labelKey]) => (
                    <Pressable
                      key={mode}
                      onPress={() => patchDraft(m, (cur) => ({ ...cur, mode }))}
                      style={[
                        styles.pill,
                        {
                          backgroundColor: draft.mode === mode ? c.selected : c.surface,
                          borderColor: c.border,
                        },
                      ]}
                    >
                      <Text style={[styles.pillText, { color: draft.mode === mode ? c.text : c.muted }]}>
                        {tMobile(language, labelKey)}
                      </Text>
                    </Pressable>
                  ))}
                </View>

                {shared ? (
                  <>
                    <View style={styles.subRow}>
                      <Text style={[styles.meta, { color: c.muted }]}>
                        {tMobile(language, 'mobile.projects.sharingConvLabel')}
                      </Text>
                      <View style={styles.pillRow}>
                        {(
                          [
                            ['isolated', 'mobile.projects.sharingConvIsolated'],
                            ['shared', 'mobile.projects.sharingConvShared'],
                          ] as const
                        ).map(([cm, labelKey]) => (
                          <Pressable
                            key={cm}
                            onPress={() => patchDraft(m, (cur) => ({ ...cur, conversationMode: cm }))}
                            style={[
                              styles.pill,
                              {
                                backgroundColor: draft.conversationMode === cm ? c.selected : c.surface,
                                borderColor: c.border,
                              },
                            ]}
                          >
                            <Text
                              style={[styles.pillText, { color: draft.conversationMode === cm ? c.text : c.muted }]}
                            >
                              {tMobile(language, labelKey)}
                            </Text>
                          </Pressable>
                        ))}
                      </View>
                    </View>

                    <View style={styles.subRow}>
                      <View style={{ flex: 1 }}>
                        <Text style={[styles.meta, { color: c.muted }]}>
                          {tMobile(language, 'mobile.projects.sharingExcludedLabel')}
                        </Text>
                        <Text style={[styles.meta, { color: c.textSecondary }]} numberOfLines={2}>
                          {draft.excludedSubdirs.length > 0
                            ? draft.excludedSubdirs.join(', ')
                            : tMobile(language, 'mobile.projects.noneConfigured')}
                        </Text>
                      </View>
                      <Pressable
                        onPress={() => setPickerMemberId(m.principalId)}
                        style={[styles.pill, { borderColor: c.border, backgroundColor: c.surface }]}
                      >
                        <Text style={[styles.pillText, { color: c.text }]}>
                          {tMobile(language, 'mobile.projects.chooseFolder')}
                        </Text>
                      </Pressable>
                    </View>

                    <View style={styles.subRow}>
                      <Text style={[styles.meta, { color: c.textSecondary, flex: 1 }]}>
                        {tMobile(language, 'mobile.projects.sharingSyncExecutors')}
                      </Text>
                      <Switch
                        value={draft.syncBaseExecutors}
                        onValueChange={(v) => patchDraft(m, (cur) => ({ ...cur, syncBaseExecutors: v }))}
                      />
                    </View>
                  </>
                ) : null}
              </>
            )}
          </View>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { gap: 10 },
  empty: { paddingVertical: 24, textAlign: 'center', fontSize: 13 },
  memberCard: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 12,
    gap: 10,
  },
  memberHead: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  name: { fontSize: 14, fontWeight: '600' },
  meta: { fontSize: 12 },
  pillRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  pill: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  pillText: { fontSize: 12, fontWeight: '500' },
  subRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  ctaBtn: { paddingHorizontal: 12, paddingVertical: 6, borderRadius: 999 },
  ctaText: { fontSize: 12, fontWeight: '600' },
});
