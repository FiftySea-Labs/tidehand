import { createSignal, Show } from 'solid-js';
import { createHostQuery, invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Action, Field } from '../../ui/components';
import { LiveForm } from '../../ui/live';
import type { ModelConnection } from './model-types';

type LocalDeepSeekHarnessInfo = {
  available: boolean;
  dshExecutable?: string;
  dshVersion?: string;
  nodeExecutable?: string;
  nodeVersion?: string;
  nodeVersionOk: boolean;
  minNodeVersion: string;
  detail: 'READY' | 'DSH_MISSING' | 'NODE_MISSING' | 'NODE_TOO_OLD';
  installCommand: string;
  nodeInstallCommand: string;
};

/**
 * Zero-config DeepSeek Harness (ACP) setup view.
 * Detects local Node.js (>= 24.9.0) and `dsh` CLI read-only, guides local
 * installation when prerequisites are missing, and connects over ACP v1 with
 * an isolated `DSH_HOME` and TideHand's in-process HTTP MCP bridge.
 */
export function DeepSeekHarnessConnect(props: { onClose: () => void; onConnected?: (connectionId: string) => void }) {
  const { t } = usePreferences();
  const local = createHostQuery<LocalDeepSeekHarnessInfo>('models.localDeepSeekHarness');
  const [name, setName] = createSignal('DeepSeek Harness (ACP)');
  const [apiKey, setApiKey] = createSignal('');
  const [copiedCmd, setCopiedCmd] = createSignal<string>();

  const info = () => local.data();
  const ready = () => info()?.available === true;

  function copyCommand(cmd: string) {
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      void navigator.clipboard.writeText(cmd).then(() => {
        setCopiedCmd(cmd);
        setTimeout(() => {
          if (copiedCmd() === cmd) setCopiedCmd(undefined);
        }, 1_800);
      });
    }
  }

  const nodeChip = () => {
    const data = info();
    if (!data) return null;
    if (data.nodeVersionOk && data.nodeVersion) {
      return {
        tone: 'passed',
        label: t('desktop.settingsModels.deepseekHarnessNodeReady', { version: data.nodeVersion }),
      };
    }
    if (data.nodeVersion) {
      return {
        tone: 'warn',
        label: t('desktop.settingsModels.deepseekHarnessNodeTooOld', {
          version: data.nodeVersion,
          min: data.minNodeVersion,
        }),
      };
    }
    return {
      tone: 'warn',
      label: t('desktop.settingsModels.deepseekHarnessNodeMissing', { min: data.minNodeVersion }),
    };
  };

  const dshChip = () => {
    const data = info();
    if (!data) return null;
    if (data.dshExecutable) {
      return {
        tone: 'passed',
        label: data.dshVersion
          ? t('desktop.settingsModels.deepseekHarnessCliReady', { version: data.dshVersion })
          : t('desktop.settingsModels.deepseekHarnessCliDetected'),
      };
    }
    return {
      tone: 'warn',
      label: t('desktop.settingsModels.deepseekHarnessCliMissing'),
    };
  };

  return (
    <div class="provider-connect" data-testid="deepseek-harness-connect">
      <div class="guidance-note">
        <div class="dsh-status-chips">
          <span class="status-chip warn">{t('desktop.settingsModels.deepseekHarnessPreviewNotice')}</span>
          <Show when={nodeChip()}>{(chip) => <span class={`status-chip ${chip().tone}`}>{chip().label}</span>}</Show>
          <Show when={dshChip()}>{(chip) => <span class={`status-chip ${chip().tone}`}>{chip().label}</span>}</Show>
        </div>
        <p class="muted">{t('desktop.settingsModels.deepseekHarnessStepNoticeBody')}</p>
      </div>

      <Show when={info() && !ready()}>
        <div class="dsh-prereq-guide">
          <p class="muted">{t('desktop.settingsModels.deepseekHarnessInstallGuide')}</p>
          <Show when={!info()!.nodeVersionOk}>
            <div class="dsh-command-row">
              <code>{info()!.nodeInstallCommand}</code>
              <Action
                icon={copiedCmd() === info()!.nodeInstallCommand ? 'check' : 'copy'}
                onClick={() => copyCommand(info()!.nodeInstallCommand)}
              >
                {copiedCmd() === info()!.nodeInstallCommand
                  ? t('desktop.settingsModels.commandCopied')
                  : t('desktop.settingsModels.copyCommand')}
              </Action>
            </div>
          </Show>
          <Show when={!info()!.dshExecutable}>
            <div class="dsh-command-row">
              <code>{info()!.installCommand}</code>
              <Action
                icon={copiedCmd() === info()!.installCommand ? 'check' : 'copy'}
                onClick={() => copyCommand(info()!.installCommand)}
              >
                {copiedCmd() === info()!.installCommand
                  ? t('desktop.settingsModels.commandCopied')
                  : t('desktop.settingsModels.copyCommand')}
              </Action>
            </div>
          </Show>
          <div class="actions">
            <Action icon="refresh" disabled={local.loading()} onClick={() => void local.refresh()}>
              {t('desktop.settingsModels.recheckLocalEnvironment')}
            </Action>
          </div>
        </div>
      </Show>

      <LiveForm
        disabled={!ready() || !name().trim()}
        onSubmit={() =>
          invoke<ModelConnection>('models.connectDeepSeekHarness', {
            name: name().trim(),
            ...(apiKey().trim() ? { apiKey: apiKey().trim() } : {}),
          })
        }
        onSuccess={(saved) => {
          const id = (saved as ModelConnection | undefined)?.id;
          if (id) props.onConnected?.(id);
          props.onClose();
        }}
      >
        <Field label={t('desktop.base.name')} required value={name()} onInput={setName} />
        <Field
          label={t('desktop.settingsModels.deepseekHarnessApiKeyOptional')}
          type="password"
          value={apiKey()}
          placeholder="sk-..."
          onInput={setApiKey}
        />
        <p class="muted">{t('desktop.settingsModels.deepseekHarnessApiKeyHint')}</p>
      </LiveForm>
    </div>
  );
}
