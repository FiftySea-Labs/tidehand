import { Pressable, Text, View } from 'react-native';
import type { InboundWebhookSummary, WebhookRelayStatusSummary } from '@tidehand/remote-protocol';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { Reicon } from '../Reicon';
import {
  getMobilePermissionPolicyLabel,
  normalizeMobileExecutorPolicy,
  type MobilePermissionPolicy,
} from '../PermissionPolicyPicker';
import { WebhookSummarySection } from '../WebhookSummarySection';
import { flowDetailStyles as styles } from './flowDetailStyles';

interface FlowOverviewMetaSectionProps {
  language: MobileLanguage;
  goal?: string;
  inputCount: number;
  scheduleCount: number;
  outputMode?: string;
  permissionPolicy?: MobilePermissionPolicy;
  modelLabel?: string;
  canChangeModel?: boolean;
  onPressModel?: () => void;
  notifyGuardSummary?: string;
  hasActiveGuard?: boolean;
  onPressNotifyGuard?: () => void;
  workspaceLabel?: string;
  canChangePermission?: boolean;
  onPressCapabilities?: () => void;
  stepCount: number;
  webhooks: readonly InboundWebhookSummary[];
  webhookRelayStatus: WebhookRelayStatusSummary | null;
  canManageWebhooks: boolean;
  onPressInputs: () => void;
  onPressSchedules: () => void;
  onPressPermission?: () => void;
  onPressViewGraph: () => void;
  onToggleWebhookEnabled: (id: string, enabled: boolean) => Promise<void>;
  onRotateWebhookUrl: (id: string) => Promise<void>;
}

export function FlowOverviewMetaSection({
  language,
  goal,
  inputCount,
  scheduleCount,
  outputMode,
  permissionPolicy,
  modelLabel,
  canChangeModel,
  onPressModel,
  notifyGuardSummary,
  hasActiveGuard,
  onPressNotifyGuard,
  workspaceLabel,
  canChangePermission,
  onPressCapabilities,
  stepCount,
  webhooks,
  webhookRelayStatus,
  canManageWebhooks,
  onPressInputs,
  onPressSchedules,
  onPressPermission,
  onPressViewGraph,
  onToggleWebhookEnabled,
  onRotateWebhookUrl,
}: FlowOverviewMetaSectionProps) {
  const { theme } = useMobileTheme();

  return (
    <>
      {goal ? (
        <Text style={{ color: theme.colors.textSecondary, fontSize: theme.typography.base, lineHeight: 22 }}>
          {goal}
        </Text>
      ) : null}

      {/* Interactive Metadata Chips: Inputs, Schedules, Output Mode */}
      <View style={styles.metaChipRow}>
        {inputCount > 0 ? (
          <Pressable
            onPress={onPressInputs}
            style={[styles.metaChip, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
          >
            <Text style={{ color: theme.colors.textSecondary, fontSize: 12, fontWeight: '500' }}>
              {tMobile(language, 'mobile.flows.inputsCount', { count: inputCount })}
            </Text>
          </Pressable>
        ) : null}

        <Pressable
          onPress={onPressSchedules}
          style={[
            styles.metaChip,
            {
              backgroundColor: scheduleCount > 0 ? theme.colors.accentWash : theme.colors.quiet,
              borderColor: scheduleCount > 0 ? theme.colors.accent : theme.colors.border,
            },
          ]}
        >
          <Reicon
            name="clock"
            color={scheduleCount > 0 ? theme.colors.accent : theme.colors.muted}
            size={12}
            boxSize={15}
          />
          <Text
            style={{
              color: scheduleCount > 0 ? theme.colors.accent : theme.colors.textSecondary,
              fontSize: 12,
              fontWeight: '600',
            }}
          >
            {scheduleCount > 0
              ? tMobile(
                  language,
                  scheduleCount === 1 ? 'mobile.flows.schedulesCountOne' : 'mobile.flows.schedulesCount',
                  { count: scheduleCount },
                )
              : tMobile(language, 'mobile.flows.noSchedulesYet')}
          </Text>
        </Pressable>

        <Pressable
          disabled={!canChangePermission || !onPressPermission}
          onPress={onPressPermission}
          testID="flow.permissionPolicyChip"
          style={[
            styles.metaChip,
            {
              backgroundColor: permissionPolicy === 'trusted' ? theme.colors.accentWash : theme.colors.quiet,
              borderColor: permissionPolicy === 'trusted' ? theme.colors.accent : theme.colors.border,
            },
          ]}
        >
          <Reicon
            name="shieldCheck"
            color={permissionPolicy === 'trusted' ? theme.colors.accent : theme.colors.muted}
            size={12}
            boxSize={15}
          />
          <Text
            style={{
              color: permissionPolicy === 'trusted' ? theme.colors.accent : theme.colors.textSecondary,
              fontSize: 12,
              fontWeight: '600',
            }}
          >
            {getMobilePermissionPolicyLabel(normalizeMobileExecutorPolicy('flow', permissionPolicy), language)}
          </Text>
        </Pressable>

        {onPressModel ? (
          <Pressable
            disabled={!canChangeModel}
            onPress={onPressModel}
            testID="flow.defaultModelChip"
            style={[styles.metaChip, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
          >
            <Reicon name="sparkles" color={theme.colors.muted} size={12} boxSize={15} />
            <Text style={{ color: theme.colors.textSecondary, fontSize: 12, fontWeight: '600' }} numberOfLines={1}>
              {modelLabel || tMobile(language, 'mobile.flows.followWorkspaceDefault')}
            </Text>
          </Pressable>
        ) : null}

        {onPressCapabilities ? (
          <Pressable
            disabled={!canChangePermission}
            onPress={onPressCapabilities}
            testID="flow.capabilitiesChip"
            style={[styles.metaChip, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
          >
            <Reicon name="layers" color={theme.colors.muted} size={12} boxSize={15} />
            <Text style={{ color: theme.colors.textSecondary, fontSize: 12, fontWeight: '600' }}>
              {tMobile(language, 'mobile.bots.appsAndSkills')}
            </Text>
          </Pressable>
        ) : null}

        {onPressNotifyGuard ? (
          <Pressable
            disabled={!canChangePermission}
            onPress={onPressNotifyGuard}
            testID="flow.notifyGuardChip"
            style={[
              styles.metaChip,
              {
                backgroundColor: hasActiveGuard ? theme.colors.accentWash : theme.colors.quiet,
                borderColor: hasActiveGuard ? theme.colors.accent : theme.colors.border,
              },
            ]}
          >
            <Reicon
              name="sliders"
              color={hasActiveGuard ? theme.colors.accent : theme.colors.muted}
              size={12}
              boxSize={15}
            />
            <Text
              style={{
                color: hasActiveGuard ? theme.colors.accent : theme.colors.textSecondary,
                fontSize: 12,
                fontWeight: '600',
              }}
              numberOfLines={1}
            >
              {notifyGuardSummary || tMobile(language, 'mobile.flows.notificationsAndGuard')}
            </Text>
          </Pressable>
        ) : null}

        {workspaceLabel ? (
          <View style={[styles.metaChip, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}>
            <Reicon name="folder" color={theme.colors.muted} size={12} boxSize={15} />
            <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '500' }} numberOfLines={1}>
              {tMobile(language, 'mobile.flows.workspaceLabelChip', { name: workspaceLabel })}
            </Text>
          </View>
        ) : null}

        {outputMode ? (
          <View style={[styles.metaChip, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}>
            <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '500' }}>
              {outputMode.toUpperCase()}
            </Text>
          </View>
        ) : null}
      </View>

      {webhooks.length > 0 ? (
        <View style={{ gap: 8 }}>
          <Text style={{ color: theme.colors.muted, fontSize: 12.5, fontWeight: '600' }}>
            {tMobile(language, 'mobile.bots.webhooks')}
          </Text>
          <WebhookSummarySection
            language={language}
            webhooks={webhooks}
            relayStatus={webhookRelayStatus}
            canManage={canManageWebhooks}
            onToggleEnabled={onToggleWebhookEnabled}
            onRotateUrl={onRotateWebhookUrl}
          />
        </View>
      ) : null}

      {/* Steps Header + List/Graph Toggle */}
      <View style={styles.rowBetween}>
        <Text style={{ color: theme.colors.muted, fontSize: 12.5, fontWeight: '600' }}>
          {tMobile(language, 'mobile.flows.steps2', { count: stepCount })}
        </Text>
        {stepCount > 0 ? (
          <Pressable
            onPress={onPressViewGraph}
            style={[styles.modeChip, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
          >
            <Text style={{ color: theme.colors.text, fontSize: 12, fontWeight: '600' }}>
              {tMobile(language, 'mobile.flows.viewGraph')}
            </Text>
          </Pressable>
        ) : null}
      </View>
    </>
  );
}
