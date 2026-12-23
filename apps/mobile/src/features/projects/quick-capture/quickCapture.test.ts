import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import type { EffectiveAclView, KeyValueStorage } from '@tidehand/remote-protocol';
import { scanDocument, type NativeDocScannerModuleShape } from '../../../../modules/tidehand-doc-scanner';
import {
  addQuickCapturePendingIntentListener,
  clearQuickCaptureWidgetSnapshot,
  consumePendingQuickCaptureIntentUrl,
  syncQuickCaptureWidgetSnapshot,
  type NativeQuickCaptureModuleShape,
} from '../../../../modules/tidehand-quick-capture';
import {
  consumePendingHostSwitchId,
  interceptIncomingDeepLink,
  parseQuickCaptureQuery,
} from '../../../transport/pairIntentStore';
import type { MobileProjectSummary } from '../projectClient';
import { createProjectOfflineCache } from '../projectOfflineCache';
import { createProjectOfflineQueueStore } from '../projectOfflineQueue';
import { buildScanFilesForImport, scanAndImportProjectDocument } from './projectScannerService';
import {
  listQuickCaptureWritableProjects,
  resolveQuickCaptureDailyNoteRelPath,
  resolveQuickCaptureTargetProject,
  shouldAutoLaunchQuickCaptureMode,
  submitQuickCaptureText,
} from './quickCaptureActions';
import {
  bindQuickCapturePrefsStorage,
  buildQuickCaptureWidgetSnapshot,
  clearQuickCaptureWidgetStateForHost,
  drainPendingQuickCaptureIntent,
  filterWidgetEligibleProjects,
  formatLocalCalendarDate,
  getQuickCaptureDefaultProjectId,
  isAppLockEnabledFromRaw,
  QUICK_CAPTURE_DEFAULT_PROJECT_KEY,
  QUICK_CAPTURE_LAST_DATE_KEY,
  resolveQuickCaptureWidgetSyncAction,
  subscribeQuickCaptureWidgetPrefs,
  syncQuickCaptureWidgetSnapshotNow,
} from './widgetSnapshotSync';

function createMemoryStorage(): KeyValueStorage & { dump: () => Map<string, string> } {
  const map = new Map<string, string>();
  return {
    async getItem(key: string) {
      return map.get(key) ?? null;
    },
    async setItem(key: string, value: string) {
      map.set(key, value);
    },
    async removeItem(key: string) {
      map.delete(key);
    },
    async listKeys() {
      return [...map.keys()];
    },
    dump: () => map,
  };
}

function makeOwnerAcl(aclVersion = 3): EffectiveAclView {
  return {
    isOwner: true,
    principalId: 'owner-1',
    aclVersion,
    botIds: '*',
    flowIds: '*',
    groupChatIds: '*',
    capabilities: '*',
  } as unknown as EffectiveAclView;
}

function makeMemberAcl(aclVersion = 2): EffectiveAclView {
  return {
    isOwner: false,
    principalId: 'member-1',
    aclVersion,
    botIds: [],
    flowIds: [],
    groupChatIds: [],
    capabilities: [],
  } as unknown as EffectiveAclView;
}

function makeProject(overrides: Partial<MobileProjectSummary> & { id: string; name: string }): MobileProjectSummary {
  return {
    version: 1,
    folderLabel: overrides.name,
    leadBotId: 'bot-1',
    memberBotIds: ['bot-1'],
    groupChatIds: [],
    flowIds: [],
    archived: false,
    lastActivityAt: 1000,
    ...overrides,
  };
}

test('pairIntentStore parses and sanitizes tidehand://quick-capture deep links', () => {
  assert.equal(interceptIncomingDeepLink('tidehand://quick-capture'), '/quick-capture?mode=daily');
  assert.equal(
    interceptIncomingDeepLink('tidehand://quick-capture?mode=voice&projectId=proj-1'),
    '/quick-capture?mode=voice&projectId=proj-1',
  );
  assert.equal(
    interceptIncomingDeepLink('tidehand://quick-capture?mode=scan&projectId=..%2Fetc'),
    '/quick-capture?mode=scan',
  );
  assert.equal(
    interceptIncomingDeepLink('tidehand://quick-capture?mode=unknown&text=Hello%20World%00!'),
    '/quick-capture?mode=daily&text=Hello%20World!',
  );

  // Oversized text is capped cleanly at 2000 characters.
  const longText = 'a'.repeat(2500);
  const parsedLong = parseQuickCaptureQuery(`?mode=note&text=${longText}`);
  assert.equal(parsedLong.mode, 'note');
  assert.equal(parsedLong.text?.length, 2000);

  // Multi-host scoped quick-capture sets pending host switch and resolves route.
  const hostHref = interceptIncomingDeepLink('tidehand://host/mac-studio/quick-capture?mode=daily&text=Idea');
  assert.equal(hostHref, '/quick-capture?mode=daily&text=Idea');
  assert.equal(consumePendingHostSwitchId(), 'mac-studio');
});

test('widget snapshot builder strictly enforces privacyIsolated exclusion, zero content, AppLock mirroring, and wipe on unpair', async () => {
  const ownerAcl = makeOwnerAcl();
  const memberAcl = makeMemberAcl();

  const projects: MobileProjectSummary[] = [
    makeProject({ id: 'priv-1', name: 'Private Diary', privacyIsolated: true, lastActivityAt: 9999 }),
    makeProject({ id: 'arch-1', name: 'Archived Book', archived: true, lastActivityAt: 8888 }),
    makeProject({ id: 'ro-1', name: 'Read Only Lab', remoteGrantMode: 'view_only', lastActivityAt: 7777 }),
    makeProject({ id: 'pub-1', name: 'Research Notes', remoteGrantMode: 'collaborate', lastActivityAt: 5000 }),
  ];

  // Owner sees only non-isolated, non-archived projects as eligible widget targets.
  const eligibleForOwner = filterWidgetEligibleProjects(projects, ownerAcl);
  assert.deepEqual(
    eligibleForOwner.map((p) => p.id),
    ['ro-1', 'pub-1'],
  );

  // Member sees only writable non-isolated projects.
  const eligibleForMember = filterWidgetEligibleProjects(projects, memberAcl);
  assert.deepEqual(
    eligibleForMember.map((p) => p.id),
    ['pub-1'],
  );

  // Explicitly requesting a privacyIsolated project as widget preferred default is ignored.
  const syncedPayloads: string[] = [];
  let clearCount = 0;
  const mockNative: NativeQuickCaptureModuleShape = {
    async syncWidgetSnapshot(json: string) {
      syncedPayloads.push(json);
      return true;
    },
    async clearWidgetSnapshot() {
      clearCount += 1;
      return true;
    },
  };

  const snap = await syncQuickCaptureWidgetSnapshotNow(
    {
      projects,
      effectiveAcl: memberAcl,
      preferredProjectId: 'priv-1',
      appLockEnabled: isAppLockEnabledFromRaw('immediate'),
      todayCaptured: true,
      locale: 'zh-CN',
      nowMs: 1_700_000_000_000,
    },
    mockNative,
  );

  assert.equal(snap.defaultProjectId, 'pub-1');
  assert.equal(snap.defaultProjectName, 'Research Notes');
  assert.equal(snap.appLockEnabled, true);
  assert.equal(snap.todayCaptured, true);
  assert.equal(isAppLockEnabledFromRaw('off'), false);
  assert.equal(isAppLockEnabledFromRaw('1m'), true);

  // Serialized widget JSON contains strictly allowlisted non-sensitive keys and zero note content.
  assert.equal(syncedPayloads.length, 1);
  const parsedJson = JSON.parse(syncedPayloads[0]!) as Record<string, unknown>;
  assert.deepEqual(Object.keys(parsedJson).sort(), [
    'appLockEnabled',
    'capturedDate',
    'defaultProjectId',
    'defaultProjectName',
    'locale',
    'todayCaptured',
    'updatedAt',
  ]);
  assert.equal(parsedJson.capturedDate, formatLocalCalendarDate(1_700_000_000_000));
  assert.equal(syncedPayloads[0]!.includes('Private Diary'), false);

  // When only privacyIsolated projects exist, widget snapshot falls back to null project.
  const isolatedOnly = buildQuickCaptureWidgetSnapshot({
    projects: [makeProject({ id: 'priv-only', name: 'Secret Journal', privacyIsolated: true })],
    effectiveAcl: ownerAcl,
    appLockEnabled: false,
    todayCaptured: false,
  });
  assert.equal(isolatedOnly.defaultProjectId, null);
  assert.equal(isolatedOnly.defaultProjectName, null);
  assert.equal(isolatedOnly.capturedDate, null);

  // Hooking clearQuickCaptureWidgetStateForHost into projectOfflineCache.wipeHost clears OS widget snapshot on unpair/ACL change.
  const storage = createMemoryStorage();
  const offlineCache = createProjectOfflineCache({
    storage,
    onWipeHost: async (hostId) => {
      await clearQuickCaptureWidgetStateForHost(hostId, {
        activeHostId: hostId,
        nativeOverride: mockNative,
      });
    },
  });
  await offlineCache.wipeHost('host-1');
  assert.equal(clearCount, 1);

  // Direct bridge helper checks.
  assert.equal(await syncQuickCaptureWidgetSnapshot(snap, mockNative), true);
  assert.equal(await clearQuickCaptureWidgetSnapshot(mockNative), true);
  assert.equal(clearCount, 2);
});

test('scanDocument supports visionkit, mlkit, and seamless camera_fallback without throwing on unsupported/non-GMS devices', async () => {
  const vkNative: NativeDocScannerModuleShape = {
    isSupported: () => true,
    async scanDocument() {
      return {
        cancelled: false,
        engine: 'visionkit',
        pages: [{ uri: 'file:///cache/tidehand-scans/u1/page-001.jpg', width: 1200, height: 1600, size: 84000 }],
        pdfUri: 'file:///cache/tidehand-scans/u1/scan.pdf',
      };
    },
  };
  const vkRes = await scanDocument({ outputFormat: 'pdf' }, { nativeModule: vkNative });
  assert.equal(vkRes.engine, 'visionkit');
  assert.equal(vkRes.cancelled, false);
  assert.equal(vkRes.pages.length, 1);
  assert.equal(vkRes.pdfUri, 'file:///cache/tidehand-scans/u1/scan.pdf');

  const mlkitNative: NativeDocScannerModuleShape = {
    isSupported: () => true,
    async scanDocument() {
      return {
        cancelled: false,
        engine: 'mlkit',
        pages: [
          { uri: 'file:///cache/tidehand-scans/u2/page-001.jpg', width: 1080, height: 1440 },
          { uri: 'file:///cache/tidehand-scans/u2/page-002.jpg', width: 1080, height: 1440 },
        ],
      };
    },
  };
  const mlRes = await scanDocument({ maxPages: 10 }, { nativeModule: mlkitNative });
  assert.equal(mlRes.engine, 'mlkit');
  assert.equal(mlRes.pages.length, 2);

  // Non-GMS Android or dynamic ML Kit module unavailable -> fallbackRequired seamlessly invokes camera fallback.
  let fallbackCalls = 0;
  const mlkitFallbackNative: NativeDocScannerModuleShape = {
    isSupported: () => true,
    async scanDocument() {
      return { cancelled: false, fallbackRequired: true, pages: [], engine: 'mlkit' };
    },
  };
  const fallbackRes = await scanDocument(
    { outputFormat: 'images' },
    {
      nativeModule: mlkitFallbackNative,
      fallbackCamera: async () => {
        fallbackCalls += 1;
        return { uri: 'file:///tmp/photo.jpg', name: 'photo.jpg', mimeType: 'image/jpeg', width: 800, height: 600 };
      },
    },
  );
  assert.equal(fallbackCalls, 1);
  assert.equal(fallbackRes.engine, 'camera_fallback');
  assert.equal(fallbackRes.cancelled, false);
  assert.equal(fallbackRes.pages.length, 1);
  assert.equal(fallbackRes.pages[0]!.uri, 'file:///tmp/photo.jpg');

  // Missing native module (older dev shell) also degrades cleanly to camera_fallback.
  const noModuleRes = await scanDocument(undefined, {
    nativeModule: null,
    fallbackCamera: async () => null,
  });
  assert.equal(noModuleRes.engine, 'camera_fallback');
  assert.equal(noModuleRes.cancelled, true);
  assert.equal(noModuleRes.pages.length, 0);
});

test('offline /quick-capture enqueues append_note, create_note, and staged scanned files into projectOfflineQueue with rollback safety', async () => {
  const storage = createMemoryStorage();
  const queue = createProjectOfflineQueueStore({ storage });
  const ownerAcl = makeOwnerAcl(5);
  const fence = { hostId: 'host-mac', principalId: 'owner-1', aclVersion: 5 };
  const project = makeProject({ id: 'proj-notes', name: 'Notes', inboxDir: '00-Inbox' });

  const resolvedTarget = resolveQuickCaptureTargetProject({
    projects: [makeProject({ id: 'priv-diary', name: 'Diary', privacyIsolated: true, lastActivityAt: 9999 }), project],
    effectiveAcl: ownerAcl,
  });
  assert.equal(resolvedTarget?.id, 'proj-notes');

  let markedCount = 0;
  const fixedNow = () => new Date('2026-12-22T09:15:00Z');

  // 1. Offline daily append -> append_note
  const dailyOutcome = await submitQuickCaptureText({
    mode: 'daily',
    project,
    text: 'Finished reading chapter 4',
    isOnline: false,
    cacheFence: fence,
    appendProjectFile: async () => {
      throw new Error('Should not call online RPC when offline');
    },
    createProjectEntry: async () => {
      throw new Error('Should not call online RPC when offline');
    },
    deps: {
      queue,
      now: fixedNow,
      onMarkTodayCaptured: () => {
        markedCount += 1;
      },
    },
  });
  assert.equal(dailyOutcome.queuedOffline, true);
  assert.equal(markedCount, 1);

  // 2. Offline quick note -> create_note in inboxDir
  const noteOutcome = await submitQuickCaptureText({
    mode: 'note',
    project,
    text: 'Whiteboard summary',
    isOnline: false,
    cacheFence: fence,
    appendProjectFile: async () => {},
    createProjectEntry: async () => {},
    deps: {
      queue,
      now: fixedNow,
      onMarkTodayCaptured: () => {
        markedCount += 1;
      },
    },
  });
  assert.equal(noteOutcome.queuedOffline, true);
  assert.equal(markedCount, 2);

  // 3. Offline scanned pages -> staged via stageFiles and enqueued as share_drop, then scan cache cleaned up
  let cleanedUp = false;
  const scanOutcome = await scanAndImportProjectDocument({
    projectId: project.id,
    projectName: project.name,
    targetRelDir: '00-Inbox',
    isOnline: false,
    hostId: fence.hostId,
    cacheFence: fence,
    outputFormat: 'images',
    deps: {
      scannerDeps: {
        nativeModule: {
          isSupported: () => true,
          async scanDocument() {
            return {
              cancelled: false,
              engine: 'visionkit',
              pages: [
                { uri: 'file:///cache/tidehand-scans/s1/page-001.jpg', width: 1200, height: 1600, size: 50_000 },
                { uri: 'file:///cache/tidehand-scans/s1/page-002.jpg', width: 1200, height: 1600, size: 52_000 },
              ],
            };
          },
        },
      },
      stageFiles: async ({ files }) =>
        files.map((f) => ({
          id: f.id,
          name: f.name,
          mimeType: f.mimeType,
          persistedUri: `file:///documents/th-project-outbox/host-mac/scan/${f.name}`,
          bytes: f.size,
        })),
      queue,
      cleanup: async () => {
        cleanedUp = true;
      },
      now: fixedNow,
    },
  });
  assert.equal(scanOutcome.cancelled, false);
  assert.equal(scanOutcome.queuedOffline, true);
  assert.equal(scanOutcome.engine, 'visionkit');
  assert.equal(scanOutcome.fileCount, 2);
  assert.equal(cleanedUp, true);

  const queued = queue.listForHost('host-mac');
  assert.equal(queued.length, 3);
  assert.equal(queued[0]!.kind, 'append_note');
  assert.equal(queued[0]!.content, 'Finished reading chapter 4');
  assert.equal(queued[1]!.kind, 'create_note');
  assert.equal(queued[1]!.parentRelDir, '00-Inbox');
  assert.equal(queued[2]!.kind, 'share_drop');
  assert.equal(queued[2]!.files?.length, 2);

  // Verify rollback runs when offline enqueue fails after staging files.
  let rolledBackKey = '';
  await assert.rejects(
    () =>
      scanAndImportProjectDocument({
        projectId: project.id,
        projectName: project.name,
        targetRelDir: '00-Inbox',
        isOnline: false,
        hostId: fence.hostId,
        cacheFence: fence,
        outputFormat: 'images',
        deps: {
          scannerDeps: {
            nativeModule: {
              isSupported: () => true,
              async scanDocument() {
                return {
                  cancelled: false,
                  engine: 'mlkit',
                  pages: [{ uri: 'file:///cache/tidehand-scans/s2/page-001.jpg', width: 800, height: 1200 }],
                };
              },
            },
          },
          stageFiles: async ({ files }) =>
            files.map((f) => ({
              id: f.id,
              name: f.name,
              mimeType: f.mimeType,
              persistedUri: `file:///documents/th-project-outbox/host-mac/scan/${f.name}`,
            })),
          rollbackStagedDir: async (_hostId, entryKey) => {
            rolledBackKey = entryKey;
          },
          queue: {
            ...queue,
            enqueue: async () => {
              throw new Error('ENQUEUE_DISK_FULL');
            },
          },
          cleanup: async () => {},
          now: fixedNow,
        },
      }),
    /ENQUEUE_DISK_FULL/,
  );
  assert.equal(rolledBackKey.startsWith('scan-'), true);

  // Verify PDF build helper produces single PDF file when pdfUri is present.
  const pdfFiles = buildScanFilesForImport(
    {
      cancelled: false,
      engine: 'visionkit',
      pages: [{ uri: 'file:///p1.jpg', width: 100, height: 100 }],
      pdfUri: 'file:///scan.pdf',
    },
    '2026-12-22T09-15',
    'pdf',
  );
  assert.equal(pdfFiles.length, 1);
  assert.equal(pdfFiles[0]!.mimeType, 'application/pdf');
  assert.equal(pdfFiles[0]!.uri, 'file:///scan.pdf');
});

test('with-live-activity-widget injects both Swift sources and app.config declares projects + quick-capture Android intentFilters', async () => {
  const require = createRequire(import.meta.url);
  const mobileRoot = process.cwd();

  // 1. Multi-file Swift injection check on with-live-activity-widget.js
  const widgetPlugin = require(path.resolve(mobileRoot, 'plugins/with-live-activity-widget.js')) as {
    SOURCE_FILES: string[];
    addWidgetSourcesToXcodeProject: (
      project: Record<string, unknown>,
      targetName: string,
      bundleId: string,
      cfg: Record<string, unknown>,
    ) => boolean;
  };
  assert.deepEqual(widgetPlugin.SOURCE_FILES, ['TideHandLiveActivityWidget.swift', 'TideHandQuickCaptureWidget.swift']);

  let recordedGroupFiles: string[] = [];
  let recordedSourceFiles: string[] = [];
  const fakeBuildSettings: Record<string, unknown> = {};
  const fakeProject = {
    hash: {
      project: {
        objects: {
          PBXGroup: { rootGroup: { children: [] } },
        },
      },
    },
    pbxTargetByName: () => null,
    addPbxGroup: (files: string[]) => {
      recordedGroupFiles = files;
      return { uuid: 'group-uuid' };
    },
    addToPbxGroup: () => {},
    addTarget: () => ({
      uuid: 'target-uuid',
      pbxNativeTarget: { buildConfigurationList: 'cfg-list' },
    }),
    addBuildPhase: (files: string[], phaseType: string) => {
      if (phaseType === 'PBXSourcesBuildPhase') {
        recordedSourceFiles = files;
      }
    },
    pbxXCConfigurationList: () => ({
      'cfg-list': { buildConfigurations: [{ value: 'cfg-1' }] },
    }),
    pbxXCBuildConfigurationSection: () => ({
      'cfg-1': { buildSettings: fakeBuildSettings },
    }),
  };

  const added = widgetPlugin.addWidgetSourcesToXcodeProject(
    fakeProject,
    'TideHandLiveActivityWidget',
    'com.fiftysea.tidehand.mobile.live-activity-widget',
    { version: '0.1.16', ios: { buildNumber: '92' } },
  );
  assert.equal(added, true);
  assert.deepEqual(recordedSourceFiles, ['TideHandLiveActivityWidget.swift', 'TideHandQuickCaptureWidget.swift']);
  assert.equal(recordedGroupFiles.includes('TideHandQuickCaptureWidget.swift'), true);
  assert.equal(fakeBuildSettings.IPHONEOS_DEPLOYMENT_TARGET, '"16.2"');

  // 2. app.config.ts Android intentFilters declare both `projects` and `quick-capture` hosts.
  const appConfigModule = (await import('../../../../app.config')) as {
    default: {
      expo: {
        android: {
          intentFilters: Array<{
            data: Array<{ scheme?: string; host?: string }>;
          }>;
        };
      };
    };
  };
  const androidHosts = appConfigModule.default.expo.android.intentFilters.flatMap((f) =>
    f.data.filter((d) => d.scheme === 'tidehand').map((d) => d.host),
  );
  assert.equal(androidHosts.includes('projects'), true);
  assert.equal(androidHosts.includes('quick-capture'), true);

  // 3. package.json registers both local native modules.
  const pkgJson = require(path.resolve(mobileRoot, 'package.json')) as {
    dependencies: Record<string, string>;
  };
  assert.equal(pkgJson.dependencies['tidehand-quick-capture'], 'file:./modules/tidehand-quick-capture');
  assert.equal(pkgJson.dependencies['tidehand-doc-scanner'], 'file:./modules/tidehand-doc-scanner');
});

test('[P0-1 & P1-4] /quick-capture auto-launch respects AppLockGate and manual segmented switches', () => {
  // Blocked while AppLockGate is locked even for deep-linked voice/scan modes.
  assert.equal(
    shouldAutoLaunchQuickCaptureMode({
      appLocked: true,
      isHydrating: false,
      hasTargetProject: true,
      mode: 'voice',
      pendingDeepLinkAutoLaunch: 'voice',
    }),
    null,
  );
  assert.equal(
    shouldAutoLaunchQuickCaptureMode({
      appLocked: true,
      isHydrating: false,
      hasTargetProject: true,
      mode: 'scan',
      pendingDeepLinkAutoLaunch: 'scan',
    }),
    null,
  );

  // Blocked while hydrating or without a writable project.
  assert.equal(
    shouldAutoLaunchQuickCaptureMode({
      appLocked: false,
      isHydrating: true,
      hasTargetProject: true,
      mode: 'voice',
      pendingDeepLinkAutoLaunch: 'voice',
    }),
    null,
  );

  // Allowed once unlocked & hydrated when deep-link mode matches.
  assert.equal(
    shouldAutoLaunchQuickCaptureMode({
      appLocked: false,
      isHydrating: false,
      hasTargetProject: true,
      mode: 'voice',
      pendingDeepLinkAutoLaunch: 'voice',
    }),
    'voice',
  );
  assert.equal(
    shouldAutoLaunchQuickCaptureMode({
      appLocked: false,
      isHydrating: false,
      hasTargetProject: true,
      mode: 'scan',
      pendingDeepLinkAutoLaunch: 'scan',
    }),
    'scan',
  );

  // Manual segment switching clears pendingDeepLinkAutoLaunch -> never hijacks screen.
  assert.equal(
    shouldAutoLaunchQuickCaptureMode({
      appLocked: false,
      isHydrating: false,
      hasTargetProject: true,
      mode: 'scan',
      pendingDeepLinkAutoLaunch: null,
    }),
    null,
  );
  assert.equal(
    shouldAutoLaunchQuickCaptureMode({
      appLocked: false,
      isHydrating: false,
      hasTargetProject: true,
      mode: 'voice',
      pendingDeepLinkAutoLaunch: 'scan',
    }),
    null,
  );
});

test('[P0-2] QuickCaptureWidgetSyncBridge never wipes widget snapshot during cold-start boot or empty hydration', () => {
  // Cold start before bootReady completes must skip even if activeHost is null.
  assert.equal(
    resolveQuickCaptureWidgetSyncAction({
      bootReady: false,
      hasActiveHost: false,
      demoMode: false,
      hydrationState: 'empty',
      projectCount: 0,
    }),
    'skip',
  );

  // After bootReady with paired host whose projects are not hydrated yet -> skip.
  assert.equal(
    resolveQuickCaptureWidgetSyncAction({
      bootReady: true,
      hasActiveHost: true,
      demoMode: false,
      hydrationState: 'empty',
      projectCount: 0,
    }),
    'skip',
  );

  // Once projects arrive or hydration finishes -> sync.
  assert.equal(
    resolveQuickCaptureWidgetSyncAction({
      bootReady: true,
      hasActiveHost: true,
      demoMode: false,
      hydrationState: 'empty',
      projectCount: 1,
    }),
    'sync',
  );
  assert.equal(
    resolveQuickCaptureWidgetSyncAction({
      bootReady: true,
      hasActiveHost: true,
      demoMode: false,
      hydrationState: 'hydrated',
      projectCount: 0,
    }),
    'sync',
  );

  // Only clear after bootReady when unpaired or in demo mode.
  assert.equal(
    resolveQuickCaptureWidgetSyncAction({
      bootReady: true,
      hasActiveHost: false,
      demoMode: false,
      hydrationState: 'empty',
      projectCount: 0,
    }),
    'clear',
  );
  assert.equal(
    resolveQuickCaptureWidgetSyncAction({
      bootReady: true,
      hasActiveHost: true,
      demoMode: true,
      hydrationState: 'hydrated',
      projectCount: 2,
    }),
    'clear',
  );
});

test('[P0-3] Siri AppIntent pending URL store delivers cold-start noteText idempotently and respects AppLock', async () => {
  let nativePending: string | null = 'tidehand://quick-capture?mode=daily&text=Buy%20milk%20after%20lab';
  const listeners = new Set<(event: { url: string }) => void>();
  const mockNative: NativeQuickCaptureModuleShape = {
    async consumePendingIntentUrl() {
      const current = nativePending;
      nativePending = null;
      return current;
    },
    addListener(_name, fn) {
      listeners.add(fn);
      return {
        remove() {
          listeners.delete(fn);
        },
      };
    },
  };

  const navigated: string[] = [];

  // While AppLockGate is locked, drain does NOT consume the native pending URL or navigate.
  const lockedResult = await drainPendingQuickCaptureIntent({
    appLocked: true,
    consumeUrl: () => consumePendingQuickCaptureIntentUrl(mockNative),
    interceptDeepLink: interceptIncomingDeepLink,
    navigate: (href) => navigated.push(href),
  });
  assert.equal(lockedResult, null);
  assert.equal(navigated.length, 0);
  assert.notEqual(nativePending, null);

  // Once unlocked, cold-start intent URL is consumed once and routed with dictated text intact.
  const unlockedResult = await drainPendingQuickCaptureIntent({
    appLocked: false,
    consumeUrl: () => consumePendingQuickCaptureIntentUrl(mockNative),
    interceptDeepLink: interceptIncomingDeepLink,
    navigate: (href) => navigated.push(href),
  });
  assert.equal(unlockedResult, '/quick-capture?mode=daily&text=Buy%20milk%20after%20lab');
  assert.deepEqual(navigated, ['/quick-capture?mode=daily&text=Buy%20milk%20after%20lab']);

  // Second drain is a clean no-op (idempotent).
  const secondResult = await drainPendingQuickCaptureIntent({
    appLocked: false,
    consumeUrl: () => consumePendingQuickCaptureIntentUrl(mockNative),
    interceptDeepLink: interceptIncomingDeepLink,
    navigate: (href) => navigated.push(href),
  });
  assert.equal(secondResult, null);
  assert.equal(navigated.length, 1);

  // Warm-start native event subscription receives emitted URLs and cleans up cleanly.
  const receivedEvents: string[] = [];
  const sub = addQuickCapturePendingIntentListener((e) => receivedEvents.push(e.url), mockNative);
  for (const fn of listeners) fn({ url: 'tidehand://quick-capture?mode=voice' });
  assert.deepEqual(receivedEvents, ['tidehand://quick-capture?mode=voice']);
  sub.remove();
  assert.equal(listeners.size, 0);
});

test('[P1-1] with-live-activity-widget idempotently adds missing Swift sources on incremental prebuild', () => {
  const require = createRequire(import.meta.url);
  const mobileRoot = process.cwd();
  const widgetPlugin = require(path.resolve(mobileRoot, 'plugins/with-live-activity-widget.js')) as {
    SOURCE_FILES: string[];
    addWidgetSourcesToXcodeProject: (
      project: Record<string, unknown>,
      targetName: string,
      bundleId: string,
      cfg: Record<string, unknown>,
    ) => boolean;
  };

  let uuidCounter = 0;
  const nextUuid = () => `UUID_${String(++uuidCounter).padStart(4, '0')}`;

  // Simulate an existing Xcode project from an older prebuild that only registered TideHandLiveActivityWidget.swift.
  const objects = {
    PBXFileReference: {
      FILE_REF_LIVE: {
        isa: 'PBXFileReference',
        lastKnownFileType: 'sourcecode.swift',
        path: 'TideHandLiveActivityWidget.swift',
        sourceTree: '"<group>"',
      },
      FILE_REF_LIVE_comment: 'TideHandLiveActivityWidget.swift',
    } as Record<string, unknown>,
    PBXBuildFile: {
      BUILD_FILE_LIVE: {
        isa: 'PBXBuildFile',
        fileRef: 'FILE_REF_LIVE',
        fileRef_comment: 'TideHandLiveActivityWidget.swift',
      },
      BUILD_FILE_LIVE_comment: 'TideHandLiveActivityWidget.swift in Sources',
    } as Record<string, unknown>,
    PBXGroup: {
      WIDGET_GROUP: {
        isa: 'PBXGroup',
        name: 'TideHandLiveActivityWidget',
        path: 'TideHandLiveActivityWidget',
        children: [{ value: 'FILE_REF_LIVE', comment: 'TideHandLiveActivityWidget.swift' }],
      },
      WIDGET_GROUP_comment: 'TideHandLiveActivityWidget',
    } as Record<string, unknown>,
    PBXSourcesBuildPhase: {
      SOURCES_PHASE: {
        isa: 'PBXSourcesBuildPhase',
        files: [{ value: 'BUILD_FILE_LIVE', comment: 'TideHandLiveActivityWidget.swift in Sources' }],
      },
      SOURCES_PHASE_comment: 'Sources',
    } as Record<string, unknown>,
    PBXNativeTarget: {
      TARGET_WIDGET: {
        isa: 'PBXNativeTarget',
        name: 'TideHandLiveActivityWidget',
        buildPhases: [{ value: 'SOURCES_PHASE', comment: 'Sources' }],
      },
      TARGET_WIDGET_comment: 'TideHandLiveActivityWidget',
    } as Record<string, unknown>,
  };

  const incrementalProject = {
    hash: { project: { objects } },
    generateUuid: nextUuid,
    pbxTargetByName: (name: string) =>
      name === 'TideHandLiveActivityWidget' ? objects.PBXNativeTarget.TARGET_WIDGET : null,
    findTargetKey: (name: string) => (name === 'TideHandLiveActivityWidget' ? 'TARGET_WIDGET' : null),
  };

  // First incremental run injects TideHandQuickCaptureWidget.swift into group, file refs, build files, and Sources phase.
  const firstModified = widgetPlugin.addWidgetSourcesToXcodeProject(
    incrementalProject,
    'TideHandLiveActivityWidget',
    'com.fiftysea.tidehand.mobile.live-activity-widget',
    { version: '0.1.16', ios: { buildNumber: '92' } },
  );
  assert.equal(firstModified, true);

  const groupChildren = (objects.PBXGroup.WIDGET_GROUP as { children: Array<{ value: string; comment: string }> })
    .children;
  const sourceFiles = (
    objects.PBXSourcesBuildPhase.SOURCES_PHASE as { files: Array<{ value: string; comment: string }> }
  ).files;
  assert.equal(groupChildren.length, 2);
  assert.equal(sourceFiles.length, 2);
  assert.equal(
    groupChildren.some((c) => c.comment === 'TideHandQuickCaptureWidget.swift'),
    true,
  );
  assert.equal(
    sourceFiles.some((f) => f.comment === 'TideHandQuickCaptureWidget.swift in Sources'),
    true,
  );

  const refCountAfterFirst = Object.keys(objects.PBXFileReference).filter((k) => !k.endsWith('_comment')).length;
  const buildFileCountAfterFirst = Object.keys(objects.PBXBuildFile).filter((k) => !k.endsWith('_comment')).length;
  assert.equal(refCountAfterFirst, 2);
  assert.equal(buildFileCountAfterFirst, 2);

  // Second incremental run is strictly idempotent: returns false and duplicates zero UUIDs or entries.
  const secondModified = widgetPlugin.addWidgetSourcesToXcodeProject(
    incrementalProject,
    'TideHandLiveActivityWidget',
    'com.fiftysea.tidehand.mobile.live-activity-widget',
    { version: '0.1.16', ios: { buildNumber: '92' } },
  );
  assert.equal(secondModified, false);
  assert.equal(groupChildren.length, 2);
  assert.equal(sourceFiles.length, 2);
  assert.equal(Object.keys(objects.PBXFileReference).filter((k) => !k.endsWith('_comment')).length, 2);
  assert.equal(Object.keys(objects.PBXBuildFile).filter((k) => !k.endsWith('_comment')).length, 2);
});

test('[P1-2] ACL downgrade via projectModes excludes revoked projects and multi-host unpair never wipes active host or re-emits', async () => {
  const staleProjects: MobileProjectSummary[] = [
    makeProject({ id: 'prj-downgraded', name: 'Lab Notes', remoteGrantMode: 'collaborate', lastActivityAt: 9000 }),
    makeProject({ id: 'prj-revoked', name: 'Removed Project', remoteGrantMode: 'collaborate', lastActivityAt: 8000 }),
    makeProject({ id: 'prj-allowed', name: 'Shared Thesis', remoteGrantMode: 'view_only', lastActivityAt: 7000 }),
  ];

  // Push-updated ACL downgraded prj-downgraded to view_only, revoked prj-revoked (omitted), and upgraded prj-allowed.
  const memberAcl = {
    ...makeMemberAcl(4),
    projectModes: {
      'prj-downgraded': 'view_only',
      'prj-allowed': 'collaborate',
    },
  } as EffectiveAclView;

  assert.deepEqual(
    filterWidgetEligibleProjects(staleProjects, memberAcl).map((p) => p.id),
    ['prj-allowed'],
  );
  assert.deepEqual(
    listQuickCaptureWritableProjects(staleProjects, memberAcl).map((p) => p.id),
    ['prj-allowed'],
  );

  // Multi-host unpair isolation + zero emitPrefsChanged re-write race.
  const prefsMap = new Map<string, string>([
    [QUICK_CAPTURE_DEFAULT_PROJECT_KEY, 'prj-allowed'],
    [QUICK_CAPTURE_LAST_DATE_KEY, '2026-12-22'],
  ]);
  bindQuickCapturePrefsStorage(() => ({
    getItemSync: (key) => prefsMap.get(key) ?? null,
    setItem: (key, val) => {
      prefsMap.set(key, val);
    },
    removeItem: (key) => {
      prefsMap.delete(key);
    },
  }));

  let clearNativeCalls = 0;
  let prefsEmitCount = 0;
  const unsub = subscribeQuickCaptureWidgetPrefs(() => {
    prefsEmitCount += 1;
  });

  try {
    const mockNative: NativeQuickCaptureModuleShape = {
      async clearWidgetSnapshot() {
        clearNativeCalls += 1;
        return true;
      },
    };

    // Wiping an inactive background host must NOT clear the active host's widget snapshot or prefs.
    const clearedOther = await clearQuickCaptureWidgetStateForHost('host-inactive', {
      activeHostId: 'host-active',
      nativeOverride: mockNative,
    });
    assert.equal(clearedOther, false);
    assert.equal(clearNativeCalls, 0);
    assert.equal(getQuickCaptureDefaultProjectId(), 'prj-allowed');

    // Wiping the active host clears native snapshot & prefs without re-emitting prefsChanged.
    const clearedActive = await clearQuickCaptureWidgetStateForHost('host-active', {
      activeHostId: 'host-active',
      nativeOverride: mockNative,
    });
    assert.equal(clearedActive, true);
    assert.equal(clearNativeCalls, 1);
    assert.equal(getQuickCaptureDefaultProjectId(), null);
    assert.equal(prefsEmitCount, 0);
  } finally {
    unsub();
    bindQuickCapturePrefsStorage(() => null);
  }
});

test('[P1-5] widget snapshot emits capturedDate for midnight rollover and sanitizes invalid dates', async () => {
  const capturedDate = '2026-12-22';

  // Snapshot carries capturedDate when todayCaptured is true and null when false.
  const synced: string[] = [];
  const mockNative: NativeQuickCaptureModuleShape = {
    async syncWidgetSnapshot(json: string) {
      synced.push(json);
      return true;
    },
  };
  await syncQuickCaptureWidgetSnapshot(
    {
      defaultProjectId: 'p1',
      defaultProjectName: 'Journal',
      appLockEnabled: false,
      todayCaptured: true,
      capturedDate,
      updatedAt: 1_766_400_000_000,
    },
    mockNative,
  );
  const firstPayload = JSON.parse(synced[0]!) as {
    capturedDate: string | null;
    todayCaptured: boolean;
    updatedAt: number;
  };
  assert.equal(firstPayload.capturedDate, capturedDate);
  assert.equal(firstPayload.todayCaptured, true);
  assert.equal(firstPayload.updatedAt, 1_766_400_000_000);

  // Malformed capturedDate is sanitized to null.
  await syncQuickCaptureWidgetSnapshot(
    {
      defaultProjectId: 'p1',
      defaultProjectName: 'Journal',
      appLockEnabled: false,
      todayCaptured: true,
      capturedDate: 'not-a-date',
      updatedAt: 1_766_400_000_000,
    },
    mockNative,
  );
  assert.equal((JSON.parse(synced[1]!) as { capturedDate: string | null }).capturedDate, null);

  // When todayCaptured is false, buildQuickCaptureWidgetSnapshot sets capturedDate to null even if a stale date was passed.
  const staleSnap = buildQuickCaptureWidgetSnapshot({
    projects: [makeProject({ id: 'p1', name: 'Journal' })],
    effectiveAcl: makeOwnerAcl(),
    appLockEnabled: false,
    todayCaptured: false,
    capturedDate: '2026-12-21',
    nowMs: new Date(2026, 11, 22, 8, 0, 0).getTime(),
  });
  assert.equal(staleSnap.todayCaptured, false);
  assert.equal(staleSnap.capturedDate, null);
});

test('[P2-1] quick-capture daily note path expands local date at capture time to prevent midnight drift', async () => {
  const preMidnightLocal = new Date(2026, 11, 22, 23, 58, 30);
  assert.equal(resolveQuickCaptureDailyNoteRelPath(preMidnightLocal), '01-Daily/2026/2026-12/2026-12-22.md');

  const storage = createMemoryStorage();
  const queue = createProjectOfflineQueueStore({ storage });
  const fence = { hostId: 'host-mac', principalId: 'owner-1', aclVersion: 5 };
  const project = makeProject({ id: 'proj-daily', name: 'Journal' });

  // Offline capture at 23:58 local time locks the target file to 2026-12-22.md (no unresolved {{YYYY}} tokens).
  await submitQuickCaptureText({
    mode: 'daily',
    project,
    text: 'Late night reflection',
    isOnline: false,
    cacheFence: fence,
    appendProjectFile: async () => {},
    createProjectEntry: async () => {},
    deps: {
      queue,
      now: () => preMidnightLocal,
      onMarkTodayCaptured: () => {},
    },
  });
  const queued = queue.listForHost('host-mac');
  assert.equal(queued.length, 1);
  assert.equal(queued[0]!.relPath, '01-Daily/2026/2026-12/2026-12-22.md');
  assert.equal(queued[0]!.sectionHeading, '### 23:58');

  // Online capture also uses the expanded local date path.
  let recordedOnlinePath = '';
  await submitQuickCaptureText({
    mode: 'daily',
    project,
    text: 'Online reflection',
    isOnline: true,
    cacheFence: fence,
    appendProjectFile: async ({ relPath }) => {
      recordedOnlinePath = relPath;
    },
    createProjectEntry: async () => {},
    deps: {
      now: () => preMidnightLocal,
      onMarkTodayCaptured: () => {},
    },
  });
  assert.equal(recordedOnlinePath, '01-Daily/2026/2026-12/2026-12-22.md');
});
