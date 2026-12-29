import type { MobileProjectCaptureFieldSpec, MobileProjectQuickAction } from './projectClient';

export type ProjectQuickActionDispatch =
  | {
      type: 'prefill_chat';
      prompt: string;
      targetEntity?: { kind: 'bot' | 'group'; id: string };
      dispatchMode?: 'parallel' | 'sequential';
    }
  | {
      type: 'open_capture';
      title: string;
      targetDir: string;
      templateId?: string;
      captureMode?: 'new_file' | 'append_daily';
      targetPathTemplate?: string;
      fields?: MobileProjectCaptureFieldSpec[];
    }
  | { type: 'open_flows'; flowId?: string }
  | { type: 'open_tasks' };

/**
 * Pure dispatcher resolving all 6 `ProjectQuickAction` kinds into explicit UI actions
 * so no action card or chip is ever a silent no-op on Mobile or iPad.
 */
export function resolveProjectQuickActionDispatch(params: {
  action: MobileProjectQuickAction;
  inboxDir?: string;
  leadBotId?: string;
  boundGroupChats: ReadonlyArray<{ id: string; name: string }>;
  boundFlows: ReadonlyArray<{ id: string; name: string }>;
}): ProjectQuickActionDispatch {
  const { action, inboxDir, leadBotId, boundGroupChats, boundFlows } = params;

  if (action.kind === 'capture_modal') {
    return {
      type: 'open_capture',
      title: action.label,
      targetDir: action.targetDir ?? inboxDir ?? '',
      ...(action.templateId ? { templateId: action.templateId } : {}),
      ...(action.captureMode ? { captureMode: action.captureMode } : {}),
      ...(action.targetPathTemplate ? { targetPathTemplate: action.targetPathTemplate } : {}),
      ...(action.fields && action.fields.length > 0 ? { fields: action.fields } : {}),
    };
  }

  if (action.kind === 'run_automation') {
    return { type: 'open_tasks' };
  }

  if (action.kind === 'run_flow') {
    const key = action.flowKey?.trim().toLowerCase();
    const matched = key
      ? boundFlows.find((f) => f.id.toLowerCase() === key || f.name.trim().toLowerCase() === key)
      : undefined;
    return { type: 'open_flows', ...(matched ? { flowId: matched.id } : {}) };
  }

  if (action.kind === 'dispatch_group') {
    const key = action.groupKey?.trim().toLowerCase();
    const matchedGroup =
      (key
        ? boundGroupChats.find((g) => g.id.toLowerCase() === key || g.name.trim().toLowerCase() === key)
        : undefined) ?? boundGroupChats[0];
    const prompt = action.promptTemplate?.trim() || action.label;
    if (matchedGroup) {
      return {
        type: 'prefill_chat',
        prompt,
        targetEntity: { kind: 'group', id: matchedGroup.id },
        ...(action.dispatchMode ? { dispatchMode: action.dispatchMode } : {}),
      };
    }
    return {
      type: 'prefill_chat',
      prompt,
      ...(leadBotId ? { targetEntity: { kind: 'bot', id: leadBotId } } : {}),
    };
  }

  if (action.kind === 'a2ui_form') {
    if (!action.promptTemplate?.trim() && action.targetDir) {
      return {
        type: 'open_capture',
        title: action.label,
        targetDir: action.targetDir,
      };
    }
    return {
      type: 'prefill_chat',
      prompt: action.promptTemplate?.trim() || action.label,
      ...(leadBotId ? { targetEntity: { kind: 'bot', id: leadBotId } } : {}),
    };
  }

  // `prompt_bot`
  return {
    type: 'prefill_chat',
    prompt: action.promptTemplate?.trim() || action.label,
  };
}
