import React, { useState } from 'react';
import { Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import * as Haptics from 'expo-haptics';
import type { HostPoolEntryState } from '../features/hosts/hostPool';
import { translateMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { KeyboardAwareBottomSheet } from './KeyboardAwareBottomSheet';
import { Reicon } from './Reicon';

/**
 * Multi-host Mac switcher bottom sheet (M08 §3).
 * Displays all paired Macs with live LAN/Relay/offline status, pending
 * attention badges, inline nickname editing, single-host removal, and pairing CTA.
 */
export function HostSwitcherModal(props: {
  visible: boolean;
  language: MobileLanguage;
  entries: readonly HostPoolEntryState[];
  activeHostId: string | null;
  onSwitch: (hostId: string) => void;
  onRename: (hostId: string, alias: string) => Promise<void>;
  onRemove: (hostId: string) => Promise<void>;
  onAddNew: () => void;
  onClose: () => void;
}) {
  const { theme } = useMobileTheme();
  const [editingHostId, setEditingHostId] = useState<string | null>(null);
  const [aliasDraft, setAliasDraft] = useState('');
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);

  function statusDotColor(entry: HostPoolEntryState): string {
    if (entry.connectionState.kind === 'online') {
      return entry.connectionState.route === 'lan' || entry.connectionState.route === 'overlay'
        ? theme.colors.success
        : theme.colors.accent;
    }
    return theme.colors.muted;
  }

  function statusLabel(entry: HostPoolEntryState): string {
    if (entry.connectionState.kind === 'online') {
      if (entry.connectionState.route === 'lan') {
        return translateMobile(props.language, 'settingsRouteLan');
      }
      if (entry.connectionState.route === 'overlay') {
        return translateMobile(props.language, 'settingsRouteOverlay');
      }
      return translateMobile(props.language, 'settingsRouteRelay');
    }
    if (entry.connectionState.kind === 'host_offline' && entry.connectionState.reason === 'sleeping') {
      return translateMobile(props.language, 'statusHostSleeping');
    }
    if (entry.connectionState.kind === 'connecting' || entry.connectionState.kind === 'reconnecting') {
      return translateMobile(props.language, 'statusConnecting');
    }
    return translateMobile(props.language, 'statusHostOffline');
  }

  async function saveAlias(hostId: string) {
    const trimmed = aliasDraft.trim();
    setEditingHostId(null);
    if (trimmed) {
      await props.onRename(hostId, trimmed);
    }
  }

  return (
    <KeyboardAwareBottomSheet visible={props.visible} onClose={props.onClose} testID="hosts.switcher">
      <View style={[styles.header, { borderBottomColor: theme.colors.border }]}>
        <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '700' }}>
          {translateMobile(props.language, 'hostSwitchManage')}
        </Text>
        <Pressable onPress={props.onClose} hitSlop={8}>
          <Reicon name="x" color={theme.colors.muted} size={17} />
        </Pressable>
      </View>

      <ScrollView style={{ maxHeight: 360 }} keyboardShouldPersistTaps="handled">
            {props.entries.map((entry, idx) => {
              const active = entry.profile.hostId === props.activeHostId;
              const isEditing = editingHostId === entry.profile.hostId;
              const isArmedRemove = confirmRemoveId === entry.profile.hostId;

              return (
                <View
                  key={entry.profile.hostId}
                  style={[
                    styles.rowWrap,
                    {
                      backgroundColor: active ? theme.colors.selected : 'transparent',
                      borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
                      borderTopColor: theme.colors.border,
                    },
                  ]}
                >
                  {isEditing ? (
                    <View style={styles.renameRow}>
                      <TextInput
                        value={aliasDraft}
                        onChangeText={setAliasDraft}
                        placeholder={translateMobile(props.language, 'hostRenamePlaceholder')}
                        placeholderTextColor={theme.colors.muted}
                        autoFocus
                        style={[
                          styles.renameInput,
                          {
                            backgroundColor: theme.colors.background,
                            borderColor: theme.colors.fieldBorder,
                            color: theme.colors.text,
                          },
                        ]}
                      />
                      <Pressable
                        onPress={() => void saveAlias(entry.profile.hostId)}
                        style={[styles.smallPill, { backgroundColor: theme.colors.action }]}
                      >
                        <Text style={{ color: theme.colors.onAction, fontSize: 12.5, fontWeight: '600' }}>
                          {translateMobile(props.language, 'hostRenameSave')}
                        </Text>
                      </Pressable>
                    </View>
                  ) : (
                    <Pressable
                      onPress={() => {
                        if (Platform.OS === 'ios') {
                          void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
                        }
                        setConfirmRemoveId(null);
                        props.onSwitch(entry.profile.hostId);
                      }}
                      onLongPress={() => {
                        setEditingHostId(entry.profile.hostId);
                        setAliasDraft(entry.profile.alias);
                      }}
                      style={styles.rowMain}
                    >
                      <View style={[styles.dot, { backgroundColor: statusDotColor(entry) }]} />
                      <View style={{ flex: 1, minWidth: 0 }}>
                        <Text
                          style={{ color: theme.colors.text, fontSize: 15, fontWeight: active ? '600' : '500' }}
                          numberOfLines={1}
                        >
                          {entry.profile.alias}
                        </Text>
                        <Text style={{ color: theme.colors.muted, fontSize: 12, marginTop: 2 }} numberOfLines={1}>
                          {statusLabel(entry)}
                        </Text>
                      </View>

                      {entry.pendingAttentionCount > 0 ? (
                        <View style={[styles.badge, { backgroundColor: theme.colors.action }]}>
                          <Text style={{ color: theme.colors.onAction, fontSize: 11, fontWeight: '700' }}>
                            {entry.pendingAttentionCount}
                          </Text>
                        </View>
                      ) : null}

                      {active ? <Reicon name="check" color={theme.colors.accent} size={16} boxSize={18} /> : null}

                      <Pressable
                        onPress={() => {
                          if (!isArmedRemove) {
                            setConfirmRemoveId(entry.profile.hostId);
                            return;
                          }
                          setConfirmRemoveId(null);
                          void props.onRemove(entry.profile.hostId);
                        }}
                        hitSlop={6}
                        style={[
                          styles.removePill,
                          {
                            backgroundColor: isArmedRemove ? theme.colors.dangerBg : theme.colors.quiet,
                          },
                        ]}
                      >
                        <Text
                          style={{
                            color: isArmedRemove ? theme.colors.dangerFg : theme.colors.muted,
                            fontSize: 11.5,
                            fontWeight: '600',
                          }}
                        >
                          {translateMobile(props.language, 'hostRemove')}
                        </Text>
                      </Pressable>
                    </Pressable>
                  )}
                </View>
              );
            })}
          </ScrollView>

      <View style={[styles.footer, { borderTopColor: theme.colors.border }]}>
        <Pressable
          onPress={() => {
            props.onClose();
            props.onAddNew();
          }}
          style={[styles.addBtn, { backgroundColor: theme.colors.action, borderRadius: theme.radius.pill }]}
        >
          <Reicon name="plus" color={theme.colors.onAction} size={15} boxSize={18} />
          <Text style={{ color: theme.colors.onAction, fontSize: 14, fontWeight: '600' }}>
            {translateMobile(props.language, 'hostAddAnother')}
          </Text>
        </Pressable>
      </View>
    </KeyboardAwareBottomSheet>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.36)',
    justifyContent: 'flex-end',
    padding: 16,
  },
  sheet: {
    borderRadius: 24,
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 18,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  rowWrap: {
    paddingHorizontal: 18,
    paddingVertical: 13,
  },
  rowMain: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  dot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  badge: {
    minWidth: 20,
    height: 20,
    borderRadius: 10,
    paddingHorizontal: 6,
    alignItems: 'center',
    justifyContent: 'center',
  },
  removePill: {
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 999,
  },
  renameRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  renameInput: {
    flex: 1,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 7,
    fontSize: 14,
  },
  smallPill: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 999,
  },
  footer: {
    padding: 14,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  addBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingVertical: 12,
  },
});
