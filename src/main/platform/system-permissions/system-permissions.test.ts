import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { parseRemoteSettingsOverview } from '@tidehand/remote-protocol';
import { HostError, type Execution, type Run, type RunStep } from '../../../shared/host';
import {
  enrichErrorWithMacTccContext,
  inspectShellResultForTccError,
  runTccPreflightGate,
  withTccStallWatchdog,
} from '../../domains/tools/tcc-guard';
import { buildRunErrorDetail } from '../../runtime/run-error-detail';
import { loadMacosNativePermissionsAddon, type MacosNativePermissionsAddon } from './macos-native-bridge';
import { createSystemPermissionsService, MAC_SETTINGS_URLS } from './service';
import { classifyMacTccErrorText, inspectToolTccRequirement } from './tcc-error-classifier';

function makeExecution(overrides?: Partial<Omit<Execution, 'run'>> & { run?: Partial<Run> }): Execution {
  const ac = new AbortController();
  const { run: runOverrides, ...restOverrides } = overrides ?? {};
  const baseRun: Run = {
    id: 'run-tcc-1',
    version: 1,
    status: 'running',
    lastSeq: 1,
    text: '',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    request: {
      requestId: 'req-tcc-1',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-1' },
      target: { sessionId: 'sess-1' },
    },
    ...(runOverrides ?? {}),
  };
  return {
    run: baseRun,
    prepared: { messages: [] },
    signal: ac.signal,
    ask: async () => ({ approved: true, decision: 'allow' }),
    callTool: async () => ({}),
    phase: () => {},
    recordStep: () => {},
    ...restOverrides,
  } as Execution;
}

function makeFakeNativeAddon(overrides: Partial<MacosNativePermissionsAddon> = {}): MacosNativePermissionsAddon {
  return {
    getNotificationStatus: async () => 'granted',
    requestNotificationAccess: async () => 'granted',
    getEventStoreStatus: () => 'not-determined',
    requestEventStoreAccess: async () => 'granted',
    getContactsStatus: () => 'not-determined',
    requestContactsAccess: async () => 'granted',
    getAutomationStatus: () => 'not-determined',
    requestAutomationAccess: async () => 'granted',
    getFullDiskAccessStatus: () => 'denied',
    getScreenRecordingStatus: () => 'granted',
    requestScreenRecordingAccess: () => true,
    getAccessibilityStatus: () => 'granted',
    promptAccessibilityAccess: () => true,
    ...overrides,
  };
}

test('AC-1: compiled macOS ObjC++ Node-API v8 permissions addon loads and probes safely on darwin', async (t) => {
  if (process.platform !== 'darwin') {
    t.skip('macOS-only native addon smoke test');
    return;
  }
  const addon = loadMacosNativePermissionsAddon();
  assert.ok(addon, 'Expected compiled macos-permissions.node addon to load on macOS');
  const notif = await addon.getNotificationStatus();
  assert.ok(['granted', 'denied', 'not-determined', 'provisional', 'unsupported'].includes(notif));
  assert.ok(
    ['granted', 'denied', 'not-determined', 'write-only', 'restricted', 'unsupported'].includes(
      addon.getEventStoreStatus('calendar'),
    ),
  );
  assert.ok(
    ['granted', 'denied', 'not-determined', 'write-only', 'restricted', 'unsupported'].includes(
      addon.getEventStoreStatus('reminders'),
    ),
  );
  assert.ok(['granted', 'denied', 'not-determined', 'restricted', 'unsupported'].includes(addon.getContactsStatus()));
  assert.ok(['granted', 'denied', 'not-determined', 'unsupported'].includes(addon.getFullDiskAccessStatus()));
  assert.ok(['granted', 'denied', 'not-determined', 'unsupported'].includes(addon.getScreenRecordingStatus()));
  assert.ok(['granted', 'denied', 'unsupported'].includes(addon.getAccessibilityStatus()));
  assert.ok(
    ['granted', 'denied', 'not-determined', 'target-not-running', 'unsupported'].includes(
      addon.getAutomationStatus('com.apple.iCal'),
    ),
  );
});

test('AC-2: electron-builder config and stageMacPermissionLocales emit Calendar/Reminders/Folders metadata', async () => {
  const repoRoot = resolve(import.meta.dirname, '..', '..', '..', '..');
  const req = createRequire(import.meta.url);
  const builderConfig = req(resolve(repoRoot, 'electron-builder.config.cjs')) as {
    files: string[];
    mac: { extendInfo: Record<string, unknown> };
  };
  assert.ok(
    Array.isArray(builderConfig.files) && builderConfig.files.includes('!out/native/**'),
    'electron-builder files must exclude !out/native/** so .node binaries are not duplicated in app.asar',
  );
  if (process.platform === 'darwin') {
    const universalBin = resolve(repoRoot, 'out/native/macos-permissions.node');
    if (existsSync(universalBin)) {
      const lipoOut = execFileSync('lipo', ['-info', universalBin], { encoding: 'utf8' });
      assert.match(lipoOut, /\barm64\b/);
      assert.match(lipoOut, /\bx86_64\b/);
    }
  }
  const info = builderConfig.mac.extendInfo;
  for (const key of [
    'NSCalendarsFullAccessUsageDescription',
    'NSCalendarsWriteOnlyAccessUsageDescription',
    'NSCalendarsUsageDescription',
    'NSRemindersFullAccessUsageDescription',
    'NSRemindersUsageDescription',
    'NSContactsUsageDescription',
    'NSDesktopFolderUsageDescription',
    'NSDocumentsFolderUsageDescription',
    'NSDownloadsFolderUsageDescription',
  ]) {
    assert.equal(typeof info[key], 'string', `Missing ${key} in electron-builder extendInfo`);
  }

  const stageMacPermissionLocales = req(resolve(repoRoot, 'scripts/stage-mac-permission-locales.cjs')) as (ctx: {
    electronPlatformName: string;
    appOutDir: string;
    packager: { appInfo: { productFilename: string } };
  }) => Promise<void>;

  const tempOutDir = mkdtempSync(join(tmpdir(), 'tidehand-mac-locales-'));
  try {
    const resourcesDir = join(tempOutDir, 'TideHand.app', 'Contents', 'Resources');
    mkdirSync(resourcesDir, { recursive: true });
    await stageMacPermissionLocales({
      electronPlatformName: 'darwin',
      appOutDir: tempOutDir,
      packager: { appInfo: { productFilename: 'TideHand' } },
    });
    const enFile = join(resourcesDir, 'en.lproj', 'InfoPlist.strings');
    const zhFile = join(resourcesDir, 'zh-Hans.lproj', 'InfoPlist.strings');
    assert.ok(existsSync(enFile));
    assert.ok(existsSync(zhFile));
    assert.match(readFileSync(enFile, 'utf8'), /"NSCalendarsFullAccessUsageDescription"\s*=\s*"[^"]+";/);
    assert.match(readFileSync(zhFile, 'utf8'), /"NSCalendarsFullAccessUsageDescription"\s*=\s*"[^"]+";/);
  } finally {
    rmSync(tempOutDir, { recursive: true, force: true });
  }
});

test('AC-3: SystemPermissionsService unifies Calendar dual-path request and avoids background protected-folder probing', async () => {
  const calls: string[] = [];
  const openedUrls: string[] = [];
  const addon = makeFakeNativeAddon({
    getNotificationStatus: async () => 'denied',
    getEventStoreStatus: () => 'not-determined',
    requestEventStoreAccess: async (kind) => {
      calls.push(`eventkit:${kind}`);
      return 'granted';
    },
    getAutomationStatus: (bundleId) => (bundleId === 'com.apple.iCal' ? 'target-not-running' : 'not-determined'),
    requestAutomationAccess: async (bundleId) => {
      calls.push(`automation:${bundleId}`);
      return 'granted';
    },
  });

  const service = createSystemPermissionsService({
    platform: 'darwin',
    nativeAddon: addon,
    probeMicPermission: () => 'granted',
    openExternalUrl: async (url) => {
      openedUrls.push(url);
    },
    localNetworkProbe: { probe: async () => 'granted' },
    getCapabilityFlags: () => ({ notificationsEnabled: true, computerUseEnabled: false, appleAppsConnected: true }),
  });

  const snap = await service.getSnapshot();
  assert.equal(snap.platform, 'darwin');
  assert.equal(snap.nativeBridgeAvailable, true);
  assert.equal(snap.attentionCount, 1);

  const desktopItem = snap.items.find((i) => i.id === 'folderDesktop');
  assert.equal(desktopItem?.status, 'not-checked', 'Protected folders must not auto-probe during snapshot');

  const calRes = await service.requestPermission('calendar');
  assert.equal(calRes.status, 'granted');
  assert.deepEqual(calls, ['eventkit:calendar', 'automation:com.apple.iCal']);

  await service.openSettings('fullDiskAccess');
  assert.equal(openedUrls[0], MAC_SETTINGS_URLS.fullDiskAccess);
});

test('AC-4 (Layer 1): pre-flight TCC gate fails fast on denied permission and pauses on remote not-determined run', async () => {
  const req = inspectToolTccRequirement({
    toolName: 'run_shell',
    input: { command: `osascript -e 'tell application "Calendar" to get name of calendars'` },
    platform: 'darwin',
  });
  assert.ok(req);
  assert.equal(req.permissionId, 'calendar');
  assert.equal(req.targetBundleId, 'com.apple.iCal');

  // 1. Denied -> immediate OS_PERMISSION_REQUIRED (zero hang)
  const deniedService = createSystemPermissionsService({
    platform: 'darwin',
    nativeAddon: makeFakeNativeAddon({
      getEventStoreStatus: () => 'denied',
      getAutomationStatus: () => 'denied',
    }),
    localNetworkProbe: { probe: async () => 'granted' },
  });

  await assert.rejects(
    () =>
      runTccPreflightGate({
        execution: makeExecution(),
        toolName: 'run_shell',
        requirement: req,
        hooks: { systemPermissions: deniedService, platform: 'darwin' },
      }),
    (err: unknown) => {
      assert.ok(err instanceof HostError);
      assert.equal(err.code, 'OS_PERMISSION_REQUIRED');
      const detail = buildRunErrorDetail(err, err.code, { errRef: 'test/os-perm' });
      assert.equal(detail.osPermission?.permissionId, 'calendar');
      assert.equal(detail.osPermission?.targetApp, 'Calendar');
      return true;
    },
  );

  // 2. Remote run + not-determined -> pauses via execution.ask('approval') before requesting OS dialog
  let askedKind: string | undefined;
  let requestedCalendar = false;
  const promptService = createSystemPermissionsService({
    platform: 'darwin',
    nativeAddon: makeFakeNativeAddon({
      getEventStoreStatus: () => 'not-determined',
      getAutomationStatus: () => 'not-determined',
      requestEventStoreAccess: async () => {
        requestedCalendar = true;
        return 'granted';
      },
      requestAutomationAccess: async () => 'granted',
    }),
    localNetworkProbe: { probe: async () => 'granted' },
  });

  const remoteExec = makeExecution({
    run: {
      request: {
        requestId: 'req-remote-1',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-1' },
        origin: { remote: true, deviceId: 'ios-1' },
      },
    },
    ask: async (kind) => {
      askedKind = kind;
      return { approved: true, decision: 'allow' };
    },
  });

  await runTccPreflightGate({
    execution: remoteExec,
    toolName: 'run_shell',
    requirement: req,
    hooks: { systemPermissions: promptService, platform: 'darwin' },
  });
  assert.equal(askedKind, 'approval');
  assert.equal(requestedCalendar, true);
});

test('AC-4 (Layer 2): runtime TCC stall watchdog updates step summary, bounces Dock, and alerts mobile clients', async () => {
  const req = inspectToolTccRequirement({
    toolName: 'mcp_apple_create_event',
    mcpServerName: 'Apple Apps',
    mcpServerArgs: ['-y', 'mcp-icloud@2.2.2'],
    mcpToolName: 'create_calendar_event',
    platform: 'darwin',
  });
  assert.ok(req);
  assert.equal(req.permissionId, 'calendar');

  const recordedSteps: RunStep[] = [];
  let dockBounced = false;
  let stallAlertTarget: string | undefined;

  const exec = makeExecution({
    recordStep: (step) => recordedSteps.push(step),
  });

  const result = await withTccStallWatchdog({
    execution: exec,
    toolName: 'mcp_apple_create_event',
    baseStep: {
      id: 'step-1',
      kind: 'tool',
      name: 'mcp_apple_create_event',
      label: 'Apple Apps · create_calendar_event',
      startedAt: Date.now(),
    },
    requirement: req,
    hooks: {
      stallThresholdMs: 25,
      notifyMacAttention: () => {
        dockBounced = true;
      },
      onTccStallAlert: (payload) => {
        stallAlertTarget = payload.requirement.targetApp;
      },
    },
    work: async () => {
      await new Promise((r) => setTimeout(r, 60));
      return { ok: true };
    },
  });

  assert.deepEqual(result, { ok: true });
  assert.equal(dockBounced, true);
  assert.equal(stallAlertTarget, 'Calendar');
  assert.ok(
    recordedSteps.some((step) => step.summary?.includes('Waiting for macOS system permission dialog')),
    'Expected live step summary update while blocked on macOS permission sheet',
  );
});

test('AC-4 (Layer 3): runtime TCC error classifier identifies -1743 Automation, protected folder EPERM, and FDA EPERM', () => {
  const aeErr = classifyMacTccErrorText(
    '36:67: execution error: Not authorized to send Apple events to Calendar. (-1743)',
    { platform: 'darwin' },
  );
  assert.equal(aeErr?.permissionId, 'calendar');
  assert.equal(aeErr?.settingsArea, 'automation');
  assert.equal(aeErr?.targetApp, 'Calendar');

  const desktopErr = classifyMacTccErrorText('ls: /Users/alice/Desktop: Operation not permitted', {
    platform: 'darwin',
    homeDir: '/Users/alice',
  });
  assert.equal(desktopErr?.permissionId, 'folderDesktop');
  assert.equal(desktopErr?.settingsArea, 'filesAndFolders');

  const fdaErr = classifyMacTccErrorText(
    'Error: EPERM: operation not permitted, open /Users/alice/Library/Mail/V10/Envelope Index',
    { platform: 'darwin', homeDir: '/Users/alice' },
  );
  assert.equal(fdaErr?.permissionId, 'fullDiskAccess');
  assert.equal(fdaErr?.settingsArea, 'fullDiskAccess');

  const shellCheck = inspectShellResultForTccError(
    { exitCode: 1, stderr: 'execution error: Not authorized to send Apple events to Notes. (-1743)' },
    { platform: 'darwin' },
  );
  assert.equal(shellCheck?.permissionId, 'automationNotes');

  const enriched = enrichErrorWithMacTccContext(
    new HostError('TOOL_EXECUTION_FAILED', {
      reason: 'execution error: Not authorized to send Apple events to Calendar. (-1743)',
    }),
    { platform: 'darwin' },
  );
  assert.equal(enriched.code, 'OS_PERMISSION_REQUIRED');
  assert.equal((enriched.details?.osPermission as { permissionId?: string })?.permissionId, 'calendar');
  assert.ok(typeof enriched.details?.hint === 'string' && enriched.details.hint.length > 0);
});

test('CR regressions: unknown osascript target, unattended fail-closed, dual-path target-not-running, EventKit false-positive guard, and remote overview code', async () => {
  // P0-2: Unknown osascript target must NOT misclassify as calendar or trigger Calendar preflight
  const finderReq = inspectToolTccRequirement({
    toolName: 'run_shell',
    input: { command: `osascript -e 'tell application "Finder" to get name of startup disk'` },
    platform: 'darwin',
  });
  assert.ok(finderReq);
  assert.equal(finderReq.permissionId, undefined);
  assert.equal(finderReq.settingsArea, 'automation');
  assert.equal(finderReq.highStallRisk, true);

  let probedCount = 0;
  await runTccPreflightGate({
    execution: makeExecution(),
    toolName: 'run_shell',
    requirement: finderReq,
    hooks: {
      platform: 'darwin',
      systemPermissions: {
        probeForPreflight: () => {
          probedCount += 1;
          return 'denied';
        },
        requestPermission: async () => ({ id: 'calendar', status: 'denied' }),
      },
    },
  });
  assert.equal(probedCount, 0, 'Unknown osascript target must skip Layer 1 permission probe');

  const unknownAeErr = classifyMacTccErrorText(
    'execution error: Not authorized to send Apple events to Finder. (-1743)',
    { platform: 'darwin' },
  );
  assert.equal(unknownAeErr?.permissionId, 'automation');
  assert.equal(unknownAeErr?.settingsArea, 'automation');

  // P1-1: Third-party HTTP calendar API 403 must NOT false-positive as macOS EventKit denial
  assert.equal(
    classifyMacTccErrorText('curl: (22) Google Calendar API returned 403 permission denied', { platform: 'darwin' }),
    null,
  );
  const realEventKit = classifyMacTccErrorText('Error Domain=EKErrorDomain Code=1 "Calendar access denied"', {
    platform: 'darwin',
  });
  assert.equal(realEventKit?.permissionId, 'calendar');

  // P0-1: Unattended schedule/proactive runs must fail closed without hanging on execution.ask('approval')
  const calReq = inspectToolTccRequirement({
    toolName: 'run_shell',
    input: { command: `osascript -e 'tell application "Calendar" to get name of calendars'` },
    platform: 'darwin',
  });
  assert.ok(calReq);
  let askCalled = false;
  const scheduleExec = makeExecution({
    run: {
      request: {
        requestId: 'req-sched-1',
        trigger: 'schedule',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-1' },
        origin: { scheduleId: 'sched-1' },
      },
    },
    ask: async () => {
      askCalled = true;
      return { approved: true };
    },
  });
  const notDeterminedService = createSystemPermissionsService({
    platform: 'darwin',
    nativeAddon: makeFakeNativeAddon({
      getEventStoreStatus: () => 'not-determined',
      getAutomationStatus: () => 'not-determined',
    }),
    localNetworkProbe: { probe: async () => 'granted' },
  });
  await assert.rejects(
    () =>
      runTccPreflightGate({
        execution: scheduleExec,
        toolName: 'run_shell',
        requirement: calReq,
        hooks: { systemPermissions: notDeterminedService, platform: 'darwin' },
      }),
    (err: unknown) => err instanceof HostError && err.code === 'OS_PERMISSION_REQUIRED',
  );
  assert.equal(askCalled, false, 'Unattended run must fail closed immediately instead of asking approval');

  // P1-3: EventKit granted + Calendar.app not running must surface target-not-running (keeps Authorize visible)
  const dualService = createSystemPermissionsService({
    platform: 'darwin',
    nativeAddon: makeFakeNativeAddon({
      getEventStoreStatus: () => 'granted',
      getAutomationStatus: (bundleId) => (bundleId === 'com.apple.iCal' ? 'target-not-running' : 'granted'),
    }),
    localNetworkProbe: { probe: async () => 'granted' },
  });
  const dualSnap = await dualService.getSnapshot({ fresh: true });
  const calItem = dualSnap.items.find((i) => i.id === 'calendar');
  assert.equal(calItem?.status, 'target-not-running');

  // P1-2: Remote settings overview protocol preserves system_permission_missing attention item
  const parsed = parseRemoteSettingsOverview({
    generatedAt: Date.now(),
    attention: [
      { id: 'system_permission_missing', code: 'system_permission_missing', severity: 'warning', params: { count: 2 } },
    ],
    models: { activeConnectionsCount: 1, usableModelsCount: 1, routesCount: 0, missingCredentialConnectionIds: [] },
    runtimes: { readyCount: 1, missingRequiredCount: 0, updatesAvailableCount: 0 },
    channels: { totalEnabled: 0, connectedCount: 0, errorCount: 0, enabledWebhooksCount: 0 },
    remote: {
      enabled: true,
      mode: 'lan',
      connectedDevicesCount: 1,
      lanDevicesCount: 1,
      relayDevicesCount: 0,
      pendingPairingsCount: 0,
      lanListening: true,
      relayConnected: false,
    },
    capabilities: {
      connectedMcpCount: 0,
      errorMcpCount: 0,
      enabledSkillsCount: 0,
      approvalRulesCount: 0,
      browserEnabled: false,
      computerUseEnabled: false,
    },
    updates: { currentVersion: '1.0.0', status: 'idle' },
    workspace: { activeBotsCount: 1, groupChatsCount: 0, activeFlowsCount: 0, activeSchedulesCount: 0 },
  });
  assert.equal(parsed?.attention.length, 1);
  assert.equal(parsed?.attention[0]?.code, 'system_permission_missing');
});
