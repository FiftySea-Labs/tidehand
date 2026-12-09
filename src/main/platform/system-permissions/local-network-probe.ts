import { execFile } from 'node:child_process';
import net from 'node:net';
import os from 'node:os';
import type { SystemPermissionStatus } from '../../../shared/system-permissions';

export type LocalNetworkProbeOutcome = 'connected' | 'refused' | 'timeout' | 'hostUnreachable' | 'other';

export interface LocalNetworkProbeDeps {
  platform?: NodeJS.Platform;
  lanGateway?: () => Promise<string | null>;
  connect?: (host: string, port: number, timeoutMs: number) => Promise<LocalNetworkProbeOutcome>;
  now?: () => number;
}

const TUNNEL_INTERFACE_RE = /^(utun|ipsec|ppp|tun|tap|gif|stf)\d*$/;
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const PROBE_PORT = 53;
const PROBE_TIMEOUT_MS = 1_200;
const CACHE_TTL_MS = 15_000;

export function parseMacRouteGateway(output: string): { gateway: string; iface: string } | null {
  const gateway = /^\s*gateway:\s*(\S+)\s*$/m.exec(output)?.[1];
  const iface = /^\s*interface:\s*(\S+)\s*$/m.exec(output)?.[1];
  if (!gateway || !iface || !IPV4_RE.test(gateway)) return null;
  return { gateway, iface };
}

function runMacRoute(args: string[]): Promise<string> {
  return new Promise((resolve) => {
    execFile('/sbin/route', ['-n', 'get', ...args, 'default'], { timeout: 1_000 }, (error, stdout) => {
      resolve(error ? '' : String(stdout));
    });
  });
}

export async function readMacLanGateway(
  routeFn: (args: string[]) => Promise<string> = runMacRoute,
  interfacesFn: () => NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces,
): Promise<string | null> {
  const primary = parseMacRouteGateway(await routeFn([]));
  if (primary && !TUNNEL_INTERFACE_RE.test(primary.iface)) {
    return primary.gateway;
  }
  const physical = Object.entries(interfacesFn())
    .filter(
      ([name, entries]) =>
        !TUNNEL_INTERFACE_RE.test(name) && (entries ?? []).some((entry) => entry.family === 'IPv4' && !entry.internal),
    )
    .map(([name]) => name);
  for (const name of physical) {
    const scoped = parseMacRouteGateway(await routeFn(['-ifscope', name]));
    if (scoped && scoped.iface === name) return scoped.gateway;
  }
  return null;
}

export function tcpConnectProbe(host: string, port: number, timeoutMs: number): Promise<LocalNetworkProbeOutcome> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    let settled = false;
    const finish = (outcome: LocalNetworkProbeOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(outcome);
    };
    const timer = setTimeout(() => finish('timeout'), timeoutMs);
    timer.unref?.();
    socket.once('connect', () => finish('connected'));
    socket.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'EHOSTUNREACH') finish('hostUnreachable');
      else if (error.code === 'ECONNREFUSED' || error.code === 'ECONNRESET') finish('refused');
      else if (error.code === 'ETIMEDOUT' || error.code === 'EHOSTDOWN') finish('timeout');
      else finish('other');
    });
  });
}

export function classifyLocalNetworkOutcome(outcome: LocalNetworkProbeOutcome | null): SystemPermissionStatus {
  if (outcome === 'hostUnreachable') return 'denied';
  if (outcome === 'connected' || outcome === 'refused' || outcome === 'timeout') return 'granted';
  return 'not-determined';
}

export function createLocalNetworkProbe(deps: LocalNetworkProbeDeps = {}) {
  const platform = deps.platform ?? process.platform;
  const lanGateway = deps.lanGateway ?? (() => readMacLanGateway());
  const connect = deps.connect ?? tcpConnectProbe;
  const now = deps.now ?? Date.now;

  let cached: { status: SystemPermissionStatus; at: number } | null = null;
  let inFlight: Promise<SystemPermissionStatus> | null = null;

  return {
    async probe(options?: { fresh?: boolean }): Promise<SystemPermissionStatus> {
      if (platform !== 'darwin') return 'unsupported';
      if (!options?.fresh && cached && now() - cached.at < CACHE_TTL_MS) {
        return cached.status;
      }
      if (inFlight) return inFlight;
      inFlight = (async () => {
        try {
          const gateway = await lanGateway();
          if (!gateway) return 'not-determined';
          const outcome = await connect(gateway, PROBE_PORT, PROBE_TIMEOUT_MS);
          const status = classifyLocalNetworkOutcome(outcome);
          cached = { status, at: now() };
          return status;
        } catch {
          return 'not-determined';
        } finally {
          inFlight = null;
        }
      })();
      return inFlight;
    },
  };
}
