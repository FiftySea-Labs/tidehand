import { Pressable, StyleSheet, Switch, Text, TextInput, View } from 'react-native';
import type { MobileFlowInputField, MobileFlowInputPreset } from '../features/flows/flowStore';
import { tMobile, translateMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { Reicon } from './Reicon';

function formatFieldErrorText(code: string, language: MobileLanguage): string {
  if (code === 'INVALID_NUMBER') return tMobile(language, 'mobile.flows.pleaseEnterAValidNumber');
  if (code === 'INVALID_OPTION') return tMobile(language, 'mobile.flows.pleaseSelectAValidOption');
  if (code === 'INVALID_JSON') return tMobile(language, 'mobile.flows.invalidJsonSyntax');
  if (code === 'INVALID_ATTACHMENT') return tMobile(language, 'mobile.flows.pleaseUploadAValidAttachment');
  return translateMobile(language, 'flowMissingField');
}

/**
 * Reusable Flow input field renderer shared between `FlowRunInputSheet` and
 * `ScheduleEditorModal`. When `readOnlyDirectories` is true (default in schedules),
 * host `directory` fields render read-only so remote clients never mutate host paths.
 */
export function FlowInputFieldsEditor(props: {
  language: MobileLanguage;
  fields: readonly MobileFlowInputField[];
  presets?: readonly MobileFlowInputPreset[];
  values: Record<string, unknown>;
  fieldErrors?: Record<string, string>;
  readOnlyDirectories?: boolean;
  uploadingFieldName?: string | null;
  uploadedNamesByField?: Record<string, Array<{ id: string; name: string }>>;
  onChangeValue: (name: string, value: unknown) => void;
  onApplyPreset?: (values: Record<string, unknown>) => void;
  onPickFile?: (field: MobileFlowInputField) => void;
  onRemoveFile?: (field: MobileFlowInputField, attachmentId: string) => void;
}) {
  const { theme } = useMobileTheme();
  const presets = props.presets ?? [];
  const fieldErrors = props.fieldErrors ?? {};
  const uploadedNamesByField = props.uploadedNamesByField ?? {};

  return (
    <View style={{ gap: 14 }}>
      {presets.length > 0 && props.onApplyPreset ? (
        <View style={{ gap: 6 }}>
          <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
            {tMobile(props.language, 'mobile.flows.presets')}
          </Text>
          <View style={styles.optionRow}>
            {presets.map((preset) => (
              <Pressable
                key={preset.id}
                onPress={() => {
                  const nextValues: Record<string, unknown> = {};
                  for (const [k, v] of Object.entries(preset.values ?? {})) {
                    const field = props.fields.find((f) => f.name === k);
                    if (props.readOnlyDirectories && field?.type === 'directory') continue;
                    nextValues[k] = v;
                  }
                  props.onApplyPreset?.(nextValues);
                }}
                style={[styles.optionChip, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
              >
                <Text style={{ color: theme.colors.text, fontSize: 12.5, fontWeight: '500' }}>{preset.name}</Text>
              </Pressable>
            ))}
          </View>
        </View>
      ) : null}

      {props.fields.map((field) => {
        const err = fieldErrors[field.name];
        const value = props.values[field.name];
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

            {field.type === 'directory' && props.readOnlyDirectories ? (
              <View
                style={[
                  styles.readOnlyDirBox,
                  { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border },
                ]}
              >
                <Reicon name="folder" color={theme.colors.muted} size={14} boxSize={18} />
                <Text style={{ color: theme.colors.textSecondary, fontSize: 12.5, flex: 1 }} numberOfLines={2}>
                  {value !== undefined && value !== null && String(value).trim()
                    ? `${String(value)} · ${tMobile(props.language, 'mobile.flows.scheduleDirConfiguredOnMac')}`
                    : tMobile(props.language, 'mobile.flows.scheduleDirConfigureOnMac')}
                </Text>
              </View>
            ) : field.type === 'boolean' ? (
              <Switch
                value={Boolean(value)}
                onValueChange={(v) => props.onChangeValue(field.name, v)}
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
                        if (field.multiple) {
                          const cur = Array.isArray(value) ? (value as string[]) : [];
                          const next = cur.includes(opt) ? cur.filter((x) => x !== opt) : [...cur, opt];
                          props.onChangeValue(field.name, next);
                        } else {
                          props.onChangeValue(field.name, opt);
                        }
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
            ) : (field.type === 'file' || field.type === 'image') && props.onPickFile ? (
              <View style={{ gap: 8 }}>
                <Pressable
                  disabled={props.uploadingFieldName === field.name}
                  onPress={() => props.onPickFile?.(field)}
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
                    {props.uploadingFieldName === field.name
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
                        {props.onRemoveFile ? (
                          <Pressable onPress={() => props.onRemoveFile?.(field, item.id)} hitSlop={6}>
                            <Reicon name="x" color={theme.colors.muted} size={13} boxSize={16} />
                          </Pressable>
                        ) : null}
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
                onChangeText={(t) => props.onChangeValue(field.name, t)}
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
    </View>
  );
}

const styles = StyleSheet.create({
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
  readOnlyDirBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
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
});
