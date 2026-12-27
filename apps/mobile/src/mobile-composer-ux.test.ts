import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyMobileTextChangeWithAtomicMentions,
  buildAssistantFoldSummary,
  COLLAPSED_CODE_LINES,
  detectComposerTrigger,
  filterSlashCommands,
  insertTrackedMention,
  insertTriggerAtCaret,
  isAssistantMessageCollapsible,
  LONG_CODE_LINES,
  matchesSessionFilter,
  mergeLocalDraftIntoRuntimeState,
  rankMentionCandidates,
  removeBareTriggerAtCaret,
  resolveConversationRuntimeState,
  serializeDraftToWire,
  shouldAutoCollapseUserMessage,
  type MentionCandidate,
} from '@tidehand/composer-kit';
import { formatMobileBotMentionToken, renderMobileMentionText } from './features/groups/groupChatStore';
import { MOBILE_REMOTE_CAPABILITIES } from './transport/connectHost';

test('Mobile advertises composer-ux-v1 capability and decodes all structured mention tokens', () => {
  assert.ok(MOBILE_REMOTE_CAPABILITIES.includes('composer-ux-v1'));
  const botWire = formatMobileBotMentionToken({ id: 'bot-arch', name: '架构师' });
  assert.equal(botWire, '@[架构师](bot:bot-arch)');
  const rendered = renderMobileMentionText(
    `请 ${botWire} 用 @[review-code](skill:sk-1) 检查 @[my spec (v2).md](file+uri:docs%2Fmy%20spec%20%28v2%29.md)`,
  );
  assert.equal(rendered, '请 @架构师 用 @review-code 检查 @my spec (v2).md');
});

test('Mobile mid-sentence @, full-width ＠, Pinyin initials, and two-step atomic Backspace', () => {
  const catalog: MentionCandidate[] = [
    { kind: 'bot', id: 'b-1', label: '架构师', subtitle: '系统架构' },
    { kind: 'skill', id: 's-1', label: 'review-code', subtitle: '代码审查' },
    { kind: 'file', id: 'src/app.ts', label: 'app.ts', relPath: 'src/app.ts' },
  ];

  // Full-width ＠ trigger mid-sentence + Chinese Pinyin initial search ("jgs" -> 架构师)
  const trigger = detectComposerTrigger('帮我问下 ＠jgs', 9, 9, {
    allowSlash: true,
    allowDunhaoSlash: true,
    trackedSpans: [],
  });
  assert.ok(trigger && trigger.mode === 'mention');
  assert.equal(trigger.query, 'jgs');
  const ranked = rankMentionCandidates(catalog, trigger.query, { category: 'all', isGroupChat: false });
  assert.equal(ranked[0]?.item.id, 'b-1');

  // Insert tracked mention and verify 2-step atomic backspace on Mobile onChangeText
  const inserted = insertTrackedMention(
    '帮我问下 ＠jgs',
    [],
    { start: trigger.start, end: trigger.end },
    {
      kind: 'bot',
      id: 'b-1',
      label: '架构师',
    },
  );
  assert.equal(inserted.text, '帮我问下 @架构师 ');
  assert.equal(inserted.tracked.length, 1);

  // Step 1: deleting trailing space leaves chip intact
  const step1 = applyMobileTextChangeWithAtomicMentions(inserted.text, '帮我问下 @架构师', inserted.tracked, {
    start: inserted.caret,
    end: inserted.caret,
  });
  assert.equal(step1.text, '帮我问下 @架构师');
  assert.equal(step1.tracked.length, 1);

  // Step 2: deleting last char of chip removes whole chip atomically
  const step2 = applyMobileTextChangeWithAtomicMentions(
    step1.text,
    '帮我问下 @架构',
    step1.tracked,
    step1.selection ?? { start: step1.text.length, end: step1.text.length },
  );
  assert.equal(step2.text, '帮我问下 ');
  assert.equal(step2.tracked.length, 0);

  // Wire serialization combines inline mentions and top Context Tray refs
  const serialized = serializeDraftToWire(inserted.text, inserted.tracked, [
    { kind: 'file', id: 'src/app.ts', label: 'app.ts' },
  ]);
  assert.equal(serialized.wireText, '帮我问下 @[架构师](bot:b-1)');
  assert.equal(serialized.contextRefs.length, 2);
});

test('Mobile slash commands, long-message collapse thresholds, and 6-state session arbiter', () => {
  const mobileSlash = filterSlashCommands('', { platform: 'mobile', isGroupChat: false });
  assert.ok(mobileSlash.some((c) => c.id === 'plan'));
  assert.ok(mobileSlash.some((c) => c.id === 'export'));

  // Mobile user long-message auto-collapse threshold (>6 lines -> clamped to 5) & aligned code block (28 -> 18)
  assert.equal(LONG_CODE_LINES, 28);
  assert.equal(COLLAPSED_CODE_LINES, 18);
  const longUser = Array.from({ length: 8 }, (_, i) => `Line ${i + 1}`).join('\n');
  const fold = shouldAutoCollapseUserMessage(longUser, { platform: 'mobile' });
  assert.equal(fold.shouldCollapse, true);
  assert.equal(fold.clampLines, 5);

  const longAssistant = `# Architecture Review\n\n${'Detail paragraph. '.repeat(120)}\n\`\`\`ts\nconst x = 1;\n\`\`\``;
  assert.equal(isAssistantMessageCollapsible(longAssistant), true);
  const summary = buildAssistantFoldSummary(longAssistant);
  assert.equal(summary.headline, 'Architecture Review');
  assert.equal(summary.codeBlockCount, 1);

  // 6-state priority: awaiting > error > running > unread_done > draft > idle
  assert.equal(
    resolveConversationRuntimeState({ pendingAttentionCount: 1, hasRecentError: true, isRunning: true }),
    'awaiting',
  );
  assert.equal(resolveConversationRuntimeState({ hasRecentError: true, isRunning: true, unreadDone: true }), 'error');
  assert.equal(
    mergeLocalDraftIntoRuntimeState(
      { state: 'idle', queuedCount: 0, pendingAttentionCount: 0, unreadDone: false },
      true,
    ),
    'draft',
  );
  assert.equal(matchesSessionFilter({ archived: false, state: 'running' }, 'active'), true);
  assert.equal(matchesSessionFilter({ archived: false, state: 'awaiting' }, 'active'), true);
  assert.equal(matchesSessionFilter({ archived: false, state: 'awaiting' }, 'attention'), true);
  assert.equal(matchesSessionFilter({ archived: false, state: 'unread_done' }, 'attention'), true);
  assert.equal(matchesSessionFilter({ archived: true, state: 'idle' }, 'archived'), true);
  assert.equal(matchesSessionFilter({ archived: true, state: 'idle' }, 'all'), false);
});

test('Mobile @ and / quick triggers are idempotent and cleanly revert bare sigils on toggle', () => {
  const first = insertTriggerAtCaret('总结一下', [], { start: 4, end: 4 }, '@');
  assert.equal(first.text, '总结一下 @');
  assert.equal(first.addedLeadSpace, true);
  assert.equal(first.inserted, true);

  // Tapping `@` again while bare `@` is active never appends a second `@`
  const dup = insertTriggerAtCaret(first.text, first.tracked, { start: first.caret, end: first.caret }, '@');
  assert.equal(dup.inserted, false);
  assert.equal(dup.text, '总结一下 @');

  // Toggle off cleans both `@` and its automatic leading space
  const active = detectComposerTrigger(first.text, first.caret, first.caret);
  assert.ok(active && active.mode === 'mention');
  const reverted = removeBareTriggerAtCaret(first.text, first.tracked, active, { hadLeadSpace: first.addedLeadSpace });
  assert.equal(reverted.removed, true);
  assert.equal(reverted.text, '总结一下');

  // Empty-draft `/` inserts `/` and cleanly removes on toggle off
  const slash = insertTriggerAtCaret('', [], { start: 0, end: 0 }, '/');
  assert.equal(slash.text, '/');
  const slashActive = detectComposerTrigger(slash.text, slash.caret, slash.caret);
  assert.ok(slashActive && slashActive.mode === 'slash');
  const slashReverted = removeBareTriggerAtCaret(slash.text, slash.tracked, slashActive);
  assert.equal(slashReverted.text, '');
});

test('Mobile mid-sentence caret inference preserves trigger detection in middle of draft', () => {
  const prevText = 'hello world';
  const nextText = 'hello @world';
  const prevSel = { start: 6, end: 6 };
  const inferredCaret = Math.max(0, Math.min(nextText.length, prevSel.start + (nextText.length - prevText.length)));
  assert.equal(inferredCaret, 7);
  const trigger = detectComposerTrigger(nextText, inferredCaret, inferredCaret, {
    allowSlash: true,
    allowDunhaoSlash: true,
    trackedSpans: [],
  });
  assert.ok(trigger && trigger.mode === 'mention');
  assert.equal(trigger.start, 6);
  assert.equal(trigger.end, 7);
  assert.equal(trigger.query, '');
});

test('resolveSessionStateIndicatorSpec distinguishes error icon, reduceMotion-aware running pulse, and status dots', async () => {
  const { resolveSessionStateIndicatorSpec } = await import('./components/sessionStateIndicatorSpec');
  assert.deepEqual(resolveSessionStateIndicatorSpec('idle', false), { kind: 'none' });
  assert.deepEqual(resolveSessionStateIndicatorSpec('error', false), {
    kind: 'icon',
    icon: 'alertCircle',
    tone: 'danger',
    size: 14,
  });
  assert.deepEqual(resolveSessionStateIndicatorSpec('draft', false), {
    kind: 'icon',
    icon: 'edit',
    tone: 'muted',
    size: 13,
  });
  assert.deepEqual(resolveSessionStateIndicatorSpec('running', false), { kind: 'running', pulse: true });
  assert.deepEqual(resolveSessionStateIndicatorSpec('running', true), { kind: 'running', pulse: false });
  assert.deepEqual(resolveSessionStateIndicatorSpec('awaiting', false), { kind: 'dot', tone: 'warning' });
  assert.deepEqual(resolveSessionStateIndicatorSpec('unread_done', false), { kind: 'dot', tone: 'success' });
});
