import type { IconName } from '../../ui/icons';

export const PROJECT_TONES = ['coral', 'cobalt', 'sage', 'amber', 'violet', 'teal', 'rose', 'ink'] as const;
export type ProjectTone = (typeof PROJECT_TONES)[number];

export const PROJECT_ICON_CHOICES = [
  'folder',
  'chart',
  'compass',
  'sparkles',
  'layers',
  'library',
  'feather',
  'globe',
  'cpu',
  'database',
  'home',
  'inbox',
] as const satisfies readonly IconName[];

export type ProjectIconName = (typeof PROJECT_ICON_CHOICES)[number];

const TONE_SET = new Set<string>(PROJECT_TONES);
const ICON_SET = new Set<string>(PROJECT_ICON_CHOICES);

function hashString(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

const LEGACY_TONE_ALIASES: Record<string, ProjectTone> = {
  stone: 'ink',
  indigo: 'cobalt',
  plum: 'violet',
  slate: 'cobalt',
};

export function resolveProjectTone(color: string | undefined, seed: string): ProjectTone {
  if (color && TONE_SET.has(color)) return color as ProjectTone;
  if (color && LEGACY_TONE_ALIASES[color]) return LEGACY_TONE_ALIASES[color];
  return PROJECT_TONES[hashString(seed) % PROJECT_TONES.length];
}

const TEMPLATE_DEFAULT_ICONS: Readonly<Record<string, ProjectIconName>> = {
  'investing-v1': 'chart',
  'maker-hardware-v1': 'cpu',
  'software-engineering-v1': 'layers',
  'academic-research-v1': 'library',
  'content-studio-v1': 'feather',
  'personal-ops-v1': 'compass',
};

export function resolveProjectIcon(icon: string | undefined, templateId?: string): ProjectIconName {
  if (icon && ICON_SET.has(icon)) return icon as ProjectIconName;
  if (templateId && TEMPLATE_DEFAULT_ICONS[templateId]) return TEMPLATE_DEFAULT_ICONS[templateId]!;
  return 'folder';
}

export function projectToneCssVars(tone: ProjectTone): Record<string, string> {
  return {
    '--project-tone-bg': `var(--tone-${tone}-bg)`,
    '--project-tone-fg': `var(--tone-${tone}-fg)`,
    '--project-tone-swatch': `var(--tone-${tone}-swatch)`,
  };
}
