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
  aliases?: readonly string[];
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
    aliases: ['clear'],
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
    return (
      cmd.id.startsWith(q) ||
      cmd.command.includes(q) ||
      Boolean(cmd.aliases?.some((alias) => alias.startsWith(q) || alias.includes(q)))
    );
  });
}

export interface SlashSkillItem {
  id: string;
  slug: string;
  name: string;
  description?: string;
  origin?: 'workspace' | 'managed' | 'linked' | 'shared_home';
}

export function normalizeSlashSkillToken(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^\/+/u, '')
    .replace(/[^a-z0-9\u4e00-\u9fff_-]+/gu, '-')
    .replace(/^-+|-+$/gu, '');
}

export function filterSlashSkills(skills: readonly SlashSkillItem[], query: string, limit = 10): SlashSkillItem[] {
  const q = query.trim().toLowerCase().replace(/^\/+/u, '');
  const sorted = [...skills].sort((a, b) => {
    const aWs = a.origin === 'workspace' ? 0 : 1;
    const bWs = b.origin === 'workspace' ? 0 : 1;
    if (aWs !== bWs) return aWs - bWs;
    return a.name.localeCompare(b.name);
  });
  if (!q) return sorted.slice(0, limit);
  const scored: Array<{ item: SlashSkillItem; score: number }> = [];
  for (const item of sorted) {
    const slug = item.slug.toLowerCase();
    const name = item.name.toLowerCase();
    const desc = (item.description ?? '').toLowerCase();
    let score = 0;
    if (slug === q || name === q) score = 100;
    else if (slug.startsWith(q) || name.startsWith(q)) score = 80;
    else if (slug.includes(q) || name.includes(q)) score = 50;
    else if (desc.includes(q)) score = 20;
    if (score > 0) {
      if (item.origin === 'workspace') score += 5;
      scored.push({ item, score });
    }
  }
  scored.sort((a, b) => b.score - a.score || a.item.name.localeCompare(b.item.name));
  return scored.slice(0, limit).map((entry) => entry.item);
}

export function parseSlashSkillInvocation(
  rawText: string,
  skills: readonly SlashSkillItem[],
  options?: { isGroupChat?: boolean },
): { skill: SlashSkillItem; arg: string; prefixEnd: number } | undefined {
  if (options?.isGroupChat) return undefined;
  const leadMatch = /^(\s*)\/([^\s]+)/u.exec(rawText);
  if (!leadMatch) return undefined;
  const trimmed = rawText.trim();
  // Built-in commands always win on exact match.
  if (parseSlashInvocation(trimmed, options)) return undefined;
  const rawToken = (leadMatch[2] ?? '').trim();
  if (!rawToken) return undefined;
  const normToken = normalizeSlashSkillToken(rawToken);
  const lowerToken = rawToken.toLowerCase();
  const tokenEnd = leadMatch[0].length;
  const trailingWs = /^\s*/u.exec(rawText.slice(tokenEnd))?.[0] ?? '';
  const prefixEnd = tokenEnd + trailingWs.length;
  const arg = rawText.slice(prefixEnd).trim();
  // Prefer workspace skill on name/slug collision.
  const ordered = [...skills].sort((a, b) => (a.origin === 'workspace' ? 0 : 1) - (b.origin === 'workspace' ? 0 : 1));
  const match = ordered.find(
    (skill) =>
      skill.slug.toLowerCase() === lowerToken ||
      skill.name.toLowerCase() === lowerToken ||
      normalizeSlashSkillToken(skill.slug) === normToken ||
      normalizeSlashSkillToken(skill.name) === normToken,
  );
  if (!match) return undefined;
  return { skill: match, arg, prefixEnd };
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
    (entry) =>
      (entry.id === cmdName || Boolean(entry.aliases?.includes(cmdName))) &&
      (!options?.isGroupChat || entry.supportsGroup),
  );
  if (!spec) return undefined;
  return { id: spec.id, arg: rest.join(' ').trim() };
}
