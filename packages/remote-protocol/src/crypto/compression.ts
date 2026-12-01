import { deflateSync, Inflate } from 'fflate';
import type { RemoteCompressionProvider } from './types';

export { COMPRESSION_MAX_RATIO, COMPRESSION_MIN_BYTES, MAX_DECOMPRESSED_BYTES } from './types';

const INFLATE_INPUT_SLICE_BYTES = 1_024;

/**
 * Pure JavaScript RFC 1951 raw DEFLATE provider backed by `fflate`.
 * Safe for React Native (Hermes), Electron renderer, Cloudflare Workers, and Node.js.
 */
export const portableCompressionProvider: RemoteCompressionProvider = {
  deflateRaw(data: Uint8Array): Uint8Array {
    return deflateSync(data, { level: 6 });
  },

  inflateRaw(data: Uint8Array, maxBytes: number): Uint8Array {
    const limit = Math.max(0, maxBytes);
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;

    const inflator = new Inflate((chunk) => {
      totalBytes += chunk.byteLength;
      if (totalBytes > limit) {
        throw new RangeError(`Decompressed payload exceeded ${limit} bytes`);
      }
      chunks.push(chunk);
    });

    if (data.byteLength === 0) {
      inflator.push(data, true);
    } else {
      for (let offset = 0; offset < data.byteLength; offset += INFLATE_INPUT_SLICE_BYTES) {
        const end = Math.min(offset + INFLATE_INPUT_SLICE_BYTES, data.byteLength);
        const isFinal = end === data.byteLength;
        inflator.push(data.subarray(offset, end), isFinal);
      }
    }

    if (chunks.length === 0) return new Uint8Array(0);
    if (chunks.length === 1) return chunks[0]!;

    const out = new Uint8Array(totalBytes);
    let pos = 0;
    for (const chunk of chunks) {
      out.set(chunk, pos);
      pos += chunk.byteLength;
    }
    return out;
  },
};
