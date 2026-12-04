import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  computeCapsulePlacement,
  deriveTurnNavEntries,
  extractMarkdownOutline,
  extractPromptPreview,
  fillsReadingBand,
  findActiveSectionIndex,
  hasTurnRailRoom,
  normalizeHeadingLevels,
  normalizeTurnExcerpt,
  pickActiveTurnIndex,
  pickTurnScrubEdgeDirection,
  pickVisibleTurnRange,
  planTurnRailWindow,
  planTurnTickEmphasis,
  stepTurnRailWindow,
} from './reading-navigation';

describe('reading-navigation: intra-reply outline & capsule geometry', () => {
  it('requires at least two valid H1-H4 headings and normalizes relative depth to 0..2', () => {
    assert.deepEqual(normalizeHeadingLevels([{ level: 2, text: 'Only one' }]), []);
    assert.deepEqual(
      normalizeHeadingLevels([
        { level: 2, text: '  Overview  ' },
        { level: 5, text: 'Ignored H5' },
        { level: 3, text: 'Details\n  part' },
        { level: 4, text: 'Deep leaf' },
        { level: 2, text: '   ' },
        { level: 2, text: 'Conclusion' },
      ]),
      [
        { index: 0, level: 2, depth: 0, text: 'Overview' },
        { index: 1, level: 3, depth: 1, text: 'Details part' },
        { index: 2, level: 4, depth: 2, text: 'Deep leaf' },
        { index: 3, level: 2, depth: 0, text: 'Conclusion' },
      ],
    );
    assert.deepEqual(
      normalizeHeadingLevels([
        { level: 1, text: 'Top' },
        { level: 4, text: 'Skipped jump' },
      ]).map((entry) => entry.depth),
      [0, 2],
    );
  });

  it('extracts Markdown headings while ignoring fenced code blocks and blockquotes', () => {
    const md = [
      '## Architecture',
      'Some prose.',
      '```bash',
      '# Not a heading inside fence',
      '## Still inside fence',
      '```',
      '> ### Quoted heading ignored',
      '### **Performance** & `Caching` [docs](https://example.com)',
      '~~~ts',
      '# Tilde fence ignored',
      '~~~',
      '#### Deep Edge Case',
    ].join('\n');

    const outline = extractMarkdownOutline(md);
    assert.deepEqual(
      outline.map(({ level, depth, text }) => ({ level, depth, text })),
      [
        { level: 2, depth: 0, text: 'Architecture' },
        { level: 3, depth: 1, text: 'Performance & Caching docs' },
        { level: 4, depth: 2, text: 'Deep Edge Case' },
      ],
    );
  });

  it('locates active section via binary search in O(log H) lookups', () => {
    const tops = Array.from({ length: 32 }, (_, i) => i * 200 - 1500);
    let calls = 0;
    const active = findActiveSectionIndex(tops.length, 62, (idx) => {
      calls += 1;
      return tops[idx] ?? null;
    });
    assert.equal(active, 7);
    assert.ok(calls <= 6, `expected <= 6 lookups, got ${calls}`);

    assert.equal(
      findActiveSectionIndex(0, 100, () => 0),
      -1,
    );
    assert.equal(
      findActiveSectionIndex(2, 100, (i) => [150, 400][i]!),
      -1,
    );
    assert.equal(
      findActiveSectionIndex(2, 100, (i) => [100, 400][i]!),
      0,
    );
  });

  it('places capsule only for scrolled cross-screen replies and avoids find bar collisions', () => {
    const band = { top: 0, bottom: 700, left: 0, right: 900 };
    const rect = (top: number, height: number, left = 100) => ({
      top,
      bottom: top + height,
      left,
      right: left + 700,
      height,
    });

    assert.equal(fillsReadingBand(500, band), false);
    assert.equal(fillsReadingBand(560, band), true);

    // Fits within band -> hidden
    assert.equal(computeCapsulePlacement(rect(-100, 680), band), null);
    // Top still in view -> hidden
    assert.equal(computeCapsulePlacement(rect(-4, 2000), band), null);
    // Less than 96px tail below pill -> hidden
    assert.equal(computeCapsulePlacement(rect(-1900, 2000), band), null);
    // Just-finished long reply scrolled to bottom -> visible
    assert.deepEqual(computeCapsulePlacement(rect(-1840, 2500), band), {
      top: 8,
      left: 100,
      maxWidth: 320,
    });

    // Wide pane: right-aligned find bar does not overlap left capsule
    assert.deepEqual(
      computeCapsulePlacement(rect(-500, 2000, 100), band, {
        top: 10,
        bottom: 48,
        left: 520,
        right: 872,
      }),
      { top: 8, left: 100, maxWidth: 320 },
    );

    // Narrow pane: find bar overlaps horizontally -> capsule shifts cleanly below it
    const narrowBand = { top: 0, bottom: 700, left: 0, right: 460 };
    assert.deepEqual(
      computeCapsulePlacement(rect(-500, 2000, 16), narrowBand, {
        top: 10,
        bottom: 48,
        left: 100,
        right: 444,
      }),
      { top: 56, left: 16, maxWidth: 320 },
    );
  });
});

describe('reading-navigation: conversation turn navigator model', () => {
  it('derives chronological user turns with assistant excerpts while skipping system and steered messages', () => {
    const entries = deriveTurnNavEntries([
      { id: 'u1', role: 'user', text: 'Analyze the **migration** risk', createdAt: 1000 },
      { id: 'a1', role: 'assistant', text: '## Summary\nEverything is **safe** after adding index.', createdAt: 1001 },
      { id: 'u-steer', role: 'user', text: 'Also check rollback', steered: true, createdAt: 1002 },
      { id: 'sys1', role: 'system', kind: 'compaction', text: 'Compacted context', createdAt: 1003 },
      { id: 'u2', role: 'user', text: '> quoted text\nActual follow-up question', createdAt: 2000 },
      { id: 'a2', role: 'assistant', text: 'Updated `plan.md` with [steps](https://example.com).', createdAt: 2001 },
      { id: 'u3', role: 'user', text: '', attachmentCount: 2, createdAt: 3000 },
      { id: 'u4', role: 'user', text: '', attachmentNames: ['schema.sql'], attachmentCount: 1, createdAt: 4000 },
    ]);

    assert.equal(entries.length, 4);
    assert.deepEqual(entries[0], {
      id: 'u1',
      messageIndex: 0,
      turnNumber: 1,
      promptPreview: 'Analyze the **migration** risk',
      answerExcerpt: 'Summary Everything is safe after adding index.',
      createdAt: 1000,
    });
    assert.equal(entries[1]?.promptPreview, 'Actual follow-up question');
    assert.equal(entries[1]?.answerExcerpt, 'Updated plan.md with steps.');
    assert.equal(entries[2]?.promptPreview, '');
    assert.equal(entries[2]?.attachmentsOnly, 2);
    assert.equal(entries[3]?.promptPreview, 'schema.sql');
  });

  it('normalizes excerpts and prompt previews cleanly', () => {
    assert.equal(normalizeTurnExcerpt('```ts\nconst x = 1;\n```\n## Title\n- item one'), 'Title item one');
    assert.equal(extractPromptPreview('> quoted line\nMy question'), 'My question');
    assert.equal(extractPromptPreview('> only quote'), 'only quote');
  });

  it('computes gutter room, active turn, visible range, and sliding window with hysteresis', () => {
    assert.equal(hasTurnRailRoom(900, 700), true);
    assert.equal(hasTurnRailRoom(760, 700), false);

    const tops = [-400, -100, 20, 340, 820];
    assert.equal(
      pickActiveTurnIndex(tops.length, 40, (i) => tops[i]!),
      2,
    );
    assert.deepEqual(
      pickVisibleTurnRange(tops.length, 40, 692, (i) => tops[i]!),
      { startIndex: 2, endIndex: 3 },
    );

    const shortPlan = planTurnRailWindow({ entryCount: 10, availableHeightPx: 400, activeIndex: 5 });
    assert.equal(shortPlan.startIndex, 0);
    assert.equal(shortPlan.slotCount, 10);
    assert.equal(shortPlan.hiddenBefore, 0);

    const longPlan = planTurnRailWindow({ entryCount: 80, availableHeightPx: 180, activeIndex: 40 });
    assert.equal(longPlan.capacity, 20);
    assert.equal(longPlan.slotCount, 19);
    assert.ok(longPlan.hiddenBefore > 0);

    // Hysteresis keeps anchor stable for minor active movements
    const held = planTurnRailWindow({
      entryCount: 80,
      availableHeightPx: 180,
      activeIndex: 41,
      anchorStart: longPlan.startIndex,
    });
    assert.equal(held.startIndex, longPlan.startIndex);

    const stepped = stepTurnRailWindow({ start: 0, dir: 1, entryCount: 80, capacity: 20 });
    assert.deepEqual(stepped, { start: 1, targetIndex: 19 });

    assert.equal(
      pickTurnScrubEdgeDirection({
        clientX: 16,
        clientY: 105,
        railLeft: 8,
        railRight: 32,
        bandTop: 100,
        bandBottom: 400,
        startIndex: 5,
        slotCount: 20,
        entryCount: 80,
      }),
      -1,
    );
    assert.equal(
      pickTurnScrubEdgeDirection({
        clientX: 100,
        clientY: 105,
        railLeft: 8,
        railRight: 32,
        bandTop: 100,
        bandBottom: 400,
        startIndex: 5,
        slotCount: 20,
        entryCount: 80,
      }),
      0,
    );
    assert.equal(planTurnTickEmphasis(0), 1);
    assert.equal(planTurnTickEmphasis(3), 0);
  });
});
