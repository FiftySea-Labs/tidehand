import { createHash } from 'node:crypto';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { equal, ok, rejects } from 'node:assert/strict';
import { strToU8, zipSync } from 'fflate';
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
