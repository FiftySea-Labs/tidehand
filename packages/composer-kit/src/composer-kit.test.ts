import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyMobileTextChangeWithAtomicMentions,
  buildAssistantFoldSummary,
  clearSessionRuntimeSummaryOnRead,
  collectUniqueContextRefs,
  detectComposerTrigger,
  estimateVisualLines,
  filterSlashCommands,
  filterSlashSkills,
  formatMentionToken,
  handleAtomicMentionBackspace,
  insertTrackedMention,
  insertTriggerAtCaret,
  isAssistantMessageCollapsible,
  matchesSessionFilter,
  mergeLocalDraftIntoRuntimeState,
  parseMentionTokens,
  parseSlashInvocation,
  parseSlashSkillInvocation,
  rankMentionCandidates,
  reconcileTrackedDraftEdit,
  removeBareTriggerAtCaret,
  removeTriggerRange,
  renderMentionDisplayText,
  resolveConversationRuntimeState,
  serializeDraftToWire,
  shouldAutoCollapseUserMessage,
  splitDraftDisplaySegments,
  splitMentionSegments,
  type MentionCandidate,
} from './index';

test('wire format round-trips all 7 mention kinds including URI-encoded paths and legacy bot tokens', () => {
  const bot = formatMentionToken('bot', 'bot_arch', '架构师');
  assert.equal(bot, '@[架构师](bot:bot_arch)');

  const file = formatMentionToken('file', 'docs/my spec (v2).md', 'my spec (v2).md');
  assert.ok(file.includes('(file+uri:'));

  const dir = formatMentionToken('dir', 'src/renderer/features/bots', 'features/bots/');
  const skill = formatMentionToken('skill', 'skill_cr', 'review-code');
  const flow = formatMentionToken('flow', 'flow_daily', '每日巡检');
  const session = formatMentionToken('session', 'sess_42', '昨天接口排查');
  const all = formatMentionToken('all', '__all__', 'all');
  assert.equal(all, '@all');

  const combined = `请 ${bot} 看 ${file} 与 ${dir}，用 ${skill} 跑 ${flow} 参考 ${session}，抄送 ${all}`;
  const parsed = parseMentionTokens(combined);
  assert.equal(parsed.length, 6);
  assert.deepEqual(
    parsed.map((p) => [p.kind, p.id, p.label]),
    [
      ['bot', 'bot_arch', '架构师'],
      ['file', 'docs/my spec (v2).md', 'my spec (v2).md'],
      ['dir', 'src/renderer/features/bots', 'features/bots/'],
      ['skill', 'skill_cr', 'review-code'],
      ['flow', 'flow_daily', '每日巡检'],
      ['session', 'sess_42', '昨天接口排查'],
    ],
  );

  const display = renderMentionDisplayText(combined);
  assert.equal(
    display,
    '请 @架构师 看 @my spec (v2).md 与 @features/bots/，用 @review-code 跑 @每日巡检 参考 @昨天接口排查，抄送 @all',
  );

  const segments = splitMentionSegments(combined, { highlightAllBroadcast: true });
  const mentionKinds = segments.filter((s) => s.kind === 'mention').map((s) => s.mentionKind);
  assert.deepEqual(mentionKinds, ['bot', 'file', 'dir', 'skill', 'flow', 'session', 'all']);

  const refs = collectUniqueContextRefs(combined, [{ kind: 'file', id: 'docs/my spec (v2).md', label: 'dup' }]);
  assert.equal(refs.length, 6);
});

test('trigger detection supports mid-sentence caret, full-width ＠, doc-start 、, and blocks emails', () => {
  // Mid-sentence trigger
  const mid = detectComposerTrigger('请让@jg帮忙看看后面文字', 5, 5);
  assert.deepEqual(mid, { mode: 'mention', query: 'jg', start: 2, end: 5 });

  // Full-width CJK ＠
  const wide = detectComposerTrigger('帮我看下＠arc', 8, 8);
  assert.deepEqual(wide, { mode: 'mention', query: 'arc', start: 4, end: 8, fullWidth: true });

  // Email never triggers
  assert.equal(detectComposerTrigger('contact foo@example.com', 16, 16), undefined);

  // Doc-start slash and Chinese dunhao 、
  assert.deepEqual(detectComposerTrigger('/comp', 5, 5), { mode: 'slash', query: 'comp', start: 0, end: 5 });
  assert.deepEqual(detectComposerTrigger('、new', 4, 4), {
    mode: 'slash',
    query: 'new',
    start: 0,
    end: 4,
    alias: 'dunhao',
  });
  // Mid-sentence dunhao must NOT trigger slash
  assert.equal(detectComposerTrigger('甲、乙', 3, 3), undefined);

  // Already tracked mention span must NOT re-open palette
  const suppressed = detectComposerTrigger('@架构师', 4, 4, { trackedSpans: [{ start: 0, end: 4 }] });
  assert.equal(suppressed, undefined);
});

test('two-step atomic backspace and mobile text-change reconciliation protect picked chips', () => {
  const step1 = insertTrackedMention(
    '请让 @jg 看下',
    [],
    { start: 3, end: 6 },
    { kind: 'bot', id: 'b1', label: '架构师' },
  );
  assert.equal(step1.text, '请让 @架构师 看下');
  assert.equal(step1.caret, 8);
  assert.equal(step1.tracked.length, 1);

  // Step 1 Backspace: deletes trailing space only
  const bs1 = handleAtomicMentionBackspace(step1.text, 8, step1.tracked);
  assert.equal(bs1.handled, true);
  if (bs1.handled) {
    assert.equal(bs1.step, 'space');
    assert.equal(bs1.text, '请让 @架构师看下');
    assert.equal(bs1.caret, 7);
    assert.equal(bs1.tracked.length, 1);

    // Step 2 Backspace: atomically removes entire chip
    const bs2 = handleAtomicMentionBackspace(bs1.text, bs1.caret, bs1.tracked);
    assert.equal(bs2.handled, true);
    if (bs2.handled) {
      assert.equal(bs2.step, 'chip');
      assert.equal(bs2.text, '请让 看下');
      assert.equal(bs2.caret, 3);
      assert.equal(bs2.tracked.length, 0);
    }
  }

  // Mobile onChangeText single-char deletion of chip tail promotes to atomic deletion
  const mob = applyMobileTextChangeWithAtomicMentions('请让 @架构师看下', '请让 @架构看下', [
    { kind: 'bot', id: 'b1', label: '架构师', displayText: '@架构师', start: 3, end: 7 },
  ]);
  assert.equal(mob.text, '请让 看下');
  assert.equal(mob.tracked.length, 0);
  assert.deepEqual(mob.selection, { start: 3, end: 3 });

  // Prefix typing shifts tracked mention cleanly
  const shifted = reconcileTrackedDraftEdit(step1.text, `你好，${step1.text}`, step1.tracked, { start: 0, end: 0 });
  assert.equal(shifted[0]?.start, 6);
  assert.equal(shifted[0]?.end, 10);

  const wire = serializeDraftToWire(`你好，${step1.text}`, shifted, [{ kind: 'file', id: 'src/a.ts', label: 'a.ts' }]);
  assert.equal(wire.wireText, '你好，请让 @[架构师](bot:b1) 看下');
  assert.equal(wire.contextRefs.length, 2);

  const segs = splitDraftDisplaySegments(`你好，${step1.text}`, shifted);
  assert.equal(segs.length, 3);
  assert.equal(segs[1]?.kind, 'mention');
});

test('CJK pinyin initials, fuzzy ranking, and frecency work identically without external deps', () => {
  const candidates: MentionCandidate[] = [
    { kind: 'bot', id: 'b1', label: '架构师', subtitle: '系统架构' },
    { kind: 'bot', id: 'b2', label: '前端搭档', subtitle: 'UI 组件' },
    {
      kind: 'file',
      id: 'src/renderer/BotComposer.tsx',
      label: 'BotComposer.tsx',
      relPath: 'src/renderer/BotComposer.tsx',
    },
    { kind: 'skill', id: 's1', label: 'review-code', subtitle: '代码审查' },
  ];

  const pyHits = rankMentionCandidates(candidates, 'jgs');
  assert.equal(pyHits[0]?.item.id, 'b1');
  assert.deepEqual(pyHits[0]?.matchRanges, [[0, 3]]);

  const fuzzyFile = rankMentionCandidates(candidates, 'bcmp');
  assert.equal(fuzzyFile[0]?.item.id, 'src/renderer/BotComposer.tsx');

  const now = 1_700_000_000_000;
  const emptyWithRecency = rankMentionCandidates(candidates, '', {
    now,
    recencyMap: { 'skill:s1': now - 10_000 },
  });
  assert.equal(emptyWithRecency[0]?.item.id, 's1');
});

test('slash command catalog, long-message heuristics, and 6-state status arbiter enforce contracts', () => {
  const mobileSlash = filterSlashCommands('', { platform: 'mobile' });
  assert.ok(mobileSlash.some((c) => c.id === 'compact'));
  assert.ok(mobileSlash.some((c) => c.id === 'plan'));
  assert.deepEqual(parseSlashInvocation('/compact keep errors'), { id: 'compact', arg: 'keep errors' });

  const longUser = Array.from({ length: 12 }, (_, i) => `Line ${i + 1}: detailed requirement text`).join('\n');
  assert.equal(shouldAutoCollapseUserMessage(longUser, { platform: 'desktop' }).shouldCollapse, true);
  assert.equal(shouldAutoCollapseUserMessage('short hello', { platform: 'mobile' }).shouldCollapse, false);
  assert.ok(estimateVisualLines(longUser, 'desktop') >= 12);

  const longAssistant =
    '# Architecture Review\n\n' + 'Details about dual-platform sync.\n'.repeat(60) + '```ts\nconst x = 1;\n```\n';
  assert.equal(isAssistantMessageCollapsible(longAssistant), true);
  const summary = buildAssistantFoldSummary(longAssistant);
  assert.equal(summary.headline, 'Architecture Review');
  assert.equal(summary.codeBlockCount, 1);

  assert.equal(
    resolveConversationRuntimeState({
      pendingAttentionCount: 1,
      hasRecentError: true,
      isRunning: true,
      unreadDone: true,
      hasLocalDraft: true,
    }),
    'awaiting',
  );
  assert.equal(resolveConversationRuntimeState({ hasRecentError: true, isRunning: true }), 'error');
  assert.equal(resolveConversationRuntimeState({ isRunning: true, unreadDone: true }), 'running');
  assert.equal(resolveConversationRuntimeState({ unreadDone: true, hasLocalDraft: true }), 'unread_done');
  assert.equal(mergeLocalDraftIntoRuntimeState(undefined, true), 'draft');
  assert.equal(
    matchesSessionFilter(
      {
        archived: false,
        runtimeSummary: { state: 'awaiting', queuedCount: 0, pendingAttentionCount: 1, unreadDone: false },
      },
      'attention',
    ),
    true,
  );

  // clearSessionRuntimeSummaryOnRead clears both unread_done and error (including lastError/lastErrorAt)
  // while preserving awaiting and downgrading error -> running when active/queued runs remain.
  assert.deepEqual(
    clearSessionRuntimeSummaryOnRead({
      state: 'error',
      queuedCount: 0,
      pendingAttentionCount: 0,
      unreadDone: false,
      hasUnreadMessage: false,
      lastError: 'MODEL_TOOL_DENIED',
      lastErrorAt: 5_000,
    }),
    {
      state: 'idle',
      queuedCount: 0,
      pendingAttentionCount: 0,
      unreadDone: false,
      hasUnreadMessage: false,
    },
  );
  assert.equal(
    clearSessionRuntimeSummaryOnRead(
      {
        state: 'error',
        queuedCount: 0,
        pendingAttentionCount: 0,
        unreadDone: false,
        lastError: 'PARTIAL_BOT_FAILED',
        lastErrorAt: 5_000,
      },
      { isRunning: true },
    )?.state,
    'running',
  );
  assert.equal(
    clearSessionRuntimeSummaryOnRead({
      state: 'error',
      queuedCount: 1,
      pendingAttentionCount: 0,
      unreadDone: false,
      lastError: 'PREV_FAILED',
      lastErrorAt: 5_000,
    })?.state,
    'running',
  );
  assert.equal(
    clearSessionRuntimeSummaryOnRead({
      state: 'awaiting',
      queuedCount: 0,
      pendingAttentionCount: 1,
      unreadDone: false,
    })?.state,
    'awaiting',
  );
  assert.equal(
    clearSessionRuntimeSummaryOnRead({
      state: 'unread_done',
      queuedCount: 0,
      pendingAttentionCount: 0,
      unreadDone: true,
      hasUnreadMessage: true,
    })?.state,
    'idle',
  );
});

test('filterSlashSkills and parseSlashSkillInvocation prioritize workspace skills and preserve built-in commands', () => {
  const skills = [
    {
      id: 'skill-global',
      slug: 'deploy',
      name: 'Deploy Global',
      description: 'Global deploy',
      origin: 'managed' as const,
    },
    {
      id: 'ws:abc123',
      slug: 'deploy',
      name: 'Deploy Workspace',
      description: 'Repo deploy',
      origin: 'workspace' as const,
    },
    {
      id: 'skill-plan',
      slug: 'plan',
      name: 'Plan Helper',
      description: 'Conflicts with built-in /plan',
      origin: 'managed' as const,
    },
  ];

  const ranked = filterSlashSkills(skills, 'dep');
  assert.equal(ranked.length, 2);
  assert.equal(ranked[0]?.id, 'ws:abc123');
  assert.equal(ranked[1]?.id, 'skill-global');

  // Built-in /plan takes precedence and is never hijacked by a skill named "plan".
  assert.equal(parseSlashSkillInvocation('/plan build roadmap', skills), undefined);

  // Direct `/deploy` invocation selects workspace skill over global skill on slug collision.
  const invoked = parseSlashSkillInvocation('/deploy staging environment', skills);
  assert.ok(invoked);
  assert.equal(invoked.skill.id, 'ws:abc123');
  assert.equal(invoked.arg, 'staging environment');

  // Group chats do not invoke single-BOT slash skills.
  assert.equal(parseSlashSkillInvocation('/deploy staging', skills, { isGroupChat: true }), undefined);

  // CR regression: direct `/deploy ask @Architect to check` preserves tracked inline `@mention` offsets.
  const baseDraft = '/deploy ask @Architect to check';
  const tracked = [
    {
      kind: 'bot' as const,
      id: 'bot-arch',
      label: 'Architect',
      displayText: '@Architect',
      start: baseDraft.indexOf('@Architect'),
      end: baseDraft.indexOf('@Architect') + '@Architect'.length,
    },
  ];
  const parsedWithMention = parseSlashSkillInvocation(baseDraft, skills);
  assert.ok(parsedWithMention);
  const stripped = removeTriggerRange(baseDraft, tracked, { start: 0, end: parsedWithMention.prefixEnd });
  const serialized = serializeDraftToWire(stripped.text, stripped.tracked, [
    { kind: 'skill', id: parsedWithMention.skill.id, label: parsedWithMention.skill.name },
  ]);
  assert.equal(serialized.wireText, 'ask @[Architect](bot:bot-arch) to check');
  assert.ok(serialized.contextRefs.some((r) => r.kind === 'bot' && r.id === 'bot-arch'));
  assert.ok(serialized.contextRefs.some((r) => r.kind === 'skill' && r.id === 'ws:abc123'));
});

test('insertTriggerAtCaret and removeBareTriggerAtCaret handle smart spacing, idempotency, toggle cleanup, and mention offsets', () => {
  // 1. Empty draft `@` insertion -> no leading space
  const emptyAt = insertTriggerAtCaret('', [], { start: 0, end: 0 }, '@');
  assert.equal(emptyAt.text, '@');
  assert.equal(emptyAt.caret, 1);
  assert.equal(emptyAt.inserted, true);
  assert.equal(emptyAt.addedLeadSpace, false);

  // 2. Repeated tap/click while bare `@` is active -> idempotent (never produces `@ @`)
  const repeatAt = insertTriggerAtCaret(emptyAt.text, emptyAt.tracked, { start: 1, end: 1 }, '@');
  assert.equal(repeatAt.text, '@');
  assert.equal(repeatAt.inserted, false);

  // 3. Mid-sentence insertion adds leading space and shifts downstream tracked mention chips
  const existing = insertTrackedMention(
    'check  please',
    [],
    { start: 6, end: 6 },
    { kind: 'file', id: 'src/a.ts', label: 'a.ts' },
  );
  // existing.text === 'check @a.ts please'
  const midInsert = insertTriggerAtCaret(existing.text, existing.tracked, { start: 5, end: 5 }, '@');
  assert.equal(midInsert.text, 'check @ @a.ts please');
  assert.equal(midInsert.addedLeadSpace, true);
  assert.equal(midInsert.caret, 7);
  assert.equal(midInsert.tracked.length, 1);
  assert.equal(midInsert.text.slice(midInsert.tracked[0]!.start, midInsert.tracked[0]!.end), '@a.ts');

  // 4. Toggle off bare `@` removes both `@` and its automatic leading space, restoring downstream chip offset
  const activeMid = detectComposerTrigger(midInsert.text, midInsert.caret, midInsert.caret, {
    trackedSpans: midInsert.tracked,
  });
  assert.ok(activeMid && activeMid.mode === 'mention' && activeMid.query === '');
  const removed = removeBareTriggerAtCaret(midInsert.text, midInsert.tracked, activeMid, {
    hadLeadSpace: midInsert.addedLeadSpace,
  });
  assert.equal(removed.removed, true);
  assert.equal(removed.text, existing.text);
  assert.equal(removed.caret, 5);
  assert.equal(removed.text.slice(removed.tracked[0]!.start, removed.tracked[0]!.end), '@a.ts');

  // 5. Never deletes user-typed filter text (`query !== ''`)
  const filteredTrigger = detectComposerTrigger('check @arc', 10, 10);
  assert.ok(filteredTrigger);
  const keepTyped = removeBareTriggerAtCaret('check @arc', [], filteredTrigger, { hadLeadSpace: true });
  assert.equal(keepTyped.removed, false);
  assert.equal(keepTyped.text, 'check @arc');

  // 6. Bracket boundary does not add extra leading space
  const afterParen = insertTriggerAtCaret('（', [], { start: 1, end: 1 }, '@');
  assert.equal(afterParen.text, '（@');
  assert.equal(afterParen.addedLeadSpace, false);

  // 7. Empty-draft `/` insertion is idempotent and cleanly removable
  const slashIns = insertTriggerAtCaret('', [], { start: 0, end: 0 }, '/');
  assert.equal(slashIns.text, '/');
  assert.equal(slashIns.caret, 1);
  assert.equal(slashIns.inserted, true);
  const slashRepeat = insertTriggerAtCaret('/', [], { start: 1, end: 1 }, '/');
  assert.equal(slashRepeat.inserted, false);
  const slashTrigger = detectComposerTrigger('/', 1, 1);
  assert.ok(slashTrigger && slashTrigger.mode === 'slash');
  const slashRemoved = removeBareTriggerAtCaret('/', [], slashTrigger);
  assert.equal(slashRemoved.removed, true);
  assert.equal(slashRemoved.text, '');
  assert.equal(slashRemoved.caret, 0);

  // 8. Defensive guard: `/` insertion over non-empty text never clobbers the existing draft
  const slashOverText = insertTriggerAtCaret('keep this draft', [], { start: 15, end: 15 }, '/');
  assert.equal(slashOverText.inserted, false);
  assert.equal(slashOverText.text, 'keep this draft');
  assert.equal(slashOverText.caret, 15);
});
