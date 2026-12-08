import { Readable } from 'node:stream';

export interface ElectronClientRequestOptions {
  url: string;
  method?: string;
  redirect?: 'follow' | 'error' | 'manual';
  credentials?: 'include' | 'omit';
  useSessionCookies?: boolean;
}

export interface ElectronIncomingResponseLike {
  statusCode: number;
  statusMessage?: string;
  headers: Record<string, string | string[] | undefined>;
}

export interface ElectronClientRequestLike {
  setHeader(name: string, value: string): void;
  write(chunk: Buffer | string): void;
  end(): void;
  abort(): void;
  on(
    event: 'redirect',
    listener: (
      statusCode: number,
      method: string,
      redirectUrl: string,
      responseHeaders?: Record<string, string | string[] | undefined>,
    ) => void,
  ): unknown;
  on(event: 'response', listener: (response: ElectronIncomingResponseLike) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
}

export interface ElectronNetLike {
  fetch: (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => Promise<Response>;
  request: (options: ElectronClientRequestOptions) => ElectronClientRequestLike;
}

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

function toAbortError(signal?: AbortSignal | null): unknown {
  return signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError');
}

function appendRawHeaders(target: Headers, raw: Record<string, string | string[] | undefined> | undefined): void {
  if (!raw) return;
  for (const [name, values] of Object.entries(raw)) {
    for (const value of Array.isArray(values) ? values : [values]) {
      if (value !== undefined) target.append(name, value);
    }
  }
}

async function serializeRequestBody(body: BodyInit | null | undefined, headers: Headers): Promise<Buffer | undefined> {
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (body instanceof URLSearchParams) {
    if (!headers.has('content-type')) {
      headers.set('content-type', 'application/x-www-form-urlencoded;charset=UTF-8');
    }
    return Buffer.from(body.toString(), 'utf8');
  }
  if (ArrayBuffer.isView(body)) {
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  }
  if (body instanceof ArrayBuffer) {
    return Buffer.from(body);
  }
  const arrayBuffer = await new Response(body).arrayBuffer();
  return Buffer.from(arrayBuffer);
}

/**
 * Builds a `fetch`-compatible adapter backed by Electron's `net` module.
 *
 * Chromium's `net.fetch(..., { redirect: 'manual' })` rejects with
 * `Error: Redirect was cancelled` when a 3xx redirect is intercepted instead of
 * returning a `Response` carrying `status` and `Location`. For `redirect: 'manual'`
 * calls, this adapter executes via `net.request` so callers (OAuth allowlisted
 * redirects, MCP HTTP, registry downloads) receive a standard 3xx `Response` with
 * `Location` while keeping Electron's OS proxy, PAC, and CA trust store.
 */
export function createElectronRuntimeFetch(netLike: ElectronNetLike): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> => {
    const isRequestInput = typeof Request !== 'undefined' && input instanceof Request;
    const effectiveRedirect = init?.redirect ?? (isRequestInput ? input.redirect : undefined);
    if (effectiveRedirect !== 'manual') {
      return netLike.fetch(input, init);
    }

    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? (isRequestInput ? input.method : 'GET')).toUpperCase();
    const signal = init?.signal ?? (isRequestInput ? input.signal : undefined);
    const credentials = init?.credentials ?? (isRequestInput ? input.credentials : undefined);

    if (signal?.aborted) {
      throw toAbortError(signal);
    }

    const headers = new Headers(isRequestInput ? input.headers : undefined);
    if (init?.headers) {
      for (const [key, value] of new Headers(init.headers).entries()) {
        headers.set(key, value);
      }
    }

    let payload: Buffer | undefined;
    if (init?.body !== undefined) {
      payload = await serializeRequestBody(init.body, headers);
    } else if (isRequestInput && input.body !== null) {
      payload = Buffer.from(await input.arrayBuffer());
    }

    if (signal?.aborted) {
      throw toAbortError(signal);
    }

    return new Promise<Response>((resolve, reject) => {
      let settled = false;
      const includeCookies = credentials === 'include';
      const request = netLike.request({
        url,
        method,
        redirect: 'manual',
        credentials: includeCookies ? 'include' : 'omit',
        useSessionCookies: includeCookies,
      });

      const onAbort = () => {
        cleanup();
        request.abort();
        if (!settled) {
          settled = true;
          reject(toAbortError(signal));
        }
      };

      const cleanup = () => {
        signal?.removeEventListener('abort', onAbort);
      };

      signal?.addEventListener('abort', onAbort, { once: true });

      for (const [name, value] of headers.entries()) {
        request.setHeader(name, value);
      }

      request.on('redirect', (statusCode, _method, redirectUrl, responseHeaders) => {
        if (settled) return;
        settled = true;
        cleanup();
        const resHeaders = new Headers();
        appendRawHeaders(resHeaders, responseHeaders);
        if (redirectUrl) {
          resHeaders.set('location', redirectUrl);
        }
        resolve(new Response(null, { status: statusCode, headers: resHeaders }));
        request.abort();
      });

      request.on('error', (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      });

      request.on('response', (incoming) => {
        if (settled) return;
        settled = true;
        const resHeaders = new Headers();
        appendRawHeaders(resHeaders, incoming.headers);
        const readable = incoming as unknown as Readable;
        const nullBody = method === 'HEAD' || NULL_BODY_STATUSES.has(incoming.statusCode);
        if (nullBody) {
          cleanup();
          if (typeof readable.resume === 'function') {
            readable.resume();
          }
          resolve(
            new Response(null, {
              status: incoming.statusCode,
              statusText: incoming.statusMessage ?? '',
              headers: resHeaders,
            }),
          );
          return;
        }
        readable.once('end', cleanup);
        readable.once('close', cleanup);
        const body = Readable.toWeb(readable, {
          strategy: { highWaterMark: 256 * 1024, size: (chunk: Uint8Array) => chunk.byteLength },
        }) as ReadableStream<Uint8Array>;
        resolve(
          new Response(body, {
            status: incoming.statusCode,
            statusText: incoming.statusMessage ?? '',
            headers: resHeaders,
          }),
        );
      });

      if (payload && payload.byteLength > 0) {
        request.write(payload);
      }
      request.end();
    });
  }) as unknown as typeof fetch;
}
