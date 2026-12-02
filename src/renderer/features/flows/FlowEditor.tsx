import { resolveFlowAvatar, type EntityAvatarConfig } from '@tidehand/avatar-kit';
import { createSignal, For, Match, Show, Switch } from 'solid-js';
import type { AttachmentMeta, Data, ModelSelection } from '../../../shared/host';
import { createHostQuery, HostFailure, invoke, requestId } from '../../app/host';
import { RemoteLockBox } from '../../app/remote-context';
import { useI18n, usePreferences } from '../../i18n/preferences';
import { AvatarPicker } from '../../shared/avatar/AvatarPicker';
import { Action, ChoiceGroup, Field, IconButton } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { CheckField, LiveForm, SelectField, SwitchControl } from '../../ui/live';
import { ModelPicker } from '../settings/ModelPicker';
import type { McpServer } from '../settings/capability-types';
import type {
  BuiltinFlowTemplate,
  InputType,
  Flow,
  FlowInput,
  FlowInputPreset,
  FlowOutputMode,
  FlowStep,
} from './live-types';

export function decodeInput(type: InputType, value: string, multiple?: boolean): unknown {
  if (type === 'number') {
    const numeric = Number(value);
    if (!value.trim() || !Number.isFinite(numeric)) throw new HostFailure('INVALID_INPUT');
    return numeric;
  }
  if (type === 'boolean') {
    if (value !== 'true' && value !== 'false') throw new HostFailure('INVALID_INPUT');
    return value === 'true';
  }
  if (type === 'json') {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {
      // Invalid values use the same localizable error as host validation.
    }
    throw new HostFailure('INVALID_INPUT');
  }
  if ((type === 'select' || type === 'file' || type === 'image') && multiple) {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (Array.isArray(parsed)) return parsed;
    } catch {
      // Fall back to comma-separated tokens.
    }
    return value
      .split(',')
      .map((v) => v.trim())
      .filter(Boolean);
  }
  return value;
}

export function encodeInput(value: unknown): string {
  return value === undefined ? '' : typeof value === 'string' ? value : JSON.stringify(value);
}

function parseListValue(raw: string | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) return parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    // Plain single string.
  }
  return raw.trim() ? [raw.trim()] : [];
}

export function FlowInputFields(props: {
  flowId?: string;
  fields: FlowInput[];
  values: Record<string, string>;
  onChange: (key: string, value: string) => void;
}) {
  const { t } = usePreferences();
  const [attachedNames, setAttachedNames] = createSignal<Record<string, string>>({});

  async function pickFiles(field: FlowInput) {
    if (!props.flowId) return;
    const paths = field.multiple
      ? await invoke<string[]>('files.selectMultiple')
      : (() => invoke<string | undefined>('files.select', { kind: 'file' }).then((p) => (p ? [p] : [])))();
    const chosen = await paths;
    if (!chosen.length) return;
    const existing = field.multiple ? parseListValue(props.values[field.name]) : [];
    const ids = [...existing];
    for (const filePath of chosen) {
      const meta = await invoke<AttachmentMeta>('attachments.stageFromPath', {
        owner: { kind: 'flow', id: props.flowId },
        path: filePath,
      });
      if (!ids.includes(meta.id)) ids.push(meta.id);
      setAttachedNames((old) => ({ ...old, [meta.id]: meta.name }));
    }
    props.onChange(field.name, field.multiple ? JSON.stringify(ids) : (ids[0] ?? ''));
  }

  async function pickDirectory(field: FlowInput) {
    const selected = await invoke<string | undefined>('files.select', { kind: 'directory' });
    if (selected) props.onChange(field.name, selected);
  }

  return (
    <For each={props.fields}>
      {(field) => {
        const currentVal = () => props.values[field.name] ?? encodeInput(field.defaultValue);
        return (
          <Switch
            fallback={
              <Field
                label={field.name}
                required={field.required && field.defaultValue === undefined}
                type={field.type === 'number' ? 'number' : 'text'}
                multiline={field.type === 'json' || field.type === 'textarea'}
                placeholder={field.placeholder}
                value={currentVal()}
                onInput={(value) => props.onChange(field.name, value)}
              />
            }
          >
            <Match when={field.type === 'boolean'}>
              <div class="flow-switch-field">
                <span>
                  {field.name}
                  {field.required ? ' *' : ''}
                </span>
                <SwitchControl
                  label={field.name}
                  checked={currentVal() === 'true'}
                  onChange={(checked) => props.onChange(field.name, checked ? 'true' : 'false')}
                />
              </div>
            </Match>
            <Match when={field.type === 'select' && !field.multiple}>
              <SelectField
                label={field.name}
                required={field.required}
                value={currentVal()}
                items={[
                  ...(field.required ? [] : [{ value: '', label: '—' }]),
                  ...(field.options ?? []).map((opt) => ({ value: opt, label: opt })),
                ]}
                onChange={(value) => props.onChange(field.name, value)}
              />
            </Match>
            <Match when={field.type === 'select' && field.multiple}>
              <div class="flow-multi-field">
                <span class="field-label">
                  {field.name}
                  {field.required ? ' *' : ''}
                </span>
                <div class="a2ui-choices">
                  <For each={field.options ?? []}>
                    {(opt) => {
                      const selectedList = () => parseListValue(currentVal());
                      const isSelected = () => selectedList().includes(opt);
                      return (
                        <button
                          type="button"
                          class={['a2ui-choice-chip', { 'is-selected': isSelected() }]}
                          onClick={() => {
                            const next = isSelected()
                              ? selectedList().filter((v) => v !== opt)
                              : [...selectedList(), opt];
                            props.onChange(field.name, JSON.stringify(next));
                          }}
                        >
                          <Show when={isSelected()}>
                            <Icon name="check" />
                          </Show>
                          <span>{opt}</span>
                        </button>
                      );
                    }}
                  </For>
                </div>
              </div>
            </Match>
            <Match when={field.type === 'file' || field.type === 'image'}>
              <div class="flow-picker-field">
                <div class="flow-picker-head">
                  <span class="field-label">
                    {field.name}
                    {field.required ? ' *' : ''}
                  </span>
                  <Show when={props.flowId}>
                    <Action icon="attachment" onClick={() => void pickFiles(field)}>
                      {field.type === 'image' ? t('desktop.flows.chooseImage') : t('desktop.flows.chooseFile')}
                    </Action>
                  </Show>
                </div>
                <Show when={parseListValue(currentVal()).length > 0}>
                  <div class="flow-picker-chips">
                    <For each={parseListValue(currentVal())}>
                      {(attId) => (
                        <span class="attachment-chip">
                          <Icon name={field.type === 'image' ? 'eye' : 'file'} />
                          <span class="attachment-chip-name">{attachedNames()[attId] ?? attId.slice(0, 12)}</span>
                          <button
                            type="button"
                            class="mini-icon-btn"
                            title={t('common.action.remove')}
                            onClick={() => {
                              const next = parseListValue(currentVal()).filter((id) => id !== attId);
                              props.onChange(field.name, field.multiple ? JSON.stringify(next) : (next[0] ?? ''));
                            }}
                          >
                            <Icon name="close" />
                          </button>
                        </span>
                      )}
                    </For>
                  </div>
                </Show>
              </div>
            </Match>
            <Match when={field.type === 'directory'}>
              <div class="flow-picker-field">
                <div class="flow-picker-head">
                  <span class="field-label">
                    {field.name}
                    {field.required ? ' *' : ''}
                  </span>
                  <RemoteLockBox inline reason={t('desktop.flows.selectingAHostDirectoryIs')}>
                    <Action icon="folder" onClick={() => void pickDirectory(field)}>
                      {currentVal() ? t('desktop.flows.changeFolder') : t('desktop.flows.chooseFolder')}
                    </Action>
                  </RemoteLockBox>
                </div>
                <Show when={currentVal()}>
                  <div class="flow-picker-path">
                    <Icon name="folder" />
                    <span class="live-wrap">{currentVal()}</span>
                    <button
                      type="button"
                      class="mini-icon-btn"
                      title={t('desktop.flows.clear')}
                      onClick={() => props.onChange(field.name, '')}
                    >
                      <Icon name="close" />
                    </button>
                  </div>
                </Show>
              </div>
            </Match>
          </Switch>
        );
      }}
    </For>
  );
}

export function gatherInputs(fields: FlowInput[], values: Record<string, string>) {
  return Object.fromEntries(
    fields.flatMap((field) => {
      const entered = values[field.name];
      if (entered !== undefined && entered !== '')
        return [[field.name, decodeInput(field.type, entered, field.multiple)]];
      if (field.type === 'boolean' && field.defaultValue === undefined && field.required) return [[field.name, false]];
      if (field.defaultValue !== undefined) return [[field.name, field.defaultValue]];
      if (field.required) throw new HostFailure('INVALID_INPUT');
      return [];
    }),
  );
}

export function FlowEditor(props: { flow?: Flow; onSave: (flow: Flow) => void }) {
  const { t } = usePreferences();
  const { t: ti } = useI18n();
  const newStep = (): FlowStep => ({ id: requestId(), instruction: '', required: true, kind: 'instruction' });
  const newInput = () => ({
    id: requestId(),
    name: '',
    type: 'text' as InputType,
    required: true,
    value: '',
    placeholder: '',
    optionsText: '',
    multiple: false,
  });

  const [name, setName] = createSignal(props.flow?.name ?? '');
  const [goal, setGoal] = createSignal(props.flow?.goal ?? '');
  const [avatar, setAvatar] = createSignal<EntityAvatarConfig>(
    resolveFlowAvatar({
      id: props.flow?.id ?? 'new-flow',
      avatar: props.flow?.avatar,
    }),
  );
  const [steps, setSteps] = createSignal(props.flow?.steps.map((step) => ({ ...step })) ?? [newStep()]);
  const [fields, setFields] = createSignal(
    props.flow?.inputFields.map((field) => ({
      ...field,
      id: requestId(),
      value: encodeInput(field.defaultValue),
      placeholder: field.placeholder ?? '',
      optionsText: (field.options ?? []).join(', '),
      multiple: field.multiple === true,
    })) ?? [],
  );
  const [presets, setPresets] = createSignal<Array<{ id: string; name: string; values: Record<string, string> }>>(
    (props.flow?.inputPresets ?? []).map((preset) => ({
      id: preset.id,
      name: preset.name,
      values: Object.fromEntries(Object.entries(preset.values).map(([k, v]) => [k, encodeInput(v)])),
    })),
  );
  const [output, setOutput] = createSignal(props.flow?.output ?? '');
  const [outputMode, setOutputMode] = createSignal<FlowOutputMode>(props.flow?.outputMode ?? 'markdown');
  const [completion, setCompletion] = createSignal(props.flow?.completion ?? '');
  const [silentWhenNoUpdate, setSilentWhenNoUpdate] = createSignal(props.flow?.silentWhenNoUpdate ?? false);
  const [selection, setSelection] = createSignal<ModelSelection | undefined>(props.flow?.selection);

  const templates = createHostQuery<BuiltinFlowTemplate[]>('flows.templates', () => (!props.flow ? {} : undefined));
  const bots = createHostQuery<{ id: string; name: string }[]>('bots.list', () =>
    steps().some((item) => item.kind === 'object_call') ? {} : undefined,
  );
  const servers = createHostQuery<McpServer[]>('tools.list', () =>
    steps().some((item) => item.kind === 'tool') ? {} : undefined,
  );

  function applyTemplate(tpl: BuiltinFlowTemplate) {
    setName(ti(tpl.nameKey));
    setGoal(tpl.goal);
    setSteps(tpl.steps.map((step) => ({ ...step, id: requestId() })));
    setFields(
      tpl.inputFields.map((field) => ({
        ...field,
        id: requestId(),
        value: encodeInput(field.defaultValue),
        placeholder: field.placeholder ?? '',
        optionsText: (field.options ?? []).join(', '),
        multiple: field.multiple === true,
      })),
    );
    setOutput(tpl.output);
    setOutputMode(tpl.outputMode);
    setCompletion(tpl.completion);
    setSilentWhenNoUpdate(tpl.silentWhenNoUpdate === true);
  }

  function buildInputFields(): FlowInput[] {
    return fields().map(({ id: _id, value, optionsText, placeholder, multiple, ...field }) => {
      const options =
        field.type === 'select'
          ? optionsText
              .split(/[,，]/)
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined;
      return {
        ...field,
        name: field.name.trim(),
        ...(placeholder.trim() ? { placeholder: placeholder.trim() } : {}),
        ...(options ? { options } : {}),
        ...(multiple && (field.type === 'select' || field.type === 'file' || field.type === 'image')
          ? { multiple: true }
          : {}),
        defaultValue:
          value === '' || field.type === 'file' || field.type === 'image'
            ? undefined
            : decodeInput(field.type, value, multiple),
      };
    });
  }

  function buildPresets(builtFields: FlowInput[]): FlowInputPreset[] {
    const byName = new Map(builtFields.map((f) => [f.name, f]));
    return presets()
      .filter((p) => p.name.trim())
      .map((p) => {
        const parsed: Data = {};
        for (const [k, raw] of Object.entries(p.values)) {
          const def = byName.get(k);
          if (!def || raw === '' || def.type === 'file' || def.type === 'image') continue;
          parsed[k] = decodeInput(def.type, raw, def.multiple);
        }
        return { id: p.id, name: p.name.trim(), values: parsed };
      });
  }

  return (
    <LiveForm
      onSubmit={() => {
        const builtFields = buildInputFields();
        const builtPresets = buildPresets(builtFields);
        return invoke<Flow>('flows.save', {
          id: props.flow?.id,
          expectedVersion: props.flow?.version,
          name: name().trim(),
          goal: goal().trim(),
          steps: steps(),
          inputFields: builtFields,
          inputPresets: builtPresets,
          output: output().trim(),
          outputMode: outputMode(),
          completion: completion().trim(),
          silentWhenNoUpdate: silentWhenNoUpdate(),
          selection: selection(),
          avatar: avatar(),
        });
      }}
      onSuccess={(result) => props.onSave(result as Flow)}
    >
      <Show when={!props.flow && (templates.data()?.length ?? 0) > 0}>
        <div class="flow-template-strip">
          <span class="field-label">{t('desktop.flows.startFromATemplate')}</span>
          <div class="flow-template-grid">
            <For each={templates.data()}>
              {(tpl) => (
                <button type="button" class="flow-template-card" onClick={() => applyTemplate(tpl)}>
                  <strong>{ti(tpl.nameKey)}</strong>
                  <span class="muted">{ti(tpl.descriptionKey)}</span>
                </button>
              )}
            </For>
          </div>
        </div>
      </Show>

      <div class="field">
        <span>{t('common.avatar.title')}</span>
        <AvatarPicker
          entity="flow"
          entityId={props.flow?.id ?? (name().trim() || 'new-flow')}
          name={name().trim() || 'F'}
          value={avatar()}
          onChange={setAvatar}
        />
      </div>

      <Field label={t('desktop.base.name')} value={name()} onInput={setName} required />
      <Field label={t('desktop.base.goal')} value={goal()} onInput={setGoal} required multiline />
      <div class="flow-output-mode-row">
        <span class="field-label">{t('desktop.flows.outputFormat')}</span>
        <ChoiceGroup<FlowOutputMode>
          label={t('desktop.flows.outputFormat')}
          value={outputMode()}
          items={[
            { value: 'markdown', label: 'Markdown' },
            { value: 'json', label: 'JSON' },
            { value: 'table', label: t('desktop.flows.table') },
          ]}
          onChange={setOutputMode}
        />
      </div>
      <Field label={t('desktop.base.output')} required value={output()} onInput={setOutput} multiline />
      <Field label={t('desktop.flows.completionCriteria')} value={completion()} onInput={setCompletion} multiline />

      <fieldset class="live-fieldset">
        <legend>{t('desktop.base.steps')}</legend>
        <For each={steps().map((step) => step.id)}>
          {(id, index) => {
            const item = () => steps().find((step) => step.id === id)!;
            const update = (patch: Partial<ReturnType<typeof item>>) =>
              setSteps((all) => all.map((step) => (step.id === id ? { ...step, ...patch } : step)));
            return (
              <div class="live-row">
                <div class="live-step-head">
                  <strong>
                    {t('desktop.flows.step')} {index() + 1}
                  </strong>
                  <IconButton
                    icon="close"
                    label={t('desktop.flows.removeStep')}
                    disabled={steps().length <= 1}
                    onClick={() => setSteps((all) => all.filter((step) => step.id !== id))}
                  />
                </div>
                <SelectField
                  label={t('desktop.flows.stepType')}
                  value={item().kind ?? 'instruction'}
                  items={[
                    { value: 'instruction', label: t('desktop.flows.instruction') },
                    { value: 'object_call', label: t('desktop.flows.callABot') },
                    { value: 'tool', label: t('desktop.flows.useATool') },
                  ]}
                  onChange={(kind) =>
                    update({ kind: kind as FlowStep['kind'], targetBotId: undefined, toolName: undefined })
                  }
                />
                <Show when={item().kind === 'object_call'}>
                  <SelectField
                    label={t('desktop.flows.targetBot')}
                    value={item().targetBotId ?? ''}
                    items={[
                      { value: '', label: t('desktop.flows.chooseAtRunTime') },
                      ...(bots.data() ?? []).map((bot) => ({ value: bot.id, label: bot.name })),
                      ...(item().targetBotId && !(bots.data() ?? []).some((bot) => bot.id === item().targetBotId)
                        ? [{ value: item().targetBotId!, label: t('desktop.flows.unavailableBot') }]
                        : []),
                    ]}
                    onChange={(value) => update({ targetBotId: value || undefined })}
                  />
                </Show>
                <Show when={item().kind === 'tool'}>
                  <SelectField
                    label={t('desktop.flows.tool')}
                    value={item().toolName ?? ''}
                    items={[
                      { value: '', label: t('desktop.flows.chooseAtRunTime') },
                      { value: 'read_file', label: t('desktop.flows.readLocalFile') },
                      ...(servers.data() ?? [])
                        .filter((server) => server.enabled)
                        .flatMap((server) =>
                          server.tools.map((tool) => ({
                            value: tool.qualifiedName,
                            label: server.name + ' · ' + tool.name,
                          })),
                        ),
                      ...(item().toolName &&
                      item().toolName !== 'read_file' &&
                      !(servers.data() ?? []).some(
                        (server) =>
                          server.enabled && server.tools.some((tool) => tool.qualifiedName === item().toolName),
                      )
                        ? [{ value: item().toolName!, label: t('desktop.flows.unavailableTool') }]
                        : []),
                    ]}
                    onChange={(value) => update({ toolName: value || undefined })}
                  />
                </Show>
                <Field
                  label={t('desktop.base.instructions')}
                  value={item().instruction}
                  onInput={(instruction) => update({ instruction })}
                  required
                  multiline
                />
                <CheckField
                  label={t('desktop.flows.required')}
                  checked={item().required}
                  onChange={(required) => update({ required })}
                />
              </div>
            );
          }}
        </For>
        <Action icon="plus" onClick={() => setSteps((all) => [...all, newStep()])}>
          {t('desktop.flows.addStep')}
        </Action>
      </fieldset>

      <fieldset class="live-fieldset">
        <legend>{t('desktop.base.inputs')}</legend>
        <For each={fields().map((field) => field.id)}>
          {(id) => {
            const item = () => fields().find((field) => field.id === id)!;
            const update = (patch: Partial<ReturnType<typeof item>>) =>
              setFields((all) => all.map((field) => (field.id === id ? { ...field, ...patch } : field)));
            return (
              <div class="live-row">
                <div class="live-step-head">
                  <strong>{item().name || t('desktop.flows.inputField')}</strong>
                  <IconButton
                    icon="close"
                    label={t('desktop.flows.removeField')}
                    onClick={() => setFields((all) => all.filter((field) => field.id !== id))}
                  />
                </div>
                <Field
                  label={t('desktop.base.name')}
                  required
                  value={item().name}
                  onInput={(fieldName) => update({ name: fieldName })}
                />
                <SelectField
                  label={t('desktop.flows.type')}
                  value={item().type}
                  items={[
                    { value: 'text', label: t('desktop.flows.text') },
                    { value: 'textarea', label: t('desktop.flows.longText') },
                    { value: 'select', label: t('desktop.flows.choice') },
                    { value: 'number', label: t('desktop.flows.number') },
                    { value: 'boolean', label: t('desktop.flows.toggleYesNo') },
                    { value: 'json', label: t('desktop.flows.jsonValue') },
                    { value: 'file', label: t('desktop.flows.fileAttachment') },
                    { value: 'image', label: t('desktop.flows.imageAttachment') },
                    { value: 'directory', label: t('desktop.flows.localFolder') },
                  ]}
                  onChange={(type) => update({ type: type as InputType, value: '', multiple: false })}
                />
                <Show when={item().type === 'select'}>
                  <Field
                    label={t('desktop.flows.optionsCommaSeparated')}
                    required
                    value={item().optionsText}
                    onInput={(optionsText) => update({ optionsText })}
                  />
                </Show>
                <Show when={item().type === 'select' || item().type === 'file' || item().type === 'image'}>
                  <CheckField
                    label={t('desktop.flows.allowMultiple')}
                    checked={item().multiple}
                    onChange={(multiple) => update({ multiple })}
                  />
                </Show>
                <CheckField
                  label={t('common.state.required')}
                  checked={item().required}
                  onChange={(required) => update({ required })}
                />
                <Show when={item().type !== 'file' && item().type !== 'image'}>
                  <Field
                    label={t('desktop.flows.defaultValue')}
                    value={item().value}
                    onInput={(value) => update({ value })}
                  />
                </Show>
              </div>
            );
          }}
        </For>
        <Action icon="plus" onClick={() => setFields((all) => [...all, newInput()])}>
          {t('desktop.flows.addInput')}
        </Action>
      </fieldset>

      <Show when={fields().some((f) => f.name.trim() && f.type !== 'file' && f.type !== 'image')}>
        <fieldset class="live-fieldset">
          <legend>{t('desktop.flows.inputPresets')}</legend>
          <For each={presets()}>
            {(preset) => (
              <div class="live-row">
                <div class="live-step-head">
                  <strong>{preset.name || t('desktop.flows.preset')}</strong>
                  <IconButton
                    icon="close"
                    label={t('desktop.flows.removePreset')}
                    onClick={() => setPresets((all) => all.filter((p) => p.id !== preset.id))}
                  />
                </div>
                <Field
                  label={t('desktop.flows.presetName')}
                  required
                  value={preset.name}
                  onInput={(presetName) =>
                    setPresets((all) => all.map((p) => (p.id === preset.id ? { ...p, name: presetName } : p)))
                  }
                />
                <For each={fields().filter((f) => f.name.trim() && f.type !== 'file' && f.type !== 'image')}>
                  {(field) => (
                    <Field
                      label={field.name}
                      value={preset.values[field.name] ?? ''}
                      onInput={(val) =>
                        setPresets((all) =>
                          all.map((p) =>
                            p.id === preset.id ? { ...p, values: { ...p.values, [field.name]: val } } : p,
                          ),
                        )
                      }
                    />
                  )}
                </For>
              </div>
            )}
          </For>
          <Action icon="plus" onClick={() => setPresets((all) => [...all, { id: requestId(), name: '', values: {} }])}>
            {t('desktop.flows.addPreset')}
          </Action>
        </fieldset>
      </Show>

      <ModelPicker
        label={t('desktop.base.model')}
        emptyLabel={t('desktop.base.inheritDefault')}
        selection={selection()}
        onChange={setSelection}
      />
    </LiveForm>
  );
}
