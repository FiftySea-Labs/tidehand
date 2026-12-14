import assert from 'node:assert/strict';
import test from 'node:test';
import { useHostSessionStore } from '../../stores/remoteStores';

test('useHostSessionStore bumps hostOnlineEpoch on offline-to-online transitions only', () => {
  const store = useHostSessionStore.getState() as unknown as Record<string, unknown> & {
    patch: (partial: Record<string, unknown>) => void;
  };
  assert.equal(
    typeof store.hostOnlineEpoch,
    'number',
    'Expected hostOnlineEpoch counter on useHostSessionStore for reconnect auto-retry',
  );

  store.patch({ connectionState: { kind: 'offline' } });
  const before = (useHostSessionStore.getState() as unknown as { hostOnlineEpoch: number }).hostOnlineEpoch;

  store.patch({ connectionState: { kind: 'online', route: 'relay' } });
  const afterOnline = (useHostSessionStore.getState() as unknown as { hostOnlineEpoch: number }).hostOnlineEpoch;
  assert.equal(afterOnline, before + 1);

  // Staying online should not keep bumping epoch.
  store.patch({ connectionState: { kind: 'online', route: 'lan' } });
  const stillOnline = (useHostSessionStore.getState() as unknown as { hostOnlineEpoch: number }).hostOnlineEpoch;
  assert.equal(stillOnline, afterOnline);

  // Going offline and returning online bumps epoch again.
  store.patch({ connectionState: { kind: 'reconnecting', attempt: 1 } });
  store.patch({ connectionState: { kind: 'online', route: 'relay' } });
  const afterSecond = (useHostSessionStore.getState() as unknown as { hostOnlineEpoch: number }).hostOnlineEpoch;
  assert.equal(afterSecond, afterOnline + 1);
});

test('imageRetryPolicy auto-retries bounded transport failures on reconnect and never loops on permanent 404/403', async () => {
  const { classifyImageError, shouldAutoRetryImageOnReconnect } = await import(
    '../../components/rich-content/imageRetryPolicy'
  );

  assert.equal(classifyImageError(new Error('HTTP 404 Not Found')), 'permanent');
  assert.equal(classifyImageError({ status: 403, message: 'Forbidden' }), 'permanent');
  assert.equal(classifyImageError({ code: 'NOT_FOUND' }), 'permanent');
  assert.equal(classifyImageError(new Error('Network request failed')), 'transport');
  assert.equal(classifyImageError({ code: 'HOST_OFFLINE' }), 'transport');

  // Transport failure auto-retries when host transitions back online (bounded by maxAutoRetries).
  assert.equal(
    shouldAutoRetryImageOnReconnect({
      failed: true,
      failureKind: 'transport',
      autoRetryCount: 0,
      maxAutoRetries: 2,
      prevOnlineEpoch: 1,
      nextOnlineEpoch: 2,
    }),
    true,
  );
  assert.equal(
    shouldAutoRetryImageOnReconnect({
      failed: true,
      failureKind: 'transport',
      autoRetryCount: 2,
      maxAutoRetries: 2,
      prevOnlineEpoch: 2,
      nextOnlineEpoch: 3,
    }),
    false,
  );

  // Permanent 404/403 failure never auto-retries on reconnect.
  assert.equal(
    shouldAutoRetryImageOnReconnect({
      failed: true,
      failureKind: 'permanent',
      autoRetryCount: 0,
      maxAutoRetries: 2,
      prevOnlineEpoch: 1,
      nextOnlineEpoch: 2,
    }),
    false,
  );
});

test('settleStaleStreamingRows settles non-terminal streaming rows on older loaded pages absent from host active runs', async () => {
  const mod = (await import('./botChatStore')) as Record<string, unknown>;
  assert.equal(
    typeof mod.settleStaleStreamingRows,
    'function',
    'Expected settleStaleStreamingRows helper exported from botChatStore.ts',
  );
  const settle = mod.settleStaleStreamingRows as (
    messagesBySession: Record<string, Array<Record<string, unknown>>>,
    activeRunIds: ReadonlySet<string>,
  ) => Record<string, Array<Record<string, unknown>>>;

  const olderStaleRow = {
    id: 'msg-older-stale',
    role: 'assistant',
    text: 'Partial output before disconnect',
    createdAt: 1_000,
    runId: 'run-finished-while-offline',
    streaming: true,
    pending: true,
  };
  const settledNormalRow = {
    id: 'msg-normal',
    role: 'user',
    text: 'Hello',
    createdAt: 1_500,
  };
  const stillActiveRow = {
    id: 'msg-active',
    role: 'assistant',
    text: 'Still running...',
    createdAt: 2_000,
    runId: 'run-still-live',
    streaming: true,
  };

  const input = {
    'sess-1': [olderStaleRow, settledNormalRow, stillActiveRow],
    'sess-clean': [settledNormalRow],
  };

  const settled = settle(input, new Set(['run-still-live']));

  // Older stale row whose runId is no longer active must be settled.
  assert.equal(settled['sess-1']?.[0]?.streaming, false);
  assert.equal(settled['sess-1']?.[0]?.pending, false);
  // Untouched normal row preserves object reference.
  assert.equal(settled['sess-1']?.[1], settledNormalRow);
  // Still-active row remains streaming.
  assert.equal(settled['sess-1']?.[2], stillActiveRow);
  // Session with no stale rows preserves exact array reference.
  assert.equal(settled['sess-clean'], input['sess-clean']);
});
