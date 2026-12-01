const { execFileSync } = require('node:child_process');
const { existsSync } = require('node:fs');
const { join } = require('node:path');

const LOCAL_CODESIGN_CERT_NAME = 'TideHand Local Code Signing';
const IDENTITY_LINE_RE = /^\s*\d+\)\s+([A-Fa-f0-9]{40})\s+"([^"]+)"\s*$/;
const TEAM_ID_SUFFIX_RE = /\(([A-Z0-9]{10})\)\s*$/;
const APPLE_TEAM_ID_RE = /^[A-Z0-9]{10}$/;
const DEFAULT_MAC_ENTITLEMENTS_PATH = join(__dirname, '..', 'build', 'entitlements.mac.plist');
const DEFAULT_MAC_INHERIT_ENTITLEMENTS_PATH = join(__dirname, '..', 'build', 'entitlements.mac.inherit.plist');

/**
 * Parses `security find-identity -v -p codesigning` stdout into structured
 * valid code-signing identities.
 */
function parseSecurityIdentities(stdout) {
  const entries = [];
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const match = IDENTITY_LINE_RE.exec(line);
    if (!match) continue;
    entries.push({ sha1: match[1].toUpperCase(), name: match[2] });
  }
  return entries;
}

/**
 * Extracts a 10-character Apple Team ID from a signing certificate common name
 * such as `"Developer ID Application: Example Co (A1B2C3D4E5)"`.
 */
function extractTeamIdFromIdentityName(name) {
  if (typeof name !== 'string') return undefined;
  const match = TEAM_ID_SUFFIX_RE.exec(name.trim());
  return match ? match[1] : undefined;
}

function resolveEffectiveAppleTeamId({ env = process.env, identityName } = {}) {
  for (const key of ['TIDEHAND_APPLE_TEAM_ID', 'APPLE_TEAM_ID', 'TIDEHAND_TEAM_ID']) {
    const raw = typeof env[key] === 'string' ? env[key].trim().toUpperCase() : '';
    if (APPLE_TEAM_ID_RE.test(raw)) return raw;
  }
  return extractTeamIdFromIdentityName(identityName);
}

function filterByTeamId(entries, teamId) {
  const cleanTeam = typeof teamId === 'string' ? teamId.trim().toUpperCase() : '';
  if (!cleanTeam) return entries;
  return entries.filter((item) => item.name.toUpperCase().includes(`(${cleanTeam})`));
}

/**
 * Selects the most stable macOS code-signing identity available so macOS
 * Keychain ACLs remain valid across rebuilds instead of prompting for a
 * password after every local package.
 */
function selectSigningIdentity({ platform = process.platform, env = process.env, identities = [] } = {}) {
  if (platform !== 'darwin') {
    return { identity: '-', source: 'non-darwin', hardenedRuntime: false, isAdHoc: true };
  }

  const explicit = typeof env.TIDEHAND_CODESIGN_IDENTITY === 'string'
    ? env.TIDEHAND_CODESIGN_IDENTITY.trim()
    : '';
  if (explicit) {
    if (explicit === '-') {
      return { identity: '-', source: 'env:adhoc', hardenedRuntime: false, isAdHoc: true };
    }
    const matched = identities.find((item) => item.sha1 === explicit.toUpperCase() || item.name === explicit);
    const label = matched ? matched.name : explicit;
    const isDeveloperId = label.startsWith('Developer ID Application:');
    const hardenedRuntime = env.TIDEHAND_HARDENED_RUNTIME === '1'
      ? true
      : env.TIDEHAND_HARDENED_RUNTIME === '0'
        ? false
        : isDeveloperId;
    return {
      identity: matched ? matched.sha1 : explicit,
      source: 'env',
      hardenedRuntime,
      isAdHoc: false,
      note: label,
      teamId: resolveEffectiveAppleTeamId({ env, identityName: label }),
    };
  }

  const teamId = resolveEffectiveAppleTeamId({ env });
  const developerIdCerts = filterByTeamId(
    identities.filter((item) => item.name.startsWith('Developer ID Application:')),
    teamId,
  );
  if (developerIdCerts.length === 1) {
    return {
      identity: developerIdCerts[0].sha1,
      source: 'keychain:developer-id',
      hardenedRuntime: true,
      isAdHoc: false,
      note: developerIdCerts[0].name,
      teamId: resolveEffectiveAppleTeamId({ env, identityName: developerIdCerts[0].name }),
    };
  }

  const appleDevCerts = filterByTeamId(
    identities.filter((item) => item.name.startsWith('Apple Development:')),
    teamId,
  );
  if (appleDevCerts.length === 1) {
    return {
      identity: appleDevCerts[0].sha1,
      source: 'keychain:apple-development',
      hardenedRuntime: false,
      isAdHoc: false,
      note: appleDevCerts[0].name,
      teamId: resolveEffectiveAppleTeamId({ env, identityName: appleDevCerts[0].name }),
    };
  }

  const localCerts = identities.filter((item) => item.name === LOCAL_CODESIGN_CERT_NAME);
  if (localCerts.length === 1) {
    return {
      identity: localCerts[0].sha1,
      source: 'keychain:local-cert',
      hardenedRuntime: false,
      isAdHoc: false,
      note: localCerts[0].name,
      teamId,
    };
  }

  const ambiguous = developerIdCerts.length > 1 || appleDevCerts.length > 1 || localCerts.length > 1;
  return {
    identity: '-',
    source: ambiguous ? 'fallback:ambiguous-identities' : 'fallback:adhoc',
    hardenedRuntime: false,
    isAdHoc: true,
    teamId,
    note: ambiguous
      ? 'Multiple signing certificates found; set TIDEHAND_CODESIGN_IDENTITY or TIDEHAND_APPLE_TEAM_ID to pin one.'
      : `No stable macOS code-signing certificate found; using ad-hoc signing. Install a "Developer ID Application" cert, create "${LOCAL_CODESIGN_CERT_NAME}", or set TIDEHAND_CODESIGN_IDENTITY.`,
  };
}

function queryKeychainIdentities() {
  if (process.platform !== 'darwin') return [];
  try {
    const stdout = execFileSync('/usr/bin/security', ['find-identity', '-v', '-p', 'codesigning'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5_000,
    });
    return parseSecurityIdentities(stdout);
  } catch {
    return [];
  }
}

function resolveMacNotarizeConfig(env = process.env) {
  const apiKey = typeof env.APPLE_API_KEY === 'string' ? env.APPLE_API_KEY.trim() : '';
  const apiKeyId = typeof env.APPLE_API_KEY_ID === 'string' ? env.APPLE_API_KEY_ID.trim() : '';
  const apiIssuer = typeof env.APPLE_API_ISSUER === 'string' ? env.APPLE_API_ISSUER.trim() : '';
  if (apiKey && apiKeyId && apiIssuer) {
    return {
      appleApiKey: apiKey,
      appleApiKeyId: apiKeyId,
      appleApiIssuer: apiIssuer,
    };
  }
  const appleId = typeof env.APPLE_ID === 'string' ? env.APPLE_ID.trim() : '';
  const appleIdPassword = typeof env.APPLE_APP_SPECIFIC_PASSWORD === 'string' ? env.APPLE_APP_SPECIFIC_PASSWORD.trim() : '';
  const teamId = resolveEffectiveAppleTeamId({ env });
  if (appleId && appleIdPassword && teamId) {
    return { appleId, appleIdPassword, teamId };
  }
  const keychainProfile = typeof env.APPLE_KEYCHAIN_PROFILE === 'string' ? env.APPLE_KEYCHAIN_PROFILE.trim() : '';
  if (keychainProfile) {
    const keychain = typeof env.APPLE_KEYCHAIN === 'string' ? env.APPLE_KEYCHAIN.trim() : '';
    return keychain ? { keychainProfile, keychain } : { keychainProfile };
  }
  return undefined;
}

/**
 * Resolves `electron-builder` macOS signing parameters safely across both local
 * Keychain builds and CI builds that inject certificates via `CSC_LINK` / `CSC_NAME`.
 *
 * Critical invariant: `electron-builder` treats `mac.identity = null` as "skip signing
 * completely", even when `CSC_LINK` is set. When `CSC_LINK` or `CSC_NAME` is present,
 * we leave `identity: undefined` and `hardenedRuntime: true` so electron-builder imports
 * the temporary keychain and auto-selects the `Developer ID Application` certificate.
 */
function resolveElectronBuilderMacSigning(options = {}) {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const requireSigned = env.TIDEHAND_REQUIRE_SIGNED === '1' || env.TIDEHAND_REQUIRE_SIGNED === 'true';

  if (platform !== 'darwin') {
    return {
      identity: null,
      hardenedRuntime: false,
      isAdHoc: true,
      source: 'non-darwin',
      teamId: resolveEffectiveAppleTeamId({ env }),
    };
  }

  const hasCscLink = typeof env.CSC_LINK === 'string' && env.CSC_LINK.trim().length > 0;
  const hasCscName = typeof env.CSC_NAME === 'string' && env.CSC_NAME.trim().length > 0;
  if (hasCscLink || hasCscName) {
    const hardenedRuntime = env.TIDEHAND_HARDENED_RUNTIME === '0' ? false : true;
    const teamId = resolveEffectiveAppleTeamId({ env, identityName: env.CSC_NAME });
    return {
      identity: undefined,
      hardenedRuntime,
      isAdHoc: false,
      source: hasCscLink ? 'env:csc-link' : 'env:csc-name',
      teamId,
    };
  }

  const identities = options.identities ?? queryKeychainIdentities();
  const selected = selectSigningIdentity({ platform, env, identities });
  if (selected.isAdHoc && requireSigned) {
    throw new Error(
      `[tidehand:codesign] Signed macOS build required (TIDEHAND_REQUIRE_SIGNED=1), but no valid signing certificate was found. ${selected.note ?? ''}`,
    );
  }

  return {
    identity: selected.isAdHoc ? null : selected.identity,
    hardenedRuntime: selected.hardenedRuntime,
    isAdHoc: selected.isAdHoc,
    source: selected.source,
    teamId: selected.teamId,
    note: selected.note,
  };
}

function resolveMacSigningConfig(options = {}) {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const identities = options.identities ?? (platform === 'darwin' ? queryKeychainIdentities() : []);
  const entitlementsPath = options.entitlementsPath ?? DEFAULT_MAC_ENTITLEMENTS_PATH;
  const selected = selectSigningIdentity({ platform, env, identities });
  if (platform === 'darwin' && !options.silent) {
    const summary = selected.isAdHoc
      ? `ad-hoc (${selected.source}): ${selected.note}`
      : `${selected.note ?? selected.identity} (${selected.source}, hardenedRuntime=${selected.hardenedRuntime})`;
    console.info(`[tidehand:codesign] ${summary}`);
  }
  const hasEntitlements = Boolean(entitlementsPath) && existsSync(entitlementsPath);
  return {
    identity: selected.identity,
    identityValidation: !selected.isAdHoc,
    preAutoEntitlements: false,
    teamId: selected.teamId,
    optionsForFile: () => ({
      entitlements: selected.hardenedRuntime && hasEntitlements ? entitlementsPath : undefined,
      hardenedRuntime: selected.hardenedRuntime,
    }),
  };
}

module.exports = {
  LOCAL_CODESIGN_CERT_NAME,
  DEFAULT_MAC_ENTITLEMENTS_PATH,
  DEFAULT_MAC_INHERIT_ENTITLEMENTS_PATH,
  parseSecurityIdentities,
  extractTeamIdFromIdentityName,
  resolveEffectiveAppleTeamId,
  selectSigningIdentity,
  resolveElectronBuilderMacSigning,
  resolveMacSigningConfig,
  resolveMacNotarizeConfig,
};
