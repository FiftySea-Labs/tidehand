import { formatStatusLabel, type HostErrorDetails, type SupportedLocale } from '@tidehand/i18n';
import { createSignal, For, type ParentProps, Show } from 'solid-js';
import type { Data, RunErrorDetail } from '../../shared/host';
import { createHostAction, HostFailure, invoke } from '../app/host';
import { href } from '../app/navigation';
import { useI18n } from '../i18n/preferences';
import { Action } from './components';
import './live.css';

export function ErrorNotice(props: {
  error?: unknown;
  detail?: RunErrorDetail | Data;
  onRetry?: () => void;
  showCode?: boolean;
}) {
  const { t, formatError } = useI18n();
  const errorCode = () =>
    props.error instanceof HostFailure ? props.error.code : typeof props.error === 'string' ? props.error : '';
  const errorDetails = () => (props.error instanceof HostFailure ? props.error.details : undefined);
  const formatted = () => formatError(props.error, (props.detail ?? errorDetails()) as HostErrorDetails | undefined);

  const shouldShowModelSettingsLink = () => {
    const code = errorCode();
    return (
      props.showCode !== false &&
      !props.onRetry &&
      ((code.startsWith('MODEL_RUNTIME_') && code !== 'MODEL_RUNTIME_CANCELLED') ||
        code === 'MODEL_NO_ELIGIBLE_CANDIDATE' ||
        code === 'MODEL_SELECTION_REQUIRED' ||
        code === 'MODEL_TOOLS_UNVERIFIED' ||
        code === 'MODEL_AUTH_REQUIRED' ||
        code === 'MODEL_AUTH_FAILED' ||
        code === 'MODEL_CONNECTION_DISABLED' ||
        code === 'MODEL_DISABLED')
    );
  };
  const shouldShowRawCode = () => {
    if (props.showCode === false) return false;
    const code = errorCode();
    // Avoid showing cryptic bare routing or remote-mode codes when human-readable copy is rendered.
    if (
      code === 'MODEL_NO_ELIGIBLE_CANDIDATE' ||
      code === 'REMOTE_HOST_ACTION_LOCAL_ONLY' ||
      code === 'REMOTE_PRIVILEGE_REQUIRED'
    ) {
      return false;
    }
    return props.error instanceof HostFailure || typeof props.error === 'string';
  };
  const rawErrRef = () => {
    const fromDetail = typeof props.detail?.errRef === 'string' ? props.detail.errRef : undefined;
    const fromHost = typeof errorDetails()?.errRef === 'string' ? (errorDetails()!.errRef as string) : undefined;
    return fromDetail ?? fromHost;
  };
  const [copiedRef, setCopiedRef] = createSignal(false);
  function copyRef() {
    const ref = rawErrRef() ?? errorCode();
    if (!ref) return;
    try {
      void navigator.clipboard?.writeText(ref);
      setCopiedRef(true);
      setTimeout(() => setCopiedRef(false), 1_500);
    } catch {
      /* ignore */
    }
  }
  const shouldShowDiagnosticsLink = () => {
    const code = errorCode();
    return (
      props.showCode !== false &&
      (code === 'APPLICATION_ERROR' ||
        code === 'MODEL_PROTOCOL_ERROR' ||
        code === 'MODEL_PROTOCOL_TIMEOUT' ||
        code === 'MCP_PROTOCOL_ERROR' ||
        code === 'MCP_START_FAILED' ||
        code === 'EXECUTION_FAILED' ||
        Boolean(rawErrRef()))
    );
  };
  return (
    <Show when={props.error}>
      <div class="inline-feedback" role="alert">
        <span>
          {formatted().message}{' '}
          <Show when={shouldShowRawCode()}>
            <small>{props.error instanceof HostFailure ? props.error.code : String(props.error)}</small>
          </Show>
        </span>
        <Show when={rawErrRef()}>
          {(ref) => (
            <button type="button" class="diag-ref-pill" onClick={copyRef} title={t('errors.ui.copyRef')}>
              {copiedRef() ? t('common.action.copied') : ref()}
            </button>
          )}
        </Show>
        <Show
          when={
            props.onRetry &&
            errorCode() !== 'REMOTE_HOST_ACTION_LOCAL_ONLY' &&
            errorCode() !== 'REMOTE_PRIVILEGE_REQUIRED'
          }
        >
          <Action onClick={props.onRetry}>{t('common.action.retry')}</Action>
        </Show>
        <Show when={shouldShowModelSettingsLink()}>
          <a class="text-link" href={href('settings/models')}>
            {t('presets.settingsPlace.models.title')}
          </a>
        </Show>
        <Show when={shouldShowDiagnosticsLink()}>
          <a class="text-link" href={href('settings/diagnostics')}>
            {t('errors.ui.diagnostics')}
          </a>
        </Show>
      </div>
    </Show>
  );
}

export function Loading(props: { active: boolean }) {
  const { t } = useI18n();
  return (
    <Show when={props.active}>
      <p class="muted live-loading" role="status">
        {t('common.state.loading')}
      </p>
    </Show>
  );
}

export function LiveForm(
  props: ParentProps<{
    onSubmit: () => Promise<unknown>;
    onSuccess?: (result: unknown) => void;
    label?: string;
    disabled?: boolean;
  }>,
) {
  const { t } = useI18n();
  const action = createHostAction();
  return (
    <form
      class="live-form"
      aria-busy={action.pending() ? 'true' : 'false'}
      onSubmit={(event) => {
        event.preventDefault();
        void action.execute(props.onSubmit, props.onSuccess);
      }}
    >
      {props.children}
      <footer>
        <ErrorNotice error={action.error()} />
        <button type="submit" class="action primary" disabled={props.disabled || action.pending()}>
          {action.pending() ? t('errors.ui.working') : (props.label ?? t('common.action.save'))}
        </button>
      </footer>
    </form>
  );
}

export function CommandButton(props: {
  action: string;
  input: () => Record<string, unknown>;
  label: string;
  disabled?: boolean;
  primary?: boolean;
  confirm?: string;
  showCode?: boolean;
  onSuccess?: (result: unknown) => void;
}) {
  const command = createHostAction();
  const [confirming, setConfirming] = createSignal(false);
  const { t } = useI18n();
  const submit = () => {
    setConfirming(false);
    void command.execute(() => invoke(props.action, props.input()), props.onSuccess);
  };
  return (
    <div class="command">
      <Show
        when={!confirming()}
        fallback={
          <div class="actions">
            <span>{props.confirm}</span>
            <Action onClick={() => setConfirming(false)}>{t('common.action.cancel')}</Action>
            <Action primary onClick={submit}>
              {t('common.action.confirm')}
            </Action>
          </div>
        }
      >
        <Action
          disabled={props.disabled || command.pending()}
          primary={props.primary}
          onClick={() => (props.confirm ? setConfirming(true) : submit())}
        >
          {command.pending() ? t('errors.ui.working') : props.label}
        </Action>
      </Show>
      <ErrorNotice error={command.error()} showCode={props.showCode} />
    </div>
  );
}

export type SelectOption = { value: string; label: string; disabled?: boolean };
export function SelectField(props: {
  label: string;
  value: string;
  items: readonly SelectOption[];
  onChange: (value: string) => void;
  required?: boolean;
}) {
  return (
    <label class="field">
      <span>{props.label}</span>
      <select
        required={props.required}
        value={props.value}
        onChange={(event) => props.onChange(event.currentTarget.value)}
      >
        <For each={props.items}>
          {(item) => (
            <option value={item.value} disabled={item.disabled} selected={item.value === props.value}>
              {item.label}
            </option>
          )}
        </For>
      </select>
    </label>
  );
}

export function CheckField(props: {
  label: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label class="check-field">
      <input
        type="checkbox"
        checked={props.checked}
        disabled={props.disabled}
        onChange={(event) => props.onChange(event.currentTarget.checked)}
      />
      {props.label}
    </label>
  );
}

export function SwitchControl(props: {
  label: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      class="switch-control"
      aria-label={props.label}
      aria-checked={props.checked ? 'true' : 'false'}
      disabled={props.disabled}
      onClick={(event) => {
        event.stopPropagation();
        props.onChange(!props.checked);
      }}
    />
  );
}

export function SwitchField(props: {
  label: string;
  description?: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <div class="switch-row">
      <div class="switch-copy">
        <span>{props.label}</span>
        <Show when={props.description}>
          <small class="muted">{props.description}</small>
        </Show>
      </div>
      <SwitchControl label={props.label} checked={props.checked} disabled={props.disabled} onChange={props.onChange} />
    </div>
  );
}

const dateTimeFormatterCache = new Map<string, Intl.DateTimeFormat>();

function getDateTimeFormatter(locale: string, timeZone?: string): Intl.DateTimeFormat {
  const key = `${locale}\u0000${timeZone ?? ''}`;
  let formatter = dateTimeFormatterCache.get(key);
  if (!formatter) {
    if (dateTimeFormatterCache.size >= 32) {
      const oldest = dateTimeFormatterCache.keys().next();
      if (!oldest.done) dateTimeFormatterCache.delete(oldest.value);
    }
    formatter = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short', timeZone });
    dateTimeFormatterCache.set(key, formatter);
  }
  return formatter;
}

export function timestamp(value: number | undefined, locale: string, timeZone?: string) {
  return typeof value === 'number' && Number.isFinite(value)
    ? getDateTimeFormatter(locale, timeZone).format(value)
    : '—';
}

export function statusLabel(value: string, locale: SupportedLocale) {
  return formatStatusLabel(value, locale);
}

export function Status(props: { value: string }) {
  const { formatStatus } = useI18n();
  return <span class="live-status">{formatStatus(props.value)}</span>;
}
