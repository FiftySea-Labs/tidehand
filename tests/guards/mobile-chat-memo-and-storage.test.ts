import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const root = process.cwd();

test('Mobile chat screens preserve memoized list/modal boundaries, stable callbacks, and OS memoryWarning cache eviction', () => {
  const botViewSrc = readFileSync(resolve(root, 'apps/mobile/src/features/bots/EmbeddedBotChatView.tsx'), 'utf8');
  const botCallbacksSrc = readFileSync(
    resolve(root, 'apps/mobile/src/features/bots/useBotChatStableCallbacks.ts'),
    'utf8',
  );
  const botStreamSrc = readFileSync(resolve(root, 'apps/mobile/src/components/BotChatStreamView.tsx'), 'utf8');
  const botModalsSrc = readFileSync(
    resolve(root, 'apps/mobile/src/components/bot-chat/BotChatScreenModals.tsx'),
    'utf8',
  );
  const botModalsTypesSrc = readFileSync(
    resolve(root, 'apps/mobile/src/components/bot-chat/botChatScreenModalsTypes.ts'),
    'utf8',
  );
  const permissionPickerSrc = readFileSync(
    resolve(root, 'apps/mobile/src/components/PermissionPolicyPicker.tsx'),
    'utf8',
  );
  const groupViewSrc = readFileSync(resolve(root, 'apps/mobile/src/features/groups/EmbeddedGroupChatView.tsx'), 'utf8');
  const groupListSrc = readFileSync(
    resolve(root, 'apps/mobile/src/components/group-chat/GroupChatMessageList.tsx'),
    'utf8',
  );
  const osLifecycleSrc = readFileSync(
    resolve(root, 'apps/mobile/src/context/remote-app/useOsAndPushLifecycle.ts'),
    'utf8',
  );
  const initialBottomSrc = readFileSync(
    resolve(root, 'apps/mobile/src/features/chat/useMobileInitialBottomScroll.ts'),
    'utf8',
  );
  const shareHookSrc = readFileSync(
    resolve(root, 'apps/mobile/src/features/bots/useMobileConversationShare.ts'),
    'utf8',
  );
  const persistentStorageSrc = readFileSync(resolve(root, 'apps/mobile/src/transport/persistentStorage.ts'), 'utf8');

  // 1:1 BOT chat passes boolean `hasDraft` and stable callbacks to memoized BotChatScreenModals & BotChatMessageList.
  assert.match(botModalsTypesSrc, /\bhasDraft:\s*boolean;/);
  assert.doesNotMatch(botModalsTypesSrc, /\bdraft:\s*string;/);
  assert.match(botModalsSrc, /export const BotChatScreenModals = React\.memo\(/);
  assert.match(botModalsSrc, /draftSessionId=\{hasDraft \? resolvedSessionId : undefined\}/);
  assert.match(botModalsSrc, /useModalEverOpened\(/);
  assert.match(botViewSrc, /<BotChatScreenModals[\s\S]*?hasDraft=\{hasDraft\}/);
  assert.doesNotMatch(botViewSrc, /<BotChatScreenModals[\s\S]*?\bdraft=\{draft\}/);
  assert.match(botViewSrc, /onOpenMemoryReads=\{botId \? handleOpenMemoryReadsCb : undefined\}/);
  assert.match(botViewSrc, /onInspectMemory=\{allowWriteMemory \? handleInspectMemoryCb : undefined\}/);
  assert.match(botViewSrc, /onProactiveFeedbackAction=\{handleProactiveFeedbackActionCb\}/);
  assert.match(botViewSrc, /onReorderQueuedMessages=\{handleReorderQueuedMessagesCb\}/);
  assert.match(botViewSrc, /onResetModelAndRetryFailedRun=\{[\s\S]*?handleResetModelAndRetryFailedRunCb/);
  assert.match(botViewSrc, /composerKitRef\.current\.clearComposerState\(\)/);
  assert.match(botCallbacksSrc, /useCallback\(/);

  // useBotTrustUpgradeHandler keeps a ref-backed stable useCallback so onUpgradeTrusted never defeats React.memo.
  const trustHookBlock = permissionPickerSrc.slice(
    permissionPickerSrc.indexOf('export function useBotTrustUpgradeHandler('),
    permissionPickerSrc.indexOf('export async function upgradeBotToTrustedAndAllow('),
  );
  assert.match(trustHookBlock, /useRef\(/);
  assert.match(trustHookBlock, /const stableHandler = useCallback\(/);
  assert.match(trustHookBlock, /return hasAnyUpgradeableBot \? stableHandler : undefined;/);

  // BotChatStreamView includes sessionA2uiBlocks in renderMessage and omits it from listFooter.
  const renderMessageBlock = botStreamSrc.slice(
    botStreamSrc.indexOf('const renderMessage = useCallback('),
    botStreamSrc.indexOf('const listHeader = useMemo('),
  );
  const listFooterBlock = botStreamSrc.slice(
    botStreamSrc.indexOf('const listFooter = useMemo('),
    botStreamSrc.indexOf('const effectiveInitialScrollIndex'),
  );
  assert.match(renderMessageBlock, /\bsessionA2uiBlocks,\s*\]/);
  assert.doesNotMatch(listFooterBlock, /\bsessionA2uiBlocks\b/);

  // Group chat extracts LegendList into memoized GroupChatMessageList decoupled from draft.
  assert.match(groupListSrc, /export const GroupChatMessageList = React\.memo\(/);
  assert.match(groupListSrc, /<LegendList/);
  assert.match(groupListSrc, /const refreshControl = useMemo\(/);
  assert.match(groupViewSrc, /<GroupChatMessageList/);
  assert.doesNotMatch(groupViewSrc, /<LegendList[\s>]/);
  assert.doesNotMatch(groupViewSrc, /<RefreshControl[\s>]/);

  // Hooks returning controller objects are memoized so downstream callbacks stay stable.
  assert.match(initialBottomSrc, /return useMemo\(/);
  assert.match(shareHookSrc, /return useMemo<MobileConversationShareController>\(/);

  // OS memoryWarning evicts disk-backed persistent file storage memory cache.
  assert.match(osLifecycleSrc, /clearPersistentFileStorageMemoryCache\(\)/);

  // Persistent storage splits owned meta prefixes from FileKV-active page/project prefixes.
  assert.match(persistentStorageSrc, /preservedLegacyPrefixes:\s*LEGACY_ENCRYPTED_CACHE_PREFIXES/);
  assert.match(persistentStorageSrc, /ownedLegacyPrefixes:\s*LEGACY_ENCRYPTED_META_PREFIXES/);
});
