import { useEffect, useMemo, useState } from 'react';
import { Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import * as Haptics from 'expo-haptics';
import type { MobileModelCatalog } from '../features/bots/botChatStore';
import { formatResolvedModelSummary, resolveEffectiveModelSelection } from '../features/bots/modelSelection';
import {
  buildInitialFlowInputValues,
  prepareFlowInputPayload,
  type MobileFlowInputField,
  type MobileFlowSummary,
} from '../features/flows/flowStore';
import { pickAndUploadFlowInputFile } from '../features/media/pickAndUploadFlowInput';
import { formatRemoteErrorMessage } from '../features/security/aclPermissions';
import { tMobile, translateMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { InlineModelPickerContent } from './BotModals';
import { FlowInputFieldsEditor } from './FlowInputFieldsEditor';
import { KeyboardAwareBottomSheet } from './KeyboardAwareBottomSheet';
import { Reicon } from './Reicon';

/**
 * On-demand bottom sheet for entering parameterized Flow inputs, presets, and
 * optional per-run model override when launching a run. Uses an inline sub-view
 * for model selection so iOS never stacks two native `<Modal>` controllers.
 */
export function FlowRunInputSheet(props: {
  visible: boolean;
  language: MobileLanguage;
  flow: MobileFlowSummary | null;
  stepOptions?: { fromStepId?: string; onlyStepId?: string };
  canSelectModel?: boolean;
  modelCatalog?: MobileModelCatalog | null;
  onLoadModels?: () => Promise<MobileModelCatalog>;
  onUploadAttachment: (
    owner: { kind: 'flow'; id: string },
    file: { name: string; mimeType: string; bytes: Uint8Array },
  ) => Promise<{ id: string; name: string }>;
  onStartFlow: (
    flowId: string,
    payload: Record<string, unknown>,
    fields: readonly MobileFlowInputField[],
    options?: { fromStepId?: string; onlyStepId?: string; modelOverride?: Record<string, unknown> },
  ) => Promise<string | undefined>;
  onStarted: (runId: string, flowId: string) => void;
  onClose: () => void;
}) {
  const { theme } = useMobileTheme();
  const [formValues, setFormValues] = useState<Record<string, unknown>>({});
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [uploadingFieldName, setUploadingFieldName] = useState<string | null>(null);
  const [uploadedNamesByField, setUploadedNamesByField] = useState<Record<string, Array<{ id: string; name: string }>>>(
    {},
  );
  const [modelOverride, setModelOverride] = useState<Record<string, unknown> | undefined>(undefined);
  const [localCatalog, setLocalCatalog] = useState<MobileModelCatalog | null>(props.modelCatalog ?? null);
  const [subView, setSubView] = useState<'form' | 'model'>('form');
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const flow = props.flow;
  const inputFields = flow?.inputFields ?? [];
  const inputPresets = flow?.inputPresets ?? [];
  const effectiveCatalog = props.modelCatalog ?? localCatalog;

  useEffect(() => {
    if (!props.visible || !flow) return;
    setFormValues(buildInitialFlowInputValues(flow.inputFields ?? []));
    setFieldErrors({});
    setUploadedNamesByField({});
    setModelOverride(undefined);
    setSubView('form');
    setSubmitError(null);
  }, [props.visible, flow?.id, flow?.version]);

  const resolvedModelLabel = useMemo(() => {
    if (!modelOverride) return tMobile(props.language, 'mobile.flows.followFlowDefault');
    const resolved = resolveEffectiveModelSelection({
      botSelection: modelOverride,
      catalog: effectiveCatalog,
      language: props.language,
    });
    return formatResolvedModelSummary(resolved, props.language);
  }, [effectiveCatalog, modelOverride, props.language]);

  async function handleOpenModelPicker() {
    if (!effectiveCatalog && props.onLoadModels) {
      const loaded = await props.onLoadModels().catch(() => null);
      if (loaded) setLocalCatalog(loaded);
    }
    setSubView('model');
  }

  async function handlePickFieldFile(field: MobileFlowInputField) {
    if (!flow || uploadingFieldName) return;
    setSubmitError(null);
    try {
      const uploaded = await pickAndUploadFlowInputFile({
        field,
        flowId: flow.id,
        onUploadStart: () => setUploadingFieldName(field.name),
        uploadAttachment: props.onUploadAttachment,
      });
      if (!uploaded) return;
      if (field.multiple) {
        const nextList = [...(uploadedNamesByField[field.name] ?? []), uploaded];
        setUploadedNamesByField((prev) => ({ ...prev, [field.name]: nextList }));
        setFormValues((prev) => ({ ...prev, [field.name]: nextList.map((item) => item.id) }));
      } else {
        setUploadedNamesByField((prev) => ({ ...prev, [field.name]: [uploaded] }));
        setFormValues((prev) => ({ ...prev, [field.name]: uploaded.id }));
      }
      setFieldErrors((prev) => {
        if (!(field.name in prev)) return prev;
        const next = { ...prev };
        delete next[field.name];
        return next;
      });
    } catch (err) {
      setSubmitError(formatRemoteErrorMessage(err, props.language));
    } finally {
      setUploadingFieldName(null);
    }
  }

  function removeUploadedFieldFile(field: MobileFlowInputField, attachmentId: string) {
    const nextList = (uploadedNamesByField[field.name] ?? []).filter((item) => item.id !== attachmentId);
    setUploadedNamesByField((prev) => ({ ...prev, [field.name]: nextList }));
    setFormValues((prev) => ({
      ...prev,
      [field.name]: field.multiple ? nextList.map((item) => item.id) : (nextList[0]?.id ?? ''),
    }));
  }

  async function handleSubmit() {
    if (!flow || submitting) return;
    const { payload, errors } = prepareFlowInputPayload(inputFields, formValues);
    setFieldErrors(errors);
    if (Object.keys(errors).length > 0) return;

    setSubmitting(true);
    setSubmitError(null);
    try {
      if (Platform.OS === 'ios') {
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
      }
      const runId = await props.onStartFlow(flow.id, payload, inputFields, {
        ...props.stepOptions,
        ...(modelOverride ? { modelOverride } : {}),
      });
      props.onClose();
      if (runId) props.onStarted(runId, flow.id);
    } catch (err) {
      setSubmitError(formatRemoteErrorMessage(err, props.language));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <KeyboardAwareBottomSheet visible={props.visible && Boolean(flow)} onClose={props.onClose} maxHeightRatio={0.86}>
      {flow ? (
        subView === 'model' ? (
          <>
            <View style={[styles.head, { borderBottomColor: theme.colors.border }]}>
              <Pressable onPress={() => setSubView('form')} hitSlop={8} style={styles.backBtn}>
                <Reicon name="back" color={theme.colors.text} size={17} />
              </Pressable>
              <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '700', flex: 1 }} numberOfLines={1}>
                {tMobile(props.language, 'mobile.flows.runModelOverride')}
              </Text>
              <Pressable onPress={props.onClose} hitSlop={8}>
                <Reicon name="x" color={theme.colors.muted} size={18} />
              </Pressable>
            </View>
            <InlineModelPickerContent
              active={props.visible && subView === 'model'}
              language={props.language}
              catalog={effectiveCatalog}
              botSelection={modelOverride ?? flow.selection}
              hasOverride={Boolean(modelOverride)}
              overrideTagLabel={tMobile(props.language, 'mobile.bots.modelPickerStatusRunOverride')}
              excludeOptInEfforts
              allowClear={Boolean(modelOverride)}
              clearLabel={tMobile(props.language, 'mobile.flows.followFlowDefault')}
              onClear={() => {
                setModelOverride(undefined);
                setSubView('form');
              }}
              onSelect={(selection, options) => {
                setModelOverride(selection);
                if (!options?.keepOpen) setSubView('form');
              }}
            />
          </>
        ) : (
          <>
            <View style={[styles.head, { borderBottomColor: theme.colors.border }]}>
              <View style={{ flex: 1, gap: 2 }}>
                <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '700' }} numberOfLines={1}>
                  {translateMobile(props.language, 'flowRunNow')}
                </Text>
                <Text style={{ color: theme.colors.muted, fontSize: 12 }} numberOfLines={1}>
                  {flow.name}
                </Text>
              </View>
              <Pressable onPress={props.onClose} hitSlop={8}>
                <Reicon name="x" color={theme.colors.muted} size={18} />
              </Pressable>
            </View>

            <ScrollView contentContainerStyle={styles.body} keyboardShouldPersistTaps="handled">
              {submitError ? (
                <View style={[styles.notice, { backgroundColor: theme.colors.dangerBg }]}>
                  <Text style={{ color: theme.colors.dangerFg, fontSize: 12.5 }}>{submitError}</Text>
                </View>
              ) : null}

              {inputFields.length > 0 || inputPresets.length > 0 ? (
                <FlowInputFieldsEditor
                  language={props.language}
                  fields={inputFields}
                  presets={inputPresets}
                  values={formValues}
                  fieldErrors={fieldErrors}
                  uploadingFieldName={uploadingFieldName}
                  uploadedNamesByField={uploadedNamesByField}
                  onChangeValue={(name, val) => setFormValues((prev) => ({ ...prev, [name]: val }))}
                  onApplyPreset={(presetValues) => {
                    setFormValues((prev) => ({ ...prev, ...presetValues }));
                    setFieldErrors({});
                  }}
                  onPickFile={(field) => void handlePickFieldFile(field)}
                  onRemoveFile={removeUploadedFieldFile}
                />
              ) : null}

              {props.canSelectModel ? (
                <Pressable
                  testID="flowRunInput.modelOverrideRow"
                  onPress={() => void handleOpenModelPicker()}
                  style={[styles.modelRow, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}
                >
                  <View style={{ flex: 1, gap: 2 }}>
                    <Text style={{ color: theme.colors.muted, fontSize: 11.5, fontWeight: '600' }}>
                      {tMobile(props.language, 'mobile.flows.runModelOverride')}
                    </Text>
                    <Text style={{ color: theme.colors.text, fontSize: 13.5, fontWeight: '500' }} numberOfLines={1}>
                      {resolvedModelLabel}
                    </Text>
                  </View>
                  <Reicon name="chevronRight" color={theme.colors.muted} size={15} boxSize={18} />
                </Pressable>
              ) : null}

              <Pressable
                disabled={submitting || Boolean(uploadingFieldName)}
                onPress={() => void handleSubmit()}
                style={[
                  styles.primaryBtn,
                  {
                    backgroundColor: theme.colors.action,
                    opacity: submitting || uploadingFieldName ? 0.55 : 1,
                  },
                ]}
              >
                <Reicon name="play" color={theme.colors.onAction} size={14} boxSize={18} />
                <Text style={{ color: theme.colors.onAction, fontSize: 14.5, fontWeight: '600' }}>
                  {translateMobile(props.language, 'flowRunNow')}
                </Text>
              </Pressable>
            </ScrollView>
          </>
        )
      ) : null}
    </KeyboardAwareBottomSheet>
  );
}

const styles = StyleSheet.create({
  head: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 18,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 12,
  },
  backBtn: {
    paddingRight: 4,
    paddingVertical: 2,
  },
  body: {
    padding: 18,
    gap: 14,
  },
  notice: {
    padding: 12,
    borderRadius: 12,
  },
  modelRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 11,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
  },
  primaryBtn: {
    marginTop: 4,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    height: 44,
    borderRadius: 999,
  },
});
