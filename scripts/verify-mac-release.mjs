import { execFile } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const EXPECTED_MAC_APP_ID = 'com.fiftysea.tidehand.desktop';

/**
 * Parses `codesign -dv --verbose=4 <target>` stderr/stdout output into
 * structured signature metadata.
 */
export function parseCodesignDetails(output) {
  const authorities = [];
  let identifier = null;
  let teamIdentifier = null;
  let flags = null;
  let signatureType = 'unknown';

  for (const rawLine of String(output || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith('Identifier=')) {
      identifier = line.slice('Identifier='.length).trim();
    } else if (line.startsWith('TeamIdentifier=')) {
      const value = line.slice('TeamIdentifier='.length).trim();
      teamIdentifier = value && value !== 'not set' ? value : null;
    } else if (line.startsWith('Authority=')) {
      authorities.push(line.slice('Authority='.length).trim());
    } else if (line.startsWith('CodeDirectory ')) {
      const flagsMatch = /flags=0x[0-9a-f]+\(([^)]*)\)/i.exec(line);
      if (flagsMatch)
        flags = flagsMatch[1]
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
    } else if (line.startsWith('Signature=')) {
      signatureType = line.slice('Signature='.length).trim();
    }
  }

  const isAdHoc = signatureType === 'adhoc' || authorities.length === 0;
  const isDeveloperId = authorities.some((a) => a.startsWith('Developer ID Application:'));
  const hasHardenedRuntime = Array.isArray(flags) && flags.includes('runtime');

  return {
    identifier,
    teamIdentifier,
    authorities,
    flags: flags ?? [],
    isAdHoc,
    isDeveloperId,
    hasHardenedRuntime,
  };
}

/**
 * Evaluates a macOS signing/notarization inspection report against release gates.
 */
export function evaluateMacSignatureReport(report, options = {}) {
  const errors = [];
  const expectedAppId = options.expectedAppId ?? EXPECTED_MAC_APP_ID;
  const expectedTeamId = options.expectedTeamId?.trim().toUpperCase() || null;

  if (report.isApp && expectedAppId && report.codesign.identifier !== expectedAppId) {
    errors.push(
      `Bundle identifier mismatch: expected "${expectedAppId}", got "${report.codesign.identifier ?? 'none'}".`,
    );
  }
  if (!report.codesignVerified && (!report.isDmg || options.requireSigned)) {
    errors.push(`codesign --verify failed: ${report.codesignVerifyError ?? 'unknown error'}`);
  }
  if (options.requireSigned) {
    if (report.codesign.isAdHoc || !report.codesign.isDeveloperId) {
      errors.push('Artifact is not signed with a "Developer ID Application" certificate.');
    }
    if (report.isApp && !report.codesign.hasHardenedRuntime) {
      errors.push('App bundle is missing Hardened Runtime flag.');
    }
    if (expectedTeamId && report.codesign.teamIdentifier !== expectedTeamId) {
      errors.push(
        `TeamIdentifier mismatch: expected "${expectedTeamId}", got "${report.codesign.teamIdentifier ?? 'none'}".`,
      );
    }
  }
  if (options.requireNotarized) {
    if (!report.spctlAccepted) {
      errors.push(`Gatekeeper spctl assessment failed: ${report.spctlError ?? 'rejected'}`);
    }
    if (!report.staplerValid) {
      errors.push(`Notarization stapler validation failed: ${report.staplerError ?? 'missing ticket'}`);
    }
  }
  return { ok: errors.length === 0, errors };
}

async function runTool(cmd, args) {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    return { ok: true, output: `${stdout}\n${stderr}`.trim() };
  } catch (err) {
    const out =
      `${err?.stdout ?? ''}\n${err?.stderr ?? ''}`.trim() || (err instanceof Error ? err.message : String(err));
    return { ok: false, output: out };
  }
}

export async function inspectMacArtifact(artifactPath) {
  const fullPath = resolve(artifactPath);
  if (!existsSync(fullPath)) {
    throw new Error(`Artifact not found: ${fullPath}`);
  }
  const ext = extname(fullPath).toLowerCase();
  const isApp = ext === '.app';
  const isDmg = ext === '.dmg';

  const detailsRes = await runTool('/usr/bin/codesign', ['-dv', '--verbose=4', fullPath]);
  const codesign = parseCodesignDetails(detailsRes.output);

  const verifyArgs = isApp
    ? ['--verify', '--deep', '--strict', '--verbose=2', fullPath]
    : ['--verify', '--verbose=2', fullPath];
  const verifyRes = await runTool('/usr/bin/codesign', verifyArgs);

  const spctlArgs = isDmg
    ? ['--assess', '--type', 'open', '--context', 'context:primary-signature', '--verbose=4', fullPath]
    : ['--assess', '--type', 'execute', '--verbose=4', fullPath];
  const spctlRes = await runTool('/usr/sbin/spctl', spctlArgs);

  const staplerRes = await runTool('/usr/bin/xcrun', ['stapler', 'validate', fullPath]);

  return {
    path: fullPath,
    isApp,
    isDmg,
    codesign,
    codesignVerified: verifyRes.ok,
    codesignVerifyError: verifyRes.ok ? undefined : verifyRes.output,
    spctlAccepted: spctlRes.ok,
    spctlError: spctlRes.ok ? undefined : spctlRes.output,
    staplerValid: staplerRes.ok,
    staplerError: staplerRes.ok ? undefined : staplerRes.output,
  };
}

function discoverDistTargets(distDir) {
  const targets = [];
  if (!existsSync(distDir)) return targets;
  for (const entry of readdirSync(distDir)) {
    const full = join(distDir, entry);
    if (entry.endsWith('.dmg')) {
      targets.push(full);
    } else if (entry.startsWith('mac')) {
      const appPath = join(full, 'TideHand.app');
      if (existsSync(appPath)) targets.push(appPath);
    }
  }
  return targets;
}

async function main() {
  const args = process.argv.slice(2);
  const requireSigned = args.includes('--require-signed') || process.env.TIDEHAND_REQUIRE_SIGNED === '1';
  const requireNotarized = args.includes('--require-notarized') || process.env.TIDEHAND_REQUIRE_NOTARIZED === '1';
  const teamIdx = args.indexOf('--expected-team-id');
  const expectedTeamId =
    teamIdx !== -1 ? args[teamIdx + 1] : process.env.TIDEHAND_APPLE_TEAM_ID || process.env.APPLE_TEAM_ID;
  const targetIdx = args.indexOf('--target');
  const explicitTarget = targetIdx !== -1 ? args[targetIdx + 1] : null;
  const distIdx = args.indexOf('--dist-dir');
  const distDir = distIdx !== -1 ? resolve(args[distIdx + 1]) : resolve('dist');

  const targets = explicitTarget ? [resolve(explicitTarget)] : discoverDistTargets(distDir);
  if (targets.length === 0) {
    throw new Error(`No macOS .app or .dmg artifacts found in ${explicitTarget ?? distDir}.`);
  }

  const failures = [];
  for (const target of targets) {
    const report = await inspectMacArtifact(target);
    const verdict = evaluateMacSignatureReport(report, {
      requireSigned,
      requireNotarized,
      expectedTeamId,
    });
    const statusLabel = verdict.ok ? 'OK' : 'FAIL';
    console.info(
      `[tidehand:verify-mac] ${statusLabel} ${report.path} ` +
        `(id=${report.codesign.identifier ?? 'n/a'}, team=${report.codesign.teamIdentifier ?? 'none'}, ` +
        `devId=${report.codesign.isDeveloperId}, hardened=${report.codesign.hasHardenedRuntime}, ` +
        `spctl=${report.spctlAccepted}, stapled=${report.staplerValid})`,
    );
    if (!verdict.ok) {
      for (const err of verdict.errors) failures.push(`${report.path}: ${err}`);
    }
  }

  if (failures.length > 0) {
    throw new Error(`macOS release verification failed:\n- ${failures.join('\n- ')}`);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
