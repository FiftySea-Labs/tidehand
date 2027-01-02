import { allocateAvatarPreset, type EntityAvatarConfig, resolveFlowAvatar } from '@tidehand/avatar-kit';
import { useEffect, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Switch, Text, TextInput, View } from 'react-native';
import type { FlowInputFieldType } from '@tidehand/remote-protocol';
import { useRemoteActions } from '../context/RemoteAppContext';
import { useHostSessionStore, useFlowStore } from '../stores/remoteStores';
import type { MobileFlowTemplate } from '../features/bots/controlAndInsightsStore';
import {
  changeEditableFlowFieldType,
  hydrateEditableFlowFields,
  normalizeMobileFlowTemplate,
  normalizeMobileFlowTemplates,
  serializeEditableFlowFields,
  type EditableFlowField,
  type MobileFlowOutputMode,
  type MobileFlowStepSummary,
  type MobileFlowSummary,
} from '../features/flows/flowStore';
import { canElevateRemotePrivilege, formatRemoteErrorMessage, isOwnerAcl } from '../features/security/aclPermissions';
import { tMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { useModalStepBack } from '../features/navigation/useModalStepBack';
import { AvatarPickerContent } from './AvatarPickerSheet';
import { MobileFlowAvatar } from './EntityAvatar';
import { KeyboardAwareBottomSheet } from './KeyboardAwareBottomSheet';
import {
  confirmMobileCapabilityEnable,
  mobilePolicyRank,
  normalizeMobileExecutorPolicy,
  PermissionPolicyPicker,
  type MobilePermissionPolicy,
} from './PermissionPolicyPicker';
import { Reicon } from './Reicon';

const FIELD_TYPE_CHOICES: readonly FlowInputFieldType[] = [
  'text',
  'textarea',
  'number',
  'boolean',
  'select',
  'json',
  'file',
  'image',
  'directory',
];

/**
 * Create (from built-in templates or blank) / Edit Flow basics & input/output contract modal.
 * Step authoring lives exclusively in FlowVerticalPipeline / FlowDagCanvas + FlowNodeSheetModal
 * so there is a single authoritative editor and zero risk of clobbering DAG steps or flags.
 */
export function FlowEditorModal(props: {
  visible: boolean;
  language: MobileLanguage;
  mode: 'create' | 'edit';
  flow?: MobileFlowSummary | null;
  currentAvatar?: EntityAvatarConfig;
  onLoadTemplates: () => Promise<MobileFlowTemplate[]>;
  onSaveFlow: (input: Record<string, unknown>) => Promise<MobileFlowSummary | undefined>;
  onArchiveFlow?: (flowId: string, expectedVersion: number) => Promise<void>;
  onDeleteFlow?: (flowId: string, expectedVersion: number) => Promise<void>;
  onSaved?: (flow: MobileFlowSummary) => void;
  onArchived?: () => void;
  onDeleted?: () => void;
  onClose: () => void;
}) {
  const { theme } = useMobileTheme();
  const { uploadAvatar } = useRemoteActions();
  const effectiveAcl = useHostSessionStore((s) => s.effectiveAcl);
  const hostCapabilities = useHostSessionStore((s) => s.hostCapabilities);
  const ownerAccess = isOwnerAcl(effectiveAcl);
  const canElevate = canElevateRemotePrivilege(effectiveAcl, hostCapabilities);
  const isEdit = props.mode === 'edit' && Boolean(props.flow);
  const [templates, setTemplates] = useState<MobileFlowTemplate[]>([]);
  const [name, setName] = useState('');
  const [goal, setGoal] = useState('');
  const [draftAvatar, setAvatar] = useState<EntityAvatarConfig>(() => resolveFlowAvatar({ id: 'new-flow' }));
  const [avatarChanged, setAvatarChanged] = useState(false);
  const avatar = isEdit && !avatarChanged ? (props.currentAvatar ?? draftAvatar) : draftAvatar;
  const [avatarPickerOpen, setAvatarPickerOpen] = useState(false);
  const [outputMode, setOutputMode] = useState<MobileFlowOutputMode>('markdown');
  const [outputSpec, setOutputSpec] = useState('');
  const [completion, setCompletion] = useState('');
  const [silentWhenNoUpdate, setSilentWhenNoUpdate] = useState(false);
  const [permissionPolicy, setPermissionPolicy] = useState<MobilePermissionPolicy>('workspace_auto');
  const [allowWorkspaceWrite, setAllowWorkspaceWrite] = useState(false);
  const [seededSteps, setSeededSteps] = useState<MobileFlowStepSummary[] | null>(null);
  const [fields, setFields] = useState<EditableFlowField[]>([]);
  const [confirmArchive, setConfirmArchive] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  useEffect(() => {
    if (!props.visible) return;
    setErrorText(null);
    setConfirmArchive(false);
    setConfirmDelete(false);
    setAvatarPickerOpen(false);
    setAvatarChanged(false);
    if (isEdit && props.flow) {
      setName(props.flow.name);
      setGoal(props.flow.goal ?? '');
      setAvatar(resolveFlowAvatar(props.flow));
      setOutputMode(props.flow.outputMode ?? 'markdown');
      setOutputSpec(props.flow.output ?? '');
      // Hydrate existing Flow settings faithfully so saving basics never clobbers host configuration.
      setCompletion(props.flow.completion ?? '');
      setSilentWhenNoUpdate(props.flow.silentWhenNoUpdate === true);
      setPermissionPolicy(normalizeMobileExecutorPolicy('flow', props.flow.permissionPolicy));
      setAllowWorkspaceWrite(props.flow.allowWorkspaceWrite === true);
      setSeededSteps(props.flow.steps ?? null);
      setFields(hydrateEditableFlowFields(props.flow.inputFields));
    } else {
      setName('');
      setGoal('');
      setAvatar(allocateAvatarPreset('flow', useFlowStore.getState().flows));
      setOutputMode('markdown');
      setOutputSpec('');
      setCompletion('');
      setSilentWhenNoUpdate(false);
      setPermissionPolicy('workspace_auto');
      setAllowWorkspaceWrite(false);
      setSeededSteps(null);
      setFields([]);
      let active = true;
      void props
        .onLoadTemplates()
        .then((rows) => {
          if (active) setTemplates(normalizeMobileFlowTemplates(rows, props.language));
        })
        .catch(() => {
          if (active) setTemplates([]);
        });
      return () => {
        active = false;
      };
    }
  }, [props.visible, isEdit, props.flow, props.language]);

  function applyTemplate(tpl: MobileFlowTemplate) {
    const resolved = normalizeMobileFlowTemplate(tpl, props.language) ?? tpl;
    setName(typeof resolved.name === 'string' ? resolved.name : '');
    setGoal(typeof resolved.goal === 'string' ? resolved.goal : '');
    setOutputMode(resolved.outputMode ?? 'markdown');
    setOutputSpec(typeof resolved.output === 'string' ? resolved.output : '');
    setCompletion(typeof resolved.completion === 'string' ? resolved.completion : '');
    setSilentWhenNoUpdate(resolved.silentWhenNoUpdate === true);
    setSeededSteps(
      resolved.steps?.length
        ? resolved.steps.map((s, idx) => ({
            id: s.id ?? `step_${idx + 1}`,
            title: s.title?.trim() || tMobile(props.language, 'mobile.flows.step', { stepNum: idx + 1 }),
            instruction: s.instruction,
            required: s.required !== false,
            kind: s.kind ?? 'instruction',
          }))
        : null,
    );
    setFields(hydrateEditableFlowFields(resolved.inputFields));
  }

  const canSubmit = name.trim().length > 0 && goal.trim().length > 0 && !busy;

  async function handleSave() {
    if (!canSubmit) return;
    setBusy(true);
    setErrorText(null);
    try {
      const serializedFields = serializeEditableFlowFields(fields);

      const preservedSteps: MobileFlowStepSummary[] =
        isEdit && props.flow?.steps?.length
          ? props.flow.steps
          : seededSteps?.length
            ? seededSteps
            : [
                {
                  id: 'step_1',
                  title: tMobile(props.language, 'mobile.flows.step', { stepNum: 1 }),
                  instruction: goal.trim(),
                  kind: 'instruction',
                  required: true,
                },
              ];

      const baselinePolicy: MobilePermissionPolicy = isEdit
        ? normalizeMobileExecutorPolicy('flow', props.flow?.permissionPolicy)
        : 'workspace_auto';
      const baselineWrite = isEdit && props.flow?.allowWorkspaceWrite === true;
      const isElevating =
        (isEdit
          ? mobilePolicyRank(permissionPolicy) > mobilePolicyRank(baselinePolicy)
          : permissionPolicy === 'trusted') ||
        (allowWorkspaceWrite && !baselineWrite);

      const payload: Record<string, unknown> = {
        ...(isEdit && props.flow ? { id: props.flow.id, expectedVersion: props.flow.version } : {}),
        name: name.trim(),
        goal: goal.trim(),
        steps: preservedSteps,
        ...(isEdit && props.flow?.edges !== undefined ? { edges: props.flow.edges } : {}),
        ...(isEdit && props.flow?.layout !== undefined ? { layout: props.flow.layout } : {}),
        ...(isEdit && props.flow?.executionMode !== undefined ? { executionMode: props.flow.executionMode } : {}),
        ...(isEdit && props.flow?.paused !== undefined ? { paused: props.flow.paused } : {}),
        inputFields: serializedFields,
        output: outputSpec.trim() || tMobile(props.language, 'mobile.flows.returnStructuredSummary'),
        completion: completion.trim() || tMobile(props.language, 'mobile.flows.completeAllStepsCleanly'),
        outputMode,
        silentWhenNoUpdate,
        ...(avatarChanged ? { avatar } : {}),
        ...(ownerAccess
          ? {
              permissionPolicy,
              ...(isEdit && props.flow?.allowShell !== undefined ? { allowShell: props.flow.allowShell } : {}),
              allowWorkspaceWrite,
              ...(isElevating ? { confirmedHighRisk: true } : {}),
            }
          : {}),
      };
      // Leave defaults, permissions and workspace bindings untouched when only the artwork changed.
      const initial = props.flow;
      const avatarOnly =
        avatarChanged &&
        isEdit &&
        initial &&
        name === initial.name &&
        goal === (initial.goal ?? '') &&
        outputMode === (initial.outputMode ?? 'markdown') &&
        outputSpec === (initial.output ?? '') &&
        completion === (initial.completion ?? '') &&
        silentWhenNoUpdate === (initial.silentWhenNoUpdate === true) &&
        permissionPolicy === baselinePolicy &&
        allowWorkspaceWrite === baselineWrite &&
        JSON.stringify(fields) === JSON.stringify(hydrateEditableFlowFields(initial.inputFields));
      const saved = await props.onSaveFlow(
        avatarOnly && initial
          ? {
              id: initial.id,
              expectedVersion: initial.version,
              avatar,
            }
          : payload,
      );
      props.onClose();
      if (saved) props.onSaved?.(saved);
    } catch (err) {
      setErrorText(formatRemoteErrorMessage(err, props.language));
    } finally {
      setBusy(false);
    }
  }

  async function handleArchive() {
    if (!props.flow || !props.onArchiveFlow || busy) return;
    if (!confirmArchive) {
      setConfirmArchive(true);
      setConfirmDelete(false);
      return;
    }
    setBusy(true);
    setErrorText(null);
    try {
      await props.onArchiveFlow(props.flow.id, props.flow.version);
      props.onClose();
      props.onArchived?.();
    } catch (err) {
      setErrorText(formatRemoteErrorMessage(err, props.language));
    } finally {
      setBusy(false);
    }
  }

  async function handleDelete() {
    if (!props.flow || !props.onDeleteFlow || busy) return;
    if (!confirmDelete) {
      setConfirmDelete(true);
      setConfirmArchive(false);
      return;
    }
    setBusy(true);
    setErrorText(null);
    try {
      await props.onDeleteFlow(props.flow.id, props.flow.version);
      props.onClose();
      props.onDeleted?.();
    } catch (err) {
      setErrorText(formatRemoteErrorMessage(err, props.language));
    } finally {
      setBusy(false);
    }
  }

  const handleFlowEditorRequestClose = useModalStepBack({
    canStepBack: avatarPickerOpen,
    onStepBack: () => setAvatarPickerOpen(false),
    onClose: props.onClose,
    busy,
  });

  return (
    <KeyboardAwareBottomSheet
      visible={props.visible}
      onClose={props.onClose}
      onRequestClose={handleFlowEditorRequestClose}
      maxHeightRatio={0.9}
    >
      <View style={[styles.sheetHead, { borderBottomColor: theme.colors.border }]}>
        {avatarPickerOpen ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={tMobile(props.language, 'common.action.back')}
            onPress={() => setAvatarPickerOpen(false)}
            hitSlop={8}
            style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flex: 1 }}
          >
            <Reicon name="back" color={theme.colors.text} size={17} />
            <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '700' }}>
              {tMobile(props.language, 'common.avatar.edit')}
            </Text>
          </Pressable>
        ) : (
          <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '700', flex: 1 }}>
            {isEdit
              ? tMobile(props.language, 'mobile.flows.editFlow')
              : tMobile(props.language, 'mobile.flows.newFlow')}
          </Text>
        )}
        <Pressable onPress={() => (avatarPickerOpen ? setAvatarPickerOpen(false) : props.onClose())} hitSlop={8}>
          <Reicon name="x" color={theme.colors.muted} size={17} />
        </Pressable>
      </View>

      {avatarPickerOpen ? (
        <View style={{ maxHeight: 560 }}>
          <AvatarPickerContent
            active={props.visible && avatarPickerOpen}
            language={props.language}
            entity="flow"
            entityId={props.flow?.id ?? (name.trim() || 'new-flow')}
            name={name.trim() || 'F'}
            value={avatar}
            onUploadPhoto={uploadAvatar}
            onChange={(next) => {
              setAvatar(next);
              setAvatarChanged(true);
            }}
          />
          <View
            style={{
              paddingHorizontal: 16,
              paddingVertical: 12,
              borderTopWidth: StyleSheet.hairlineWidth,
              borderTopColor: theme.colors.border,
            }}
          >
            <Pressable
              onPress={() => setAvatarPickerOpen(false)}
              style={{
                borderRadius: 14,
                paddingVertical: 12,
                alignItems: 'center',
                backgroundColor: theme.colors.ctaNeutral,
              }}
            >
              <Text style={{ color: theme.colors.onCtaNeutral, fontSize: 15, fontWeight: '600' }}>
                {tMobile(props.language, 'common.action.done')}
              </Text>
            </Pressable>
          </View>
        </View>
      ) : (
        <>
          {errorText ? (
            <View style={[styles.errorBar, { backgroundColor: theme.colors.dangerBg }]}>
              <Text style={{ color: theme.colors.dangerFg, fontSize: 12.5 }}>{errorText}</Text>
            </View>
          ) : null}

          <ScrollView contentContainerStyle={{ padding: 16, gap: 16 }} style={{ maxHeight: 560 }}>
            {!isEdit && templates.length > 0 ? (
              <View style={{ gap: 8 }}>
                <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                  {tMobile(props.language, 'mobile.flows.startFromATemplate')}
                </Text>
                <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
                  {templates.map((tpl) => (
                    <Pressable
                      key={tpl.id}
                      onPress={() => applyTemplate(tpl)}
                      style={[
                        styles.templateChip,
                        { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border },
                      ]}
                    >
                      <Text style={{ color: theme.colors.text, fontSize: 13, fontWeight: '600' }}>{tpl.name}</Text>
                      {tpl.description ? (
                        <Text style={{ color: theme.colors.muted, fontSize: 11.5 }} numberOfLines={1}>
                          {tpl.description}
                        </Text>
                      ) : null}
                    </Pressable>
                  ))}
                </ScrollView>
              </View>
            ) : null}

            <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
              <Pressable
                onPress={() => setAvatarPickerOpen(true)}
                style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}
              >
                <MobileFlowAvatar
                  flow={{
                    id: props.flow?.id ?? (name.trim() || 'new-flow'),
                    name: name.trim() || 'F',
                    avatar,
                  }}
                  size={48}
                  hero={props.visible && !avatarPickerOpen}
                  cutoutColor={theme.colors.surface}
                />
                <View style={{ gap: 2 }}>
                  <Text style={{ color: theme.colors.text, fontSize: 13.5, fontWeight: '600' }}>
                    {tMobile(props.language, 'common.avatar.title')}
                  </Text>
                  <Text style={{ color: theme.colors.action, fontSize: 12.5, fontWeight: '500' }}>
                    {tMobile(props.language, 'common.avatar.edit')}
                  </Text>
                </View>
              </Pressable>
            </View>

            <View style={{ gap: 6 }}>
              <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                {tMobile(props.language, 'mobile.flows.flowName')}
              </Text>
              <TextInput
                maxLength={120}
                value={name}
                onChangeText={setName}
                placeholder={tMobile(props.language, 'mobile.flows.eGDailyReleaseSummary')}
                placeholderTextColor={theme.colors.muted}
                style={[
                  styles.input,
                  {
                    backgroundColor: theme.colors.background,
                    borderColor: theme.colors.border,
                    color: theme.colors.text,
                  },
                ]}
              />
            </View>

            <View style={{ gap: 6 }}>
              <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                {tMobile(props.language, 'mobile.flows.goal')}
              </Text>
              <TextInput
                multiline
                value={goal}
                onChangeText={setGoal}
                placeholder={tMobile(props.language, 'mobile.flows.describeWhatThisFlowProduces')}
                placeholderTextColor={theme.colors.muted}
                style={[
                  styles.input,
                  {
                    minHeight: 72,
                    textAlignVertical: 'top',
                    backgroundColor: theme.colors.background,
                    borderColor: theme.colors.border,
                    color: theme.colors.text,
                  },
                ]}
              />
            </View>

            <View style={{ gap: 8 }}>
              <View style={styles.rowBetween}>
                <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                  {tMobile(props.language, 'mobile.flows.inputParametersOptional')}
                </Text>
                <Pressable
                  onPress={() =>
                    setFields((prev) => [...prev, { name: '', type: 'text', required: false, optionsText: '' }])
                  }
                  hitSlop={6}
                >
                  <Text style={{ color: theme.colors.accent, fontSize: 12.5, fontWeight: '600' }}>
                    + {tMobile(props.language, 'mobile.flows.addField')}
                  </Text>
                </Pressable>
              </View>

              {fields.map((f, idx) => (
                <View
                  key={`field-${idx}`}
                  style={[
                    styles.fieldBox,
                    { borderColor: theme.colors.border, backgroundColor: theme.colors.background },
                  ]}
                >
                  <View style={styles.rowBetween}>
                    <TextInput
                      value={f.name}
                      onChangeText={(t) =>
                        setFields((prev) => prev.map((item, i) => (i === idx ? { ...item, name: t } : item)))
                      }
                      placeholder={tMobile(props.language, 'mobile.flows.fieldName')}
                      placeholderTextColor={theme.colors.muted}
                      style={[styles.inlineInput, { color: theme.colors.text, borderColor: theme.colors.border }]}
                    />
                    <Pressable onPress={() => setFields((prev) => prev.filter((_, i) => i !== idx))} hitSlop={6}>
                      <Reicon name="x" color={theme.colors.muted} size={15} boxSize={18} />
                    </Pressable>
                  </View>
                  <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 6 }}>
                    {FIELD_TYPE_CHOICES.map((t) => {
                      const active = f.type === t;
                      return (
                        <Pressable
                          key={t}
                          onPress={() =>
                            setFields((prev) =>
                              prev.map((item, i) => (i === idx ? changeEditableFlowFieldType(item, t) : item)),
                            )
                          }
                          style={[
                            styles.miniChip,
                            {
                              backgroundColor: active ? theme.colors.selected : theme.colors.quiet,
                              borderColor: active ? theme.colors.accent : 'transparent',
                            },
                          ]}
                        >
                          <Text
                            style={{ color: active ? theme.colors.accent : theme.colors.textSecondary, fontSize: 11.5 }}
                          >
                            {t}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </ScrollView>
                  {f.type === 'select' ? (
                    <TextInput
                      value={f.optionsText}
                      onChangeText={(t) =>
                        setFields((prev) => prev.map((item, i) => (i === idx ? { ...item, optionsText: t } : item)))
                      }
                      placeholder={tMobile(props.language, 'mobile.flows.commaSeparatedOptions')}
                      placeholderTextColor={theme.colors.muted}
                      style={[styles.inlineInput, { color: theme.colors.text, borderColor: theme.colors.border }]}
                    />
                  ) : null}
                  <View style={styles.rowBetween}>
                    <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
                      {tMobile(props.language, 'mobile.flows.required')}
                    </Text>
                    <Switch
                      value={f.required}
                      onValueChange={(v) =>
                        setFields((prev) => prev.map((item, i) => (i === idx ? { ...item, required: v } : item)))
                      }
                      trackColor={{ false: theme.colors.quiet, true: theme.colors.action }}
                    />
                  </View>
                </View>
              ))}
            </View>

            <View style={{ gap: 8 }}>
              <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                {tMobile(props.language, 'mobile.flows.outputFormat')}
              </Text>
              <View style={styles.chipRow}>
                {(['markdown', 'table', 'json'] as const).map((m) => {
                  const active = outputMode === m;
                  return (
                    <Pressable
                      key={m}
                      onPress={() => setOutputMode(m)}
                      style={[
                        styles.chip,
                        {
                          backgroundColor: active ? theme.colors.selected : theme.colors.quiet,
                          borderColor: active ? theme.colors.accent : 'transparent',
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
                        {m.toUpperCase()}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>

            <View style={{ gap: 6 }}>
              <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                {tMobile(props.language, 'mobile.flows.outputDescription')}
              </Text>
              <TextInput
                multiline
                value={outputSpec}
                onChangeText={setOutputSpec}
                placeholder={tMobile(props.language, 'mobile.flows.returnStructuredSummary')}
                placeholderTextColor={theme.colors.muted}
                style={[
                  styles.input,
                  {
                    minHeight: 56,
                    textAlignVertical: 'top',
                    backgroundColor: theme.colors.background,
                    borderColor: theme.colors.border,
                    color: theme.colors.text,
                  },
                ]}
              />
            </View>

            <View style={{ gap: 6 }}>
              <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                {tMobile(props.language, 'mobile.flows.completionCriteria')}
              </Text>
              <TextInput
                multiline
                value={completion}
                onChangeText={setCompletion}
                placeholder={tMobile(props.language, 'mobile.flows.completeAllStepsCleanly')}
                placeholderTextColor={theme.colors.muted}
                style={[
                  styles.input,
                  {
                    minHeight: 52,
                    textAlignVertical: 'top',
                    backgroundColor: theme.colors.background,
                    borderColor: theme.colors.border,
                    color: theme.colors.text,
                  },
                ]}
              />
            </View>

            <View style={styles.rowBetween}>
              <Text style={{ color: theme.colors.text, fontSize: 14, flex: 1 }}>
                {tMobile(props.language, 'mobile.flows.silentWhenNoUpdate')}
              </Text>
              <Switch
                value={silentWhenNoUpdate}
                onValueChange={setSilentWhenNoUpdate}
                trackColor={{ false: theme.colors.quiet, true: theme.colors.action }}
              />
            </View>

            {ownerAccess ? (
              <View style={{ gap: 14 }}>
                <PermissionPolicyPicker
                  language={props.language}
                  entityKind="flow"
                  value={permissionPolicy}
                  baselinePolicy={
                    isEdit ? normalizeMobileExecutorPolicy('flow', props.flow?.permissionPolicy) : 'workspace_auto'
                  }
                  canElevate={canElevate}
                  disabled={busy}
                  onChange={setPermissionPolicy}
                />

                <View style={styles.rowBetween}>
                  <Text style={{ color: theme.colors.text, fontSize: 14, flex: 1 }}>
                    {tMobile(props.language, 'mobile.flows.allowWorkspaceWrite')}
                  </Text>
                  <Switch
                    value={allowWorkspaceWrite}
                    disabled={busy || (!(isEdit && props.flow?.allowWorkspaceWrite === true) && !canElevate)}
                    onValueChange={(next) => {
                      const baseline = isEdit && props.flow?.allowWorkspaceWrite === true;
                      if (next && !baseline) {
                        if (!canElevate) {
                          setErrorText(tMobile(props.language, 'mobile.bots.upgradeHostToElevatePrivilege'));
                          return;
                        }
                        void confirmMobileCapabilityEnable('workspaceWrite', props.language).then((ok) => {
                          if (ok) setAllowWorkspaceWrite(true);
                        });
                        return;
                      }
                      setAllowWorkspaceWrite(next);
                    }}
                    trackColor={{ false: theme.colors.quiet, true: theme.colors.action }}
                  />
                </View>

                {!canElevate &&
                ((isEdit ? normalizeMobileExecutorPolicy('flow', props.flow?.permissionPolicy) : 'workspace_auto') !==
                  'trusted' ||
                  !(isEdit && props.flow?.allowWorkspaceWrite === true)) ? (
                  <Text style={{ color: theme.colors.muted, fontSize: 11.5, lineHeight: 16 }}>
                    {tMobile(props.language, 'mobile.bots.upgradeHostToElevatePrivilege')}
                  </Text>
                ) : null}
              </View>
            ) : null}

            <Pressable
              disabled={!canSubmit}
              onPress={() => void handleSave()}
              style={[styles.primaryBtn, { backgroundColor: theme.colors.action, opacity: canSubmit ? 1 : 0.45 }]}
              testID="flowEditor.submitButton"
            >
              <Text style={{ color: theme.colors.onAction, fontSize: 14.5, fontWeight: '600' }}>
                {busy
                  ? '…'
                  : isEdit
                    ? tMobile(props.language, 'mobile.flows.saveFlow')
                    : tMobile(props.language, 'mobile.flows.createFlow')}
              </Text>
            </Pressable>

            {isEdit && props.onArchiveFlow ? (
              <Pressable
                disabled={busy}
                onPress={() => void handleArchive()}
                style={[styles.dangerBtn, { backgroundColor: theme.colors.quiet }]}
              >
                <Text style={{ color: theme.colors.text, fontSize: 14, fontWeight: '600' }}>
                  {confirmArchive
                    ? tMobile(props.language, 'mobile.flows.tapAgainToConfirmArchive')
                    : tMobile(props.language, 'mobile.flows.archiveFlow')}
                </Text>
              </Pressable>
            ) : null}

            {isEdit && props.onDeleteFlow ? (
              <Pressable
                disabled={busy}
                onPress={() => void handleDelete()}
                style={[styles.dangerBtn, { backgroundColor: theme.colors.dangerBg }]}
              >
                <Text style={{ color: theme.colors.dangerFg, fontSize: 14, fontWeight: '600' }}>
                  {confirmDelete
                    ? tMobile(props.language, 'mobile.flows.tapAgainToConfirmDeleteFlow')
                    : tMobile(props.language, 'mobile.flows.deleteFlow')}
                </Text>
              </Pressable>
            ) : null}
          </ScrollView>
        </>
      )}
    </KeyboardAwareBottomSheet>
  );
}

const styles = StyleSheet.create({
  sheetHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 18,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  errorBar: {
    paddingHorizontal: 16,
    paddingVertical: 10,
  },
  templateChip: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 14,
    paddingHorizontal: 12,
    paddingVertical: 10,
    maxWidth: 200,
    gap: 2,
  },
  input: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14,
  },
  inlineInput: {
    flex: 1,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 7,
    fontSize: 13.5,
  },
  fieldBox: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 14,
    padding: 10,
    gap: 8,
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
  miniChip: {
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: 1,
  },
  rowBetween: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  primaryBtn: {
    borderRadius: 999,
    paddingVertical: 13,
    alignItems: 'center',
    justifyContent: 'center',
  },
  dangerBtn: {
    borderRadius: 999,
    paddingVertical: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
