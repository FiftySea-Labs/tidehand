import { net } from 'electron';
import { Readable } from 'node:stream';
import type { RuntimeFetch } from './download';

// Electron fetch rejects when a redirect is intercepted. Using ClientRequest lets
// the downloader inspect each Location before sending a new credential-free request.
export const fetchRuntimeAsset: RuntimeFetch = (url, init) =>
  new Promise((resolve, reject) => {
    const signal = init.signal;
    if (signal?.aborted) return reject(signal.reason);
    const request = net.request({ url, redirect: 'manual', credentials: 'omit', useSessionCookies: false });
    const abort = () => {
      request.abort();
      reject(signal?.reason);
    };
    const cleanup = () => signal?.removeEventListener('abort', abort);
    signal?.addEventListener('abort', abort, { once: true });
    request.on('redirect', (statusCode, _method, location) => {
      cleanup();
      resolve(new Response(null, { status: statusCode, headers: { location } }));
      request.abort();
    });
    request.on('error', (error) => {
      cleanup();
      reject(error);
    });
    request.on('response', (incoming) => {
      const headers = new Headers();
      for (const [name, values] of Object.entries(incoming.headers)) {
        for (const value of Array.isArray(values) ? values : [values]) {
          if (value !== undefined) headers.append(name, value);
        }
      }
      const readable = incoming as unknown as Readable;
      readable.once('end', cleanup);
      readable.once('close', cleanup);
      const body = [204, 205, 304].includes(incoming.statusCode)
        ? null
        : (Readable.toWeb(readable, {
            strategy: { highWaterMark: 256 * 1024, size: (chunk: Uint8Array) => chunk.byteLength },
          }) as ReadableStream<Uint8Array>);
      if (!body) readable.resume();
      resolve(new Response(body, { status: incoming.statusCode, headers }));
    });
    request.end();
  });
