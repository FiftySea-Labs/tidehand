import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import test from 'node:test';

const ROOT = resolve(import.meta.dirname, '..');
const require = createRequire(import.meta.url);

function listWorkspacePackageJsonPaths(): string[] {
  const paths = [join(ROOT, 'package.json')];
  for (const groupDir of ['apps', 'packages', 'services']) {
    const base = join(ROOT, groupDir);
    if (!existsSync(base)) continue;
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const pkgPath = join(base, entry.name, 'package.json');
      if (existsSync(pkgPath)) {
        paths.push(pkgPath);
      }
    }
  }
  return paths.sort();
}

test('root LICENSE and NOTICE establish Apache-2.0 Section 4(d) attribution for FiftySea Labs', () => {
  const licensePath = join(ROOT, 'LICENSE');
  const noticePath = join(ROOT, 'NOTICE');

  assert.ok(existsSync(licensePath), 'Root LICENSE file must exist');
  assert.ok(existsSync(noticePath), 'Root NOTICE file must exist');

  const licenseText = readFileSync(licensePath, 'utf8');
  assert.match(licenseText, /Apache License/);
  assert.match(licenseText, /Version 2\.0/);
  assert.match(licenseText, /Copyright 2026 FiftySea Labs/);

  const noticeText = readFileSync(noticePath, 'utf8');
  assert.match(noticeText, /^TideHand\b/m);
  assert.match(noticeText, /Copyright 2026 FiftySea Labs/);
  assert.match(noticeText, /https:\/\/tidehand\.app/);
  assert.match(noticeText, /https:\/\/github\.com\/FiftySea-Labs\/tidehand/);
});

test('root and every workspace package.json declare Apache-2.0 license', () => {
  const pkgPaths = listWorkspacePackageJsonPaths();
  assert.ok(pkgPaths.length >= 14, `Expected at least 14 package.json files, found ${pkgPaths.length}`);

  for (const pkgPath of pkgPaths) {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { name?: string; license?: string };
    assert.equal(
      pkg.license,
      'Apache-2.0',
      `${pkgPath} (${pkg.name ?? 'unnamed'}) must declare "license": "Apache-2.0"`,
    );
  }
});

test('desktop, headless server, and relay distribution configs ship LICENSE and NOTICE', () => {
  const builderConfig = require(join(ROOT, 'electron-builder.config.cjs')) as {
    files: string[];
    extraResources: Array<{ from: string; to: string }>;
  };

  assert.ok(builderConfig.files.includes('LICENSE'), 'electron-builder files must include LICENSE');
  assert.ok(builderConfig.files.includes('NOTICE'), 'electron-builder files must include NOTICE');
  assert.ok(
    builderConfig.extraResources.some((entry) => entry.from === 'LICENSE' && entry.to === 'LICENSE'),
    'electron-builder extraResources must ship LICENSE',
  );
  assert.ok(
    builderConfig.extraResources.some((entry) => entry.from === 'NOTICE' && entry.to === 'NOTICE'),
    'electron-builder extraResources must ship NOTICE',
  );

  const buildServerSrc = readFileSync(join(ROOT, 'scripts/build-server.mjs'), 'utf8');
  assert.match(buildServerSrc, /out\/server\/LICENSE/);
  assert.match(buildServerSrc, /out\/server\/NOTICE/);

  const serverDockerfile = readFileSync(join(ROOT, 'deploy/server/Dockerfile'), 'utf8');
  assert.match(serverDockerfile, /LICENSE/);
  assert.match(serverDockerfile, /NOTICE/);

  const relayDockerignore = readFileSync(join(ROOT, 'packages/remote-relay/Dockerfile.dockerignore'), 'utf8');
  assert.match(relayDockerignore, /^!LICENSE$/m);
  assert.match(relayDockerignore, /^!NOTICE$/m);

  const relayDockerfile = readFileSync(join(ROOT, 'packages/remote-relay/Dockerfile'), 'utf8');
  assert.match(relayDockerfile, /\/app\/LICENSE/);
  assert.match(relayDockerfile, /\/app\/NOTICE/);

  const relayWorkflow = readFileSync(join(ROOT, '.github/workflows/publish-relay-docker.yml'), 'utf8');
  assert.match(relayWorkflow, /org\.opencontainers\.image\.licenses=Apache-2\.0/);
  assert.match(relayWorkflow, /cp LICENSE "\$stage_dir\/LICENSE"/);
  assert.match(relayWorkflow, /cp NOTICE "\$stage_dir\/NOTICE"/);

  const readmeEn = readFileSync(join(ROOT, 'README.md'), 'utf8');
  assert.match(readmeEn, /\[Apache-2\.0 License\]\(LICENSE\)/);
  assert.match(readmeEn, /\[NOTICE\]\(NOTICE\)/);

  const readmeZh = readFileSync(join(ROOT, 'docs/README.zh.md'), 'utf8');
  assert.match(readmeZh, /\[Apache-2\.0 协议\]\(\.\.\/LICENSE\)/);
  assert.match(readmeZh, /\[NOTICE\]\(\.\.\/NOTICE\)/);
});
