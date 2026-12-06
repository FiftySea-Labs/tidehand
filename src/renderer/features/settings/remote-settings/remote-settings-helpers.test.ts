import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createPreviewState, PREVIEW_BOTS } from './preview-fixtures';
import {
  applyPreviewDecidePairing,
  applyPreviewSaveDeviceAcl,
  buildPairingDecisionPayload,
  hasSensitivePairingBotSelected,
  parseCustomDirectEndpoints,
} from './preview-mutations';

describe('remote-settings helpers and preview mutations', () => {
  it('parses comma- and newline-separated custom direct endpoints cleanly', () => {
    assert.deepEqual(parseCustomDirectEndpoints(' mac.tail.ts.net:49218, \n 100.64.0.2:49218 , , '), [
      'mac.tail.ts.net:49218',
      '100.64.0.2:49218',
    ]);
    assert.deepEqual(parseCustomDirectEndpoints('   '), []);
  });

  it('detects sensitive BOT selection only for non-owner new member pairing drafts', () => {
    const bots = [
      { id: 'b-safe', name: 'Safe', permissionPolicy: 'ask' as const },
      { id: 'b-ws', name: 'Workspace', workspacePath: '/tmp/ws', permissionPolicy: 'ask' as const },
      { id: 'b-trust', name: 'Trusted', permissionPolicy: 'trusted' as const },
    ];
    assert.equal(
      hasSensitivePairingBotSelected(
        { role: 'owner', targetPrincipalId: '__new__', newMemberName: '', grantedBotIds: ['b-trust'] },
        bots,
      ),
      false,
    );
    assert.equal(
      hasSensitivePairingBotSelected(
        { role: 'family', targetPrincipalId: 'member:1', newMemberName: '', grantedBotIds: ['b-trust'] },
        bots,
      ),
      false,
    );
    assert.equal(
      hasSensitivePairingBotSelected(
        { role: 'family', targetPrincipalId: '__new__', newMemberName: 'Alex', grantedBotIds: ['b-safe'] },
        bots,
      ),
      false,
    );
    assert.equal(
      hasSensitivePairingBotSelected(
        { role: 'family', targetPrincipalId: '__new__', newMemberName: 'Alex', grantedBotIds: ['b-ws'] },
        bots,
      ),
      true,
    );
  });

  it('builds pairing decision RPC payloads for owner, existing member, and new member roles', () => {
    assert.deepEqual(
      buildPairingDecisionPayload(
        'req-1',
        true,
        { role: 'owner', targetPrincipalId: '__new__', newMemberName: '', grantedBotIds: [] },
        'iPhone',
      ),
      { requestId: 'req-1', approve: true },
    );

    assert.deepEqual(
      buildPairingDecisionPayload(
        'req-2',
        true,
        { role: 'family', targetPrincipalId: 'member:existing', newMemberName: '', grantedBotIds: ['b1'] },
        'iPad',
      ),
      { requestId: 'req-2', approve: true, principalId: 'member:existing' },
    );

    assert.deepEqual(
      buildPairingDecisionPayload(
        'req-3',
        true,
        { role: 'viewer', targetPrincipalId: '__new__', newMemberName: '  Guest  ', grantedBotIds: ['b1', 'b2'] },
        'iPad',
      ),
      {
        requestId: 'req-3',
        approve: true,
        newPrincipal: {
          displayName: 'Guest',
          preset: 'viewer',
          bots: { grants: { b1: 'read_only', b2: 'read_only' } },
        },
      },
    );
  });

  it('applies preview pairing approval and ACL save mutations cleanly', () => {
    const initial = createPreviewState();
    const withPending = {
      ...initial,
      pendingPairings: [
        {
          requestId: 'req-p1',
          source: 'relay' as const,
          deviceId: 'dev-new',
          deviceName: 'Family iPad',
          platform: 'ios',
          verifyCode: '123-456',
          replacesExisting: false,
          createdAt: 1000,
          expiresAt: 60_000,
        },
      ],
    };
    const approved = applyPreviewDecidePairing(
      withPending,
      'req-p1',
      true,
      {
        role: 'family',
        targetPrincipalId: '__new__',
        newMemberName: 'Sam',
        grantedBotIds: [PREVIEW_BOTS[0]!.id],
      },
      2000,
    );
    assert.equal(approved.pendingPairings.length, 0);
    assert.equal(approved.devices[0]?.id, 'dev-new');
    assert.equal(approved.devices[0]?.principalId, 'member:preview-2000');
    assert.ok(approved.principals.some((p) => p.id === 'member:preview-2000' && p.displayName === 'Sam'));

    const reassigned = applyPreviewSaveDeviceAcl(approved, approved.devices[0]!, { assignPrincipalId: 'owner' }, 3000);
    assert.equal(reassigned.devices[0]?.principalId, 'owner');
  });
});
