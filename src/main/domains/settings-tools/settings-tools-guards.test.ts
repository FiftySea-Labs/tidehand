import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DEFAULT_APPEARANCE_PREFERENCE } from '../../../shared/appearance';
import { HostError } from '../../../shared/host';
import { assertNoSecretFields, stripAppearanceVersion, summarizePatchKeys } from './guards';
import { SETTINGS_TOOL_NAMES, SETTINGS_TOOL_SPECS, TIER0_OWNER_UI_SECTIONS } from './specs';

describe('settings-tools guards and specs', () => {
  it('rejects nested secret-like field names while allowing clean settings payloads', () => {
    assert.doesNotThrow(() =>
      assertNoSecretFields({
        mode: 'dark',
        accent: 'coral',
        nested: [{ label: 'compact', enabled: true }],
      }),
    );

    assert.throws(
      () => assertNoSecretFields({ apiKey: 'sk-test' }),
      (err: unknown) => err instanceof HostError && err.code === 'SETTINGS_SECRET_FIELD_FORBIDDEN',
    );
    assert.throws(
      () => assertNoSecretFields({ items: [{ auth: { bearer_token: 'abc' } }] }),
      (err: unknown) => err instanceof HostError && err.code === 'SETTINGS_SECRET_FIELD_FORBIDDEN',
    );
    assert.throws(
      () => assertNoSecretFields({ nested: { privateKey: 'pem' } }),
      (err: unknown) => err instanceof HostError && err.code === 'SETTINGS_SECRET_FIELD_FORBIDDEN',
    );
  });

  it('summarizes up to 3 patch keys and strips appearance version cleanly', () => {
    assert.equal(
      summarizePatchKeys('appearance', { mode: 'dark', accent: 'coral' }),
      'appearance: mode="dark", accent="coral"',
    );
    assert.equal(
      summarizePatchKeys('notifications', { a: true, b: false, c: true, d: false }),
      'notifications: a=true, b=false, c=true, +1 more',
    );

    const stripped = stripAppearanceVersion(DEFAULT_APPEARANCE_PREFERENCE);
    assert.equal('version' in stripped, false);
    assert.equal(stripped.mode, DEFAULT_APPEARANCE_PREFERENCE.mode);
  });

  it('keeps all 4 settings tools deferred and maps owner-UI-only sections deterministically', () => {
    assert.equal(SETTINGS_TOOL_SPECS.length, 4);
    assert.deepEqual([...SETTINGS_TOOL_NAMES].sort(), [
      'app_capabilities',
      'app_settings_reset',
      'app_settings_update',
      'open_settings_link',
    ]);
    for (const spec of SETTINGS_TOOL_SPECS) {
      assert.equal(spec.exposure, 'deferred');
      assert.equal(spec.domain, 'settings');
    }
    assert.equal(TIER0_OWNER_UI_SECTIONS.models, 'models');
    assert.equal(TIER0_OWNER_UI_SECTIONS.computer_use, 'browser');
    assert.equal(Object.hasOwn(TIER0_OWNER_UI_SECTIONS, 'constructor'), false);
  });
});
