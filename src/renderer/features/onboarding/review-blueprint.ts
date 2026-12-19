import type { FirstTaskModel, OnboardingBlueprint, OnboardingCommitResult } from '../../../shared/onboarding';
import { invoke } from '../../app/host';
import type { usePreferences } from '../../i18n/preferences';
import { toast } from '../../ui/toast';

export function reviewBlueprint(blueprint: OnboardingBlueprint) {
  for (const draft of [blueprint.bot, blueprint.flow]) {
    if (draft?.optionalSchedule) draft.optionalSchedule.enabled = false;
  }
  return blueprint;
}

export async function commitReviewedBlueprint(
  blueprint: OnboardingBlueprint,
  runInitialTask: boolean,
  draftOnly: boolean,
  t: ReturnType<typeof usePreferences>['t'],
  model?: FirstTaskModel,
) {
  const result = await invoke<OnboardingCommitResult>('onboarding.commitBlueprint', {
    blueprint,
    ...(!draftOnly && model
      ? { connectionId: model.connectionId, modelId: model.modelId, identityEpoch: model.identityEpoch }
      : {}),
    runInitialTask: !draftOnly && runInitialTask,
    draftOnly,
  });
  if (result.kind === 'bot' && result.initialPrompt && runInitialTask && !draftOnly) {
    const requestId = crypto.randomUUID();
    const send = async () => {
      try {
        await invoke('conversations.send', {
          botId: result.id,
          text: result.initialPrompt,
          requestId,
          ...(model
            ? { modelOverride: { kind: 'direct', connectionId: model.connectionId, modelId: model.modelId } }
            : {}),
        });
      } catch {
        toast.error(t('desktop.onboarding.firstSendFailed'), {
          action: { label: t('desktop.onboarding.firstRetry'), onClick: () => void send() },
        });
      }
    };
    await send();
  }
  return result;
}
