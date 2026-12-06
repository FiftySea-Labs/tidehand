import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const ROOT = resolve(import.meta.dirname, '../..');

test('LocalCapabilitiesSettings scopes domain refreshes instead of reloading all 4 domains blindly', () => {
  const source = readFileSync(resolve(ROOT, 'src/renderer/features/settings/LocalCapabilitiesSettings.tsx'), 'utf8');
  assert.match(source, /function refreshScope\(scope: LocalCapabilityScope/);
  assert.match(source, /async function runBusy\(\s*scope: LocalCapabilityScope/);
  assert.match(source, /import \{ CreateLocalTokenModal \} from '\.\/local-capabilities\/CreateLocalTokenModal'/);
  assert.match(
    source,
    /import \{ ImportBrowserCookiesModal \} from '\.\/local-capabilities\/ImportBrowserCookiesModal'/,
  );
  assert.doesNotMatch(source, /function refreshAll\(/);
});

test('RemoteSettings delegates preview fixtures and extracted sections to remote-settings submodules', () => {
  const source = readFileSync(resolve(ROOT, 'src/renderer/features/settings/RemoteSettings.tsx'), 'utf8');
  assert.match(source, /from '\.\/remote-settings\/preview-fixtures'/);
  assert.match(source, /import \{ RemoteAuditSection \} from '\.\/remote-settings\/RemoteAuditSection'/);
  assert.match(source, /import \{ RemoteClientHostsSection \} from '\.\/remote-settings\/RemoteClientHostsSection'/);
  assert.match(
    source,
    /import \{ RemoteHostTransportSection \} from '\.\/remote-settings\/RemoteHostTransportSection'/,
  );
  assert.match(
    source,
    /import \{ RemotePendingPairingsSection \} from '\.\/remote-settings\/RemotePendingPairingsSection'/,
  );
  assert.match(
    source,
    /import \{ RemotePairedDevicesSection \} from '\.\/remote-settings\/RemotePairedDevicesSection'/,
  );
  assert.match(source, /import \{ RemoteQrPairingModal \} from '\.\/remote-settings\/RemoteQrPairingModal'/);
  assert.match(source, /import \{ createRemoteSettingsActions \} from '\.\/remote-settings\/useRemoteSettingsActions'/);
  assert.doesNotMatch(source, /const PREVIEW_BOTS\b/);
  assert.doesNotMatch(source, /function createPreviewState\(/);
});
