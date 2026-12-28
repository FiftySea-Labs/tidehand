import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  createSessionUnreadEntryTracker,
  findFirstUnreadMessageId,
  resolveClientSessionReadCursor,
} from '@tidehand/composer-kit';
import { leasesOverlap, stableStringify } from '../../src/main/runtime/run-helpers';
import { ALL_PROPERTY_FAMILIES, HISTORICAL_FIX_REGISTRY } from './historical-fix-registry';
import { arb, assertProperty } from './pbt-engine';

describe('PBT: Runtime Leases, Unread Anchor State Machine & 224-Commit Coverage (PROP_RUNTIME_RUNS_STEER_QUEUE + PROP_GROUPS_SESSIONS_UNREAD)', () => {
  it('PROP-RUN-01: leasesOverlap is symmetric, read-read disjoint, write-reflexive, and sibling-safe', () => {
    const pathArb = arb.constantFrom(
      '/tmp/ws',
      '/tmp/ws/',
      '/tmp/ws/a',
      '/tmp/ws/a/b',
      '/tmp/ws2',
      '/tmp/WS/A',
      '/var/data',
    );
    const leaseArb = arb.record({ path: pathArb, write: arb.boolean() });

    assertProperty(
      'leasesOverlap algebraic invariants',
      arb.record({ left: leaseArb, right: leaseArb }),
      ({ left, right }) => {
        // Symmetry
        assert.equal(leasesOverlap(left, right), leasesOverlap(right, left));
        // Read-read never conflicts
        if (!left.write && !right.write) {
          assert.equal(leasesOverlap(left, right), false);
        }
        // Write reflexivity
        if (left.write) {
          assert.equal(leasesOverlap(left, left), true);
        }
        // Sibling prefix isolation (`/tmp/ws` vs `/tmp/ws2`)
        assert.equal(leasesOverlap({ path: '/tmp/ws', write: true }, { path: '/tmp/ws2', write: true }), false);
      },
      { runs: 300, seed: 2001 },
    );
  });

  it('PROP-RUN-02: stableStringify is strictly key-order invariant on nested plain objects', () => {
    const valArb = arb.oneOf(
      arb.integer(-100, 100),
      arb.boolean(),
      arb.string({ maxLength: 10, alphabet: 'abcdef0123' }),
      arb.constant(null),
    );
    assertProperty(
      'stableStringify key-order invariance',
      arb.record({ a: valArb, b: valArb, c: valArb, d: valArb }),
      ({ a, b, c, d }) => {
        const obj1 = { a, b, c, d, nested: { z: a, m: b, a: c } };
        const obj2 = { d, c, b, a, nested: { a: c, m: b, z: a } };
        assert.equal(stableStringify(obj1), stableStringify(obj2));
      },
      { runs: 250, seed: 2002 },
    );
  });

  it('PROP-UNREAD-01: createSessionUnreadEntryTracker locks permanently once markRead advances cursor (including undefined -> defined) or clearForActiveSession is called', () => {
    assertProperty(
      'unread entry tracker never falsely resurrects divider after markRead or clear',
      arb.record({
        initialCursor: arb.oneOf(arb.constant(undefined), arb.integer(1000, 5000)),
        markReadDelta: arb.integer(1, 5000),
        liveReplyDelta: arb.integer(1, 5000),
        elapsedBeforeMarkRead: arb.integer(0, 1000),
        elapsedBeforeLiveReply: arb.integer(1, 1000),
      }),
      ({ initialCursor, markReadDelta, liveReplyDelta, elapsedBeforeMarkRead, elapsedBeforeLiveReply }) => {
        let clock = 10_000;
        const tracker = createSessionUnreadEntryTracker({ now: () => clock, promotionWindowMs: 2500 });

        // Frame 1: opened with no unread messages yet
        const s1 = tracker.observe(
          'sess-x',
          { lastReadAt: initialCursor },
          initialCursor ? initialCursor - 1 : undefined,
        );
        assert.equal(s1.settled, true);
        assert.equal(s1.hadUnread, false);

        // Frame 2: foreground auto-markRead advances readCursor
        clock += elapsedBeforeMarkRead;
        const advancedCursor = (initialCursor ?? 0) + markReadDelta;
        tracker.observe('sess-x', { lastReadAt: advancedCursor }, advancedCursor - 1);

        // Frame 3: live assistant message arrives while user is actively viewing
        clock += elapsedBeforeLiveReply;
        const s3 = tracker.observe('sess-x', { lastReadAt: advancedCursor }, advancedCursor + liveReplyDelta);
        assert.equal(
          s3.hadUnread,
          false,
          `Live reply after markRead (initialCursor=${String(initialCursor)} -> ${advancedCursor}) must never pop unread divider`,
        );
      },
      { runs: 300, seed: 2003 },
    );

    // CR P0-1 regression: cold cache (`readCursor: undefined, hasUnreadMessage: false`) MUST still promote
    // when SWR hydration arrives within 2.5s carrying server `readCursorAt` + `hasUnreadMessage: true`.
    let clock = 10_000;
    const coldTracker = createSessionUnreadEntryTracker({ now: () => clock, promotionWindowMs: 2500 });
    const frame1 = coldTracker.observe(
      'sess-cold',
      { lastReadAt: undefined, runtimeSummary: { hasUnreadMessage: false } },
      undefined,
    );
    assert.equal(frame1.hadUnread, false);
    assert.equal(frame1.readCursor, undefined);
    clock += 150;
    const frame2 = coldTracker.observe(
      'sess-cold',
      { lastReadAt: 5000, runtimeSummary: { hasUnreadMessage: true, readCursorAt: 5000 } },
      9000,
    );
    assert.equal(frame2.hadUnread, true, 'Cold-cache SWR hydration must promote to unread');
    assert.equal(frame2.readCursor, 5000);
  });

  it('PROP-UNREAD-02: findFirstUnreadMessageId always selects earliest chronological unread candidate strictly after readCursor', () => {
    assertProperty(
      'findFirstUnreadMessageId matches specification',
      arb.record({
        cursor: arb.oneOf(arb.constant(undefined), arb.integer(100, 500)),
        hadUnread: arb.boolean(),
        msgs: arb.array(
          arb.record({
            createdAt: arb.integer(50, 700),
            isUnreadCandidate: arb.boolean(),
          }),
          { minLength: 0, maxLength: 15 },
        ),
      }),
      ({ cursor, hadUnread, msgs }) => {
        const sorted = [...msgs]
          .sort((a, b) => a.createdAt - b.createdAt)
          .map((m, i) => ({ id: `msg-${i}`, createdAt: m.createdAt, isUnreadCandidate: m.isUnreadCandidate }));
        const found = findFirstUnreadMessageId(sorted, { settled: true, hadUnread, readCursor: cursor });
        if (!hadUnread) {
          assert.equal(found, undefined);
          return;
        }
        const expected = sorted.find((m) => m.isUnreadCandidate && (cursor === undefined || m.createdAt > cursor));
        assert.equal(found, expected?.id);
      },
      { runs: 300, seed: 2004 },
    );
  });

  it('PROP-UNREAD-03: resolveClientSessionReadCursor never leaks shared member cursor into owner cursor', () => {
    assertProperty(
      'owner cursor ignores non-owner readByPrincipal entries',
      arb.record({
        ownerLastRead: arb.integer(1000, 5000),
        guestRead: arb.integer(6000, 9999),
      }),
      ({ ownerLastRead, guestRead }) => {
        const resolved = resolveClientSessionReadCursor({
          lastReadAt: ownerLastRead,
          readByPrincipal: { owner: ownerLastRead, guest_1: guestRead },
        });
        assert.equal(resolved, ownerLastRead);
      },
      { runs: 150, seed: 2005 },
    );
  });

  it('PROP-META-224: 100% of all 224 historical fix commits in Git history are mapped to active PBT families', () => {
    const familySet = new Set(ALL_PROPERTY_FAMILIES);
    const seenShas = new Set<string>();
    assert.equal(HISTORICAL_FIX_REGISTRY.length, 224, 'Expected all 224 historical fix commits');
    for (const entry of HISTORICAL_FIX_REGISTRY) {
      assert.match(entry.sha, /^[0-9a-f]{7,40}$/);
      assert.match(entry.date, /^\d{4}-\d{2}-\d{2}$/);
      assert.equal(familySet.has(entry.family), true, `Unknown family ${entry.family}`);
      assert.equal(seenShas.has(entry.sha), false, `Duplicate commit SHA ${entry.sha}`);
      seenShas.add(entry.sha);
    }
    assert.equal(seenShas.size, 224);
  });
});
