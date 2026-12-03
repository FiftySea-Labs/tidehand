import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import { formatHostError } from '@tidehand/i18n';
import { evaluateRemoteGuardrail } from '../src/main/remote/guardrails';
import type { Item, Store } from '../src/shared/host';

const ROOT = resolve(import.meta.dirname, '..');

function createStubStore(): Store {
  return {
    get: <T extends Item>() => undefined as T | undefined,
    list: <T extends Item>() => [] as T[],
    put: <T extends Item>(_s: string, item: T) => item,
    remove: () => {},
    transaction: <T>(fn: () => T) => fn(),
  };
}

describe('Remote L1 high-risk confirmation parity and human-readable error copy', () => {
  it('passes evaluateRemoteGuardrail when confirmedHighRisk is present and blocks when omitted', () => {
    const store = createStubStore();
    const device = { deviceId: 'desk-1', deviceName: 'Desktop', principalId: 'owner' } as never;

    const blocked = evaluateRemoteGuardrail(
      store,
      'conversations.delete',
      { botId: 'b1', sessionId: 's1', confirmed: true },
      device,
    );
    assert.equal(blocked.allowed, false);
    if (!blocked.allowed) assert.equal(blocked.code, 'HIGH_RISK_CONFIRMATION_REQUIRED');

    const allowed = evaluateRemoteGuardrail(
      store,
      'conversations.delete',
      { botId: 'b1', sessionId: 's1', confirmed: true, confirmedHighRisk: true },
      device,
    );
    assert.equal(allowed.allowed, true);
  });

  it('wires confirmedHighRisk: true across all Desktop renderer L1 high-risk call sites', () => {
    const files = [
      'src/renderer/features/bots/SessionPopover.tsx',
      'src/renderer/features/groups/GroupSessionPopover.tsx',
      'src/renderer/features/bots/BotPage.tsx',
      'src/renderer/features/bots/SecondarySessionPane.tsx',
      'src/renderer/features/bots/RewindPreviewModal.tsx',
      'src/renderer/shared/execution/TurnChangesCard.tsx',
      'src/renderer/shared/execution/InlineAttentionCard.tsx',
      'src/renderer/features/operations/DesktopAttention.tsx',
      'src/renderer/shared/inspector/InspectorCapabilities.tsx',
      'src/renderer/features/settings/McpSettings.tsx',
      'src/renderer/features/settings/SkillSettings.tsx',
    ];
    for (const rel of files) {
      const src = readFileSync(resolve(ROOT, rel), 'utf8');
      assert.match(
        src,
        /confirmedHighRisk:\s*true/,
        `${rel} must pass confirmedHighRisk: true for L1 remote guardrail`,
      );
    }
  });

  it('localizes all remote guardrail and ACL error codes in EN and ZH-CN without generic fallback', () => {
    const codes = [
      'HIGH_RISK_CONFIRMATION_REQUIRED',
      'HIGH_RISK_LOCKSCREEN_FORBIDDEN',
      'ACL_FORBIDDEN',
      'QUOTA_EXCEEDED',
      'CONVERSATION_NOT_FOUND',
      'GROUP_NOT_FOUND',
      'ATTACHMENT_NOT_FOUND',
      'TRANSFER_NOT_FOUND',
      'TRANSFER_INCOMPLETE',
      'CHECKSUM_MISMATCH',
      'E2EE_DECRYPT_FAILED',
      'HOST_SEAL_KEY_MISSING',
      'ACTION_UNAVAILABLE',
      'INVALID_AVATAR_FORMAT',
      'WORKSPACE_NOT_BOUND',
    ];
    const genericEn = formatHostError('TOTALLY_UNKNOWN_XYZ_999', 'en').message;
    const genericZh = formatHostError('TOTALLY_UNKNOWN_XYZ_999', 'zh-CN').message;

    for (const code of codes) {
      const en = formatHostError({ code }, 'en');
      const zh = formatHostError({ code }, 'zh-CN');
      assert.notEqual(en.message, genericEn, `EN copy missing for ${code}`);
      assert.notEqual(zh.message, genericZh, `ZH-CN copy missing for ${code}`);
      assert.equal(en.message.includes(code), false, `EN copy must not leak raw code ${code}`);
      assert.equal(zh.message.includes(code), false, `ZH-CN copy must not leak raw code ${code}`);
    }
  });
});
