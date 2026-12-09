import net from 'node:net';
import tls from 'node:tls';
import type { buildConnector } from 'undici';

export interface Socks5ConnectOptions {
  proxyHost: string;
  proxyPort: number;
  targetHost: string;
  targetPort: number;
  username?: string;
  password?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

const DEFAULT_SOCKS5_TIMEOUT_MS = 10_000;
const SOCKS5_VERSION = 0x05;
const SOCKS5_AUTH_NONE = 0x00;
const SOCKS5_AUTH_USERPASS = 0x02;
const SOCKS5_AUTH_NO_ACCEPTABLE = 0xff;
const SOCKS5_CMD_CONNECT = 0x01;
const SOCKS5_ATYP_IPV4 = 0x01;
const SOCKS5_ATYP_DOMAIN = 0x03;
const SOCKS5_ATYP_IPV6 = 0x04;

const SOCKS5_REPLY_MESSAGES: Readonly<Record<number, string>> = {
  1: 'general SOCKS server failure',
  2: 'connection not allowed by ruleset',
  3: 'network unreachable',
  4: 'host unreachable',
  5: 'connection refused',
  6: 'TTL expired',
  7: 'command not supported',
  8: 'address type not supported',
};

function stripIpv6Brackets(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

function encodeIpv4(host: string): Buffer {
  const parts = host.split('.').map((part) => Number(part));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    throw new Error(`Invalid IPv4 address for SOCKS5 target: ${host}`);
  }
  return Buffer.from(parts);
}

function encodeIpv6(host: string): Buffer {
  const clean = stripIpv6Brackets(host).split('%')[0] ?? '';
  let normalized = clean;
  // Convert IPv4-mapped / IPv4-compatible trailing dotted-quad (e.g. `::ffff:192.0.2.1`) into two 16-bit hex groups.
  const lastColon = clean.lastIndexOf(':');
  if (lastColon !== -1 && clean.slice(lastColon + 1).includes('.')) {
    const ipv4Buf = encodeIpv4(clean.slice(lastColon + 1));
    const hi = ipv4Buf.readUInt16BE(0).toString(16);
    const lo = ipv4Buf.readUInt16BE(2).toString(16);
    normalized = `${clean.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = normalized.split('::');
  if (halves.length > 2) throw new Error(`Invalid IPv6 address for SOCKS5 target: ${host}`);
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (missing < 0 || (halves.length === 1 && missing !== 0)) {
    throw new Error(`Invalid IPv6 address for SOCKS5 target: ${host}`);
  }
  const groups = [...left, ...Array<string>(missing).fill('0'), ...right];
  const out = Buffer.alloc(16);
  for (let i = 0; i < 8; i += 1) {
    const group = groups[i]!;
    if (!/^[0-9a-f]{1,4}$/iu.test(group)) {
      throw new Error(`Invalid IPv6 group for SOCKS5 target: ${host}`);
    }
    out.writeUInt16BE(Number.parseInt(group, 16), i * 2);
  }
  return out;
}

function encodeTargetAddress(targetHost: string, targetPort: number): Buffer {
  const cleanHost = stripIpv6Brackets(targetHost);
  const ipVersion = net.isIP(cleanHost);
  let addrPart: Buffer;
  if (ipVersion === 4) {
    addrPart = Buffer.concat([Buffer.from([SOCKS5_ATYP_IPV4]), encodeIpv4(cleanHost)]);
  } else if (ipVersion === 6) {
    addrPart = Buffer.concat([Buffer.from([SOCKS5_ATYP_IPV6]), encodeIpv6(cleanHost)]);
  } else {
    const domainBytes = Buffer.from(cleanHost, 'utf8');
    if (domainBytes.length === 0 || domainBytes.length > 255) {
      throw new Error(`Invalid SOCKS5 domain hostname length: ${cleanHost.length}`);
    }
    addrPart = Buffer.concat([Buffer.from([SOCKS5_ATYP_DOMAIN, domainBytes.length]), domainBytes]);
  }
  const portBuf = Buffer.alloc(2);
  portBuf.writeUInt16BE(targetPort, 0);
  return Buffer.concat([Buffer.from([SOCKS5_VERSION, SOCKS5_CMD_CONNECT, 0x00]), addrPart, portBuf]);
}

function readExactBytes(socket: net.Socket, count: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let received = 0;

    const cleanup = () => {
      socket.off('readable', onReadable);
      socket.off('error', onError);
      socket.off('close', onClose);
      socket.off('end', onEnd);
    };

    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };

    const onEnd = () => {
      cleanup();
      reject(new Error('SOCKS5 proxy closed connection during handshake'));
    };

    const onClose = () => {
      cleanup();
      reject(new Error('SOCKS5 proxy socket closed during handshake'));
    };

    const onReadable = () => {
      while (received < count) {
        const needed = count - received;
        const chunk = socket.read(needed) as Buffer | null;
        if (!chunk) return;
        chunks.push(chunk);
        received += chunk.length;
      }
      cleanup();
      resolve(chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, count));
    };

    socket.on('readable', onReadable);
    socket.once('error', onError);
    socket.once('close', onClose);
    socket.once('end', onEnd);
    onReadable();
  });
}

/**
 * Establishes a tunneled TCP connection through a SOCKS5 proxy (RFC 1928 / RFC 1929).
 */
export async function socks5Connect(options: Socks5ConnectOptions): Promise<net.Socket> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_SOCKS5_TIMEOUT_MS;
  if (options.signal?.aborted) {
    throw options.signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
  }

  const socket = net.connect({
    host: stripIpv6Brackets(options.proxyHost),
    port: options.proxyPort,
    autoSelectFamily: true,
    autoSelectFamilyAttemptTimeout: Math.min(2_500, timeoutMs),
  });

  let timer: ReturnType<typeof setTimeout> | undefined;
  const onAbort = () => {
    socket.destroy(
      options.signal?.reason instanceof Error
        ? options.signal.reason
        : new DOMException('The operation was aborted.', 'AbortError'),
    );
  };
  options.signal?.addEventListener('abort', onAbort, { once: true });

  const clearHandshakeGuards = () => {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    options.signal?.removeEventListener('abort', onAbort);
  };

  try {
    await new Promise<void>((resolve, reject) => {
      timer = setTimeout(() => {
        const timeoutErr = Object.assign(new Error(`SOCKS5 proxy connect timed out after ${timeoutMs}ms`), {
          code: 'ETIMEDOUT',
        });
        socket.destroy(timeoutErr);
        reject(timeoutErr);
      }, timeoutMs);
      timer.unref?.();

      const onConnect = () => {
        socket.off('error', onError);
        resolve();
      };
      const onError = (err: Error) => {
        socket.off('connect', onConnect);
        reject(err);
      };
      socket.once('connect', onConnect);
      socket.once('error', onError);
    });

    const hasCredentials = Boolean(options.username || options.password);
    const methods = hasCredentials ? [SOCKS5_AUTH_NONE, SOCKS5_AUTH_USERPASS] : [SOCKS5_AUTH_NONE];
    socket.write(Buffer.from([SOCKS5_VERSION, methods.length, ...methods]));

    const methodSelection = await readExactBytes(socket, 2);
    if (methodSelection[0] !== SOCKS5_VERSION) {
      throw new Error(`Unexpected SOCKS version in greeting: ${methodSelection[0]}`);
    }
    const chosenMethod = methodSelection[1]!;
    if (chosenMethod === SOCKS5_AUTH_NO_ACCEPTABLE) {
      throw new Error('SOCKS5 proxy rejected offered authentication methods');
    }
    if (chosenMethod === SOCKS5_AUTH_USERPASS) {
      if (!hasCredentials) {
        throw new Error('SOCKS5 proxy requested username/password authentication without credentials');
      }
      const userBuf = Buffer.from(options.username ?? '', 'utf8');
      const passBuf = Buffer.from(options.password ?? '', 'utf8');
      if (userBuf.length > 255 || passBuf.length > 255) {
        throw new Error('SOCKS5 credentials exceed 255-byte protocol limit');
      }
      socket.write(
        Buffer.concat([Buffer.from([0x01, userBuf.length]), userBuf, Buffer.from([passBuf.length]), passBuf]),
      );
      const authReply = await readExactBytes(socket, 2);
      if (authReply[1] !== 0x00) {
        throw new Error('SOCKS5 username/password authentication failed');
      }
    } else if (chosenMethod !== SOCKS5_AUTH_NONE) {
      throw new Error(`Unsupported SOCKS5 authentication method: ${chosenMethod}`);
    }

    socket.write(encodeTargetAddress(options.targetHost, options.targetPort));

    const header = await readExactBytes(socket, 4);
    if (header[0] !== SOCKS5_VERSION) {
      throw new Error(`Unexpected SOCKS version in reply: ${header[0]}`);
    }
    const replyCode = header[1]!;
    if (replyCode !== 0x00) {
      const desc = SOCKS5_REPLY_MESSAGES[replyCode] ?? `code 0x${replyCode.toString(16)}`;
      throw new Error(`SOCKS5 CONNECT rejected: ${desc}`);
    }

    const atyp = header[3]!;
    if (atyp === SOCKS5_ATYP_IPV4) {
      await readExactBytes(socket, 4 + 2);
    } else if (atyp === SOCKS5_ATYP_IPV6) {
      await readExactBytes(socket, 16 + 2);
    } else if (atyp === SOCKS5_ATYP_DOMAIN) {
      const lenBuf = await readExactBytes(socket, 1);
      await readExactBytes(socket, lenBuf[0]! + 2);
    } else {
      throw new Error(`Unexpected SOCKS5 bind address type: ${atyp}`);
    }

    clearHandshakeGuards();
    return socket;
  } catch (err) {
    clearHandshakeGuards();
    socket.destroy();
    throw err;
  }
}

export interface Socks5ProxyConfig {
  host: string;
  port: number;
  username?: string;
  password?: string;
}

/**
 * Builds an undici-compatible connector callback that tunnels TCP/TLS sockets
 * through a SOCKS5 proxy while preserving Node's configured TLS trust store.
 */
export function createSocks5UndiciConnector(proxy: Socks5ProxyConfig): buildConnector.connector {
  return (options, callback) => {
    const isTls = options.protocol === 'https:';
    const targetPort =
      typeof options.port === 'number'
        ? options.port
        : typeof options.port === 'string' && options.port.length > 0
          ? Number(options.port)
          : isTls
            ? 443
            : 80;
    const cleanTargetHost = stripIpv6Brackets(options.hostname);

    socks5Connect({
      proxyHost: proxy.host,
      proxyPort: proxy.port,
      targetHost: cleanTargetHost,
      targetPort,
      username: proxy.username,
      password: proxy.password,
    })
      .then((rawSocket) => {
        if (!isTls) {
          callback(null, rawSocket);
          return;
        }
        const servername = options.servername ?? (net.isIP(cleanTargetHost) ? undefined : cleanTargetHost);
        const tlsSocket = tls.connect({
          socket: rawSocket,
          ...(servername ? { servername } : {}),
          ALPNProtocols: ['http/1.1'],
        });
        let settled = false;
        let tlsTimer: ReturnType<typeof setTimeout> | undefined;
        const finish = (err: Error | null) => {
          if (settled) return;
          settled = true;
          if (tlsTimer) {
            clearTimeout(tlsTimer);
            tlsTimer = undefined;
          }
          tlsSocket.off('secureConnect', onSecureConnect);
          tlsSocket.off('error', onTlsError);
          tlsSocket.off('close', onTlsClose);
          if (err) {
            tlsSocket.destroy();
            callback(err, null);
          } else {
            callback(null, tlsSocket);
          }
        };
        const onSecureConnect = () => finish(null);
        const onTlsError = (err: Error) => finish(err);
        const onTlsClose = () => finish(new Error('SOCKS5 TLS socket closed during handshake'));
        tlsTimer = setTimeout(() => {
          finish(
            Object.assign(new Error(`SOCKS5 TLS handshake timed out after ${DEFAULT_SOCKS5_TIMEOUT_MS}ms`), {
              code: 'ETIMEDOUT',
            }),
          );
        }, DEFAULT_SOCKS5_TIMEOUT_MS);
        tlsTimer.unref?.();
        tlsSocket.once('secureConnect', onSecureConnect);
        tlsSocket.once('error', onTlsError);
        tlsSocket.once('close', onTlsClose);
      })
      .catch((err) => {
        callback(err instanceof Error ? err : new Error(String(err)), null);
      });
  };
}
