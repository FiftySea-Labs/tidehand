import type { AvatarEntityKind, EntityAvatarConfig } from './schema';
import type { AvatarToneId } from './tones';

export type AvatarStyleId = 'default' | 'editorial' | 'origami' | 'bauhaus' | 'signal';

export const people = [
  ['person-engineer', 'amber'],
  ['person-doctor', 'teal'],
  ['person-chef', 'coral'],
  ['person-astronaut', 'violet'],
  ['person-florist', 'rose'],
  ['person-pilot', 'cobalt'],
  ['person-coder', 'teal'],
  ['person-teacher', 'amber'],
  ['person-firefighter', 'coral'],
  ['person-violinist', 'violet'],
  ['person-scientist', 'teal'],
  ['person-photographer', 'ink'],
  ['person-nurse', 'cobalt'],
  ['person-painter', 'rose'],
  ['person-mechanic', 'amber'],
  ['person-sailor', 'cobalt'],
  ['person-dj', 'violet'],
  ['person-farmer', 'sage'],
  ['person-detective', 'ink'],
  ['person-courier', 'coral'],
  ['person-librarian', 'sage'],
  ['person-diver', 'teal'],
  ['person-director', 'ink'],
  ['person-magician', 'violet'],
] as const;

// Keep the order within each family stable. The artwork uses the family-local index.
const families = [
  {
    group: 'shore',
    style: 'default',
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
      ['seashell', 'rose'],
      ['sailboat', 'cobalt'],
      ['sandcastle', 'amber'],
      ['lifebuoy', 'coral'],
    ],
  },
  {
    group: 'woods',
    style: 'default',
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
      ['bear-cub', 'amber'],
      ['hedgehog', 'amber'],
      ['badger', 'ink'],
      ['red-panda', 'coral'],
    ],
  },
  {
    group: 'ocean',
    style: 'default',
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
      ['jellyfish', 'violet'],
      ['manta', 'teal'],
      ['narwhal', 'cobalt'],
      ['squid', 'rose'],
    ],
  },
  {
    group: 'garden',
    style: 'default',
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
      ['tulip', 'rose'],
      ['acorn', 'amber'],
      ['ladybug', 'coral'],
      ['radish', 'rose'],
    ],
  },
  {
    group: 'breakfast',
    style: 'default',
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
      ['bagel', 'amber'],
      ['milk-carton', 'cobalt'],
      ['avocado', 'sage'],
      ['steamed-bun', 'amber'],
    ],
  },
  {
    group: 'retro',
    style: 'default',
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
      ['crt-tv', 'teal'],
      ['floppy', 'cobalt'],
      ['vinyl', 'ink'],
      ['alarm-clock', 'coral'],
    ],
  },
  {
    group: 'space',
    style: 'default',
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
      ['moonbug', 'sage'],
      ['lunar-lander', 'amber'],
      ['meteorite', 'ink'],
      ['observatory', 'violet'],
    ],
  },
  {
    group: 'pixel',
    style: 'default',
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
      ['px-slime', 'teal'],
      ['px-bat', 'violet'],
      ['px-frog', 'sage'],
      ['px-chest', 'amber'],
    ],
  },
  {
    group: 'weather',
    style: 'default',
    entity: 'bot',
    entries: [
      ['sunbeam', 'amber'],
      ['raincloud', 'cobalt'],
      ['snowman', 'teal'],
      ['thunder', 'violet'],
      ['raindrop', 'cobalt'],
      ['rainbow', 'rose'],
      ['breeze', 'teal'],
      ['crescent', 'amber'],
    ],
  },
  {
    group: 'sweets',
    style: 'default',
    entity: 'bot',
    entries: [
      ['cupcake', 'rose'],
      ['popsicle', 'teal'],
      ['cookie', 'amber'],
      ['macaron', 'violet'],
      ['shortcake', 'coral'],
      ['candy', 'rose'],
      ['sundae', 'amber'],
      ['bubble-tea', 'amber'],
    ],
  },
  {
    group: 'fantasy',
    style: 'default',
    entity: 'bot',
    entries: [
      ['mage', 'violet'],
      ['dragon', 'sage'],
      ['unicorn', 'rose'],
      ['slime-king', 'teal'],
      ['sprite', 'cobalt'],
      ['mimic', 'amber'],
      ['fireling', 'coral'],
      ['golem', 'ink'],
    ],
  },
  {
    group: 'studio',
    style: 'default',
    entity: 'bot',
    entries: [
      ['palette', 'amber'],
      ['paintbrush', 'teal'],
      ['crayon', 'coral'],
      ['sketchbook', 'cobalt'],
      ['paint-tube', 'rose'],
      ['easel', 'amber'],
      ['scissors', 'violet'],
      ['inkpot', 'ink'],
    ],
  },
  {
    group: 'people',
    style: 'default',
    entity: 'bot',
    entries: people,
  },
  {
    group: 'editorial-people',
    style: 'editorial',
    entity: 'bot',
    entries: [
      ['ink-architect', 'cobalt'],
      ['ink-editor', 'coral'],
      ['ink-analyst', 'sage'],
      ['ink-curator', 'amber'],
      ['ink-operator', 'teal'],
      ['ink-scholar', 'violet'],
      ['ink-artisan', 'coral'],
      ['ink-steward', 'ink'],
    ],
  },
  {
    group: 'editorial-desk',
    style: 'editorial',
    entity: 'bot',
    entries: [
      ['ink-nib', 'amber'],
      ['ink-compass', 'cobalt'],
      ['ink-hourglass', 'coral'],
      ['ink-lamp', 'amber'],
      ['ink-crane', 'teal'],
      ['ink-mug', 'sage'],
      ['ink-prism', 'violet'],
      ['ink-seal', 'rose'],
    ],
  },
  {
    group: 'origami-fauna',
    style: 'origami',
    entity: 'bot',
    entries: [
      ['ori-fox', 'coral'],
      ['ori-whale', 'cobalt'],
      ['ori-owl', 'sage'],
      ['ori-turtle', 'teal'],
      ['ori-crane', 'coral'],
      ['ori-deer', 'amber'],
      ['ori-penguin', 'cobalt'],
      ['ori-butterfly', 'violet'],
    ],
  },
  {
    group: 'origami-craft',
    style: 'origami',
    entity: 'bot',
    entries: [
      ['ori-boat', 'teal'],
      ['ori-plane', 'cobalt'],
      ['ori-rocket', 'coral'],
      ['ori-peak', 'sage'],
      ['ori-diamond', 'violet'],
      ['ori-pinwheel', 'amber'],
      ['ori-crown', 'amber'],
      ['ori-star', 'rose'],
    ],
  },
  {
    group: 'bauhaus-masks',
    style: 'bauhaus',
    entity: 'bot',
    entries: [
      ['geo-mask', 'coral'],
      ['geo-arch', 'cobalt'],
      ['geo-totem', 'coral'],
      ['geo-owl', 'sage'],
      ['geo-monolith', 'violet'],
      ['geo-crescent', 'amber'],
      ['geo-knight', 'rose'],
      ['geo-cyclops', 'teal'],
    ],
  },
  {
    group: 'bauhaus-totems',
    style: 'bauhaus',
    entity: 'bot',
    entries: [
      ['geo-orbit', 'violet'],
      ['geo-prism', 'cobalt'],
      ['geo-portal', 'sage'],
      ['geo-tower', 'amber'],
      ['geo-balance', 'coral'],
      ['geo-arcade', 'teal'],
      ['geo-pendulum', 'rose'],
      ['geo-twin', 'cobalt'],
    ],
  },
  {
    group: 'signal-modules',
    style: 'signal',
    entity: 'bot',
    entries: [
      ['sig-core', 'coral'],
      ['sig-scope', 'teal'],
      ['sig-radar', 'sage'],
      ['sig-deck', 'coral'],
      ['sig-lens', 'cobalt'],
      ['sig-relay', 'amber'],
      ['sig-cube', 'violet'],
      ['sig-dial', 'ink'],
    ],
  },
  {
    group: 'signal-meters',
    style: 'signal',
    entity: 'bot',
    entries: [
      ['sig-tape', 'amber'],
      ['sig-wave', 'teal'],
      ['sig-spectrum', 'sage'],
      ['sig-gyro', 'cobalt'],
      ['sig-metro', 'coral'],
      ['sig-term', 'rose'],
      ['sig-sensor', 'violet'],
      ['sig-chip', 'cobalt'],
    ],
  },
  {
    group: 'control',
    style: 'default',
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
      ['pause', 'amber'],
      ['retry', 'teal'],
      ['sliders', 'violet'],
      ['stack', 'cobalt'],
    ],
  },
  {
    group: 'triggers',
    style: 'default',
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
      ['nightfall', 'violet'],
      ['location', 'coral'],
      ['hourglass', 'amber'],
      ['tap', 'teal'],
    ],
  },
  {
    group: 'content',
    style: 'default',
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
      ['microphone', 'rose'],
      ['film', 'violet'],
      ['waveform', 'teal'],
      ['table', 'cobalt'],
    ],
  },
  {
    group: 'delivery',
    style: 'default',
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
      ['download', 'cobalt'],
      ['print', 'teal'],
      ['broadcast', 'amber'],
      ['share', 'violet'],
    ],
  },
  {
    group: 'development',
    style: 'default',
    entity: 'flow',
    entries: [
      ['code', 'cobalt'],
      ['branch', 'violet'],
      ['build', 'amber'],
      ['test-lab', 'teal'],
      ['bug', 'coral'],
      ['deploy', 'cobalt'],
      ['plug', 'sage'],
      ['package-tag', 'rose'],
    ],
  },
  {
    group: 'monitoring',
    style: 'default',
    entity: 'flow',
    entries: [
      ['heartbeat', 'coral'],
      ['gauge', 'cobalt'],
      ['shield', 'sage'],
      ['lock', 'violet'],
      ['radar', 'teal'],
      ['watch', 'amber'],
      ['logs', 'cobalt'],
      ['alert', 'coral'],
    ],
  },
  {
    group: 'people',
    style: 'default',
    entity: 'flow',
    entries: people.map(([id, tone]) => [`f-${id}`, tone] as const),
  },
  {
    group: 'flow-editorial',
    style: 'editorial',
    entity: 'flow',
    entries: [
      ['f-ink-blueprint', 'cobalt'],
      ['f-ink-clock', 'amber'],
      ['f-ink-envelope', 'coral'],
      ['f-ink-funnel', 'sage'],
      ['f-ink-notebook', 'teal'],
      ['f-ink-magnifier', 'violet'],
      ['f-ink-stamp', 'rose'],
      ['f-ink-beacon', 'coral'],
    ],
  },
  {
    group: 'flow-origami',
    style: 'origami',
    entity: 'flow',
    entries: [
      ['f-ori-plane', 'cobalt'],
      ['f-ori-pinwheel', 'coral'],
      ['f-ori-ribbon', 'sage'],
      ['f-ori-prism', 'violet'],
      ['f-ori-mountain', 'teal'],
      ['f-ori-diamond', 'amber'],
      ['f-ori-box', 'coral'],
      ['f-ori-compass', 'cobalt'],
    ],
  },
  {
    group: 'flow-bauhaus',
    style: 'bauhaus',
    entity: 'flow',
    entries: [
      ['f-geo-pipeline', 'cobalt'],
      ['f-geo-fork', 'coral'],
      ['f-geo-merge', 'sage'],
      ['f-geo-cycle', 'amber'],
      ['f-geo-gate', 'violet'],
      ['f-geo-grid', 'teal'],
      ['f-geo-balance', 'rose'],
      ['f-geo-pulse', 'coral'],
    ],
  },
  {
    group: 'flow-signal',
    style: 'signal',
    entity: 'flow',
    entries: [
      ['f-sig-cron', 'cobalt'],
      ['f-sig-wave', 'teal'],
      ['f-sig-switch', 'amber'],
      ['f-sig-meter', 'sage'],
      ['f-sig-bus', 'violet'],
      ['f-sig-trigger', 'coral'],
      ['f-sig-console', 'rose'],
      ['f-sig-sync', 'cobalt'],
    ],
  },
] as const;

type Family = (typeof families)[number];
type PresetId = Family['entries'][number][0];
type FlowPortraitId = `f-${(typeof people)[number][0]}`;

// Both formats use the same localized profession name.
function isFlowPortrait(id: PresetId): id is FlowPortraitId {
  return id.startsWith('f-person-');
}

export interface AvatarPreset {
  readonly id: PresetId;
  readonly entity: AvatarEntityKind;
  readonly style: AvatarStyleId;
  readonly styleKey: `common.avatar.style.${AvatarStyleId}`;
  readonly group: Family['group'];
  readonly groupKey: `common.avatar.group.${Family['group']}`;
  readonly nameKey: `common.avatar.preset.${Exclude<PresetId, FlowPortraitId>}`;
  readonly index: number;
  readonly tone: AvatarToneId;
}

export interface PresetSection {
  readonly style: AvatarStyleId;
  readonly group: AvatarPreset['group'];
  readonly title: AvatarPreset['groupKey'];
  readonly items: readonly AvatarPreset[];
}

export interface AvatarStylePack {
  readonly id: AvatarStyleId;
  readonly entity: AvatarEntityKind;
  readonly title: `common.avatar.style.${AvatarStyleId}`;
  readonly sections: readonly PresetSection[];
}

const sections: Record<AvatarEntityKind, PresetSection[]> = { bot: [], flow: [] };
const packs: Record<AvatarEntityKind, AvatarStylePack[]> = { bot: [], flow: [] };
const packMap: Record<AvatarEntityKind, Map<AvatarStyleId, { sections: PresetSection[]; items: AvatarPreset[] }>> = {
  bot: new Map(),
  flow: new Map(),
};
const directory = new Map<string, AvatarPreset>();
const byEntity: Record<AvatarEntityKind, AvatarPreset[]> = { bot: [], flow: [] };

for (const { group, style, entity, entries } of families) {
  let bucket = packMap[entity].get(style);
  if (!bucket) {
    bucket = { sections: [], items: [] };
    packMap[entity].set(style, bucket);
    packs[entity].push({
      id: style,
      entity,
      title: `common.avatar.style.${style}`,
      sections: bucket.sections,
    });
  }
  const items: AvatarPreset[] = [];
  const title = `common.avatar.group.${group}` as const;
  const section: PresetSection = { style, group, title, items };
  sections[entity].push(section);
  bucket.sections.push(section);
  for (const [index, [id, tone]] of entries.entries()) {
    const entry: AvatarPreset = {
      id,
      entity,
      style,
      styleKey: `common.avatar.style.${style}`,
      group,
      index,
      tone,
      groupKey: title,
      nameKey: `common.avatar.preset.${isFlowPortrait(id) ? people[index][0] : id}`,
    };
    directory.set(id, entry);
    items.push(entry);
    bucket.items.push(entry);
    byEntity[entity].push(entry);
  }
}

export function avatarStylePacks(entity: AvatarEntityKind): readonly AvatarStylePack[] {
  return packs[entity];
}

export function avatarPresetStyle(value: EntityAvatarConfig | string | undefined): AvatarStyleId {
  if (!value) return 'default';
  const id = typeof value === 'string' ? value : value.kind === 'preset' ? value.id : undefined;
  return (id ? directory.get(id)?.style : undefined) ?? 'default';
}

export function groupedAvatarPresets(entity: AvatarEntityKind, style?: AvatarStyleId): readonly PresetSection[] {
  if (!style) return sections[entity];
  return packMap[entity].get(style)?.sections ?? [];
}

export function shufflePreset(entity: AvatarEntityKind, current: EntityAvatarConfig, style?: AvatarStyleId) {
  const pool = style ? (packMap[entity].get(style)?.items ?? byEntity[entity]) : byEntity[entity];
  const options = pool.filter((item) => current.kind !== 'preset' || item.id !== current.id);
  const candidates = options.length > 0 ? options : pool;
  return presetAvatar(candidates[Math.floor(Math.random() * candidates.length)].id);
}

export function avatarPresets(entity: AvatarEntityKind, style?: AvatarStyleId): readonly AvatarPreset[] {
  if (!style) return byEntity[entity];
  return packMap[entity].get(style)?.items ?? [];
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
