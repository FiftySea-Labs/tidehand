import React, { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useRouter } from 'expo-router';
import {
  resolveMobileSettingsTarget,
  type MobileControlActionRecord,
} from '../features/bots/controlAndInsightsStore';
import { formatRemoteErrorMessage } from '../features/security/aclPermissions';
import type { MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { Reicon } from './Reicon';

/**
 * Minimalist single-line control-plane receipt list aligned with Desktop
 * `AppliedActionList` (AGENTS.md: zero nested boxes, 4px spacing, Reicon 18px).
 */
export function AppliedActionList(props: {
  actions: readonly MobileControlActionRecord[];
  language: MobileLanguage;
  canUndo: boolean;
  onUndo: (actionId: string) => Promise<void>;
  onNotice?: (message: string) => void;
}) {
  const router = useRouter();
  const { theme } = useMobileTheme();
  const [pendingId, setPendingId] = useState<string | null>(null);

  if (!props.actions.length) return null;

  async function handleUndo(action: MobileControlActionRecord) {
    if (pendingId || action.undone || !props.canUndo) return;
    setPendingId(action.id);
    try {
      await props.onUndo(action.id);
      props.onNotice?.(props.language === 'zh-CN' ? '已撤销操作' : 'Action undone');
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      if (code === 'CONTROL_ACTION_STALE') {
        props.onNotice?.(
          props.language === 'zh-CN'
            ? '该配置已被后续修改，无法在此撤销'
            : 'Modified afterward — cannot undo here',
        );
      } else {
        props.onNotice?.(formatRemoteErrorMessage(err, props.language));
      }
    } finally {
      setPendingId(null);
    }
  }

  function handleOpenSettings(action: MobileControlActionRecord) {
    const target = resolveMobileSettingsTarget(action.settingsPath);
    if (!target) return;
    if (target.kind === 'mobile_settings') {
      router.push('/(tabs)/settings');
      return;
    }
    props.onNotice?.(
      props.language === 'zh-CN'
        ? '此项为主机安全配置，请在 Mac 端设置中打开'
        : 'Host-only setting — open Settings on your Mac',
    );
  }

  return (
    <View style={[styles.wrap, { borderTopColor: theme.colors.border }]}>
      {props.actions.map((action) => {
        const isLinkOnly = action.kind === 'settings_link';
        const hasSettingsTarget = Boolean(resolveMobileSettingsTarget(action.settingsPath));
        const busy = pendingId === action.id;
        return (
          <View key={action.id} style={styles.row} testID={`controlAction.${action.id}`}>
            <Reicon
              name={isLinkOnly ? 'settings' : 'check'}
              color={action.undone ? theme.colors.muted : theme.colors.textSecondary}
              size={14}
              boxSize={18}
            />
            <Text
              style={{
                color: action.undone ? theme.colors.muted : theme.colors.textSecondary,
                fontSize: 12.5,
                flex: 1,
                textDecorationLine: action.undone ? 'line-through' : 'none',
              }}
              numberOfLines={1}
            >
              {action.summary || action.targetName}
            </Text>

            {hasSettingsTarget ? (
              <Pressable
                onPress={() => handleOpenSettings(action)}
                style={[styles.pill, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
                hitSlop={6}
              >
                <Text style={{ color: theme.colors.text, fontSize: 11.5, fontWeight: '600' }}>
                  {isLinkOnly
                    ? props.language === 'zh-CN'
                      ? '打开设置'
                      : 'Settings'
                    : props.language === 'zh-CN'
                      ? '查看'
                      : 'View'}
                </Text>
              </Pressable>
            ) : null}

            {!isLinkOnly && !action.undone && props.canUndo ? (
              <Pressable
                disabled={busy}
                onPress={() => void handleUndo(action)}
                style={[
                  styles.pill,
                  {
                    backgroundColor: theme.colors.quiet,
                    borderColor: theme.colors.border,
                    opacity: busy ? 0.5 : 1,
                  },
                ]}
                hitSlop={6}
              >
                <Text style={{ color: theme.colors.accent, fontSize: 11.5, fontWeight: '600' }}>
                  {props.language === 'zh-CN' ? '撤销' : 'Undo'}
                </Text>
              </Pressable>
            ) : null}

            {!isLinkOnly && action.undone ? (
              <Text style={{ color: theme.colors.muted, fontSize: 11.5 }}>
                {props.language === 'zh-CN' ? '已撤销' : 'Undone'}
              </Text>
            ) : null}
          </View>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 8,
    gap: 6,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    minHeight: 30,
  },
  pill: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
});
