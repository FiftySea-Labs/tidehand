import { useState } from 'react';
import { KeyboardAvoidingView, Platform, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { Reicon } from '../../components/Reicon';
import { SafeModal } from '../../components/SafeModal';
import { tMobile, type MobileLanguage } from '../../i18n';
import { MOBILE_OVERLAY_COLORS, type MobileTheme } from '../../theme/tokens';
import type { MobileProjectDirResponse, MobileProjectFileEntry, MobileProjectSummary } from './projectClient';
import { MobileProjectDirectoryPickerContent } from './MobileProjectDirectoryPickerSheet';

export type MobileProjectEntryDialogState =
  | { mode: 'create'; kind: 'md' | 'thesis' | 'csv' | 'folder'; value: string }
  | { mode: 'rename'; entry: MobileProjectFileEntry; value: string }
  | { mode: 'move'; entry: MobileProjectFileEntry; value: string }
  | null;

export function MobileProjectModals(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  isOwner: boolean;
  supportsV2?: boolean;
  switcherOpen: boolean;
  onCloseSwitcher: () => void;
  boundMembers: Array<{ kind: 'bot' | 'group'; id: string; name: string }>;
  activeEntity: { kind: 'bot' | 'group'; id: string } | null;
  onSelectMember: (member: { kind: 'bot' | 'group'; id: string }) => void;
  projectSwitcherOpen?: boolean;
  onCloseProjectSwitcher?: () => void;
  allProjects?: readonly MobileProjectSummary[];
  currentProjectId?: string;
  onSelectProject?: (projectId: string) => void;
  captureSheet: { title: string; targetDir: string; text: string } | null;
  onChangeCaptureText: (text: string) => void;
  onCloseCapture: () => void;
  onSubmitCapture: () => void;
  entryMenuTarget: MobileProjectFileEntry | null;
  onCloseEntryMenu: () => void;
  onPinToggle: (entry: MobileProjectFileEntry) => void;
  onStartRename: (entry: MobileProjectFileEntry) => void;
  onStartMove: (entry: MobileProjectFileEntry) => void;
  onListDir?: (relDir: string) => Promise<MobileProjectDirResponse>;
  onDeleteEntry: (entry: MobileProjectFileEntry) => void;
  entryDialog: MobileProjectEntryDialogState;
  onChangeEntryDialog: (next: MobileProjectEntryDialogState) => void;
  onSubmitEntryDialog: () => void;
  settingsOpen?: boolean;
  onCloseSettings?: () => void;
  settingsName?: string;
  onChangeSettingsName?: (v: string) => void;
  settingsMemory?: string;
  onChangeSettingsMemory?: (v: string) => void;
  onSaveSettings?: () => void;
}) {
  const { theme, language } = props;
  const [browsingMoveDir, setBrowsingMoveDir] = useState(false);

  return (
    <>
      {/* BOT / Group Switcher Sheet */}
      <SafeModal visible={props.switcherOpen} transparent animationType="fade" onRequestClose={props.onCloseSwitcher}>
        <View style={[styles.sheetBackdrop, { backgroundColor: MOBILE_OVERLAY_COLORS.scrimSheet }]}>
          <Pressable style={StyleSheet.absoluteFill} onPress={props.onCloseSwitcher} />
          <View
            style={[
              styles.sheetCard,
              {
                backgroundColor: theme.colors.surfaceL3,
                borderColor: theme.colors.fieldBorder,
                shadowColor: MOBILE_OVERLAY_COLORS.shadow,
              },
            ]}
          >
            <Text style={[styles.title, { color: theme.colors.text, marginBottom: 10 }]}>
              {tMobile(language, 'mobile.projects.switchMember')}
            </Text>
            {props.boundMembers.map((member) => (
              <Pressable
                key={`${member.kind}:${member.id}`}
                onPress={() => props.onSelectMember(member)}
                style={[
                  styles.sheetRow,
                  {
                    backgroundColor:
                      props.activeEntity?.kind === member.kind && props.activeEntity?.id === member.id
                        ? theme.colors.selected
                        : 'transparent',
                  },
                ]}
              >
                <Reicon
                  name={member.kind === 'group' ? 'users' : 'bots'}
                  color={theme.colors.textSecondary}
                  size={16}
                  boxSize={20}
                />
                <Text style={[styles.rowTitle, { color: theme.colors.text }]}>{member.name}</Text>
              </Pressable>
            ))}
          </View>
        </View>
      </SafeModal>

      {/* Capture Quick-Action Modal */}
      <SafeModal
        visible={Boolean(props.captureSheet)}
        transparent
        animationType="fade"
        onRequestClose={props.onCloseCapture}
      >
        <KeyboardAvoidingView
          style={[styles.sheetBackdrop, { backgroundColor: MOBILE_OVERLAY_COLORS.scrimSheet }]}
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        >
          <Pressable style={StyleSheet.absoluteFill} onPress={props.onCloseCapture} />
          <View
            style={[
              styles.sheetCard,
              {
                backgroundColor: theme.colors.surfaceL3,
                borderColor: theme.colors.fieldBorder,
                shadowColor: MOBILE_OVERLAY_COLORS.shadow,
              },
            ]}
          >
            <Text style={[styles.title, { color: theme.colors.text, marginBottom: 10 }]}>
              {props.captureSheet?.title ?? ''}
            </Text>
            <TextInput
              multiline
              value={props.captureSheet?.text ?? ''}
              onChangeText={props.onChangeCaptureText}
              placeholder={tMobile(language, 'mobile.projects.capturePlaceholder')}
              placeholderTextColor={theme.colors.muted}
              textAlignVertical="top"
              style={[
                styles.multilineBox,
                {
                  backgroundColor: theme.colors.surfaceL2,
                  borderColor: theme.colors.fieldBorder,
                  color: theme.colors.text,
                },
              ]}
            />
            <View style={styles.actionsRow}>
              <Pressable onPress={props.onCloseCapture} style={[styles.chipBtn, { borderColor: theme.colors.border }]}>
                <Text style={[styles.chipText, { color: theme.colors.textSecondary }]}>
                  {tMobile(language, 'mobile.projects.cancel')}
                </Text>
              </Pressable>
              <Pressable
                disabled={!props.captureSheet?.text.trim()}
                onPress={props.onSubmitCapture}
                style={[
                  styles.saveBtn,
                  {
                    backgroundColor: theme.colors.ctaNeutral,
                    opacity: props.captureSheet?.text.trim() ? 1 : 0.45,
                  },
                ]}
              >
                <Text style={[styles.saveText, { color: theme.colors.onCtaNeutral }]}>
                  {tMobile(language, 'mobile.projects.save')}
                </Text>
              </Pressable>
            </View>
          </View>
        </KeyboardAvoidingView>
      </SafeModal>

      {/* File Entry Actions Sheet */}
      <SafeModal
        visible={Boolean(props.entryMenuTarget)}
        transparent
        animationType="fade"
        onRequestClose={props.onCloseEntryMenu}
      >
        <View style={[styles.sheetBackdrop, { backgroundColor: MOBILE_OVERLAY_COLORS.scrimSheet }]}>
          <Pressable style={StyleSheet.absoluteFill} onPress={props.onCloseEntryMenu} />
          <View
            style={[
              styles.sheetCard,
              {
                backgroundColor: theme.colors.surfaceL3,
                borderColor: theme.colors.fieldBorder,
                shadowColor: MOBILE_OVERLAY_COLORS.shadow,
              },
            ]}
          >
            <Text style={[styles.title, { color: theme.colors.text, marginBottom: 10 }]} numberOfLines={1}>
              {props.entryMenuTarget?.name ?? ''}
            </Text>
            {props.entryMenuTarget?.kind === 'file' && props.isOwner ? (
              <Pressable
                onPress={() => {
                  const target = props.entryMenuTarget!;
                  props.onCloseEntryMenu();
                  props.onPinToggle(target);
                }}
                style={styles.sheetRow}
              >
                <Reicon name="pin" color={theme.colors.textSecondary} size={15} boxSize={18} />
                <Text style={[styles.rowTitle, { color: theme.colors.text }]}>
                  {tMobile(language, props.entryMenuTarget.pinned ? 'mobile.projects.unpin' : 'mobile.projects.pin')}
                </Text>
              </Pressable>
            ) : null}
            {props.entryMenuTarget && (props.isOwner || !props.entryMenuTarget.aiReadOnly) ? (
              <>
                <Pressable
                  onPress={() => {
                    const target = props.entryMenuTarget!;
                    props.onCloseEntryMenu();
                    props.onStartRename(target);
                  }}
                  style={styles.sheetRow}
                >
                  <Reicon name="edit" color={theme.colors.textSecondary} size={15} boxSize={18} />
                  <Text style={[styles.rowTitle, { color: theme.colors.text }]}>
                    {tMobile(language, 'mobile.projects.rename')}
                  </Text>
                </Pressable>
                {props.supportsV2 ? (
                  <Pressable
                    onPress={() => {
                      const target = props.entryMenuTarget!;
                      props.onCloseEntryMenu();
                      props.onStartMove(target);
                    }}
                    style={styles.sheetRow}
                  >
                    <Reicon name="folder" color={theme.colors.textSecondary} size={15} boxSize={18} />
                    <Text style={[styles.rowTitle, { color: theme.colors.text }]}>
                      {tMobile(language, 'mobile.projects.move')}
                    </Text>
                  </Pressable>
                ) : null}
                <Pressable
                  onPress={() => {
                    const target = props.entryMenuTarget!;
                    props.onCloseEntryMenu();
                    props.onDeleteEntry(target);
                  }}
                  style={styles.sheetRow}
                >
                  <Reicon name="trash" color={theme.colors.danger} size={15} boxSize={18} />
                  <Text style={[styles.rowTitle, { color: theme.colors.danger }]}>
                    {tMobile(language, 'mobile.projects.delete')}
                  </Text>
                </Pressable>
              </>
            ) : null}
          </View>
        </View>
      </SafeModal>

      {/* Create / Rename / Move Input Sheet */}
      <SafeModal
        visible={Boolean(props.entryDialog)}
        transparent
        animationType="fade"
        onRequestClose={() => {
          setBrowsingMoveDir(false);
          props.onChangeEntryDialog(null);
        }}
      >
        <KeyboardAvoidingView
          style={[styles.sheetBackdrop, { backgroundColor: MOBILE_OVERLAY_COLORS.scrimSheet }]}
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        >
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={() => {
              setBrowsingMoveDir(false);
              props.onChangeEntryDialog(null);
            }}
          />
          <View
            style={[
              styles.sheetCard,
              {
                backgroundColor: theme.colors.surfaceL3,
                borderColor: theme.colors.fieldBorder,
                shadowColor: MOBILE_OVERLAY_COLORS.shadow,
              },
            ]}
          >
            {browsingMoveDir && props.entryDialog?.mode === 'move' && props.onListDir ? (
              <MobileProjectDirectoryPickerContent
                theme={theme}
                language={language}
                title={tMobile(language, 'mobile.projects.move')}
                initialDir={props.entryDialog.value}
                onListDir={props.onListDir}
                onSelectSingle={(dir) => {
                  props.onChangeEntryDialog(
                    props.entryDialog?.mode === 'move' ? { ...props.entryDialog, value: dir } : props.entryDialog,
                  );
                }}
                onDone={() => setBrowsingMoveDir(false)}
              />
            ) : (
              <>
                <Text style={[styles.title, { color: theme.colors.text, marginBottom: 10 }]}>
                  {props.entryDialog?.mode === 'create'
                    ? tMobile(language, 'mobile.projects.newEntry')
                    : props.entryDialog?.mode === 'move'
                      ? tMobile(language, 'mobile.projects.move')
                      : tMobile(language, 'mobile.projects.rename')}
                </Text>
                {props.entryDialog?.mode === 'create' ? (
                  <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 10 }}>
                    {(
                      [
                        ['md', 'mobile.projects.newMarkdown', 'note.md'],
                        ['thesis', 'mobile.projects.newThesis', 'thesis.md'],
                        ['csv', 'mobile.projects.newCsv', 'table.csv'],
                        ['folder', 'mobile.projects.newFolder', 'New-Folder'],
                      ] as const
                    ).map(([k, labelKey, defaultName]) => (
                      <Pressable
                        key={k}
                        onPress={() =>
                          props.onChangeEntryDialog({
                            mode: 'create',
                            kind: k,
                            value: defaultName,
                          })
                        }
                        style={[
                          styles.chipBtn,
                          {
                            borderColor: theme.colors.border,
                            backgroundColor:
                              props.entryDialog?.mode === 'create' && props.entryDialog.kind === k
                                ? theme.colors.selected
                                : theme.colors.surfaceL2,
                          },
                        ]}
                      >
                        <Text style={[styles.chipText, { color: theme.colors.text }]}>
                          {tMobile(language, labelKey)}
                        </Text>
                      </Pressable>
                    ))}
                  </View>
                ) : null}
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 12 }}>
                  <TextInput
                    value={props.entryDialog?.value ?? ''}
                    onChangeText={(value) =>
                      props.onChangeEntryDialog(props.entryDialog ? { ...props.entryDialog, value } : null)
                    }
                    placeholder={tMobile(
                      language,
                      props.entryDialog?.mode === 'move'
                        ? 'mobile.projects.targetDirPlaceholder'
                        : 'mobile.projects.namePlaceholder',
                    )}
                    placeholderTextColor={theme.colors.muted}
                    style={[
                      styles.inputBox,
                      {
                        flex: 1,
                        backgroundColor: theme.colors.surfaceL2,
                        borderColor: theme.colors.fieldBorder,
                        color: theme.colors.text,
                      },
                    ]}
                  />
                  {props.entryDialog?.mode === 'move' && props.onListDir ? (
                    <Pressable
                      onPress={() => setBrowsingMoveDir(true)}
                      style={[
                        styles.chipBtn,
                        { borderColor: theme.colors.border, backgroundColor: theme.colors.surfaceL2 },
                      ]}
                    >
                      <Text style={[styles.chipText, { color: theme.colors.text }]}>
                        {tMobile(language, 'mobile.projects.chooseFolder')}
                      </Text>
                    </Pressable>
                  ) : null}
                </View>
                <View style={styles.actionsRow}>
                  <Pressable
                    onPress={() => {
                      setBrowsingMoveDir(false);
                      props.onChangeEntryDialog(null);
                    }}
                    style={[styles.chipBtn, { borderColor: theme.colors.border }]}
                  >
                    <Text style={[styles.chipText, { color: theme.colors.textSecondary }]}>
                      {tMobile(language, 'mobile.projects.cancel')}
                    </Text>
                  </Pressable>
                  <Pressable
                    onPress={() => {
                      setBrowsingMoveDir(false);
                      props.onSubmitEntryDialog();
                    }}
                    style={[styles.saveBtn, { backgroundColor: theme.colors.ctaNeutral }]}
                  >
                    <Text style={[styles.saveText, { color: theme.colors.onCtaNeutral }]}>
                      {tMobile(language, 'mobile.projects.save')}
                    </Text>
                  </Pressable>
                </View>
              </>
            )}
          </View>
        </KeyboardAvoidingView>
      </SafeModal>

      {/* Project Switcher Sheet */}
      {props.onCloseProjectSwitcher && props.allProjects ? (
        <SafeModal
          visible={Boolean(props.projectSwitcherOpen)}
          transparent
          animationType="fade"
          onRequestClose={props.onCloseProjectSwitcher}
        >
          <View style={[styles.sheetBackdrop, { backgroundColor: MOBILE_OVERLAY_COLORS.scrimSheet }]}>
            <Pressable style={StyleSheet.absoluteFill} onPress={props.onCloseProjectSwitcher} />
            <View
              style={[
                styles.sheetCard,
                {
                  backgroundColor: theme.colors.surfaceL3,
                  borderColor: theme.colors.fieldBorder,
                  shadowColor: MOBILE_OVERLAY_COLORS.shadow,
                },
              ]}
            >
              <Text style={[styles.title, { color: theme.colors.text, marginBottom: 10 }]}>
                {tMobile(language, 'mobile.projects.switchProject')}
              </Text>
              {props.allProjects
                .filter((p) => !p.archived)
                .map((p) => (
                  <Pressable
                    key={p.id}
                    onPress={() => {
                      props.onCloseProjectSwitcher?.();
                      if (p.id !== props.currentProjectId) props.onSelectProject?.(p.id);
                    }}
                    style={[
                      styles.sheetRow,
                      {
                        backgroundColor: p.id === props.currentProjectId ? theme.colors.selected : 'transparent',
                      },
                    ]}
                  >
                    <Reicon name="folder" color={theme.colors.textSecondary} size={15} boxSize={18} />
                    <Text style={[styles.rowTitle, { color: theme.colors.text }]} numberOfLines={1}>
                      {p.name}
                    </Text>
                  </Pressable>
                ))}
            </View>
          </View>
        </SafeModal>
      ) : null}

      {/* Project Settings & Shared Memory Modal (legacy fallback when props.settingsOpen is used) */}
      <SafeModal
        visible={Boolean(props.settingsOpen && props.onSaveSettings)}
        transparent
        animationType="fade"
        onRequestClose={() => props.onCloseSettings?.()}
      >
        <KeyboardAvoidingView
          style={[styles.sheetBackdrop, { backgroundColor: MOBILE_OVERLAY_COLORS.scrimSheet }]}
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        >
          <Pressable style={StyleSheet.absoluteFill} onPress={props.onCloseSettings} />
          <View
            style={[
              styles.sheetCard,
              {
                backgroundColor: theme.colors.surfaceL3,
                borderColor: theme.colors.fieldBorder,
                shadowColor: MOBILE_OVERLAY_COLORS.shadow,
              },
            ]}
          >
            <Text style={[styles.title, { color: theme.colors.text, marginBottom: 10 }]}>
              {tMobile(language, 'mobile.projects.settingsTitle')}
            </Text>
            <Text style={[styles.subLabel, { color: theme.colors.muted }]}>
              {tMobile(language, 'mobile.projects.projectName')}
            </Text>
            <TextInput
              value={props.settingsName}
              onChangeText={props.onChangeSettingsName}
              editable={props.isOwner}
              style={[
                styles.inputBox,
                {
                  backgroundColor: theme.colors.surfaceL2,
                  borderColor: theme.colors.fieldBorder,
                  color: theme.colors.text,
                  marginBottom: 12,
                },
              ]}
            />
            <Text style={[styles.subLabel, { color: theme.colors.muted }]}>
              {tMobile(language, 'mobile.projects.sharedMemory')}
            </Text>
            <TextInput
              multiline
              value={props.settingsMemory}
              onChangeText={props.onChangeSettingsMemory}
              editable={props.isOwner}
              textAlignVertical="top"
              style={[
                styles.multilineBox,
                {
                  backgroundColor: theme.colors.surfaceL2,
                  borderColor: theme.colors.fieldBorder,
                  color: theme.colors.text,
                },
              ]}
            />
            <View style={styles.actionsRow}>
              <Pressable onPress={props.onCloseSettings} style={[styles.chipBtn, { borderColor: theme.colors.border }]}>
                <Text style={[styles.chipText, { color: theme.colors.textSecondary }]}>
                  {tMobile(language, 'mobile.projects.cancel')}
                </Text>
              </Pressable>
              {props.isOwner ? (
                <Pressable
                  onPress={props.onSaveSettings}
                  style={[styles.saveBtn, { backgroundColor: theme.colors.ctaNeutral }]}
                >
                  <Text style={[styles.saveText, { color: theme.colors.onCtaNeutral }]}>
                    {tMobile(language, 'mobile.projects.save')}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          </View>
        </KeyboardAvoidingView>
      </SafeModal>
    </>
  );
}

const styles = StyleSheet.create({
  sheetBackdrop: { flex: 1, justifyContent: 'center', padding: 20 },
  sheetCard: {
    borderRadius: 20,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 16,
    maxWidth: 460,
    width: '100%',
    alignSelf: 'center',
    shadowOpacity: 0.14,
    shadowRadius: 18,
    shadowOffset: { width: 0, height: 8 },
    elevation: 6,
  },
  title: { fontSize: 16, fontWeight: '600' },
  subLabel: { fontSize: 12, marginBottom: 4 },
  sheetRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 10,
    paddingVertical: 10,
    borderRadius: 10,
  },
  rowTitle: { fontSize: 14, fontWeight: '500' },
  chipBtn: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  chipText: { fontSize: 12.5, fontWeight: '500' },
  inputBox: {
    minHeight: 38,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    fontSize: 14,
  },
  multilineBox: {
    minHeight: 120,
    padding: 12,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    fontSize: 13.5,
    lineHeight: 20,
    marginBottom: 12,
  },
  actionsRow: { flexDirection: 'row', justifyContent: 'flex-end', gap: 8 },
  saveBtn: { paddingHorizontal: 14, paddingVertical: 8, borderRadius: 999 },
  saveText: { fontSize: 13, fontWeight: '600' },
});
