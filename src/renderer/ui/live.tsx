import { formatStatusLabel, type HostErrorDetails, type SupportedLocale } from '@tidehand/i18n';
import type { JSX } from '@solidjs/web';
import { createEffect, createSignal, type ParentProps, Show } from 'solid-js';
import type { Data, RunErrorDetail } from '../../shared/host';
import { createHostAction, HostFailure, invoke } from '../app/host';
import { href } from '../app/navigation';
import { useRemoteContext } from '../app/remote-context';
import { canConfigureHostModelsForHost } from '../app/remote-privilege-gates';
import { useI18n } from '../i18n/preferences';
import { Action } from './components';
import { Icon } from './icons';
import { SkeletonRows } from './motion/Skeleton';
import { SelectMenu } from './SelectMenu';
import './live.css';

const HUMAN_READABLE_SILENT_CODE_SET = new Set([
  'MODEL_NO_ELIGIBLE_CANDIDATE',
  'REMOTE_HOST_ACTION_LOCAL_ONLY',
  'REMOTE_PRIVILEGE_REQUIRED',
  'HIGH_RISK_CONFIRMATION_REQUIRED',
  'HIGH_RISK_LOCKSCREEN_FORBIDDEN',
  'ACL_FORBIDDEN',
  'QUOTA_EXCEEDED',
  'HOST_OFFLINE',
  'RPC_TIMEOUT',
  'CONVERSATION_NOT_FOUND',
  'GROUP_NOT_FOUND',
  'ATTACHMENT_NOT_FOUND',
  'BOT_NOT_FOUND',
  'FLOW_NOT_FOUND',
  'FLOW_GROUP_NAME_EXISTS',
  'FLOW_GROUP_NOT_FOUND',
  'FLOW_GROUP_LIMIT_REACHED',
  'ACTION_UNAVAILABLE',
  'ACTION_UNSUPPORTED',
  'VERSION_CONFLICT',
  'INVALID_AVATAR_FORMAT',
  'UNSUPPORTED_AVATAR_FORMAT',
  'AVATAR_TOO_LARGE',
  'WORKSPACE_NOT_BOUND',
  'MODEL_RUNTIME_PLATFORM_UNSUPPORTED',
  'RESOURCE_TOO_LARGE',
  'SKILL_MANIFEST_REQUIRED',
  'SKILL_ARCHIVE_INVALID',
  'SKILL_FILE_FORBIDDEN',
  'SKILL_DOWNLOAD_FAILED',
  'SKILL_SOURCE_INVALID',
  'SKILL_ALREADY_EXISTS',
  'SKILL_CONTENT_CHANGED',
  'SKILL_SCRIPTS_CONFIRM_REQUIRED',
  'SKILL_OVERWRITE_REQUIRED',
]);

export function isOnModelSettingsRoute(
  hash: string | undefined = typeof window !== 'undefined' ? window.location?.hash : undefined,
): boolean {
  if (typeof hash !== 'string') return false;
  const normalized = hash.replace(/^#\/?/u, '').split('?')[0] ?? '';
  return normalized === 'settings/models' || normalized.startsWith('settings/models/');
}

export function ErrorNotice(props: {
  error?: unknown;
  detail?: RunErrorDetail | Data;
  prefix?: string;
  onRetry?: () => void;
  showCode?: boolean;
}) {
  const { t, formatError } = useI18n();
  const remote = useRemoteContext();
  const errorCode = () =>
    props.error instanceof HostFailure ? props.error.code : typeof props.error === 'string' ? props.error : '';
  const errorDetails = () => (props.error instanceof HostFailure ? props.error.details : undefined);
  const formatted = () => formatError(props.error, (props.detail ?? errorDetails()) as HostErrorDetails | undefined);

  const shouldShowModelSettingsLink = () => {
    const code = errorCode();
    return (
      props.showCode !== false &&
      !props.onRetry &&
      !isOnModelSettingsRoute() &&
      canConfigureHostModelsForHost(remote.activeHost()) &&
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
    // Avoid showing cryptic bare routing, policy, or remote-mode codes when human-readable copy is rendered.
    if (props.showCode !== true && HUMAN_READABLE_SILENT_CODE_SET.has(code)) {
      return false;
    }
    const ref = rawErrRef();
    if (ref && code && ref.includes(code)) {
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
        <span class="inline-feedback-icon" aria-hidden="true">
          <Icon name="alertCircle" size="xs" />
        </span>
        <div class="inline-feedback-body">
          <span class="inline-feedback-message">
            {props.prefix ? `${props.prefix}${formatted().message}` : formatted().message}
          </span>
          <Show when={shouldShowRawCode()}>
            <code class="inline-feedback-code">
              {props.error instanceof HostFailure ? props.error.code : String(props.error)}
            </code>
          </Show>
        </div>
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

export function Loading(props: { active: boolean; variant?: 'inline' | 'rows'; rows?: number; avatar?: boolean }) {
  const { t } = useI18n();
  return (
    <Show when={props.active}>
      <Show
        when={props.variant === 'rows'}
        fallback={
          <div class="live-loading-shell" role="status">
            <span class="streaming-wave-dots" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
            <span>{t('common.state.loading')}</span>
          </div>
        }
      >
        <div class="live-loading-rows" role="status" aria-label={t('common.state.loading')}>
          <SkeletonRows count={props.rows ?? 4} avatar={props.avatar} />
          <span class="sr-only">{t('common.state.loading')}</span>
        </div>
      </Show>
    </Show>
  );
}

export function LiveForm(
  props: ParentProps<{
    onSubmit: () => Promise<unknown>;
    onSuccess?: (result: unknown) => void;
    label?: string;
    disabled?: boolean;
    hideSubmit?: boolean;
    footerStart?: JSX.Element;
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
        if (props.hideSubmit) return;
        void action.execute(props.onSubmit, props.onSuccess);
      }}
    >
      {props.children}
      <ErrorNotice error={action.error()} />
      <Show when={!props.hideSubmit}>
        <footer
          style={
            props.footerStart
              ? { 'justify-content': 'space-between', 'align-items': 'center', gap: '8px', 'flex-wrap': 'wrap' }
              : undefined
          }
        >
          <Show when={props.footerStart}>{(slot) => <div class="live-form-footer-start">{slot()}</div>}</Show>
          <button
            type="submit"
            class={['action primary', { 'is-pending': action.pending() }]}
            disabled={props.disabled || action.pending()}
          >
            <span class="action-label-slot">{props.label ?? t('common.action.save')}</span>
            <Show when={action.pending()}>
              <span class="action-pending-dots" aria-hidden="true">
                <i />
                <i />
                <i />
              </span>
              <span class="sr-only">{t('errors.ui.working')}</span>
            </Show>
          </button>
        </footer>
      </Show>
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
  suppressInlineError?: boolean;
  onError?: (error: unknown) => void;
  onSuccess?: (result: unknown) => void;
}) {
  const command = createHostAction();
  const [confirming, setConfirming] = createSignal(false);
  const { t } = useI18n();
  createEffect(
    () => command.error(),
    (err) => {
      props.onError?.(err);
    },
  );
  const submit = () => {
    setConfirming(false);
    props.onError?.(undefined);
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
      <Show when={!props.suppressInlineError}>
        <ErrorNotice error={command.error()} showCode={props.showCode} />
      </Show>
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
  disabled?: boolean;
}) {
  return (
    <div class="field">
      <span>{props.label}</span>
      <SelectMenu
        value={props.value}
        options={props.items}
        onChange={props.onChange}
        ariaLabel={props.label}
        disabled={props.disabled}
        variant="field"
      />
    </div>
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
  size?: 'default' | 'sm';
  onChange: (checked: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      class={['switch-control', props.size === 'sm' ? 'switch-control--sm' : undefined]}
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
  descriptionAction?: JSX.Element;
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
        <Show when={props.descriptionAction}>
          <div style={{ 'margin-top': '4px' }}>{props.descriptionAction}</div>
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

const shortTimeFormatterCache = new Map<string, Intl.DateTimeFormat>();

function getShortTimeFormatter(locale: string, timeZone?: string): Intl.DateTimeFormat {
  const key = `${locale}\u0000${timeZone ?? ''}`;
  let formatter = shortTimeFormatterCache.get(key);
  if (!formatter) {
    if (shortTimeFormatterCache.size >= 32) {
      const oldest = shortTimeFormatterCache.keys().next();
      if (!oldest.done) shortTimeFormatterCache.delete(oldest.value);
    }
    formatter = new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone });
    shortTimeFormatterCache.set(key, formatter);
  }
  return formatter;
}

export function timestamp(value: number | undefined, locale: string, timeZone?: string) {
  return typeof value === 'number' && Number.isFinite(value)
    ? getDateTimeFormatter(locale, timeZone).format(value)
    : '—';
}

export function shortTime(value: number | undefined, locale: string, timeZone?: string) {
  return typeof value === 'number' && Number.isFinite(value)
    ? getShortTimeFormatter(locale, timeZone).format(value)
    : '—';
}

export function statusLabel(value: string, locale: SupportedLocale) {
  return formatStatusLabel(value, locale);
}

export function Status(props: { value: string }) {
  const { formatStatus } = useI18n();
  return <span class="live-status">{formatStatus(props.value)}</span>;
}
