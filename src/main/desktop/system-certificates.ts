/**
 * Trusts OS-installed root CA certificates inside the Electron main Node runtime
 * so corporate HTTPS proxies and enterprise MITM CAs work without manual overrides.
 * Uses Node 24 `node:tls` system CA certificate integration.
 */

import * as tls from 'node:tls';

export interface TrustSystemCertificatesResult {
  applied: boolean;
  addedCount: number;
  reason?: string;
}

type TlsWithSystemCa = typeof tls & {
  getCACertificates?: (type?: 'default' | 'system' | 'bundled' | 'extra') => string[];
  setDefaultCACertificates?: (certs: readonly string[]) => void;
};

/**
 * Merges OS system root certificates into Node's default TLS CA store.
 * Safe no-op on runtimes where the Node 24 CA API is unavailable or returns empty.
 */
export function trustSystemCertificates(
  tlsModule: TlsWithSystemCa = tls as TlsWithSystemCa,
): TrustSystemCertificatesResult {
  if (typeof tlsModule.getCACertificates !== 'function' || typeof tlsModule.setDefaultCACertificates !== 'function') {
    return { applied: false, addedCount: 0, reason: 'api_unavailable' };
  }
  try {
    const systemCerts = tlsModule.getCACertificates('system');
    if (!Array.isArray(systemCerts) || systemCerts.length === 0) {
      return { applied: false, addedCount: 0, reason: 'no_system_certs' };
    }
    const defaultCerts = tlsModule.getCACertificates('default');
    const existing = new Set(defaultCerts);
    const merged = [...defaultCerts];
    let addedCount = 0;
    for (const cert of systemCerts) {
      if (typeof cert === 'string' && cert.length > 0 && !existing.has(cert)) {
        existing.add(cert);
        merged.push(cert);
        addedCount += 1;
      }
    }
    if (addedCount === 0) {
      return { applied: false, addedCount: 0, reason: 'already_trusted' };
    }
    tlsModule.setDefaultCACertificates(merged);
    return { applied: true, addedCount };
  } catch (error) {
    return {
      applied: false,
      addedCount: 0,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}
