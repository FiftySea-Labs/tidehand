import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  ARTIFACT_EXTERNAL_ASSETS_CSP,
  ARTIFACT_SANDBOX_CSP,
  buildSandboxedArtifactDocument,
  detectExternalHtmlResources,
} from '@tidehand/remote-protocol';
import type { ProjectRecord } from '../../../shared/projects';
import {
  clearRemoteArtifactCacheForHost,
  getCachedRemoteArtifactAsset,
  getOrFetchRemoteArtifactAsset,
  setCachedRemoteArtifactAsset,
} from '../../desktop/artifact-remote-cache';
import {
  artifactAssetOriginPrefix,
  clearArtifactViews,
  clearArtifactViewsByHost,
  handleArtifactRequest,
  MAX_ARTIFACT_BYTES,
  registerArtifactView,
  releaseArtifactView,
} from '../../desktop/artifact-sandbox';
import { rewriteDeferredHtmlToProtocolUrls } from '../../desktop/remote-html-sandbox-bridge';
import type { ImageEncoderAdapter } from '../../platform/image-encoder';
import { projectRemoteResult } from '../../remote/projector';
import { buildProjectExportHtmlFromDisk } from './export';
import {
  bundleProjectHtmlPreview,
  bundleProjectHtmlPreviewAsync,
  bundleWorkspaceHtmlPreview,
  MAX_HTML_PREVIEW_INLINED_ASSETS,
  prepareProjectHtmlProtocolView,
} from './html-preview-bundle';

const TINY_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

function makeTempProject(): { root: string; outside: string; project: ProjectRecord; cleanup: () => void } {
  const base = mkdtempSync(join(tmpdir(), 'tidehand-html-bundle-'));
  const root = join(base, 'project');
  const outside = join(base, 'outside');
  mkdirSync(root, { recursive: true });
  mkdirSync(outside, { recursive: true });
  const now = Date.now();
  const project: ProjectRecord = {
    version: 1,
    id: 'proj-html-test',
    name: 'HTML Test',
    rootPath: root,
    extraReadPaths: [],
    leadBotId: 'bot-1',
    memberBotIds: [],
    groupChatIds: [],
    flowIds: [],
    archived: false,
    createdAt: now,
    updatedAt: now,
    lastActivityAt: now,
  };
  return {
    root,
    outside,
    project,
    cleanup: () => rmSync(base, { recursive: true, force: true }),
  };
}

test('bundleProjectHtmlPreview inlines same-project CSS (with url()), JS, and images while neutralizing tag breakouts', () => {
  const env = makeTempProject();
  try {
    mkdirSync(join(env.root, 'report', 'assets'), { recursive: true });
    writeFileSync(join(env.root, 'report', 'assets', 'chart.png'), TINY_PNG_BYTES);
    writeFileSync(
      join(env.root, 'report', 'style.css'),
      `body { background-image: url("./assets/chart.png"); }\n/* </style><script>alert(1)</script> */`,
      'utf8',
    );
    writeFileSync(
      join(env.root, 'report', 'app.js'),
      `const marker = "</script><img src=x>"; console.log(marker);`,
      'utf8',
    );
    writeFileSync(
      join(env.root, 'report', 'index.html'),
      `<!doctype html>
<html>
<head>
  <title>Quarterly Report</title>
  <link rel="stylesheet" href="./style.css">
  <!-- <script src="./commented.js"></script> -->
  <!-- <link rel="stylesheet" href="https://commented.example.com/a.css"> -->
  <script src="https://cdn.jsdelivr.net/npm/chart.js"></script>
</head>
<body>
  <img src="./assets/chart.png" alt="Chart">
  <script src="./app.js"></script>
</body>
</html>`,
      'utf8',
    );

    const res = bundleProjectHtmlPreview(env.project, 'report/index.html');
    assert.equal(res.relPath, 'report/index.html');
    assert.equal(res.inlinedAssetCount, 4); // style.css + css url(chart.png) + app.js + img chart.png
    assert.equal(res.truncated, false);
    assert.ok(res.html.includes('<style data-th-inlined="1">'));
    assert.ok(res.html.includes('<\\/style>'), 'escaped </style inside CSS');
    assert.ok(res.html.includes('<script data-th-inlined="1">'));
    assert.ok(res.html.includes('<\\/script>'), 'escaped </script inside JS');
    assert.ok(res.html.includes('data:image/png;base64,'));
    assert.equal(res.blockedExternalCount, 1);
    assert.deepEqual(res.blockedExternalOrigins, ['cdn.jsdelivr.net']);
    assert.ok(res.inlinedRelPaths.includes('report/style.css'));
    assert.ok(res.inlinedRelPaths.includes('report/app.js'));
    assert.ok(res.inlinedRelPaths.includes('report/assets/chart.png'));
    assert.ok(res.html.includes('<!-- <script src="./commented.js"></script> -->'));
  } finally {
    env.cleanup();
  }
});

test('bundleProjectHtmlPreview blocks path traversal, symlink escape, sensitive files, and excludedSubdirs', () => {
  const env = makeTempProject();
  try {
    mkdirSync(join(env.root, 'private'), { recursive: true });
    writeFileSync(join(env.outside, 'secret.js'), 'const secret = "LEAKED_OUTSIDE";', 'utf8');
    writeFileSync(join(env.root, '.env'), 'API_KEY=LEAKED_ENV', 'utf8');
    writeFileSync(join(env.root, 'private', 'secret.css'), 'body { content: "LEAKED_PRIVATE"; }', 'utf8');
    symlinkSync(join(env.outside, 'secret.js'), join(env.root, 'escape.js'));

    writeFileSync(
      join(env.root, 'page.html'),
      `<link rel="stylesheet" href="./private/secret.css">
<script src="../outside/secret.js"></script>
<script src="./escape.js"></script>
<script src="./.env"></script>
<p>Safe</p>`,
      'utf8',
    );

    const res = bundleProjectHtmlPreview(env.project, 'page.html', {
      excludedSubdirs: ['private'],
    });
    assert.equal(res.inlinedAssetCount, 0);
    assert.ok(!res.html.includes('LEAKED_OUTSIDE'));
    assert.ok(!res.html.includes('LEAKED_ENV'));
    assert.ok(!res.html.includes('LEAKED_PRIVATE'));
    assert.ok(res.missingLocalAssets.length >= 3);
  } finally {
    env.cleanup();
  }
});

test('bundleProjectHtmlPreview enforces MAX_HTML_PREVIEW_INLINED_ASSETS budget cleanly', () => {
  const env = makeTempProject();
  try {
    const imgs: string[] = [];
    for (let i = 0; i < MAX_HTML_PREVIEW_INLINED_ASSETS + 5; i += 1) {
      writeFileSync(join(env.root, `img-${i}.png`), TINY_PNG_BYTES);
      imgs.push(`<img src="./img-${i}.png">`);
    }
    writeFileSync(join(env.root, 'many.html'), `<div>${imgs.join('')}</div>`, 'utf8');

    const res = bundleProjectHtmlPreview(env.project, 'many.html');
    assert.equal(res.inlinedAssetCount, MAX_HTML_PREVIEW_INLINED_ASSETS);
    assert.equal(res.truncated, true);
  } finally {
    env.cleanup();
  }
});

test('P0-2 regression: preserves JS template strings containing <img> and ignores data-src attributes', () => {
  const env = makeTempProject();
  try {
    writeFileSync(join(env.root, 'pic.png'), TINY_PNG_BYTES);
    writeFileSync(join(env.root, 'app.js'), `const tpl = "<img src='./pic.png'>";\nconsole.log(tpl);`, 'utf8');
    writeFileSync(
      join(env.root, 'page.html'),
      `<!doctype html><html><body>
<img data-src="./pic.png" src="./pic.png" alt="Real">
<script>const inlineTpl = "<img src='./pic.png'>";</script>
<script src="./app.js"></script>
</body></html>`,
      'utf8',
    );
    const res = bundleProjectHtmlPreview(env.project, 'page.html');
    // data-src must remain untouched; only the real src attribute gets inlined.
    assert.ok(res.html.includes('data-src="./pic.png"'));
    assert.ok(res.html.includes('src="data:image/png;base64,'));
    // Both inline and inlined JS scripts must remain syntactically valid JavaScript.
    const scripts = [...res.html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1] ?? '');
    assert.equal(scripts.length, 2);
    for (const code of scripts) {
      assert.doesNotThrow(() => new Function(code));
      assert.ok(code.includes("./pic.png'"));
    }
  } finally {
    env.cleanup();
  }
});

test('P0-3 & P1-4 regression: remote bundle stays strictly under 700 KiB gateway frame and CSS url() is not double-counted', () => {
  const env = makeTempProject();
  try {
    // 550 KiB PNG exceeds MAX_REMOTE_HTML_SINGLE_ASSET_BYTES (380 KiB), so remote skips it while still inlining CSS + small icon.
    writeFileSync(join(env.root, 'huge.png'), Buffer.alloc(550 * 1024, 0x41));
    writeFileSync(join(env.root, 'tiny.png'), TINY_PNG_BYTES);
    writeFileSync(
      join(env.root, 'style.css'),
      '.hero{background:url("./huge.png");}.icon{background:url("./tiny.png");}',
      'utf8',
    );
    writeFileSync(
      join(env.root, 'remote.html'),
      `<link rel="stylesheet" href="./style.css"><img src="./tiny.png">`,
      'utf8',
    );
    const remoteRes = bundleProjectHtmlPreview(env.project, 'remote.html', { isRemote: true });
    assert.equal(remoteRes.truncated, true);
    assert.ok(remoteRes.html.includes('<style data-th-inlined="1">'));
    assert.ok(remoteRes.html.includes('data:image/png;base64,'));
    const serializedBytes = Buffer.byteLength(JSON.stringify(remoteRes), 'utf8');
    assert.ok(serializedBytes < 700 * 1024, `remote payload ${serializedBytes} must stay below 700 KiB frame limit`);

    // P1-4: 600 KiB PNG inside local CSS (~800 KiB base64) must NOT double-count against 1.5 MiB or 4 MiB budget.
    writeFileSync(join(env.root, 'mid.png'), Buffer.alloc(600 * 1024, 0x42));
    writeFileSync(
      join(env.root, 'css-budget.css'),
      '.a{background:url("./mid.png");}.b{background:url("./tiny.png");}',
      'utf8',
    );
    writeFileSync(join(env.root, 'budget.html'), '<link rel="stylesheet" href="./css-budget.css">', 'utf8');
    const localRes = bundleProjectHtmlPreview(env.project, 'budget.html', { isRemote: false });
    assert.equal(localRes.truncated, false);
    assert.equal(localRes.inlinedAssetCount, 3); // css + mid.png + tiny.png
  } finally {
    env.cleanup();
  }
});

test('P0-4 regression: detectExternalHtmlResources runs in linear O(N) time with accurate filtering and srcset/video/svg support', () => {
  const malicious = '<img alt="x" '.repeat(20_000);
  const start = performance.now();
  const perfRes = detectExternalHtmlResources(malicious);
  const elapsedMs = performance.now() - start;
  assert.equal(perfRes.count, 0);
  assert.ok(elapsedMs < 250, `expected linear-time scan (<250ms), got ${elapsedMs.toFixed(1)}ms`);

  const html = `
    <link rel="canonical" href="https://canonical.example.com/page">
    <link rel="preconnect" href="https://hint.example.com">
    <link rel="stylesheet" href="https://cdn.example.com/app.css">
    <img data-src="https://lazy-ignored.example.com/a.png" srcset="https://img1.example.com/a.png 1x, https://img2.example.com/b.png 2x">
    <video poster="https://poster.example.com/p.jpg" src="https://vid.example.com/v.mp4"></video>
    <svg><image href="https://svg.example.com/i.png"/></svg>
    <p>Prose text mentioning url(https://prose-ignored.example.com/foo) must not trigger.</p>
    <script>const x = '<img src="https://js-ignored.example.com/x.png">';</script>
    <div style="background: url('https://inline-style.example.com/bg.png')"></div>
    <style>/* url(https://css-comment-ignored.example.com/c.png) */ @import url("https://fonts.example.com/f.css");</style>
  `;
  const summary = detectExternalHtmlResources(html);
  assert.deepEqual(summary.origins, [
    'cdn.example.com',
    'img1.example.com',
    'img2.example.com',
    'poster.example.com',
    'vid.example.com',
    'svg.example.com',
    'inline-style.example.com',
    'fonts.example.com',
  ]);
  assert.equal(summary.count, 8);
});

test('detectExternalHtmlResources finds external CDNs while ignoring comments, data URIs, and relative paths', () => {
  const html = `
    <!-- <script src="https://ignored.example.com/a.js"></script> -->
    <link rel="stylesheet" href="https://cdn.tailwindcss.com/3.4.0.css">
    <link rel="stylesheet" href="./local.css">
    <img src="data:image/png;base64,AAAA">
    <img src="//images.example.org/pic.png">
    <style>@import url("https://fonts.googleapis.com/css2?family=Inter");</style>
  `;
  const summary = detectExternalHtmlResources(html);
  assert.equal(summary.count, 3);
  assert.deepEqual(summary.origins, ['cdn.tailwindcss.com', 'images.example.org', 'fonts.googleapis.com']);
});

test('ARTIFACT_EXTERNAL_ASSETS_CSP keeps connect-src/frame-src/form-action/webrtc locked while allowing https static assets', () => {
  for (const required of [
    "default-src 'none'",
    "script-src 'unsafe-inline' https:",
    "style-src 'unsafe-inline' data: https:",
    'img-src data: https:',
    'font-src data: https:',
    "connect-src 'none'",
    "worker-src 'none'",
    "frame-src 'none'",
    "object-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
    "webrtc 'block'",
  ]) {
    assert.ok(ARTIFACT_EXTERNAL_ASSETS_CSP.includes(required), `missing directive: ${required}`);
  }

  const defaultDoc = buildSandboxedArtifactDocument('<p>hi</p>');
  assert.ok(defaultDoc.includes(`content="${ARTIFACT_SANDBOX_CSP}"`));

  const optInDoc = buildSandboxedArtifactDocument('<p>hi</p>', { allowExternalAssets: true });
  assert.ok(optInDoc.includes(`content="${ARTIFACT_EXTERNAL_ASSETS_CSP}"`));
});

test('artifact-sandbox serves matching HTTP CSP header for default vs ephemeral allowExternalAssets and supports >512KB HTML', async () => {
  clearArtifactViews();
  try {
    const bigHtml = `<div>${'x'.repeat(700_000)}</div>`;
    assert.ok(Buffer.byteLength(bigHtml, 'utf8') < MAX_ARTIFACT_BYTES);
    const defaultReg = registerArtifactView(bigHtml);
    const defaultRes = await handleArtifactRequest(new Request(defaultReg.url));
    assert.equal(defaultRes.status, 200);
    assert.equal(defaultRes.headers.get('Content-Security-Policy'), ARTIFACT_SANDBOX_CSP);

    const extReg = registerArtifactView('<p>External opt-in</p>', undefined, { allowExternalAssets: true });
    const extRes = await handleArtifactRequest(new Request(extReg.url));
    assert.equal(extRes.status, 200);
    assert.equal(extRes.headers.get('Content-Security-Policy'), ARTIFACT_EXTERNAL_ASSETS_CSP);
  } finally {
    clearArtifactViews();
  }
});

test('buildProjectExportHtmlFromDisk exports .html directly with bundled local assets and title', () => {
  const env = makeTempProject();
  try {
    writeFileSync(join(env.root, 'card.css'), '.card { color: #181818; }', 'utf8');
    writeFileSync(
      join(env.root, 'summary.html'),
      '<!doctype html><html><head><title>Q4 Summary</title><link rel="stylesheet" href="./card.css"></head><body><div class="card">Hello</div></body></html>',
      'utf8',
    );
    const built = buildProjectExportHtmlFromDisk({
      project: env.project,
      relPath: 'summary.html',
    });
    assert.equal(built.title, 'Q4 Summary');
    assert.equal(built.suggestedBaseName, 'summary');
    assert.ok(built.html.includes('.card { color: #181818; }'));
  } finally {
    env.cleanup();
  }
});

test('projectRemoteResult preserves base64 image data URLs in projects.files.renderHtml while redacting host paths', () => {
  const dataUrl = `data:image/png;base64,${TINY_PNG_BYTES.toString('base64')}`;
  const raw = {
    relPath: 'report/index.html',
    name: 'index.html',
    html: `<img src="${dataUrl}"><p>/Users/alice/secret/note.txt</p><p>/var/private/internal.log</p>`,
    bytes: 120,
    truncated: false,
    inlinedAssetCount: 1,
    missingLocalAssets: [],
    blockedExternalCount: 0,
    blockedExternalOrigins: [],
  };
  const projected = projectRemoteResult('projects.files.renderHtml', raw) as { html: string };
  assert.ok(projected.html.includes(dataUrl));
  assert.ok(!projected.html.includes('/Users/alice/secret/note.txt'));
  assert.ok(!projected.html.includes('/var/private/internal.log'));
  assert.ok(projected.html.includes('<host>/internal.log'));
});

test('bundleWorkspaceHtmlPreview isolates assets inside workspace root and respects exclusions', () => {
  const env = makeTempProject();
  try {
    mkdirSync(join(env.root, 'blocked'), { recursive: true });
    writeFileSync(join(env.root, 'ok.css'), '.ok { color: green; }', 'utf8');
    writeFileSync(join(env.root, 'blocked', 'no.css'), '.no { color: red; }', 'utf8');
    const html = '<link rel="stylesheet" href="./ok.css"><link rel="stylesheet" href="./blocked/no.css">';
    const res = bundleWorkspaceHtmlPreview({
      rootPath: env.root,
      relPath: 'demo.html',
      name: 'demo.html',
      rawHtml: html,
      isExcluded: (abs) => abs.includes(`${join(env.root, 'blocked')}`),
    });
    assert.equal(res.inlinedAssetCount, 1);
    assert.ok(res.html.includes('.ok { color: green; }'));
    assert.ok(!res.html.includes('.no { color: red; }'));
  } finally {
    env.cleanup();
  }
});

test('P1 protocol-served HTML rewrites src/srcset/style-url/link/script, enforces per-view CSP, Range, SVG sandbox, TOCTOU, and release', async () => {
  const env = makeTempProject();
  clearArtifactViews();
  try {
    mkdirSync(join(env.root, 'docs', 'assets'), { recursive: true });
    mkdirSync(join(env.root, 'private'), { recursive: true });
    const bigPng = Buffer.concat([TINY_PNG_BYTES, Buffer.alloc(1_500_000, 0x42)]);
    writeFileSync(join(env.root, 'docs', 'assets', 'hero.png'), bigPng);
    writeFileSync(join(env.root, 'docs', 'assets', 'hero-2x.png'), TINY_PNG_BYTES);
    writeFileSync(
      join(env.root, 'docs', 'assets', 'icon.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>',
      'utf8',
    );
    writeFileSync(join(env.root, 'docs', 'style.css'), '.bg{background:url("./assets/hero-2x.png")}', 'utf8');
    writeFileSync(join(env.root, 'docs', 'app.js'), 'console.log("ok");', 'utf8');
    writeFileSync(join(env.root, 'private', 'secret.png'), TINY_PNG_BYTES);
    writeFileSync(join(env.outside, 'leak.png'), TINY_PNG_BYTES);

    const rawHtml = [
      '<!doctype html><html><head><link rel="stylesheet" href="./style.css"></head><body>',
      '<div style="background-image: url(./assets/icon.svg)"></div>',
      '<img src="./assets/hero.png" srcset="./assets/hero.png 1x, ./assets/hero-2x.png 2x">',
      '<img src="../private/secret.png">',
      '<img src="../../outside/leak.png">',
      '<img src="./missing.png">',
      '<script src="./app.js"></script>',
      '</body></html>',
    ].join('');
    writeFileSync(join(env.root, 'docs', 'guide.html'), rawHtml, 'utf8');

    const prepared = prepareProjectHtmlProtocolView(env.project, 'docs/guide.html', {
      excludedSubdirs: ['private'],
    });
    assert.ok(prepared.bytes < 4096, 'Protocol HTML must not contain Base64 image bloat');
    assert.equal(prepared.protocolAssetCount, 5); // hero, hero-2x, icon.svg, style.css, app.js
    assert.ok(!prepared.html.includes('data:image/png;base64,'));
    assert.ok(prepared.skippedAssets.some((s) => s.href === '../private/secret.png' && s.reason === 'blocked_path'));
    assert.ok(prepared.skippedAssets.some((s) => s.href === '../../outside/leak.png' && s.reason === 'blocked_path'));
    assert.ok(prepared.skippedAssets.some((s) => s.href === './missing.png' && s.reason === 'missing'));

    const reg = registerArtifactView(prepared.html, undefined, {
      viewId: prepared.viewId,
      assets: prepared.assets,
      hostScope: 'local',
    });

    // Document CSP is strictly scoped to this view's /a/<viewId>/ prefix.
    const docRes = await handleArtifactRequest(new Request(reg.url));
    assert.equal(docRes.status, 200);
    const csp = docRes.headers.get('Content-Security-Policy') ?? '';
    assert.ok(csp.includes(artifactAssetOriginPrefix(prepared.viewId)));
    assert.ok(csp.includes("connect-src 'none'"));
    assert.equal(docRes.headers.get('Permissions-Policy'), 'camera=(), microphone=(), geolocation=()');

    // Locate hero.png asset URL and verify streaming 200 + 206 Range + 416 invalid range + CORS headers.
    const heroMatch = prepared.html.match(/tidehand-artifact:\/\/sandbox\/a\/[a-f0-9-]+\/a\d+\.png/i);
    assert.ok(heroMatch?.[0]);
    const heroRes = await handleArtifactRequest(new Request(heroMatch[0]));
    assert.equal(heroRes.status, 200);
    assert.equal(heroRes.headers.get('Access-Control-Allow-Origin'), '*');
    assert.equal(heroRes.headers.get('Cross-Origin-Resource-Policy'), 'cross-origin');
    const heroBuf = Buffer.from(await heroRes.arrayBuffer());
    assert.equal(heroBuf.byteLength, bigPng.byteLength);

    const rangeRes = await handleArtifactRequest(new Request(heroMatch[0], { headers: { Range: 'bytes=0-15' } }));
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get('Content-Range'), `bytes 0-15/${bigPng.byteLength}`);
    assert.equal((await rangeRes.arrayBuffer()).byteLength, 16);

    const badRange = await handleArtifactRequest(new Request(heroMatch[0], { headers: { Range: 'bytes=99999999-' } }));
    assert.equal(badRange.status, 416);

    // SVG asset enforces independent sandbox CSP header.
    const svgMatch = prepared.html.match(/tidehand-artifact:\/\/sandbox\/a\/[a-f0-9-]+\/a\d+\.svg/i);
    assert.ok(svgMatch?.[0]);
    const svgRes = await handleArtifactRequest(new Request(svgMatch[0]));
    assert.equal(svgRes.status, 200);
    assert.equal(svgRes.headers.get('Content-Security-Policy'), "default-src 'none'; sandbox");

    // TOCTOU symlink swap protection: replacing registered hero.png with a symlink returns 404.
    unlinkSync(join(env.root, 'docs', 'assets', 'hero.png'));
    symlinkSync(join(env.outside, 'leak.png'), join(env.root, 'docs', 'assets', 'hero.png'));
    const swappedRes = await handleArtifactRequest(new Request(heroMatch[0]));
    assert.equal(swappedRes.status, 404);

    // Explicit release invalidates view and assets immediately.
    assert.equal(releaseArtifactView(prepared.viewId), true);
    const afterRelease = await handleArtifactRequest(new Request(reg.url));
    assert.equal(afterRelease.status, 404);
  } finally {
    clearArtifactViews();
    env.cleanup();
  }
});

test('P1 buildProjectExportHtmlFromDisk exports multi-image HTML exceeding legacy 1 MiB/4 MiB caps without dropping PNGs', () => {
  const env = makeTempProject();
  try {
    const bigImg1 = Buffer.concat([TINY_PNG_BYTES, Buffer.alloc(1_400_000, 0x31)]);
    const bigImg2 = Buffer.concat([TINY_PNG_BYTES, Buffer.alloc(1_600_000, 0x32)]);
    writeFileSync(join(env.root, 'a.png'), bigImg1);
    writeFileSync(join(env.root, 'b.png'), bigImg2);
    writeFileSync(
      join(env.root, 'manual.html'),
      '<html><title>Manual</title><img src="a.png"><img src="b.png"></html>',
      'utf8',
    );
    const built = buildProjectExportHtmlFromDisk({ project: env.project, relPath: 'manual.html' });
    const matches = built.html.match(/data:image\/png;base64,/g) ?? [];
    assert.equal(matches.length, 2);
  } finally {
    env.cleanup();
  }
});

test('P2 bundleProjectHtmlPreviewAsync optimizes 6 large PNGs in Layer 2A and promotes overflow/preferDeferredAssets to Layer 2B', async () => {
  const env = makeTempProject();
  const dataRoot = mkdtempSync(join(tmpdir(), 'tidehand-html-opt-cache-'));
  try {
    const names = ['installed.png', 'body.png', 'rail.png', 'cover.png', 'hull.png', 'fix.png'];
    for (let i = 0; i < names.length; i += 1) {
      writeFileSync(
        join(env.root, names[i]!),
        Buffer.concat([TINY_PNG_BYTES, Buffer.alloc(900_000 + i * 100_000, 0x50 + i)]),
      );
    }
    const html = `<!doctype html><html><body>${names.map((n) => `<img src="${n}">`).join('')}</body></html>`;
    writeFileSync(join(env.root, 'guide.html'), html, 'utf8');

    // Layer 2A: stub encoder shrinks each image to 40 KiB JPEG -> all 6 fit inside single <= 560 KiB RPC!
    const fastEncoder: ImageEncoderAdapter = {
      decodeCheck: () => ({ ok: true, width: 1400, height: 1000 }),
      resizeAndEncode: async () => ({ bytes: Buffer.alloc(40_000, 0xab), mimeType: 'image/jpeg' }),
      encodePreview: async () => ({
        bytes: Buffer.alloc(40_000, 0xab),
        mimeType: 'image/jpeg',
        width: 1200,
        height: 860,
      }),
    };
    const res2a = await bundleProjectHtmlPreviewAsync(env.project, 'guide.html', {
      isRemote: true,
      dataRoot,
      encoder: fastEncoder,
    });
    assert.equal(res2a.optimizedAssetCount, 6);
    assert.equal(res2a.deferredAssets?.length ?? 0, 0);
    assert.ok(res2a.bytes <= 560 * 1024);

    // Layer 2B fallback: unavailable encoder promotes all 6 images cleanly into deferredAssets without dropping.
    const unavailableEncoder: ImageEncoderAdapter = {
      decodeCheck: () => ({ ok: false }),
      resizeAndEncode: async () => null,
      encodePreview: async () => null,
    };
    const res2b = await bundleProjectHtmlPreviewAsync(env.project, 'guide.html', {
      isRemote: true,
      dataRoot: undefined,
      encoder: unavailableEncoder,
    });
    assert.equal(res2b.deferredAssets?.length, 6);
    assert.ok(res2b.html.includes('data-th-deferred="a0"'));
    assert.ok(res2b.html.includes('data-th-deferred="a5"'));

    // Remote Desktop mode (`preferDeferredAssets: true`): skips encoding and rewrites cleanly to protocol URLs.
    const resRd = await bundleProjectHtmlPreviewAsync(env.project, 'guide.html', {
      isRemote: true,
      preferDeferredAssets: true,
    });
    assert.equal(resRd.deferredAssets?.length, 6);
    assert.ok(resRd.bytes < 4096);
    const rewritten = rewriteDeferredHtmlToProtocolUrls(
      resRd.html,
      '11111111-1111-1111-1111-111111111111',
      resRd.deferredAssets!,
    );
    assert.ok(rewritten.includes('tidehand-artifact://sandbox/a/11111111-1111-1111-1111-111111111111/a0.png'));
    assert.ok(!rewritten.includes('data-th-deferred='));

    // Remote artifact cache isolation & clearArtifactViewsByHost purge.
    setCachedRemoteArtifactAsset('host-A:user-1:v1', 'deadbeef', Buffer.from('IMG'), 'image/png');
    assert.ok(getCachedRemoteArtifactAsset('host-A:user-1:v1', 'deadbeef'));
    assert.equal(getCachedRemoteArtifactAsset('host-A:user-1:v2', 'deadbeef'), undefined);
    clearArtifactViewsByHost('host-A');
    assert.equal(getCachedRemoteArtifactAsset('host-A:user-1:v1', 'deadbeef'), undefined);
    clearRemoteArtifactCacheForHost();
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
    env.cleanup();
  }
});

test('CR Round-1 regressions (P0-1, P0-2, P0-3, P0-5, P2-3): video poster+src, unquoted style url(), srcset/CSS deferred rewrite, anti-resurrection cache, remote FILE_TOO_LARGE, and 0-byte asset', async () => {
  const env = makeTempProject();
  clearArtifactViews();
  clearRemoteArtifactCacheForHost();
  try {
    mkdirSync(join(env.root, 'assets'), { recursive: true });
    writeFileSync(join(env.root, 'assets', 'bg.png'), TINY_PNG_BYTES);
    writeFileSync(join(env.root, 'assets', 'hero.png'), TINY_PNG_BYTES);
    writeFileSync(join(env.root, 'assets', 'hero-2x.png'), TINY_PNG_BYTES);
    writeFileSync(join(env.root, 'assets', 'demo.mp4'), Buffer.from('FAKE_MP4_BYTES'));
    writeFileSync(join(env.root, 'style.css'), '.panel{background:url("./assets/bg.png")}', 'utf8');
    writeFileSync(join(env.root, 'empty.css'), '', 'utf8');

    const html = [
      '<!doctype html><html><head><link rel="stylesheet" href="./style.css"><link rel="stylesheet" href="./empty.css"></head><body>',
      '<div style="background-image: url(\'./assets/bg.png\')"></div>',
      '<img src="./assets/hero.png" srcset="./assets/hero.png 1x, ./assets/hero-2x.png 2x">',
      '<video poster="./assets/hero.png" src="./assets/demo.mp4"></video>',
      '<!-- var(--th-asset-a0) -->',
      '<script>const lit = "var(--th-asset-a0)";</script>',
      '</body></html>',
    ].join('');
    writeFileSync(join(env.root, 'page.html'), html, 'utf8');

    // P0-1 & P0-2: Remote Desktop preferDeferredAssets mode
    const rd = await bundleProjectHtmlPreviewAsync(env.project, 'page.html', {
      isRemote: true,
      preferDeferredAssets: true,
    });
    const rels = (rd.deferredAssets ?? []).map((a) => a.relPath);
    // Relative srcset stripped without registering orphan hero-2x.png; nested CSS bg.png is registered!
    assert.ok(!rd.html.includes('srcset='));
    assert.ok(!rels.includes('assets/hero-2x.png'));
    assert.ok(rels.includes('assets/bg.png'));
    assert.ok(rels.includes('assets/hero.png'));
    assert.ok(rels.includes('assets/demo.mp4'));
    // Video uses independent data-th-deferred-poster & data-th-deferred
    assert.ok(rd.html.includes('data-th-deferred-poster='));
    assert.ok(rd.html.includes('data-th-deferred='));

    const viewId = '33333333-3333-3333-3333-333333333333';
    const rewritten = rewriteDeferredHtmlToProtocolUrls(rd.html, viewId, rd.deferredAssets!);
    // Unquoted url(...) inside style="..." preserves valid HTML attribute quotes.
    assert.ok(
      /style="background-image:\s*url\(tidehand-artifact:\/\/sandbox\/a\/33333333-3333-3333-3333-333333333333\/a\d+\.png\)"/.test(
        rewritten,
      ),
    );
    // Video poster gets .png and src gets .mp4 accurately!
    assert.ok(
      /<video[^>]*poster="tidehand-artifact:\/\/sandbox\/a\/33333333-3333-3333-3333-333333333333\/a\d+\.png"[^>]*src="tidehand-artifact:\/\/sandbox\/a\/33333333-3333-3333-3333-333333333333\/a\d+\.mp4"/.test(
        rewritten,
      ),
    );
    // Comment and <script> literal remain untouched.
    assert.ok(rewritten.includes('<!-- var(--th-asset-a0) -->'));
    assert.ok(rewritten.includes('const lit = "var(--th-asset-a0)";'));
    // Rewritten external CSS has nested bg.png pointing to protocol URL.
    assert.ok(
      /\.panel\{background:url\(tidehand-artifact:\/\/sandbox\/a\/33333333-3333-3333-3333-333333333333\/a\d+\.png\)\}/.test(
        rewritten,
      ),
    );

    // P0-3: Cache anti-resurrection when clearRemoteArtifactCacheForHost fires while fetch is in flight
    let resolveFetch!: (v: { bytes: Buffer; mimeType: string }) => void;
    const inflightPromise = getOrFetchRemoteArtifactAsset({
      hostScope: 'host-X:member-1:v1',
      sha256: 'abc123',
      mimeType: 'image/png',
      fetcher: () =>
        new Promise((r) => {
          resolveFetch = r;
        }),
    });
    clearRemoteArtifactCacheForHost('host-X');
    resolveFetch({ bytes: Buffer.from('SECRET_REVOKED'), mimeType: 'image/png' });
    await inflightPromise;
    assert.equal(getCachedRemoteArtifactAsset('host-X:member-1:v1', 'abc123'), undefined);

    // P0-5: Remote raw HTML > 560 KiB throws FILE_TOO_LARGE instead of returning oversized payload
    writeFileSync(join(env.root, 'giant.html'), `<div>${'x'.repeat(800_000)}</div>`, 'utf8');
    await assert.rejects(
      () => bundleProjectHtmlPreviewAsync(env.project, 'giant.html', { isRemote: true, preferDeferredAssets: true }),
      (err: { code?: string }) => err?.code === 'FILE_TOO_LARGE',
    );

    // P2-3: 0-byte local static asset returns HTTP 200 (Content-Length: 0) and 416 on Range
    writeFileSync(join(env.root, 'zero.js'), '', 'utf8');
    writeFileSync(join(env.root, 'empty-script.html'), '<script src="./zero.js"></script>', 'utf8');
    const prepZero = prepareProjectHtmlProtocolView(env.project, 'empty-script.html');
    registerArtifactView(prepZero.html, undefined, {
      viewId: prepZero.viewId,
      assets: prepZero.assets,
      hostScope: 'local',
    });
    const zeroUrl = prepZero.html.match(/tidehand-artifact:\/\/sandbox\/a\/[a-f0-9-]+\/a\d+\.js/i)?.[0];
    assert.ok(zeroUrl);
    const zeroOk = await handleArtifactRequest(new Request(zeroUrl));
    assert.equal(zeroOk.status, 200);
    assert.equal(zeroOk.headers.get('Content-Length'), '0');
    const zeroRange = await handleArtifactRequest(new Request(zeroUrl, { headers: { Range: 'bytes=0-0' } }));
    assert.equal(zeroRange.status, 416);
  } finally {
    clearArtifactViews();
    clearRemoteArtifactCacheForHost();
    env.cleanup();
  }
});
