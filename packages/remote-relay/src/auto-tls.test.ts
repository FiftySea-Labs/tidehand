import assert from 'node:assert/strict';
import { createHash, X509Certificate } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import tls from 'node:tls';
import {
  encodeRelaySpkiPin,
  evaluateRelayInfoCompatibility,
  RELAY_REGISTER_SECRET_HEADER,
  signHostRegistration,
} from '@tidehand/remote-protocol';
import { nodeCryptoProvider } from '@tidehand/remote-protocol/node';
import { loadOrCreateAutoTlsMaterial } from './auto-tls';
import { loadOrInitRelayConfig, runRelayFromConfigWithMeta } from './cli';
import { startRelayServer } from './server';

function httpsJsonRequest(
  url: string,
  expectedSpkiPin: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const agent = new (class extends https.Agent {
      override createConnection(opts: https.RequestOptions) {
        const sock = tls.connect({
          host: String(opts.host ?? parsed.hostname),
          port: Number(opts.port ?? parsed.port),
          rejectUnauthorized: false,
        });
        sock.once('secureConnect', () => {
          const x509 = sock.getPeerX509Certificate();
          if (!x509) {
            sock.destroy(new Error('RELAY_TLS_NO_CERT'));
            return;
          }
          const spkiDer = x509.publicKey.export({ type: 'spki', format: 'der' });
          const actual = encodeRelaySpkiPin(createHash('sha256').update(spkiDer).digest());
          if (actual !== expectedSpkiPin) {
            sock.destroy(new Error('RELAY_TLS_PIN_MISMATCH'));
          }
        });
        return sock;
      }
    })({ keepAlive: false });
    const req = https.request(
      {
        hostname: parsed.hostname,
        port: Number(parsed.port),
        path: `${parsed.pathname}${parsed.search}`,
        method: options.method ?? 'GET',
        headers: { connection: 'close', ...(options.headers ?? {}) },
        agent,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: text ? (JSON.parse(text) as Record<string, unknown>) : {},
          });
        });
      },
    );
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

describe('self-hosted relay --auto-tls and optional --register-secret', () => {
  it('generates valid ECDSA P-256 X.509 v3 cert and preserves SPKI pin across restarts (AC-IP-1)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'th-autotls-'));
    try {
      const first = loadOrCreateAutoTlsMaterial({ dataDir: dir, sans: ['203.0.113.10', '240e:1234::1'] });
      assert.equal(first.createdNew, true);
      const x509 = new X509Certificate(first.certPem);
      assert.equal(x509.subject, 'CN=TideHand Self-Hosted Relay');
      assert.ok(x509.subjectAltName?.includes('IP Address:203.0.113.10'));
      assert.ok(x509.subjectAltName?.includes('DNS:tidehand-relay.invalid'));

      const second = loadOrCreateAutoTlsMaterial({ dataDir: dir });
      assert.equal(second.createdNew, false);
      assert.equal(second.spkiPin, first.spkiPin);
      assert.equal(second.shortFingerprint, first.shortFingerprint);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('serves HTTPS with SPKI pin matching, enforces optional registerSecret + rate limit, and preserves existing hosts (AC-IP-3)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'th-relay-secret-'));
    let relay = await startRelayServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: dir,
      autoTls: true,
      registerSecret: 'shared-team-passphrase',
    });
    try {
      assert.equal(relay.tlsMode, 'auto_self_signed');
      assert.equal(relay.registrationSecretRequired, true);
      assert.ok(relay.spkiPin);

      // 1. /v1/info reports registrationSecretRequired without leaking secret.
      const infoRes = await httpsJsonRequest(`${relay.httpUrl}/v1/info`, relay.spkiPin);
      assert.equal(infoRes.status, 200);
      assert.equal(JSON.stringify(infoRes.body).includes('shared-team-passphrase'), false);
      const compat = evaluateRelayInfoCompatibility(infoRes.body);
      assert.equal(compat.compatible, true);
      if (compat.compatible) {
        assert.equal(compat.registrationSecretRequired, true);
        assert.equal(compat.tlsMode, 'auto_self_signed');
        assert.ok(compat.capabilities.includes('spki-pin-v1'));
        assert.ok(compat.capabilities.includes('register-secret-v1'));
      }

      // 2. Wrong SPKI pin fails closed.
      await assert.rejects(
        () => httpsJsonRequest(`${relay.httpUrl}/v1/info`, 'A'.repeat(43)),
        /RELAY_TLS_PIN_MISMATCH/,
      );

      // 3. New host without secret -> 403 REGISTER_SECRET_REQUIRED.
      const seedA = nodeCryptoProvider.randomBytes(32);
      const pubA = encodeRelaySpkiPin(nodeCryptoProvider.ed25519PublicKey(seedA));
      const proofA = signHostRegistration(nodeCryptoProvider, seedA, {
        hostId: 'host-alpha',
        hostPubKey: pubA,
        ts: Date.now(),
      });
      const missingRes = await httpsJsonRequest(`${relay.httpUrl}/v1/hosts/register`, relay.spkiPin, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ hostId: 'host-alpha', ...proofA }),
      });
      assert.equal(missingRes.status, 403);
      assert.equal((missingRes.body.error as { code?: string })?.code, 'REGISTER_SECRET_REQUIRED');

      // 4. Wrong secret -> 403 REGISTER_SECRET_INVALID.
      const wrongRes = await httpsJsonRequest(`${relay.httpUrl}/v1/hosts/register`, relay.spkiPin, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [RELAY_REGISTER_SECRET_HEADER]: 'wrong-passphrase',
        },
        body: JSON.stringify({ hostId: 'host-alpha', ...proofA }),
      });
      assert.equal(wrongRes.status, 403);
      assert.equal((wrongRes.body.error as { code?: string })?.code, 'REGISTER_SECRET_INVALID');

      // 5. Correct secret -> 201 hostToken.
      const okRes = await httpsJsonRequest(`${relay.httpUrl}/v1/hosts/register`, relay.spkiPin, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [RELAY_REGISTER_SECRET_HEADER]: 'shared-team-passphrase',
        },
        body: JSON.stringify({ hostId: 'host-alpha', ...proofA }),
      });
      assert.equal(okRes.status, 201);
      const hostTokenA = okRes.body.hostToken as string;
      assert.ok(hostTokenA);

      // 6. Restart relay with a rotated registerSecret; existing host with valid Bearer still succeeds without secret!
      const prevPin = relay.spkiPin;
      await relay.close();
      relay = await startRelayServer({
        host: '127.0.0.1',
        port: 0,
        dataDir: dir,
        autoTls: true,
        registerSecret: 'rotated-new-passphrase',
      });
      assert.equal(relay.spkiPin, prevPin);
      const recheckRes = await httpsJsonRequest(`${relay.httpUrl}/v1/hosts/register`, relay.spkiPin!, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${hostTokenA}`,
        },
        body: JSON.stringify({ hostId: 'host-alpha' }),
      });
      assert.equal(recheckRes.status, 200);
      assert.equal(recheckRes.body.registered, true);

      // 7. 10 invalid secret attempts trigger 429 RATE_LIMITED.
      for (let i = 0; i < 10; i++) {
        const failRes = await httpsJsonRequest(`${relay.httpUrl}/v1/hosts/register`, relay.spkiPin!, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            [RELAY_REGISTER_SECRET_HEADER]: `bad-${i}`,
          },
          body: JSON.stringify({ hostId: `host-brute-${i}` }),
        });
        assert.equal(failRes.status, 403);
      }
      const rateLimited = await httpsJsonRequest(`${relay.httpUrl}/v1/hosts/register`, relay.spkiPin!, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [RELAY_REGISTER_SECRET_HEADER]: 'rotated-new-passphrase',
        },
        body: JSON.stringify({ hostId: 'host-brute-11' }),
      });
      assert.equal(rateLimited.status, 429);
      const retryAfter = Number.parseInt(String(rateLimited.headers['retry-after'] ?? ''), 10);
      assert.ok(Number.isFinite(retryAfter) && retryAfter > 0, 'expected positive Retry-After header on 429');
    } finally {
      await relay.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('persists hashed `--register-secret auto` across CLI restarts without storing plaintext', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'th-relay-cli-auto-'));
    try {
      const cfg1 = loadOrInitRelayConfig(
        { host: '127.0.0.1', port: 0, dataDir: dir, autoTls: true, registerSecret: 'auto' },
        {},
      );
      const run1 = await runRelayFromConfigWithMeta(cfg1);
      assert.ok(run1.generatedRegisterSecret);
      assert.equal(run1.handle.registrationSecretRequired, true);
      const generated = run1.generatedRegisterSecret!;
      await run1.handle.close();

      // Second start reuses persisted hash and does NOT re-emit plaintext secret.
      const cfg2 = loadOrInitRelayConfig(
        { host: '127.0.0.1', port: 0, dataDir: dir, autoTls: true, registerSecret: 'auto' },
        {},
      );
      const run2 = await runRelayFromConfigWithMeta(cfg2);
      assert.equal(run2.generatedRegisterSecret, undefined);
      assert.equal(run2.handle.registrationSecretRequired, true);
      const okRes = await httpsJsonRequest(`${run2.handle.httpUrl}/v1/hosts/register`, run2.handle.spkiPin!, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [RELAY_REGISTER_SECRET_HEADER]: generated,
        },
        body: JSON.stringify({ hostId: 'host-auto-secret-1' }),
      });
      assert.equal(okRes.status, 201);
      await run2.handle.close();

      // CR P1-1: TIDEHAND_RELAY_AUTO_TLS=0 disables previously persisted autoTls: true,
      // and switching to external tlsCertPath/tlsKeyPath does not trigger CONFLICTING_TLS_OPTIONS.
      const cfgOff = loadOrInitRelayConfig({ dataDir: dir }, { TIDEHAND_RELAY_AUTO_TLS: '0' });
      assert.equal(cfgOff.autoTls, undefined);

      const cfgOnAgain = loadOrInitRelayConfig({ dataDir: dir, autoTls: true }, {});
      assert.equal(cfgOnAgain.autoTls, true);
      const cfgExternal = loadOrInitRelayConfig(
        { dataDir: dir, tlsCertPath: '/tmp/cert.pem', tlsKeyPath: '/tmp/key.pem' },
        {},
      );
      assert.equal(cfgExternal.autoTls, undefined);
      assert.equal(cfgExternal.tlsCertPath, '/tmp/cert.pem');
      assert.equal(cfgExternal.tlsKeyPath, '/tmp/key.pem');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
