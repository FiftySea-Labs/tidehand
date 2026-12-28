import { afterEach, describe, expect, it } from 'vitest';
import { ModelPicker } from '../../src/renderer/features/settings/ModelPicker';
import { ProviderDetail } from '../../src/renderer/features/settings/ProviderDetail';
import { RouteFlowMap } from '../../src/renderer/features/settings/RouteFlowMap';
import type { ModelDirectory } from '../../src/renderer/features/settings/model-types';
import { flushUi, renderWithProviders } from './render-helper';

function makeAntigravityDirectory(now: number): ModelDirectory {
  return {
    connections: [
      {
        id: 'conn-agy',
        version: 1,
        name: 'Google · Antigravity',
        kind: 'antigravity',
        authMode: 'local',
        enabled: true,
        identityEpoch: 1,
        hasCredential: false,
        configStatus: 'passed',
        catalogStatus: 'passed',
        authStatus: 'passed',
        reportsQuota: true,
        quota: {
          observedAt: now - 60_000,
          credits: false,
          blocked: false,
          windows: [
            {
              remaining: 88.5,
              minutes: 300,
              resetsAt: now + 2 * 3_600_000,
              label: 'Gemini 5h',
              pool: 'gemini',
            },
            {
              remaining: 97.3,
              minutes: 10_080,
              resetsAt: now + 6 * 86_400_000,
              label: 'Gemini 7d',
              pool: 'gemini',
            },
            {
              remaining: 100,
              minutes: 300,
              label: 'Claude/GPT 5h',
              pool: 'claude_gpt',
            },
            {
              remaining: 100,
              minutes: 10_080,
              label: 'Claude/GPT 7d',
              pool: 'claude_gpt',
            },
          ],
        },
      },
    ],
    models: [
      {
        id: 'claude-opus-5-5',
        connectionId: 'conn-agy',
        name: 'Claude Opus 5.5',
        modelKey: 'antigravity/claude-opus-5-5',
        available: true,
        tools: true,
      },
      {
        id: 'gemini-pro-orchestrator-argon',
        connectionId: 'conn-agy',
        name: 'Orchestrator (Argon)',
        modelKey: 'antigravity/gemini-pro-orchestrator-argon',
        available: true,
        tools: true,
      },
      {
        id: 'gemini-pro-orchestrator',
        connectionId: 'conn-agy',
        name: 'Orchestrator (Carbon)',
        modelKey: 'antigravity/gemini-pro-orchestrator',
        available: true,
        tools: true,
      },
      {
        id: 'claude-sonnet-5-5',
        connectionId: 'conn-agy',
        name: 'Claude Sonnet 5.5',
        modelKey: 'antigravity/claude-sonnet-5-5',
        available: true,
        tools: true,
      },
      {
        id: 'gemini-pro-orchestrator-neon',
        connectionId: 'conn-agy',
        name: 'Orchestrator (Neon)',
        modelKey: 'antigravity/gemini-pro-orchestrator-neon',
        available: true,
        tools: true,
      },
    ],
    routes: [
      {
        id: 'route-claude-first',
        version: 1,
        name: 'Claude Primary Route',
        kind: 'modelRoute',
        strategy: 'order',
        autoFallback: true,
        enabled: true,
        candidates: [
          { connectionId: 'conn-agy', modelId: 'claude-opus-5-5', enabled: true },
          { connectionId: 'conn-agy', modelId: 'gemini-pro-orchestrator-argon', enabled: true },
        ],
      },
      {
        id: 'route-agy-pool',
        version: 1,
        name: 'Antigravity Pool',
        kind: 'providerRoute',
        strategy: 'order',
        automatic: false,
        autoFallback: true,
        enabled: true,
        candidates: [{ connectionId: 'conn-agy', enabled: true }],
      },
    ],
  };
}

let unmount: (() => void) | undefined;

afterEach(() => {
  unmount?.();
  unmount = undefined;
});

describe('Model-scoped Antigravity quota display', () => {
  it('displays separate Gemini and Claude/GPT pool percentages in ModelPicker across direct, providerRoute, and modelRoute views', async () => {
    const now = Date.now();
    const directory = makeAntigravityDirectory(now);

    const rendered = renderWithProviders(
      () => (
        <ModelPicker
          label="Model"
          emptyLabel="Default"
          autoOpen={true}
          selection={{ kind: 'direct', connectionId: 'conn-agy', modelId: 'claude-opus-5-5' }}
          onChange={() => {}}
        />
      ),
      {
        handlers: {
          'models.list': () => directory,
        },
      },
    );
    unmount = rendered.unmount;
    await flushUi(4);

    const readRowQuotas = () => {
      const map = new Map<string, string | undefined>();
      for (const row of rendered.container.querySelectorAll('.picker-option-row')) {
        const name = row.querySelector('strong')?.textContent?.trim();
        const pct = row.querySelector('.picker-option-end small')?.textContent?.trim();
        if (name) map.set(name, pct);
      }
      return map;
    };

    // Direct Antigravity connection view: Claude models must show 100%, Gemini Orchestrator models 89%.
    const directQuotas = readRowQuotas();
    expect(directQuotas.get('Claude Opus 5.5')).toBe('100%');
    expect(directQuotas.get('Claude Sonnet 5.5')).toBe('100%');
    expect(directQuotas.get('Orchestrator (Argon)')).toBe('89%');
    expect(directQuotas.get('Orchestrator (Carbon)')).toBe('89%');
    expect(directQuotas.get('Orchestrator (Neon)')).toBe('89%');

    // Switch to providerRoute source ("Antigravity Pool") — still scoped per model row.
    const sourceButtons = [...rendered.container.querySelectorAll<HTMLButtonElement>('.picker-source-btn')];
    const poolBtn = sourceButtons.find((btn) => btn.textContent?.includes('Antigravity Pool'));
    expect(poolBtn).toBeTruthy();
    poolBtn!.click();
    await flushUi(2);

    const providerRouteQuotas = readRowQuotas();
    expect(providerRouteQuotas.get('Claude Opus 5.5')).toBe('100%');
    expect(providerRouteQuotas.get('Orchestrator (Argon)')).toBe('89%');

    // Switch to smart routes tab ("Claude Primary Route" starts with Claude Opus 5.5 → 100%).
    const routesBtn = sourceButtons.find((btn) => btn.classList.contains('is-route-tab'));
    expect(routesBtn).toBeTruthy();
    routesBtn!.click();
    await flushUi(2);

    const modelRouteQuotas = readRowQuotas();
    expect(modelRouteQuotas.get('Claude Primary Route')).toBe('100%');
  });

  it('scopes modelRoute source quotas by candidate modelId while keeping providerRoute sources connection-wide in RouteFlowMap', async () => {
    const now = Date.now();
    const directory = makeAntigravityDirectory(now);

    const rendered = renderWithProviders(
      () => <RouteFlowMap catalog={directory} routes={directory.routes} onSelectRoute={() => {}} />,
      {},
    );
    unmount = rendered.unmount;
    await flushUi(2);

    const sourceNodes = [...rendered.container.querySelectorAll('.route-flow-source')].map((el) => ({
      label: el.querySelector('.route-flow-label span')?.textContent?.trim(),
      pct: el.querySelector('small')?.textContent?.trim(),
    }));

    expect(sourceNodes).toContainEqual({
      label: 'Claude Opus 5.5 · Google · Antigravity',
      pct: '100%',
    });
    expect(sourceNodes).toContainEqual({
      label: 'Orchestrator (Argon) · Google · Antigravity',
      pct: '89%',
    });
    expect(sourceNodes).toContainEqual({
      label: 'Google · Antigravity',
      pct: '89%',
    });
  });

  it('uses the first connection matching pool in multi-connection providerRoute and omits % when a model pool is absent', async () => {
    const now = Date.now();
    const base = makeAntigravityDirectory(now);
    const directory: ModelDirectory = {
      connections: [
        {
          ...base.connections[0]!,
          id: 'conn-agy-gemini-only',
          name: 'Antigravity Account A',
          quota: {
            observedAt: now - 30_000,
            credits: false,
            blocked: false,
            windows: [
              {
                remaining: 72.4,
                minutes: 300,
                resetsAt: now + 3_600_000,
                label: 'Gemini 5h',
                pool: 'gemini',
              },
            ],
          },
        },
        {
          ...base.connections[0]!,
          id: 'conn-agy-b',
          name: 'Antigravity Account B',
          quota: {
            observedAt: now - 30_000,
            credits: false,
            blocked: false,
            windows: [
              { remaining: 15, minutes: 300, resetsAt: now + 3_600_000, label: 'Gemini 5h', pool: 'gemini' },
              { remaining: 94, minutes: 300, resetsAt: now + 3_600_000, label: 'Claude/GPT 5h', pool: 'claude_gpt' },
            ],
          },
        },
      ],
      models: [
        {
          id: 'claude-opus-5-5',
          connectionId: 'conn-agy-gemini-only',
          name: 'Claude Opus 5.5',
          modelKey: 'antigravity/claude-opus-5-5',
          available: true,
          tools: true,
        },
        {
          id: 'gemini-pro-orchestrator-argon',
          connectionId: 'conn-agy-gemini-only',
          name: 'Orchestrator (Argon)',
          modelKey: 'antigravity/gemini-pro-orchestrator-argon',
          available: true,
          tools: true,
        },
        {
          id: 'claude-opus-5-5',
          connectionId: 'conn-agy-b',
          name: 'Claude Opus 5.5',
          modelKey: 'antigravity/claude-opus-5-5',
          available: true,
          tools: true,
        },
        {
          id: 'gemini-pro-orchestrator-argon',
          connectionId: 'conn-agy-b',
          name: 'Orchestrator (Argon)',
          modelKey: 'antigravity/gemini-pro-orchestrator-argon',
          available: true,
          tools: true,
        },
      ],
      routes: [
        {
          id: 'route-agy-multi',
          version: 1,
          name: 'Antigravity Merged',
          kind: 'providerRoute',
          strategy: 'order',
          automatic: true,
          autoFallback: true,
          enabled: true,
          candidates: [
            { connectionId: 'conn-agy-gemini-only', enabled: true },
            { connectionId: 'conn-agy-b', enabled: true },
          ],
        },
      ],
    };

    const rendered = renderWithProviders(
      () => (
        <ModelPicker
          label="Model"
          emptyLabel="Default"
          autoOpen={true}
          selection={{ kind: 'providerRoute', routeId: 'route-agy-multi', modelKey: 'antigravity/claude-opus-5-5' }}
          onChange={() => {}}
        />
      ),
      {
        handlers: {
          'models.list': () => directory,
        },
      },
    );
    unmount = rendered.unmount;
    await flushUi(4);

    const rowQuotas = new Map<string, string | undefined>();
    for (const row of rendered.container.querySelectorAll('.picker-option-row')) {
      const name = row.querySelector('strong')?.textContent?.trim();
      const pct = row.querySelector('.picker-option-end small')?.textContent?.trim();
      if (name) rowQuotas.set(name, pct);
    }

    // First source (`conn-agy-gemini-only`) only carries a Gemini window (72.4% → 72%):
    // Gemini models display 72%, while Claude models omit `%` instead of leaking Gemini's 72%.
    expect(rowQuotas.get('Orchestrator (Argon)')).toBe('72%');
    expect(rowQuotas.get('Claude Opus 5.5')).toBeUndefined();
  });

  it('omits % for balance-only DeepSeek API connections in ModelPicker and RouteFlowMap, and renders real monetary balance in ProviderDetail', async () => {
    const now = Date.now();
    const deepSeekConn = {
      id: 'conn-ds',
      version: 1,
      name: 'DeepSeek',
      kind: 'pi' as const,
      presetId: 'deepseek',
      baseUrl: 'https://api.deepseek.com/v1',
      enabled: true,
      identityEpoch: 1,
      hasCredential: true,
      configStatus: 'passed' as const,
      catalogStatus: 'passed' as const,
      authStatus: 'unverified' as const,
      reportsQuota: true,
      quota: {
        observedAt: now - 15_000,
        credits: true,
        blocked: false,
        windows: [],
        balances: [{ currency: 'CNY', amount: 42.5, toppedUp: 32.5, granted: 10 }],
      },
    };
    const directory: ModelDirectory = {
      connections: [deepSeekConn],
      models: [
        {
          id: 'deepseek-chat',
          connectionId: 'conn-ds',
          name: 'DeepSeek Chat',
          modelKey: 'deepseek/deepseek-chat',
          available: true,
          tools: true,
        },
      ],
      routes: [
        {
          id: 'route-ds',
          version: 1,
          name: 'DeepSeek Route',
          kind: 'modelRoute',
          strategy: 'order',
          autoFallback: true,
          enabled: true,
          candidates: [{ connectionId: 'conn-ds', modelId: 'deepseek-chat', enabled: true }],
        },
      ],
    };

    const picker = renderWithProviders(
      () => (
        <ModelPicker
          label="Model"
          emptyLabel="Default"
          autoOpen={true}
          selection={{ kind: 'direct', connectionId: 'conn-ds', modelId: 'deepseek-chat' }}
          onChange={() => {}}
        />
      ),
      { handlers: { 'models.list': () => directory } },
    );
    unmount = picker.unmount;
    await flushUi(4);

    const dsRow = [...picker.container.querySelectorAll('.picker-option-row')].find((row) =>
      row.querySelector('strong')?.textContent?.includes('DeepSeek Chat'),
    );
    expect(dsRow).toBeTruthy();
    expect(dsRow?.querySelector('.picker-option-end small')).toBeNull();
    expect(dsRow?.textContent).not.toContain('100%');
    picker.unmount();

    const map = renderWithProviders(
      () => <RouteFlowMap catalog={directory} routes={directory.routes} onSelectRoute={() => {}} />,
      {},
    );
    unmount = map.unmount;
    await flushUi(2);
    const sourceNode = map.container.querySelector('.route-flow-source');
    expect(sourceNode?.querySelector('small')).toBeNull();
    expect(sourceNode?.textContent).not.toContain('100%');
    map.unmount();

    const detail = renderWithProviders(
      () => <ProviderDetail connection={deepSeekConn} catalog={directory} onEdit={() => {}} onAddModel={() => {}} />,
      {
        handlers: {
          'models.runtimesInventory': () => ({ tools: [], platform: 'darwin', arch: 'arm64' }),
        },
      },
    );
    unmount = detail.unmount;
    await flushUi(4);

    expect(detail.container.textContent).toContain('Account balance');
    expect(detail.container.textContent).toContain('¥42.50');
    expect(detail.container.textContent).toContain('Topped up ¥32.50 · Granted ¥10.00');
    expect(detail.container.textContent).toContain('Refresh balance');
    expect(detail.container.textContent).not.toContain('100%');
    expect(detail.container.querySelector('.quota-bar')).toBeNull();
    detail.unmount();

    // Failed-auth connection with depleted stale balance must mark amount `.quota-low` and skip passive auto-refresh.
    const failedDepletedConn = {
      ...deepSeekConn,
      authStatus: 'failed' as const,
      quotaStale: true,
      quota: {
        observedAt: now - 3_600_000,
        credits: false,
        blocked: true,
        accountBlocked: true,
        windows: [],
        balances: [{ currency: 'CNY', amount: 0 }],
      },
    };
    const failedDetail = renderWithProviders(
      () => (
        <ProviderDetail
          connection={failedDepletedConn}
          catalog={{ ...directory, connections: [failedDepletedConn] }}
          onEdit={() => {}}
          onAddModel={() => {}}
        />
      ),
      {
        handlers: {
          'models.runtimesInventory': () => ({ tools: [], platform: 'darwin', arch: 'arm64' }),
        },
      },
    );
    unmount = failedDetail.unmount;
    await flushUi(4);

    const amountEl = failedDetail.container.querySelector('.quota-balance-amount.quota-low');
    expect(amountEl).toBeTruthy();
    expect(amountEl?.textContent).toContain('¥0.00');
    expect(failedDetail.bridge.calls.filter((c) => c.action === 'models.refreshQuota')).toHaveLength(0);
  });

  it('toggles aria-expanded, scrolls into view honoring reduced motion, and cancels pending rAF on close/unmount', async () => {
    const now = Date.now();
    const directory = makeAntigravityDirectory(now);
    const picker = renderWithProviders(
      () => <ModelPicker label="Override model" emptyLabel="Follow executor model" onChange={() => {}} />,
      { handlers: { 'models.list': () => directory } },
    );
    unmount = picker.unmount;
    await flushUi(4);

    const trigger = picker.container.querySelector<HTMLButtonElement>('.model-picker-trigger');
    expect(trigger).toBeTruthy();
    expect(trigger?.getAttribute('aria-expanded')).toBe('false');
    expect(picker.container.querySelector('.model-picker-panel')).toBeNull();

    const scrollCalls: ScrollIntoViewOptions[] = [];
    const origScrollIntoView = HTMLElement.prototype.scrollIntoView;
    const origRaf = globalThis.requestAnimationFrame;
    const origCancelRaf = globalThis.cancelAnimationFrame;
    const prevMotionAttr = document.documentElement.getAttribute('data-motion');
    let nextFrameId = 1;
    const queuedFrames = new Map<number, FrameRequestCallback>();
    const cancelledIds: number[] = [];

    const flushRaf = () => {
      const entries = [...queuedFrames.entries()];
      queuedFrames.clear();
      for (const [, cb] of entries) cb(performance.now());
    };

    HTMLElement.prototype.scrollIntoView = (arg?: boolean | ScrollIntoViewOptions) => {
      scrollCalls.push(typeof arg === 'object' && arg ? arg : {});
    };
    globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => {
      const id = nextFrameId++;
      queuedFrames.set(id, cb);
      return id;
    };
    globalThis.cancelAnimationFrame = (id: number) => {
      cancelledIds.push(id);
      queuedFrames.delete(id);
    };
    try {
      // Normal expand schedules smooth scroll-into-view.
      document.documentElement.removeAttribute('data-motion');
      trigger?.click();
      await flushUi(1);
      expect(trigger?.getAttribute('aria-expanded')).toBe('true');
      expect(picker.container.querySelector('.model-picker-panel')).toBeTruthy();
      flushRaf();
      expect(scrollCalls).toHaveLength(1);
      expect(scrollCalls[0]).toEqual({ block: 'nearest', behavior: 'smooth' });

      // Closing immediately before rAF runs cancels the pending frame deterministically.
      trigger?.click();
      await flushUi(1);
      expect(trigger?.getAttribute('aria-expanded')).toBe('false');
      trigger?.click();
      await flushUi(1);
      const pendingId = nextFrameId - 1;
      trigger?.click();
      await flushUi(1);
      expect(cancelledIds).toContain(pendingId);
      flushRaf();
      expect(scrollCalls).toHaveLength(1);

      // Reduced motion uses auto scroll behavior.
      document.documentElement.setAttribute('data-motion', 'reduce');
      trigger?.click();
      await flushUi(1);
      flushRaf();
      expect(scrollCalls).toHaveLength(2);
      expect(scrollCalls[1]).toEqual({ block: 'nearest', behavior: 'auto' });

      // Pressing Escape while open and focus remains on the trigger closes the panel without bubbling to parent modals.
      let parentSawEscape = false;
      const onParentKeyDown = (e: KeyboardEvent) => {
        if (e.key === 'Escape') parentSawEscape = true;
      };
      picker.container.addEventListener('keydown', onParentKeyDown);
      trigger?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await flushUi(1);
      picker.container.removeEventListener('keydown', onParentKeyDown);
      expect(trigger?.getAttribute('aria-expanded')).toBe('false');
      expect(parentSawEscape).toBe(false);

      // Unmounting with a pending rAF cancels it via onCleanup without firing scrollIntoView.
      trigger?.click();
      await flushUi(1);
      const unmountFrameId = nextFrameId - 1;
      picker.unmount();
      unmount = undefined;
      expect(cancelledIds).toContain(unmountFrameId);
      flushRaf();
      expect(scrollCalls).toHaveLength(2);
    } finally {
      HTMLElement.prototype.scrollIntoView = origScrollIntoView;
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCancelRaf;
      if (prevMotionAttr === null) document.documentElement.removeAttribute('data-motion');
      else document.documentElement.setAttribute('data-motion', prevMotionAttr);
    }
  });
});
