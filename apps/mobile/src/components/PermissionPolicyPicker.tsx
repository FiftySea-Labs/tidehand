import { RemoteProtocolError } from '@tidehand/remote-protocol';
import { useEffect, useState } from 'react';
import { Alert, Pressable, StyleSheet, Switch, Text, View } from 'react-native';
import { useRemoteActions } from '../context/RemoteAppContext';
import { canElevateRemotePrivilege, formatRemoteErrorMessage } from '../features/security/aclPermissions';
import { tMobile, type MobileLanguage } from '../i18n';
import { useHostSessionStore, useRosterStore } from '../stores/remoteStores';
import { useMobileTheme } from '../theme/ThemeProvider';
import { KeyboardAwareBottomSheet } from './KeyboardAwareBottomSheet';
import { Reicon } from './Reicon';

export type MobilePermissionPolicy = 'ask' | 'workspace_auto' | 'trusted';

export function mobilePolicyRank(policy?: string): number {
  return policy === 'trusted' ? 2 : policy === 'workspace_auto' ? 1 : 0;
}

export function getMobilePermissionPolicyLabel(
  policy: MobilePermissionPolicy | undefined,
  language: MobileLanguage,
): string {
  switch (policy) {
    case 'ask':
      return tMobile(language, 'mobile.bots.policyAsk');
    case 'trusted':
      return tMobile(language, 'mobile.bots.policyTrusted');
    default:
      return tMobile(language, 'mobile.bots.policyWorkspaceAuto');
  }
}

export function confirmMobileTrustedMode(entityKind: 'bot' | 'flow', language: MobileLanguage): Promise<boolean> {
  return new Promise((resolve) => {
    Alert.alert(
      tMobile(language, 'mobile.bots.enableTrustedTitle'),
      tMobile(
        language,
        entityKind === 'flow' ? 'mobile.bots.enableTrustedMessageFlow' : 'mobile.bots.enableTrustedMessageBot',
      ),
      [
        { text: tMobile(language, 'common.action.cancel'), style: 'cancel', onPress: () => resolve(false) },
        {
          text: tMobile(language, 'mobile.bots.enableTrustedConfirm'),
          style: 'destructive',
          onPress: () => resolve(true),
        },
      ],
      { cancelable: true, onDismiss: () => resolve(false) },
    );
  });
}

export function useBotTrustUpgradeHandler(
  bot: { id: string; version?: number; permissionPolicy?: string; archived?: boolean } | undefined,
): ((attentionId: string, targetBotId?: string) => Promise<void>) | undefined {
  const language = useHostSessionStore((s) => s.language);
  const effectiveAcl = useHostSessionStore((s) => s.effectiveAcl);
  const hostCapabilities = useHostSessionStore((s) => s.hostCapabilities);
  const rosterBots = useRosterStore((s) => s.bots);
  const { updateBot, respondAttention } = useRemoteActions();
  if (!canElevateRemotePrivilege(effectiveAcl, hostCapabilities)) return undefined;
  const isUpgradeable = (
    candidate: { id: string; version?: number; permissionPolicy?: string; archived?: boolean } | undefined,
  ): candidate is { id: string; version: number; permissionPolicy?: string; archived?: boolean } =>
    Boolean(
      candidate &&
        !candidate.archived &&
        typeof candidate.version === 'number' &&
        candidate.permissionPolicy !== 'trusted',
    );
  const hasAnyUpgradeableBot = isUpgradeable(bot) || rosterBots.some((candidate) => isUpgradeable(candidate));
  if (!hasAnyUpgradeableBot) return undefined;
  return async (attentionId, targetBotId) => {
    const resolvedId = targetBotId?.trim() || bot?.id;
    const targetBot =
      resolvedId && resolvedId !== bot?.id ? rosterBots.find((candidate) => candidate.id === resolvedId) : bot;
    if (!isUpgradeable(targetBot)) return;
    await upgradeBotToTrustedAndAllow({
      botId: targetBot.id,
      botVersion: targetBot.version,
      attentionId,
      language,
      updateBot,
      respondAttention,
    });
  };
}

export async function upgradeBotToTrustedAndAllow(params: {
  botId: string;
  botVersion: number;
  attentionId: string;
  language: MobileLanguage;
  updateBot: (
    botId: string,
    expectedVersion: number,
    patch: { permissionPolicy?: MobilePermissionPolicy; confirmedHighRisk?: boolean },
  ) => Promise<unknown>;
  respondAttention: (
    attentionId: string,
    decision: 'allow' | 'deny',
    options?: { confirmedHighRisk?: boolean },
  ) => Promise<void>;
}): Promise<boolean> {
  if (!(await confirmMobileTrustedMode('bot', params.language))) return false;
  await params.updateBot(params.botId, params.botVersion, { permissionPolicy: 'trusted', confirmedHighRisk: true });
  try {
    await params.respondAttention(params.attentionId, 'allow', { confirmedHighRisk: true });
  } catch (err) {
    if (!(err instanceof RemoteProtocolError && err.code === 'ATTENTION_INACTIVE')) throw err;
  }
  return true;
}

export function confirmMobileFlowRollbackElevation(version: number, language: MobileLanguage): Promise<boolean> {
  return new Promise((resolve) => {
    Alert.alert(
      tMobile(language, 'mobile.flows.rollbackElevateTitle'),
      tMobile(language, 'mobile.flows.rollbackElevateMessage', { version }),
      [
        { text: tMobile(language, 'common.action.cancel'), style: 'cancel', onPress: () => resolve(false) },
        {
          text: tMobile(language, 'mobile.flows.restoreConfirm'),
          style: 'destructive',
          onPress: () => resolve(true),
        },
      ],
      { cancelable: true, onDismiss: () => resolve(false) },
    );
  });
}

export function confirmMobileCapabilityEnable(
  kind: 'shell' | 'workspaceWrite',
  language: MobileLanguage,
): Promise<boolean> {
  return new Promise((resolve) => {
    Alert.alert(
      tMobile(language, kind === 'shell' ? 'mobile.bots.enableShellTitle' : 'mobile.bots.enableWorkspaceWriteTitle'),
      tMobile(
        language,
        kind === 'shell' ? 'mobile.bots.enableShellMessage' : 'mobile.bots.enableWorkspaceWriteMessage',
      ),
      [
        { text: tMobile(language, 'common.action.cancel'), style: 'cancel', onPress: () => resolve(false) },
        {
          text: tMobile(language, 'mobile.flows.restoreConfirm'),
          style: 'destructive',
          onPress: () => resolve(true),
        },
      ],
      { cancelable: true, onDismiss: () => resolve(false) },
    );
  });
}

export function PermissionPolicyPicker(props: {
  language: MobileLanguage;
  entityKind: 'bot' | 'flow';
  value: MobilePermissionPolicy;
  baselinePolicy: MobilePermissionPolicy;
  canElevate: boolean;
  disabled?: boolean;
  onChange: (next: MobilePermissionPolicy) => void;
}) {
  const { theme } = useMobileTheme();
  const [hint, setHint] = useState<string | null>(null);
  const options: readonly MobilePermissionPolicy[] = ['ask', 'workspace_auto', 'trusted'];

  async function handleSelect(next: MobilePermissionPolicy) {
    if (props.disabled || next === props.value) return;
    setHint(null);
    const isElevating = next === 'trusted' || mobilePolicyRank(next) > mobilePolicyRank(props.baselinePolicy);
    if (isElevating && !props.canElevate) {
      setHint(tMobile(props.language, 'mobile.bots.upgradeHostToElevatePrivilege'));
      return;
    }
    if (next === 'trusted') {
      const confirmed = await confirmMobileTrustedMode(props.entityKind, props.language);
      if (!confirmed) return;
    }
    props.onChange(next);
  }

  return (
    <View style={{ gap: 8 }}>
      <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
        {tMobile(props.language, 'mobile.bots.permissionPolicy')}
      </Text>
      <View style={styles.chipRow}>
        {options.map((option) => {
          const active = props.value === option;
          const blockedElevation =
            !props.canElevate &&
            (option === 'trusted' || mobilePolicyRank(option) > mobilePolicyRank(props.baselinePolicy));
          return (
            <Pressable
              key={option}
              disabled={props.disabled}
              onPress={() => void handleSelect(option)}
              testID={`permissionPolicy.option.${option}`}
              style={[
                styles.chip,
                {
                  backgroundColor: active ? theme.colors.selected : theme.colors.quiet,
                  borderColor: active ? theme.colors.accent : 'transparent',
                  opacity: props.disabled || blockedElevation ? 0.5 : 1,
                },
              ]}
            >
              <Text
                style={{
                  color: active ? theme.colors.accent : theme.colors.textSecondary,
                  fontSize: 12.5,
                  fontWeight: active ? '600' : '500',
                }}
              >
                {getMobilePermissionPolicyLabel(option, props.language)}
              </Text>
            </Pressable>
          );
        })}
      </View>
      {hint ? <Text style={{ color: theme.colors.muted, fontSize: 11.5, lineHeight: 16 }}>{hint}</Text> : null}
    </View>
  );
}

/**
 * Calm in-place permission sheet used by Flow Detail and Bot Inspector so Owners can
 * inspect and adjust permissionPolicy, Shell, and Flow workspace writes in one tap.
 */
export function EntityPermissionSheet(props: {
  visible: boolean;
  language: MobileLanguage;
  entityKind: 'bot' | 'flow';
  policy: MobilePermissionPolicy;
  allowShell: boolean;
  allowWorkspaceWrite?: boolean;
  canElevate: boolean;
  canEdit: boolean;
  onSave: (patch: {
    permissionPolicy: MobilePermissionPolicy;
    allowShell: boolean;
    allowWorkspaceWrite?: boolean;
    confirmedHighRisk: boolean;
  }) => Promise<void>;
  onClose: () => void;
}) {
  const { theme } = useMobileTheme();
  const [draftPolicy, setDraftPolicy] = useState<MobilePermissionPolicy>(props.policy);
  const [draftShell, setDraftShell] = useState<boolean>(props.allowShell);
  const [draftWorkspaceWrite, setDraftWorkspaceWrite] = useState<boolean>(props.allowWorkspaceWrite === true);
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  useEffect(() => {
    if (!props.visible) return;
    setDraftPolicy(props.policy);
    setDraftShell(props.allowShell);
    setDraftWorkspaceWrite(props.allowWorkspaceWrite === true);
    setErrorText(null);
  }, [props.visible, props.policy, props.allowShell, props.allowWorkspaceWrite]);

  const dirty =
    draftPolicy !== props.policy ||
    draftShell !== props.allowShell ||
    (props.entityKind === 'flow' && draftWorkspaceWrite !== (props.allowWorkspaceWrite === true));

  async function handleToggleShell(next: boolean) {
    setErrorText(null);
    if (next && !props.allowShell) {
      if (!props.canElevate) {
        setErrorText(tMobile(props.language, 'mobile.bots.upgradeHostToElevatePrivilege'));
        return;
      }
      const ok = await confirmMobileCapabilityEnable('shell', props.language);
      if (!ok) return;
    }
    setDraftShell(next);
  }

  async function handleToggleWorkspaceWrite(next: boolean) {
    setErrorText(null);
    if (next && props.allowWorkspaceWrite !== true) {
      if (!props.canElevate) {
        setErrorText(tMobile(props.language, 'mobile.bots.upgradeHostToElevatePrivilege'));
        return;
      }
      const ok = await confirmMobileCapabilityEnable('workspaceWrite', props.language);
      if (!ok) return;
    }
    setDraftWorkspaceWrite(next);
  }

  async function handleSave() {
    if (!dirty || busy || !props.canEdit) {
      props.onClose();
      return;
    }
    const isElevating =
      mobilePolicyRank(draftPolicy) > mobilePolicyRank(props.policy) ||
      (draftShell && !props.allowShell) ||
      (props.entityKind === 'flow' && draftWorkspaceWrite && props.allowWorkspaceWrite !== true);
    setBusy(true);
    setErrorText(null);
    try {
      await props.onSave({
        permissionPolicy: draftPolicy,
        allowShell: draftShell,
        ...(props.entityKind === 'flow' ? { allowWorkspaceWrite: draftWorkspaceWrite } : {}),
        confirmedHighRisk: isElevating,
      });
      props.onClose();
    } catch (err) {
      setErrorText(formatRemoteErrorMessage(err, props.language));
    } finally {
      setBusy(false);
    }
  }

  return (
    <KeyboardAwareBottomSheet visible={props.visible} onClose={props.onClose} maxHeightRatio={0.7}>
      <View style={[styles.sheetHead, { borderBottomColor: theme.colors.border }]}>
        <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '700', flex: 1 }}>
          {tMobile(props.language, 'mobile.bots.permissionPolicy')}
        </Text>
        <Pressable onPress={props.onClose} hitSlop={8}>
          <Reicon name="x" color={theme.colors.muted} size={17} />
        </Pressable>
      </View>

      <View style={{ padding: 16, gap: 16 }}>
        {errorText ? (
          <View style={[styles.errorBar, { backgroundColor: theme.colors.dangerBg }]}>
            <Text style={{ color: theme.colors.dangerFg, fontSize: 12.5 }}>{errorText}</Text>
          </View>
        ) : null}

        <PermissionPolicyPicker
          language={props.language}
          entityKind={props.entityKind}
          value={draftPolicy}
          baselinePolicy={props.policy}
          canElevate={props.canElevate}
          disabled={!props.canEdit || busy}
          onChange={setDraftPolicy}
        />

        <View style={styles.rowBetween}>
          <Text style={{ color: theme.colors.text, fontSize: 14, flex: 1 }}>
            {tMobile(props.language, 'mobile.bots.allowShell')}
          </Text>
          <Switch
            value={draftShell}
            disabled={!props.canEdit || busy || (!props.allowShell && !props.canElevate)}
            onValueChange={(val) => void handleToggleShell(val)}
            trackColor={{ false: theme.colors.quiet, true: theme.colors.action }}
          />
        </View>

        {props.entityKind === 'flow' ? (
          <View style={styles.rowBetween}>
            <Text style={{ color: theme.colors.text, fontSize: 14, flex: 1 }}>
              {tMobile(props.language, 'mobile.flows.allowWorkspaceWrite')}
            </Text>
            <Switch
              value={draftWorkspaceWrite}
              disabled={!props.canEdit || busy || (props.allowWorkspaceWrite !== true && !props.canElevate)}
              onValueChange={(val) => void handleToggleWorkspaceWrite(val)}
              trackColor={{ false: theme.colors.quiet, true: theme.colors.action }}
            />
          </View>
        ) : null}

        {props.canEdit &&
        !props.canElevate &&
        (props.policy !== 'trusted' ||
          !props.allowShell ||
          (props.entityKind === 'flow' && props.allowWorkspaceWrite !== true)) ? (
          <Text style={{ color: theme.colors.muted, fontSize: 12, lineHeight: 17 }}>
            {tMobile(props.language, 'mobile.bots.upgradeHostToElevatePrivilege')}
          </Text>
        ) : null}

        <Pressable
          disabled={!dirty || busy || !props.canEdit}
          onPress={() => void handleSave()}
          testID="entityPermissionSheet.saveButton"
          style={[
            styles.primaryBtn,
            { backgroundColor: theme.colors.ctaNeutral, opacity: !dirty || busy || !props.canEdit ? 0.45 : 1 },
          ]}
        >
          <Text style={{ color: theme.colors.onCtaNeutral, fontSize: 14.5, fontWeight: '600' }}>
            {busy ? '…' : tMobile(props.language, 'mobile.bots.saveChanges')}
          </Text>
        </Pressable>
      </View>
    </KeyboardAwareBottomSheet>
  );
}

const styles = StyleSheet.create({
  sheetHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  chipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  chip: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 999,
    borderWidth: 1,
  },
  rowBetween: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  errorBar: {
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  primaryBtn: {
    borderRadius: 999,
    paddingVertical: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
