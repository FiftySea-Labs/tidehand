import { BOT_RICH_OUTPUT_PROMPT } from './rich-output-prompt';
import { HOST_CORE_ANCHOR_PROMPT } from '../capabilities/prompt-blocks';

export { HOST_CORE_ANCHOR_PROMPT } from '../capabilities/prompt-blocks';

/**
 * Fallback baseline capability prompt used only when no runtime capability
 * snapshot is available (e.g., context token pre-estimation or group chats).
 * Interactive BOT runs assemble a signal-gated, three-layer system prompt via
 * `assembleBotSystemContext` in `src/main/capabilities/context-assembler.ts`.
 */
export const BOT_CAPABILITY_PROMPT = [HOST_CORE_ANCHOR_PROMPT, BOT_RICH_OUTPUT_PROMPT].join('\n');
