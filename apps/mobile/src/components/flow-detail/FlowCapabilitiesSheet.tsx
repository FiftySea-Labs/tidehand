import { useState } from 'react';
import { Pressable, StyleSheet, Switch, Text, View } from 'react-native';
import { buildFlowPrivilegeSaveInput } from '../../features/flows/flowPrivilegeHelpers';
import type { MobileFlowSummary } from '../../features/flows/flowStore';
import { formatRemoteErrorMessage } from '../../features/security/aclPermissions';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { KeyboardAwareBottomSheet } from '../KeyboardAwareBottomSheet';
import { confirmMobileCapabilityEnable } from '../PermissionPolicyPicker';
import { Reicon } from '../Reicon';

/**
 * Flow-scoped secondary capabilities sheet exposing opt-out Controlled Shell
 * management on Mobile with L1 confirmation when re-enabling from `false`.
 */
export function FlowCapabilitiesSheet(props: {
  visible: boolean;
  language: MobileLanguage;
  flow: MobileFlowSummary | null | undefined;
  canElevate: boolean;
  canEdit: boolean;
  saveFlow: (input: Record<string, unknown>) => Promise<MobileFlowSummary | undefined>;
  onUpdated: (flow: MobileFlowSummary) => void;
  onClose: () => void;
}) {
  const { theme } = useMobileTheme();
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const { flow } = props;
  if (!flow) return null;

  const shellActive = flow.allowShell !== false;
  const canToggleShell = props.canEdit && (shellActive || props.canElevate);

  async function handleToggleShell(next: boolean) {
    if (!flow || busy || !props.canEdit) return;
    setErrorText(null);
    if (next && flow.allowShell === false) {
      if (!props.canElevate) {
        setErrorText(tMobile(props.language, 'mobile.bots.upgradeHostToElevatePrivilege'));
        return;
      }
      const ok = await confirmMobileCapabilityEnable('shell', props.language);
      if (!ok) return;
    }
    setBusy(true);
    try {
      const updated = await props.saveFlow(
        buildFlowPrivilegeSaveInput(flow, {
          allowShell: next,
          confirmedHighRisk: next && flow.allowShell === false,
        }),
      );
      if (updated) props.onUpdated(updated);
    } catch (err) {
      setErrorText(formatRemoteErrorMessage(err, props.language));
    } finally {
      setBusy(false);
    }
  }

  return (
    <KeyboardAwareBottomSheet visible={props.visible} onClose={props.onClose} maxHeightRatio={0.55}>
      <View style={[styles.sheetHead, { borderBottomColor: theme.colors.border }]}>
        <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '700', flex: 1 }}>
          {tMobile(props.language, 'mobile.bots.appsAndSkills')}
        </Text>
        <Pressable onPress={props.onClose} hitSlop={8}>
          <Reicon name="x" color={theme.colors.muted} size={17} />
        </Pressable>
      </View>

      <View style={styles.body}>
        {errorText ? (
          <Text style={{ color: theme.colors.dangerFg, fontSize: 12.5, lineHeight: 18 }}>{errorText}</Text>
        ) : null}

        <View style={[styles.rowCard, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}>
          <View style={styles.row}>
            <Text style={{ color: theme.colors.text, fontSize: 14.5, fontWeight: '600', flex: 1 }}>
              {tMobile(props.language, 'mobile.bots.allowShell')}
            </Text>
            <Switch
              testID="flow.capabilities.controlledShellSwitch"
              value={shellActive}
              disabled={!canToggleShell || busy}
              onValueChange={(next) => void handleToggleShell(next)}
              trackColor={{ false: theme.colors.quiet, true: theme.colors.action }}
            />
          </View>
        </View>
      </View>
    </KeyboardAwareBottomSheet>
  );
}

const styles = StyleSheet.create({
  sheetHead: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 18,
    paddingTop: 16,
    paddingBottom: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  body: {
    padding: 16,
    gap: 12,
    paddingBottom: 32,
  },
  rowCard: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 16,
    overflow: 'hidden',
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 14,
  },
});
