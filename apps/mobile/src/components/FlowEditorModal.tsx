import { type EntityAvatarConfig, resolveFlowAvatar } from '@tidehand/avatar-kit';
import { useEffect, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Switch, Text, TextInput, View } from 'react-native';
import type { FlowInputFieldType } from '@tidehand/remote-protocol';
import { useRemoteApp } from '../context/RemoteAppContext';
import type { MobileFlowTemplate } from '../features/bots/controlAndInsightsStore';
import type { MobileFlowOutputMode, MobileFlowSummary } from '../features/flows/flowStore';
import { formatRemoteErrorMessage } from '../features/security/aclPermissions';
import { tMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { AvatarPickerSheet } from './AvatarPickerSheet';
import { MobileFlowAvatar } from './EntityAvatar';
import { KeyboardAwareBottomSheet } from './KeyboardAwareBottomSheet';
import { Reicon } from './Reicon';

interface EditableStep {
  id: string;
  instruction: string;
}

interface EditableField {
  name: string;
  type: FlowInputFieldType;
  required: boolean;
  optionsText: string;
}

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
 * Create (from built-in templates or blank) / Edit / Archive Flow modal (`flows.templates`,
 * `remote.flowSave`, `remote.flowArchive`) — Owner-only with zero host-path / Shell escalation.
 */
export function FlowEditorModal(props: {
  visible: boolean;
  language: MobileLanguage;
  mode: 'create' | 'edit';
  flow?: MobileFlowSummary | null;
  onLoadTemplates: () => Promise<MobileFlowTemplate[]>;
  onSaveFlow: (input: Record<string, unknown>) => Promise<MobileFlowSummary | undefined>;
  onArchiveFlow?: (flowId: string, expectedVersion: number) => Promise<void>;
  onSaved?: (flow: MobileFlowSummary) => void;
  onArchived?: () => void;
  onClose: () => void;
}) {
  const { theme } = useMobileTheme();
  const { uploadAvatar } = useRemoteApp();
  const isEdit = props.mode === 'edit' && Boolean(props.flow);
  const [templates, setTemplates] = useState<MobileFlowTemplate[]>([]);
  const [name, setName] = useState('');
  const [goal, setGoal] = useState('');
  const [avatar, setAvatar] = useState<EntityAvatarConfig>(() => resolveFlowAvatar({ id: 'new-flow' }));
  const [avatarPickerOpen, setAvatarPickerOpen] = useState(false);
  const [outputMode, setOutputMode] = useState<MobileFlowOutputMode>('markdown');
  const [outputSpec, setOutputSpec] = useState('');
  const [completion, setCompletion] = useState('');
  const [allowWebSearch, setAllowWebSearch] = useState(false);
  const [silentWhenNoUpdate, setSilentWhenNoUpdate] = useState(false);
  const [steps, setSteps] = useState<EditableStep[]>([{ id: 'step_1', instruction: '' }]);
  const [fields, setFields] = useState<EditableField[]>([]);
  const [confirmArchive, setConfirmArchive] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  useEffect(() => {
    if (!props.visible) return;
    setErrorText(null);
    setConfirmArchive(false);
    setAvatarPickerOpen(false);
    if (isEdit && props.flow) {
      setName(props.flow.name);
      setGoal(props.flow.goal ?? '');
      setAvatar(resolveFlowAvatar(props.flow));
      setOutputMode(props.flow.outputMode ?? 'markdown');
      setOutputSpec(props.flow.output ?? '');
      setCompletion('');
      setAllowWebSearch(false);
      setSilentWhenNoUpdate(false);
      setSteps(
        props.flow.steps?.length
          ? props.flow.steps.map((s) => ({ id: s.id, instruction: s.instruction }))
          : [{ id: 'step_1', instruction: '' }],
      );
      setFields(
        (props.flow.inputFields ?? []).map((f) => ({
          name: f.name,
          type: f.type,
          required: f.required,
          optionsText: (f.options ?? []).join(', '),
        })),
      );
    } else {
      setName('');
      setGoal('');
      setAvatar(resolveFlowAvatar({ id: 'new-flow' }));
      setOutputMode('markdown');
      setOutputSpec('');
      setCompletion('');
      setAllowWebSearch(false);
      setSilentWhenNoUpdate(false);
      setSteps([{ id: 'step_1', instruction: '' }]);
      setFields([]);
      void props
        .onLoadTemplates()
        .then(setTemplates)
        .catch(() => setTemplates([]));
    }
  }, [props.visible, isEdit, props.flow]);

  function applyTemplate(tpl: MobileFlowTemplate) {
    setName(tpl.name);
    setGoal(tpl.goal);
    setOutputMode(tpl.outputMode ?? 'markdown');
    setOutputSpec(tpl.output ?? '');
    setCompletion(tpl.completion ?? '');
    setSteps(
      tpl.steps?.length
        ? tpl.steps.map((s, idx) => ({ id: s.id ?? `step_${idx + 1}`, instruction: s.instruction }))
        : [{ id: 'step_1', instruction: '' }],
    );
    setFields(
      (tpl.inputFields ?? [])
        .map((raw) => {
          const obj = raw as Record<string, unknown>;
          const opts = Array.isArray(obj.options) ? obj.options.map(String) : [];
          return {
            name: String(obj.name ?? obj.key ?? ''),
            type: (typeof obj.type === 'string' ? obj.type : 'text') as FlowInputFieldType,
            required: obj.required === true,
            optionsText: opts.join(', '),
          };
        })
        .filter((f) => f.name),
    );
  }

  function updateStep(index: number, instruction: string) {
    setSteps((prev) => prev.map((item, idx) => (idx === index ? { ...item, instruction } : item)));
  }

  function moveStep(index: number, dir: 'up' | 'down') {
    const target = dir === 'up' ? index - 1 : index + 1;
    if (target < 0 || target >= steps.length) return;
    setSteps((prev) => {
      const next = [...prev];
      const [moved] = next.splice(index, 1);
      next.splice(target, 0, moved!);
      return next;
    });
  }

  const validSteps = steps.filter((s) => s.instruction.trim().length > 0);
  const canSubmit = name.trim().length > 0 && goal.trim().length > 0 && validSteps.length > 0 && !busy;

  async function handleSave() {
    if (!canSubmit) return;
    setBusy(true);
    setErrorText(null);
    try {
      const serializedFields = fields
        .filter((f) => f.name.trim().length > 0)
        .map((f) => {
          const opts = f.optionsText
            .split(/[,，]/)
            .map((s) => s.trim())
            .filter(Boolean);
          return {
            name: f.name.trim(),
            type: f.type,
            required: f.required,
            ...(f.type === 'select' ? { options: opts.length ? opts : ['default'] } : {}),
          };
        });

      const existingById = new Map((props.flow?.steps ?? []).map((st) => [st.id, st]));
      const payload: Record<string, unknown> = {
        ...(isEdit && props.flow ? { id: props.flow.id, expectedVersion: props.flow.version } : {}),
        name: name.trim(),
        goal: goal.trim(),
        steps: validSteps.map((s, idx) => {
          const prev = existingById.get(s.id);
          return {
            ...(prev ?? {}),
            id: s.id || `step_${idx + 1}`,
            instruction: s.instruction.trim(),
            kind: prev?.kind ?? 'instruction',
            required: prev?.required ?? true,
          };
        }),
        ...(isEdit && props.flow?.edges !== undefined ? { edges: props.flow.edges } : {}),
        ...(isEdit && props.flow?.layout !== undefined ? { layout: props.flow.layout } : {}),
        ...(isEdit && props.flow?.executionMode !== undefined ? { executionMode: props.flow.executionMode } : {}),
        ...(isEdit && props.flow?.paused !== undefined ? { paused: props.flow.paused } : {}),
        inputFields: serializedFields,
        output: outputSpec.trim() || tMobile(props.language, 'mobile.flows.returnStructuredSummary'),
        completion: completion.trim() || tMobile(props.language, 'mobile.flows.completeAllStepsCleanly'),
        outputMode,
        allowWebSearch,
        silentWhenNoUpdate,
        avatar,
      };
      const saved = await props.onSaveFlow(payload);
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

  return (
    <KeyboardAwareBottomSheet visible={props.visible} onClose={props.onClose} maxHeightRatio={0.9}>
      <View style={[styles.sheetHead, { borderBottomColor: theme.colors.border }]}>
        <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '700', flex: 1 }}>
          {isEdit ? tMobile(props.language, 'mobile.flows.editFlow') : tMobile(props.language, 'mobile.flows.newFlow')}
        </Text>
        <Pressable onPress={props.onClose} hitSlop={8}>
          <Reicon name="x" color={theme.colors.muted} size={17} />
        </Pressable>
      </View>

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
              { backgroundColor: theme.colors.background, borderColor: theme.colors.border, color: theme.colors.text },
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
              {tMobile(props.language, 'mobile.flows.steps')}
            </Text>
            <Pressable
              onPress={() => setSteps((prev) => [...prev, { id: `step_${Date.now()}`, instruction: '' }])}
              hitSlop={6}
            >
              <Text style={{ color: theme.colors.accent, fontSize: 12.5, fontWeight: '600' }}>
                + {tMobile(props.language, 'mobile.flows.addStep')}
              </Text>
            </Pressable>
          </View>

          {steps.map((step, idx) => (
            <View key={step.id} style={{ gap: 6 }}>
              <View style={styles.rowBetween}>
                <Text style={{ color: theme.colors.muted, fontSize: 11.5, fontWeight: '600' }}>
                  {tMobile(props.language, 'mobile.flows.step4', { idx1: idx + 1 })}
                </Text>
                <View style={{ flexDirection: 'row', gap: 10 }}>
                  {idx > 0 ? (
                    <Pressable onPress={() => moveStep(idx, 'up')} hitSlop={6}>
                      <Text style={{ color: theme.colors.textSecondary, fontSize: 12 }}>↑</Text>
                    </Pressable>
                  ) : null}
                  {idx < steps.length - 1 ? (
                    <Pressable onPress={() => moveStep(idx, 'down')} hitSlop={6}>
                      <Text style={{ color: theme.colors.textSecondary, fontSize: 12 }}>↓</Text>
                    </Pressable>
                  ) : null}
                  {steps.length > 1 ? (
                    <Pressable onPress={() => setSteps((prev) => prev.filter((_, i) => i !== idx))} hitSlop={6}>
                      <Text style={{ color: theme.colors.dangerFg, fontSize: 12 }}>
                        {tMobile(props.language, 'mobile.flows.remove')}
                      </Text>
                    </Pressable>
                  ) : null}
                </View>
              </View>
              <TextInput
                multiline
                value={step.instruction}
                onChangeText={(t) => updateStep(idx, t)}
                placeholder={tMobile(props.language, 'mobile.flows.stepInstruction')}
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
          ))}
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
              style={[styles.fieldBox, { borderColor: theme.colors.border, backgroundColor: theme.colors.background }]}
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
                        setFields((prev) => prev.map((item, i) => (i === idx ? { ...item, type: t } : item)))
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

        <View style={styles.rowBetween}>
          <Text style={{ color: theme.colors.text, fontSize: 14, flex: 1 }}>
            {tMobile(props.language, 'mobile.bots.allowWebSearch')}
          </Text>
          <Switch
            value={allowWebSearch}
            onValueChange={setAllowWebSearch}
            trackColor={{ false: theme.colors.quiet, true: theme.colors.action }}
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
            style={[styles.dangerBtn, { backgroundColor: theme.colors.dangerBg }]}
          >
            <Text style={{ color: theme.colors.dangerFg, fontSize: 14, fontWeight: '600' }}>
              {confirmArchive
                ? tMobile(props.language, 'mobile.flows.tapAgainToConfirmArchive')
                : tMobile(props.language, 'mobile.flows.archiveFlow')}
            </Text>
          </Pressable>
        ) : null}
      </ScrollView>
      <AvatarPickerSheet
        visible={avatarPickerOpen}
        language={props.language}
        entity="flow"
        entityId={props.flow?.id ?? (name.trim() || 'new-flow')}
        name={name.trim() || 'F'}
        value={avatar}
        onUploadPhoto={uploadAvatar}
        onChange={setAvatar}
        onClose={() => setAvatarPickerOpen(false)}
      />
    </KeyboardAwareBottomSheet>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.36)',
    justifyContent: 'flex-end',
    padding: 16,
  },
  sheet: {
    borderRadius: 22,
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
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
