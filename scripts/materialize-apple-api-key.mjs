import { appendFileSync, chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const PEM_PRIVATE_KEY_RE = /-----BEGIN (?:EC )?PRIVATE KEY-----[\s\S]+-----END (?:EC )?PRIVATE KEY-----/;
const BASE64_BODY_RE = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * Decodes an App Store Connect API `.p8` private key secret provided as either
 * raw PEM text or single/multi-line Base64, validating PEM framing without
 * leaking secret material in error messages.
 */
export function decodeAppleApiKeyPem(rawSecret) {
  if (typeof rawSecret !== 'string') {
    throw new Error('APPLE_API_KEY secret is empty or not a string.');
  }
  const normalizedRaw = rawSecret.replace(/\r\n/g, '\n').trim();
  if (!normalizedRaw) {
    throw new Error('APPLE_API_KEY secret is empty.');
  }

  if (PEM_PRIVATE_KEY_RE.test(normalizedRaw)) {
    return `${normalizedRaw}\n`;
  }

  const compact = normalizedRaw.replace(/\s+/g, '');
  if (compact.length % 4 !== 0 || !BASE64_BODY_RE.test(compact)) {
    throw new Error('APPLE_API_KEY secret is neither a valid PEM private key nor valid Base64-encoded PEM.');
  }

  const decoded = Buffer.from(compact, 'base64').toString('utf8').replace(/\r\n/g, '\n').trim();
  if (!PEM_PRIVATE_KEY_RE.test(decoded)) {
    throw new Error('Decoded APPLE_API_KEY Base64 payload does not contain a valid PEM private key.');
  }
  return `${decoded}\n`;
}

/**
 * Materializes the App Store Connect `.p8` API key from CI secrets to a private
 * (`0600`) file path expected by `electron-builder` and `xcrun notarytool`, and
 * optionally exports `APPLE_API_KEY_PATH` to `GITHUB_ENV`.
 */
export function materializeAppleApiKey({ outPath, githubEnvPath, env = process.env } = {}) {
  const hasCscLink = typeof env.MAC_CSC_LINK === 'string' && env.MAC_CSC_LINK.trim().length > 0;
  if (!hasCscLink) {
    return { materialized: false, reason: 'missing-mac-csc-link' };
  }

  const keyContent = typeof env.APPLE_API_KEY_CONTENT === 'string' ? env.APPLE_API_KEY_CONTENT.trim() : '';
  const keyId = typeof env.APPLE_API_KEY_ID === 'string' ? env.APPLE_API_KEY_ID.trim() : '';
  const issuer = typeof env.APPLE_API_ISSUER === 'string' ? env.APPLE_API_ISSUER.trim() : '';

  if (!keyContent && !keyId && !issuer) {
    return { materialized: false, reason: 'notarization-secrets-unset' };
  }

  const missing = [];
  if (!keyContent) missing.push('APPLE_API_KEY');
  if (!keyId) missing.push('APPLE_API_KEY_ID');
  if (!issuer) missing.push('APPLE_API_ISSUER');
  if (missing.length > 0) {
    throw new Error(`Incomplete Apple notarization secrets configured; missing: ${missing.join(', ')}.`);
  }

  if (!outPath) {
    throw new Error('Output path (--out) is required to materialize the Apple API key.');
  }

  const pem = decodeAppleApiKeyPem(keyContent);
  const resolvedOut = resolve(outPath);
  mkdirSync(dirname(resolvedOut), { recursive: true });
  writeFileSync(resolvedOut, pem, { encoding: 'utf8', mode: 0o600 });
  chmodSync(resolvedOut, 0o600);

  if (githubEnvPath) {
    appendFileSync(githubEnvPath, `APPLE_API_KEY_PATH=${resolvedOut}\n`, 'utf8');
  }

  return { materialized: true, path: resolvedOut };
}

function main() {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf('--out');
  const envIdx = args.indexOf('--github-env');
  const outPath = outIdx !== -1 ? args[outIdx + 1] : undefined;
  const githubEnvPath = envIdx !== -1 ? args[envIdx + 1] : process.env.GITHUB_ENV;

  const result = materializeAppleApiKey({ outPath, githubEnvPath, env: process.env });
  if (result.materialized) {
    console.info(`[tidehand:notarize-key] Materialized Apple API key file at ${result.path}`);
  } else {
    console.info(`[tidehand:notarize-key] Skipping Apple API key materialization (${result.reason}).`);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    main();
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  }
}
