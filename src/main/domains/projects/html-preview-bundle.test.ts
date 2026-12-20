import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
  clearArtifactViews,
  handleArtifactRequest,
  MAX_ARTIFACT_BYTES,
  registerArtifactView,
} from '../../desktop/artifact-sandbox';
import { projectRemoteResult } from '../../remote/projector';
import { buildProjectExportHtmlFromDisk } from './export';
import {
  bundleProjectHtmlPreview,
  bundleWorkspaceHtmlPreview,
  MAX_HTML_PREVIEW_INLINED_ASSETS,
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

test('artifact-sandbox serves matching HTTP CSP header for default vs ephemeral allowExternalAssets and supports >512KB HTML', () => {
  clearArtifactViews();
  try {
    const bigHtml = `<div>${'x'.repeat(700_000)}</div>`;
    assert.ok(Buffer.byteLength(bigHtml, 'utf8') < MAX_ARTIFACT_BYTES);
    const defaultReg = registerArtifactView(bigHtml);
    const defaultRes = handleArtifactRequest(new Request(defaultReg.url));
    assert.equal(defaultRes.status, 200);
    assert.equal(defaultRes.headers.get('Content-Security-Policy'), ARTIFACT_SANDBOX_CSP);

    const extReg = registerArtifactView('<p>External opt-in</p>', undefined, { allowExternalAssets: true });
    const extRes = handleArtifactRequest(new Request(extReg.url));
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
