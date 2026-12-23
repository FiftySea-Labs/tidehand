import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system';
import * as LocalAuthentication from 'expo-local-authentication';
import { useEffect, useState, type ReactNode } from 'react';
import {
  ActivityIndicator,
  Alert,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';
import { Reicon } from '../../components/Reicon';
import { SafeModal } from '../../components/SafeModal';
import { mobileToast } from '../../components/toast';
import { shareFileSafely } from '../media/safeSharing';
import type { MobileBotSummary } from '../bots/botChatStore';
import type { MobileFlowSummary } from '../flows/flowStore';
import type { MobileGroupChat } from '../groups/groupChatStore';
import { tMobile, type MobileLanguage } from '../../i18n';
import { MOBILE_OVERLAY_COLORS, type MobileTheme } from '../../theme/tokens';
import type { MobileProjectDetail, MobileProjectDirResponse } from './projectClient';
import {
  MOBILE_PROJECT_ICONS,
  MOBILE_PROJECT_TONES,
  type MobileProjectMemoryFileSummary,
  type MobileProjectMemoryProposal,
} from './projectGovernanceClient';
import { MobileProjectDirectoryPickerContent } from './MobileProjectDirectoryPickerSheet';
import { MobileProjectMemoryPanel } from './MobileProjectMemoryPanel';
import {
  MobileProjectIdentityBadge,
  resolveMobileProjectIcon,
  resolveMobileProjectTone,
} from './MobileProjectPrimitives';
import { lockMobileProjectNow, markMobileProjectUnlocked } from './useProjectSecondaryLock';

type SettingsTab = 'general' | 'members' | 'memory' | 'sharing' | 'advanced';

export function MobileProjectSettingsSheet(props: {
  visible: boolean;
  theme: MobileTheme;
  language: MobileLanguage;
  detail: MobileProjectDetail | null;
  isOwner?: boolean;
  supportsV2: boolean;
  supportsV3?: boolean;
  allBots: readonly MobileBotSummary[];
  allGroups: readonly MobileGroupChat[];
  allFlows: readonly MobileFlowSummary[];
  sharingSlot?: ReactNode;
  onListDir: (relDir: string) => Promise<MobileProjectDirResponse>;
  onUpdateProject: (patch: {
    name?: string;
    icon?: string;
    color?: string;
    leadBotId?: string;
    inboxDir?: string;
    immutableDirs?: string[];
    autoRolloverEnabled?: boolean;
    privacyIsolated?: boolean;
    revokeExistingShares?: boolean;
    secondaryLock?: boolean;
  }) => Promise<void>;
  onLinkEntity: (kind: 'bot' | 'group' | 'flow', entityId: string) => Promise<void>;
  onUnlinkEntity: (kind: 'bot' | 'group' | 'flow', entityId: string) => Promise<void>;
  onReadMemory: (fileName?: string) => Promise<{ content: string; sha256: string }>;
  onWriteMemory: (content: string, expectedSha256?: string, fileName?: string) => Promise<void>;
  onListMemoryFiles: () => Promise<{ files: MobileProjectMemoryFileSummary[] }>;
  onDeleteMemoryFile: (fileName: string) => Promise<void>;
  onListProposals: () => Promise<{ proposals: MobileProjectMemoryProposal[] }>;
  onApplyProposal: (proposalId: string, forceOverwrite?: boolean) => Promise<void>;
  onRejectProposal: (proposalId: string) => Promise<void>;
  onRebuildIndex?: () => Promise<{ indexedCount: number; updatedCount: number; removedCount: number }>;
  onExportBundle: () => Promise<{ bundle: Record<string, unknown> }>;
  onImportBundle: (bundle: Record<string, unknown>) => Promise<void>;
  onArchiveProject: (archived: boolean) => Promise<void>;
  onDeleteProject: (removeMetadataDir: boolean) => Promise<void>;
  onClose: () => void;
}) {
  const { theme, language, detail } = props;
  const c = theme.colors;
  const project = detail?.project;

  const [tab, setTab] = useState<SettingsTab>('general');
  const [name, setName] = useState('');
  const [icon, setIcon] = useState('folder');
  const [color, setColor] = useState('coral');
  const [leadBotId, setLeadBotId] = useState('');
  const [inboxDir, setInboxDir] = useState('');
  const [immutableDirs, setImmutableDirs] = useState<string[]>([]);
  const [autoRollover, setAutoRollover] = useState(true);
  const [privacyIsolated, setPrivacyIsolated] = useState(false);
  const [secondaryLock, setSecondaryLock] = useState(false);
  const [deviceAuthEnrolled, setDeviceAuthEnrolled] = useState<boolean | null>(null);
  const [savingGeneral, setSavingGeneral] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [dirPickerMode, setDirPickerMode] = useState<'inbox' | 'immutable' | null>(null);
  const [removeMetadata, setRemoveMetadata] = useState(false);

  useEffect(() => {
    if (!props.visible) return;
    let cancelled = false;
    void LocalAuthentication.getEnrolledLevelAsync()
      .then((level) => {
        if (!cancelled) setDeviceAuthEnrolled(level !== LocalAuthentication.SecurityLevel.NONE);
      })
      .catch(() => {
        if (!cancelled) setDeviceAuthEnrolled(false);
      });
    return () => {
      cancelled = true;
    };
  }, [props.visible]);

  useEffect(() => {
    if (!props.visible || !project) return;
    setTab('general');
    setName(project.name);
    setIcon(project.icon || 'folder');
    setColor(resolveMobileProjectTone(project.color, project.id));
    setLeadBotId(project.leadBotId);
    setInboxDir(detail?.manifest?.inboxDir ?? project.inboxDir ?? '');
    setImmutableDirs([...(detail?.manifest?.immutableDirs ?? [])]);
    setAutoRollover(detail?.manifest?.autoRolloverEnabled !== false);
    setPrivacyIsolated(project.privacyIsolated === true || detail?.manifest?.privacyIsolated === true);
    setSecondaryLock(project.secondaryLock === true || detail?.manifest?.secondaryLock === true);
    setRemoveMetadata(false);
  }, [
    detail?.manifest?.autoRolloverEnabled,
    detail?.manifest?.immutableDirs,
    detail?.manifest?.inboxDir,
    detail?.manifest?.privacyIsolated,
    detail?.manifest?.secondaryLock,
    project,
    props.visible,
  ]);

  if (!project) return null;

  const tabs: Array<[SettingsTab, string]> = [
    ['general', tMobile(language, 'mobile.projects.settingsTabGeneral')],
    ['members', tMobile(language, 'mobile.projects.settingsTabMembers')],
    ['memory', tMobile(language, 'mobile.projects.settingsTabMemory')],
    ...(props.supportsV3 && props.sharingSlot
      ? ([['sharing', tMobile(language, 'mobile.projects.settingsTabSharing')]] as Array<[SettingsTab, string]>)
      : []),
    ['advanced', tMobile(language, 'mobile.projects.settingsTabAdvanced')],
  ];

  const canEditOwnerFields = props.isOwner !== false;

  const handleSaveGeneral = async (revokeExistingShares = false) => {
    const cleanName = name.trim();
    if (!cleanName) return;
    setSavingGeneral(true);
    try {
      await props.onUpdateProject({
        name: cleanName,
        icon,
        color,
        leadBotId,
        inboxDir,
        autoRolloverEnabled: autoRollover,
        ...(canEditOwnerFields
          ? {
              immutableDirs,
              privacyIsolated,
              secondaryLock,
              ...(revokeExistingShares ? { revokeExistingShares: true } : {}),
            }
          : {}),
      });
      if (canEditOwnerFields) {
        if (secondaryLock) markMobileProjectUnlocked(project.id);
        else lockMobileProjectNow(project.id);
      }
      mobileToast.success(tMobile(language, 'mobile.projects.saved'));
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code === 'PROJECT_PRIVACY_ISOLATED_HAS_ACTIVE_SHARES' && !revokeExistingShares) {
        Alert.alert(
          tMobile(language, 'mobile.projects.privacyIsolatedRevokeSharesTitle'),
          tMobile(language, 'mobile.projects.privacyIsolatedRevokeSharesDesc'),
          [
            { text: tMobile(language, 'mobile.projects.cancel'), style: 'cancel' },
            {
              text: tMobile(language, 'mobile.projects.privacyIsolatedRevokeSharesAction'),
              style: 'destructive',
              onPress: () => void handleSaveGeneral(true),
            },
          ],
        );
      } else {
        Alert.alert(
          tMobile(language, 'mobile.projects.settingsTitle'),
          err instanceof Error ? err.message : String(err),
        );
      }
    } finally {
      setSavingGeneral(false);
    }
  };

  const handleExportBundle = async () => {
    setBusyAction('export');
    try {
      const res = await props.onExportBundle();
      if (!FileSystem.cacheDirectory) throw new Error('Cache directory unavailable');
      const slug = project.name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 48) || 'project';
      const uri = `${FileSystem.cacheDirectory}${slug}-config-${Date.now()}.json`;
      await FileSystem.writeAsStringAsync(uri, JSON.stringify(res.bundle, null, 2), {
        encoding: FileSystem.EncodingType.UTF8,
      });
      await shareFileSafely(uri, { mimeType: 'application/json', dialogTitle: `${slug}-config.json` });
    } catch (err) {
      Alert.alert(tMobile(language, 'mobile.projects.exportBundle'), err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleImportBundle = async () => {
    setBusyAction('import');
    try {
      const picked = await DocumentPicker.getDocumentAsync({
        type: ['application/json', '*/*'],
        copyToCacheDirectory: true,
      });
      if (picked.canceled || !picked.assets?.[0]?.uri) return;
      const raw = await FileSystem.readAsStringAsync(picked.assets[0].uri, { encoding: FileSystem.EncodingType.UTF8 });
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      await props.onImportBundle(parsed);
      mobileToast.success(tMobile(language, 'mobile.projects.importBundleDone'));
    } catch (err) {
      Alert.alert(tMobile(language, 'mobile.projects.importBundle'), err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleRebuildIndex = async () => {
    if (!props.onRebuildIndex) return;
    setBusyAction('rebuild');
    try {
      const res = await props.onRebuildIndex();
      mobileToast.success(tMobile(language, 'mobile.projects.indexRebuiltToast', { count: res.indexedCount }));
    } catch (err) {
      Alert.alert(tMobile(language, 'mobile.projects.rebuildIndex'), err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleDeleteConfirm = () => {
    Alert.alert(
      tMobile(language, 'mobile.projects.deleteProjectTitle'),
      tMobile(language, 'mobile.projects.deleteProjectDesc', { name: project.name }),
      [
        { text: tMobile(language, 'mobile.projects.cancel'), style: 'cancel' },
        {
          text: tMobile(language, 'mobile.projects.deleteProjectConfirm'),
          style: 'destructive',
          onPress: () => {
            setBusyAction('delete');
            void props
              .onDeleteProject(removeMetadata)
              .then(() => props.onClose())
              .catch((err) =>
                Alert.alert(
                  tMobile(language, 'mobile.projects.deleteProjectTitle'),
                  err instanceof Error ? err.message : String(err),
                ),
              )
              .finally(() => setBusyAction(null));
          },
        },
      ],
    );
  };

  const boundBotIds = new Set([project.leadBotId, ...(project.memberBotIds ?? [])]);
  const boundGroupIds = new Set(project.groupChatIds ?? []);
  const boundFlowIds = new Set(project.flowIds ?? []);
  const botNamesById = new Map(props.allBots.map((b) => [b.id, b.name]));

  return (
    <SafeModal visible={props.visible} transparent animationType="fade" onRequestClose={props.onClose}>
      <View style={[styles.backdrop, { backgroundColor: MOBILE_OVERLAY_COLORS.scrimSheet }]}>
        <Pressable style={StyleSheet.absoluteFill} onPress={props.onClose} />
        <View style={[styles.card, { backgroundColor: c.surfaceL3, borderColor: c.fieldBorder }]}>
          {dirPickerMode !== null ? (
            <View style={{ padding: 16 }}>
              <MobileProjectDirectoryPickerContent
                theme={theme}
                language={language}
                title={tMobile(
                  language,
                  dirPickerMode === 'inbox' ? 'mobile.projects.inboxDirLabel' : 'mobile.projects.immutableDirsLabel',
                )}
                initialDir={dirPickerMode === 'inbox' ? inboxDir : ''}
                selectedDirs={dirPickerMode === 'immutable' ? immutableDirs : undefined}
                multiSelect={dirPickerMode === 'immutable'}
                allowRoot={dirPickerMode === 'inbox'}
                onListDir={props.onListDir}
                onSelectSingle={(dir) => setInboxDir(dir)}
                onToggleMulti={(dir) => {
                  setImmutableDirs((prev) =>
                    prev.some((d) => d.toLowerCase() === dir.toLowerCase())
                      ? prev.filter((d) => d.toLowerCase() !== dir.toLowerCase())
                      : [...prev, dir],
                  );
                }}
                onDone={() => setDirPickerMode(null)}
              />
            </View>
          ) : (
            <>
              <View style={[styles.head, { borderBottomColor: c.border }]}>
                <Text style={[styles.title, { color: c.text }]}>
                  {tMobile(language, 'mobile.projects.settingsTitle')}
                </Text>
                <Pressable onPress={props.onClose} hitSlop={8}>
                  <Reicon name="x" color={c.muted} size={16} boxSize={20} />
                </Pressable>
              </View>

              <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.tabRow}>
                {tabs.map(([id, label]) => {
                  const active = tab === id;
                  return (
                    <Pressable
                      key={id}
                      onPress={() => setTab(id)}
                      style={[
                        styles.tabChip,
                        { backgroundColor: active ? c.selected : c.surfaceL2, borderColor: c.border },
                      ]}
                      testID={`projectSettings.tab.${id}`}
                    >
                      <Text style={[styles.tabText, { color: active ? c.text : c.muted }]}>{label}</Text>
                    </Pressable>
                  );
                })}
              </ScrollView>

              <ScrollView style={styles.scroll} contentContainerStyle={styles.body} keyboardShouldPersistTaps="handled">
                {tab === 'general' ? (
                  <>
                    <View style={styles.identityPreviewRow}>
                      <MobileProjectIdentityBadge
                        theme={theme}
                        projectId={project.id}
                        icon={icon}
                        color={color}
                        templateId={project.templateId}
                        size="lg"
                      />
                      <TextInput
                        value={name}
                        onChangeText={setName}
                        placeholder={tMobile(language, 'mobile.projects.projectName')}
                        placeholderTextColor={c.muted}
                        style={[
                          styles.input,
                          { flex: 1, backgroundColor: c.surfaceL2, borderColor: c.fieldBorder, color: c.text },
                        ]}
                      />
                    </View>

                    <Text style={[styles.label, { color: c.muted }]}>
                      {tMobile(language, 'mobile.projects.identityColor')}
                    </Text>
                    <View style={styles.chipWrap}>
                      {MOBILE_PROJECT_TONES.map((tone) => {
                        const pal = theme.avatarTones[tone] ?? theme.avatarTones.coral;
                        const selected = color === tone;
                        return (
                          <Pressable
                            key={tone}
                            onPress={() => setColor(tone)}
                            style={[
                              styles.toneDot,
                              {
                                backgroundColor: pal.bg,
                                borderColor: selected ? c.text : c.border,
                                borderWidth: selected ? 2 : 1,
                              },
                            ]}
                          />
                        );
                      })}
                    </View>

                    <Text style={[styles.label, { color: c.muted }]}>
                      {tMobile(language, 'mobile.projects.identityIcon')}
                    </Text>
                    <View style={styles.chipWrap}>
                      {MOBILE_PROJECT_ICONS.map((ic) => {
                        const selected = icon === ic;
                        return (
                          <Pressable
                            key={ic}
                            onPress={() => setIcon(ic)}
                            style={[
                              styles.iconChoice,
                              {
                                backgroundColor: selected ? c.selected : c.surfaceL2,
                                borderColor: selected ? c.text : c.border,
                              },
                            ]}
                          >
                            <Reicon name={resolveMobileProjectIcon(ic)} color={c.text} size={15} boxSize={18} />
                          </Pressable>
                        );
                      })}
                    </View>

                    <Text style={[styles.label, { color: c.muted }]}>
                      {tMobile(language, 'mobile.projects.leadBotLabel')}
                    </Text>
                    <ScrollView
                      horizontal
                      showsHorizontalScrollIndicator={false}
                      contentContainerStyle={styles.chipRow}
                    >
                      {props.allBots
                        .filter((b) => !b.archived)
                        .map((b) => {
                          const selected = b.id === leadBotId;
                          return (
                            <Pressable
                              key={b.id}
                              onPress={() => setLeadBotId(b.id)}
                              style={[
                                styles.optionChip,
                                { backgroundColor: selected ? c.selected : c.surfaceL2, borderColor: c.border },
                              ]}
                            >
                              <Text style={[styles.optionText, { color: selected ? c.text : c.textSecondary }]}>
                                {b.name}
                              </Text>
                            </Pressable>
                          );
                        })}
                    </ScrollView>

                    <View style={[styles.settingRow, { borderColor: c.border, backgroundColor: c.surfaceL2 }]}>
                      <View style={{ flex: 1 }}>
                        <Text style={[styles.rowTitle, { color: c.text }]}>
                          {tMobile(language, 'mobile.projects.inboxDirLabel')}
                        </Text>
                        <Text style={[styles.meta, { color: c.muted }]}>
                          {inboxDir ? `/${inboxDir}` : tMobile(language, 'mobile.projects.backToRoot')}
                        </Text>
                      </View>
                      <Pressable
                        onPress={() => setDirPickerMode('inbox')}
                        style={[styles.ghostBtn, { borderColor: c.border }]}
                      >
                        <Text style={[styles.ghostText, { color: c.text }]}>
                          {tMobile(language, 'mobile.projects.chooseFolder')}
                        </Text>
                      </Pressable>
                    </View>

                    {canEditOwnerFields ? (
                      <View style={[styles.settingRow, { borderColor: c.border, backgroundColor: c.surfaceL2 }]}>
                        <View style={{ flex: 1 }}>
                          <Text style={[styles.rowTitle, { color: c.text }]}>
                            {tMobile(language, 'mobile.projects.immutableDirsLabel')}
                          </Text>
                          <Text style={[styles.meta, { color: c.muted }]} numberOfLines={2}>
                            {immutableDirs.length > 0
                              ? immutableDirs.join(', ')
                              : tMobile(language, 'mobile.projects.noneConfigured')}
                          </Text>
                        </View>
                        <Pressable
                          onPress={() => setDirPickerMode('immutable')}
                          style={[styles.ghostBtn, { borderColor: c.border }]}
                        >
                          <Text style={[styles.ghostText, { color: c.text }]}>
                            {tMobile(language, 'mobile.projects.chooseFolder')}
                          </Text>
                        </Pressable>
                      </View>
                    ) : null}

                    <View style={[styles.settingRow, { borderColor: c.border, backgroundColor: c.surfaceL2 }]}>
                      <Text style={[styles.rowTitle, { color: c.text, flex: 1 }]}>
                        {tMobile(language, 'mobile.projects.autoRolloverLabel')}
                      </Text>
                      <Switch value={autoRollover} onValueChange={setAutoRollover} />
                    </View>

                    {canEditOwnerFields ? (
                      <>
                        <View style={[styles.settingRow, { borderColor: c.border, backgroundColor: c.surfaceL2 }]}>
                          <View style={{ flex: 1 }}>
                            <Text style={[styles.rowTitle, { color: c.text }]}>
                              {tMobile(language, 'mobile.projects.privacyIsolatedLabel')}
                            </Text>
                            <Text style={[styles.meta, { color: c.muted }]}>
                              {tMobile(language, 'mobile.projects.privacyIsolatedDesc')}
                            </Text>
                          </View>
                          <Switch value={privacyIsolated} onValueChange={setPrivacyIsolated} />
                        </View>
                        <View style={[styles.settingRow, { borderColor: c.border, backgroundColor: c.surfaceL2 }]}>
                          <View style={{ flex: 1 }}>
                            <Text style={[styles.rowTitle, { color: c.text }]}>
                              {tMobile(language, 'mobile.projects.secondaryLockLabel')}
                            </Text>
                            <Text style={[styles.meta, { color: c.muted }]}>
                              {deviceAuthEnrolled === false && !secondaryLock
                                ? tMobile(language, 'mobile.projects.secondaryLockNeedsDeviceAuth')
                                : tMobile(language, 'mobile.projects.secondaryLockDesc')}
                            </Text>
                          </View>
                          <Switch
                            value={secondaryLock}
                            disabled={!secondaryLock && deviceAuthEnrolled === false}
                            onValueChange={(next) => {
                              if (next && deviceAuthEnrolled === false) return;
                              setSecondaryLock(next);
                            }}
                          />
                        </View>
                      </>
                    ) : null}

                    <Pressable
                      disabled={savingGeneral}
                      onPress={() => void handleSaveGeneral()}
                      style={[styles.primaryBtn, { backgroundColor: c.ctaNeutral, opacity: savingGeneral ? 0.55 : 1 }]}
                      testID="projectSettings.saveGeneral"
                    >
                      <Text style={[styles.primaryBtnText, { color: c.onCtaNeutral }]}>
                        {tMobile(language, savingGeneral ? 'mobile.projects.saving' : 'mobile.projects.save')}
                      </Text>
                    </Pressable>
                  </>
                ) : tab === 'members' ? (
                  <>
                    <Text style={[styles.label, { color: c.muted }]}>BOTs</Text>
                    {props.allBots
                      .filter((b) => !b.archived)
                      .map((bot) => {
                        const linked = boundBotIds.has(bot.id);
                        const isLead = bot.id === project.leadBotId;
                        return (
                          <View
                            key={bot.id}
                            style={[styles.settingRow, { borderColor: c.border, backgroundColor: c.surfaceL2 }]}
                          >
                            <Text style={[styles.rowTitle, { color: c.text, flex: 1 }]} numberOfLines={1}>
                              {bot.name}
                              {isLead ? ` (${tMobile(language, 'mobile.projects.leadBadge')})` : ''}
                            </Text>
                            {!isLead ? (
                              <Pressable
                                onPress={() =>
                                  void (linked
                                    ? props.onUnlinkEntity('bot', bot.id)
                                    : props.onLinkEntity('bot', bot.id))
                                }
                                style={[
                                  styles.ghostBtn,
                                  { borderColor: c.border, backgroundColor: linked ? c.selected : 'transparent' },
                                ]}
                              >
                                <Text style={[styles.ghostText, { color: c.text }]}>
                                  {tMobile(language, linked ? 'mobile.projects.unlink' : 'mobile.projects.link')}
                                </Text>
                              </Pressable>
                            ) : null}
                          </View>
                        );
                      })}

                    <Text style={[styles.label, { color: c.muted }]}>
                      {tMobile(language, 'mobile.workspace.groups')}
                    </Text>
                    {props.allGroups
                      .filter((g) => !g.archived)
                      .map((g) => {
                        const linked = boundGroupIds.has(g.id);
                        return (
                          <View
                            key={g.id}
                            style={[styles.settingRow, { borderColor: c.border, backgroundColor: c.surfaceL2 }]}
                          >
                            <Text style={[styles.rowTitle, { color: c.text, flex: 1 }]} numberOfLines={1}>
                              {g.name}
                            </Text>
                            <Pressable
                              onPress={() =>
                                void (linked ? props.onUnlinkEntity('group', g.id) : props.onLinkEntity('group', g.id))
                              }
                              style={[
                                styles.ghostBtn,
                                { borderColor: c.border, backgroundColor: linked ? c.selected : 'transparent' },
                              ]}
                            >
                              <Text style={[styles.ghostText, { color: c.text }]}>
                                {tMobile(language, linked ? 'mobile.projects.unlink' : 'mobile.projects.link')}
                              </Text>
                            </Pressable>
                          </View>
                        );
                      })}

                    <Text style={[styles.label, { color: c.muted }]}>
                      {tMobile(language, 'mobile.projects.tabFlows')}
                    </Text>
                    {props.allFlows
                      .filter((f) => !f.archived)
                      .map((f) => {
                        const linked = boundFlowIds.has(f.id);
                        return (
                          <View
                            key={f.id}
                            style={[styles.settingRow, { borderColor: c.border, backgroundColor: c.surfaceL2 }]}
                          >
                            <Text style={[styles.rowTitle, { color: c.text, flex: 1 }]} numberOfLines={1}>
                              {f.name}
                            </Text>
                            <Pressable
                              onPress={() =>
                                void (linked ? props.onUnlinkEntity('flow', f.id) : props.onLinkEntity('flow', f.id))
                              }
                              style={[
                                styles.ghostBtn,
                                { borderColor: c.border, backgroundColor: linked ? c.selected : 'transparent' },
                              ]}
                            >
                              <Text style={[styles.ghostText, { color: c.text }]}>
                                {tMobile(language, linked ? 'mobile.projects.unlink' : 'mobile.projects.link')}
                              </Text>
                            </Pressable>
                          </View>
                        );
                      })}
                  </>
                ) : tab === 'memory' ? (
                  <MobileProjectMemoryPanel
                    theme={theme}
                    language={language}
                    projectId={project.id}
                    botNamesById={botNamesById}
                    onReadMemory={props.onReadMemory}
                    onWriteMemory={props.onWriteMemory}
                    onListMemoryFiles={props.onListMemoryFiles}
                    onDeleteMemoryFile={props.onDeleteMemoryFile}
                    onListProposals={props.onListProposals}
                    onApplyProposal={props.onApplyProposal}
                    onRejectProposal={props.onRejectProposal}
                  />
                ) : tab === 'sharing' && props.sharingSlot ? (
                  props.sharingSlot
                ) : (
                  <>
                    {props.supportsV2 && props.onRebuildIndex ? (
                      <View style={[styles.settingRow, { borderColor: c.border, backgroundColor: c.surfaceL2 }]}>
                        <Text style={[styles.rowTitle, { color: c.text, flex: 1 }]}>
                          {tMobile(language, 'mobile.projects.rebuildIndex')}
                        </Text>
                        <Pressable
                          disabled={Boolean(busyAction)}
                          onPress={() => void handleRebuildIndex()}
                          style={[styles.ghostBtn, { borderColor: c.border }]}
                        >
                          {busyAction === 'rebuild' ? (
                            <ActivityIndicator size="small" color={c.accent} />
                          ) : (
                            <Text style={[styles.ghostText, { color: c.text }]}>
                              {tMobile(language, 'mobile.projects.runFlow')}
                            </Text>
                          )}
                        </Pressable>
                      </View>
                    ) : null}

                    <View style={[styles.settingRow, { borderColor: c.border, backgroundColor: c.surfaceL2 }]}>
                      <Text style={[styles.rowTitle, { color: c.text, flex: 1 }]}>
                        {tMobile(language, 'mobile.projects.exportBundle')}
                      </Text>
                      <Pressable
                        disabled={Boolean(busyAction)}
                        onPress={() => void handleExportBundle()}
                        style={[styles.ghostBtn, { borderColor: c.border }]}
                      >
                        <Text style={[styles.ghostText, { color: c.text }]}>
                          {tMobile(language, 'mobile.projects.exportShare')}
                        </Text>
                      </Pressable>
                    </View>

                    <View style={[styles.settingRow, { borderColor: c.border, backgroundColor: c.surfaceL2 }]}>
                      <Text style={[styles.rowTitle, { color: c.text, flex: 1 }]}>
                        {tMobile(language, 'mobile.projects.importBundle')}
                      </Text>
                      <Pressable
                        disabled={Boolean(busyAction)}
                        onPress={() => void handleImportBundle()}
                        style={[styles.ghostBtn, { borderColor: c.border }]}
                      >
                        <Text style={[styles.ghostText, { color: c.text }]}>
                          {tMobile(language, 'mobile.projects.select')}
                        </Text>
                      </Pressable>
                    </View>

                    <View style={[styles.settingRow, { borderColor: c.border, backgroundColor: c.surfaceL2 }]}>
                      <Text style={[styles.rowTitle, { color: c.text, flex: 1 }]}>
                        {tMobile(
                          language,
                          project.archived ? 'mobile.projects.unarchiveProject' : 'mobile.projects.archiveProject',
                        )}
                      </Text>
                      <Pressable
                        disabled={Boolean(busyAction)}
                        onPress={() => {
                          setBusyAction('archive');
                          void props
                            .onArchiveProject(!project.archived)
                            .then(() => {
                              mobileToast.success(tMobile(language, 'mobile.projects.saved'));
                              props.onClose();
                            })
                            .catch((err) =>
                              Alert.alert(
                                tMobile(language, 'mobile.projects.settingsTitle'),
                                err instanceof Error ? err.message : String(err),
                              ),
                            )
                            .finally(() => setBusyAction(null));
                        }}
                        style={[styles.ghostBtn, { borderColor: c.border }]}
                      >
                        <Text style={[styles.ghostText, { color: c.text }]}>
                          {tMobile(
                            language,
                            project.archived ? 'mobile.projects.unarchiveProject' : 'mobile.projects.archiveProject',
                          )}
                        </Text>
                      </Pressable>
                    </View>

                    <View style={[styles.dangerCard, { borderColor: c.danger, backgroundColor: c.surfaceL2 }]}>
                      <View style={styles.dangerToggleRow}>
                        <Text style={[styles.meta, { color: c.textSecondary, flex: 1 }]}>
                          {tMobile(language, 'mobile.projects.removeMetadataDirToggle')}
                        </Text>
                        <Switch value={removeMetadata} onValueChange={setRemoveMetadata} />
                      </View>
                      <Pressable
                        disabled={Boolean(busyAction)}
                        onPress={handleDeleteConfirm}
                        style={[styles.dangerBtn, { borderColor: c.danger }]}
                        testID="projectSettings.deleteProject"
                      >
                        <Text style={[styles.dangerBtnText, { color: c.danger }]}>
                          {tMobile(language, 'mobile.projects.deleteProjectTitle')}
                        </Text>
                      </Pressable>
                    </View>
                  </>
                )}
              </ScrollView>
            </>
          )}
        </View>
      </View>
    </SafeModal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, justifyContent: 'flex-end' },
  card: {
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    borderWidth: StyleSheet.hairlineWidth,
    maxHeight: '86%',
    paddingBottom: 24,
  },
  head: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  title: { fontSize: 16, fontWeight: '600' },
  tabRow: { paddingHorizontal: 16, paddingVertical: 10, gap: 8 },
  tabChip: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  tabText: { fontSize: 12.5, fontWeight: '600' },
  scroll: { maxHeight: 520 },
  body: { paddingHorizontal: 16, paddingBottom: 20, gap: 10 },
  identityPreviewRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  input: {
    height: 40,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    fontSize: 14,
  },
  label: { fontSize: 12, fontWeight: '600', marginTop: 4 },
  chipWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chipRow: { gap: 8 },
  toneDot: { width: 28, height: 28, borderRadius: 14 },
  iconChoice: {
    width: 34,
    height: 34,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  optionChip: {
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  optionText: { fontSize: 12.5, fontWeight: '500' },
  settingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 11,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  rowTitle: { fontSize: 13.5, fontWeight: '500' },
  meta: { fontSize: 12 },
  ghostBtn: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  ghostText: { fontSize: 12, fontWeight: '500' },
  primaryBtn: { alignSelf: 'flex-end', paddingHorizontal: 18, paddingVertical: 10, borderRadius: 999, marginTop: 4 },
  primaryBtnText: { fontSize: 13, fontWeight: '600' },
  dangerCard: {
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 12,
    gap: 10,
    marginTop: 4,
  },
  dangerToggleRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  dangerBtn: {
    alignItems: 'center',
    paddingVertical: 9,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  dangerBtnText: { fontSize: 13, fontWeight: '600' },
});
