import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { HostError } from '../../shared/host';
import { openWorkspace } from '../storage/sqlite';
import {
  deleteTrustedLanEndpoint,
  listTrustedLanEndpoints,
  matchTrustedLanEndpoint,
  saveTrustedLanEndpoint,
  validateTrustedLanEndpointInput,
} from './trusted-lan';
import { guardedFetch, resolvePublicUrl } from './net-guard';

describe('TrustedLanEndpoint policy and SSRF guardrails', () => {
  it('validates exact private IP / local hostnames and hard-blocks wildcards, public IPs, and cloud metadata IPs', () => {
    const valid = validateTrustedLanEndpointInput({
      label: 'Voron Moonraker',
      scheme: 'http',
      host: '192.168.1.50',
      port: 7125,
      allowedPathPrefixes: ['/printer/', '/server/'],
    });
    assert.equal(valid.host, '192.168.1.50');
    assert.equal(valid.port, 7125);
    assert.deepEqual(valid.allowedPathPrefixes, ['/printer/', '/server/']);
    assert.equal(valid.allowVaultHeaders, false);

    // Reject wildcards / CIDRs / public IPs / cloud metadata IPs.
    assert.throws(
      () =>
        validateTrustedLanEndpointInput({
          label: 'Bad CIDR',
          scheme: 'http',
          host: '192.168.1.0/24',
          port: 80,
        }),
      (err: unknown) => err instanceof HostError && err.code === 'INVALID_FIELD',
    );
    assert.throws(
      () =>
        validateTrustedLanEndpointInput({
          label: 'Public IP',
          scheme: 'http',
          host: '8.8.8.8',
          port: 80,
        }),
      (err: unknown) => err instanceof HostError && err.code === 'INVALID_FIELD',
    );
    assert.throws(
      () =>
        validateTrustedLanEndpointInput({
          label: 'Metadata IP',
          scheme: 'http',
          host: '169.254.169.254',
          port: 80,
        }),
      (err: unknown) => err instanceof HostError && err.code === 'WEB_SSRF_BLOCKED',
    );
  });

  it('matches exact scheme/host/port/path for owner runs only and blocks non-owners and external groups', () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'th-lan-store-'));
    const store = openWorkspace(dataRoot);
    try {
      const ep = saveTrustedLanEndpoint(store, {
        label: 'OctoPrint',
        scheme: 'http',
        host: 'octopi.local',
        port: 80,
        allowedPathPrefixes: ['/api/'],
        allowedExecutorIds: ['bot_maker'],
      });
      const list = listTrustedLanEndpoints(store);
      assert.equal(list.length, 1);

      // Exact owner match succeeds.
      assert.equal(
        matchTrustedLanEndpoint(new URL('http://octopi.local/api/job'), list, {
          nonOwner: false,
          isGroupChannel: false,
          executorId: 'bot_maker',
        })?.id,
        ep.id,
      );
      // Wrong path / port / executor / non-owner / external group all return undefined.
      assert.equal(
        matchTrustedLanEndpoint(new URL('http://octopi.local/admin/reboot'), list, {
          nonOwner: false,
          isGroupChannel: false,
          executorId: 'bot_maker',
        }),
        undefined,
      );
      assert.equal(
        matchTrustedLanEndpoint(new URL('http://octopi.local:8080/api/job'), list, {
          nonOwner: false,
          isGroupChannel: false,
          executorId: 'bot_maker',
        }),
        undefined,
      );
      assert.equal(
        matchTrustedLanEndpoint(new URL('http://octopi.local/api/job'), list, {
          nonOwner: true,
          isGroupChannel: false,
          executorId: 'bot_maker',
        }),
        undefined,
      );
      assert.equal(
        matchTrustedLanEndpoint(new URL('http://octopi.local/api/job'), list, {
          nonOwner: false,
          isGroupChannel: true,
          executorId: 'bot_maker',
        }),
        undefined,
      );
      assert.equal(deleteTrustedLanEndpoint(store, ep.id), true);
      assert.equal(listTrustedLanEndpoints(store).length, 0);
    } finally {
      store.close();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });

  it('enforces trusted LAN matching in net-guard while blocking DNS metadata rebinding and cross-origin redirects', async () => {
    const printer = validateTrustedLanEndpointInput({
      label: 'Klipper Printer',
      scheme: 'http',
      host: '192.168.1.50',
      port: 7125,
      allowedPathPrefixes: ['/printer/'],
    });

    // Without allowlist, private IP is blocked.
    await assert.rejects(
      () => resolvePublicUrl('http://192.168.1.50:7125/printer/info'),
      (err: unknown) => err instanceof HostError && err.code === 'WEB_SSRF_BLOCKED',
    );

    // With matching allowlist, exact request resolves cleanly.
    const resolved = await resolvePublicUrl('http://192.168.1.50:7125/printer/info', {
      trustedLanEndpoint: printer,
    });
    assert.equal(resolved.addresses[0]?.address, '192.168.1.50');

    // DNS resolving a trusted .local hostname to cloud metadata IP is STILL blocked.
    const octo = validateTrustedLanEndpointInput({
      label: 'OctoPrint',
      scheme: 'http',
      host: 'octopi.local',
      port: 80,
    });
    await assert.rejects(
      () =>
        resolvePublicUrl('http://octopi.local/api/job', {
          trustedLanEndpoint: octo,
          lookupImpl: async () => [{ address: '169.254.169.254', family: 4 }],
        }),
      (err: unknown) => err instanceof HostError && err.code === 'WEB_SSRF_BLOCKED',
    );

    // Cross-origin 302 redirect from a trusted LAN endpoint MUST be rejected.
    await assert.rejects(
      () =>
        guardedFetch('http://192.168.1.50:7125/printer/info', {
          trustedLanEndpoint: printer,
          fetchImpl: async () =>
            new Response(null, {
              status: 302,
              headers: { location: 'http://192.168.1.1:80/router-admin' },
            }),
        }),
      (err: unknown) => err instanceof HostError && err.code === 'WEB_SSRF_BLOCKED',
    );

    // Same-origin redirect outside allowedPathPrefixes MUST also be rejected.
    await assert.rejects(
      () =>
        guardedFetch('http://192.168.1.50:7125/printer/info', {
          trustedLanEndpoint: printer,
          fetchImpl: async () =>
            new Response(null, {
              status: 302,
              headers: { location: 'http://192.168.1.50:7125/machine/shutdown' },
            }),
        }),
      (err: unknown) => err instanceof HostError && err.code === 'WEB_SSRF_BLOCKED',
    );

    // Segment boundary & encoded path traversal regressions (P0-4):
    const apiEp = validateTrustedLanEndpointInput({
      label: 'Octo API',
      scheme: 'http',
      host: '192.168.1.50',
      port: 80,
      allowedPathPrefixes: ['/api'],
    });
    assert.equal(
      matchTrustedLanEndpoint(new URL('http://192.168.1.50/apiv2/admin'), [apiEp], {
        nonOwner: false,
        isGroupChannel: false,
      }),
      undefined,
    );
    assert.equal(
      matchTrustedLanEndpoint(new URL('http://192.168.1.50/api/job'), [apiEp], {
        nonOwner: false,
        isGroupChannel: false,
      })?.id,
      apiEp.id,
    );
    assert.equal(
      matchTrustedLanEndpoint(new URL('http://192.168.1.50:7125/printer/..%2fserver/restart'), [printer], {
        nonOwner: false,
        isGroupChannel: false,
      }),
      undefined,
    );
    assert.equal(
      matchTrustedLanEndpoint(new URL('http://192.168.1.50:7125/printer/%2e%2e%2fserver/restart'), [printer], {
        nonOwner: false,
        isGroupChannel: false,
      }),
      undefined,
    );

    // Canonical IPv6 compression matches URL hostname cleanly.
    const ipv6Ep = validateTrustedLanEndpointInput({
      label: 'IPv6 Printer',
      scheme: 'http',
      host: 'fe80::0001',
      port: 7125,
    });
    assert.equal(ipv6Ep.host, 'fe80::1');
    assert.equal(
      matchTrustedLanEndpoint(new URL('http://[fe80::1]:7125/printer/info'), [ipv6Ep], {
        nonOwner: false,
        isGroupChannel: false,
      })?.id,
      ipv6Ep.id,
    );
  });
});
