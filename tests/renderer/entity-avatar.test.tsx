import {
  type AvatarLiveState,
  avatarPresets,
  type EntityAvatarConfig,
  presetAvatar,
  resolveBotAvatar,
  resolveFlowAvatar,
} from '@tidehand/avatar-kit';
import { createSignal } from 'solid-js';
import { RichComposerInput } from '../../src/renderer/shared/composer/RichComposerInput';
import { serializeComposerElement } from '../../src/renderer/shared/composer/composer-dom';
import { DEFAULT_APPEARANCE_PREFERENCE } from '../../src/shared/appearance';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { canEditBotAvatarForHost } from '../../src/renderer/app/remote-privilege-gates';
import { BotEditor } from '../../src/renderer/features/bots/BotEditor';
import { createPreviewRemoteClientsState } from '../../src/renderer/features/remote/remote-clients-types';
import { GroupAvatar } from '../../src/renderer/features/groups/GroupAvatar';
import { AvatarPicker, AvatarPickerPopover } from '../../src/renderer/shared/avatar/AvatarPicker';
import { EntityAvatar } from '../../src/renderer/shared/avatar/EntityAvatar';
import { createAvatarDraft } from '../../src/renderer/shared/avatar/avatar-draft';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

describe('Desktop avatars', () => {
  let view: RenderedView | undefined;
  afterEach(() => {
    view?.unmount();
    view = undefined;
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('enables avatar editing for the authorized dedicated BOT and protects other and archived BOTs', async () => {
    const [member, owner] = createPreviewRemoteClientsState('multi').hosts;
    const acl = member!.effectiveAcl!;
    acl.botModes = { mine: 'dedicated', other: 'dedicated', shared: 'chat_shared', view: 'read_only' };
    const mine = {
      id: 'mine',
      version: 1,
      name: 'Helper',
      role: 'Assistant',
      archived: false,
      updatedAt: 1,
      dedicatedPrincipalId: acl.principalId,
    };
    expect(canEditBotAvatarForHost(undefined, mine)).toBe(true);
    expect(canEditBotAvatarForHost(owner, mine)).toBe(true);
    expect(canEditBotAvatarForHost(member, mine)).toBe(true);
    expect(canEditBotAvatarForHost(member, { ...mine, id: 'view' })).toBe(false);
    expect(canEditBotAvatarForHost(member, { ...mine, id: 'revoked' })).toBe(false);
    expect(canEditBotAvatarForHost(member, { ...mine, id: 'other', dedicatedPrincipalId: 'member:other' })).toBe(false);
    expect(canEditBotAvatarForHost(member, { ...mine, archived: true })).toBe(false);
    expect(canEditBotAvatarForHost(owner, { ...mine, archived: true })).toBe(false);
    const [bot, setBot] = createSignal(mine);
    view = renderWithProviders(() => <BotEditor bot={bot()} onSave={() => {}} />, {
      remoteHost: member,
      canManage: false,
    });
    await flushUi();
    const picker = () => view!.container.querySelector<HTMLButtonElement>('.avatar-picker-cell');
    expect(picker()?.disabled).toBe(false);
    setBot({ ...mine, id: 'shared', dedicatedPrincipalId: '' });
    await flushUi();
    expect(picker()?.disabled).toBe(true);
  });

  for (const entity of ['bot', 'flow'] as const) {
    it(`renders grouped ${entity} presets with accessible selections, shuffle, reset and custom choices`, async () => {
      const defaultAvatar = presetAvatar(entity === 'bot' ? 'breaker' : 'sequence');
      const [config, setConfig] = createSignal<EntityAvatarConfig>(defaultAvatar);
      view = renderWithProviders(
        () => <AvatarPicker entity={entity} entityId="new" name="Alex" value={config()} onChange={setConfig} />,
        { language: 'zh-CN' },
      );
      await flushUi();
      const { container } = view;
      const cells = Array.from(container.querySelectorAll<HTMLButtonElement>('.avatar-picker-cell'));
      const catalog = avatarPresets(entity, 'default');
      expect(cells).toHaveLength(entity === 'bot' ? 152 : 88);
      expect(container.querySelectorAll('.avatar-picker-library section')).toHaveLength(entity === 'bot' ? 13 : 7);
      const lastLabel = '魔术师';
      expect(container.querySelectorAll('section[aria-label="人物"] .avatar-picker-cell')).toHaveLength(24);
      expect(cells.at(-1)?.getAttribute('aria-label')).toBe(lastLabel);
      expect(cells.map((cell) => cell.querySelector('svg')?.getAttribute('data-preset'))).toEqual(
        catalog.map((preset) => preset.id),
      );
      expect(cells.every((cell) => cell.getAttribute('aria-label') && cell.querySelector('path[d]'))).toBe(true);
      expect(container.querySelector('.entity-avatar-ring, .avatar-tone-chip')).toBeNull();
      expect(cells[0]?.getAttribute('aria-pressed')).toBe('true');
      cells.at(-1)?.click();
      await flushUi();
      expect(config()).toEqual(presetAvatar(entity === 'bot' ? 'person-magician' : 'f-person-magician'));
      expect(cells.at(-1)?.getAttribute('aria-pressed')).toBe('true');
      cells[0].click();
      await flushUi();
      const styleButtons = Array.from(container.querySelectorAll<HTMLButtonElement>('.avatar-picker-style-pill'));
      expect(styleButtons).toHaveLength(5);
      expect(styleButtons[0]?.getAttribute('aria-pressed')).toBe('true');
      styleButtons[1]?.click();
      await flushUi();
      const editorialCatalog = avatarPresets(entity, 'editorial');
      const editorialCells = Array.from(container.querySelectorAll<HTMLButtonElement>('.avatar-picker-cell'));
      expect(editorialCells).toHaveLength(entity === 'bot' ? 16 : 8);
      expect(container.querySelectorAll('.avatar-picker-library section')).toHaveLength(entity === 'bot' ? 2 : 1);
      expect(editorialCells.map((cell) => cell.querySelector('svg')?.getAttribute('data-preset'))).toEqual(
        editorialCatalog.map((preset) => preset.id),
      );
      const tile = editorialCells[0]!;
      const avatar = tile.querySelector<HTMLElement>('.entity-avatar')!;
      tile.dispatchEvent(new Event('pointerenter'));
      await flushUi();
      expect(avatar.dataset.hovered).toBe('true');
      expect(config()).toEqual(defaultAvatar);
      tile.dispatchEvent(new Event('pointerleave'));
      await flushUi();
      expect(avatar.dataset.hovered).toBeUndefined();
      const expectedFirstEditorial = entity === 'bot' ? 'ink-architect' : 'f-ink-blueprint';
      editorialCells[0]?.click();
      await flushUi();
      expect(config()).toEqual(presetAvatar(expectedFirstEditorial));
      expect(editorialCells[0]?.getAttribute('aria-pressed')).toBe('true');
      const [shuffleBtn, resetBtn] = container.querySelectorAll<HTMLButtonElement>('.avatar-picker-actions button');
      shuffleBtn.click();
      await flushUi();
      const shuffled = config();
      expect(shuffled.kind).toBe('preset');
      expect(shuffled.kind === 'preset' && editorialCatalog.some((preset) => preset.id === shuffled.id)).toBe(true);
      resetBtn.click();
      await flushUi();
      expect(config()).toEqual(defaultAvatar);
      expect(
        container.querySelector<HTMLButtonElement>('[data-avatar-style="default"]')?.getAttribute('aria-pressed'),
      ).toBe('true');
      const activeCells = Array.from(container.querySelectorAll<HTMLButtonElement>('.avatar-picker-cell'));
      const last = activeCells.at(-1)!;
      last.click();
      await flushUi();
      const chosen = presetAvatar(catalog.at(-1)!.id);
      expect(config()).toEqual(chosen);
      expect(last.getAttribute('aria-pressed')).toBe('true');
      const [shuffle, reset] = container.querySelectorAll<HTMLButtonElement>('.avatar-picker-actions button');
      shuffle.click();
      await flushUi();
      expect(config()).not.toEqual(chosen);
      reset.click();
      await flushUi();
      expect(config()).toEqual(defaultAvatar);

      container.querySelectorAll<HTMLButtonElement>('[role="tab"]')[1].click();
      await flushUi();
      container.querySelector<HTMLButtonElement>('.avatar-picker-emoji-btn')!.click();
      await flushUi();
      expect(config()).toMatchObject({ kind: 'emoji', version: 2 });
      container.querySelector<HTMLButtonElement>('.avatar-picker-emoji-bar button')!.click();
      await flushUi();
      expect(config()).toMatchObject({ kind: 'initials', version: 2 });
      expect(container.querySelector('.entity-avatar-initial')?.textContent).toBe('A');
    });
  }

  it('uses new defaults for stale photos and keeps group members static with one status', async () => {
    const old = { kind: 'image', tone: 'sage', assetId: 'a'.repeat(64), mimeType: 'image/webp' };
    const members = [
      { id: 'a', name: 'First', avatar: resolveBotAvatar({ id: 'a', avatar: old }) },
      { id: 'b', name: 'Second', avatar: presetAvatar('radio') },
      { id: 'c', name: 'Third', avatar: { kind: 'emoji', version: 2, emoji: '🥐', tone: 'coral' } as const },
      { id: 'd', name: 'Fourth', avatar: presetAvatar('saturn') },
    ];
    view = renderWithProviders(() => (
      <>
        <GroupAvatar members={members} size="small" state="waiting" />
        <EntityAvatar entity="flow" config={resolveFlowAvatar({ id: 'f', avatar: old })} />
        <EntityAvatar entity="bot" config={presetAvatar('saturn')} />
      </>
    ));
    await flushUi();
    const { container, bridge } = view;
    expect(bridge.calls.some(({ action }) => action === 'avatars.get')).toBe(false);
    expect(container.querySelector('[data-preset="breaker"]')).not.toBeNull();
    expect(container.querySelector('[data-preset="sequence"]')).not.toBeNull();
    expect(container.querySelectorAll('.group-avatar .entity-avatar-mini[data-state="idle"]')).toHaveLength(4);
    expect(container.querySelectorAll('.entity-avatar-badge')).toHaveLength(1);
    expect(container.querySelector('.entity-avatar-emoji')?.textContent).toBe('🥐');
    const masks = Array.from(container.querySelectorAll('clipPath[id]'));
    expect(masks.length).toBeGreaterThan(1);
    expect(new Set(masks.map((mask) => mask.id)).size).toBe(masks.length);
  });

  it('keeps the inspector picker closed in read-only mode and dismisses its portal with Escape', async () => {
    const [locked, setLocked] = createSignal(true);
    const change = vi.fn();
    view = renderWithProviders(() => (
      <AvatarPickerPopover
        entity="flow"
        entityId="f"
        disabled={locked()}
        value={presetAvatar('sequence')}
        onChange={change}
      >
        <span>Flow</span>
      </AvatarPickerPopover>
    ));
    await flushUi();
    const button = view.container.querySelector<HTMLButtonElement>('.avatar-popover-trigger')!;
    button.click();
    expect(button.disabled).toBe(true);
    setLocked(false);
    await flushUi();
    button.click();
    await flushUi();
    const panel = document.querySelector('.avatar-popover-panel');
    expect(panel?.querySelectorAll('.avatar-picker-cell')).toHaveLength(88);
    panel?.querySelector<HTMLButtonElement>('.avatar-picker-cell:nth-child(2)')?.click();
    expect(change).toHaveBeenCalledWith(presetAvatar('split'));
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await flushUi();
    expect(document.querySelector('.avatar-popover-panel')).toBeNull();
    expect(document.activeElement).toBe(button);
  });

  it('previews the next free preset but only marks user selections as changes', async () => {
    let draft!: ReturnType<typeof createAvatarDraft>;
    view = renderWithProviders(
      () => {
        draft = createAvatarDraft('bot', () => undefined);
        return <EntityAvatar entity="bot" config={draft.value()} />;
      },
      { handlers: { 'bots.list': () => [{ id: 'existing', avatar: presetAvatar('breaker') }] } },
    );
    await flushUi();
    expect(draft.value()).toEqual(presetAvatar('blue-whale'));
    expect(draft.choice()).toBeUndefined();
    draft.select(presetAvatar('breaker'));
    await flushUi();
    expect(draft.choice()).toEqual(presetAvatar('breaker'));
    expect(view.container.querySelector('svg')?.getAttribute('data-preset')).toEqual('breaker');
  });

  it('debounces activity, interrupts it immediately and returns to a static idle pose', async () => {
    const [state, setState] = createSignal<AvatarLiveState>('idle');
    view = renderWithProviders(() => <EntityAvatar entity="bot" config={presetAvatar('breaker')} state={state()} />);
    await flushUi();
    const root = view.container.querySelector<HTMLElement>('.entity-avatar')!;
    const svg = root.querySelector('svg')!;
    const idle = svg.innerHTML;
    expect(idle.length).toBeGreaterThan(0);
    setState('thinking');
    await flushUi();
    expect(root.dataset.state).toBe('idle');
    setState('waiting');
    await flushUi();
    expect(root.dataset.state).toBe('waiting');
    expect(root.querySelector('.entity-avatar-badge')).not.toBeNull();
    setState('working');
    await flushUi();
    await vi.waitFor(() => expect(root.dataset.state).toBe('working'));
    expect(root.querySelector('.entity-avatar-badge')).toBeNull();
    setState('idle');
    await flushUi();
    expect(root.dataset.state).toBe('idle');
    expect(svg.innerHTML).toBe(idle);
  });

  it('keeps activity distinguishable and stops all frame work under reduced motion', async () => {
    const observe = vi.fn();
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        observe = observe;
        disconnect() {}
      },
    );
    const [state, setState] = createSignal<AvatarLiveState>('thinking');
    view = renderWithProviders(
      () => <EntityAvatar entity="bot" config={presetAvatar('duck')} size="small" state={state()} />,
      {
        handlers: {
          'appearance.get': () => ({
            preference: { ...DEFAULT_APPEARANCE_PREFERENCE, version: 1, motion: 'reduce' },
            themes: [],
            customThemes: [],
          }),
        },
      },
    );
    await flushUi();
    const root = view.container.querySelector<HTMLElement>('.entity-avatar')!;
    await vi.waitFor(() => expect(root.dataset.state).toBe('thinking'));
    const initial = root.querySelector('svg')!.innerHTML;
    expect(root.querySelector('.entity-avatar-badge')).not.toBeNull();
    setState('working');
    await vi.waitFor(() => expect(root.dataset.state).toBe('working'));
    expect(root.querySelector('.entity-avatar-badge')).not.toBeNull();
    expect(root.querySelector('svg')!.innerHTML).not.toEqual(initial);
    expect(observe).not.toHaveBeenCalled();
  });

  it('pauses outside the viewport, reuses paths, and does not replay settled arrivals', async () => {
    let report!: (visible: boolean) => void;
    const observe = vi.fn();
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(cb: (entries: { isIntersecting: boolean }[]) => void) {
          report = (visible) => cb([{ isIntersecting: visible }]);
        }
        observe = observe;
        disconnect() {}
      },
    );
    const [state, setState] = createSignal<AvatarLiveState>('done');
    view = renderWithProviders(() => <EntityAvatar entity="bot" config={presetAvatar('radio')} state={state()} />);
    await flushUi();
    expect(observe).not.toHaveBeenCalled();
    const frames = new Map<number, FrameRequestCallback>();
    let index = 0;
    vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => {
      frames.set(++index, fn);
      return index;
    });
    vi.stubGlobal('cancelAnimationFrame', (i: number) => {
      frames.delete(i);
    });
    const step = (t: number) => {
      const batch = Array.from(frames.values());
      frames.clear();
      for (const render of batch) render(t);
    };
    const svg = view.container.querySelector('svg')!;
    setState('working');
    await vi.waitFor(() => expect(observe).toHaveBeenCalled());
    expect(frames.size).toBe(0);
    const path = svg.querySelector('path');
    const start = svg.innerHTML;
    report(true);
    step(1);
    step(101);
    expect(svg.innerHTML).not.toBe(start);
    expect(svg.querySelector('path')).toBe(path);
    report(false);
    expect(frames.size).toBe(0);
    setState('error');
    await flushUi();
    report(true);
    step(102);
    step(1120);
    expect(frames.size).toBe(0);
    expect(view.container.querySelector('.entity-avatar-badge')).not.toBeNull();
  });
  it('keeps BOT and Flow portraits atomic in editable draft references', async () => {
    const tracked = [
      { kind: 'bot' as const, id: 'b', label: 'Fox', displayText: '@Fox', start: 0, end: 4 },
      { kind: 'flow' as const, id: 'f', label: 'Job', displayText: '@Job', start: 5, end: 9 },
    ];
    const [empty, clear] = createSignal(false);
    view = renderWithProviders(() => (
      <RichComposerInput
        ariaLabel="input"
        placeholder=""
        value={empty() ? '' : '@Fox @Job'}
        trackedMentions={empty() ? [] : tracked}
        onChange={() => {}}
      />
    ));
    await flushUi();
    const editor = view.container.querySelector<HTMLElement>('[role=textbox]')!;
    expect(Array.from(editor.querySelectorAll('[data-preset]'), (el) => el.getAttribute('data-preset'))).toEqual([
      'breaker',
      'sequence',
    ]);
    expect(serializeComposerElement(editor)).toMatchObject({ text: '@Fox @Job', tracked });
    clear(true);
    await flushUi();
    expect(editor.querySelector('[data-preset]')).toBeNull();
  });

  it('supports ambient GPU breathing, row hover wake, and click poke while respecting Reduce Motion', async () => {
    let reducedMode: 'default' | 'reduce' = 'default';
    view = renderWithProviders(
      () => (
        <div>
          <div class="sidebar-row-wrap" data-testid="row">
            <EntityAvatar
              entity="bot"
              config={presetAvatar('breaker')}
              seed="bot-row"
              ambientBreath
              hoverWake
              pokeable
            />
          </div>
        </div>
      ),
      {
        handlers: {
          'appearance.get': () => ({
            preference: { ...DEFAULT_APPEARANCE_PREFERENCE, version: 1, motion: reducedMode },
            themes: [],
            customThemes: [],
          }),
        },
      },
    );
    await flushUi();
    const row = view.container.querySelector<HTMLElement>('[data-testid="row"]')!;
    const avatar = row.querySelector<HTMLElement>('.entity-avatar')!;
    const svg = avatar.querySelector('svg')!;
    const restMarkup = svg.innerHTML;

    // Ambient breath class and deterministic negative delay are attached when idle and not hovered.
    expect(avatar.classList.contains('entity-avatar-ambient-breath')).toBe(true);
    expect(avatar.style.getPropertyValue('--av-ambient-delay')).toMatch(/^-\d+ms$/);
    expect(avatar.classList.contains('entity-avatar-pokeable')).toBe(true);

    // Hovering the ancestor row wakes the idle BOT with a greeting pose and suspends GPU breath.
    row.dispatchEvent(new Event('pointerenter', { bubbles: false }));
    await flushUi();
    expect(avatar.dataset.hovered).toBe('true');
    expect(avatar.classList.contains('entity-avatar-ambient-breath')).toBe(false);
    expect(svg.innerHTML).not.toBe(restMarkup);

    // Leaving the row returns to calm rest + ambient breathing.
    row.dispatchEvent(new Event('pointerleave', { bubbles: false }));
    await flushUi();
    expect(avatar.dataset.hovered).toBeUndefined();
    expect(avatar.classList.contains('entity-avatar-ambient-breath')).toBe(true);

    // Clicking a pokeable idle avatar triggers a joy reaction without adding a done badge.
    avatar.click();
    await flushUi();
    expect(avatar.querySelector('.entity-avatar-badge')).toBeNull();
    expect(avatar.dataset.state).toBe('idle');

    // Verify Reduce Motion turns off ambient breath and pokeable affordance.
    view.unmount();
    reducedMode = 'reduce';
    view = renderWithProviders(
      () => (
        <div class="sidebar-row-wrap" data-testid="row-reduced">
          <EntityAvatar entity="bot" config={presetAvatar('breaker')} seed="bot-row" ambientBreath hoverWake pokeable />
        </div>
      ),
      {
        handlers: {
          'appearance.get': () => ({
            preference: { ...DEFAULT_APPEARANCE_PREFERENCE, version: 1, motion: reducedMode },
            themes: [],
            customThemes: [],
          }),
        },
      },
    );
    await flushUi();
    const reducedAvatar = view.container.querySelector<HTMLElement>('.entity-avatar')!;
    expect(reducedAvatar.classList.contains('entity-avatar-ambient-breath')).toBe(false);
    expect(reducedAvatar.classList.contains('entity-avatar-pokeable')).toBe(false);
  });

  it('keeps click poke working after switching emoji to preset, preserves in-flight poke on pointerleave, and pauses CSS ambient breath after 60s idle', async () => {
    vi.useFakeTimers();
    const flushFake = async () => {
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(0);
      await Promise.resolve();
    };
    try {
      const [config, setConfig] = createSignal<EntityAvatarConfig>({
        kind: 'emoji',
        version: 2,
        emoji: '🌊',
        tone: 'cobalt',
      });
      view = renderWithProviders(() => (
        <div class="sidebar-row-wrap" data-testid="switch-row">
          <EntityAvatar entity="bot" config={config()} seed="bot-switch" ambientBreath hoverWake pokeable />
        </div>
      ));
      await flushFake();

      const row = view.container.querySelector<HTMLElement>('[data-testid="switch-row"]')!;
      const avatar = row.querySelector<HTMLElement>('.entity-avatar')!;
      expect(avatar.classList.contains('entity-avatar-pokeable')).toBe(false);

      // Switch from emoji to preset after mount: onClick must still trigger poke reactively.
      setConfig(presetAvatar('breaker'));
      await flushFake();
      expect(avatar.classList.contains('entity-avatar-pokeable')).toBe(true);
      const svg = avatar.querySelector('svg')!;
      const restMarkup = svg.innerHTML;

      // Hover, click to poke, then immediately leave: in-flight poke must not be cut short.
      row.dispatchEvent(new Event('pointerenter', { bubbles: false }));
      await flushFake();
      avatar.click();
      await flushFake();
      row.dispatchEvent(new Event('pointerleave', { bubbles: false }));
      await flushFake();
      expect(svg.innerHTML).not.toBe(restMarkup);

      // Switch away to emoji and back to preset: previous pokeToken must NOT replay a false poke on mount.
      await vi.advanceTimersByTimeAsync(700);
      setConfig({ kind: 'emoji', version: 2, emoji: '🌊', tone: 'cobalt' });
      await flushFake();
      setConfig(presetAvatar('breaker'));
      await flushFake();
      const remountedSvg = avatar.querySelector('svg')!;
      expect(remountedSvg.innerHTML).toBe(restMarkup);

      // 60s of inactivity sets data-idle-paused="true" on :root for CSS ambientBreath; user input clears it.
      expect(document.documentElement.dataset.idlePaused).toBeUndefined();
      await vi.advanceTimersByTimeAsync(60_500);
      expect(document.documentElement.dataset.idlePaused).toBe('true');
      window.dispatchEvent(new Event('pointerdown'));
      expect(document.documentElement.dataset.idlePaused).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});
