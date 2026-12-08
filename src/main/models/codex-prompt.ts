import type { PromptMessage } from '../../shared/host';

// Version prefix invalidates legacy pre-developerInstructions Codex thread handles
// so existing sessions cleanly rebuild with host developer instructions intact.
const CODEX_HANDLE_VERSION = 'v2';

export function parseCodexHandle(identity: string, handle: string | undefined): string | undefined {
  const prefix = `${identity}:${CODEX_HANDLE_VERSION}:`;
  if (!handle || !handle.startsWith(prefix)) return undefined;
  const threadId = handle.slice(prefix.length);
  return threadId.length > 0 ? threadId : undefined;
}

export function formatCodexHandle(identity: string, threadId: string): string {
  return `${identity}:${CODEX_HANDLE_VERSION}:${threadId}`;
}

export function buildCodexDeveloperInstructions(
  messages: PromptMessage[],
  tools: Array<{ exposedName: string; originalName: string }>,
  nativeWorkspaceEnabled = false,
): string | undefined {
  const sections = messages
    .filter((message) => message.role === 'system')
    .map((message) => message.content.trim())
    .filter(Boolean);
  if (tools.length > 0) {
    const names = tools
      .map((tool) =>
        tool.exposedName === tool.originalName ? tool.exposedName : `${tool.exposedName} (${tool.originalName})`,
      )
      .join(', ');
    if (nativeWorkspaceEnabled) {
      sections.push(
        [
          `TideHand host dynamic tools available in this turn: ${names}.`,
          'Native workspace file and shell tools are enabled inside the bound BOT workspace; use TideHand dynamic tools for host capabilities such as memory, settings, browser automation, schedules, collaboration, and external MCP integrations.',
        ].join('\n'),
      );
    } else {
      sections.push(
        [
          `TideHand host dynamic tools available in this turn: ${names}.`,
          'The Codex local runtime sandbox is intentionally restricted to read-only so direct shell and host filesystem access stay disabled; this does NOT make the BOT bound workspace read-only.',
          'Whenever the user asks to read, create, or edit files in the bound workspace or invoke other host capabilities, call the corresponding TideHand dynamic tools directly (such as read_file, write_file, edit_file) instead of refusing due to the local sandbox read-only notice.',
        ].join('\n'),
      );
    }
  }
  return sections.length > 0 ? sections.join('\n\n') : undefined;
}

export function formatCodexTurnText(messages: PromptMessage[], resumed: boolean): string {
  const conversation = messages.filter((message) => message.role !== 'system');
  if (resumed) {
    return conversation.at(-1)?.content ?? messages.at(-1)?.content ?? '';
  }
  if (conversation.length === 0) {
    return messages.at(-1)?.content ?? '';
  }
  if (conversation.length === 1) {
    return conversation[0]!.content;
  }
  const prior = conversation
    .slice(0, -1)
    .map((item) => `[${item.role}]\n${item.content}`)
    .join('\n\n');
  const latest = conversation.at(-1)!;
  return `Prior conversation:\n${prior}\n\nCurrent ${latest.role} message:\n${latest.content}`;
}
