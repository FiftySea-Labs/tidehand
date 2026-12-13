import { randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  formatRelayConnectUri,
  normalizeRelayRegisterSecret,
  RELAY_TOKEN_HASH_PATTERN,
} from '@tidehand/remote-protocol';
import { startRelayServer, type RelayServerHandle } from './server';
import { sha256Hex } from './store';

const REGISTER_SECRET_HASH_FILE = 'register-secret.hash';
const CROCKFORD_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

function generateAutoRegisterSecret(): string {
  const bytes = randomBytes(20);
  let raw = '';
  for (let i = 0; i < 20; i++) {
    raw += CROCKFORD_ALPHABET[bytes[i]! & 31]!;
  }
  return `${raw.slice(0, 5)}-${raw.slice(5, 10)}-${raw.slice(10, 15)}-${raw.slice(15, 20)}`;
}

export interface RelayCliConfig {
  relayId: string;
  host: string;
  port: number;
  dataDir?: string;
  publicUrl?: string;
  tlsCertPath?: string;
  tlsKeyPath?: string;
  autoTls?: boolean;
  autoTlsSans?: string[];
  registerSecret?: string;
  registerSecretFile?: string;
  metricsEnabled?: boolean;
  metricsToken?: string;
}

export function parseRelayCliArgs(argv: readonly string[]): Partial<RelayCliConfig> {
  const out: Partial<RelayCliConfig> = {};
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const next = argv[i + 1];
    if (flag === '--data' && next) {
      out.dataDir = next;
      i++;
    } else if (flag === '--host' && next) {
      out.host = next;
      i++;
    } else if (flag === '--port' && next) {
      const parsed = Number.parseInt(next, 10);
      if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535) out.port = parsed;
      i++;
    } else if (flag === '--public-url' && next) {
      out.publicUrl = next;
      i++;
    } else if (flag === '--tls-cert' && next) {
      out.tlsCertPath = next;
      i++;
    } else if (flag === '--tls-key' && next) {
      out.tlsKeyPath = next;
      i++;
    } else if (flag === '--auto-tls') {
      out.autoTls = true;
    } else if (flag === '--auto-tls-san' && next) {
      out.autoTlsSans = next
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      i++;
    } else if (flag === '--register-secret' && next) {
      out.registerSecret = next;
      i++;
    } else if (flag === '--register-secret-file' && next) {
      out.registerSecretFile = next;
      i++;
    }
  }
  return out;
}

export function loadOrInitRelayConfig(
  overrides: Partial<RelayCliConfig> = {},
  env: Record<string, string | undefined> = process.env,
): RelayCliConfig {
  const dataDir = overrides.dataDir ?? env.TIDEHAND_RELAY_DATA_DIR;
  let stored: Partial<RelayCliConfig> = {};
  if (dataDir) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const cfgPath = join(dataDir, 'config.json');
    if (existsSync(cfgPath)) {
      try {
        stored = JSON.parse(readFileSync(cfgPath, 'utf8')) as Partial<RelayCliConfig>;
      } catch {
        stored = {};
      }
    }
  }

  const explicitTlsCert = overrides.tlsCertPath ?? env.TIDEHAND_RELAY_TLS_CERT;
  const explicitTlsKey = overrides.tlsKeyPath ?? env.TIDEHAND_RELAY_TLS_KEY;
  const envAutoTls = env.TIDEHAND_RELAY_AUTO_TLS?.trim().toLowerCase();
  let autoTls: boolean | undefined;
  if (overrides.autoTls !== undefined) {
    autoTls = overrides.autoTls;
  } else if (envAutoTls === '1' || envAutoTls === 'true') {
    autoTls = true;
  } else if (envAutoTls === '0' || envAutoTls === 'false') {
    autoTls = false;
  } else if (explicitTlsCert || explicitTlsKey) {
    // Switching back to external TLS certs overrides any previously persisted `autoTls: true`.
    autoTls = false;
  } else {
    autoTls = stored.autoTls;
  }
  const envAutoTlsSans = env.TIDEHAND_RELAY_AUTO_TLS_SAN?.split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const autoTlsSans =
    overrides.autoTlsSans ?? (envAutoTlsSans && envAutoTlsSans.length > 0 ? envAutoTlsSans : stored.autoTlsSans);
  const registerSecret = overrides.registerSecret ?? env.TIDEHAND_RELAY_REGISTER_SECRET;
  const registerSecretFile = overrides.registerSecretFile ?? env.TIDEHAND_RELAY_REGISTER_SECRET_FILE;

  const tlsCertPath = autoTls ? undefined : (explicitTlsCert ?? stored.tlsCertPath);
  const tlsKeyPath = autoTls ? undefined : (explicitTlsKey ?? stored.tlsKeyPath);

  const envPort = env.TIDEHAND_RELAY_PORT ? Number.parseInt(env.TIDEHAND_RELAY_PORT, 10) : undefined;
  const config: RelayCliConfig = {
    relayId: stored.relayId ?? `relay-${randomUUID().slice(0, 12)}`,
    host: overrides.host ?? env.TIDEHAND_RELAY_HOST ?? stored.host ?? '0.0.0.0',
    port:
      overrides.port ??
      (envPort !== undefined && Number.isInteger(envPort) ? envPort : undefined) ??
      stored.port ??
      8443,
    ...(dataDir ? { dataDir } : {}),
    ...((overrides.publicUrl ?? env.TIDEHAND_RELAY_PUBLIC_URL ?? stored.publicUrl)
      ? { publicUrl: overrides.publicUrl ?? env.TIDEHAND_RELAY_PUBLIC_URL ?? stored.publicUrl }
      : {}),
    ...(tlsCertPath ? { tlsCertPath } : {}),
    ...(tlsKeyPath ? { tlsKeyPath } : {}),
    ...(autoTls ? { autoTls: true } : {}),
    ...(autoTlsSans && autoTlsSans.length > 0 ? { autoTlsSans } : {}),
    ...(registerSecret ? { registerSecret } : {}),
    ...(registerSecretFile ? { registerSecretFile } : {}),
    ...(overrides.metricsEnabled === true || env.RELAY_METRICS_ENABLED === '1' ? { metricsEnabled: true } : {}),
    ...((overrides.metricsToken ?? env.RELAY_METRICS_TOKEN)
      ? { metricsToken: overrides.metricsToken ?? env.RELAY_METRICS_TOKEN }
      : {}),
  };

  if (dataDir) {
    // Never persist raw secrets into config.json.
    const { registerSecret: _rs, registerSecretFile: _rsf, metricsToken: _mt, ...persisted } = config;
    const cfgPath = join(dataDir, 'config.json');
    const tmp = `${cfgPath}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(persisted, null, 2), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, cfgPath);
  }
  return config;
}

export interface RunRelayResult {
  handle: RelayServerHandle;
  generatedRegisterSecret?: string;
}

function resolveRegistrationSecretConfig(config: RelayCliConfig): {
  registerSecret?: string;
  registerSecretHash?: string;
  generatedRegisterSecret?: string;
} {
  if (config.registerSecretFile) {
    const secret = normalizeRelayRegisterSecret(readFileSync(config.registerSecretFile, 'utf8'));
    if (!secret) throw new Error('INVALID_REGISTER_SECRET_FILE');
    return { registerSecret: secret };
  }
  if (config.registerSecret) {
    if (config.registerSecret.trim().toLowerCase() === 'auto') {
      if (config.dataDir) {
        const hashPath = join(config.dataDir, REGISTER_SECRET_HASH_FILE);
        if (existsSync(hashPath)) {
          const existingHash = readFileSync(hashPath, 'utf8').trim().toLowerCase();
          if (RELAY_TOKEN_HASH_PATTERN.test(existingHash)) {
            return { registerSecretHash: existingHash };
          }
        }
        const generated = generateAutoRegisterSecret();
        const hash = sha256Hex(generated);
        mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
        const tmp = `${hashPath}.${process.pid}.tmp`;
        writeFileSync(tmp, `${hash}\n`, { mode: 0o600 });
        chmodSync(tmp, 0o600);
        renameSync(tmp, hashPath);
        return { registerSecretHash: hash, generatedRegisterSecret: generated };
      }
      const generated = generateAutoRegisterSecret();
      return { registerSecret: generated, generatedRegisterSecret: generated };
    }
    const secret = normalizeRelayRegisterSecret(config.registerSecret);
    if (secret) return { registerSecret: secret };
  }
  return {};
}

export async function runRelayFromConfigWithMeta(config: RelayCliConfig): Promise<RunRelayResult> {
  const tls =
    config.tlsCertPath && config.tlsKeyPath
      ? {
          cert: readFileSync(config.tlsCertPath),
          key: readFileSync(config.tlsKeyPath),
        }
      : undefined;
  const secretCfg = resolveRegistrationSecretConfig(config);

  const handle = await startRelayServer({
    host: config.host,
    port: config.port,
    dataDir: config.dataDir,
    tls,
    autoTls: config.autoTls,
    autoTlsSans: config.autoTlsSans,
    registerSecret: secretCfg.registerSecret,
    registerSecretHash: secretCfg.registerSecretHash,
    metricsEnabled: config.metricsEnabled,
    metricsToken: config.metricsToken,
  });
  return {
    handle,
    ...(secretCfg.generatedRegisterSecret ? { generatedRegisterSecret: secretCfg.generatedRegisterSecret } : {}),
  };
}

export async function runRelayFromConfig(config: RelayCliConfig): Promise<RelayServerHandle> {
  const { handle } = await runRelayFromConfigWithMeta(config);
  return handle;
}

// Run directly when invoked as a standalone CLI entry point (source `cli.ts` or bundled `relay.mjs`).
const isDirectMain =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  /(?:cli\.ts|relay\.mjs)$/.test(process.argv[1] ?? '');

if (isDirectMain) {
  const cliArgs = parseRelayCliArgs(process.argv.slice(2));
  const config = loadOrInitRelayConfig(cliArgs);
  runRelayFromConfigWithMeta(config)
    .then(({ handle, generatedRegisterSecret }) => {
      console.log(`[tidehand-relay] listening on ${handle.httpUrl} (relayId=${config.relayId}, tls=${handle.tlsMode})`);
      if (handle.tlsMode === 'auto_self_signed' && handle.spkiPin && handle.shortFingerprint) {
        const rawFirstSan = config.autoTlsSans?.[0] ?? '<YOUR_PUBLIC_IP>';
        const formattedSanHost =
          rawFirstSan.includes(':') && !rawFirstSan.startsWith('[') ? `[${rawFirstSan}]` : rawFirstSan;
        const displayHost = config.publicUrl ? new URL(config.publicUrl).host : `${formattedSanHost}:${handle.port}`;
        console.log(`[tidehand-relay] SPKI Verify Code:  ${handle.shortFingerprint}`);
        console.log(`[tidehand-relay] SPKI Pin (full):   ${handle.spkiPin}`);
        const connectUri = config.publicUrl
          ? formatRelayConnectUri({ baseUrl: config.publicUrl, spkiPin: handle.spkiPin })
          : `th-relay://${displayHost}#pin=${handle.spkiPin}`;
        console.log(`[tidehand-relay] Connect URI:       ${connectUri}`);
      }
      if (handle.registrationSecretRequired) {
        if (generatedRegisterSecret) {
          console.log(`[tidehand-relay] Access Secret (shown once): ${generatedRegisterSecret}`);
        } else {
          console.log('[tidehand-relay] Access Secret:     enabled (required for new host registrations)');
        }
      }
      const shutdown = () => {
        void handle.close().finally(() => process.exit(0));
      };
      process.once('SIGTERM', shutdown);
      process.once('SIGINT', shutdown);
    })
    .catch((err) => {
      console.error('[tidehand-relay] failed to start:', err);
      process.exit(1);
    });
}
