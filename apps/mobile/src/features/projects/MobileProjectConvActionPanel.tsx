import { Alert, Pressable, StyleSheet, Text, View } from 'react-native';
import type { ConversationRuntimeState } from '@tidehand/composer-kit';
import { Reicon, type ReiconName } from '../../components/Reicon';
import { tMobile, type MobileLanguage } from '../../i18n';
import type { MobileTheme } from '../../theme/tokens';
import type { MobileProjectConversationSummary } from './projectClient';

function ActionRow(props: {
  theme: MobileTheme;
  icon: ReiconName;
  label: string;
  danger?: boolean;
  accent?: boolean;
  testID?: string;
  onPress: () => void;
}) {
  const c = props.theme.colors;
  const fg = props.danger ? c.dangerFg : props.accent ? c.accent : c.text;
  const iconColor = props.danger ? c.dangerFg : props.accent ? c.accent : c.textSecondary;
  return (
    <Pressable
      testID={props.testID}
      onPress={props.onPress}
      style={({ pressed }) => [styles.actionRow, pressed ? { backgroundColor: c.selected } : null]}
    >
      <Reicon name={props.icon} color={iconColor} size={15} boxSize={20} />
      <Text style={[styles.actionLabel, { color: fg }]} numberOfLines={1}>
        {props.label}
      </Text>
    </Pressable>
  );
}

/**
 * Calm vertical L2 action list (zero stacked `<Modal>`) rendered beneath a selected
 * project conversation row on both Phone bottom sheet and iPad history rail.
 */
export function MobileProjectConvActionPanel(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  conv: MobileProjectConversationSummary;
  runtimeState: ConversationRuntimeState;
  isSystem: boolean;
  canManage: boolean;
  canExport: boolean;
  canSaveToNote: boolean;
  onCloseMenu: () => void;
  onRunTask: (task: () => Promise<void> | void) => void;
  onStop?: () => Promise<void> | void;
  onTogglePin?: () => Promise<void> | void;
  onStartRename?: () => void;
  onMarkRead?: () => Promise<void> | void;
  onCompact?: () => Promise<void> | void;
  onExport?: () => Promise<void> | void;
  onSaveToNote?: () => Promise<void> | void;
  onOpenInFullPage?: () => void;
  onOpenRefFile?: () => void;
  onArchive?: () => Promise<void> | void;
  onRestore?: () => Promise<void> | void;
  onDelete?: () => Promise<void> | void;
}) {
  const { theme, language, conv, runtimeState: st, isSystem, canManage, canExport, canSaveToNote } = props;
  const c = theme.colors;
  const ctxPct = conv.runtimeSummary?.contextPercent;
  const isUnread = Boolean(
    conv.runtimeSummary?.unreadDone || conv.runtimeSummary?.hasUnreadMessage || conv.runtimeSummary?.state === 'error',
  );

  const hasTopSection = Boolean(
    (canManage && st === 'running' && props.onStop) ||
      (canManage && !isSystem && !conv.archived && props.onTogglePin) ||
      (canManage && !isSystem && !conv.archived && props.onStartRename) ||
      (canManage && !isSystem && !conv.archived && isUnread && props.onMarkRead) ||
      (canManage && !isSystem && !conv.archived && conv.kind === 'bot' && conv.messageCount > 0 && props.onCompact) ||
      (canExport && conv.kind === 'bot' && props.onExport) ||
      (canSaveToNote && conv.kind === 'bot' && conv.messageCount > 0 && props.onSaveToNote),
  );
  const hasMiddleSection = Boolean(
    props.onOpenInFullPage || (conv.referencedRelPaths.length > 0 && props.onOpenRefFile),
  );
  const hasBottomSection = Boolean(
    canManage && ((conv.archived && props.onRestore) || (!conv.archived && props.onArchive) || props.onDelete),
  );

  return (
    <View style={[styles.panel, { backgroundColor: c.quiet, borderTopColor: c.border }]}>
      {canManage && st === 'running' && props.onStop ? (
        <ActionRow
          theme={theme}
          icon="stop"
          danger
          label={tMobile(language, 'common.session.actionStop')}
          onPress={() => {
            props.onCloseMenu();
            props.onRunTask(() => props.onStop?.());
          }}
        />
      ) : null}

      {canManage && !isSystem && !conv.archived && props.onTogglePin ? (
        <ActionRow
          theme={theme}
          icon="pin"
          accent={Boolean(conv.pinned)}
          label={tMobile(language, conv.pinned ? 'common.session.actionUnpin' : 'common.session.actionPin')}
          onPress={() => {
            props.onCloseMenu();
            props.onRunTask(() => props.onTogglePin?.());
          }}
        />
      ) : null}

      {canManage && !isSystem && !conv.archived && props.onStartRename ? (
        <ActionRow
          theme={theme}
          icon="edit"
          testID={`projectHistory.rename.${conv.sessionId}`}
          label={tMobile(language, 'common.session.actionRename')}
          onPress={() => {
            props.onCloseMenu();
            props.onStartRename?.();
          }}
        />
      ) : null}

      {canManage && !isSystem && !conv.archived && isUnread && props.onMarkRead ? (
        <ActionRow
          theme={theme}
          icon="checkCircle"
          label={tMobile(language, 'mobile.projects.convActionMarkRead')}
          onPress={() => {
            props.onCloseMenu();
            props.onRunTask(() => props.onMarkRead?.());
          }}
        />
      ) : null}

      {canManage && !isSystem && !conv.archived && conv.kind === 'bot' && conv.messageCount > 0 && props.onCompact ? (
        <ActionRow
          theme={theme}
          icon="layers"
          label={`${tMobile(language, 'common.session.actionCompact')}${typeof ctxPct === 'number' ? ` (${ctxPct}%)` : ''}`}
          onPress={() => {
            props.onCloseMenu();
            props.onRunTask(() => props.onCompact?.());
          }}
        />
      ) : null}

      {canExport && conv.kind === 'bot' && props.onExport ? (
        <ActionRow
          theme={theme}
          icon="share"
          label={tMobile(language, 'common.session.actionExport')}
          onPress={() => {
            props.onCloseMenu();
            props.onRunTask(() => props.onExport?.());
          }}
        />
      ) : null}

      {canSaveToNote && conv.kind === 'bot' && conv.messageCount > 0 && props.onSaveToNote ? (
        <ActionRow
          theme={theme}
          icon="fileText"
          label={tMobile(language, 'mobile.projects.convActionSaveToNote')}
          onPress={() => {
            props.onCloseMenu();
            props.onRunTask(() => props.onSaveToNote?.());
          }}
        />
      ) : null}

      {hasTopSection && hasMiddleSection ? <View style={[styles.divider, { backgroundColor: c.border }]} /> : null}

      {props.onOpenInFullPage ? (
        <ActionRow
          theme={theme}
          icon="arrowUpRight"
          label={tMobile(
            language,
            conv.kind === 'bot' ? 'mobile.projects.convActionOpenInBot' : 'mobile.projects.convActionOpenInGroup',
          )}
          onPress={() => {
            props.onCloseMenu();
            props.onOpenInFullPage?.();
          }}
        />
      ) : null}

      {conv.referencedRelPaths.length > 0 && props.onOpenRefFile ? (
        <ActionRow
          theme={theme}
          icon="file"
          label={tMobile(language, 'mobile.projects.convActionOpenRefFile')}
          onPress={() => {
            props.onCloseMenu();
            props.onOpenRefFile?.();
          }}
        />
      ) : null}

      {(hasTopSection || hasMiddleSection) && hasBottomSection ? (
        <View style={[styles.divider, { backgroundColor: c.border }]} />
      ) : null}

      {canManage && conv.archived && props.onRestore ? (
        <ActionRow
          theme={theme}
          icon="restore"
          label={tMobile(language, 'common.session.actionRestore')}
          onPress={() => {
            props.onCloseMenu();
            props.onRunTask(() => props.onRestore?.());
          }}
        />
      ) : canManage && !conv.archived && props.onArchive ? (
        <ActionRow
          theme={theme}
          icon="archive"
          testID={`projectHistory.archive.${conv.sessionId}`}
          label={tMobile(language, 'common.session.actionArchive')}
          onPress={() => {
            props.onCloseMenu();
            props.onRunTask(() => props.onArchive?.());
          }}
        />
      ) : null}

      {canManage && props.onDelete ? (
        <ActionRow
          theme={theme}
          icon="trash"
          danger
          label={tMobile(language, 'common.session.actionDelete')}
          onPress={() => {
            props.onCloseMenu();
            Alert.alert(tMobile(language, 'common.session.actionDelete'), conv.title || conv.sessionId, [
              { text: tMobile(language, 'common.action.cancel'), style: 'cancel' },
              {
                text: tMobile(language, 'common.action.delete'),
                style: 'destructive',
                onPress: () => props.onRunTask(() => props.onDelete?.()),
              },
            ]);
          }}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  panel: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 14,
    paddingVertical: 6,
    gap: 2,
  },
  actionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 8,
    paddingVertical: 9,
    borderRadius: 10,
  },
  actionLabel: {
    fontSize: 13.5,
    fontWeight: '500',
    flex: 1,
  },
  divider: {
    height: StyleSheet.hairlineWidth,
    marginVertical: 4,
    marginHorizontal: 8,
  },
});
