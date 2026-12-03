import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ACTIVITY_THROTTLE_MS,
  ActivityTracker,
  buildPairingOutcomeEvent,
  clearRegisteredSecretsForTest,
  createEmptyPreferences,
  DailyFeatureTracker,
  detectAppUpgrade,
  encodeSentryEnvelope,
  ensureInstallId,
  evaluateTelemetryGate,
  generateAnonymousInstallId,
  INSTALL_ID_ROTATION_MS,
  isInstallIdExpired,
  isRestrictedPrivacyRegion,
  isTelemetryDisabledByEnv,
  isValidInstallId,
  OnboardingTracker,
  parsePersistedPreferences,
  parseSentryDsn,
  parseStackFrames,
  parseTelemetryEndpoint,
  redactText,
  registerSecretValue,
  resolveEffectivePreferences,
  sanitizeTelemetryEnvelope,
  sanitizeTelemetryEvent,
  SentryCrashReporter,
  serializePersistedPreferences,
  TELEMETRY_ENVELOPE_VERSION,
  TelemetryQueue,
  type TelemetryEnvelope,
} from './index';

test('config: fail-closed endpoint and Sentry DSN host pinning', () => {
  assert.equal(parseTelemetryEndpoint(''), null);
  assert.equal(parseTelemetryEndpoint(undefined), null);
  assert.equal(parseTelemetryEndpoint('https://evil.example.com/v1/ingest'), null);
  assert.equal(parseTelemetryEndpoint('http://telemetry.tidehand.app/v1/ingest'), null);
  assert.equal(parseTelemetryEndpoint('http://127.0.0.1:8787/v1/ingest'), null);

  const prodEndpoint = parseTelemetryEndpoint('https://telemetry.tidehand.app/v1/ingest');
  assert.equal(prodEndpoint?.host, 'telemetry.tidehand.app');
  assert.equal(prodEndpoint?.isLoopback, false);

  const stagingEndpoint = parseTelemetryEndpoint('https://telemetry-staging.tidehand.app/v1/ingest');
  assert.equal(stagingEndpoint?.host, 'telemetry-staging.tidehand.app');

  const devLoopback = parseTelemetryEndpoint('http://127.0.0.1:8787/v1/ingest', { allowLoopbackDev: true });
  assert.equal(devLoopback?.isLoopback, true);

  // Sentry DSN validation
  assert.equal(parseSentryDsn(''), null);
  assert.equal(parseSentryDsn('https://abcdef0123456789@evil.com/123'), null);
  assert.equal(parseSentryDsn('https://not-hex@o123.ingest.sentry.io/456'), null);

  const sentry = parseSentryDsn('https://abcdef0123456789abcdef0123456789@o12345.ingest.us.sentry.io/987654');
  assert.ok(sentry);
  assert.equal(sentry.envelopeUrl, 'https://o12345.ingest.us.sentry.io/api/987654/envelope/');
  assert.equal(
    sentry.minidumpUrl,
    'https://o12345.ingest.us.sentry.io/api/987654/minidump/?sentry_key=abcdef0123456789abcdef0123456789',
  );
  assert.match(sentry.authHeader, /sentry_key=abcdef0123456789abcdef0123456789/);

  const selfHosted = parseSentryDsn('https://abcdef0123456789@sentry.tidehand.app/42');
  assert.ok(selfHosted);
  assert.equal(selfHosted.envelopeUrl, 'https://sentry.tidehand.app/api/42/envelope/');
});

test('config: environment kill-switches DO_NOT_TRACK and TIDEHAND_TELEMETRY_DISABLED', () => {
  assert.equal(isTelemetryDisabledByEnv({}), false);
  assert.equal(isTelemetryDisabledByEnv({ DO_NOT_TRACK: '1' }), true);
  assert.equal(isTelemetryDisabledByEnv({ DO_NOT_TRACK: 'true' }), true);
  assert.equal(isTelemetryDisabledByEnv({ TIDEHAND_TELEMETRY_DISABLED: '1' }), true);
  assert.equal(isTelemetryDisabledByEnv({ DO_NOT_TRACK: '0', TIDEHAND_TELEMETRY_DISABLED: 'false' }), false);
});

test('region: offline EEA/UK/CH detection', () => {
  assert.equal(isRestrictedPrivacyRegion({ timeZone: 'Europe/Berlin', locale: 'en-US' }), true);
  assert.equal(isRestrictedPrivacyRegion({ timeZone: 'Europe/London', locale: 'en-GB' }), true);
  assert.equal(isRestrictedPrivacyRegion({ timeZone: 'Asia/Shanghai', locale: 'de-DE' }), true);
  assert.equal(isRestrictedPrivacyRegion({ timeZone: 'Atlantic/Canary', locale: 'en-US' }), true);
  assert.equal(isRestrictedPrivacyRegion({ timeZone: 'Asia/Shanghai', locale: 'zh-CN' }), false);
  assert.equal(isRestrictedPrivacyRegion({ timeZone: 'America/Los_Angeles', locale: 'en-US' }), false);
  assert.equal(isRestrictedPrivacyRegion({ timeZone: 'Asia/Tokyo', locale: 'ja-JP' }), false);
});

test('preferences & consent gate: tiered region-aware defaults and corrupt fail-closed', () => {
  // Missing file: non-EEA -> diagnostics ON, crash OFF (explicit opt-in)
  const missing = parsePersistedPreferences(null);
  assert.equal(missing.stored, false);
  assert.equal(missing.corrupt, false);

  const nonEea = resolveEffectivePreferences(missing, { regionRestricted: false, nowMs: 1_700_000_000_000 });
  assert.equal(nonEea.diagnosticsEnabled, true);
  assert.equal(nonEea.diagnosticsCustomized, false);
  assert.equal(nonEea.crashReportsEnabled, false);
  assert.equal(nonEea.crashReportsCustomized, false);
  assert.equal(isValidInstallId(nonEea.installId), true);

  // Missing file: EEA -> both OFF
  const eea = resolveEffectivePreferences(missing, { regionRestricted: true, nowMs: 1_700_000_000_000 });
  assert.equal(eea.diagnosticsEnabled, false);
  assert.equal(eea.crashReportsEnabled, false);

  // Corrupt JSON -> fail closed even outside EEA
  const corrupt = parsePersistedPreferences('{invalid json');
  assert.equal(corrupt.corrupt, true);
  assert.equal(corrupt.stored, true);
  const corruptResolved = resolveEffectivePreferences(corrupt, { regionRestricted: false });
  assert.equal(corruptResolved.diagnosticsEnabled, false);
  assert.equal(corruptResolved.crashReportsEnabled, false);

  // Override-only serialization omits unset fields
  const serialized = serializePersistedPreferences(createEmptyPreferences());
  assert.equal(serialized.includes('diagnosticsEnabled'), false);
  assert.equal(serialized.includes('crashReportsEnabled'), false);

  // Consent gate verdicts
  const baseDeps = {
    isConfigured: () => true,
    isEnvDisabled: () => false,
    readPreferences: () => missing,
    isRegionRestricted: () => false,
  };
  assert.deepEqual(evaluateTelemetryGate('diagnostics', baseDeps), { kind: 'allowed' });
  assert.deepEqual(evaluateTelemetryGate('crash', baseDeps), { kind: 'denied', reason: 'crash-opt-in-off' });
  assert.deepEqual(evaluateTelemetryGate('diagnostics', { ...baseDeps, isConfigured: () => false }), {
    kind: 'denied',
    reason: 'not-configured',
  });
  assert.deepEqual(evaluateTelemetryGate('diagnostics', { ...baseDeps, isEnvDisabled: () => true }), {
    kind: 'denied',
    reason: 'env-disabled',
  });
  assert.deepEqual(evaluateTelemetryGate('diagnostics', { ...baseDeps, isRegionRestricted: () => true }), {
    kind: 'denied',
    reason: 'region-default-off',
  });
  assert.deepEqual(
    evaluateTelemetryGate('diagnostics', {
      ...baseDeps,
      readPreferences: () => {
        throw new Error('EACCES');
      },
    }),
    { kind: 'unknown' },
  );
});

test('install-id: rotates after 180 days', () => {
  const id = generateAnonymousInstallId();
  assert.equal(isValidInstallId(id), true);
  const t0 = 1_700_000_000_000;
  assert.equal(isInstallIdExpired(t0, t0 + INSTALL_ID_ROTATION_MS - 1_000), false);
  assert.equal(isInstallIdExpired(t0, t0 + INSTALL_ID_ROTATION_MS + 1_000), true);

  const kept = ensureInstallId({ version: 1, installId: id, installIdCreatedAt: t0 }, t0 + 1_000);
  assert.equal(kept.rotated, false);
  assert.equal(kept.preferences.installId, id);

  const rotated = ensureInstallId(
    { version: 1, installId: id, installIdCreatedAt: t0 },
    t0 + INSTALL_ID_ROTATION_MS + 1_000,
  );
  assert.equal(rotated.rotated, true);
  assert.notEqual(rotated.preferences.installId, id);
});

test('schema: strict allowlist strips unknown fields and rejects unsafe errRefs', () => {
  const dirty = sanitizeTelemetryEvent({
    name: 'health_turn_outcome',
    ts: 1_760_000_000_000,
    props: {
      providerType: 'anthropic',
      outcome: 'failed',
      totalMs: 1420,
      toolCallsCount: 2,
      errRef: 'model/HTTP_429',
      // Forbidden extra fields that MUST be stripped:
      prompt: 'my secret prompt',
      filePath: '/Users/alice/secret.txt',
      apiKey: 'sk-ant-1234567890abcdef',
    },
  });
  assert.ok(dirty);
  assert.deepEqual(Object.keys(dirty.props).sort(), ['errRef', 'outcome', 'providerType', 'toolCallsCount', 'totalMs']);

  // Unsafe free-form errRef is dropped rather than sent
  const unsafeErrRef = sanitizeTelemetryEvent({
    name: 'health_turn_outcome',
    ts: 1_760_000_000_000,
    props: {
      providerType: 'openai',
      outcome: 'failed',
      totalMs: 500,
      toolCallsCount: 0,
      errRef: 'Error: failed for /Users/alice/api_key=sk-12345',
    },
  });
  assert.ok(unsafeErrRef);
  assert.equal(unsafeErrRef.name === 'health_turn_outcome' ? unsafeErrRef.props.errRef : undefined, undefined);

  const envelope = sanitizeTelemetryEnvelope({
    schemaVersion: TELEMETRY_ENVELOPE_VERSION,
    surface: 'desktop_main',
    surfaceSchemaVersion: 1,
    installId: generateAnonymousInstallId(),
    appVersion: '0.1.0',
    gitCommit: '3506091',
    buildChannel: 'stable',
    os: 'darwin',
    osVersionMajor: '15',
    arch: 'arm64',
    localeLang: 'en',
    events: [dirty],
  });
  assert.ok(envelope);
  assert.equal(envelope.events.length, 1);
});

test('queue: buffers offline, flushes batches, records transparency, and purges on revocation', async () => {
  let disk: string | null = null;
  let clearedCount = 0;
  const sentEnvelopes: TelemetryEnvelope[] = [];
  let nextStatus = 503;

  const installId = generateAnonymousInstallId();
  const queue = new TelemetryQueue({
    storage: {
      read: () => disk,
      write: (s) => {
        disk = s;
      },
      clear: () => {
        disk = null;
        clearedCount += 1;
      },
    },
    transport: async (env) => {
      if (nextStatus >= 200 && nextStatus < 300) sentEnvelopes.push(env);
      return { status: nextStatus };
    },
    getMetadata: () => ({
      surface: 'desktop_main',
      surfaceSchemaVersion: 1,
      installId,
      appVersion: '0.1.0',
      gitCommit: '3506091',
      buildChannel: 'stable',
      os: 'darwin',
      osVersionMajor: '15',
      arch: 'arm64',
      localeLang: 'en',
    }),
    now: () => 1_760_000_000_000,
    random: () => 0.5,
  });

  // Disabled by default: enqueue is ignored
  assert.equal(queue.enqueue({ name: 'app_active', ts: 1_760_000_000_000, props: { trigger: 'launch' } }), false);
  assert.equal(queue.getPendingCount(), 0);

  await queue.setEnabled(true);
  assert.equal(queue.enqueue({ name: 'app_active', ts: 1_760_000_000_000, props: { trigger: 'launch' } }), true);
  assert.equal(queue.getPendingCount(), 1);

  // Flush fails with 503 -> event stays buffered on disk
  await queue.flushNow();
  assert.equal(queue.getPendingCount(), 1);
  assert.ok(disk);

  // Revocation immediately clears memory + disk queue
  await queue.setEnabled(false);
  assert.equal(queue.getPendingCount(), 0);
  assert.equal(disk, null);
  assert.ok(clearedCount >= 1);

  // Re-enable and succeed
  nextStatus = 202;
  await queue.setEnabled(true);
  queue.enqueue({ name: 'app_active', ts: 1_760_000_000_000, props: { trigger: 'interaction' } });
  await queue.flushNow();
  assert.equal(queue.getPendingCount(), 0);
  assert.equal(sentEnvelopes.length, 1);
  assert.equal(queue.getRecentDispatched().length, 1);

  await queue.close();
});

test('sentry-envelope: scrubs secrets, emails, home user paths, and enforces dedup throttling', async () => {
  clearRegisteredSecretsForTest();
  registerSecretValue('custom_runtime_secret_xyz987654');

  const dsn = parseSentryDsn('https://abcdef0123456789abcdef0123456789@o12345.ingest.sentry.io/42');
  assert.ok(dsn);

  const postedBodies: string[] = [];
  const reporter = new SentryCrashReporter({
    dsn,
    platform: 'node',
    release: 'tidehand-desktop@0.1.0+3506091',
    environment: 'production',
    defaultTags: { surface: 'desktop_main' },
    homeDir: '/Users/alice',
    fetchImpl: (async (_input: unknown, init?: RequestInit) => {
      postedBodies.push(String(init?.body ?? ''));
      return new Response('{}', { status: 200 });
    }) as typeof fetch,
    now: () => 1_760_000_000_000,
  });

  // Off by default -> 0 outbound calls
  const err = new Error(
    'Failed connecting with Bearer sk-ant-api03-secretvalue12345 for alice@example.com at /Users/alice/projects/foo using custom_runtime_secret_xyz987654',
  );
  err.stack = [
    err.message,
    '    at runTurn (/Users/alice/TideHand/out/main/index.cjs:120:15)',
    '    at processTicks (node:internal/process/task_queues:95:5)',
  ].join('\n');

  assert.equal(await reporter.captureException(err, { errRef: 'process/UNCAUGHT_EXCEPTION' }), false);
  assert.equal(postedBodies.length, 0);

  // Enable and capture
  reporter.setEnabled(true);
  reporter.addBreadcrumb('navigation', 'Opened /Users/alice/work?token=secret1234567890');
  assert.equal(
    await reporter.captureException(err, { errRef: 'process/UNCAUGHT_EXCEPTION', handled: false, level: 'fatal' }),
    true,
  );
  assert.equal(postedBodies.length, 1);

  const wire = postedBodies[0]!;
  assert.equal(wire.includes('sk-ant-api03-secretvalue12345'), false);
  assert.equal(wire.includes('custom_runtime_secret_xyz987654'), false);
  assert.equal(wire.includes('alice@example.com'), false);
  assert.equal(wire.includes('/Users/alice'), false);
  assert.equal(wire.includes('secret1234567890'), false);
  assert.equal(wire.includes('app:///out/main/index.cjs'), true);

  // Dedup cap: 5 events allowed per fingerprint in 5-min window, 6th dropped
  for (let i = 0; i < 6; i += 1) {
    await reporter.captureException(err, { errRef: 'process/UNCAUGHT_EXCEPTION' });
  }
  assert.equal(postedBodies.length, 5);

  // Verify stack parser directly & envelope encoding helper
  const frames = parseStackFrames('    at fn (/Users/bob/app.asar/out/renderer/app.js:10:4)', '/Users/bob');
  assert.equal(frames[0]?.filename, 'app:///out/renderer/app.js');
  assert.equal(frames[0]?.in_app, true);
  assert.match(redactText('/Users/bob/secret', { homeDir: '/Users/bob' }), /\/Users\/<user>\/secret/);
  assert.ok(
    encodeSentryEnvelope(dsn, {
      event_id: '0'.repeat(32),
      timestamp: 1_760_000_000,
      platform: 'node',
      level: 'error',
      release: 'tidehand-desktop@0.1.0',
      environment: 'production',
      tags: {},
      exception: { values: [] },
    }).includes('"type":"event"'),
  );

  clearRegisteredSecretsForTest();
});

test('queue: initial setEnabled(false) purges stale disk queue and hydrate while disabled does not discard events', async () => {
  let disk: string | null = JSON.stringify([
    { name: 'app_active', ts: 1_760_000_000_000, props: { trigger: 'launch' } },
  ]);
  let cleared = 0;
  let dispatchedNotifies = 0;

  const q1 = new TelemetryQueue({
    storage: {
      read: () => disk,
      write: (raw) => {
        disk = raw;
      },
      clear: () => {
        cleared += 1;
        disk = null;
      },
    },
    transport: async () => ({ status: 202 }),
    getMetadata: () => ({
      surface: 'desktop_main',
      surfaceSchemaVersion: 1,
      installId: generateAnonymousInstallId(),
      appVersion: '0.1.0',
      gitCommit: '3506091',
      buildChannel: 'stable',
      os: 'darwin',
      osVersionMajor: '24',
      arch: 'arm64',
      localeLang: 'en',
    }),
    now: () => 1_760_000_000_000,
    onDispatched: () => {
      dispatchedNotifies += 1;
    },
  });

  // Calling setEnabled(false) on a fresh disabled queue MUST purge stale disk queue (e.g. DO_NOT_TRACK=1 boot)
  await q1.setEnabled(false);
  assert.equal(disk, null);
  assert.ok(cleared >= 1);
  await q1.close();

  // Calling hydrate() while disabled MUST NOT poison later setEnabled(true)
  disk = JSON.stringify([{ name: 'app_active', ts: 1_760_000_000_000, props: { trigger: 'launch' } }]);
  const q2 = new TelemetryQueue({
    storage: {
      read: () => disk,
      write: (raw) => {
        disk = raw;
      },
      clear: () => {
        disk = null;
      },
    },
    transport: async () => ({ status: 202 }),
    getMetadata: () => ({
      surface: 'desktop_main',
      surfaceSchemaVersion: 1,
      installId: generateAnonymousInstallId(),
      appVersion: '0.1.0',
      gitCommit: '3506091',
      buildChannel: 'stable',
      os: 'darwin',
      osVersionMajor: '24',
      arch: 'arm64',
      localeLang: 'en',
    }),
    now: () => 1_760_000_000_000,
    onDispatched: () => {
      dispatchedNotifies += 1;
    },
  });

  await q2.hydrate();
  await q2.setEnabled(true);
  await q2.flushNow();
  assert.equal(dispatchedNotifies, 1);
  await q2.close();
});

test('sentry-envelope: setEnabled(false) aborts in-flight uploads and rejects unsafe errRef', async () => {
  const dsn = parseSentryDsn('https://abcdef0123456789abcdef0123456789@o12345.ingest.sentry.io/42');
  assert.ok(dsn);

  let aborted = false;
  let capturedBody = '';
  const reporter = new SentryCrashReporter({
    dsn,
    platform: 'node',
    release: 'tidehand-desktop@0.1.0+3506091',
    environment: 'production',
    fetchImpl: ((_url: unknown, init?: RequestInit) => {
      capturedBody = String(init?.body ?? '');
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          aborted = true;
          reject(new Error('aborted'));
        });
      });
    }) as typeof fetch,
  });

  reporter.setEnabled(true);
  const inflight = reporter.captureException(new Error('hang'), {
    errRef: 'unsafe freeform / secret text!',
  });
  reporter.setEnabled(false);
  const ok = await inflight;
  assert.equal(ok, false);
  assert.equal(aborted, true);
  assert.equal(capturedBody.includes('unsafe freeform'), false);
});

test('activity: 30-min throttle, local-midnight rollover, and zero idle timers', () => {
  let day = '2026-12-03';
  const tracker = new ActivityTracker({
    throttleMs: ACTIVITY_THROTTLE_MS,
    formatDate: () => day,
  });

  const t0 = 1_760_000_000_000;
  const ev1 = tracker.record('launch', t0);
  assert.equal(ev1?.name, 'app_active');
  assert.equal(ev1?.name === 'app_active' ? ev1.props.trigger : null, 'launch');

  // Rapid interactions within 30 minutes across windows are deduplicated
  assert.equal(tracker.record('interaction', t0 + 5 * 60_000), null);
  assert.equal(tracker.record('running', t0 + 29 * 60_000), null);

  // After 30 minutes, real interaction emits once
  const ev2 = tracker.record('interaction', t0 + ACTIVITY_THROTTLE_MS);
  assert.equal(ev2?.name, 'app_active');
  assert.equal(ev2?.name === 'app_active' ? ev2.props.trigger : null, 'interaction');

  // Local-midnight rollover emits even if < 30 minutes since previous event
  day = '2026-12-04';
  const ev3 = tracker.record('interaction', t0 + ACTIVITY_THROTTLE_MS + 60_000);
  assert.equal(ev3?.name, 'app_active');
});

test('activity: DailyFeatureTracker emits max 1 bitmap per local day and handles rollover', () => {
  let day = '2026-12-03';
  const tracker = new DailyFeatureTracker({ formatDate: () => day });
  const appearance = { themeMode: 'auto' as const, themePreset: 'stone' as const, language: 'en' as const };
  const t0 = 1_760_000_000_000;

  // No features used -> nothing flushed
  assert.equal(tracker.flush(appearance, t0), null);

  assert.equal(tracker.mark('bot', appearance, t0), null);
  assert.equal(tracker.mark('mcp', appearance, t0 + 1_000), null);

  // Flush today -> emits once
  const first = tracker.flush(appearance, t0 + 2_000);
  assert.ok(first);
  assert.equal(first.dateKey, '2026-12-03');
  assert.equal(first.event.name, 'feature_used_daily');
  if (first.event.name === 'feature_used_daily') {
    assert.equal(first.event.props.usedBot, true);
    assert.equal(first.event.props.usedMcp, true);
    assert.equal(first.event.props.usedFlow, false);
  }

  // Second flush on same local day -> deduplicated
  assert.equal(tracker.flush(appearance, t0 + 3_000), null);

  // Next day rollover emits cleanly
  day = '2026-12-04';
  assert.equal(tracker.mark('flow', appearance, t0 + 86_400_000), null);
  const second = tracker.flush(appearance, t0 + 86_405_000);
  assert.ok(second);
  assert.equal(second.dateKey, '2026-12-04');
  if (second.event.name === 'feature_used_daily') {
    assert.equal(second.event.props.usedBot, false);
    assert.equal(second.event.props.usedFlow, true);
  }
});

test('activity: OnboardingTracker, detectAppUpgrade, pairing_outcome, and persisted dedup metadata', () => {
  const onboarding = new OnboardingTracker(['opened']);
  assert.equal(onboarding.mark('opened', 1_760_000_000_000), null);
  const step2 = onboarding.mark('model_configured', 1_760_000_001_000);
  assert.ok(step2);
  assert.deepEqual(step2.completedSteps, ['opened', 'model_configured']);
  assert.equal(onboarding.mark('model_configured', 1_760_000_002_000), null);

  assert.equal(detectAppUpgrade({ prevVersion: undefined, currentVersion: '0.1.0', source: 'native' }), null);
  assert.equal(detectAppUpgrade({ prevVersion: '0.1.0', currentVersion: '0.1.0', source: 'native' }), null);
  const upgraded = detectAppUpgrade({
    prevVersion: '0.1.0',
    currentVersion: '0.2.0',
    source: 'native',
    nowMs: 1_760_000_000_000,
  });
  assert.equal(upgraded?.name, 'app_upgraded');

  const pairing = buildPairingOutcomeEvent({
    route: 'relay',
    method: 'qr',
    outcome: 'failed',
    failCode: 'pair/CODE_EXPIRED',
    nowMs: 1_760_000_000_000,
  });
  assert.equal(pairing?.name, 'pairing_outcome');

  const serialized = serializePersistedPreferences({
    version: 1,
    diagnosticsEnabled: true,
    noticeAcknowledged: true,
    lastSeenAppVersion: '0.2.0',
    completedOnboardingSteps: ['opened', 'model_configured'],
    lastFeatureDailyDate: '2026-12-03',
  });
  const parsed = parsePersistedPreferences(serialized);
  assert.equal(parsed.corrupt, false);
  assert.equal(parsed.preferences.lastSeenAppVersion, '0.2.0');
  assert.deepEqual(parsed.preferences.completedOnboardingSteps, ['opened', 'model_configured']);
  assert.equal(parsed.preferences.lastFeatureDailyDate, '2026-12-03');
});
