import { STORE_TABLES } from '../../shared/store-tables';
import type { Bot, Session } from './bots/types';
import { normalizeLocale } from '@tidehand/i18n';
import { localizeBotTemplates } from '../../shared/bot-templates';
import { HostError, type Data, type PreparedRun, type Store } from '../../shared/host';
import {
  isNonChatModelId,
  pickPreferredChatModel,
  type FirstTaskModel,
  type FirstTaskReceipt,
} from '../../shared/onboarding';
import { findRecommendedModelId } from '../../shared/runtime-descriptors';
import { defaultSelection } from '../models/default-selection';
import { TABLE } from '../models/routes';
import type { Connection, Model } from '../models/types';
import { requestId, text } from './common';
import type { OnboardingDomainPorts } from './onboarding';

export function firstTaskModels(store: Store): FirstTaskModel[] {
  const current = defaultSelection(store, 'bot');
  const choices: FirstTaskModel[] = [];
  const models = store.list<Model>(TABLE.model);
  for (const conn of store.list<Connection>(TABLE.connection)) {
    if (!conn.enabled || conn.removed || conn.pendingLogin || conn.disconnected || conn.authStatus === 'failed')
      continue;
    const available = models
      .filter(
        (m) =>
          m.connectionId === conn.id &&
          m.identityEpoch === conn.identityEpoch &&
          m.available &&
          !m.disabled &&
          !m.hidden &&
          (m.verified || m.configured),
      )
      .sort((a, b) => a.modelId.localeCompare(b.modelId, 'en'));
    const preferred = findRecommendedModelId(conn.kind);
    const selected =
      current?.kind === 'direct' && current.connectionId === conn.id
        ? available.find((m) => m.modelId === current.modelId)
        : undefined;
    const preferredSelected = selected && !isNonChatModelId(selected.modelId) ? selected : undefined;
    const model = preferredSelected ?? pickPreferredChatModel(available, preferred);
    if (!model) continue;
    choices.push({
      connectionId: conn.id,
      modelId: model.modelId,
      identityEpoch: conn.identityEpoch,
      label: conn.name + ' · ' + (model.name || model.modelId),
      isDefault: Boolean(selected),
      unverified: conn.catalogStatus !== 'passed' && !model.verified,
    });
  }
  return choices;
}

// Resolve the exact source shown at consent time, including account changes during authorization.
export function firstTaskSelection(store: Store, input: Data) {
  const choice = firstTaskModels(store).find(
    (m) =>
      m.connectionId === input.connectionId && m.modelId === input.modelId && m.identityEpoch === input.identityEpoch,
  );
  if (!choice) throw new HostError('MODEL_SELECTION_REQUIRED');
  return { kind: 'direct' as const, connectionId: choice.connectionId, modelId: choice.modelId };
}

export function startFirstTask(ports: OnboardingDomainPorts, input: Data): FirstTaskReceipt {
  if (input.origin || !ports.sendMessage) throw new HostError('ACTION_UNAVAILABLE');
  const send = ports.sendMessage;
  const store = ports.store;
  const key = requestId(input);
  const prompt = text(input.prompt, 'prompt', 2000);
  return store.transaction(() => {
    const previous = store.get(STORE_TABLES.onboarding_tasks, key);
    if (previous) {
      const run = store.get(STORE_TABLES.runs, previous.runId);
      if (
        previous.identityEpoch !== input.identityEpoch ||
        run?.request.input?.text !== prompt ||
        run.request.modelOverride?.kind !== 'direct' ||
        run.request.modelOverride.connectionId !== input.connectionId ||
        run.request.modelOverride.modelId !== input.modelId
      )
        throw new HostError('REQUEST_CONFLICT');
      return { botId: previous.botId, sessionId: previous.sessionId, runId: previous.runId };
    }
    const modelOverride = firstTaskSelection(store, input);
    if (
      [STORE_TABLES.bots, STORE_TABLES.flows, STORE_TABLES.group_chats].some((table) =>
        store.list(table).some((row) => !row.archived),
      )
    )
      throw new HostError('REQUEST_CONFLICT');
    const template = localizeBotTemplates(normalizeLocale(input.language)).find(
      (item) => item.id === 'general-partner',
    )!;
    const bot = ports.saveBot({
      name: template.name,
      summary: template.summary,
      role: template.role,
      avatar: template.avatar,
      avatarColor: template.avatarColor,
      starterPrompts: template.starterPrompts,
      selection: modelOverride,
      allowShell: false,
      allowWebSearch: false,
      permissionPolicy: 'ask',
    });
    const botId = String(bot.id);
    const result = send({
      botId,
      requestId: key,
      text: prompt,
      modelOverride,
      sessionModelOverride: modelOverride,
      origin: { onboardingTextOnly: true },
    });
    const receipt = {
      botId,
      sessionId: text(result.sessionId, 'sessionId', 200),
      runId: text(result.runId, 'runId', 200),
    };
    store.put(STORE_TABLES.onboarding_tasks, { id: key, ...receipt, identityEpoch: Number(input.identityEpoch) });
    store.afterCommit?.(() => ports.onOnboardingCommitted?.('bot'));
    return receipt;
  });
}

export function prepareFirstTask(bot: Bot, session: Session, input: Data): PreparedRun {
  return {
    messages: [
      {
        role: 'system',
        content:
          'Answer the user directly in their language using only the text provided. If information is missing, ask for it. No tools, files or external actions are available.',
      },
      { role: 'user', content: text(input.text, 'text') },
    ],
    selection: session.modelOverride ?? bot.selection,
    sessionMode: 'new_ephemeral',
    tools: [],
    metadata: {
      botId: bot.id,
      botVersion: bot.version,
      historyEpoch: bot.historyEpoch,
      sessionId: session.id,
      sessionHistoryEpoch: session.historyEpoch ?? 0,
      userMessageId: typeof input.messageId === 'string' ? input.messageId : undefined,
      allowShell: false,
      allowWebSearch: false,
      permissionPolicy: 'ask',
      onboardingTextOnly: true,
    },
  };
}
