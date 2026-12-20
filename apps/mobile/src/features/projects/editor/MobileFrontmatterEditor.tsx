import { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Switch, Text, TextInput, View } from 'react-native';
import { Reicon } from '../../../components/Reicon';
import { translateForMobile, type MobileLanguage } from '../../../i18n';
import type { MobileTheme } from '../../../theme/tokens';
import type { MobileProjectFrontmatterValue } from '../projectClient';

export interface MobilePropertyFieldSchema {
  key: string;
  type: 'text' | 'tags' | 'date' | 'number' | 'boolean' | 'select';
  label?: string;
  options?: string[];
}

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
  frontmatter?: Record<string, MobileProjectFrontmatterValue>;
  schemaFields?: readonly MobilePropertyFieldSchema[];
  editable: boolean;
  onPatchFrontmatter: (patch: Record<string, MobileProjectFrontmatterValue | null>) => Promise<void>;
}) {
  const { theme, language } = props;
  const c = theme.colors;
  const t = translateForMobile(language);

  const [collapsed, setCollapsed] = useState(false);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [draftVal, setDraftVal] = useState('');
  const [addingTagFor, setAddingTagFor] = useState<string | null>(null);
  const [tagDraft, setTagDraft] = useState('');
  const [addingProp, setAddingProp] = useState(false);
  const [newKey, setNewKey] = useState('');
  const [newType, setNewType] = useState<MobilePropertyFieldSchema['type']>('text');
  const [newVal, setNewVal] = useState('');

  const fm = props.frontmatter ?? {};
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

  if (rows.length === 0 && !props.editable) return null;

  const commitInlineEdit = (key: string, type: MobilePropertyFieldSchema['type']) => {
    const raw = draftVal.trim();
    setEditingKey(null);
    if (!raw) {
      void props.onPatchFrontmatter({ [key]: null });
      return;
    }
    const nextVal: MobileProjectFrontmatterValue =
      type === 'number' && /^-?\d+(?:\.\d+)?$/.test(raw) ? Number(raw) : raw;
    void props.onPatchFrontmatter({ [key]: nextVal });
  };

  const commitNewProp = () => {
    const cleanKey = newKey.trim().replace(/[^a-zA-Z0-9_.-]/g, '');
    if (!cleanKey) return;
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
      parsed = newVal.trim().toLowerCase() !== 'false';
    } else if (newType === 'date') {
      parsed = newVal.trim() || new Date().toISOString().slice(0, 10);
    } else {
      parsed = newVal.trim() || '—';
    }
    setAddingProp(false);
    setNewKey('');
    setNewVal('');
    void props.onPatchFrontmatter({ [cleanKey]: parsed });
  };

  return (
    <View style={[styles.rail, { borderLeftColor: c.fieldBorder }]}>
      <View style={styles.headerRow}>
        <Pressable onPress={() => setCollapsed((v) => !v)} style={styles.toggleBtn}>
          <Reicon name={collapsed ? 'chevronRight' : 'chevronDown'} color={c.muted} size={12} boxSize={14} />
          <Text style={[styles.sectionLabel, { color: c.muted }]}>
            {t('mobile.projects.propertiesTitle', { count: Object.keys(fm).length })}
          </Text>
        </Pressable>
        {props.editable && !collapsed ? (
          <Pressable onPress={() => setAddingProp((v) => !v)} hitSlop={8}>
            <Text style={[styles.actionText, { color: c.accent }]}>+ {t('mobile.projects.addProperty')}</Text>
          </Pressable>
        ) : null}
      </View>

      {!collapsed ? (
        <View style={styles.list}>
          {rows.map((row) => (
            <View key={row.key} style={styles.row}>
              <Text style={[styles.keyText, { color: c.muted }]} numberOfLines={1}>
                {row.label}
              </Text>
              <View style={styles.valWrap}>
                {row.type === 'boolean' ? (
                  <Switch
                    value={row.value === true}
                    disabled={!props.editable}
                    onValueChange={(next) => void props.onPatchFrontmatter({ [row.key]: next })}
                  />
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
                              const next = cur.filter((x) => x !== tag);
                              void props.onPatchFrontmatter({ [row.key]: next.length > 0 ? next : null });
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
                      placeholder={row.type === 'date' ? 'YYYY-MM-DD' : '—'}
                      placeholderTextColor={c.muted}
                      autoFocus
                      onSubmitEditing={() => commitInlineEdit(row.key, row.type)}
                      style={[
                        styles.input,
                        { color: c.text, borderColor: c.fieldBorder, backgroundColor: c.surfaceL2 },
                      ]}
                    />
                    <Pressable onPress={() => commitInlineEdit(row.key, row.type)} hitSlop={8}>
                      <Text style={[styles.actionText, { color: c.accent }]}>✓</Text>
                    </Pressable>
                  </View>
                ) : (
                  <Pressable
                    style={{ flex: 1 }}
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
              {props.editable && row.value !== undefined ? (
                <Pressable
                  hitSlop={8}
                  onPress={() => void props.onPatchFrontmatter({ [row.key]: null })}
                  accessibilityLabel={`Remove ${row.key}`}
                >
                  <Reicon name="closeCircle" color={c.muted} size={13} boxSize={16} />
                </Pressable>
              ) : null}
            </View>
          ))}

          {addingProp && props.editable ? (
            <View style={[styles.addBox, { borderColor: c.border, backgroundColor: c.surfaceL2 }]}>
              <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chipRow}>
                {(['text', 'tags', 'date', 'number', 'boolean'] as const).map((tp) => (
                  <Pressable
                    key={tp}
                    onPress={() => setNewType(tp)}
                    style={[
                      styles.chip,
                      {
                        borderColor: newType === tp ? c.accent : c.border,
                        backgroundColor: newType === tp ? c.selected : c.background,
                      },
                    ]}
                  >
                    <Text style={[styles.chipText, { color: newType === tp ? c.text : c.muted }]}>{tp}</Text>
                  </Pressable>
                ))}
              </ScrollView>
              <View style={styles.inlineEdit}>
                <TextInput
                  value={newKey}
                  onChangeText={setNewKey}
                  placeholder="key"
                  placeholderTextColor={c.muted}
                  style={[styles.input, { color: c.text, borderColor: c.fieldBorder, backgroundColor: c.background }]}
                />
                <TextInput
                  value={newVal}
                  onChangeText={setNewVal}
                  placeholder={newType === 'date' ? 'YYYY-MM-DD' : 'value'}
                  placeholderTextColor={c.muted}
                  style={[styles.input, { color: c.text, borderColor: c.fieldBorder, backgroundColor: c.background }]}
                />
                <Pressable onPress={commitNewProp} hitSlop={8}>
                  <Text style={[styles.actionText, { color: c.accent }]}>✓</Text>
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
    gap: 6,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    minHeight: 28,
  },
  keyText: {
    fontSize: 12,
    width: 78,
  },
  valWrap: {
    flex: 1,
    minWidth: 0,
  },
  valText: {
    fontSize: 12.5,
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
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 999,
    borderWidth: 1,
  },
  chipText: {
    fontSize: 11.5,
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
  input: {
    flex: 1,
    minWidth: 72,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 8,
    paddingVertical: 4,
    fontSize: 12.5,
  },
  addBox: {
    borderWidth: 1,
    borderRadius: 10,
    padding: 8,
    gap: 8,
  },
});
