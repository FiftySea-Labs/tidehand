import type { AvatarEntityKind, EntityAvatarConfig } from './schema';
import type { AvatarToneId } from './tones';

// Keep the order within each family stable. The artwork uses the family-local index.
const families = [
  {
    group: 'shore',
    entity: 'bot',
    entries: [
      ['breaker', 'coral'],
      ['blue-whale', 'cobalt'],
      ['pocket-bot', 'sage'],
      ['tide-cat', 'cobalt'],
      ['leafling', 'sage'],
      ['beacon', 'coral'],
      ['shore-crab', 'amber'],
      ['gull', 'cobalt'],
    ],
  },
  {
    group: 'woods',
    entity: 'bot',
    entries: [
      ['fox', 'coral'],
      ['raccoon', 'ink'],
      ['fawn', 'amber'],
      ['bunny', 'rose'],
      ['squirrel', 'amber'],
      ['horned-owl', 'teal'],
      ['panda', 'ink'],
      ['koala', 'violet'],
    ],
  },
  {
    group: 'ocean',
    entity: 'bot',
    entries: [
      ['sea-otter', 'amber'],
      ['penguin', 'cobalt'],
      ['octopus', 'rose'],
      ['starfish', 'amber'],
      ['seal', 'teal'],
      ['pufferfish', 'amber'],
      ['clownfish', 'coral'],
      ['sea-turtle', 'sage'],
    ],
  },
  {
    group: 'garden',
    entity: 'bot',
    entries: [
      ['toadstool', 'coral'],
      ['fourleaf', 'sage'],
      ['cactus', 'sage'],
      ['planter', 'sage'],
      ['bellflower', 'violet'],
      ['sunflower', 'amber'],
      ['carrot', 'coral'],
      ['snail', 'sage'],
    ],
  },
  {
    group: 'breakfast',
    entity: 'bot',
    entries: [
      ['croissant', 'amber'],
      ['friedegg', 'amber'],
      ['buttertoast', 'amber'],
      ['flatwhite', 'sage'],
      ['custard', 'amber'],
      ['onigiri', 'ink'],
      ['pancakes', 'amber'],
      ['preserves', 'rose'],
    ],
  },
  {
    group: 'retro',
    entity: 'bot',
    entries: [
      ['radio', 'amber'],
      ['cassette', 'coral'],
      ['instantcam', 'teal'],
      ['handheld', 'violet'],
      ['gramophone', 'amber'],
      ['rotaryphone', 'sage'],
      ['typewriter', 'cobalt'],
      ['toaster', 'coral'],
    ],
  },
  {
    group: 'space',
    entity: 'bot',
    entries: [
      ['astronaut', 'cobalt'],
      ['saucer', 'sage'],
      ['rocket', 'coral'],
      ['satellite', 'cobalt'],
      ['telescope', 'cobalt'],
      ['saturn', 'amber'],
      ['comet', 'violet'],
      ['rover', 'amber'],
    ],
  },
  {
    group: 'pixel',
    entity: 'bot',
    entries: [
      ['rex', 'sage'],
      ['specter', 'violet'],
      ['duck', 'amber'],
      ['ninja', 'coral'],
      ['arcade', 'cobalt'],
      ['bee', 'amber'],
      ['knight', 'rose'],
      ['mantis', 'teal'],
    ],
  },
  {
    group: 'control',
    entity: 'flow',
    entries: [
      ['sequence', 'cobalt'],
      ['split', 'violet'],
      ['join', 'sage'],
      ['loop', 'amber'],
      ['sieve', 'coral'],
      ['parallel', 'cobalt'],
      ['route', 'teal'],
      ['switch', 'rose'],
    ],
  },
  {
    group: 'triggers',
    entity: 'flow',
    entries: [
      ['timer', 'cobalt'],
      ['notify', 'amber'],
      ['agenda', 'coral'],
      ['inbox', 'cobalt'],
      ['event', 'rose'],
      ['webhook', 'violet'],
      ['signal', 'sage'],
      ['sunrise', 'amber'],
    ],
  },
  {
    group: 'content',
    entity: 'flow',
    entries: [
      ['report', 'teal'],
      ['files', 'amber'],
      ['scanner', 'cobalt'],
      ['search', 'violet'],
      ['chat', 'sage'],
      ['pen', 'coral'],
      ['library', 'cobalt'],
      ['picture', 'rose'],
    ],
  },
  {
    group: 'delivery',
    entity: 'flow',
    entries: [
      ['database', 'violet'],
      ['metrics', 'cobalt'],
      ['sync', 'sage'],
      ['upload', 'cobalt'],
      ['parcel', 'amber'],
      ['terminal', 'rose'],
      ['send', 'teal'],
      ['flag', 'coral'],
    ],
  },
] as const;

type Family = (typeof families)[number];
type PresetId = Family['entries'][number][0];
export interface AvatarPreset {
  readonly id: PresetId;
  readonly entity: AvatarEntityKind;
  readonly group: Family['group'];
  readonly groupKey: `common.avatar.group.${Family['group']}`;
  readonly nameKey: `common.avatar.preset.${PresetId}`;
  readonly index: number;
  readonly tone: AvatarToneId;
}

interface PresetSection {
  group: AvatarPreset['group'];
  title: AvatarPreset['groupKey'];
  items: readonly AvatarPreset[];
}
const sections: Record<AvatarEntityKind, PresetSection[]> = { bot: [], flow: [] };
const directory = new Map<string, AvatarPreset>();
const byEntity: Record<AvatarEntityKind, AvatarPreset[]> = { bot: [], flow: [] };
for (const { group, entity, entries } of families) {
  const items: AvatarPreset[] = [];
  const title = `common.avatar.group.${group}` as const;
  sections[entity].push({ group, title, items });
  for (const [index, [id, tone]] of entries.entries()) {
    const entry: AvatarPreset = {
      id,
      entity,
      group,
      index,
      tone,
      groupKey: title,
      nameKey: `common.avatar.preset.${id}`,
    };
    directory.set(id, entry);
    items.push(entry);
    byEntity[entity].push(entry);
  }
}

export function groupedAvatarPresets(entity: AvatarEntityKind): readonly PresetSection[] {
  return sections[entity];
}

export function shufflePreset(entity: AvatarEntityKind, current: EntityAvatarConfig) {
  const options = byEntity[entity].filter((item) => current.kind !== 'preset' || item.id !== current.id);
  return presetAvatar(options[Math.floor(Math.random() * options.length)].id);
}

export function avatarPresets(entity: AvatarEntityKind): readonly AvatarPreset[] {
  return byEntity[entity];
}

export function avatarPreset(id: string): AvatarPreset | undefined {
  return directory.get(id);
}

export function isAvatarPreset(id: unknown, entity: AvatarEntityKind): id is string {
  return typeof id === 'string' && directory.get(id)?.entity === entity;
}

export function presetAvatar(id: string) {
  const preset = directory.get(id);
  if (!preset) throw new Error('INVALID_AVATAR');
  return { kind: 'preset' as const, id: preset.id, tone: preset.tone };
}
