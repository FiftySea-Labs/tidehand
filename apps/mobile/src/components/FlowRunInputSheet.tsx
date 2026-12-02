import { useEffect, useState } from 'react';
import { Platform, Pressable, ScrollView, StyleSheet, Switch, Text, TextInput, View } from 'react-native';
import * as Haptics from 'expo-haptics';
import {
  buildInitialFlowInputValues,
  prepareFlowInputPayload,
  type MobileFlowInputField,
  type MobileFlowSummary,
} from '../features/flows/flowStore';
import { readPickedFileBytes, selectDocumentFile, selectPhotoFromLibrary } from '../features/media/pickerClient';
import { formatRemoteErrorMessage } from '../features/security/aclPermissions';
import { tMobile, translateMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { KeyboardAwareBottomSheet } from './KeyboardAwareBottomSheet';
import { Reicon } from './Reicon';

function formatFieldErrorText(code: string, language: MobileLanguage): string {
  if (code === 'INVALID_NUMBER') return tMobile(language, 'mobile.flows.pleaseEnterAValidNumber');
  if (code === 'INVALID_OPTION') return tMobile(language, 'mobile.flows.pleaseSelectAValidOption');
  if (code === 'INVALID_JSON') return tMobile(language, 'mobile.flows.invalidJsonSyntax');
  if (code === 'INVALID_ATTACHMENT') return tMobile(language, 'mobile.flows.pleaseUploadAValidAttachment');
  return translateMobile(language, 'flowMissingField');
}

/**
 * On-demand bottom sheet for entering parameterized Flow inputs and presets when launching a run.
 * Keeps the Flow Detail overview clean and unobstructed until the user explicitly taps Run.
 */
export function FlowRunInputSheet(props: {
  visible: boolean;
  language: MobileLanguage;
  flow: MobileFlowSummary | null;
  stepOptions?: { fromStepId?: string; onlyStepId?: string };
  onUploadAttachment: (
    owner: { kind: 'flow'; id: string },
    file: { name: string; mimeType: string; bytes: Uint8Array },
  ) => Promise<{ id: string; name: string }>;
  onStartFlow: (
    flowId: string,
    payload: Record<string, unknown>,
    fields: readonly MobileFlowInputField[],
    options?: { fromStepId?: string; onlyStepId?: string },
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
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const flow = props.flow;
  const inputFields = flow?.inputFields ?? [];
  const inputPresets = flow?.inputPresets ?? [];

  useEffect(() => {
    if (!props.visible || !flow) return;
    setFormValues(buildInitialFlowInputValues(flow.inputFields ?? []));
    setFieldErrors({});
    setUploadedNamesByField({});
    setSubmitError(null);
  }, [props.visible, flow?.id, flow?.version]);

  async function handlePickFieldFile(field: MobileFlowInputField) {
    if (!flow || uploadingFieldName) return;
    setSubmitError(null);
    try {
      const picked = field.type === 'image' ? await selectPhotoFromLibrary() : await selectDocumentFile();
      if (!picked) return;
      setUploadingFieldName(field.name);
      const bytes = await readPickedFileBytes(picked.uri);
      const uploaded = await props.onUploadAttachment(
        { kind: 'flow', id: flow.id },
        { name: picked.name, mimeType: picked.mimeType, bytes },
      );
      if (field.multiple) {
        const nextList = [...(uploadedNamesByField[field.name] ?? []), { id: uploaded.id, name: uploaded.name }];
        setUploadedNamesByField((prev) => ({ ...prev, [field.name]: nextList }));
        setFormValues((prev) => ({ ...prev, [field.name]: nextList.map((item) => item.id) }));
      } else {
        setUploadedNamesByField((prev) => ({ ...prev, [field.name]: [{ id: uploaded.id, name: uploaded.name }] }));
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
      const runId = await props.onStartFlow(flow.id, payload, inputFields, props.stepOptions);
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

            {inputPresets.length > 0 ? (
              <View style={{ gap: 6 }}>
                <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                  {tMobile(props.language, 'mobile.flows.presets')}
                </Text>
                <View style={styles.optionRow}>
                  {inputPresets.map((preset) => (
                    <Pressable
                      key={preset.id}
                      onPress={() => {
                        setFormValues((prev) => ({ ...prev, ...preset.values }));
                        setFieldErrors({});
                      }}
                      style={[
                        styles.optionChip,
                        { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border },
                      ]}
                    >
                      <Text style={{ color: theme.colors.text, fontSize: 12.5, fontWeight: '500' }}>{preset.name}</Text>
                    </Pressable>
                  ))}
                </View>
              </View>
            ) : null}

            {inputFields.map((field) => {
              const err = fieldErrors[field.name];
              const value = formValues[field.name];
              const uploadedItems = uploadedNamesByField[field.name] ?? [];

              return (
                <View key={field.name} style={{ gap: 6 }}>
                  <View style={styles.rowBetween}>
                    <Text style={{ color: theme.colors.textSecondary, fontSize: 13, fontWeight: '500', flex: 1 }}>
                      {field.label}
                      {field.required ? ' *' : ''}
                    </Text>
                    {field.type === 'json' ? (
                      <Text style={{ color: theme.colors.muted, fontSize: 11, fontWeight: '600' }}>JSON</Text>
                    ) : null}
                  </View>

                  {field.description ? (
                    <Text style={{ color: theme.colors.muted, fontSize: 12, lineHeight: 17 }}>{field.description}</Text>
                  ) : null}

                  {field.type === 'boolean' ? (
                    <Switch
                      value={Boolean(value)}
                      onValueChange={(v) => setFormValues((prev) => ({ ...prev, [field.name]: v }))}
                      trackColor={{ false: theme.colors.quiet, true: theme.colors.action }}
                    />
                  ) : field.type === 'select' && field.options?.length ? (
                    <View style={styles.optionRow}>
                      {field.options.map((opt) => {
                        const selectedList = Array.isArray(value) ? value.map(String) : [];
                        const active = field.multiple ? selectedList.includes(opt) : value === opt;
                        return (
                          <Pressable
                            key={opt}
                            onPress={() => {
                              setFormValues((prev) => {
                                if (field.multiple) {
                                  const cur = Array.isArray(prev[field.name]) ? (prev[field.name] as string[]) : [];
                                  const next = cur.includes(opt) ? cur.filter((x) => x !== opt) : [...cur, opt];
                                  return { ...prev, [field.name]: next };
                                }
                                return { ...prev, [field.name]: opt };
                              });
                            }}
                            style={[
                              styles.optionChip,
                              {
                                backgroundColor: active ? theme.colors.selected : theme.colors.quiet,
                                borderColor: active ? theme.colors.accent : theme.colors.border,
                              },
                            ]}
                          >
                            <Text style={{ color: active ? theme.colors.accent : theme.colors.text, fontSize: 13 }}>
                              {opt}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>
                  ) : field.type === 'file' || field.type === 'image' ? (
                    <View style={{ gap: 8 }}>
                      <Pressable
                        disabled={uploadingFieldName === field.name}
                        onPress={() => void handlePickFieldFile(field)}
                        style={[
                          styles.secondaryBtn,
                          {
                            alignSelf: 'flex-start',
                            backgroundColor: theme.colors.quiet,
                            borderColor: err ? theme.colors.danger : theme.colors.border,
                          },
                        ]}
                      >
                        <Text style={{ color: theme.colors.text, fontSize: 13, fontWeight: '600' }}>
                          {uploadingFieldName === field.name
                            ? tMobile(props.language, 'mobile.flows.uploading')
                            : field.type === 'image'
                              ? tMobile(props.language, 'mobile.flows.pickImage')
                              : tMobile(props.language, 'mobile.flows.pickFile')}
                        </Text>
                      </Pressable>
                      {uploadedItems.length > 0 ? (
                        <View style={styles.optionRow}>
                          {uploadedItems.map((item) => (
                            <View
                              key={item.id}
                              style={[
                                styles.optionChip,
                                {
                                  flexDirection: 'row',
                                  alignItems: 'center',
                                  gap: 6,
                                  backgroundColor: theme.colors.selected,
                                  borderColor: theme.colors.border,
                                },
                              ]}
                            >
                              <Text style={{ color: theme.colors.text, fontSize: 12.5 }} numberOfLines={1}>
                                {item.name}
                              </Text>
                              <Pressable onPress={() => removeUploadedFieldFile(field, item.id)} hitSlop={6}>
                                <Reicon name="x" color={theme.colors.muted} size={13} boxSize={16} />
                              </Pressable>
                            </View>
                          ))}
                        </View>
                      ) : null}
                    </View>
                  ) : (
                    <TextInput
                      value={
                        value === undefined || value === null
                          ? ''
                          : typeof value === 'object'
                            ? JSON.stringify(value, null, 2)
                            : String(value)
                      }
                      onChangeText={(t) => setFormValues((prev) => ({ ...prev, [field.name]: t }))}
                      keyboardType={field.type === 'number' ? 'numeric' : 'default'}
                      multiline={field.type === 'textarea' || field.type === 'json'}
                      autoCapitalize={field.type === 'json' || field.type === 'directory' ? 'none' : 'sentences'}
                      autoCorrect={field.type !== 'json' && field.type !== 'directory'}
                      placeholder={
                        field.placeholder ??
                        (field.type === 'directory'
                          ? tMobile(props.language, 'mobile.flows.hostDirectoryPathEG')
                          : field.type === 'json'
                            ? '{ }'
                            : undefined)
                      }
                      placeholderTextColor={theme.colors.muted}
                      style={[
                        styles.inputBox,
                        {
                          backgroundColor: theme.colors.background,
                          borderColor: err ? theme.colors.danger : theme.colors.fieldBorder,
                          color: theme.colors.text,
                          minHeight: field.type === 'textarea' || field.type === 'json' ? 88 : 42,
                          fontFamily:
                            field.type === 'json' || field.type === 'directory' ? theme.typography.fontMono : undefined,
                          textAlignVertical: field.type === 'textarea' || field.type === 'json' ? 'top' : 'center',
                        },
                      ]}
                    />
                  )}

                  {err ? (
                    <Text style={{ color: theme.colors.dangerFg, fontSize: 12 }}>
                      {formatFieldErrorText(err, props.language)}
                    </Text>
                  ) : null}
                </View>
              );
            })}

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
  body: {
    padding: 18,
    gap: 14,
  },
  notice: {
    padding: 12,
    borderRadius: 12,
  },
  rowBetween: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  optionRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  optionChip: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 999,
    borderWidth: 1,
  },
  inputBox: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14,
  },
  secondaryBtn: {
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderRadius: 999,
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
