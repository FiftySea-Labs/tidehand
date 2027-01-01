import { useEffect, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Switch, Text, TextInput, View } from 'react-native';
import { Reicon } from '../../../components/Reicon';
import { mobileToast } from '../../../components/toast';
import { translateForMobile, type MobileLanguage } from '../../../i18n';
import type { MobileTheme } from '../../../theme/tokens';
import type { MobileProjectFrontmatterValue } from '../projectClient';

export interface MobilePropertyFieldSchema {
  key: string;
  type: 'text' | 'tags' | 'date' | 'number' | 'boolean' | 'select';
  label?: string;
  options?: string[];
}

const PROPERTY_TYPE_OPTIONS = [
  ['text', 'mobile.projects.propTypeText'],
  ['tags', 'mobile.projects.propTypeTags'],
  ['date', 'mobile.projects.propTypeDate'],
  ['number', 'mobile.projects.propTypeNumber'],
  ['boolean', 'mobile.projects.propTypeBoolean'],
] as const;

function inferFieldType(
  key: string,
  val: MobileProjectFrontmatterValue | undefined,
): MobilePropertyFieldSchema['type'] {
  const lower = key.toLowerCase();
  if (lower === 'tags' || lower === 'tag' || Array.isArray(val)) return 'tags';
  if (typeof val === 'boolean') return 'boolean';
  if (typeof val === 'number') return 'number';
  if (typeof val === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(val)) return 'date';
  return 'text';
}

export function MobileFrontmatterEditor(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  fileKey?: string;
  forceAddSeq?: number;
  frontmatter?: Record<string, MobileProjectFrontmatterValue>;
  schemaFields?: readonly MobilePropertyFieldSchema[];
  editable: boolean;
  onPatchFrontmatter: (patch: Record<string, MobileProjectFrontmatterValue | null>) => Promise<boolean | undefined>;
}) {
  const { theme, language } = props;
  const c = theme.colors;
  const t = translateForMobile(language);

  const onPatchRef = useRef(props.onPatchFrontmatter);
  onPatchRef.current = props.onPatchFrontmatter;
  const activeToastIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    const ids = activeToastIdsRef.current;
    return () => {
      for (const id of ids) mobileToast.dismiss(id);
      ids.clear();
    };
  }, []);

  // Default to calm single-line collapsed summary pill; reset draft states cleanly on file switch.
  const [collapsed, setCollapsed] = useState(true);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [addingTagFor, setAddingTagFor] = useState<string | null>(null);
  const [tagDraft, setTagDraft] = useState('');
  const [addingProp, setAddingProp] = useState(false);
  const [newKey, setNewKey] = useState('');
  const [newType, setNewType] = useState<MobilePropertyFieldSchema['type']>('text');
  const [newVal, setNewVal] = useState('');
  const [newBoolVal, setNewBoolVal] = useState(true);

  const prevFileKeyRef = useRef(props.fileKey);
  useEffect(() => {
    if (prevFileKeyRef.current === props.fileKey) return;
    prevFileKeyRef.current = props.fileKey;
    setCollapsed(true);
    setEditingKey(null);
    setAddingTagFor(null);
    setTagDraft('');
    setAddingProp(false);
    setNewKey('');
    setNewVal('');
    setNewBoolVal(true);
    setNewType('text');
  }, [props.fileKey]);

  const prevForceAddRef = useRef(props.forceAddSeq ?? 0);
  useEffect(() => {
    const seq = props.forceAddSeq ?? 0;
    if (seq > 0 && seq !== prevForceAddRef.current && props.editable) {
      prevForceAddRef.current = seq;
      setCollapsed(false);
      setAddingProp(true);
    }
  }, [props.editable, props.forceAddSeq]);

  const fm = props.frontmatter ?? {};
  const populatedKeys = Object.keys(fm);
  const [draftVal, setDraftVal] = useState('');
  const schemaMap = new Map<string, MobilePropertyFieldSchema>();
  for (const s of props.schemaFields ?? []) schemaMap.set(s.key, s);

  const rows: Array<{
    key: string;
    label: string;
    type: MobilePropertyFieldSchema['type'];
    value: MobileProjectFrontmatterValue | undefined;
    options?: string[];
  }> = [];
  const seen = new Set<string>();
  for (const [k, v] of Object.entries(fm)) {
    seen.add(k);
    const spec = schemaMap.get(k);
    rows.push({
      key: k,
      label: spec?.label ?? k,
      type: spec?.type ?? inferFieldType(k, v),
      value: v,
      options: spec?.options,
    });
  }
  if (props.editable) {
    for (const spec of props.schemaFields ?? []) {
      if (seen.has(spec.key)) continue;
      rows.push({
        key: spec.key,
        label: spec.label ?? spec.key,
        type: spec.type,
        value: undefined,
        options: spec.options,
      });
    }
  }

  // Zero visual footprint when a document has no YAML frontmatter and user did not request `+ Add property`.
  if (populatedKeys.length === 0 && !addingProp) return null;

  const summaryPreview = (() => {
    const tokens: string[] = [];
    for (const [k, v] of Object.entries(fm)) {
      if (v === undefined || v === null || v === '') continue;
      if (Array.isArray(v)) {
        const tags = v
          .slice(0, 2)
          .map((item) => `#${String(item).replace(/^#/, '')}`)
          .join(' ');
        if (tags) tokens.push(tags);
      } else if (typeof v === 'boolean') {
        tokens.push(`${k}: ${v ? '✓' : '—'}`);
      } else {
        const str = String(v).trim();
        if (str) tokens.push(str.length > 18 ? `${str.slice(0, 18)}…` : str);
      }
      if (tokens.length >= 3) break;
    }
    return tokens.join(' · ');
  })();

  const removePropertyWithUndo = (key: string, prevValue: MobileProjectFrontmatterValue | undefined) => {
    setEditingKey(null);
    void Promise.resolve(onPatchRef.current({ [key]: null })).then((ok) => {
      if (ok === false) return;
      if (prevValue !== undefined) {
        const toastId = `prop-remove:${key}`;
        activeToastIdsRef.current.add(toastId);
        mobileToast.info(t('mobile.projects.propRemovedToast', { key }), {
          id: toastId,
          duration: 5000,
          action: {
            label: t('common.action.undo'),
            accent: true,
            onPress: () => {
              activeToastIdsRef.current.delete(toastId);
              void onPatchRef.current({ [key]: prevValue });
            },
          },
        });
      }
    });
  };

  const removeTagWithUndo = (key: string, tag: string, prevList: string[]) => {
    const next = prevList.filter((x) => x !== tag);
    void Promise.resolve(onPatchRef.current({ [key]: next.length > 0 ? next : null })).then((ok) => {
      if (ok === false) return;
      const toastId = `prop-tag-remove:${key}:${tag}`;
      activeToastIdsRef.current.add(toastId);
      mobileToast.info(t('mobile.projects.propTagRemovedToast', { tag }), {
        id: toastId,
        duration: 5000,
        action: {
          label: t('common.action.undo'),
          accent: true,
          onPress: () => {
            activeToastIdsRef.current.delete(toastId);
            void onPatchRef.current({ [key]: prevList });
          },
        },
      });
    });
  };

  const commitInlineEdit = (
    key: string,
    type: MobilePropertyFieldSchema['type'],
    prevValue: MobileProjectFrontmatterValue | undefined,
  ) => {
    const raw = draftVal.trim();
    setEditingKey(null);
    if (!raw) {
      removePropertyWithUndo(key, prevValue);
      return;
    }
    const nextVal: MobileProjectFrontmatterValue =
      type === 'number' && /^-?\d+(?:\.\d+)?$/.test(raw) ? Number(raw) : raw;
    void props.onPatchFrontmatter({ [key]: nextVal });
  };

  const resetAddForm = () => {
    setAddingProp(false);
    setNewKey('');
    setNewVal('');
    setNewBoolVal(true);
    setNewType('text');
  };

  const cleanNewKey = newKey.trim().replace(/[^a-zA-Z0-9_.-]/g, '');

  const commitNewProp = () => {
    if (!cleanNewKey) return;
    let parsed: MobileProjectFrontmatterValue;
    if (newType === 'tags') {
      const items = newVal
        .split(/[,，]/)
        .map((s) => s.trim())
        .filter(Boolean);
      parsed = items.length > 0 ? items : ['tag'];
    } else if (newType === 'number') {
      parsed = Number(newVal) || 0;
    } else if (newType === 'boolean') {
      parsed = newBoolVal;
    } else if (newType === 'date') {
      parsed = newVal.trim() || new Date().toISOString().slice(0, 10);
    } else {
      parsed = newVal.trim() || '—';
    }
    resetAddForm();
    void props.onPatchFrontmatter({ [cleanNewKey]: parsed });
  };

  if (collapsed && !addingProp) {
    return (
      <Pressable
        onPress={() => setCollapsed(false)}
        hitSlop={6}
        testID="frontmatter.summaryPill"
        style={[styles.summaryPill, { backgroundColor: c.surfaceL2, borderColor: c.border }]}
      >
        <Text style={[styles.summaryCount, { color: c.textSecondary }]}>
          {t('mobile.projects.propertiesCompact', { count: populatedKeys.length })}
        </Text>
        {summaryPreview ? (
          <Text style={[styles.summaryValues, { color: c.muted }]} numberOfLines={1}>
            {`· ${summaryPreview}`}
          </Text>
        ) : null}
        <Reicon name="chevronDown" color={c.muted} size={11} boxSize={14} />
      </Pressable>
    );
  }

  return (
    <View style={[styles.rail, { borderLeftColor: c.fieldBorder }]}>
      <View style={styles.headerRow}>
        <Pressable
          onPress={() => {
            setAddingProp(false);
            setCollapsed(true);
          }}
          style={styles.toggleBtn}
          hitSlop={6}
        >
          <Reicon name="chevronDown" color={c.muted} size={12} boxSize={14} />
          <Text style={[styles.sectionLabel, { color: c.muted }]}>
            {t('mobile.projects.propertiesTitle', { count: populatedKeys.length })}
          </Text>
        </Pressable>
        {props.editable && !collapsed ? (
          <Pressable
            onPress={() => (addingProp ? resetAddForm() : setAddingProp(true))}
            hitSlop={8}
            testID="frontmatter.addToggle"
          >
            <Text style={[styles.actionText, { color: c.accent }]}>
              {addingProp ? t('mobile.projects.cancel') : `+ ${t('mobile.projects.addProperty')}`}
            </Text>
          </Pressable>
        ) : null}
      </View>

      {!collapsed ? (
        <View style={styles.list}>
          {rows.map((row) => (
            <View key={row.key} style={styles.row}>
              <Pressable
                disabled={!props.editable || row.type !== 'boolean'}
                onPress={() => {
                  if (props.editable && row.type === 'boolean') {
                    setEditingKey((cur) => (cur === row.key ? null : row.key));
                  }
                }}
              >
                <Text style={[styles.keyText, { color: c.muted }]} numberOfLines={1}>
                  {row.label}
                </Text>
              </Pressable>
              <View style={styles.valWrap}>
                {row.type === 'boolean' ? (
                  <View style={styles.boolRow}>
                    <Switch
                      value={row.value === true}
                      disabled={!props.editable}
                      onValueChange={(next) => void onPatchRef.current({ [row.key]: next })}
                    />
                    {props.editable && editingKey === row.key && row.value !== undefined ? (
                      <Pressable
                        hitSlop={8}
                        onPress={() => removePropertyWithUndo(row.key, row.value)}
                        accessibilityLabel={`Remove ${row.key}`}
                        style={[styles.inlineIconBtn, { borderColor: c.border }]}
                      >
                        <Reicon name="trash" color={c.danger} size={13} boxSize={16} />
                      </Pressable>
                    ) : null}
                  </View>
                ) : row.type === 'select' && row.options && row.options.length > 0 && props.editable ? (
                  <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chipRow}>
                    {row.options.map((opt) => {
                      const active = row.value === opt;
                      return (
                        <Pressable
                          key={opt}
                          onPress={() => void props.onPatchFrontmatter({ [row.key]: opt })}
                          style={[
                            styles.chip,
                            {
                              borderColor: active ? c.accent : c.border,
                              backgroundColor: active ? c.selected : c.surfaceL2,
                            },
                          ]}
                        >
                          <Text style={[styles.chipText, { color: active ? c.text : c.textSecondary }]}>{opt}</Text>
                        </Pressable>
                      );
                    })}
                  </ScrollView>
                ) : row.type === 'tags' ? (
                  <View style={styles.chipRow}>
                    {(Array.isArray(row.value) ? row.value : row.value ? [String(row.value)] : []).map((tag) => (
                      <View key={tag} style={[styles.chip, { borderColor: c.border, backgroundColor: c.surfaceL2 }]}>
                        <Text style={[styles.chipText, { color: c.text }]}>#{tag}</Text>
                        {props.editable ? (
                          <Pressable
                            hitSlop={6}
                            onPress={() => {
                              const cur = Array.isArray(row.value) ? row.value : row.value ? [String(row.value)] : [];
                              removeTagWithUndo(row.key, tag, cur);
                            }}
                          >
                            <Text style={[styles.removeX, { color: c.muted }]}>×</Text>
                          </Pressable>
                        ) : null}
                      </View>
                    ))}
                    {props.editable ? (
                      addingTagFor === row.key ? (
                        <View style={styles.inlineEdit}>
                          <TextInput
                            value={tagDraft}
                            onChangeText={setTagDraft}
                            placeholder={t('mobile.projects.addTagPlaceholder')}
                            placeholderTextColor={c.muted}
                            autoFocus
                            onSubmitEditing={() => {
                              const added = tagDraft.trim().replace(/^#/, '');
                              setAddingTagFor(null);
                              setTagDraft('');
                              if (!added) return;
                              const cur = Array.isArray(row.value) ? row.value : row.value ? [String(row.value)] : [];
                              if (!cur.includes(added)) {
                                void props.onPatchFrontmatter({ [row.key]: [...cur, added] });
                              }
                            }}
                            onBlur={() => setAddingTagFor(null)}
                            style={[
                              styles.input,
                              { color: c.text, borderColor: c.fieldBorder, backgroundColor: c.surfaceL2 },
                            ]}
                          />
                        </View>
                      ) : (
                        <Pressable
                          onPress={() => {
                            setAddingTagFor(row.key);
                            setTagDraft('');
                          }}
                          style={[styles.chip, { borderColor: c.border, backgroundColor: c.quiet }]}
                        >
                          <Text style={[styles.chipText, { color: c.muted }]}>+</Text>
                        </Pressable>
                      )
                    ) : null}
                  </View>
                ) : editingKey === row.key ? (
                  <View style={styles.inlineEdit}>
                    <TextInput
                      value={draftVal}
                      onChangeText={setDraftVal}
                      keyboardType={row.type === 'number' ? 'numeric' : 'default'}
                      placeholder={row.type === 'date' ? 'YYYY-MM-DD' : t('mobile.projects.propValuePlaceholder')}
                      placeholderTextColor={c.muted}
                      autoFocus
                      returnKeyType="done"
                      onSubmitEditing={() => commitInlineEdit(row.key, row.type, row.value)}
                      style={[
                        styles.input,
                        { color: c.text, borderColor: c.fieldBorder, backgroundColor: c.surfaceL2 },
                      ]}
                    />
                    <Pressable
                      onPress={() => commitInlineEdit(row.key, row.type, row.value)}
                      hitSlop={6}
                      style={[styles.inlineSavePill, { backgroundColor: c.ctaNeutral }]}
                    >
                      <Reicon name="check" color={c.onCtaNeutral} size={13} boxSize={16} />
                    </Pressable>
                    {row.value !== undefined ? (
                      <Pressable
                        onPress={() => removePropertyWithUndo(row.key, row.value)}
                        hitSlop={6}
                        accessibilityLabel={`Remove ${row.key}`}
                        style={[styles.inlineIconBtn, { borderColor: c.border }]}
                      >
                        <Reicon name="trash" color={c.danger} size={13} boxSize={16} />
                      </Pressable>
                    ) : null}
                    <Pressable
                      onPress={() => setEditingKey(null)}
                      hitSlop={6}
                      style={[styles.inlineIconBtn, { borderColor: c.border }]}
                    >
                      <Reicon name="x" color={c.muted} size={13} boxSize={16} />
                    </Pressable>
                  </View>
                ) : (
                  <Pressable
                    style={styles.valPress}
                    onPress={() => {
                      if (!props.editable) return;
                      setEditingKey(row.key);
                      setDraftVal(row.value === undefined ? '' : String(row.value));
                    }}
                  >
                    <Text style={[styles.valText, { color: row.value === undefined ? c.muted : c.text }]}>
                      {row.value === undefined ? '—' : String(row.value)}
                    </Text>
                  </Pressable>
                )}
              </View>
            </View>
          ))}

          {addingProp && props.editable ? (
            <View style={[styles.addSection, { borderTopColor: c.border }]}>
              <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chipRow}>
                {PROPERTY_TYPE_OPTIONS.map(([tp, labelKey]) => {
                  const selected = newType === tp;
                  return (
                    <Pressable
                      key={tp}
                      onPress={() => setNewType(tp)}
                      style={[
                        styles.chip,
                        {
                          borderColor: selected ? c.accent : c.border,
                          backgroundColor: selected ? c.selected : c.surfaceL2,
                        },
                      ]}
                    >
                      <Text
                        style={[
                          styles.chipText,
                          { color: selected ? c.text : c.muted, fontWeight: selected ? '600' : '400' },
                        ]}
                      >
                        {t(labelKey)}
                      </Text>
                    </Pressable>
                  );
                })}
              </ScrollView>
              <View style={styles.addInputsRow}>
                <TextInput
                  value={newKey}
                  onChangeText={setNewKey}
                  placeholder={t('mobile.projects.propKeyPlaceholder')}
                  placeholderTextColor={c.muted}
                  autoCapitalize="none"
                  autoCorrect={false}
                  style={[styles.input, { color: c.text, borderColor: c.fieldBorder, backgroundColor: c.surfaceL2 }]}
                  testID="frontmatter.newKeyInput"
                />
                {newType === 'boolean' ? (
                  <View style={styles.boolToggleGroup}>
                    {(
                      [
                        [true, 'mobile.projects.propBoolTrue'],
                        [false, 'mobile.projects.propBoolFalse'],
                      ] as const
                    ).map(([val, labelKey]) => {
                      const active = newBoolVal === val;
                      return (
                        <Pressable
                          key={String(val)}
                          onPress={() => setNewBoolVal(val)}
                          style={[
                            styles.boolPill,
                            {
                              borderColor: active ? c.accent : c.border,
                              backgroundColor: active ? c.selected : c.surfaceL2,
                            },
                          ]}
                        >
                          <Text style={[styles.chipText, { color: active ? c.text : c.muted }]}>{t(labelKey)}</Text>
                        </Pressable>
                      );
                    })}
                  </View>
                ) : (
                  <TextInput
                    value={newVal}
                    onChangeText={setNewVal}
                    keyboardType={newType === 'number' ? 'numeric' : 'default'}
                    placeholder={newType === 'date' ? 'YYYY-MM-DD' : t('mobile.projects.propValuePlaceholder')}
                    placeholderTextColor={c.muted}
                    returnKeyType="done"
                    onSubmitEditing={commitNewProp}
                    style={[styles.input, { color: c.text, borderColor: c.fieldBorder, backgroundColor: c.surfaceL2 }]}
                    testID="frontmatter.newValInput"
                  />
                )}
              </View>
              {newKey.trim().length > 0 && !cleanNewKey ? (
                <Text style={{ fontSize: 11.5, color: c.muted }}>{t('mobile.projects.propKeyAsciiHint')}</Text>
              ) : null}
              <View style={styles.addFooterRow}>
                <Pressable onPress={resetAddForm} style={[styles.footerGhostBtn, { borderColor: c.border }]}>
                  <Text style={[styles.footerBtnText, { color: c.textSecondary }]}>{t('mobile.projects.cancel')}</Text>
                </Pressable>
                <Pressable
                  disabled={!cleanNewKey}
                  onPress={commitNewProp}
                  testID="frontmatter.saveNewBtn"
                  style={[styles.footerSaveBtn, { backgroundColor: c.ctaNeutral, opacity: cleanNewKey ? 1 : 0.4 }]}
                >
                  <Text style={[styles.footerBtnText, { color: c.onCtaNeutral, fontWeight: '600' }]}>
                    {t('mobile.projects.save')}
                  </Text>
                </Pressable>
              </View>
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  summaryPill: {
    alignSelf: 'flex-start',
    maxWidth: '100%',
    minHeight: 28,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  summaryCount: {
    fontSize: 11.5,
    fontWeight: '600',
  },
  summaryValues: {
    fontSize: 11.5,
    flexShrink: 1,
  },
  rail: {
    borderLeftWidth: 1.5,
    paddingLeft: 10,
    gap: 6,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  toggleBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  sectionLabel: {
    fontSize: 11.5,
    fontWeight: '600',
  },
  actionText: {
    fontSize: 12,
    fontWeight: '600',
  },
  list: {
    gap: 4,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    minHeight: 30,
  },
  keyText: {
    fontSize: 12,
    width: 78,
    lineHeight: 18,
  },
  valWrap: {
    flex: 1,
    minWidth: 0,
    justifyContent: 'center',
  },
  valPress: {
    minHeight: 28,
    justifyContent: 'center',
  },
  valText: {
    fontSize: 13,
    lineHeight: 18,
  },
  boolRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  chipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 6,
  },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  chipText: {
    fontSize: 12,
  },
  removeX: {
    fontSize: 13,
    fontWeight: '600',
    paddingLeft: 2,
  },
  inlineEdit: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flex: 1,
  },
  inlineSavePill: {
    height: 28,
    paddingHorizontal: 10,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
  },
  inlineIconBtn: {
    width: 28,
    height: 28,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  input: {
    flex: 1,
    minWidth: 72,
    height: 32,
    paddingHorizontal: 9,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    fontSize: 13,
  },
  addSection: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 10,
    marginTop: 4,
    gap: 8,
  },
  addInputsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  boolToggleGroup: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  boolPill: {
    flex: 1,
    height: 32,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  addFooterRow: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    alignItems: 'center',
    gap: 8,
  },
  footerGhostBtn: {
    height: 30,
    paddingHorizontal: 12,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  footerSaveBtn: {
    height: 30,
    paddingHorizontal: 14,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
  },
  footerBtnText: {
    fontSize: 12.5,
  },
});
