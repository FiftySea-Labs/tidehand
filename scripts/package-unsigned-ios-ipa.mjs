#!/usr/bin/env node

/**
 * Packages a clean, unsigned iOS `.ipa` archive and its `.sha256` checksum
 * from either:
 *   1. An unsigned `.app` bundle built with `xcodebuild CODE_SIGNING_ALLOWED=NO`, or
 *   2. A signed `.ipa` archive (stripping `_CodeSignature`, `embedded.mobileprovision`,
 *      and Mach-O code signatures from the `.app`, embedded `.appex`, and frameworks).
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const STRIP_DIR_NAMES = new Set(['_CodeSignature']);
const STRIP_FILE_NAMES = new Set(['embedded.mobileprovision', 'CodeResources']);

/**
 * Recursively removes Apple code-signature directories and provisioning
 * profiles from an `.app` bundle directory tree.
 */
export function stripCodeSigningArtifacts(bundleRoot) {
  const removed = [];

  function walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (STRIP_DIR_NAMES.has(entry.name)) {
          rmSync(fullPath, { recursive: true, force: true });
          removed.push(fullPath);
          continue;
        }
        walk(fullPath);
      } else if (STRIP_FILE_NAMES.has(entry.name)) {
        rmSync(fullPath, { force: true });
        removed.push(fullPath);
      }
    }
  }

  walk(bundleRoot);
  return removed;
}

function tryRemoveMachoSignatures(appDir) {
  if (process.platform !== 'darwin') {
    return;
  }
  const targets = [];
  const subdirs = ['Frameworks', 'PlugIns'];
  for (const sub of subdirs) {
    const subPath = join(appDir, sub);
    if (!existsSync(subPath)) continue;
    for (const entry of readdirSync(subPath, { withFileTypes: true })) {
      if (entry.isDirectory() || entry.name.endsWith('.dylib')) {
        targets.push(join(subPath, entry.name));
      }
    }
  }
  targets.push(appDir);

  for (const target of targets) {
    try {
      execFileSync('codesign', ['--remove-signature', target], { stdio: 'ignore' });
    } catch {
      // Target may already be unsigned; ignore non-fatal codesign removal errors.
    }
  }
}

function computeFileSha256(filePath) {
  const hash = createHash('sha256');
  hash.update(readFileSync(filePath));
  return hash.digest('hex');
}

function findAppBundle(payloadDir) {
  if (!existsSync(payloadDir)) {
    throw new Error(`Expected Payload directory not found at ${payloadDir}`);
  }
  const appEntries = readdirSync(payloadDir, { withFileTypes: true }).filter(
    (entry) => entry.isDirectory() && entry.name.endsWith('.app'),
  );
  if (appEntries.length === 0) {
    throw new Error(`No .app bundle found inside ${payloadDir}`);
  }
  return join(payloadDir, appEntries[0].name);
}

/**
 * Produces a clean unsigned `.ipa` at `outputPath` and writes a companion
 * `<outputPath>.sha256` file (or `sha256Path` if provided).
 */
export function packageUnsignedIosIpa({ appPath = '', signedIpaPath = '', outputPath, sha256Path = '' }) {
  if (!outputPath) {
    throw new Error('Missing required --out <path/to/unsigned.ipa>.');
  }
  if ((appPath && signedIpaPath) || (!appPath && !signedIpaPath)) {
    throw new Error('Provide exactly one of --app <path/to/App.app> or --signed-ipa <path/to/signed.ipa>.');
  }

  const resolvedOutput = resolve(outputPath);
  const resolvedSha256 = sha256Path ? resolve(sha256Path) : `${resolvedOutput}.sha256`;
  const workDir = mkdtempSync(join(tmpdir(), 'tidehand-unsigned-ipa-'));

  try {
    const payloadDir = join(workDir, 'Payload');
    mkdirSync(payloadDir, { recursive: true });

    let stagedAppDir = '';
    if (appPath) {
      const resolvedApp = resolve(appPath);
      if (!existsSync(resolvedApp) || !statSync(resolvedApp).isDirectory()) {
        throw new Error(`App bundle not found: ${resolvedApp}`);
      }
      stagedAppDir = join(payloadDir, basename(resolvedApp));
      cpSync(resolvedApp, stagedAppDir, { recursive: true, verbatimSymlinks: true });
    } else {
      const resolvedSignedIpa = resolve(signedIpaPath);
      if (!existsSync(resolvedSignedIpa)) {
        throw new Error(`Signed IPA not found: ${resolvedSignedIpa}`);
      }
      execFileSync('unzip', ['-q', resolvedSignedIpa, '-d', workDir], { stdio: 'inherit' });
      stagedAppDir = findAppBundle(payloadDir);
    }

    const removedArtifacts = stripCodeSigningArtifacts(stagedAppDir);
    tryRemoveMachoSignatures(stagedAppDir);
    // Strip again in case codesign removal left any residual metadata files.
    stripCodeSigningArtifacts(stagedAppDir);

    mkdirSync(dirname(resolvedOutput), { recursive: true });
    rmSync(resolvedOutput, { force: true });
    execFileSync('zip', ['-qry', resolvedOutput, 'Payload'], { cwd: workDir, stdio: 'inherit' });

    const sha256 = computeFileSha256(resolvedOutput);
    writeFileSync(resolvedSha256, `${sha256}  ${basename(resolvedOutput)}\n`, 'utf8');

    return {
      outputPath: resolvedOutput,
      sha256Path: resolvedSha256,
      sha256,
      appName: basename(stagedAppDir),
      removedCount: removedArtifacts.length,
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

function parseCliArgs(argv) {
  const options = {
    appPath: '',
    signedIpaPath: '',
    outputPath: '',
    sha256Path: '',
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--app') {
      options.appPath = argv[++i] ?? '';
    } else if (arg === '--signed-ipa') {
      options.signedIpaPath = argv[++i] ?? '';
    } else if (arg === '--out') {
      options.outputPath = argv[++i] ?? '';
    } else if (arg === '--sha256-out') {
      options.sha256Path = argv[++i] ?? '';
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        [
          'Usage: node scripts/package-unsigned-ios-ipa.mjs (--app <App.app> | --signed-ipa <Signed.ipa>) --out <Unsigned.ipa>',
          '',
          'Options:',
          '  --app <path>         Path to an unsigned .app bundle',
          '  --signed-ipa <path>  Path to a signed .ipa to strip signatures from',
          '  --out <path>         Destination unsigned .ipa file path',
          '  --sha256-out <path>  Optional companion .sha256 file path (default: <out>.sha256)',
        ].join('\n'),
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return options;
}

const isDirectEntry = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectEntry) {
  try {
    const cliOptions = parseCliArgs(process.argv.slice(2));
    const result = packageUnsignedIosIpa(cliOptions);
    console.log(`Packaged unsigned IPA: ${result.outputPath} (${result.appName})`);
    console.log(`SHA-256: ${result.sha256}`);
    console.log(`Removed signing artifacts: ${result.removedCount}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
