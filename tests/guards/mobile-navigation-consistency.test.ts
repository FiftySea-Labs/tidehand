import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
}

test('P0-1: phone project document route uses native stack edge-swipe with fullScreenGestureEnabled=false and reactive usePreventRemove', () => {
  const fileScreen = readRepoFile('apps/mobile/app/projects/[projectId]/file.tsx');
  assert.ok(fileScreen.includes('gestureEnabled: true'));
  assert.ok(fileScreen.includes('fullScreenGestureEnabled: false'));
  assert.ok(fileScreen.includes('keyboardHandlingEnabled: true'));
  assert.ok(fileScreen.includes('usePreventRemove(isDirty,'));
  assert.ok(!fileScreen.includes('usePreventRemove(isDirty && !bypassPreventRemoveRef.current'));
  assert.ok(fileScreen.includes('consumePreloadedFile('));
  assert.ok(fileScreen.includes('useSafeBack('));
  assert.ok(fileScreen.includes('useGuardedPush('));

  const projectScreen = readRepoFile('apps/mobile/app/projects/[projectId]/index.tsx');
  assert.ok(projectScreen.includes('useSplitDetailRoot()'));
  assert.ok(projectScreen.includes('useProjectPhoneFileBridge('));
  assert.ok(projectScreen.includes('useWideProjectPreventRemove('));
  assert.ok(!projectScreen.includes('onBack={() => router.back()}'));

  const clearWorkspace = readRepoFile('apps/mobile/src/context/remote-app/clearWorkspaceView.ts');
  assert.ok(clearWorkspace.includes('useProjectStudioStore.getState().clearAll()'));

  const incomingShare = readRepoFile('apps/mobile/app/incoming-share.tsx');
  assert.ok(incomingShare.includes('usePreventRemove(Boolean(selectedProjectId) || submitting,'));
  assert.ok(incomingShare.includes('if (event.defaultPrevented) return;'));
  assert.ok(
    incomingShare.indexOf('usePreventRemove(') < incomingShare.indexOf("addListener('beforeRemove'"),
    'usePreventRemove must register before beforeRemove cleanup listener',
  );
});

test('P0-2: core detail routes guard back navigation against cold-start stack depth 1', () => {
  const guardedFiles = [
    'apps/mobile/src/features/bots/EmbeddedBotChatView.tsx',
    'apps/mobile/src/features/groups/EmbeddedGroupChatView.tsx',
    'apps/mobile/src/components/bot-chat/BotChatScreenModals.tsx',
    'apps/mobile/app/flows/[flowId]/index.tsx',
    'apps/mobile/app/flows/[flowId]/runs/[runId].tsx',
  ];
  for (const rel of guardedFiles) {
    const src = readRepoFile(rel);
    assert.ok(src.includes('goBackGuarded('), `${rel} must use goBackGuarded instead of bare router.back()`);
    assert.ok(!src.includes('router.back()'), `${rel} must not contain bare router.back()`);
  }
});

test('P0-4 & P0-5 & P1-5: AppLockGate consumes Android Back, pageSheets avoid iOS wedge, and modals route through SafeModal', () => {
  const appLock = readRepoFile('apps/mobile/src/components/AppLockGate.tsx');
  assert.ok(appLock.includes("BackHandler.addEventListener('hardwareBackPress'"));

  const draftEditor = readRepoFile('apps/mobile/src/features/projects/quick-capture/ProjectDraftEditor.tsx');
  assert.ok(draftEditor.includes('<SafeModal'));
  assert.ok(!draftEditor.includes('<Modal '));
  assert.ok(draftEditor.includes("Platform.OS === 'ios'"));

  const libModal = readRepoFile('apps/mobile/src/components/LibraryDetailModal.tsx');
  assert.ok(libModal.includes("Platform.OS === 'ios'"));

  const syncMgr = readRepoFile('apps/mobile/src/features/projects/ProjectSyncManager.tsx');
  assert.ok(syncMgr.includes('<SafeModal') && !syncMgr.includes('<Modal '));

  const cachedPreview = readRepoFile('apps/mobile/src/features/sessions/CachedSessionPreview.tsx');
  assert.ok(cachedPreview.includes('<SafeModal') && !cachedPreview.includes('<Modal '));

  const offlineItems = readRepoFile('apps/mobile/src/features/projects/quick-capture/OfflineProjectItems.tsx');
  assert.ok(offlineItems.includes('<SafeModal') && !offlineItems.includes('<Modal '));

  const flowEditor = readRepoFile('apps/mobile/src/components/FlowEditorModal.tsx');
  assert.ok(flowEditor.includes('AvatarPickerContent'));
  assert.ok(!flowEditor.includes('<AvatarPickerSheet'));
  assert.ok(flowEditor.includes('useModalStepBack'));
});
