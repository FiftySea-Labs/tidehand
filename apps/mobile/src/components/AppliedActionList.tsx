import { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { usePathname, useRouter } from 'expo-router';
import {
  resolveMobileSettingsTarget,
  type MobileControlActionRecord,
  type MobileExecutorInspectorSection,
} from '../features/bots/controlAndInsightsStore';
import { resolveTabReturnAction } from '../features/navigation/tabletShell';
import { formatRemoteErrorMessage } from '../features/security/aclPermissions';
import { tMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { useTabletShell } from './AdaptiveTabletShell';
import { Reicon } from './Reicon';

/**
 * Minimalist single-line control-plane receipt list aligned with Desktop
 * `AppliedActionList` (AGENTS.md: zero nested boxes, 4px spacing, Reicon 18px).
 */
export interface MobileExecutorInspectorTarget {
  entityKind: 'bot' | 'flow';
  entityId: string;
  section: MobileExecutorInspectorSection;
}

export function AppliedActionList(props: {
  actions: readonly MobileControlActionRecord[];
  language: MobileLanguage;
  canUndo: boolean;
  onUndo: (actionId: string) => Promise<void>;
  onOpenExecutorInspector?: (target: MobileExecutorInspectorTarget) => void;
  onNotice?: (message: string) => void;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const shell = useTabletShell();
  const { theme } = useMobileTheme();
  const [pendingId, setPendingId] = useState<string | null>(null);

  if (!props.actions.length) return null;

  async function handleUndo(action: MobileControlActionRecord) {
    if (pendingId || action.undone || !props.canUndo) return;
    setPendingId(action.id);
    try {
      await props.onUndo(action.id);
      props.onNotice?.(tMobile(props.language, 'mobile.bots.actionUndone'));
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      if (code === 'CONTROL_ACTION_STALE') {
        props.onNotice?.(tMobile(props.language, 'mobile.bots.modifiedAfterwardCannotUndoHere'));
      } else {
        props.onNotice?.(formatRemoteErrorMessage(err, props.language));
      }
    } finally {
      setPendingId(null);
    }
  }

  function resolveEntityTarget(targetRoute?: string): { kind: 'bot' | 'flow'; path: string } | null {
    if (!targetRoute || typeof targetRoute !== 'string') return null;
    const trimmed = targetRoute.trim();
    const botMatch = /^bots\/([A-Za-z0-9_-]{1,200})$/u.exec(trimmed);
    if (botMatch) return { kind: 'bot', path: `/bots/${encodeURIComponent(botMatch[1]!)}` };
    const flowMatch = /^flows\/([A-Za-z0-9_-]{1,200})$/u.exec(trimmed);
    if (flowMatch) return { kind: 'flow', path: `/flows/${encodeURIComponent(flowMatch[1]!)}` };
    return null;
  }

  function handleOpenSettings(action: MobileControlActionRecord) {
    const target = resolveMobileSettingsTarget(action.settingsPath);
    if (!target) return;
    if (target.kind === 'executor_inspector') {
      if (props.onOpenExecutorInspector) {
        props.onOpenExecutorInspector({
          entityKind: target.entityKind,
          entityId: target.entityId,
          section: target.section,
        });
        return;
      }
      if (target.entityKind === 'bot') {
        router.push(
          `/bots/${encodeURIComponent(target.entityId)}?inspector=${encodeURIComponent(target.section)}` as never,
        );
      } else {
        router.push(`/flows/${encodeURIComponent(target.entityId)}` as never);
      }
      return;
    }
    if (target.kind === 'mobile_settings') {
      const tabSuffix = target.initialTab ? `tab=${encodeURIComponent(target.initialTab)}` : '';
      const targetTabHref =
        target.route === '/(tabs)/settings'
          ? '/(tabs)/settings'
          : shell.geometry.sizeClass === 'expanded' && target.route.startsWith('/settings/')
            ? `/(tabs)/settings?section=${encodeURIComponent(target.route.slice('/settings/'.length))}${tabSuffix ? `&${tabSuffix}` : ''}`
            : null;
      if (targetTabHref) {
        const navAction = resolveTabReturnAction(pathname, router.canDismiss());
        if (navAction === 'dismissTo') {
          router.dismissTo(targetTabHref as never);
        } else if (navAction === 'replace') {
          router.replace(targetTabHref as never);
        } else {
          router.navigate(targetTabHref as never);
        }
      } else {
        const href = tabSuffix ? `${target.route}?${tabSuffix}` : target.route;
        router.push(href as never);
      }
      return;
    }
    props.onNotice?.(tMobile(props.language, 'mobile.bots.hostOnlySettingOpenSettings'));
  }

  return (
    <View style={[styles.wrap, { borderTopColor: theme.colors.border }]}>
      {props.actions.map((action) => {
        const isLinkOnly = action.kind === 'settings_link';
        const entityTarget = !action.undone ? resolveEntityTarget(action.targetRoute) : null;
        const resolvedSettingsTarget = !entityTarget ? resolveMobileSettingsTarget(action.settingsPath) : null;
        const hasSettingsTarget = Boolean(resolvedSettingsTarget);
        const busy = pendingId === action.id;
        const settingsButtonLabel =
          resolvedSettingsTarget?.kind === 'executor_inspector'
            ? resolvedSettingsTarget.entityKind === 'flow'
              ? tMobile(props.language, 'mobile.bots.openFlowSettings')
              : tMobile(props.language, 'mobile.bots.openBotSettings')
            : isLinkOnly
              ? tMobile(props.language, 'mobile.bots.settings')
              : tMobile(props.language, 'mobile.bots.view');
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
                minWidth: 0,
                textDecorationLine: action.undone ? 'line-through' : 'none',
              }}
              numberOfLines={1}
              ellipsizeMode="tail"
            >
              {action.summary || action.targetName}
            </Text>

            {entityTarget ? (
              <Pressable
                onPress={() => router.push(entityTarget.path as never)}
                style={[styles.pill, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
                hitSlop={6}
              >
                <Text style={{ color: theme.colors.text, fontSize: 11.5, fontWeight: '600' }}>
                  {entityTarget.kind === 'bot'
                    ? tMobile(props.language, 'mobile.onboarding.viewBot')
                    : tMobile(props.language, 'mobile.onboarding.viewFlow')}
                </Text>
              </Pressable>
            ) : null}

            {hasSettingsTarget ? (
              <Pressable
                onPress={() => handleOpenSettings(action)}
                style={[styles.pill, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
                hitSlop={6}
              >
                <Text style={{ color: theme.colors.text, fontSize: 11.5, fontWeight: '600' }}>
                  {settingsButtonLabel}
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
                    backgroundColor: 'transparent',
                    borderColor: theme.colors.border,
                    opacity: busy ? 0.5 : 1,
                  },
                ]}
                hitSlop={6}
              >
                <Text style={{ color: theme.colors.textSecondary, fontSize: 11.5, fontWeight: '500' }}>
                  {tMobile(props.language, 'mobile.bots.undo')}
                </Text>
              </Pressable>
            ) : null}

            {!isLinkOnly && action.undone ? (
              <Text style={{ color: theme.colors.muted, fontSize: 11.5 }}>
                {tMobile(props.language, 'mobile.bots.undone')}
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
    width: '100%',
    minWidth: 0,
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 8,
    gap: 6,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    minWidth: 0,
    gap: 8,
    minHeight: 30,
  },
  pill: {
    flexShrink: 0,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
});
