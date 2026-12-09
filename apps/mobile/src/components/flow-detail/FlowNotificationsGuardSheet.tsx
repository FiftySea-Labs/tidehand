import { useEffect, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Switch, Text, TextInput, View } from 'react-native';
import { buildFlowPrivilegeSaveInput, isValidPreRunGuardRelativePath } from '../../features/flows/flowPrivilegeHelpers';
import type {
  MobileFlowNotifyPolicy,
  MobileFlowPreRunGuardMode,
  MobileFlowSummary,
} from '../../features/flows/flowStore';
import { formatRemoteErrorMessage } from '../../features/security/aclPermissions';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { KeyboardAwareBottomSheet } from '../KeyboardAwareBottomSheet';
import { Reicon } from '../Reicon';

const NOTIFY_OPTIONS: ReadonlyArray<{
  id: MobileFlowNotifyPolicy;
  labelKey: 'mobile.flows.notifyAlways' | 'mobile.flows.notifyOnErrorOnly' | 'mobile.flows.notifyNever';
}> = [
  { id: 'always', labelKey: 'mobile.flows.notifyAlways' },
  { id: 'on_error_only', labelKey: 'mobile.flows.notifyOnErrorOnly' },
  { id: 'never', labelKey: 'mobile.flows.notifyNever' },
];

const GUARD_OPTIONS: ReadonlyArray<{
  id: MobileFlowPreRunGuardMode;
  labelKey:
    | 'mobile.flows.preRunGuardNone'
    | 'mobile.flows.preRunGuardWorkspaceChanged'
    | 'mobile.flows.preRunGuardGitDirty'
    | 'mobile.flows.preRunGuardFileExists';
}> = [
  { id: 'none', labelKey: 'mobile.flows.preRunGuardNone' },
  { id: 'workspace_changed', labelKey: 'mobile.flows.preRunGuardWorkspaceChanged' },
  { id: 'git_dirty', labelKey: 'mobile.flows.preRunGuardGitDirty' },
  { id: 'file_exists', labelKey: 'mobile.flows.preRunGuardFileExists' },
];

/**
 * Calm Mobile sheet for Flow result notifications (`notifyPolicy`, `silentWhenNoUpdate`)
 * and zero-token pre-run guard configuration (`preRunGuard`).
 */
export function FlowNotificationsGuardSheet(props: {
  visible: boolean;
  language: MobileLanguage;
  flow: MobileFlowSummary | null | undefined;
  canEdit: boolean;
  saveFlow: (input: Record<string, unknown>) => Promise<MobileFlowSummary | undefined>;
  onUpdated: (flow: MobileFlowSummary) => void;
  onClose: () => void;
}) {
  const { theme } = useMobileTheme();
  const { flow } = props;
  const [notifyPolicy, setNotifyPolicy] = useState<MobileFlowNotifyPolicy>('always');
  const [silentWhenNoUpdate, setSilentWhenNoUpdate] = useState(false);
  const [guardMode, setGuardMode] = useState<MobileFlowPreRunGuardMode>('none');
  const [guardPath, setGuardPath] = useState('');
  const [applyOnManual, setApplyOnManual] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  useEffect(() => {
    if (!props.visible || !flow) return;
    setNotifyPolicy(flow.notifyPolicy ?? 'always');
    setSilentWhenNoUpdate(flow.silentWhenNoUpdate === true);
    setGuardMode(flow.preRunGuard?.mode ?? 'none');
    setGuardPath(flow.preRunGuard?.path ?? '');
    setApplyOnManual(flow.preRunGuard?.applyOnManual === true);
    setErrorText(null);
  }, [props.visible, flow?.id, flow?.version]);

  if (!flow) return null;

  const hasWorkspace = flow.hasWorkspace === true;

  async function handleSave() {
    if (!flow || busy || !props.canEdit) return;
    setErrorText(null);
    if (guardMode === 'file_exists' && !isValidPreRunGuardRelativePath(guardPath)) {
      setErrorText(tMobile(props.language, 'mobile.flows.preRunGuardInvalidPath'));
      return;
    }
    setBusy(true);
    try {
      const nextGuard =
        guardMode === 'none'
          ? { mode: 'none' as const }
          : {
              mode: guardMode,
              ...(guardMode === 'file_exists' ? { path: guardPath.trim() } : {}),
              ...(applyOnManual ? { applyOnManual: true } : {}),
            };
      const updated = await props.saveFlow(
        buildFlowPrivilegeSaveInput(flow, {
          notifyPolicy,
          silentWhenNoUpdate,
          preRunGuard: nextGuard,
        }),
      );
      if (updated) props.onUpdated(updated);
      props.onClose();
    } catch (err) {
      setErrorText(formatRemoteErrorMessage(err, props.language));
    } finally {
      setBusy(false);
    }
  }

  return (
    <KeyboardAwareBottomSheet visible={props.visible} onClose={props.onClose} maxHeightRatio={0.8}>
      <View style={[styles.head, { borderBottomColor: theme.colors.border }]}>
        <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '700', flex: 1 }}>
          {tMobile(props.language, 'mobile.flows.notificationsAndGuard')}
        </Text>
        <Pressable onPress={props.onClose} hitSlop={8}>
          <Reicon name="x" color={theme.colors.muted} size={17} />
        </Pressable>
      </View>

      <ScrollView contentContainerStyle={styles.body} keyboardShouldPersistTaps="handled">
        {errorText ? (
          <View style={[styles.notice, { backgroundColor: theme.colors.dangerBg }]}>
            <Text style={{ color: theme.colors.dangerFg, fontSize: 12.5, lineHeight: 18 }}>{errorText}</Text>
          </View>
        ) : null}

        {/* Result Notifications */}
        <View style={{ gap: 8 }}>
          <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
            {tMobile(props.language, 'mobile.flows.notifyPolicyTitle')}
          </Text>
          <View style={styles.chipRow}>
            {NOTIFY_OPTIONS.map((opt) => {
              const active = notifyPolicy === opt.id;
              return (
                <Pressable
                  key={opt.id}
                  disabled={!props.canEdit || busy}
                  onPress={() => setNotifyPolicy(opt.id)}
                  style={[
                    styles.chip,
                    {
                      backgroundColor: active ? theme.colors.selected : theme.colors.quiet,
                      borderColor: active ? theme.colors.accent : theme.colors.border,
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
                    {tMobile(props.language, opt.labelKey)}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          <View style={[styles.switchRow, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
            <Text style={{ color: theme.colors.text, fontSize: 14, fontWeight: '500', flex: 1 }}>
              {tMobile(props.language, 'mobile.flows.silentWhenNoUpdate')}
            </Text>
            <Switch
              value={silentWhenNoUpdate}
              disabled={!props.canEdit || busy}
              onValueChange={setSilentWhenNoUpdate}
              trackColor={{ false: theme.colors.quiet, true: theme.colors.action }}
            />
          </View>
        </View>

        {/* Pre-run Guard */}
        <View style={{ gap: 8 }}>
          <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
            {tMobile(props.language, 'mobile.flows.preRunGuardTitle')}
          </Text>
          {!hasWorkspace ? (
            <View style={[styles.notice, { backgroundColor: theme.colors.quiet }]}>
              <Text style={{ color: theme.colors.textSecondary, fontSize: 12.5, lineHeight: 18 }}>
                {tMobile(props.language, 'mobile.flows.preRunGuardNeedsWorkspace')}
              </Text>
            </View>
          ) : null}
          <View style={styles.chipRow}>
            {GUARD_OPTIONS.map((opt) => {
              const active = guardMode === opt.id;
              const disabled = !props.canEdit || busy || (opt.id !== 'none' && !hasWorkspace);
              return (
                <Pressable
                  key={opt.id}
                  disabled={disabled}
                  onPress={() => {
                    setGuardMode(opt.id);
                    setErrorText(null);
                  }}
                  style={[
                    styles.chip,
                    {
                      backgroundColor: active ? theme.colors.selected : theme.colors.quiet,
                      borderColor: active ? theme.colors.accent : theme.colors.border,
                      opacity: disabled && !active ? 0.45 : 1,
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
                    {tMobile(props.language, opt.labelKey)}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          {guardMode === 'file_exists' ? (
            <View style={{ gap: 6 }}>
              <Text style={{ color: theme.colors.textSecondary, fontSize: 12.5, fontWeight: '500' }}>
                {tMobile(props.language, 'mobile.flows.preRunGuardPathLabel')}
              </Text>
              <TextInput
                value={guardPath}
                editable={props.canEdit && !busy && hasWorkspace}
                onChangeText={setGuardPath}
                autoCapitalize="none"
                autoCorrect={false}
                placeholder={tMobile(props.language, 'mobile.flows.preRunGuardPathPlaceholder')}
                placeholderTextColor={theme.colors.muted}
                style={[
                  styles.inputBox,
                  {
                    backgroundColor: theme.colors.background,
                    borderColor: theme.colors.fieldBorder,
                    color: theme.colors.text,
                    fontFamily: theme.typography.fontMono,
                  },
                ]}
              />
            </View>
          ) : null}

          {guardMode !== 'none' ? (
            <View
              style={[styles.switchRow, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}
            >
              <Text style={{ color: theme.colors.text, fontSize: 14, fontWeight: '500', flex: 1 }}>
                {tMobile(props.language, 'mobile.flows.preRunGuardApplyOnManual')}
              </Text>
              <Switch
                value={applyOnManual}
                disabled={!props.canEdit || busy}
                onValueChange={setApplyOnManual}
                trackColor={{ false: theme.colors.quiet, true: theme.colors.action }}
              />
            </View>
          ) : null}
        </View>

        {props.canEdit ? (
          <Pressable
            disabled={busy}
            onPress={() => void handleSave()}
            style={[styles.saveBtn, { backgroundColor: theme.colors.ctaNeutral, opacity: busy ? 0.55 : 1 }]}
          >
            <Text style={{ color: theme.colors.onCtaNeutral, fontSize: 14.5, fontWeight: '600' }}>
              {tMobile(props.language, 'common.action.save')}
            </Text>
          </Pressable>
        ) : null}
      </ScrollView>
    </KeyboardAwareBottomSheet>
  );
}

const styles = StyleSheet.create({
  head: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 18,
    paddingTop: 16,
    paddingBottom: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  body: {
    padding: 18,
    gap: 18,
    paddingBottom: 32,
  },
  notice: {
    padding: 12,
    borderRadius: 12,
  },
  chipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  chip: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 999,
    borderWidth: 1,
  },
  switchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 11,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
  },
  inputBox: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 13.5,
  },
  saveBtn: {
    height: 44,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 4,
  },
});
