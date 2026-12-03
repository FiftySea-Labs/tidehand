import assert from 'node:assert/strict';
import test from 'node:test';
import { generateAnonymousInstallId, MAX_BATCH_BYTES, TELEMETRY_ENVELOPE_VERSION } from '@tidehand/telemetry';
import { handleTelemetryRequest } from './index';
import type { Env } from './types';

function createValidEnvelope(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: TELEMETRY_ENVELOPE_VERSION,
    surface: 'desktop_main',
    surfaceSchemaVersion: 1,
    installId: generateAnonymousInstallId(),
    appVersion: '0.1.0',
    gitCommit: '002bff0',
    buildChannel: 'stable',
    os: 'darwin',
    osVersionMajor: '15',
    arch: 'arm64',
    localeLang: 'en',
    events: [
      {
        name: 'health_remote_connect',
        ts: 1_760_000_000_000,
        props: {
          route: 'relay',
          outcome: 'connected',
          isReconnect: true,
          totalMs: 420,
          handshakeMs: 110,
          networkType: 'wifi',
          // Must be stripped even if injected by a tampered client
          secretPrompt: 'do-not-store',
        },
      },
    ],
    ...overrides,
  };
}

test('telemetry-cf: strips client IP, keeps only 2-letter country code, and writes validated data points', async () => {
  const written: AnalyticsEngineDataPoint[] = [];
  const env: Env = {
    TELEMETRY_ENV: 'staging',
    TIDEHAND_METRICS: {
      writeDataPoint: (dp) => {
        if (dp) written.push(dp);
      },
    },
    RL_TELEMETRY_IP: {
      limit: async () => ({ success: true }),
    },
  };

  const clientIp = '203.0.113.42';
  const req = new Request('https://telemetry.tidehand.app/v1/ingest', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'cf-connecting-ip': clientIp,
      'x-forwarded-for': clientIp,
    },
    body: JSON.stringify(createValidEnvelope()),
  });
  Object.defineProperty(req, 'cf', { value: { country: 'us' } });

  const res = await handleTelemetryRequest(req, env);
  assert.equal(res.status, 202);
  const body = (await res.json()) as { accepted: number };
  assert.equal(body.accepted, 1);

  assert.equal(written.length, 1);
  const serialized = JSON.stringify(written[0]);
  assert.equal(serialized.includes(clientIp), false, 'Client IP MUST never be persisted');
  assert.equal(serialized.includes('do-not-store'), false, 'Unknown fields MUST be stripped');
  assert.equal(written[0]?.indexes?.[0], 'health_remote_connect');
  assert.equal(written[0]?.blobs?.[5], 'US');
  assert.equal(written[0]?.blobs?.[8], 'relay');
  assert.equal(written[0]?.doubles?.[0], 420);
});

test('telemetry-cf: enforces content-type (415), rate limit (429), streaming chunked cap (413), and schema rejection (400)', async () => {
  const wrongTypeRes = await handleTelemetryRequest(
    new Request('https://telemetry.tidehand.app/v1/ingest', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify(createValidEnvelope()),
    }),
    {},
  );
  assert.equal(wrongTypeRes.status, 415);

  const limitedEnv: Env = {
    RL_TELEMETRY_IP: { limit: async () => ({ success: false }) },
  };
  const limitedRes = await handleTelemetryRequest(
    new Request('https://telemetry.tidehand.app/v1/ingest', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.7' },
      body: JSON.stringify(createValidEnvelope()),
    }),
    limitedEnv,
  );
  assert.equal(limitedRes.status, 429);
  assert.equal(limitedRes.headers.get('retry-after'), '60');

  const okEnv: Env = {};
  const hugeRes = await handleTelemetryRequest(
    new Request('https://telemetry.tidehand.app/v1/ingest', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: 'x'.repeat(MAX_BATCH_BYTES + 100),
    }),
    okEnv,
  );
  assert.equal(hugeRes.status, 413);

  // Verify chunked stream without Content-Length aborts mid-stream without buffering full payload
  let chunksPulled = 0;
  let streamCancelled = false;
  const chunkedStream = new ReadableStream<Uint8Array>({
    pull(controller) {
      chunksPulled += 1;
      if (chunksPulled > 100) {
        controller.close();
        return;
      }
      controller.enqueue(new Uint8Array(16 * 1024).fill(65));
    },
    cancel() {
      streamCancelled = true;
    },
  });
  const chunkedReq = new Request('https://telemetry.tidehand.app/v1/ingest', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: chunkedStream,
    duplex: 'half',
  } as RequestInit);
  const chunkedRes = await handleTelemetryRequest(chunkedReq, okEnv);
  assert.equal(chunkedRes.status, 413);
  assert.equal(streamCancelled, true);
  assert.ok(chunksPulled <= 6, `Expected early stream abort, pulled ${chunksPulled} chunks`);

  const badSchemaRes = await handleTelemetryRequest(
    new Request('https://telemetry.tidehand.app/v1/ingest', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ schemaVersion: 1, events: [{ name: 'evil_event', ts: Date.now(), props: {} }] }),
    }),
    okEnv,
  );
  assert.equal(badSchemaRes.status, 400);

  const healthRes = await handleTelemetryRequest(
    new Request('https://telemetry.tidehand.app/v1/health', { method: 'GET' }),
    { TELEMETRY_ENV: 'production' },
  );
  assert.equal(healthRes.status, 200);
});
