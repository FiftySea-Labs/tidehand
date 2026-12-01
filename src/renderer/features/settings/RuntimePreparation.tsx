import { createSignal, onCleanup, Show } from 'solid-js';
import type { ManagedRuntime, RuntimeStatus } from '../../../shared/model-runtimes';
import { desktopBridge, HostFailure, invoke, requestId } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Action } from '../../ui/components';

export function createRuntimePreparation(kind: ManagedRuntime) {
  const [status, setStatus] = createSignal<RuntimeStatus>({ kind, phase: 'idle' });
  const [pending, setPending] = createSignal(false);
  let waiting: string | undefined;
  let disposed = false;
  let reported = false;
  const unsubscribe = desktopBridge()?.subscribe((event) => {
    if (event.runtime?.kind === kind) {
      reported = true;
      setStatus(event.runtime);
    }
  });
  void invoke<RuntimeStatus>('models.runtimeStatus', { kind })
    .then((state) => {
      if (!disposed && !reported) setStatus(state);
    })
    .catch(() => {});
  function cancel() {
    if (!waiting) return;
    const id = waiting;
    waiting = undefined;
    setPending(false);
    void invoke('models.cancelRuntime', { requestId: id }).catch(() => {});
  }
  onCleanup(() => {
    disposed = true;
    unsubscribe?.();
    cancel();
  });
  async function prepare() {
    if (disposed || waiting) throw new HostFailure('MODEL_RUNTIME_CANCELLED');
    const id = requestId();
    waiting = id;
    setPending(true);
    try {
      await invoke('models.prepareRuntime', { kind, requestId: id });
      if (disposed || waiting !== id) throw new HostFailure('MODEL_RUNTIME_CANCELLED');
    } finally {
      if (waiting === id) {
        waiting = undefined;
        setPending(false);
      }
    }
  }
  return { status, prepare, cancel, pending };
}

export function RuntimeProgress(props: { status: RuntimeStatus; onCancel?: () => void }) {
  const { tr, i18nT } = usePreferences();
  const phase = () => props.status.phase;
  const label = () => {
    const kind =
      props.status.kind === 'codex'
        ? 'Codex'
        : props.status.kind === 'antigravity'
          ? 'Antigravity'
          : props.status.kind === 'opencode'
            ? 'OpenCode'
            : 'Pi';
    switch (phase()) {
      case 'downloading':
        return i18nT('desktop.settingsGeneral.runtimeDownloading', { kind });
      case 'verifying':
        return i18nT('desktop.settingsGeneral.runtimeVerifying', { kind });
      case 'installing':
        return i18nT('desktop.settingsGeneral.runtimeInstalling', { kind });
      default:
        return i18nT('desktop.settingsGeneral.runtimePreparing', { kind });
    }
  };
  const megabytes = (bytes: number) => (bytes / 1_000_000).toFixed(1);
  return (
    <div class="runtime-progress" role="status">
      <span>{label()}</span>
      <Show when={phase() === 'downloading' && props.status.total}>
        <progress aria-label={label()} max={props.status.total} value={props.status.received ?? 0} />
        <span class="muted">
          {megabytes(props.status.received ?? 0)} / {megabytes(props.status.total!)} MB
        </span>
      </Show>
      <Show when={props.onCancel}>
        <Action onClick={() => props.onCancel?.()}>{i18nT('common.action.cancel')}</Action>
      </Show>
    </div>
  );
}
