import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { antigravityProfiles, ANTIGRAVITY_APP_DATA, ANTIGRAVITY_TOKEN_FILE } from './antigravity-profile';
import {
  ANTIGRAVITY_PROXY_TARGET_URL,
  ANTIGRAVITY_QUOTA_ARGS,
  ANTIGRAVITY_USAGE_SUBCOMMAND_ARGS,
  ANTIGRAVITY_WSL_ENV_VALUE,
  createAntigravityQuotaReader,
  parseAntigravityUsageOutput,
  parseAntigravityUsageText,
  resolveAntigravityQuotaTarget,
  sanitizeAntigravityStderrHint,
  stripAnsi,
} from './antigravity-quota';
import { ChildProcesses } from './process';
import type { Connection } from './types';

const REAL_1_5_18_JSON_SAMPLE = JSON.stringify({
  conversation_id: '',
  status: 'SUCCESS',
  response:
    'Gemini Models\tWeekly Limit Remaining\t86%\t2026-12-07T02:27:50Z\n' +
    'Gemini Models\tFive Hour Limit Remaining\t97%\t2026-12-01T09:39:58Z\n' +
    'Claude and GPT models\tWeekly Limit Remaining\t100%\t1970-01-01T00:00:00Z\n' +
    'Claude and GPT models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z\n',
  duration_seconds: 0,
  num_turns: 0,
  usage: {
    input_tokens: 0,
    output_tokens: 0,
    thinking_tokens: 0,
    cache_read_tokens: 0,
    total_tokens: 0,
  },
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            {
              id: 'gemini-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remaining_fraction: 0.8587580323219299,
              reset_time: '2026-12-07T02:27:50Z',
            },
            {
              id: 'gemini-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remaining_fraction: 0.967310905456543,
              reset_time: '2026-12-01T09:39:58Z',
            },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            {
              id: '3p-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remaining_fraction: 1,
              reset_time: '1970-01-01T00:00:00Z',
            },
            {
              id: '3p-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remaining_fraction: 1,
              reset_time: '1970-01-01T00:00:00Z',
            },
          ],
        },
      ],
    },
  },
});

async function createFakeUsageCli(dir: string, scriptBody: string): Promise<string> {
  const path = join(dir, 'fake-agy-usage.mjs');
  const script = `#!/usr/bin/env node\n${scriptBody}\n`;
  await writeFile(path, script, { mode: 0o700 });
  await chmod(path, 0o700);
  return path;
}

test('parseAntigravityUsageOutput parses real 1.5.18 JSON output with group labels and epoch-0 filtering', () => {
  const observedAt = Date.parse('2026-12-01T05:30:00Z');
  const quota = parseAntigravityUsageOutput(REAL_1_5_18_JSON_SAMPLE, observedAt);
  assert.ok(quota);
  assert.equal(quota.observedAt, observedAt);
  assert.equal(quota.credits, false);
  assert.equal(quota.blocked, false);
  assert.equal(quota.windows.length, 4);

  // Within each group, shorter 5h window is ordered before 7d weekly window.
  assert.deepEqual(
    quota.windows.map((w) => ({ label: w.label, remaining: w.remaining, minutes: w.minutes, resetsAt: w.resetsAt })),
    [
      { label: 'Gemini 5h', remaining: 96.7, minutes: 300, resetsAt: Date.parse('2026-12-01T09:39:58Z') },
      { label: 'Gemini 7d', remaining: 85.9, minutes: 10_080, resetsAt: Date.parse('2026-12-07T02:27:50Z') },
      { label: 'Claude/GPT 5h', remaining: 100, minutes: 300, resetsAt: undefined },
      { label: 'Claude/GPT 7d', remaining: 100, minutes: 10_080, resetsAt: undefined },
    ],
  );
});

test('parseAntigravityUsageOutput falls back to ANSI-stripped TSV text and handles used vs remaining & blocked state', () => {
  const ansiTsv = [
    '\x1b[32mGemini Models\tFive Hour Limit Remaining\t0%\t2026-12-01T11:00:00Z\x1b[0m',
    '\x1b[33mGemini Models\tWeekly Limit Used\t25.5%\t2026-12-07T00:00:00Z\x1b[0m',
    'Claude and GPT models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z',
  ].join('\n');

  assert.equal(stripAnsi('\x1b[31mhello\x1b[0m'), 'hello');
  const parsed = parseAntigravityUsageOutput(ansiTsv, 1_700_000_000_000);
  assert.ok(parsed);
  // Multi-pool quota stays unblocked at connection level while Claude/GPT still has remaining capacity.
  assert.equal(parsed.blocked, false);
  assert.deepEqual(
    parsed.windows.map((w) => ({ label: w.label, remaining: w.remaining, minutes: w.minutes, resetsAt: w.resetsAt })),
    [
      { label: 'Gemini 5h', remaining: 0, minutes: 300, resetsAt: Date.parse('2026-12-01T11:00:00Z') },
      { label: 'Gemini 7d', remaining: 74.5, minutes: 10_080, resetsAt: Date.parse('2026-12-07T00:00:00Z') },
      { label: 'Claude/GPT 5h', remaining: 100, minutes: 300, resetsAt: undefined },
    ],
  );

  // When every pool is exhausted, the multi-pool account is marked blocked.
  const allExhausted = parseAntigravityUsageOutput(
    [
      'Gemini Models\tFive Hour Limit Remaining\t0%\t2026-12-01T11:00:00Z',
      'Claude and GPT models\tFive Hour Limit Remaining\t0%\t2026-12-01T11:00:00Z',
    ].join('\n'),
    1_700_000_000_000,
  );
  assert.equal(allExhausted?.blocked, true);

  // Single-group text omits redundant prefix.
  const singleGroup = parseAntigravityUsageText(
    'Five Hour Limit Remaining\t62%\t2026-12-01T12:00:00Z',
    1_700_000_000_000,
  );
  assert.ok(singleGroup);
  assert.equal(singleGroup.windows[0]?.label, '5h');
  assert.equal(singleGroup.windows[0]?.remaining, 62);

  // JSON envelope with response text fallback + non-success status rejection.
  const jsonTextFallback = parseAntigravityUsageOutput(
    JSON.stringify({
      status: 'SUCCESS',
      response: 'Gemini Models\t5h\t88%\t2026-12-01T12:00:00Z\n',
    }),
  );
  assert.equal(jsonTextFallback?.windows[0]?.remaining, 88);
  assert.equal(parseAntigravityUsageOutput(JSON.stringify({ status: 'ERROR', response: 'failed' })), null);
  assert.equal(parseAntigravityUsageOutput(''), null);
});

test('createAntigravityQuotaReader enforces multi-account isolation, fail-closed missing token, single-flight dedupe, auth abort, and timeout cleanup', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tidehand-agy-quota-test-'));
  const processes = new ChildProcesses();
  const profileRoot = join(dir, 'profiles');
  const localHome = join(dir, 'local-gemini');
  const callsLog = join(dir, 'calls.log');

  try {
    const profiles = antigravityProfiles(profileRoot, localHome);

    // Seed two distinct isolated subscription profiles with different on-disk tokens.
    const subA: Connection = {
      id: 'sub-a',
      profileId: '11111111-1111-4111-8111-111111111111',
      version: 1,
      name: 'Antigravity A',
      kind: 'antigravity',
      authMode: 'subscription',
      enabled: true,
      identityEpoch: 1,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    };
    const subB: Connection = {
      ...subA,
      id: 'sub-b',
      profileId: '22222222-2222-4222-8222-222222222222',
      name: 'Antigravity B',
    };
    const subNoToken: Connection = {
      ...subA,
      id: 'sub-no-token',
      profileId: '33333333-3333-4333-8333-333333333333',
      name: 'Antigravity Missing Token',
    };
    const apiConn: Connection = {
      ...subA,
      id: 'api-conn',
      authMode: 'api-key',
      name: 'Antigravity API Key',
    };

    const dirA = join(profileRoot, subA.profileId!, ANTIGRAVITY_APP_DATA);
    const dirB = join(profileRoot, subB.profileId!, ANTIGRAVITY_APP_DATA);
    await mkdir(dirA, { recursive: true, mode: 0o700 });
    await mkdir(dirB, { recursive: true, mode: 0o700 });
    await writeFile(join(dirA, ANTIGRAVITY_TOKEN_FILE), JSON.stringify({ id_token_email: 'alpha@example.com' }), {
      mode: 0o600,
    });
    await writeFile(join(dirB, ANTIGRAVITY_TOKEN_FILE), JSON.stringify({ id_token_email: 'beta@example.com' }), {
      mode: 0o600,
    });

    // Fake CLI reads `<HOME>/.gemini/antigravity-cli/antigravity-oauth-token` and returns account-specific quota.
    const fakeCli = await createFakeUsageCli(
      dir,
      `
      import { appendFileSync, readFileSync } from 'node:fs';
      import { join } from 'node:path';
      const args = process.argv.slice(2);
      const tokenPath = join(process.env.HOME || '', '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
      const token = JSON.parse(readFileSync(tokenPath, 'utf8'));
      appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify({
        args,
        wsl: process.env.WSL_DISTRO_NAME,
        noUpdate: process.env.AGY_CLI_DISABLE_AUTO_UPDATE,
        email: token.id_token_email,
        firstPathDir: (process.env.PATH || '').split(':')[0],
      }) + '\\n');
      setTimeout(() => {
        const remaining = token.id_token_email === 'alpha@example.com' ? 0.91 : 0.42;
        process.stdout.write(JSON.stringify({
          status: 'SUCCESS',
          command: {
            name: 'usage',
            data: {
              groups: [{
                name: 'Gemini Models',
                buckets: [{ id: 'gemini-5h', window: '5h', remaining_fraction: remaining, reset_time: '2026-12-01T12:00:00Z' }],
              }],
            },
          },
        }));
      }, 120);
    `,
    );

    const reader = createAntigravityQuotaReader({
      processes,
      profiles,
      resolveBinary: async () => fakeCli,
      localHome,
      timeoutMs: 5_000,
    });

    // 1. Concurrent single-flight calls for subA launch exactly ONE subprocess and verify isolation env/args.
    const [qA1, qA2, qA3, qB] = await Promise.all([
      reader.read(subA),
      reader.read(subA),
      reader.read(subA),
      reader.read(subB),
    ]);
    assert.equal(qA1.windows[0]?.remaining, 91);
    assert.equal(qA2.windows[0]?.remaining, 91);
    assert.equal(qA3.windows[0]?.remaining, 91);
    assert.equal(qB.windows[0]?.remaining, 42);

    const logLines = (await readFile(callsLog, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.equal(logLines.length, 2, 'Single-flight must coalesce 3 concurrent subA reads into 1 subprocess');
    for (const entry of logLines) {
      assert.deepEqual(entry.args, [...ANTIGRAVITY_USAGE_SUBCOMMAND_ARGS]);
      assert.equal(entry.wsl, ANTIGRAVITY_WSL_ENV_VALUE);
      assert.equal(entry.noUpdate, 'true');
      assert.match(entry.firstPathDir, /noop-bin$/);
    }

    // 2. Missing isolated token and api-key mode fail closed without ever invoking the CLI or leaking host Keychain.
    await assert.rejects(
      reader.read(subNoToken),
      (err: unknown) => err instanceof Error && 'code' in err && err.code === 'MODEL_QUOTA_UNAVAILABLE',
    );
    await assert.rejects(
      reader.read(apiConn),
      (err: unknown) => err instanceof Error && 'code' in err && err.code === 'MODEL_QUOTA_UNAVAILABLE',
    );
    const localConnMissing: Connection = { ...subA, id: 'local-missing', authMode: 'local' };
    await assert.rejects(
      resolveAntigravityQuotaTarget(localConnMissing, profiles, localHome),
      (err: unknown) => err instanceof Error && 'code' in err && err.code === 'MODEL_QUOTA_UNAVAILABLE',
    );
    const logLinesAfter = (await readFile(callsLog, 'utf8')).trim().split('\n');
    assert.equal(logLinesAfter.length, 2, 'Fail-closed rejections must spawn 0 CLI processes');

    // 3. Early abort when stderr prints "Authentication required" (no hanging until timeout).
    const authHangCli = await createFakeUsageCli(
      join(dir, 'auth'),
      `
      process.stderr.write('Authentication required. Please visit the URL to log in:\\n  https://accounts.google.com/o/oauth2/auth\\n');
      setInterval(() => {}, 1000);
    `,
    ).catch(async () => {
      await mkdir(join(dir, 'auth'), { recursive: true });
      return createFakeUsageCli(
        join(dir, 'auth'),
        `
        process.stderr.write('Authentication required. Please visit the URL to log in:\\n  https://accounts.google.com/o/oauth2/auth\\n');
        setInterval(() => {}, 1000);
      `,
      );
    });
    const authReader = createAntigravityQuotaReader({
      processes,
      profiles,
      resolveBinary: async () => authHangCli,
      localHome,
      timeoutMs: 10_000,
    });
    const tAuth0 = Date.now();
    await assert.rejects(
      authReader.read(subA),
      (err: unknown) => err instanceof Error && 'code' in err && err.code === 'MODEL_AUTH_REQUIRED',
    );
    assert.ok(Date.now() - tAuth0 < 4_000, 'Auth-required prompt must abort early instead of waiting for timeout');

    // 4. Hard timeout kills hung CLI process cleanly.
    await mkdir(join(dir, 'hang'), { recursive: true });
    const hangCli = await createFakeUsageCli(join(dir, 'hang'), 'setInterval(() => {}, 1000);');
    const timeoutReader = createAntigravityQuotaReader({
      processes,
      profiles,
      resolveBinary: async () => hangCli,
      localHome,
      timeoutMs: 300,
    });
    await assert.rejects(
      timeoutReader.read(subA),
      (err: unknown) => err instanceof Error && 'code' in err && err.code === 'MODEL_QUOTA_TIMEOUT',
    );
    timeoutReader.close();
    authReader.close();
    reader.close();
  } finally {
    await processes.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('createAntigravityQuotaReader injects resolved system proxy env and falls back to legacy `-p /usage` on older CLI', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tidehand-agy-quota-proxy-'));
  const processes = new ChildProcesses();
  const profileRoot = join(dir, 'profiles');
  const localHome = join(dir, 'local-gemini');
  const callsLog = join(dir, 'calls.log');

  try {
    const profiles = antigravityProfiles(profileRoot, localHome);
    const sub: Connection = {
      id: 'sub-proxy',
      profileId: '44444444-4444-4444-8444-444444444444',
      version: 1,
      name: 'Antigravity Legacy CLI',
      kind: 'antigravity',
      authMode: 'subscription',
      enabled: true,
      identityEpoch: 1,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    };
    const tokenDir = join(profileRoot, sub.profileId!, ANTIGRAVITY_APP_DATA);
    await mkdir(tokenDir, { recursive: true, mode: 0o700 });
    await writeFile(join(tokenDir, ANTIGRAVITY_TOKEN_FILE), JSON.stringify({ id_token_email: 'legacy@example.com' }), {
      mode: 0o600,
    });

    const legacyCli = await createFakeUsageCli(
      dir,
      `
      import { appendFileSync } from 'node:fs';
      const args = process.argv.slice(2);
      appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify({
        args,
        httpsProxy: process.env.HTTPS_PROXY,
        httpProxy: process.env.HTTP_PROXY,
        noProxy: process.env.NO_PROXY,
      }) + '\\n');
      if (args[0] === 'usage') {
        process.stderr.write('Error: unexpected argument "usage".\\nPrompts are read only from -p/--print, -i/--prompt-interactive, or stdin.\\n');
        process.exit(2);
      }
      process.stdout.write(JSON.stringify({
        status: 'SUCCESS',
        command: {
          name: 'usage',
          data: {
            groups: [{
              name: 'Gemini Models',
              buckets: [{ id: 'gemini-5h', window: '5h', remaining_fraction: 0.77, reset_time: '2026-12-12T12:00:00Z' }],
            }],
          },
        },
      }));
    `,
    );

    let capturedTargetUrl: string | undefined;
    const reader = createAntigravityQuotaReader({
      processes,
      profiles,
      resolveBinary: async () => legacyCli,
      localHome,
      timeoutMs: 5_000,
      buildProxyEnv: async (opts) => {
        capturedTargetUrl = opts?.targetUrl;
        return {
          HTTPS_PROXY: 'http://127.0.0.1:7897',
          https_proxy: 'http://127.0.0.1:7897',
          HTTP_PROXY: 'http://127.0.0.1:7897',
          http_proxy: 'http://127.0.0.1:7897',
          NO_PROXY: 'localhost,127.0.0.1,::1',
          no_proxy: 'localhost,127.0.0.1,::1',
        };
      },
    });

    // First read probes `usage --json`, detects 1.5.18 unsupported subcommand, and retries `-p /usage`.
    const first = await reader.read(sub);
    assert.equal(capturedTargetUrl, ANTIGRAVITY_PROXY_TARGET_URL);
    assert.equal(first.windows[0]?.remaining, 77);

    // Second read uses cached legacy fallback for the same binary (single spawn).
    const second = await reader.read(sub);
    assert.equal(second.windows[0]?.remaining, 77);

    // Upgrading the same binary path in-place invalidates the fallback fingerprint and resumes `usage --json`.
    await writeFile(
      legacyCli,
      `#!/usr/bin/env node
      import { appendFileSync } from 'node:fs';
      const args = process.argv.slice(2);
      appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify({
        args,
        httpsProxy: process.env.HTTPS_PROXY,
        httpProxy: process.env.HTTP_PROXY,
        noProxy: process.env.NO_PROXY,
      }) + '\\n');
      process.stdout.write(JSON.stringify({
        status: 'SUCCESS',
        command: {
          name: 'usage',
          data: {
            groups: [{
              name: 'Gemini Models',
              buckets: [{ id: 'gemini-5h', window: '5h', remaining_fraction: 0.88, reset_time: '2026-12-12T12:00:00Z' }],
            }],
          },
        },
      }));
    `,
      { mode: 0o700 },
    );
    const futureTime = new Date(Date.now() + 60_000);
    await utimes(legacyCli, futureTime, futureTime);

    const third = await reader.read(sub);
    assert.equal(third.windows[0]?.remaining, 88);

    const calls = (await readFile(callsLog, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.equal(calls.length, 4);
    assert.deepEqual(calls[0].args, [...ANTIGRAVITY_USAGE_SUBCOMMAND_ARGS]);
    assert.deepEqual(calls[1].args, [...ANTIGRAVITY_QUOTA_ARGS]);
    assert.deepEqual(calls[2].args, [...ANTIGRAVITY_QUOTA_ARGS]);
    assert.deepEqual(calls[3].args, [...ANTIGRAVITY_USAGE_SUBCOMMAND_ARGS]);
    for (const call of calls) {
      assert.equal(call.httpsProxy, 'http://127.0.0.1:7897');
      assert.equal(call.httpProxy, 'http://127.0.0.1:7897');
      assert.equal(call.noProxy, 'localhost,127.0.0.1,::1');
    }

    // Stdout JSON auth & rate-limit envelopes are classified even when stderr is empty.
    const stdoutAuthCli = await createFakeUsageCli(
      join(dir, 'stdout-auth'),
      `process.stdout.write(JSON.stringify({ status: 'ERROR', response: 'Authentication required' })); process.exit(1);`,
    ).catch(async () => {
      await mkdir(join(dir, 'stdout-auth'), { recursive: true });
      return createFakeUsageCli(
        join(dir, 'stdout-auth'),
        `process.stdout.write(JSON.stringify({ status: 'ERROR', response: 'Authentication required' })); process.exit(1);`,
      );
    });
    const stdoutAuthReader = createAntigravityQuotaReader({
      processes,
      profiles,
      resolveBinary: async () => stdoutAuthCli,
      localHome,
      timeoutMs: 5_000,
    });
    await assert.rejects(
      stdoutAuthReader.read(sub),
      (err: unknown) => err instanceof Error && 'code' in err && err.code === 'MODEL_AUTH_REQUIRED',
    );
    stdoutAuthReader.close();

    await mkdir(join(dir, 'stdout-rl'), { recursive: true });
    const stdoutRateLimitCli = await createFakeUsageCli(
      join(dir, 'stdout-rl'),
      `process.stdout.write(JSON.stringify({ status: 'ERROR', response: 'RESOURCE_EXHAUSTED' })); process.exit(1);`,
    );
    const stdoutRateLimitReader = createAntigravityQuotaReader({
      processes,
      profiles,
      resolveBinary: async () => stdoutRateLimitCli,
      localHome,
      timeoutMs: 5_000,
    });
    await assert.rejects(
      stdoutRateLimitReader.read(sub),
      (err: unknown) => err instanceof Error && 'code' in err && err.code === 'MODEL_RATE_LIMITED',
    );
    stdoutRateLimitReader.close();
    reader.close();
  } finally {
    await processes.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('sanitizeAntigravityStderrHint redacts Bearer JWTs, emails, local home paths, and URLs via unified redactText', () => {
  const sample = `Error for alice@example.com in ${join(homedir(), '.gemini')} visiting https://accounts.google.com/o/oauth2/auth?token=abc: Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c`;
  const hint = sanitizeAntigravityStderrHint(sample) ?? '';
  assert.equal(hint.includes('eyJhbGci'), false, 'JWT must be redacted');
  assert.equal(hint.includes('alice@example.com'), false, 'email must be redacted');
  assert.equal(hint.includes(homedir()), false, 'home directory path must be redacted');
  assert.equal(hint.includes('accounts.google.com'), false, 'URL must be redacted');
});
