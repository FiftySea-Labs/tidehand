import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import {
  formatRuntimeEnvironmentContext,
  normalizeAutoCompactThreshold,
  normalizePermissionPolicy,
  parseHistoryAfterBound,
  sanitizeContextRefsInput,
} from '../src/main/domains/bots/types';
import { markFlowEarlyExit, recordFlowStep } from '../src/main/domains/flows/step-outcome';
import { validateFlowDefinition } from '../src/main/domains/flows';

const ROOT = resolve(import.meta.dirname, '..');

test('LocalCapabilitiesSettings scopes domain refreshes instead of reloading all 4 domains blindly', () => {
  const source = readFileSync(resolve(ROOT, 'src/renderer/features/settings/LocalCapabilitiesSettings.tsx'), 'utf8');
  assert.match(source, /function refreshScope\(scope: LocalCapabilityScope/);
  assert.match(source, /async function runBusy\(\s*scope: LocalCapabilityScope/);
  assert.match(source, /import \{ CreateLocalTokenModal \} from '\.\/local-capabilities\/CreateLocalTokenModal'/);
  assert.match(
    source,
    /import \{ ImportBrowserCookiesModal \} from '\.\/local-capabilities\/ImportBrowserCookiesModal'/,
  );
  // Ensure the blanket 4-domain refresh helper is gone.
  assert.doesNotMatch(source, /function refreshAll\(/);
});

test('RemoteSettings delegates preview fixtures and extracted sections to remote-settings submodules', () => {
  const source = readFileSync(resolve(ROOT, 'src/renderer/features/settings/RemoteSettings.tsx'), 'utf8');
  assert.match(source, /from '\.\/remote-settings\/preview-fixtures'/);
  assert.match(source, /import \{ RemoteAuditSection \} from '\.\/remote-settings\/RemoteAuditSection'/);
  assert.match(source, /import \{ RemoteClientHostsSection \} from '\.\/remote-settings\/RemoteClientHostsSection'/);
  assert.match(source, /import \{ RemoteQrPairingModal \} from '\.\/remote-settings\/RemoteQrPairingModal'/);
  assert.doesNotMatch(source, /const PREVIEW_BOTS\b/);
  assert.doesNotMatch(source, /function createPreviewState\(/);
});

test('flows and bots submodules preserve public domain helper contracts', () => {
  assert.equal(typeof validateFlowDefinition, 'function');
  assert.equal(typeof recordFlowStep, 'function');
  assert.equal(typeof markFlowEarlyExit, 'function');

  assert.equal(normalizePermissionPolicy(undefined), 'workspace_auto');
  assert.equal(normalizeAutoCompactThreshold(0.755), 0.76);
  assert.equal(parseHistoryAfterBound('2h') !== undefined, true);
  assert.deepEqual(
    sanitizeContextRefsInput([
      { kind: 'file', id: 'src/index.ts', label: 'index.ts' },
      { kind: 'invalid', id: 'nope' },
    ]),
    [{ kind: 'file', id: 'src/index.ts', label: 'index.ts' }],
  );
  const envLines = formatRuntimeEnvironmentContext(
    {
      id: 'run-1',
      request: {
        kind: 'bot',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-1' },
        input: {},
      },
      status: 'running',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    } as Parameters<typeof formatRuntimeEnvironmentContext>[0],
    Date.UTC(2026, 11, 6, 12, 0, 0),
    '2026-12-06',
  );
  assert.ok(envLines.length >= 1 && envLines[0]!.includes('2026-12-06'));
});
