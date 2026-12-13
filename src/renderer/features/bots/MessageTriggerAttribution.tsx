import {
  normalizeMessageTriggerMeta,
  type MessageTriggerKind,
  type MessageTriggerMeta,
} from '@tidehand/remote-protocol';
import { createMemo, Show } from 'solid-js';
import { href } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { Icon, type IconName } from '../../ui/icons';

const TRIGGER_KIND_I18N = {
  schedule: 'common.trigger.schedule',
  schedule_trial: 'common.trigger.scheduleTrial',
  schedule_push: 'common.trigger.schedulePush',
  proactive_heartbeat: 'common.trigger.proactiveHeartbeat',
  proactive_watcher: 'common.trigger.proactiveWatcher',
  proactive_notice: 'common.trigger.proactiveNotice',
  follow_up: 'common.trigger.followUp',
  delegation_wakeup: 'common.trigger.delegationWakeup',
} as const satisfies Record<MessageTriggerKind, string>;

const TRIGGER_KIND_ICON: Readonly<Record<MessageTriggerKind, IconName>> = {
  schedule: 'clock',
  schedule_trial: 'play',
  schedule_push: 'clock',
  proactive_heartbeat: 'sparkles',
  proactive_watcher: 'folder',
  proactive_notice: 'sparkles',
  follow_up: 'refresh',
  delegation_wakeup: 'bot',
};

/**
 * Quiet inline dot-separated trigger attribution displayed inside Desktop
 * `.message-author` rows (and folded assistant cards) for automated turns.
 */
export function MessageTriggerAttribution(props: {
  trigger?: MessageTriggerMeta;
  runId?: string;
  stopPropagation?: boolean;
  omitLeadingSeparator?: boolean;
}) {
  const { t } = usePreferences();
  const safeTrigger = createMemo(() => normalizeMessageTriggerMeta(props.trigger));

  return (
    <Show when={safeTrigger()}>
      {(meta) => {
        const kindLabel = () => t(TRIGGER_KIND_I18N[meta().kind]);
        const fullLabel = () => (meta().label ? `${kindLabel()} · ${meta().label}` : kindLabel());
        const targetHref = () => {
          if (props.runId) return href(`runs/${props.runId}`);
          if (
            (meta().kind === 'schedule' || meta().kind === 'schedule_trial' || meta().kind === 'schedule_push') &&
            meta().sourceId
          ) {
            return href('schedules');
          }
          return undefined;
        };

        return (
          <>
            <Show when={!props.omitLeadingSeparator}>
              <span class="message-author-sep" aria-hidden="true">
                ·
              </span>
            </Show>
            <Show
              when={targetHref()}
              fallback={
                <span class="message-trigger-meta" data-trigger-kind={meta().kind} title={fullLabel()}>
                  <Icon name={TRIGGER_KIND_ICON[meta().kind]} size="xs" />
                  <span class="message-trigger-label">{fullLabel()}</span>
                </span>
              }
            >
              {(url) => (
                <a
                  class="message-trigger-meta is-link"
                  href={url()}
                  data-trigger-kind={meta().kind}
                  title={fullLabel()}
                  onClick={(e) => {
                    if (props.stopPropagation) e.stopPropagation();
                  }}
                >
                  <Icon name={TRIGGER_KIND_ICON[meta().kind]} size="xs" />
                  <span class="message-trigger-label">{fullLabel()}</span>
                </a>
              )}
            </Show>
          </>
        );
      }}
    </Show>
  );
}
