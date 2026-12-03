import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startRelayServer, type RelayServerHandle } from './server';

export interface RelayCliConfig {
  relayId: string;
  host: string;
  port: number;
  dataDir?: string;
  publicUrl?: string;
  tlsCertPath?: string;
  tlsKeyPath?: string;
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
    ...((overrides.tlsCertPath ?? env.TIDEHAND_RELAY_TLS_CERT ?? stored.tlsCertPath)
      ? { tlsCertPath: overrides.tlsCertPath ?? env.TIDEHAND_RELAY_TLS_CERT ?? stored.tlsCertPath }
      : {}),
    ...((overrides.tlsKeyPath ?? env.TIDEHAND_RELAY_TLS_KEY ?? stored.tlsKeyPath)
      ? { tlsKeyPath: overrides.tlsKeyPath ?? env.TIDEHAND_RELAY_TLS_KEY ?? stored.tlsKeyPath }
      : {}),
    ...(overrides.metricsEnabled === true || env.RELAY_METRICS_ENABLED === '1' ? { metricsEnabled: true } : {}),
    ...((overrides.metricsToken ?? env.RELAY_METRICS_TOKEN)
      ? { metricsToken: overrides.metricsToken ?? env.RELAY_METRICS_TOKEN }
      : {}),
  };

  if (dataDir) {
    const cfgPath = join(dataDir, 'config.json');
    const tmp = `${cfgPath}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(config, null, 2), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, cfgPath);
  }
  return config;
}

export async function runRelayFromConfig(config: RelayCliConfig): Promise<RelayServerHandle> {
  const tls =
    config.tlsCertPath && config.tlsKeyPath
      ? {
          cert: readFileSync(config.tlsCertPath),
          key: readFileSync(config.tlsKeyPath),
        }
      : undefined;

  return startRelayServer({
    host: config.host,
    port: config.port,
    dataDir: config.dataDir,
    tls,
    metricsEnabled: config.metricsEnabled,
    metricsToken: config.metricsToken,
  });
}

// Run directly when invoked as a standalone CLI entry point (source `cli.ts` or bundled `relay.mjs`).
const isDirectMain =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  /(?:cli\.ts|relay\.mjs)$/.test(process.argv[1] ?? '');

if (isDirectMain) {
  const cliArgs = parseRelayCliArgs(process.argv.slice(2));
  const config = loadOrInitRelayConfig(cliArgs);
  runRelayFromConfig(config)
    .then((handle) => {
      console.log(`[tidehand-relay] listening on ${handle.httpUrl} (relayId=${config.relayId})`);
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
