import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { getRemoteActionKind } from '@tidehand/remote-protocol';
import { resolveMobileSettingsTarget } from './features/bots/controlAndInsightsStore';
import { MOBILE_REMOTE_CAPABILITIES } from './transport/connectHost';

const srcDir = dirname(fileURLToPath(import.meta.url));
const mobileRoot = dirname(srcDir);

test('resolveMobileSettingsTarget routes executor_inspector deep links and settings/skills tab cleanly', () => {
  assert.deepEqual(resolveMobileSettingsTarget('bots/bot_123?inspector=capabilities'), {
    kind: 'executor_inspector',
    entityKind: 'bot',
    entityId: 'bot_123',
    section: 'capabilities',
  });
  assert.deepEqual(resolveMobileSettingsTarget('bots/bot_123?inspector=permissions'), {
    kind: 'executor_inspector',
    entityKind: 'bot',
    entityId: 'bot_123',
    section: 'permissions',
  });
  assert.deepEqual(resolveMobileSettingsTarget('flows/flow_456?inspector=automation'), {
    kind: 'executor_inspector',
    entityKind: 'flow',
    entityId: 'flow_456',
    section: 'automation',
  });
  // Invalid inspector sections must fail closed.
  assert.equal(resolveMobileSettingsTarget('bots/bot_123?inspector=invalid_section'), null);
  assert.equal(resolveMobileSettingsTarget('bots/../etc?inspector=capabilities'), null);

  assert.deepEqual(resolveMobileSettingsTarget('settings/skills?target=skills.system'), {
    kind: 'mobile_settings',
    route: '/settings/capabilities',
    initialTab: 'skills',
  });
  assert.deepEqual(resolveMobileSettingsTarget('settings/mcp'), {
    kind: 'mobile_settings',
    route: '/settings/capabilities',
    initialTab: 'mcp',
  });
  assert.deepEqual(resolveMobileSettingsTarget('settings/models'), {
    kind: 'desktop_only',
    page: 'models',
  });
});

test('MOBILE_REMOTE_CAPABILITIES allows read-only skills.listSystem, skills.listForExecutor, and skills.inspect', () => {
  const caps = new Set(MOBILE_REMOTE_CAPABILITIES);
  assert.equal(getRemoteActionKind('skills.listSystem', caps), 'read');
  assert.equal(getRemoteActionKind('skills.listForExecutor', caps), 'read');
  assert.equal(getRemoteActionKind('skills.inspect', caps), 'read');
  assert.equal(getRemoteActionKind('skills.bind', caps), 'write');
  assert.equal(getRemoteActionKind('skills.unbind', caps), 'write');
});

test('Mobile settings, BOT inspector, and AppliedActionList wire Built-in System Skills and inspector deep links without nested modals', () => {
  const capsSrc = readFileSync(join(srcDir, 'components', 'CapabilitiesOverviewModal.tsx'), 'utf8');
  assert.ok(capsSrc.includes('capabilities.systemSkillsSection'));
  assert.ok(capsSrc.includes('onListSystemSkills'));
  assert.ok(capsSrc.includes('onInspectSkill'));
  assert.ok(capsSrc.includes("tMobile(props.language, 'mobile.bots.readOnly')"));
  assert.ok(capsSrc.includes('SYSTEM_SKILLS_FOLD_THRESHOLD'));
  // Ensure inline preview never introduces a nested modal inside CapabilitiesOverviewContent.
  const contentBody = capsSrc.slice(0, capsSrc.indexOf('export function CapabilitiesOverviewModal'));
  assert.equal(contentBody.includes('<AdaptiveSheetModal'), false);
  assert.equal(contentBody.includes('<SafeModal'), false);

  const remoteCtxSrc = readFileSync(
    join(srcDir, 'context', 'remote-app', 'useCapabilitiesAndOnboardingActions.ts'),
    'utf8',
  );
  assert.ok(remoteCtxSrc.includes("rpc.invoke<unknown>('skills.listSystem'"));
  assert.ok(remoteCtxSrc.includes("rpc.invoke<unknown>('skills.inspect'"));
  assert.ok(remoteCtxSrc.includes('Array.isArray(payload.systemSkills)'));

  const capsScreenSrc = readFileSync(join(mobileRoot, 'app', 'settings', 'capabilities.tsx'), 'utf8');
  assert.ok(capsScreenSrc.includes('onListSystemSkills={listSystemSkills}'));
  assert.ok(capsScreenSrc.includes('onInspectSkill={inspectSkill}'));
  assert.ok(capsScreenSrc.includes('initialTab={initialTab}'));

  const settingsTabSrc = readFileSync(join(mobileRoot, 'app', '(tabs)', 'settings.tsx'), 'utf8');
  assert.ok(settingsTabSrc.includes('onListSystemSkills={listSystemSkills}'));
  assert.ok(settingsTabSrc.includes('onInspectSkill={inspectSkill}'));

  const botScreenSrc = [
    join(mobileRoot, 'app', 'bots', '[botId]', 'index.tsx'),
    join(mobileRoot, 'src', 'features', 'bots', 'EmbeddedBotChatView.tsx'),
  ]
    .map((p) => readFileSync(p, 'utf8'))
    .join('\n');
  assert.ok(botScreenSrc.includes('onListSystemSkills={listSystemSkills}'));
  assert.ok(botScreenSrc.includes('onInspectSkill={inspectSkill}'));
  assert.ok(botScreenSrc.includes('onOpenExecutorInspector={handleOpenExecutorInspector}'));
  assert.ok(botScreenSrc.includes('inspector: inspectorParam'));

  const appliedSrc = readFileSync(join(srcDir, 'components', 'AppliedActionList.tsx'), 'utf8');
  assert.ok(appliedSrc.includes("target.kind === 'executor_inspector'"));
  assert.ok(appliedSrc.includes("tMobile(props.language, 'mobile.bots.openBotSettings')"));
  assert.ok(appliedSrc.includes("tMobile(props.language, 'mobile.bots.openFlowSettings')"));
});

test('CR regressions: opted-out system skill inspect, race guards, ACL gate, shell notice, and route param clear', () => {
  const capsSrc = readFileSync(join(srcDir, 'components', 'CapabilitiesOverviewModal.tsx'), 'utf8');
  // 1. Built-in system skills must NOT pass executor so opted-out (Off) skills still preview cleanly.
  assert.ok(capsSrc.includes("skill.origin === 'workspace' && effectiveExecutor"));
  // 2. Null/failed inspect renders a calm fallback label rather than an empty box.
  assert.ok(capsSrc.includes("tMobile(props.language, 'mobile.bots.skillDetailsUnavailable')"));
  assert.ok(capsSrc.includes('failedSkillIds'));
  // 3. In-flight inspect race guard + host/executor switch reset + hostKey passthrough.
  assert.ok(capsSrc.includes('inspectSeqRef'));
  assert.ok(capsSrc.includes('lastExecutorKeyRef'));
  assert.ok(capsSrc.includes('hostKey={props.hostKey}'));

  const botScreenSrc = readFileSync(join(mobileRoot, 'src', 'features', 'bots', 'EmbeddedBotChatView.tsx'), 'utf8');
  // 4. Shell section keeps desktop-only notice; capabilities section enforces ACL gate; param cleared on consume.
  assert.ok(botScreenSrc.includes("if (section === 'shell')"));
  assert.ok(botScreenSrc.includes("tMobile(language, 'mobile.bots.hostOnlySettingOpenSettings')"));
  assert.ok(botScreenSrc.includes('if (canInspectCapabilitiesOnHost(effectiveAcl, hostCapabilities))'));
  assert.ok(botScreenSrc.includes('router.setParams({ inspector: undefined })'));
  assert.ok(botScreenSrc.includes("hostKey={activeHostId ?? 'none'}"));
});
