import { Pressable, ScrollView, StyleSheet, Switch, Text, View } from 'react-native';
import type { MobileConversationItem } from '../../features/bots/botChatStore';
import type { MobileSessionContextSnapshot } from '../../features/bots/controlAndInsightsStore';
import { buildBotModelMetaParts, resolveMobileContextGauge } from '../../features/bots/bot-inspector-helpers';
import { formatCompactTokens, type ResolvedMobileModelSelection } from '../../features/bots/modelSelection';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { ContextRing } from '../ContextRing';
import { getMobilePermissionPolicyLabel, type MobilePermissionPolicy } from '../PermissionPolicyPicker';
import { Reicon } from '../Reicon';
import { botInspectorStyles as styles } from './botInspectorStyles';

export interface BotInspectorActionRow {
  key: string;
  label: string;
  accent?: boolean;
  testID?: string;
  onPress: () => void;
}

export function BotInspectorOverviewTab(props: {
  language: MobileLanguage;
  sessionId?: string;
  resolvedModel?: ResolvedMobileModelSelection;
  contextSnap: MobileSessionContextSnapshot | null;
  canSwitchModel: boolean;
  canChat: boolean;
  canEditBot?: boolean;
  permissionPolicy?: MobilePermissionPolicy;
  canEditPermission?: boolean;
  onOpenPermissionSheet?: () => void;
  allowExtendedContextWindow?: boolean;
  busy: boolean;
  actionRows: readonly BotInspectorActionRow[];
  archivedConversations: readonly MobileConversationItem[];
  onOpenModelPicker: () => void;
  onCompactContext: () => void;
  onToggleExtendedContext?: (enabled: boolean) => void;
  onRestoreConversation: (conv: MobileConversationItem) => void;
}) {
  const { theme } = useMobileTheme();
  const modelMetaParts = buildBotModelMetaParts(props.resolvedModel, props.language);
  const meter = resolveMobileContextGauge(props.contextSnap, props.allowExtendedContextWindow);
  const contextBarColor =
    meter.tone === 'danger'
      ? theme.colors.danger
      : meter.tone === 'warning'
        ? theme.colors.warning
        : theme.colors.accent;
  const contextMetaParts: string[] = [];
  if (meter.thresholdTokens !== null) {
    contextMetaParts.push(
      tMobile(props.language, 'mobile.bots.autoCompactAt', {
        tokens: formatCompactTokens(meter.thresholdTokens),
      }),
    );
  }
  if (props.contextSnap && meter.isSoftCapped) {
    contextMetaParts.push(
      tMobile(props.language, 'mobile.bots.modelWindowMax', {
        tokens: formatCompactTokens(props.contextSnap.windowTokens),
      }),
    );
  }

  return (
    <ScrollView
      contentContainerStyle={{ padding: 16, gap: 14 }}
      style={{ maxHeight: 470 }}
      keyboardShouldPersistTaps="handled"
    >
      {/* Top unified Model + Context summary block (aligned with Desktop BotInspector) */}
      <View
        testID="botInspector.modelContextSummary"
        style={[styles.panel, { borderColor: theme.colors.border, backgroundColor: theme.colors.background }]}
      >
        <Pressable
          disabled={!props.canSwitchModel}
          onPress={props.onOpenModelPicker}
          testID="botInspector.modelRow"
          style={styles.summaryModelRow}
        >
          <View style={{ flex: 1, gap: 2 }}>
            <Text style={{ color: theme.colors.muted, fontSize: 11.5, fontWeight: '600' }}>
              {tMobile(props.language, 'mobile.bots.model')}
            </Text>
            <Text
              style={{
                color: props.resolvedModel?.unavailable ? theme.colors.dangerFg : theme.colors.text,
                fontSize: 15,
                fontWeight: '600',
              }}
              numberOfLines={1}
            >
              {props.resolvedModel?.label ?? tMobile(props.language, 'mobile.bots.loading')}
            </Text>
            {props.resolvedModel?.unavailable ? (
              <Text style={{ color: theme.colors.dangerFg, fontSize: 12 }} numberOfLines={1}>
                {tMobile(props.language, 'mobile.bots.removedOnMacTapTo')}
              </Text>
            ) : modelMetaParts.length > 0 ? (
              <Text style={{ color: theme.colors.muted, fontSize: 12 }} numberOfLines={1}>
                {modelMetaParts.join(' · ')}
              </Text>
            ) : null}
          </View>
          {props.canSwitchModel ? (
            <Reicon name="chevronRight" color={theme.colors.muted} size={15} boxSize={18} />
          ) : null}
        </Pressable>

        {props.contextSnap && props.sessionId ? (
          <View
            style={[
              styles.summaryContextRow,
              { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border },
            ]}
          >
            <View style={styles.rowBetween}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flex: 1 }}>
                <ContextRing percent={meter.percent} size={16} strokeWidth={2.1} />
                <View style={{ flex: 1 }}>
                  <Text style={{ color: theme.colors.muted, fontSize: 11.5, fontWeight: '600' }}>
                    {tMobile(props.language, 'mobile.bots.sessionContext')}
                  </Text>
                  <Text style={{ color: theme.colors.text, fontSize: 13, fontWeight: '600' }} numberOfLines={1}>
                    {formatCompactTokens(props.contextSnap.usedTokens)} /{' '}
                    {formatCompactTokens(meter.meterWindowTokens || props.contextSnap.windowTokens)} · {meter.percent}%
                  </Text>
                  {contextMetaParts.length > 0 ? (
                    <Text style={{ color: theme.colors.muted, fontSize: 11.5 }} numberOfLines={1}>
                      {contextMetaParts.join(' · ')}
                    </Text>
                  ) : null}
                </View>
              </View>
              {props.canChat ? (
                <Pressable
                  disabled={props.busy}
                  onPress={props.onCompactContext}
                  style={[
                    styles.compactPill,
                    { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ color: theme.colors.text, fontSize: 12, fontWeight: '600' }}>
                    {props.busy ? '…' : tMobile(props.language, 'mobile.bots.compact')}
                  </Text>
                </Pressable>
              ) : null}
            </View>
            <View style={styles.barTrackWrap}>
              <View style={[styles.barTrack, { backgroundColor: theme.colors.quiet }]}>
                {meter.percent > 0 ? (
                  <View
                    style={[
                      styles.barFill,
                      {
                        width: `${meter.percent}%`,
                        backgroundColor: contextBarColor,
                      },
                    ]}
                  />
                ) : null}
              </View>
              {meter.thresholdPercent !== null ? (
                <View
                  testID="botInspector.autoCompactThresholdMark"
                  pointerEvents="none"
                  style={[
                    styles.barThresholdMark,
                    {
                      left: `${meter.thresholdPercent}%`,
                      backgroundColor: theme.colors.text,
                    },
                  ]}
                />
              ) : null}
            </View>
          </View>
        ) : null}

        {props.canEditBot && props.onToggleExtendedContext && meter.supportsExtendedContext ? (
          <View
            testID="botInspector.extendedContextRow"
            style={[
              styles.actionRow,
              { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border },
            ]}
          >
            <Text style={{ color: theme.colors.text, fontSize: 14, fontWeight: '500', flex: 1 }} numberOfLines={1}>
              {tMobile(props.language, 'mobile.bots.extendedContext')}
            </Text>
            <Switch
              testID="botInspector.extendedContextSwitch"
              accessibilityLabel={tMobile(props.language, 'mobile.bots.extendedContext')}
              value={props.allowExtendedContextWindow === true}
              disabled={props.busy}
              onValueChange={props.onToggleExtendedContext}
              trackColor={{ false: theme.colors.quiet, true: theme.colors.action }}
            />
          </View>
        ) : null}

        {props.permissionPolicy ? (
          <Pressable
            disabled={!props.canEditPermission || !props.onOpenPermissionSheet}
            onPress={props.onOpenPermissionSheet}
            testID="botInspector.permissionPolicyRow"
            style={[
              styles.actionRow,
              { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border },
            ]}
          >
            <Text style={{ color: theme.colors.text, fontSize: 14, fontWeight: '500', flex: 1 }} numberOfLines={1}>
              {tMobile(props.language, 'mobile.bots.permissionPolicy')}
            </Text>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
              <Text
                style={{
                  color: props.permissionPolicy === 'trusted' ? theme.colors.accent : theme.colors.muted,
                  fontSize: 13.5,
                  fontWeight: props.permissionPolicy === 'trusted' ? '600' : '500',
                }}
              >
                {getMobilePermissionPolicyLabel(props.permissionPolicy, props.language)}
              </Text>
              {props.canEditPermission && props.onOpenPermissionSheet ? (
                <Reicon name="chevronRight" color={theme.colors.muted} size={15} boxSize={18} />
              ) : null}
            </View>
          </Pressable>
        ) : null}
      </View>

      {props.actionRows.length > 0 ? (
        <View style={[styles.panel, { borderColor: theme.colors.border, backgroundColor: theme.colors.background }]}>
          {props.actionRows.map((row, idx) => (
            <Pressable
              key={row.key}
              onPress={row.onPress}
              testID={row.testID}
              style={[
                styles.actionRow,
                idx > 0 ? { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border } : undefined,
              ]}
            >
              <Text
                style={{
                  color: row.accent ? theme.colors.accent : theme.colors.text,
                  fontSize: 14.5,
                  fontWeight: row.accent ? '600' : '500',
                }}
              >
                {row.label}
              </Text>
              <Reicon
                name="chevronRight"
                color={row.accent ? theme.colors.accent : theme.colors.muted}
                size={15}
                boxSize={18}
              />
            </Pressable>
          ))}
        </View>
      ) : null}

      {/* Archived sessions restore */}
      {props.archivedConversations.length > 0 && props.canChat ? (
        <View style={{ gap: 8 }}>
          <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
            {tMobile(props.language, 'mobile.bots.archivedConversations')}
          </Text>
          <View style={[styles.panel, { borderColor: theme.colors.border, backgroundColor: theme.colors.background }]}>
            {props.archivedConversations.map((conv, idx) => (
              <View
                key={conv.id}
                style={[
                  styles.actionRow,
                  {
                    borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
                    borderTopColor: theme.colors.border,
                  },
                ]}
              >
                <Text style={{ color: theme.colors.textSecondary, fontSize: 13.5, flex: 1 }} numberOfLines={1}>
                  {conv.title || conv.id}
                </Text>
                <Pressable disabled={props.busy} onPress={() => props.onRestoreConversation(conv)} hitSlop={6}>
                  <Text style={{ color: theme.colors.accent, fontSize: 12.5, fontWeight: '600' }}>
                    {tMobile(props.language, 'common.action.restore')}
                  </Text>
                </Pressable>
              </View>
            ))}
          </View>
        </View>
      ) : null}
    </ScrollView>
  );
}
