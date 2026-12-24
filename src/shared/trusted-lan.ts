import type { Item } from './host-primitives';

export type TrustedLanScheme = 'http' | 'https';

/**
 * Owner-declared local-network endpoint allowlist record for controlled `http_request` access
 * to trusted LAN devices (e.g. 3D printers running Moonraker/OctoPrint, Home Assistant, NAS,
 * or lab bench instruments) without elevating the entire BOT to Full Access.
 */
export interface TrustedLanEndpoint extends Item {
  id: string;
  label: string;
  scheme: TrustedLanScheme;
  /** Exact IPv4/IPv6 literal or local hostname (e.g. `192.168.1.50` or `octopi.local`). Wildcards/CIDRs forbidden. */
  host: string;
  /** Explicit port (1..65535). */
  port: number;
  /** Optional allowed URL path prefixes (e.g. `["/printer/", "/api/"]`). Empty/omitted allows all paths on this host:port. */
  allowedPathPrefixes?: string[];
  /** Optional executor IDs permitted to use this endpoint. Empty/omitted permits all owner 1:1 BOT/Flow runs. */
  allowedExecutorIds?: string[];
  /** Whether Vault header injection is allowed over this endpoint (explicit opt-in required for plain HTTP). */
  allowVaultHeaders: boolean;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface TrustedLanEndpointInput {
  id?: string;
  label: string;
  scheme: TrustedLanScheme;
  host: string;
  port: number;
  allowedPathPrefixes?: string[];
  allowedExecutorIds?: string[];
  allowVaultHeaders?: boolean;
  enabled?: boolean;
}
