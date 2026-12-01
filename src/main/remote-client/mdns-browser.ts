import { spawn, type ChildProcess } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { createHash } from 'node:crypto';
import { decodeBase64Url, encodeBase64Url } from '@tidehand/remote-protocol';

export interface DiscoveredLanHost {
  instanceName: string;
  fingerprint: string;
  hostTarget: string;
  address: string;
  port: number;
  lanHint: string;
  lastSeenAt: number;
}

export interface MdnsBrowseEvent {
  action: 'add' | 'remove';
  instanceName: string;
  serviceType: string;
  domain: string;
}

export interface MdnsLookupResult {
  hostTarget: string;
  port: number;
  txt: Record<string, string>;
}

/**
 * Computes the 12-char base64url SHA-256 fingerprint matching `src/main/remote/identity.ts`
 * and the `hid=` TXT record advertised by `src/main/remote/lan-server.ts`.
 */
export function computeHostPubKeyFingerprint(hostPubKeyB64u: string): string | null {
  const bytes = decodeBase64Url(hostPubKeyB64u);
  if (!bytes || bytes.byteLength === 0) return null;
  const digest = createHash('sha256').update(bytes).digest();
  return encodeBase64Url(new Uint8Array(digest)).slice(0, 12);
}

/**
 * Parses a single output line from `dns-sd -B _tidehand._tcp local`.
 * Example:
 * `17:40:12.104  Add        2   4 local.               _tidehand._tcp.      th-aBcDeF123456`
 */
export function parseDnsSdBrowseLine(line: string): MdnsBrowseEvent | null {
  const match = /^\s*\S+\s+(Add|Rmv)\s+\d+\s+\d+\s+(\S+)\s+(\S+)\s+(.+?)\s*$/i.exec(line);
  if (!match) return null;
  const action = match[1].toLowerCase() === 'add' ? 'add' : 'remove';
  const domain = match[2].replace(/\.$/, '');
  const serviceType = match[3].replace(/\.$/, '');
  const instanceName = match[4].trim();
  if (!instanceName) return null;
  return { action, instanceName, serviceType, domain };
}

/**
 * Parses stdout from `dns-sd -L <instance> _tidehand._tcp local`.
 * Example lines:
 * `th-abcdef123456._tidehand._tcp.local. can be reached at MacBook-Pro.local.:54321 (interface 4)`
 * ` v=1 hid=abcdef123456 p=54321`
 */
export function parseDnsSdLookupOutput(output: string): MdnsLookupResult | null {
  let hostTarget = '';
  let port = 0;
  const txt: Record<string, string> = {};

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    const reach = /can be reached at\s+([^\s:]+):(\d+)/i.exec(line);
    if (reach) {
      hostTarget = reach[1].replace(/\.$/, '');
      port = Number.parseInt(reach[2], 10);
      continue;
    }
    if (line.includes('hid=') || line.includes('v=')) {
      for (const token of line.split(/\s+/)) {
        const eq = token.indexOf('=');
        if (eq > 0) {
          const key = token.slice(0, eq).trim();
          const val = token.slice(eq + 1).trim();
          if (key && val) txt[key] = val;
        }
      }
    }
  }

  if (!hostTarget || !Number.isInteger(port) || port <= 0 || port > 65535) return null;
  return { hostTarget, port, txt };
}

/**
 * Checks whether an IP or hostname belongs to loopback or a private RFC1918 / link-local LAN range.
 * Used to bypass HTTP/SOCKS system proxies for local LAN WebSockets.
 */
export function isPrivateOrLoopbackHost(hostname: string): boolean {
  const lower = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  if (!lower) return false;
  if (lower === 'localhost' || lower === '::1' || lower.endsWith('.local')) return true;
  const parts = lower.split('.').map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return lower.startsWith('fe80:') || lower.startsWith('fc') || lower.startsWith('fd');
  }
  const [a, b] = parts;
  if (a === 127) return true;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / Tailscale
  return false;
}

export interface MdnsLanBrowserOptions {
  enabled?: boolean;
  onDiscovered?: (host: DiscoveredLanHost) => void;
  onRemoved?: (instanceName: string) => void;
  now?: () => number;
}

export interface MdnsLanBrowser {
  start(): void;
  stop(): void;
  listDiscovered(): DiscoveredLanHost[];
  /** Injects a discovered LAN host directly (used in automated tests and manual hints). */
  reportDiscovered(host: DiscoveredLanHost): void;
}

/**
 * Lightweight zero-native-addon mDNS browser for `_tidehand._tcp` (M19 §4).
 * Uses macOS `dns-sd -B` / `dns-sd -L` (symmetric with `src/main/remote/lan-server.ts`)
 * to heal DHCP IP / random port changes after host restarts without leaking any plaintext identity.
 */
export function createMdnsLanBrowser(options: MdnsLanBrowserOptions = {}): MdnsLanBrowser {
  const now = options.now ?? Date.now;
  const discoveredByInstance = new Map<string, DiscoveredLanHost>();
  const pendingLookups = new Set<string>();
  let browseProc: ChildProcess | undefined;
  let stopped = false;

  function reportDiscovered(host: DiscoveredLanHost): void {
    discoveredByInstance.set(host.instanceName, host);
    options.onDiscovered?.(host);
  }

  async function resolveInstance(instanceName: string, domain: string): Promise<void> {
    if (stopped || pendingLookups.has(instanceName)) return;
    pendingLookups.add(instanceName);
    try {
      const output = await new Promise<string>((resolve) => {
        let buf = '';
        let finished = false;
        let child: ChildProcess | undefined;
        const done = () => {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          try {
            child?.kill();
          } catch {
            // ignore
          }
          resolve(buf);
        };
        const timer = setTimeout(done, 2_500);
        timer.unref?.();
        try {
          child = spawn('dns-sd', ['-L', instanceName, '_tidehand._tcp', domain || 'local'], {
            stdio: ['ignore', 'pipe', 'ignore'],
          });
          child.stdout?.setEncoding('utf8');
          child.stdout?.on('data', (chunk: string) => {
            buf += chunk;
            if (buf.includes('can be reached at') && buf.includes('hid=')) {
              done();
            }
          });
          child.on('error', done);
          child.on('exit', done);
        } catch {
          done();
        }
      });

      if (stopped) return;
      const parsed = parseDnsSdLookupOutput(output);
      if (!parsed) return;
      const fingerprint = parsed.txt.hid ?? instanceName.replace(/^th-/, '');
      if (!fingerprint) return;

      let address = parsed.hostTarget;
      try {
        const resolved = await lookup(parsed.hostTarget, { family: 4 });
        if (resolved?.address) address = resolved.address;
      } catch {
        // Keep mDNS `.local` target if IPv4 lookup fails.
      }
      const port = parsed.txt.p ? Number.parseInt(parsed.txt.p, 10) || parsed.port : parsed.port;
      reportDiscovered({
        instanceName,
        fingerprint,
        hostTarget: parsed.hostTarget,
        address,
        port,
        lanHint: `${address}:${port}`,
        lastSeenAt: now(),
      });
    } finally {
      pendingLookups.delete(instanceName);
    }
  }

  function start(): void {
    stopped = false;
    if (options.enabled === false) return;
    if (process.platform !== 'darwin' || browseProc) return;
    try {
      const child = spawn('dns-sd', ['-B', '_tidehand._tcp', 'local'], {
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      browseProc = child;
      let remainder = '';
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        remainder += chunk;
        const lines = remainder.split(/\r?\n/);
        remainder = lines.pop() ?? '';
        for (const line of lines) {
          const ev = parseDnsSdBrowseLine(line);
          if (!ev) continue;
          if (ev.action === 'add') {
            void resolveInstance(ev.instanceName, ev.domain);
          } else {
            discoveredByInstance.delete(ev.instanceName);
            options.onRemoved?.(ev.instanceName);
          }
        }
      });
      child.on('error', () => {
        if (browseProc === child) browseProc = undefined;
      });
      child.on('exit', () => {
        if (browseProc === child) browseProc = undefined;
      });
    } catch {
      browseProc = undefined;
    }
  }

  function stop(): void {
    stopped = true;
    if (browseProc) {
      try {
        browseProc.kill();
      } catch {
        // ignore
      }
      browseProc = undefined;
    }
    pendingLookups.clear();
  }

  function listDiscovered(): DiscoveredLanHost[] {
    return [...discoveredByInstance.values()].sort((a, b) => b.lastSeenAt - a.lastSeenAt);
  }

  return {
    start,
    stop,
    listDiscovered,
    reportDiscovered,
  };
}
