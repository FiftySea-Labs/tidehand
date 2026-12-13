#!/usr/bin/env node
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import QRCode from 'qrcode';
import type { PushDeliveryMode, RelayMode } from '../remote/devices';
import { callControlSocket } from './control-socket';
import {
  resolveControlSocketPath,
  resolveDefaultServerDataDir,
  startHeadlessServer,
  type HeadlessServerStatus,
} from './runtime';

interface ParsedArgs {
  positionals: string[];
  flags: Record<string, string | boolean>;
}

const BOOLEAN_FLAGS = new Set([
  'help',
  'json',
  'trust-proxy',
  'pair',
  'wait',
  'no-wait',
  'auto-approve',
  'api-key-stdin',
]);

export function parseArgs(argv: readonly string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (!token.startsWith('--')) {
      positionals.push(token);
      continue;
    }
    const eq = token.indexOf('=');
    if (eq >= 0) {
      flags[token.slice(2, eq)] = token.slice(eq + 1);
      continue;
    }
    const key = token.slice(2);
    if (BOOLEAN_FLAGS.has(key)) {
      flags[key] = true;
      continue;
    }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      flags[key] = next;
      i++;
    } else {
      flags[key] = true;
    }
  }
  return { positionals, flags };
}

function flagString(flags: ParsedArgs['flags'], key: string): string | undefined {
  const v = flags[key];
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

function flagBool(flags: ParsedArgs['flags'], key: string): boolean {
  return flags[key] === true || flags[key] === '1' || flags[key] === 'true';
}

async function readStdinText(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8').trim();
}

function printHelp(): void {
  console.log(`TideHand Headless Server CLI

Usage:
  tidehand-server start [options]       Start the headless TideHand host daemon
  tidehand-server status [--json]       Show server health, endpoints, and connected devices
  tidehand-server pair [options]        Print a pairing QR code / URI and approve incoming phone
  tidehand-server approve <requestId>   Approve a pending pairing request
  tidehand-server reject <requestId>    Reject a pending pairing request
  tidehand-server devices [list|revoke <deviceId>]
  tidehand-server models [list|add-key --provider <preset> --api-key-env <VAR>|--api-key-stdin]
  tidehand-server direct set <wss://...> [--relay-mode lan_only|custom|default] [--push-mode disabled|official_blind_proxy]

Common options:
  --data-dir <path>         Data directory (default: $TIDEHAND_DATA_DIR or ~/.tidehand-server)
  --host <addr>             Listen bind address for start (default: 127.0.0.1)
  --port <num>              Listen port for start (default: 49218)
  --public-url <https://..> Public HTTPS/WSS direct URL (sets zero-relay direct access)
  --relay-mode <mode>       lan_only | custom | default
  --relay-url <https://..>  Custom relay base URL
  --push-mode <mode>        disabled | official_blind_proxy | auto
  --host-name <name>        Display name shown on mobile/desktop clients
  --trust-proxy             Trust X-Forwarded-For / X-Forwarded-Proto from trusted reverse proxies
  --trusted-proxies <cidrs> Comma-separated trusted proxy IPs/CIDRs (default: loopback only)
  --pair                    Print an initial pairing QR code after startup (start command)
`);
}

function printStatus(status: HeadlessServerStatus): void {
  console.log(`TideHand Server (${status.hostName})`);
  console.log(`  Host ID:      ${status.hostId} (fingerprint ${status.fingerprint})`);
  console.log(`  Data Dir:     ${status.dataDir}`);
  console.log(`  Runtime:      Node ${status.nodeVersion} (${status.platform}/${status.arch})`);
  console.log(`  Direct Port:  ${status.listen.listening ? `listening on :${status.listen.port}` : 'stopped'}`);
  console.log(
    `  Direct URLs:  ${status.direct.endpoints.length ? status.direct.endpoints.join(', ') : '(none configured)'}`,
  );
  console.log(`  Relay:        ${status.relay.mode} (${status.relay.status})`);
  console.log(`  Offline Push: ${status.pushDeliveryMode}`);
  console.log(
    `  State:        ${status.pairedDeviceCount} paired devices (${status.activeConnections.length} online), ${status.botCount} bots, ${status.modelConnectionCount} model connections`,
  );
}

async function renderPairingFlow(
  socketPath: string,
  options: { wait: boolean; autoApprove: boolean; principalId?: string; json: boolean },
): Promise<void> {
  // Snapshot pre-existing pending request IDs so stale requests from earlier codes are ignored.
  const preExisting = options.wait
    ? await callControlSocket<Array<{ requestId: string }>>(socketPath, 'GET', '/v1/pair/pending').catch(() => [])
    : [];
  const seen = new Set<string>(preExisting.map((item) => item.requestId));

  const started = await callControlSocket<{
    codeId: string;
    pairUri: string;
    expiresAt: number;
  }>(socketPath, 'POST', '/v1/pair/start', {});

  if (options.json) {
    console.log(JSON.stringify(started, null, 2));
    if (!options.wait) return;
  } else {
    const qrText = await QRCode.toString(started.pairUri, { type: 'terminal', small: true });
    console.log('\nScan this QR code in TideHand Mobile (or paste the link below):\n');
    console.log(qrText);
    console.log(`Pair URI: ${started.pairUri}`);
    console.log(`Expires:  ${new Date(started.expiresAt).toLocaleTimeString()}\n`);
  }

  if (!options.wait) return;

  let cancelled = false;
  const onAbortSignal = () => {
    cancelled = true;
  };
  process.once('SIGINT', onAbortSignal);
  process.once('SIGTERM', onAbortSignal);

  if (!options.json) {
    console.log('Waiting for a device to scan... (Ctrl+C to cancel)');
  }
  const deadline = started.expiresAt;

  try {
    while (!cancelled && Date.now() < deadline) {
      const pending = await callControlSocket<
        Array<{
          requestId: string;
          deviceName: string;
          platform: string;
          verifyCode: string;
          source: string;
        }>
      >(socketPath, 'GET', '/v1/pair/pending');

      const incoming = pending.find((item) => !seen.has(item.requestId));
      if (incoming) {
        seen.add(incoming.requestId);
        if (!options.json) {
          console.log(
            `\nPairing request received from "${incoming.deviceName}" (${incoming.platform}, via ${incoming.source})`,
          );
          console.log(`Verification code: ${incoming.verifyCode}`);
        }

        let approve = options.autoApprove;
        if (!approve) {
          if (options.json || !process.stdin.isTTY) {
            if (options.json) {
              console.log(JSON.stringify({ event: 'pending', ...incoming }));
            } else {
              console.log(
                `Run \`tidehand-server approve ${incoming.requestId}\` to approve or \`tidehand-server reject ${incoming.requestId}\` to reject.`,
              );
            }
            return;
          }
          const rl = createInterface({ input: process.stdin, output: process.stdout });
          try {
            const answer = (await rl.question('Approve this device? [y/N] ')).trim().toLowerCase();
            approve = answer === 'y' || answer === 'yes';
          } finally {
            rl.close();
          }
        }

        const result = await callControlSocket<{ status: string; deviceId: string }>(
          socketPath,
          'POST',
          '/v1/pair/decide',
          {
            requestId: incoming.requestId,
            approve,
            ...(options.principalId ? { principalId: options.principalId } : {}),
          },
        );
        if (options.json) {
          console.log(JSON.stringify({ event: 'decided', ...result }));
        } else {
          console.log(`Pairing ${result.status} (deviceId: ${result.deviceId}).`);
        }
        return;
      }

      await delay(1_000);
    }

    if (cancelled) {
      await callControlSocket(socketPath, 'POST', '/v1/pair/cancel', { codeId: started.codeId }).catch(() => {});
      if (!options.json) {
        console.log('\nPairing cancelled.');
      }
      return;
    }

    if (!options.json) {
      console.log('Pairing code expired.');
    }
  } finally {
    process.off('SIGINT', onAbortSignal);
    process.off('SIGTERM', onAbortSignal);
  }
}

export async function runCli(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const { positionals, flags } = parseArgs(argv);
  const cmd = positionals[0] ?? 'help';
  if (cmd === 'help' || cmd === '--help' || cmd === '-h' || flagBool(flags, 'help')) {
    printHelp();
    return 0;
  }

  const dataDir = flagString(flags, 'data-dir') ?? resolveDefaultServerDataDir();
  const socketPath = resolveControlSocketPath(dataDir);

  if (cmd === 'start') {
    const portStr = flagString(flags, 'port');
    const port = portStr !== undefined ? Number(portStr) : undefined;
    if (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65535)) {
      console.error(`Invalid --port value: ${portStr}`);
      return 1;
    }

    const trustedProxiesStr = flagString(flags, 'trusted-proxies');
    const trustedProxyCidrs = trustedProxiesStr
      ? trustedProxiesStr
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;

    const registerSecretEnv = flagString(flags, 'relay-register-secret-env');
    const relayRegisterSecret = registerSecretEnv ? process.env[registerSecretEnv]?.trim() : undefined;

    const handle = await startHeadlessServer({
      dataDir,
      host: flagString(flags, 'host'),
      port,
      publicUrl: flagString(flags, 'public-url'),
      relayMode: flagString(flags, 'relay-mode') as RelayMode | undefined,
      relayUrl: flagString(flags, 'relay-url'),
      relayPin: flagString(flags, 'relay-pin'),
      ...(relayRegisterSecret ? { relayRegisterSecret } : {}),
      pushMode: flagString(flags, 'push-mode') as PushDeliveryMode | undefined,
      hostName: flagString(flags, 'host-name'),
      trustProxy: flagBool(flags, 'trust-proxy') ? true : undefined,
      ...(trustedProxyCidrs ? { trustedProxyCidrs } : {}),
    });

    const status = await handle.getStatus();
    printStatus(status);

    if (flagBool(flags, 'pair') && handle.controlSocketPath) {
      await renderPairingFlow(handle.controlSocketPath, {
        wait: false,
        autoApprove: false,
        json: false,
      });
    }

    let shuttingDown = false;
    await new Promise<void>((resolve) => {
      const onSignal = (sig: string) => {
        if (shuttingDown) return;
        shuttingDown = true;
        console.log(`\nReceived ${sig}, shutting down TideHand server...`);
        void handle.close().finally(resolve);
      };
      process.once('SIGINT', () => onSignal('SIGINT'));
      process.once('SIGTERM', () => onSignal('SIGTERM'));
    });
    return 0;
  }

  if (cmd === 'status') {
    const status = await callControlSocket<HeadlessServerStatus>(socketPath, 'GET', '/v1/status');
    if (flagBool(flags, 'json')) {
      console.log(JSON.stringify(status, null, 2));
    } else {
      printStatus(status);
    }
    return 0;
  }

  if (cmd === 'pair') {
    const json = flagBool(flags, 'json');
    const wait = flagBool(flags, 'no-wait') ? false : json ? flagBool(flags, 'wait') : true;
    await renderPairingFlow(socketPath, {
      wait,
      autoApprove: flagBool(flags, 'auto-approve'),
      principalId: flagString(flags, 'principal'),
      json,
    });
    return 0;
  }

  if (cmd === 'approve' || cmd === 'reject') {
    const requestId = positionals[1];
    if (!requestId) {
      console.error(`Usage: tidehand-server ${cmd} <requestId>`);
      return 1;
    }
    const result = await callControlSocket(socketPath, 'POST', '/v1/pair/decide', {
      requestId,
      approve: cmd === 'approve',
      ...(flagString(flags, 'principal') ? { principalId: flagString(flags, 'principal') } : {}),
    });
    console.log(JSON.stringify(result, null, 2));
    return 0;
  }

  if (cmd === 'devices') {
    const sub = positionals[1] ?? 'list';
    if (sub === 'list') {
      const devices = await callControlSocket<Array<Record<string, unknown>>>(socketPath, 'GET', '/v1/devices');
      console.log(JSON.stringify(devices, null, 2));
      return 0;
    }
    if (sub === 'revoke') {
      const deviceId = positionals[2];
      if (!deviceId) {
        console.error('Usage: tidehand-server devices revoke <deviceId>');
        return 1;
      }
      const res = await callControlSocket(socketPath, 'POST', '/v1/devices/revoke', { deviceId });
      console.log(JSON.stringify(res, null, 2));
      return 0;
    }
    console.error(`Unknown devices subcommand: ${sub}`);
    return 1;
  }

  if (cmd === 'models') {
    const sub = positionals[1] ?? 'list';
    if (sub === 'list') {
      const models = await callControlSocket(socketPath, 'GET', '/v1/models');
      console.log(JSON.stringify(models, null, 2));
      return 0;
    }
    if (sub === 'add-key') {
      if (Object.hasOwn(flags, 'api-key')) {
        console.error('Refusing raw --api-key in CLI argv; use --api-key-env <ENV_VAR> or --api-key-stdin instead.');
        return 1;
      }
      const envName = flagString(flags, 'api-key-env');
      const useStdin = flagBool(flags, 'api-key-stdin');
      let apiKey = '';
      if (envName) {
        apiKey = process.env[envName]?.trim() ?? '';
      } else if (useStdin) {
        apiKey = await readStdinText();
      }
      if (!apiKey) {
        console.error('Provide API key securely via --api-key-env <ENV_VAR> or --api-key-stdin (never raw argv).');
        return 1;
      }
      const saved = await callControlSocket(socketPath, 'POST', '/v1/models/add-key', {
        presetId: flagString(flags, 'provider'),
        name: flagString(flags, 'name'),
        baseUrl: flagString(flags, 'base-url'),
        protocol: flagString(flags, 'protocol'),
        modelId: flagString(flags, 'model'),
        apiKey,
      });
      console.log(JSON.stringify(saved, null, 2));
      return 0;
    }
    console.error(`Unknown models subcommand: ${sub}`);
    return 1;
  }

  if (cmd === 'direct') {
    const sub = positionals[1];
    if (sub !== 'set') {
      console.error('Usage: tidehand-server direct set <wss://...> [--relay-mode ...] [--push-mode ...]');
      return 1;
    }
    const endpoints = positionals.slice(2).filter((s) => s.trim().length > 0);
    const registerSecretEnv = flagString(flags, 'relay-register-secret-env');
    const relayRegisterSecret = registerSecretEnv ? process.env[registerSecretEnv]?.trim() : undefined;
    const updated = await callControlSocket<HeadlessServerStatus>(socketPath, 'POST', '/v1/direct/configure', {
      ...(endpoints.length > 0 ? { customDirectEndpoints: endpoints, allowOverlayDirect: true } : {}),
      ...(flagString(flags, 'relay-mode') ? { relayMode: flagString(flags, 'relay-mode') } : {}),
      ...(flagString(flags, 'relay-url') ? { customRelayUrl: flagString(flags, 'relay-url') } : {}),
      ...(flagString(flags, 'relay-pin') ? { customRelaySpkiPin: flagString(flags, 'relay-pin') } : {}),
      ...(relayRegisterSecret ? { customRelayRegisterSecret: relayRegisterSecret } : {}),
      ...(flagString(flags, 'push-mode') ? { pushDeliveryMode: flagString(flags, 'push-mode') } : {}),
    });
    printStatus(updated);
    return 0;
  }

  console.error(`Unknown command: ${cmd}`);
  printHelp();
  return 1;
}

const isDirectEntry =
  typeof process.argv[1] === 'string' &&
  (process.argv[1].endsWith('/cli.ts') || process.argv[1].endsWith('/cli.cjs') || process.argv[1].endsWith('/cli.js'));

if (isDirectEntry) {
  runCli().then(
    (code) => {
      if (code !== 0) process.exit(code);
    },
    (err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    },
  );
}
