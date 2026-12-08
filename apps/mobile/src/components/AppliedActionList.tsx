import {
  formatControlActionGroupSummary,
  formatControlActionSummary,
  partitionControlActions,
  resolveControlActionDomain,
  resolveControlActionUndoStates,
} from '@tidehand/i18n';
import { useMemo, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { usePathname, useRouter } from 'expo-router';
import { resolveMobileControlActionIcon } from '../features/bots/appliedActionPresentation';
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
import { type AppliedActionNavigationInfo, AppliedActionsSheet } from './AppliedActionsSheet';
import { Reicon } from './Reicon';

/**
 * Calm L1 control-plane receipt list aligned with Desktop `AppliedActionList`:
 * - Single change renders inline with domain icon and 2-line legibility.
 * - Multi-change turns fold into one compact L1 summary trigger that opens a
 *   bottom sheet (`AppliedActionsSheet`) with full multi-line details and safe
 *   per-item Undo.
 * - `settings_link` rows always remain uncollapsed outside the fold.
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
  const [sheetOpen, setSheetOpen] = useState(false);
  const [sheetFeedback, setSheetFeedback] = useState<{ text: string; tone: 'info' | 'error' } | null>(null);

  const { changeActions, linkActions } = useMemo(() => partitionControlActions(props.actions), [props.actions]);
  const undoStates = useMemo(() => resolveControlActionUndoStates(changeActions), [changeActions]);
  const groupSummary = useMemo(
    () => formatControlActionGroupSummary(changeActions, props.language),
    [changeActions, props.language],
  );

  if (!props.actions.length) return null;

  async function handleUndo(action: MobileControlActionRecord) {
    const state = undoStates.get(action.id);
    if (pendingId || action.undone || !props.canUndo || state?.status === 'blocked_by_newer') return;
    setPendingId(action.id);
    setSheetFeedback(null);
    try {
      await props.onUndo(action.id);
      const okMsg = tMobile(props.language, 'mobile.bots.actionUndone');
      setSheetFeedback({ text: okMsg, tone: 'info' });
      props.onNotice?.(okMsg);
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      const errMsg =
        code === 'CONTROL_ACTION_STALE'
          ? tMobile(props.language, 'mobile.bots.modifiedAfterwardCannotUndoHere')
          : formatRemoteErrorMessage(err, props.language);
      setSheetFeedback({ text: errMsg, tone: 'error' });
      props.onNotice?.(errMsg);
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

  function resolveNavigation(action: MobileControlActionRecord): AppliedActionNavigationInfo | null {
    const isLinkOnly = action.kind === 'settings_link';
    const entityTarget = !action.undone ? resolveEntityTarget(action.targetRoute) : null;
    if (entityTarget) {
      return {
        label:
          entityTarget.kind === 'bot'
            ? tMobile(props.language, 'mobile.onboarding.viewBot')
            : tMobile(props.language, 'mobile.onboarding.viewFlow'),
        onPress: () => router.push(entityTarget.path as never),
      };
    }
    const resolvedSettingsTarget = resolveMobileSettingsTarget(action.settingsPath);
    if (!resolvedSettingsTarget) return null;
    const settingsButtonLabel =
      resolvedSettingsTarget.kind === 'executor_inspector'
        ? resolvedSettingsTarget.entityKind === 'flow'
          ? tMobile(props.language, 'mobile.bots.openFlowSettings')
          : tMobile(props.language, 'mobile.bots.openBotSettings')
        : isLinkOnly
          ? tMobile(props.language, 'mobile.bots.settings')
          : tMobile(props.language, 'mobile.bots.view');
    return {
      label: settingsButtonLabel,
      onPress: () => handleOpenSettings(action),
    };
  }

  function renderSingleRow(action: MobileControlActionRecord) {
    const isLinkOnly = action.kind === 'settings_link';
    const domain = resolveControlActionDomain(action.kind);
    const iconName = isLinkOnly ? 'settings' : resolveMobileControlActionIcon(domain, action.undone);
    const summaryText = formatControlActionSummary(action, props.language);
    const nav = !action.undone || isLinkOnly ? resolveNavigation(action) : null;
    const busy = pendingId === action.id;

    return (
      <View key={action.id} style={styles.row} testID={`controlAction.${action.id}`}>
        <View style={styles.rowIconWrap}>
          <Reicon
            name={iconName}
            color={action.undone ? theme.colors.muted : theme.colors.textSecondary}
            size={14}
            boxSize={18}
          />
        </View>
        <Text
          style={{
            color: action.undone ? theme.colors.muted : theme.colors.textSecondary,
            fontSize: 12.5,
            lineHeight: 18,
            flex: 1,
            minWidth: 0,
            textDecorationLine: action.undone ? 'line-through' : 'none',
          }}
          numberOfLines={2}
          ellipsizeMode="tail"
        >
          {summaryText}
        </Text>

        <View style={styles.rowControls}>
          {nav ? (
            <Pressable
              onPress={nav.onPress}
              style={[styles.pill, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
              hitSlop={6}
            >
              <Text style={{ color: theme.colors.text, fontSize: 11.5, fontWeight: '600' }}>{nav.label}</Text>
            </Pressable>
          ) : null}

          {!isLinkOnly && !action.undone && props.canUndo ? (
            <Pressable
              disabled={busy}
              onPress={() => void handleUndo(action)}
              style={[
                styles.ghostBtn,
                {
                  opacity: busy ? 0.5 : 1,
                },
              ]}
              hitSlop={6}
            >
              <Text style={{ color: theme.colors.textSecondary, fontSize: 12, fontWeight: '500' }}>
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
      </View>
    );
  }

  return (
    <View style={styles.wrap}>
      {changeActions.length === 1 ? renderSingleRow(changeActions[0]!) : null}

      {changeActions.length >= 2 ? (
        <>
          <Pressable
            onPress={() => {
              setSheetFeedback(null);
              setSheetOpen(true);
            }}
            accessibilityRole="button"
            accessibilityLabel={groupSummary.title}
            testID="appliedActionsSummaryTrigger"
            style={({ pressed }) => [
              styles.summaryTrigger,
              {
                backgroundColor: pressed ? theme.colors.quiet : 'transparent',
              },
            ]}
          >
            <View
              style={[
                styles.statusDot,
                { backgroundColor: groupSummary.allUndone ? theme.colors.muted : theme.colors.success },
              ]}
            />
            <Text
              style={[
                styles.summaryTriggerText,
                { color: groupSummary.allUndone ? theme.colors.muted : theme.colors.textSecondary },
              ]}
              numberOfLines={1}
              ellipsizeMode="tail"
            >
              {groupSummary.title}
            </Text>
            <Reicon name="chevronRight" color={theme.colors.muted} size={14} boxSize={16} />
          </Pressable>

          <AppliedActionsSheet
            visible={sheetOpen}
            onClose={() => setSheetOpen(false)}
            actions={changeActions}
            groupSummary={groupSummary}
            undoStates={undoStates}
            language={props.language}
            canUndo={props.canUndo}
            pendingId={pendingId}
            feedback={sheetFeedback}
            resolveNavigation={resolveNavigation}
            onUndo={handleUndo}
          />
        </>
      ) : null}

      {linkActions.map((action) => renderSingleRow(action))}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    width: '100%',
    minWidth: 0,
    marginTop: 8,
    gap: 6,
  },
  summaryTrigger: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 36,
    minWidth: 0,
    gap: 8,
    paddingVertical: 6,
    paddingHorizontal: 4,
    borderRadius: 8,
  },
  statusDot: {
    width: 6,
    height: 6,
    borderRadius: 999,
    flexShrink: 0,
  },
  summaryTriggerText: {
    flex: 1,
    minWidth: 0,
    fontSize: 12.5,
    fontWeight: '500',
    fontVariant: ['tabular-nums'],
  },
  row: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    minWidth: 0,
    gap: 8,
    minHeight: 28,
    paddingVertical: 2,
  },
  rowIconWrap: {
    paddingTop: 1,
    flexShrink: 0,
  },
  rowControls: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flexShrink: 0,
  },
  pill: {
    flexShrink: 0,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  ghostBtn: {
    flexShrink: 0,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 6,
  },
});
