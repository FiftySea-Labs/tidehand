import { it, expect, vi } from 'vitest';
import { useDesktopSessionsHub } from '../../src/renderer/features/sessions/useDesktopSessionsHub';
import { flushUi, renderWithProviders } from './render-helper';
const host = {
  hostId: 'h',
  fingerprint: 'fp',
  pairedAt: 1,
  effectiveAcl: { isOwner: true, aclVersion: 1, principalId: 'me' },
  connectionState: { kind: 'online' },
};
const row = { kind: 'bot', entityId: 'bot', sessionId: 's', title: 'Removed session' };
const snapshot = {
  items: [row],
  generatedAt: 123,
  cachedAt: Date.now(),
  expiresAt: Date.now() + 3600000,
  workspaces: [],
};
const blank = { items: [], generatedAt: 456, workspaces: [] };
function App() {
  const hub = useDesktopSessionsHub({
    hostScopeReady: () => true,
    activeRemoteHost: () => host as never,
    page: () => 'sessions',
    parts: () => ['sessions', 'bot', 'bot', 's'],
    activeHostId: () => 'h',
  });
  return (
    <section id="result">
      {hub.overview
        .data()
        ?.items.map((r) => r.title)
        .join(',') ?? 'no data'}
    </section>
  );
}
it('after valid empty and an event timeout', async () => {
  let calls = 0,
    cacheReads = 0;
  const view = renderWithProviders(() => <App />, {
    remoteHost: host as never,
    handlers: {
      'remoteClients.sessionDirectory': () => {
        cacheReads++;
        return cacheReads === 1 ? snapshot : blank;
      },
      'sessions.overview': () => {
        calls++;
        if (calls === 1) return blank;
        throw Error('RPC_TIMEOUT');
      },
    },
  });
  try {
    await flushUi();
    const label = () => view.container.querySelector('#result')?.textContent;
    await vi.waitFor(() => expect(label()).toBe(''));
    view.bridge.emit({ scopes: ['bot_sessions'] });
    await vi.waitFor(() => expect(calls).toBeGreaterThan(1));
    await flushUi();
    expect(label()).not.toContain('Removed session');
  } finally {
    view.unmount();
  }
});
