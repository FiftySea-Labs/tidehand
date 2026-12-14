import { Show } from 'solid-js';
import type { Run } from '../../../../shared/host';
import { href } from '../../../app/navigation';
import { useI18n } from '../../../i18n/preferences';
import { Action, IconButton } from '../../../ui/components';
import { Icon } from '../../../ui/icons';

export interface RunDetailActionBarProps {
  run: Run;
  mode: 'standalone' | 'embedded';
  isActive: boolean;
  isFailed: boolean;
  isRemote: boolean;
  actionPending: boolean;
  copied: boolean;
  canHandoffToBot: boolean;
  canRetryDirectly: boolean;
  canSaveResultArtifact: boolean;
  moreOpen: boolean;
  onMoreMenuRef: (el: HTMLDivElement) => void;
  onToggleMore: () => void;
  onCloseMore: () => void;
  onStop: () => void;
  onCopy: () => void;
  onRetry: () => void;
  onHandoff: () => void;
  onDiagnose: () => void;
  onExportMarkdown: () => void;
  onSaveResultFile: () => void;
  onExportDiagnostics: () => void;
}

export function RunDetailActionBar(props: RunDetailActionBarProps) {
  const { t } = useI18n();

  return (
    <div class="run-head-actions">
      <Show
        when={!props.isActive}
        fallback={
          <Action
            icon="close"
            disabled={props.run.status === 'cancelling' || props.actionPending}
            onClick={props.onStop}
          >
            {props.run.status === 'cancelling' ? t('desktop.flows.stopping') : t('desktop.flows.stopRun')}
          </Action>
        }
      >
        <Show
          when={props.isFailed}
          fallback={
            <>
              <Action
                icon={props.copied ? 'check' : 'copy'}
                disabled={!props.run.text && !props.run.result}
                onClick={props.onCopy}
              >
                {props.copied ? t('common.action.copied') : t('common.action.copy')}
              </Action>
              <Show
                when={props.canHandoffToBot}
                fallback={
                  <Show when={props.canRetryDirectly}>
                    <Action icon="refresh" disabled={props.actionPending} onClick={props.onRetry}>
                      {props.actionPending ? t('desktop.operations.retrying') : t('desktop.flows.runAgain')}
                    </Action>
                  </Show>
                }
              >
                <Action primary icon="chat" onClick={props.onHandoff}>
                  {t('desktop.flows.continueInBot')}
                </Action>
              </Show>
            </>
          }
        >
          <Show when={props.canRetryDirectly}>
            <Action primary icon="refresh" disabled={props.actionPending} onClick={props.onRetry}>
              {props.actionPending ? t('desktop.operations.retrying') : t('desktop.operations.retryRun')}
            </Action>
          </Show>
          <Action icon="chat" onClick={props.onDiagnose}>
            {t('desktop.operations.diagnoseWithBot')}
          </Action>
        </Show>
      </Show>

      <div ref={props.onMoreMenuRef} class="run-more-wrap">
        <IconButton
          class="outlined"
          icon="more"
          label={t('desktop.operations.moreActions')}
          aria-expanded={props.moreOpen ? 'true' : 'false'}
          onClick={props.onToggleMore}
        />
        <Show when={props.moreOpen}>
          <div class="run-more-menu" role="menu">
            <Show when={!props.isActive && props.canRetryDirectly && !props.isFailed && props.canHandoffToBot}>
              <button
                type="button"
                role="menuitem"
                class="nav-link"
                onClick={() => {
                  props.onCloseMore();
                  props.onRetry();
                }}
              >
                <Icon name="refresh" size="sm" />
                <span>{t('desktop.flows.runAgain')}</span>
              </button>
            </Show>
            <Show when={props.isFailed && (props.run.error || props.run.errorDetail?.protocolMessage)}>
              <button
                type="button"
                role="menuitem"
                class="nav-link"
                onClick={() => {
                  props.onCloseMore();
                  props.onCopy();
                }}
              >
                <Icon name="copy" size="sm" />
                <span>{t('desktop.operations.copyErrorDetails')}</span>
              </button>
            </Show>
            <Show when={!props.isActive && (props.run.text || props.run.result)}>
              <button type="button" role="menuitem" class="nav-link" onClick={props.onExportMarkdown}>
                <Icon name="upload" size="sm" />
                <span>{t('common.action.export')} Markdown</span>
              </button>
            </Show>
            <Show when={props.canSaveResultArtifact}>
              <button type="button" role="menuitem" class="nav-link" onClick={props.onSaveResultFile}>
                <Icon name="file" size="sm" />
                <span>{t('desktop.operations.saveResultFile')}</span>
              </button>
            </Show>
            <Show when={props.mode === 'embedded'}>
              <a role="menuitem" class="nav-link" href={href(`runs/${props.run.id}`)} onClick={props.onCloseMore}>
                <Icon name="terminal" size="sm" />
                <span>{t('desktop.operations.openFullRunPage')}</span>
              </a>
            </Show>
            <Show when={!props.isRemote}>
              <div class="run-more-divider" />
              <button
                type="button"
                role="menuitem"
                class="nav-link"
                onClick={() => {
                  props.onCloseMore();
                  props.onExportDiagnostics();
                }}
              >
                <Icon name="shield" size="sm" />
                <span>{t('desktop.operations.exportDiagnostics')}</span>
              </button>
            </Show>
          </div>
        </Show>
      </div>
    </div>
  );
}
