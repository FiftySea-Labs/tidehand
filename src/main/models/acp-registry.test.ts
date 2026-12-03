import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { equal, ok, rejects } from 'node:assert/strict';
import { strToU8, zipSync } from 'fflate';
import * as tar from 'tar';
import { HostError } from '../../shared/host';
import {
  createAcpRegistryService,
  FALLBACK_ACP_REGISTRY_AGENTS,
  parseAcpRegistryPayload,
  resolveAcpPlatformKey,
} from './runtimes/acp-registry';

test('parseAcpRegistryPayload parses binary, npx, and uvx entries and ignores malformed rows', () => {
  const parsed = parseAcpRegistryPayload({
    agents: [
      {
        id: 'demo-bin',
        name: 'Demo Binary',
        version: '1.2.3',
        description: 'Binary ACP agent',
        distribution: {
          binary: {
            'darwin-aarch64': {
              archive: 'https://example.com/demo.zip',
              cmd: './demo-agent',
              args: ['--acp'],
              sha256: 'a'.repeat(64),
            },
          },
        },
      },
      {
        id: 'demo-npx',
        name: 'Demo NPX',
        version: '0.4.0',
        description: 'NPX ACP agent',
        distribution: { npx: { package: '@demo/acp@0.4.0', args: ['--acp'] } },
      },
      {
        id: '../bad-id',
        name: 'Bad',
        version: '1.0.0',
        distribution: { npx: { package: 'bad' } },
      },
    ],
  });
  equal(parsed.length, 2);
  equal(parsed[0].id, 'demo-bin');
  equal(parsed[1].distribution.npx?.package, '@demo/acp@0.4.0');
  equal(resolveAcpPlatformKey('darwin', 'arm64'), 'darwin-aarch64');
  equal(resolveAcpPlatformKey('linux', 'x64'), 'linux-x86_64');
});

test('ACP registry falls back cleanly offline and installs SHA-256 verified zip binaries safely', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tidehand-acp-reg-'));
  try {
    // 1. Offline fallback returns curated agents.
    const offline = createAcpRegistryService({
      runtimeRoot: join(dir, 'rt'),
      dataRoot: dir,
      platform: 'darwin',
      arch: 'arm64',
      fetchImpl: async () => {
        throw new Error('offline');
      },
      discoverCli: async () => undefined,
    });
    const fallbackList = await offline.list();
    equal(fallbackList.source, 'fallback');
    equal(fallbackList.agents.length, FALLBACK_ACP_REGISTRY_AGENTS.length);

    // 2. Live fetch + binary zip installation with SHA-256 verification.
    const validZip = zipSync({
      'demo-agent': strToU8('#!/bin/sh\necho ok\n'),
    });
    const validSha = createHash('sha256').update(validZip).digest('hex');

    const traversalZip = zipSync({
      '../escaped.sh': strToU8('#!/bin/sh\necho bad\n'),
    });
    const traversalSha = createHash('sha256').update(traversalZip).digest('hex');

    const registryPayload = {
      agents: [
        {
          id: 'demo-bin',
          name: 'Demo Binary Agent',
          version: '1.0.0',
          description: 'Clean binary agent',
          distribution: {
            binary: {
              'darwin-aarch64': {
                archive: 'https://downloads.example.com/demo-bin.zip',
                cmd: './demo-agent',
                args: ['--acp'],
                sha256: validSha,
              },
            },
          },
        },
        {
          id: 'bad-hash',
          name: 'Tampered Agent',
          version: '1.0.0',
          description: 'Mismatched sha256',
          distribution: {
            binary: {
              'darwin-aarch64': {
                archive: 'https://downloads.example.com/demo-bin.zip',
                cmd: './demo-agent',
                sha256: '0'.repeat(64),
              },
            },
          },
        },
        {
          id: 'bad-zip',
          name: 'Traversal Agent',
          version: '1.0.0',
          description: 'Traversal archive',
          distribution: {
            binary: {
              'darwin-aarch64': {
                archive: 'https://downloads.example.com/traversal.zip',
                cmd: './demo-agent',
                sha256: traversalSha,
              },
            },
          },
        },
        {
          id: 'demo-npx',
          name: 'Demo NPX Agent',
          version: '2.0.0',
          description: 'Requires local npx',
          distribution: {
            npx: { package: '@demo/agent', args: ['--acp'] },
          },
        },
      ],
    };

    const service = createAcpRegistryService({
      runtimeRoot: join(dir, 'rt'),
      dataRoot: dir,
      platform: 'darwin',
      arch: 'arm64',
      discoverCli: async () => undefined,
      fetchImpl: async (url) => {
        const href = String(url);
        if (href.endsWith('registry.json')) {
          return new Response(JSON.stringify(registryPayload), { status: 200 });
        }
        if (href.endsWith('demo-bin.zip')) {
          return new Response(Buffer.from(validZip), { status: 200 });
        }
        if (href.endsWith('traversal.zip')) {
          return new Response(Buffer.from(traversalZip), { status: 200 });
        }
        return new Response('Not found', { status: 404 });
      },
    });

    const liveList = await service.list({ refresh: true });
    equal(liveList.source, 'live');
    equal(liveList.agents.length, 4);

    // Install verified binary archive.
    const installed = await service.install('demo-bin');
    equal(installed.distributionKind, 'binary');
    ok(installed.command.endsWith('/demo-agent'));
    await access(installed.command);

    // Reject SHA-256 mismatch.
    await rejects(
      () => service.install('bad-hash'),
      (error) => error instanceof HostError && error.code === 'MODEL_RUNTIME_VERIFICATION_FAILED',
    );

    // Reject path traversal archive.
    await rejects(
      () => service.install('bad-zip'),
      (error) => error instanceof HostError && error.code === 'MODEL_RUNTIME_VERIFICATION_FAILED',
    );

    // Missing local npx fails cleanly with MODEL_RUNTIME_MISSING (no hidden Node download).
    await rejects(
      () => service.install('demo-npx'),
      (error) => error instanceof HostError && error.code === 'MODEL_RUNTIME_MISSING',
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('ACP registry rejects traversal IDs/versions, invalid sha256, HTTP downgrade redirects, and handles tar.gz with ./ root safely', async () => {
  // 1. Strict parser rejects "..", ".", invalid version, and malformed sha256.
  const parsed = parseAcpRegistryPayload({
    agents: [
      { id: '..', name: 'DotDot', version: '1.0.0', distribution: { npx: { package: 'x' } } },
      { id: '.', name: 'Dot', version: '1.0.0', distribution: { npx: { package: 'x' } } },
      { id: 'bad-ver', name: 'BadVer', version: '..', distribution: { npx: { package: 'x' } } },
      {
        id: 'bad-sha-fmt',
        name: 'BadShaFmt',
        version: '1.0.0',
        distribution: {
          binary: {
            'darwin-aarch64': {
              archive: 'https://downloads.example.com/a.zip',
              cmd: './a',
              sha256: 'not-a-valid-hex-hash',
            },
          },
        },
      },
    ],
  });
  equal(parsed.length, 0);

  const dir = await mkdtemp(join(tmpdir(), 'tidehand-acp-reg-hardening-'));
  try {
    // 2. Build a real .tar.gz archive with leading `./` root entry (standard `tar -czf` output).
    const tarSrc = join(dir, 'tar-src');
    await mkdir(tarSrc, { recursive: true });
    await writeFile(join(tarSrc, 'tar-agent'), '#!/bin/sh\necho ok\n');
    const tarPath = join(dir, 'tar-agent.tar.gz');
    await tar.create({ gzip: true, cwd: tarSrc, file: tarPath }, ['.']);
    const { readFile } = await import('node:fs/promises');
    const tarBytes = new Uint8Array(await readFile(tarPath));
    const tarSha = createHash('sha256').update(tarBytes).digest('hex');

    let downloadCalls = 0;
    const rawBinBytes = Buffer.from('#!/bin/sh\necho raw\n');
    const rawSha = createHash('sha256').update(rawBinBytes).digest('hex');

    const payload = {
      agents: [
        {
          id: 'tar-dot',
          name: 'Tar With Root Dot',
          version: '1.0.0',
          description: 'Standard tar.gz with ./ root',
          distribution: {
            binary: {
              'darwin-aarch64': {
                archive: 'https://downloads.example.com/tar-agent.tar.gz',
                cmd: './tar-agent',
                sha256: tarSha,
              },
            },
          },
        },
        {
          id: 'downgrade-agent',
          name: 'Downgrade Redirect',
          version: '1.0.0',
          description: 'Redirects HTTPS -> HTTP',
          distribution: {
            binary: {
              'darwin-aarch64': {
                archive: 'https://downloads.example.com/downgrade.zip',
                cmd: './a',
              },
            },
          },
        },
        {
          id: 'cased-raw',
          name: 'Case Preserved Raw Binary',
          version: '1.0.0',
          description: 'Raw single binary',
          distribution: {
            binary: {
              'darwin-aarch64': {
                archive: 'https://downloads.example.com/MyAgentBin',
                cmd: './MyAgentBin',
                sha256: rawSha,
              },
            },
          },
        },
      ],
    };

    const service = createAcpRegistryService({
      runtimeRoot: join(dir, 'rt'),
      dataRoot: dir,
      platform: 'darwin',
      arch: 'arm64',
      discoverCli: async () => undefined,
      fetchImpl: async (url) => {
        const href = String(url);
        if (href.endsWith('registry.json')) {
          return new Response(JSON.stringify(payload), { status: 200 });
        }
        if (href.endsWith('tar-agent.tar.gz')) {
          downloadCalls += 1;
          return new Response(Buffer.from(tarBytes), { status: 200 });
        }
        if (href.endsWith('downgrade.zip')) {
          return new Response(null, {
            status: 302,
            headers: { location: 'http://insecure.example.com/downgrade.zip' },
          });
        }
        if (href.endsWith('MyAgentBin')) {
          return new Response(rawBinBytes, { status: 200 });
        }
        return new Response('Not found', { status: 404 });
      },
    });

    // Reject traversal agentId directly on install().
    await rejects(
      () => service.install('..'),
      (error) => error instanceof HostError && error.code === 'INVALID_MODEL_INPUT',
    );

    // Concurrent installs of standard tar.gz (with `./` root) succeed cleanly and single-flight deduplicate!
    const [r1, r2] = await Promise.all([service.install('tar-dot'), service.install('tar-dot')]);
    equal(r1.command, r2.command);
    ok(r1.command.endsWith('/tar-agent'));
    equal(downloadCalls, 1);
    await access(r1.command);

    // Reject HTTPS -> HTTP redirect downgrade.
    await rejects(
      () => service.install('downgrade-agent'),
      (error) => error instanceof HostError && error.code === 'MODEL_RUNTIME_DOWNLOAD_FAILED',
    );

    // Preserve filename casing for raw binary downloads.
    const rawInstalled = await service.install('cased-raw');
    ok(rawInstalled.command.endsWith('/MyAgentBin'));
    await access(rawInstalled.command);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
