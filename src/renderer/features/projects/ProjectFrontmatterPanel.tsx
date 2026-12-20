import { createMemo, createSignal, For, Show } from 'solid-js';
import type {
  ProjectDirectoryPropertySchema,
  ProjectFrontmatterValue,
  ProjectPropertiesSummary,
  ProjectPropertyFieldSchema,
  ProjectPropertyFieldType,
} from '../../../shared/projects';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { SelectMenu } from '../../ui/SelectMenu';

interface ResolvedPropertyRow {
  key: string;
  type: ProjectPropertyFieldType;
  value: ProjectFrontmatterValue | undefined;
  options?: string[];
  label?: string;
}

function inferRowType(key: string, val: ProjectFrontmatterValue | undefined): ProjectPropertyFieldType {
  const lower = key.toLowerCase();
  if (lower === 'tags' || lower === 'tag' || Array.isArray(val)) return 'tags';
  if (typeof val === 'boolean') return 'boolean';
  if (typeof val === 'number') return 'number';
  if (typeof val === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(val)) return 'date';
  return 'text';
}

export function ProjectFrontmatterPanel(props: {
  frontmatter?: Record<string, ProjectFrontmatterValue>;
  schema?: ProjectDirectoryPropertySchema;
  summary?: ProjectPropertiesSummary;
  canWrite: boolean;
  onPatchFrontmatter: (patch: Record<string, ProjectFrontmatterValue | null>) => Promise<void>;
  onFilterByTag?: (tag: string) => void;
}) {
  const { t } = usePreferences();
  const [collapsed, setCollapsed] = createSignal(false);
  const [addingKey, setAddingKey] = createSignal(false);
  const [newKey, setNewKey] = createSignal('');
  const [newType, setNewType] = createSignal<ProjectPropertyFieldType>('text');
  const [newVal, setNewVal] = createSignal('');
  const [tagInputFor, setTagInputFor] = createSignal<string>();
  const [tagDraft, setTagDraft] = createSignal('');
  const [busyKey, setBusyKey] = createSignal<string>();

  const rows = createMemo<ResolvedPropertyRow[]>(() => {
    const fm = props.frontmatter ?? {};
    const schemaFields = props.schema?.fields ?? [];
    const schemaByKey = new Map<string, ProjectPropertyFieldSchema>();
    for (const f of schemaFields) schemaByKey.set(f.key, f);

    const out: ResolvedPropertyRow[] = [];
    const seen = new Set<string>();

    // First include keys present in the file in their natural order.
    for (const [k, v] of Object.entries(fm)) {
      seen.add(k);
      const spec = schemaByKey.get(k);
      out.push({
        key: k,
        type: spec?.type ?? inferRowType(k, v),
        value: v,
        options: spec?.options,
        label: spec?.label,
      });
    }

    // Then include schema fields not yet populated when writable so users can fill them in one click.
    if (props.canWrite) {
      for (const spec of schemaFields) {
        if (seen.has(spec.key)) continue;
        out.push({
          key: spec.key,
          type: spec.type,
          value: undefined,
          options: spec.options,
          label: spec.label,
        });
      }
    }
    return out;
  });

  const knownTags = createMemo(() => (props.summary?.tags ?? []).map((item) => item.tag));

  async function commitPatch(key: string, value: ProjectFrontmatterValue | null) {
    setBusyKey(key);
    try {
      await props.onPatchFrontmatter({ [key]: value });
    } finally {
      setBusyKey(undefined);
    }
  }

  async function handleAddProperty(e: Event) {
    e.preventDefault();
    const k = newKey()
      .trim()
      .replace(/[^a-zA-Z0-9_.-]/g, '');
    if (!k) return;
    let parsed: ProjectFrontmatterValue;
    if (newType() === 'tags') {
      parsed = newVal()
        .split(/[,，]/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (parsed.length === 0) parsed = ['tag'];
    } else if (newType() === 'number') {
      parsed = Number(newVal()) || 0;
    } else if (newType() === 'boolean') {
      parsed = newVal().toLowerCase() !== 'false';
    } else if (newType() === 'date') {
      parsed = newVal().trim() || new Date().toISOString().slice(0, 10);
    } else {
      parsed = newVal().trim() || '—';
    }
    setAddingKey(false);
    setNewKey('');
    setNewVal('');
    await commitPatch(k, parsed);
  }

  return (
    <Show when={rows().length > 0 || props.canWrite}>
      <div class="project-properties-panel">
        <div class="project-properties-header">
          <button type="button" class="project-properties-toggle" onClick={() => setCollapsed((v) => !v)}>
            <Icon name={collapsed() ? 'next' : 'down'} size="xs" />
            <span>{t('desktop.projects.propertiesTitle', { count: Object.keys(props.frontmatter ?? {}).length })}</span>
          </button>
          <Show when={props.canWrite && !collapsed()}>
            <button
              type="button"
              class="project-ghost-btn"
              style={{ height: '24px', padding: '0 8px', 'font-size': '11.5px' }}
              onClick={() => setAddingKey((v) => !v)}
            >
              <Icon name="plus" size="xs" />
              <span>{t('desktop.projects.addProperty')}</span>
            </button>
          </Show>
        </div>

        <Show when={!collapsed()}>
          <div class="project-properties-list">
            <For each={rows()}>
              {(row) => {
                const isBusy = () => busyKey() === row.key;
                return (
                  <div class="project-property-row">
                    <span class="project-property-key" title={row.key}>
                      {row.label ?? row.key}
                    </span>
                    <div class="project-property-val">
                      <Show
                        when={row.type === 'tags'}
                        fallback={
                          <Show
                            when={row.type === 'boolean'}
                            fallback={
                              <Show
                                when={row.type === 'select' && row.options && row.options.length > 0 && props.canWrite}
                                fallback={
                                  <input
                                    type={row.type === 'date' ? 'date' : row.type === 'number' ? 'number' : 'text'}
                                    class="project-property-input"
                                    value={row.value === undefined ? '' : String(row.value)}
                                    placeholder="—"
                                    readonly={!props.canWrite}
                                    disabled={isBusy()}
                                    onBlur={(e) => {
                                      if (!props.canWrite) return;
                                      const raw = e.currentTarget.value.trim();
                                      const prev = row.value === undefined ? '' : String(row.value);
                                      if (raw === prev) return;
                                      if (!raw) {
                                        void commitPatch(row.key, null);
                                        return;
                                      }
                                      const nextVal: ProjectFrontmatterValue =
                                        row.type === 'number' && /^-?\d+(?:\.\d+)?$/.test(raw) ? Number(raw) : raw;
                                      void commitPatch(row.key, nextVal);
                                    }}
                                    onKeyDown={(e) => {
                                      if (e.key === 'Enter') e.currentTarget.blur();
                                    }}
                                  />
                                }
                              >
                                <SelectMenu
                                  value={typeof row.value === 'string' ? row.value : ''}
                                  options={[
                                    ...(row.options ?? []).map((opt) => ({ value: opt, label: opt })),
                                    ...(typeof row.value === 'string' &&
                                    row.value &&
                                    !(row.options ?? []).includes(row.value)
                                      ? [{ value: row.value, label: row.value }]
                                      : []),
                                  ]}
                                  onChange={(val) => void commitPatch(row.key, val)}
                                  variant="compact"
                                  ariaLabel={row.key}
                                />
                              </Show>
                            }
                          >
                            <label class="project-property-bool">
                              <input
                                type="checkbox"
                                checked={row.value === true}
                                disabled={!props.canWrite || isBusy()}
                                onChange={(e) => void commitPatch(row.key, e.currentTarget.checked)}
                              />
                              <span>{row.value === true ? 'true' : 'false'}</span>
                            </label>
                          </Show>
                        }
                      >
                        <div class="project-property-tags">
                          <For each={Array.isArray(row.value) ? row.value : row.value ? [String(row.value)] : []}>
                            {(tag) => (
                              <span class="project-tag-chip">
                                <button
                                  type="button"
                                  class="project-tag-chip-label"
                                  onClick={() => props.onFilterByTag?.(tag)}
                                >
                                  #{tag}
                                </button>
                                <Show when={props.canWrite}>
                                  <button
                                    type="button"
                                    class="project-tag-chip-remove"
                                    aria-label={`Remove ${tag}`}
                                    onClick={() => {
                                      const cur = Array.isArray(row.value)
                                        ? row.value
                                        : row.value
                                          ? [String(row.value)]
                                          : [];
                                      const next = cur.filter((x) => x !== tag);
                                      void commitPatch(row.key, next.length > 0 ? next : null);
                                    }}
                                  >
                                    ×
                                  </button>
                                </Show>
                              </span>
                            )}
                          </For>
                          <Show when={props.canWrite}>
                            <Show
                              when={tagInputFor() === row.key}
                              fallback={
                                <button
                                  type="button"
                                  class="project-tag-add-btn"
                                  onClick={() => {
                                    setTagInputFor(row.key);
                                    setTagDraft('');
                                  }}
                                >
                                  +
                                </button>
                              }
                            >
                              <input
                                type="text"
                                class="project-property-tag-input"
                                list={`tags-suggest-${row.key}`}
                                value={tagDraft()}
                                placeholder={t('desktop.projects.addTagPlaceholder')}
                                autofocus
                                onInput={(e) => setTagDraft(e.currentTarget.value)}
                                onKeyDown={(e) => {
                                  if (e.key === 'Escape') {
                                    setTagInputFor(undefined);
                                    return;
                                  }
                                  if (e.key === 'Enter') {
                                    e.preventDefault();
                                    const added = tagDraft().trim().replace(/^#/, '');
                                    setTagInputFor(undefined);
                                    if (!added) return;
                                    const cur = Array.isArray(row.value)
                                      ? row.value
                                      : row.value
                                        ? [String(row.value)]
                                        : [];
                                    if (cur.includes(added)) return;
                                    void commitPatch(row.key, [...cur, added]);
                                  }
                                }}
                                onBlur={() => setTagInputFor(undefined)}
                              />
                              <datalist id={`tags-suggest-${row.key}`}>
                                <For each={knownTags()}>{(tg) => <option value={tg} />}</For>
                              </datalist>
                            </Show>
                          </Show>
                        </div>
                      </Show>
                    </div>
                    <Show when={props.canWrite && row.value !== undefined}>
                      <button
                        type="button"
                        class="project-property-del"
                        title={t('desktop.projects.removeProperty')}
                        onClick={() => void commitPatch(row.key, null)}
                      >
                        <Icon name="close" size="xs" />
                      </button>
                    </Show>
                  </div>
                );
              }}
            </For>

            <Show when={addingKey() && props.canWrite}>
              <form class="project-property-add-form" onSubmit={(e) => void handleAddProperty(e)}>
                <input
                  type="text"
                  class="project-property-input is-draft"
                  placeholder={t('desktop.projects.propertyKeyPlaceholder')}
                  value={newKey()}
                  onInput={(e) => setNewKey(e.currentTarget.value)}
                  required
                />
                <SelectMenu
                  class="project-property-type-select"
                  value={newType()}
                  options={[
                    { value: 'text', label: 'Text' },
                    { value: 'tags', label: 'Tags' },
                    { value: 'date', label: 'Date' },
                    { value: 'number', label: 'Number' },
                    { value: 'boolean', label: 'Boolean' },
                  ]}
                  onChange={(v) => setNewType(v as ProjectPropertyFieldType)}
                  variant="compact"
                  ariaLabel="Property type"
                />
                <input
                  type="text"
                  class="project-property-input is-draft"
                  placeholder={t('desktop.projects.propertyValuePlaceholder')}
                  value={newVal()}
                  onInput={(e) => setNewVal(e.currentTarget.value)}
                />
                <button type="submit" class="project-neutral-cta project-property-save-btn">
                  {t('desktop.projects.saveFile')}
                </button>
              </form>
            </Show>
          </div>
        </Show>
      </div>
    </Show>
  );
}
