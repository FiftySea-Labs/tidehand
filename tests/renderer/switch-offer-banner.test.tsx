import { afterEach, describe, expect, it } from 'vitest';
import { SwitchOfferBanner } from '../../src/renderer/features/operations/SwitchOfferBanner';
import type { Run, SwitchOffer } from '../../src/shared/host';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

function makeRunWithSwitchOffer(offer: Partial<SwitchOffer>): Run {
  return {
    id: 'run-offer-1',
    status: 'failed',
    lastSeq: 1,
    text: '',
    createdAt: Date.now(),
    request: {
      requestId: 'req-offer-1',
      trigger: 'schedule',
      executor: { kind: 'bot', id: 'bot-1' },
      target: { sessionId: 'sess-1' },
      origin: { scheduleId: 'sch-1' },
    },
    error: 'MODEL_TOOL_LOOP_DETECTED',
    switchOffer: {
      routeId: 'route-md',
      routeName: 'M+D',
      fromLabel: 'MiniMax-M3.1-Flash · MiniMax (CN)',
      reason: 'MODEL_TOOL_LOOP_DETECTED',
      candidate: {
        connectionId: 'conn-ds',
        connectionName: 'DeepSeek',
        modelId: 'deepseek-flash',
        modelName: 'DeepSeek-V4.1-Flash',
        harness: 'pi',
        selection: { kind: 'direct', connectionId: 'conn-ds', modelId: 'deepseek-flash' },
        crossConnection: true,
        requiresHandoff: true,
      },
      alternatives: [],
      ...offer,
    },
  };
}

describe('SwitchOfferBanner', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    view?.unmount();
    view = undefined;
  });

  it('renders accurate lead copy for autoFallback off, handoff_policy, mid_turn_output, and fallback_limit', async () => {
    const cases: Array<{ offer: Partial<SwitchOffer>; expected: RegExp }> = [
      { offer: { autoFallbackEnabled: false }, expected: /Auto-fallback is off.*M\+D/ },
      {
        offer: { autoFallbackEnabled: true, autoFallbackBlockedReason: 'handoff_policy' },
        expected: /data-transfer confirmation.*M\+D/,
      },
      {
        offer: { autoFallbackEnabled: true, autoFallbackBlockedReason: 'mid_turn_output' },
        expected: /Partial output was already sent.*M\+D/,
      },
      {
        offer: { autoFallbackEnabled: true, autoFallbackBlockedReason: 'fallback_limit' },
        expected: /stopped mid-run before auto-fallback.*M\+D/,
      },
    ];

    for (const tc of cases) {
      view?.unmount();
      view = renderWithProviders(() => <SwitchOfferBanner run={makeRunWithSwitchOffer(tc.offer)} />);
      await flushUi();
      const lead = view.container.querySelector('.switch-offer-lead');
      expect(lead?.textContent ?? '').toMatch(tc.expected);
    }
  });
});
