import {
  type AvatarLiveState,
  type EntityAvatarConfig,
  entityInitial,
  FLOW_SYMBOLS,
  PIXEL_SHAPES,
  resolveBotAvatar,
  TIDEKIN_SHAPES,
} from '@tidehand/avatar-kit';
import { For, Match, Show, Switch } from 'solid-js';
import type { Bot } from '../bots/live-types';
import '../../shared/avatar/avatar.css';

/**
 * Minimalist 1–4 member miniature mosaic avatar for multi-BOT Group Chats.
 * Shares the 3-layer live status ring and cutout corner badge grammar with
 * BOT and Flow avatars so Group Chats surface waiting, error, working,
 * thinking, done, and offline states identically across Desktop.
 */
export function GroupAvatar(props: {
  members: readonly Pick<Bot, 'id' | 'name' | 'avatarColor' | 'avatar'>[];
  size?: 'small' | 'medium' | 'large';
  state?: AvatarLiveState;
}) {
  const tiles = () => props.members.slice(0, 4);
  const countClass = () => `group-avatar-count-${Math.max(1, Math.min(4, tiles().length))}`;
  const liveState = () => props.state ?? 'idle';
  const sizeClass = () => `group-avatar-${props.size ?? 'medium'}`;
  const showRing = () => {
    const s = liveState();
    return s === 'working' || s === 'thinking' || s === 'waiting' || s === 'error';
  };

  return (
    <span
      class={[
        'entity-avatar',
        'entity-avatar-group',
        'group-avatar-shell',
        sizeClass(),
        { [`group-avatar-state-${liveState()}`]: liveState() !== 'idle' },
      ]}
      data-state={liveState()}
      aria-hidden="true"
    >
      <Show when={showRing()}>
        <svg class="entity-avatar-ring" viewBox="0 0 48 48" aria-hidden="true">
          <rect class="entity-avatar-ring-track" x="2" y="2" width="44" height="44" rx="13" pathLength="100" />
          <rect class="entity-avatar-ring-arc" x="2" y="2" width="44" height="44" rx="13" pathLength="100" />
        </svg>
      </Show>
      <span class={['group-avatar', sizeClass(), countClass()]}>
        <For each={tiles()}>
          {(member) => {
            const config = resolveBotAvatar(member);
            return (
              <span class={`group-avatar-tile entity-avatar-tone-${config.tone}`}>
                <Switch fallback={<span>{entityInitial(member.name, 'B')}</span>}>
                  <Match when={config.kind === 'tidekin'}>
                    {(() => {
                      const def =
                        TIDEKIN_SHAPES[(config as Extract<EntityAvatarConfig, { kind: 'tidekin' }>).shape] ??
                        TIDEKIN_SHAPES.pebble;
                      return (
                        <svg class="group-avatar-mini-svg" viewBox="0 0 48 48" fill="currentColor" aria-hidden="true">
                          <For each={def.primitives}>
                            {(item) => (
                              <Switch>
                                <Match when={item.tag === 'path'}>
                                  <path d={(item as Extract<typeof item, { tag: 'path' }>).d} />
                                </Match>
                                <Match when={item.tag === 'circle'}>
                                  <circle
                                    cx={(item as Extract<typeof item, { tag: 'circle' }>).cx}
                                    cy={(item as Extract<typeof item, { tag: 'circle' }>).cy}
                                    r={(item as Extract<typeof item, { tag: 'circle' }>).r}
                                  />
                                </Match>
                                <Match when={item.tag === 'rect'}>
                                  <rect
                                    x={(item as Extract<typeof item, { tag: 'rect' }>).x}
                                    y={(item as Extract<typeof item, { tag: 'rect' }>).y}
                                    width={(item as Extract<typeof item, { tag: 'rect' }>).width}
                                    height={(item as Extract<typeof item, { tag: 'rect' }>).height}
                                    rx={(item as Extract<typeof item, { tag: 'rect' }>).rx}
                                  />
                                </Match>
                              </Switch>
                            )}
                          </For>
                        </svg>
                      );
                    })()}
                  </Match>
                  <Match when={config.kind === 'pixel'}>
                    {(() => {
                      const def =
                        PIXEL_SHAPES[(config as Extract<EntityAvatarConfig, { kind: 'pixel' }>).shape] ??
                        PIXEL_SHAPES['px-cat'];
                      return (
                        <svg
                          class="group-avatar-mini-svg"
                          viewBox="0 0 16 16"
                          shape-rendering="crispEdges"
                          fill="currentColor"
                          aria-hidden="true"
                        >
                          <path d={def.bodyPath} />
                        </svg>
                      );
                    })()}
                  </Match>
                  <Match when={config.kind === 'symbol'}>
                    {(() => {
                      const def =
                        FLOW_SYMBOLS[(config as Extract<EntityAvatarConfig, { kind: 'symbol' }>).symbol] ??
                        FLOW_SYMBOLS.workflow;
                      return (
                        <svg
                          class="group-avatar-mini-svg"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          stroke-width="2"
                          aria-hidden="true"
                        >
                          <For each={def.primitives}>
                            {(item) => (
                              <Show when={item.tag === 'path'}>
                                <path d={(item as Extract<typeof item, { tag: 'path' }>).d} />
                              </Show>
                            )}
                          </For>
                        </svg>
                      );
                    })()}
                  </Match>
                  <Match when={config.kind === 'emoji'}>
                    <span class="group-avatar-mini-emoji">
                      {(config as Extract<EntityAvatarConfig, { kind: 'emoji' }>).emoji}
                    </span>
                  </Match>
                </Switch>
              </span>
            );
          }}
        </For>
      </span>
      <span class="entity-avatar-badge">
        <Show when={liveState() === 'waiting'}>
          <span class="entity-avatar-badge-pulse" />
        </Show>
      </span>
    </span>
  );
}
