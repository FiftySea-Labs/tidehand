/**
 * Shared protocol and application minimum-version compatibility helpers
 * used during encrypted `session.hello` <-> `session.ready` negotiation.
 */

export const MIN_SUPPORTED_MOBILE_VERSION = '0.1.0';
export const MIN_SUPPORTED_HOST_VERSION = '0.1.0';

/** Semver comparison (`>0` if a > b, `<0` if a < b, `0` if equal). */
export function compareRemoteVersion(a: string, b: string): number {
  const parse = (raw: string) => {
    const clean = raw.trim().replace(/^v/i, '').split('+', 1)[0] ?? '';
    const [mainPart, prePart] = clean.split('-', 2);
    const nums = mainPart.split('.').map((p) => {
      const n = Number.parseInt(p, 10);
      return Number.isFinite(n) ? n : 0;
    });
    return { major: nums[0] ?? 0, minor: nums[1] ?? 0, patch: nums[2] ?? 0, pre: prePart ?? '' };
  };
  const left = parse(a);
  const right = parse(b);
  if (left.major !== right.major) return left.major - right.major;
  if (left.minor !== right.minor) return left.minor - right.minor;
  if (left.patch !== right.patch) return left.patch - right.patch;
  if (!left.pre && right.pre) return 1;
  if (left.pre && !right.pre) return -1;
  return left.pre.localeCompare(right.pre);
}

export type HandshakeCompatibilityResult =
  | { compatible: true }
  | {
      compatible: false;
      code: 'PROTOCOL_VERSION_MISMATCH' | 'CLIENT_UPGRADE_REQUIRED' | 'HOST_UPGRADE_REQUIRED';
      direction: 'upgrade_mobile' | 'upgrade_desktop';
      requiredVersion: string;
    };

export function evaluateHandshakeCompatibility(input: {
  hostProtocolVersion: number;
  clientProtocolVersion: number;
  hostVersion: string;
  clientVersion: string;
  minClientVersion?: string;
  minHostVersion?: string;
}): HandshakeCompatibilityResult {
  if (input.clientProtocolVersion !== input.hostProtocolVersion) {
    const direction =
      input.clientProtocolVersion < input.hostProtocolVersion ? 'upgrade_mobile' : 'upgrade_desktop';
    return {
      compatible: false,
      code: 'PROTOCOL_VERSION_MISMATCH',
      direction,
      requiredVersion:
        direction === 'upgrade_mobile'
          ? input.minClientVersion ?? MIN_SUPPORTED_MOBILE_VERSION
          : input.minHostVersion ?? MIN_SUPPORTED_HOST_VERSION,
    };
  }

  const minClient = input.minClientVersion ?? MIN_SUPPORTED_MOBILE_VERSION;
  if (compareRemoteVersion(input.clientVersion, minClient) < 0) {
    return {
      compatible: false,
      code: 'CLIENT_UPGRADE_REQUIRED',
      direction: 'upgrade_mobile',
      requiredVersion: minClient,
    };
  }

  const minHost = input.minHostVersion ?? MIN_SUPPORTED_HOST_VERSION;
  if (compareRemoteVersion(input.hostVersion, minHost) < 0) {
    return {
      compatible: false,
      code: 'HOST_UPGRADE_REQUIRED',
      direction: 'upgrade_desktop',
      requiredVersion: minHost,
    };
  }

  return { compatible: true };
}
