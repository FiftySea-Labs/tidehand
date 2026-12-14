import {
  getFileVisualKind,
  type MentionCandidate,
  type MentionFilterCategory,
  type RankedMentionCandidate,
  type SlashCommandId,
  type SlashCommandSpec,
  type SlashSkillItem,
} from '@tidehand/composer-kit';
import { createEffect, For, Show } from 'solid-js';
import { usePreferences } from '../../i18n/preferences';
import { formatBytes } from '../../shared/execution/AttachmentPreviewModal';
import { mentionKindToDesktopIcon } from '../../shared/icons/web-brand-icons';
import { Icon, type IconName } from '../../ui/icons';
import { ReferencedAvatar } from '../../shared/avatar/ReferencedAvatar';
import type { Bot } from './live-types';

function slashDescriptionKey(id: SlashCommandId) {
  if (id === 'new') return 'common.composer.slash.new' as const;
  if (id === 'compact') return 'common.composer.slash.compact' as const;
  if (id === 'model') return 'common.composer.slash.model' as const;
  if (id === 'plan') return 'common.composer.slash.plan' as const;
  if (id === 'export') return 'common.composer.slash.export' as const;
  if (id === 'side') return 'common.composer.slash.side' as const;
  if (id === 'to-flow') return 'common.composer.slash.toFlow' as const;
  return 'common.composer.slash.help' as const;
}

function mentionKindBadgeKey(kind: MentionCandidate['kind']) {
  if (kind === 'bot') return 'common.composer.mention.kindBot' as const;
  if (kind === 'all') return 'common.composer.mention.kindAll' as const;
  if (kind === 'file') return 'common.composer.mention.kindFile' as const;
  if (kind === 'dir') return 'common.composer.mention.kindDir' as const;
  if (kind === 'attachment') return 'common.composer.mention.kindAttachment' as const;
  if (kind === 'skill') return 'common.composer.mention.kindSkill' as const;
  if (kind === 'flow') return 'common.composer.mention.kindFlow' as const;
  return 'common.composer.mention.kindSession' as const;
}

function mentionIcon(item: MentionCandidate): IconName {
  const fileVisual =
    item.kind === 'file' || item.kind === 'attachment'
      ? getFileVisualKind({ name: item.relPath ?? item.label, mimeType: item.mimeType })
      : undefined;
  return mentionKindToDesktopIcon(item.kind, fileVisual);
}

function HighlightedLabel(props: { label: string; ranges: ReadonlyArray<readonly [number, number]> }) {
  const parts = () => {
    if (!props.ranges.length) return [{ text: props.label, hit: false }];
    const out: Array<{ text: string; hit: boolean }> = [];
    let cursor = 0;
    for (const [start, end] of props.ranges) {
      const s = Math.max(cursor, Math.min(start, props.label.length));
      const e = Math.max(s, Math.min(end, props.label.length));
      if (s > cursor) out.push({ text: props.label.slice(cursor, s), hit: false });
      if (e > s) out.push({ text: props.label.slice(s, e), hit: true });
      cursor = e;
    }
    if (cursor < props.label.length) out.push({ text: props.label.slice(cursor), hit: false });
    return out;
  };
  return (
    <span class="palette-label-text">
      <For each={parts()}>{(p) => (p.hit ? <mark class="mention-match">{p.text}</mark> : p.text)}</For>
    </span>
  );
}

/**
 * Unified calm floating palette above the composer shared by 1:1 BOT chats
 * and Multi-BOT Group chats for both `@` multi-entity mentions and `/` commands.
 */
export function UnifiedMentionPalette(props: {
  mode: 'slash' | 'mention';
  isGroupChat?: boolean;
  hasWorkspace?: boolean;
  category: MentionFilterCategory;
  onCategoryChange: (cat: MentionFilterCategory) => void;
  drillDir?: string;
  onStepBackDir?: () => void;
  onDrillDir?: (relPath: string) => void;
  mentionItems: readonly RankedMentionCandidate[];
  slashItems: readonly SlashCommandSpec[];
  slashSkills?: readonly SlashSkillItem[];
  botsById?: ReadonlyMap<string, Bot>;
  planMode?: boolean;
  compacting?: boolean;
  activeIndex: number;
  loading?: boolean;
  onHover: (index: number) => void;
  onSelectMention: (item: MentionCandidate) => void;
  onSelectSlash: (cmd: SlashCommandSpec) => void;
  onSelectSlashSkill?: (skill: SlashSkillItem) => void;
  onSwitchMode?: (mode: 'mention' | 'slash') => void;
}) {
  const { t } = usePreferences();
  let listRef: HTMLDivElement | undefined;

  createEffect(
    () => props.activeIndex,
    (idx) => {
      const el = listRef?.querySelector<HTMLElement>(`[data-palette-idx="${idx}"]`);
      el?.scrollIntoView({ block: 'nearest' });
    },
  );

  const categories = (): Array<{ id: MentionFilterCategory; label: string }> => {
    const tabs: Array<{ id: MentionFilterCategory; label: string }> = [
      { id: 'all', label: t('common.composer.mention.tabAll') },
    ];
    if (props.isGroupChat) {
      tabs.push({ id: 'members', label: t('common.composer.mention.tabMembers') });
    }
    if (props.hasWorkspace) {
      tabs.push({ id: 'files', label: t('common.composer.mention.tabFiles') });
    }
    if (!props.isGroupChat) {
      tabs.push({ id: 'bots', label: t('common.composer.mention.tabBots') });
    }
    tabs.push({ id: 'skills', label: t('common.composer.mention.tabSkills') });
    tabs.push({ id: 'flows_sessions', label: t('common.composer.mention.tabFlowsSessions') });
    return tabs;
  };

  function formatSubtitle(item: MentionCandidate): string | undefined {
    if (item.kind === 'all') {
      const count = Number(item.subtitle || 0);
      return count > 0 ? t('common.composer.mention.allSubtitle', { count }) : undefined;
    }
    if (item.kind === 'skill') {
      return item.bound ? t('common.composer.mention.boundSkill') : t('common.composer.mention.onDemandSkill');
    }
    if ((item.kind === 'file' || item.kind === 'attachment') && item.size !== undefined) {
      const base = item.subtitle ?? item.relPath ?? '';
      return base ? `${base} · ${formatBytes(item.size)}` : formatBytes(item.size);
    }
    if (item.kind === 'flow' && item.statusLabel) {
      return item.subtitle ? `${item.subtitle} · ${item.statusLabel}` : item.statusLabel;
    }
    return item.subtitle || undefined;
  }

  return (
    <div
      class="action-popover composer-palette unified-palette"
      role="listbox"
      aria-label={props.mode === 'slash' ? t('common.composer.slash.title') : t('common.composer.mention.title')}
    >
      <Show
        when={props.mode === 'mention'}
        fallback={
          <div class="composer-palette-head">
            <span>{t('common.composer.slash.title')}</span>
            <div class="palette-head-end">
              <Show when={props.onSwitchMode}>
                <div class="palette-mode-switch" role="group" aria-label={t('common.composer.slash.title')}>
                  <button
                    type="button"
                    class="palette-mode-btn"
                    onMouseDown={(e) => {
                      e.preventDefault();
                      props.onSwitchMode?.('mention');
                    }}
                  >
                    {t('common.composer.trigger.switchMention')}
                  </button>
                  <button
                    type="button"
                    class="palette-mode-btn is-active"
                    aria-pressed="true"
                    onMouseDown={(e) => e.preventDefault()}
                  >
                    {t('common.composer.trigger.switchSlash')}
                  </button>
                </div>
              </Show>
              <kbd>↑↓ · ↵</kbd>
            </div>
          </div>
        }
      >
        <div class="palette-tabs-bar">
          <Show
            when={props.drillDir}
            fallback={
              <div class="palette-tabs" role="tablist">
                <For each={categories()}>
                  {(cat) => (
                    <button
                      type="button"
                      role="tab"
                      aria-selected={props.category === cat.id ? 'true' : 'false'}
                      class={['palette-tab', { 'is-active': props.category === cat.id }]}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        props.onCategoryChange(cat.id);
                      }}
                    >
                      {cat.label}
                    </button>
                  )}
                </For>
              </div>
            }
          >
            {(dir) => (
              <div class="palette-dir-crumb">
                <button
                  type="button"
                  class="palette-crumb-back"
                  onMouseDown={(e) => {
                    e.preventDefault();
                    props.onStepBackDir?.();
                  }}
                >
                  <Icon name="back" />
                  <span>{t('common.composer.mention.backDir')}</span>
                </button>
                <span class="palette-crumb-path">{dir()}/</span>
              </div>
            )}
          </Show>
          <div class="palette-head-end">
            <Show when={props.onSwitchMode}>
              <div class="palette-mode-switch" role="group" aria-label={t('common.composer.mention.title')}>
                <button
                  type="button"
                  class="palette-mode-btn is-active"
                  aria-pressed="true"
                  onMouseDown={(e) => e.preventDefault()}
                >
                  {t('common.composer.trigger.switchMention')}
                </button>
                <button
                  type="button"
                  class="palette-mode-btn"
                  onMouseDown={(e) => {
                    e.preventDefault();
                    props.onSwitchMode?.('slash');
                  }}
                >
                  {t('common.composer.trigger.switchSlash')}
                </button>
              </div>
            </Show>
            <kbd class="palette-kbd-hint">{t('common.composer.mention.kbdHint')}</kbd>
          </div>
        </div>
      </Show>

      <Show
        when={!(props.mode === 'mention' && props.loading && props.mentionItems.length === 0)}
        fallback={<p class="composer-palette-empty muted">{t('common.composer.mention.searching')}</p>}
      >
        <Show
          when={
            props.mode === 'slash'
              ? props.slashItems.length + (props.slashSkills?.length ?? 0) > 0
              : props.mentionItems.length > 0
          }
          fallback={<p class="composer-palette-empty muted">{t('common.composer.mention.empty')}</p>}
        >
          <div ref={listRef} class="composer-palette-list">
            <Show
              when={props.mode === 'mention'}
              fallback={
                <>
                  <For each={props.slashItems}>
                    {(cmd, idx) => (
                      <button
                        type="button"
                        role="option"
                        data-palette-idx={idx()}
                        class={['composer-palette-row', { 'is-active': idx() === props.activeIndex }]}
                        aria-selected={idx() === props.activeIndex ? 'true' : 'false'}
                        onMouseEnter={() => props.onHover(idx())}
                        onMouseDown={(e) => {
                          e.preventDefault();
                          props.onSelectSlash(cmd);
                        }}
                      >
                        <Icon name={cmd.icon} />
                        <span class="composer-palette-copy">
                          <strong>{cmd.command}</strong>
                          <small class="muted">{t(slashDescriptionKey(cmd.id))}</small>
                        </span>
                        <Show when={cmd.id === 'plan' && props.planMode}>
                          <span class="composer-palette-meta is-accent">{t('desktop.bots.slashActive')}</span>
                        </Show>
                        <Show when={cmd.id === 'compact' && props.compacting}>
                          <span class="composer-palette-meta">{t('desktop.bots.slashCompacting')}</span>
                        </Show>
                      </button>
                    )}
                  </For>
                  <Show when={(props.slashSkills?.length ?? 0) > 0}>
                    <div class="composer-palette-divider" role="presentation">
                      <span>{t('desktop.base.skills')}</span>
                    </div>
                    <For each={props.slashSkills ?? []}>
                      {(skill, sIdx) => {
                        const globalIdx = () => props.slashItems.length + sIdx();
                        return (
                          <button
                            type="button"
                            role="option"
                            data-palette-idx={globalIdx()}
                            class={['composer-palette-row', { 'is-active': globalIdx() === props.activeIndex }]}
                            aria-selected={globalIdx() === props.activeIndex ? 'true' : 'false'}
                            onMouseEnter={() => props.onHover(globalIdx())}
                            onMouseDown={(e) => {
                              e.preventDefault();
                              props.onSelectSlashSkill?.(skill);
                            }}
                          >
                            <span class="palette-kind-icon is-skill">
                              <Icon name="sparkles" />
                            </span>
                            <span class="composer-palette-copy">
                              <strong>/{skill.slug || skill.name}</strong>
                              <Show when={skill.description}>
                                <small class="muted">{skill.description}</small>
                              </Show>
                            </span>
                            <small class={['composer-palette-meta', { 'is-accent': skill.origin === 'workspace' }]}>
                              {skill.origin === 'workspace'
                                ? t('desktop.execution.workspaceSkillBadge')
                                : t('common.composer.mention.kindSkill')}
                            </small>
                          </button>
                        );
                      }}
                    </For>
                  </Show>
                </>
              }
            >
              <For each={props.mentionItems}>
                {(entry, idx) => {
                  const item = entry.item;
                  const subtitle = () => formatSubtitle(item);
                  return (
                    <div
                      role="option"
                      data-palette-idx={idx()}
                      class={['composer-palette-row', { 'is-active': idx() === props.activeIndex }]}
                      aria-selected={idx() === props.activeIndex ? 'true' : 'false'}
                      onMouseEnter={() => props.onHover(idx())}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        props.onSelectMention(item);
                      }}
                    >
                      {item.kind === 'bot' || item.kind === 'flow' ? (
                        <ReferencedAvatar
                          entity={item.kind}
                          id={item.id}
                          name={item.label}
                          bot={props.botsById?.get(item.id)}
                          size="small"
                        />
                      ) : (
                        <span
                          class={[
                            'palette-kind-icon',
                            `is-${item.kind}`,
                            item.kind === 'file' || item.kind === 'attachment'
                              ? `is-file-${getFileVisualKind({ name: item.relPath ?? item.label, mimeType: item.mimeType })}`
                              : '',
                          ]}
                        >
                          <Icon name={mentionIcon(item)} />
                        </span>
                      )}
                      <span class="composer-palette-copy">
                        <strong>
                          {item.kind === 'all' ? (
                            '@all'
                          ) : (
                            <HighlightedLabel label={item.label} ranges={entry.matchRanges} />
                          )}
                        </strong>
                        <Show when={subtitle()}>{(sub) => <small class="muted">{sub()}</small>}</Show>
                      </span>
                      <Show when={item.kind === 'dir' && props.onDrillDir}>
                        <button
                          type="button"
                          class="palette-drill-btn"
                          title={t('common.composer.mention.dirDrillHint')}
                          onMouseDown={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            props.onDrillDir?.(item.relPath ?? item.id);
                          }}
                        >
                          <Icon name="next" />
                        </button>
                      </Show>
                      <small
                        class={['composer-palette-meta', { 'is-accent': item.kind === 'bot' || item.kind === 'all' }]}
                      >
                        {t(mentionKindBadgeKey(item.kind))}
                      </small>
                    </div>
                  );
                }}
              </For>
            </Show>
          </div>
        </Show>
      </Show>
    </div>
  );
}
