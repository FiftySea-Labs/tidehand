import test from 'node:test';
import { equal, ok } from 'node:assert/strict';
import {
  formatAppVersion,
  formatVersionWithCommit,
  normalizeGitCommit,
  UNKNOWN_GIT_COMMIT,
} from '../src/shared/build-info';
import { resolveMainBuildCommit } from '../src/main/core/build-info';
import { isValidRemoteMessage } from '@tidehand/remote-protocol';
import {
  createViteBuildDefines,
  resolveBuildInfo,
  resolveGitCommit,
} from '../scripts/build-info.mjs';

test('build-info.mjs normalizes full SHA, respects env priority, and falls back safely without git', () => {
  equal(
    resolveGitCommit({
      env: {
        TIDEHAND_GIT_COMMIT: '1697e1a9876543210fedcba',
        GITHUB_SHA: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      },
      execGit: () => {
        throw new Error('git should not be called when env is set');
      },
    }),
    '1697e1a',
  );

  equal(
    resolveGitCommit({
      env: { GITHUB_SHA: '5A08AAB1234567890' },
      execGit: () => {
        throw new Error('git should not be called when GITHUB_SHA is set');
      },
    }),
    '5a08aab',
  );

  equal(
    resolveGitCommit({
      env: {},
      execGit: () => 'deadbeef\n',
    }),
    'deadbee',
  );

  equal(
    resolveGitCommit({
      env: {},
      execGit: () => {
        throw new Error('not a git repository');
      },
    }),
    UNKNOWN_GIT_COMMIT,
  );

  const info = resolveBuildInfo({
    env: { TIDEHAND_GIT_COMMIT: '5a08aab123' },
  });
  ok(info.appVersion.length > 0);
  equal(info.gitCommit, '5a08aab');

  const defines = createViteBuildDefines(info);
  equal(defines.__TIDEHAND_APP_VERSION__, JSON.stringify(info.appVersion));
  equal(defines.__TIDEHAND_GIT_COMMIT__, JSON.stringify('5a08aab'));
});

test('shared build-info formatters and main build commit resolver handle dev, packaged, and fallback states', () => {
  equal(normalizeGitCommit('  5A08AAB1234567  '), '5a08aab');
  equal(normalizeGitCommit('unknown'), undefined);
  equal(normalizeGitCommit(''), undefined);

  equal(formatAppVersion('0.1.0'), 'v0.1.0');
  equal(formatAppVersion('v0.2.0'), 'v0.2.0');

  equal(formatVersionWithCommit({ appVersion: '0.1.0', gitCommit: '1697e1a' }), 'v0.1.0 (1697e1a)');
  equal(
    formatVersionWithCommit({ appVersion: '0.1.0', buildNumber: '11', gitCommit: '1697e1a' }),
    'v0.1.0 (11) · 1697e1a',
  );
  equal(formatVersionWithCommit({ appVersion: '0.1.0', gitCommit: 'unknown' }), 'v0.1.0');

  equal(
    resolveMainBuildCommit({ override: '1697e1a999', isPackaged: true, disableCache: true }),
    '1697e1a',
  );
  equal(
    resolveMainBuildCommit({
      isPackaged: true,
      env: {},
      disableCache: true,
      execGit: () => 'should-not-run',
    }),
    UNKNOWN_GIT_COMMIT,
  );
  equal(
    resolveMainBuildCommit({
      isPackaged: false,
      env: {},
      disableCache: true,
      execGit: () => 'cafe1234\n',
    }),
    'cafe123',
  );
  equal(
    resolveMainBuildCommit({
      isPackaged: false,
      env: {},
      disableCache: true,
      execGit: () => {
        throw new Error('git unavailable');
      },
    }),
    UNKNOWN_GIT_COMMIT,
  );
});

test('remote protocol session.ready accepts optional hostCommit while preserving backwards compatibility', () => {
  const baseReady = {
    kind: 'session.ready',
    protocolVersion: 1,
    hostId: 'host-1',
    hostName: 'Studio Mac',
    hostVersion: '0.1.0',
    allowlistHash: 'abcd1234',
    allowlistMatched: true,
    capabilities: ['diff-v1'],
    serverTime: 1_700_000_000_000,
  };
  equal(isValidRemoteMessage(baseReady), true);
  equal(isValidRemoteMessage({ ...baseReady, hostCommit: '5a08aab' }), true);
  equal(isValidRemoteMessage({ ...baseReady, hostCommit: 'x'.repeat(65) }), false);
});
