import { HostError, type PreparedRun, type PromptMessage } from '../../shared/host';
import { modelExplicitlyRejectsImages } from './routes';
import type { Connection, Model } from './types';

function latestUserTurnContainsImageParts(messages: readonly PromptMessage[]): boolean {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg?.role === 'user') {
      return Array.isArray(msg.parts) && msg.parts.some((part) => part.type === 'image');
    }
  }
  return false;
}

/**
 * Fails fast before upstream dispatch when the active user turn carries image parts and the
 * selected model explicitly declares `images === false` (preserving `undefined` for custom gateways).
 * Historical images from earlier turns are handled separately during replay/handoff so text-only
 * follow-ups on a text-only model are never falsely blocked.
 */
export function assertVisionCapabilityBeforeSend(
  prepared: PreparedRun,
  messages: readonly PromptMessage[],
  connection: Connection,
  model: Model,
  dataRoot?: string,
): void {
  const carriesImages =
    typeof prepared.metadata?.currentTurnHasImages === 'boolean'
      ? prepared.metadata.currentTurnHasImages || latestUserTurnContainsImageParts(messages)
      : prepared.metadata?.hasImages === true || latestUserTurnContainsImageParts(messages);
  if (carriesImages && modelExplicitlyRejectsImages(model, connection, dataRoot)) {
    throw new HostError('MODEL_IMAGES_UNSUPPORTED', {
      connectionId: connection.id,
      modelId: model.modelId,
    });
  }
}

/**
 * Fails fast when a mid-turn `steer` message carries image parts while targeting a model
 * that explicitly rejects vision inputs.
 */
export function assertSteerVisionCapability(
  message: PromptMessage,
  connection: Connection,
  model: Model,
  dataRoot?: string,
): void {
  const carriesImages = Array.isArray(message.parts) && message.parts.some((part) => part.type === 'image');
  if (carriesImages && modelExplicitlyRejectsImages(model, connection, dataRoot)) {
    throw new HostError('MODEL_IMAGES_UNSUPPORTED', {
      connectionId: connection.id,
      modelId: model.modelId,
    });
  }
}
