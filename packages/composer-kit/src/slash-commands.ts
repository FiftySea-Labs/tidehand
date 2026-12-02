/**
 * Canonical `/` slash command catalog shared across Desktop and Mobile.
 *
 * Clear semantic boundary:
 * - `/` = imperative conversation actions (verbs)
 * - `@` = object/context references (nouns)
 */

export type SlashCommandId = 'new' | 'compact' | 'model' | 'plan' | 'export' | 'side' | 'to-flow' | 'help';

export interface SlashCommandSpec {
  id: SlashCommandId;
  command: `/${SlashCommandId}`;
  icon: 'plus' | 'layers' | 'sparkles' | 'compass' | 'upload' | 'help' | 'checklist' | 'terminal';
  acceptsArgs?: boolean;
  supportsDesktop: boolean;
  supportsMobile: boolean;
  supportsGroup: boolean;
}

export const SLASH_COMMAND_CATALOG: readonly SlashCommandSpec[] = [
  {
    id: 'new',
    command: '/new',
    icon: 'plus',
    supportsDesktop: true,
    supportsMobile: true,
    supportsGroup: true,
  },
  {
    id: 'compact',
    command: '/compact',
    icon: 'layers',
    acceptsArgs: true,
    supportsDesktop: true,
    supportsMobile: true,
    supportsGroup: false,
  },
  {
    id: 'model',
    command: '/model',
    icon: 'sparkles',
    supportsDesktop: true,
    supportsMobile: true,
    supportsGroup: false,
  },
  {
    id: 'plan',
    command: '/plan',
    icon: 'compass',
    supportsDesktop: true,
    supportsMobile: true,
    supportsGroup: false,
  },
  {
    id: 'export',
    command: '/export',
    icon: 'upload',
    supportsDesktop: true,
    supportsMobile: true,
    supportsGroup: false,
  },
  {
    id: 'side',
    command: '/side',
    icon: 'help',
    acceptsArgs: true,
    supportsDesktop: true,
    supportsMobile: true,
    supportsGroup: false,
  },
  {
    id: 'to-flow',
    command: '/to-flow',
    icon: 'checklist',
    acceptsArgs: true,
    supportsDesktop: true,
    supportsMobile: true,
    supportsGroup: false,
  },
  {
    id: 'help',
    command: '/help',
    icon: 'terminal',
    supportsDesktop: true,
    supportsMobile: true,
    supportsGroup: true,
  },
];

export function filterSlashCommands(
  query: string,
  options: { platform: 'desktop' | 'mobile'; isGroupChat?: boolean },
): SlashCommandSpec[] {
  const q = query.trim().toLowerCase().replace(/^\/+/, '');
  return SLASH_COMMAND_CATALOG.filter((cmd) => {
    if (options.platform === 'desktop' && !cmd.supportsDesktop) return false;
    if (options.platform === 'mobile' && !cmd.supportsMobile) return false;
    if (options.isGroupChat && !cmd.supportsGroup) return false;
    if (!q) return true;
    return cmd.id.startsWith(q) || cmd.command.includes(q);
  });
}

export function parseSlashInvocation(
  rawText: string,
  options?: { isGroupChat?: boolean },
): { id: SlashCommandId; arg: string } | undefined {
  const trimmed = rawText.trim();
  if (!trimmed.startsWith('/')) return undefined;
  const [rawCmd, ...rest] = trimmed.split(/\s+/);
  const cmdName = (rawCmd ?? '').slice(1).toLowerCase();
  const spec = SLASH_COMMAND_CATALOG.find(
    (entry) => entry.id === cmdName && (!options?.isGroupChat || entry.supportsGroup),
  );
  if (!spec) return undefined;
  return { id: spec.id, arg: rest.join(' ').trim() };
}
