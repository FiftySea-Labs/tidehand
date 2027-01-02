import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createDomains } from './index';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import {
  ARTIFACT_SANDBOX_CSP,
  ARTIFACT_SCHEME,
  buildSandboxedArtifactDocument,
  clearArtifactViews,
  handleArtifactRequest,
  MAX_ARTIFACT_BYTES,
  registerArtifactView,
} from '../desktop/artifact-sandbox';
import {
  computeAdaptiveStrokeWidth,
  formatAnnotationPromptHint,
  sanitizeAnnotationItems,
  summarizeAnnotationRegions,
  type ImageAnnotationItem,
} from '../../shared/image-annotation';
import { buildHtmlArtifactThemeCss, buildHtmlArtifactThemePayload } from '../../renderer/theme/rich-bridge';
import { DEFAULT_APPEARANCE_PREFERENCE, resolveAppearanceTokens } from '../../shared/appearance';
import type { Data, HostError, Models, Run } from '../../shared/host';

function makeHarness(root: string, executeImpl: Models['execute']) {
  const store = openWorkspace(root);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, root);
  const models: Models = {
    handlers: {},
    execute: executeImpl,
    steerCapability: () => 'queue-only',
  };
  runtime.configure(domains, models);
  runtime.resume();
  return {
    store,
    runtime,
    domains,
    cleanup: async () => {
      await runtime.shutdown();
      await domains.close();
      store.close();
    },
  };
}

async function waitRunTerminal(runtime: ReturnType<typeof createRuntime>, runId: string): Promise<Run> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const row = runtime.runs.get(runId);
    if (row && ['succeeded', 'partial', 'failed', 'cancelled', 'interrupted'].includes(row.status)) {
      return row;
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out waiting for run ${runId}`);
}

test('HTML artifact sandbox enforces zero-egress CSP, DEVICE_SURFACE_GUARD, size limit, and LRU cap', async () => {
  clearArtifactViews();

  // 1. Document builder unconditionally prepends doctype, CSP meta, sanitized theme CSS, and WebRTC/iframe guard.
  const hostile = '<!-- <head></head> --><div id="app">Hello</div><script>window.x = 1;</script>';
  const doc = buildSandboxedArtifactDocument(hostile, ':root{--th-bg:#ffffff;}');
  assert.ok(doc.startsWith('<!doctype html>\n'));
  assert.ok(doc.includes(`content="${ARTIFACT_SANDBOX_CSP}"`));
  assert.ok(doc.includes("connect-src 'none'"));
  assert.ok(doc.includes('img-src data:'));
  assert.ok(doc.includes("webrtc 'block'"));
  assert.ok(doc.includes('RTCPeerConnection'));
  assert.ok(doc.includes('HTMLIFrameElement.prototype'));
  assert.ok(doc.includes('--th-bg:#ffffff;'));
  assert.ok(doc.indexOf('RTCPeerConnection') < doc.indexOf('window.x = 1;'));

  // Unsafe theme CSS breakout attempts are stripped.
  const escapedDoc = buildSandboxedArtifactDocument('<p>Safe</p>', '</style><script>alert(1)</script>');
  assert.ok(!escapedDoc.includes('alert(1)'));
  const importDoc = buildSandboxedArtifactDocument('<p>Safe</p>', '@import url("https://evil.example/a.css");');
  assert.ok(!importDoc.includes('evil.example'));

  // Standalone SVG wraps nicely.
  const svgDoc = buildSandboxedArtifactDocument('<svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>');
  assert.ok(svgDoc.includes('place-items:center'));

  // 2. Register and serve over isolated tidehand-artifact://sandbox/ origin.
  const registered = registerArtifactView('<main>Chart</main>', ':root{--th-accent:#c23e28;}');
  assert.ok(registered.url.startsWith(`${ARTIFACT_SCHEME}://sandbox/`));
  assert.ok(registered.url.endsWith('.html'));

  const res = await handleArtifactRequest(new Request(registered.url));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Content-Security-Policy'), ARTIFACT_SANDBOX_CSP);
  assert.equal(res.headers.get('Referrer-Policy'), 'no-referrer');
  assert.equal(res.headers.get('X-Content-Type-Options'), 'nosniff');
  const body = await res.text();
  assert.ok(body.includes('<main>Chart</main>'));

  // Wrong host or unknown UUID returns 404.
  assert.equal(
    (await handleArtifactRequest(new Request(`${ARTIFACT_SCHEME}://other/${registered.id}.html`))).status,
    404,
  );
  assert.equal(
    (await handleArtifactRequest(new Request(`${ARTIFACT_SCHEME}://sandbox/00000000-0000-0000-0000-000000000000.html`)))
      .status,
    404,
  );

  // Size limit enforcement (> MAX_ARTIFACT_BYTES rejected).
  const oversized = '<div>' + 'x'.repeat(MAX_ARTIFACT_BYTES + 100) + '</div>';
  assert.throws(
    () => registerArtifactView(oversized),
    (err: HostError) => err.code === 'ARTIFACT_TOO_LARGE',
  );

  // LRU eviction caps stored views.
  const first = registerArtifactView('<p>first</p>');
  for (let i = 0; i < 65; i++) registerArtifactView(`<p>view-${i}</p>`);
  assert.equal((await handleArtifactRequest(new Request(first.url))).status, 404);

  // Theme bridge emits --th-* variables cleanly for Light and Dark modes.
  const darkSnapshot = resolveAppearanceTokens(
    { ...DEFAULT_APPEARANCE_PREFERENCE, mode: 'dark' },
    { dark: true, highContrast: false, reducedMotion: false },
    [],
  );
  const payload = buildHtmlArtifactThemePayload(darkSnapshot);
  assert.equal(payload.colorScheme, 'dark');
  assert.ok(payload.variables['--th-bg']);
  assert.ok(payload.variables['--th-fg']);
  assert.ok(payload.variables['--th-accent']);
  const css = buildHtmlArtifactThemeCss(darkSnapshot);
  assert.ok(css.includes('color-scheme:dark'));
  assert.ok(css.includes('--th-bg:'));

  clearArtifactViews();
});

test('render_html_preview tool emits html_artifact UiBlock on run and assistant message with size guard', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-batch-b-html-'));
  let sawRenderTool = false;
  let oversizedError = '';
  const harness = makeHarness(dir, async (execution) => {
    sawRenderTool = (execution.prepared.tools ?? []).some((t) => t.name === 'render_html_preview');
    await execution.callTool('attempt-1', 'call-render-1', 'render_html_preview', {
      title: 'Revenue Calculator',
      html: '<div style="padding:16px"><h1>MRR</h1><p id="val">$12,400</p></div>',
      height: 320,
    });
    try {
      await execution.callTool('attempt-1', 'call-render-too-big', 'render_html_preview', {
        title: 'Too Big',
        html: '<div>' + 'a'.repeat(MAX_ARTIFACT_BYTES + 20) + '</div>',
      });
    } catch (err) {
      oversizedError = err instanceof Error ? err.message : String(err);
    }
    return { text: 'Interactive revenue calculator rendered above.' };
  });

  try {
    const bot = harness.domains.handlers['bots.save']({ name: 'VisualBot', role: 'Build offline HTML previews' }) as {
      id: string;
    };
    const sent = harness.domains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'req-html-1',
      text: 'Build a small interactive MRR calculator',
    }) as { sessionId: string; runId: string };

    const settled = await waitRunTerminal(harness.runtime, sent.runId);
    assert.equal(settled.status, 'succeeded');
    assert.equal(sawRenderTool, true);
    assert.ok(oversizedError.includes('INVALID_TOOL_INPUT') || oversizedError.includes('ARTIFACT_TOO_LARGE'));
    assert.equal(settled.uiBlocks?.length, 1);
    const block = settled.uiBlocks?.[0];
    assert.equal(block?.kind, 'html_artifact');
    if (block?.kind === 'html_artifact') {
      assert.equal(block.title, 'Revenue Calculator');
      assert.equal(block.height, 320);
      assert.ok(block.html.includes('$12,400'));
    }

    // Persisted assistant message carries the same html_artifact UiBlock.
    const page = harness.domains.handlers['conversations.page']({
      botId: bot.id,
      sessionId: sent.sessionId,
      limit: 10,
    }) as { items: Array<{ role: string; uiBlocks?: Array<{ kind: string; title?: string }> }> };
    const assistant = page.items.find((m) => m.role === 'assistant');
    assert.equal(assistant?.uiBlocks?.length, 1);
    assert.equal(assistant?.uiBlocks?.[0]?.kind, 'html_artifact');
    assert.equal(assistant?.uiBlocks?.[0]?.title, 'Revenue Calculator');
  } finally {
    await harness.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Image annotation geometry, clustering, and attachment prompt coordinate injection stay non-destructive', async () => {
  // 1. Adaptive stroke width stays >= 3px after 1568px downscale on tall mobile/web screenshots.
  const std = computeAdaptiveStrokeWidth(1200, 800);
  assert.equal(std.primaryWidth, 4);
  assert.equal(std.outlineWidth, 7.2);

  const tall = computeAdaptiveStrokeWidth(1080, 4800);
  assert.ok(tall.primaryWidth >= 9, `Expected tall screenshot primaryWidth >= 9, got ${tall.primaryWidth}`);
  assert.ok(tall.outlineWidth > tall.primaryWidth * 1.7);

  // 2. Sanitization clamps coords and enforces limits.
  const sanitized = sanitizeAnnotationItems([
    { id: 'r1', kind: 'rect', color: 'red', x0: -0.2, y0: 0.2, x1: 0.45, y1: 0.35 },
    { id: 't1', kind: 'text', color: 'red', x: 0.46, y: 0.28, text: '价格折行了' },
    { id: 'a1', kind: 'arrow', color: 'cobalt', x0: 0.7, y0: 0.72, x1: 0.88, y1: 0.84 },
    { id: 'bad', kind: 'freehand', color: 'amber', points: [{ x: 0.1, y: 0.1 }] },
    { id: 'empty-text', kind: 'text', color: 'red', x: 0.5, y: 0.5, text: '   ' },
  ]);
  assert.equal(sanitized.length, 3);
  assert.equal(sanitized[0]?.kind, 'rect');
  if (sanitized[0]?.kind === 'rect') assert.equal(sanitized[0].x0, 0);

  // 3. Spatial clustering merges adjacent rect + text into region #1, keeps distant arrow as region #2.
  const summary = summarizeAnnotationRegions(sanitized as ImageAnnotationItem[]);
  assert.equal(summary.count, 3);
  assert.equal(summary.regions.length, 2);
  assert.deepEqual(summary.regions[0]?.notes, ['价格折行了']);
  assert.ok((summary.regions[0]?.y0 ?? 1) < (summary.regions[1]?.y0 ?? 0));

  const hint = formatAnnotationPromptHint('checkout-annotated.png', summary);
  assert.ok(hint.includes('checkout-annotated.png'));
  assert.ok(hint.includes('2 user-marked regions'));
  assert.ok(hint.includes('价格折行了'));
  assert.ok(hint.includes('x 0.70-0.88, y 0.72-0.84'));

  // 4. Attachments store persists original untouched and injects coordinate hint on annotated copy.
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-batch-b-ann-'));
  let capturedPrompt = '';
  const harness = makeHarness(dir, async (execution) => {
    capturedPrompt = execution.prepared.messages.map((m) => m.content).join('\n');
    return { text: 'Fixed price wrap.' };
  });
  try {
    const bot = harness.domains.handlers['bots.save']({ name: 'DesignBot', role: 'Inspect UI screenshots' }) as {
      id: string;
    };
    const tinyPngBase64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=';

    const original = harness.domains.handlers['attachments.stageFromData']({
      botId: bot.id,
      name: 'checkout.png',
      mimeType: 'image/png',
      base64: tinyPngBase64,
    }) as Data;

    const annotated = harness.domains.handlers['attachments.stageFromData']({
      botId: bot.id,
      name: 'checkout-annotated.png',
      mimeType: 'image/png',
      base64: tinyPngBase64,
      originalAttachmentId: original.id,
      annotationSummary: summary,
    }) as Data;

    assert.equal(annotated.originalAttachmentId, original.id);
    assert.deepEqual(annotated.annotationSummary, summary);

    // Original remains untouched without annotationSummary.
    const origRead = harness.domains.handlers['attachments.read']({ botId: bot.id, attachmentId: original.id }) as {
      meta: Data;
    };
    assert.equal(origRead.meta.annotationSummary, undefined);

    const sent = harness.domains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'req-ann-1',
      text: '请修复标注区域的问题',
      attachmentIds: [annotated.id as string],
    }) as { runId: string };
    const done = await waitRunTerminal(harness.runtime, sent.runId);
    assert.equal(done.status, 'succeeded');
    assert.ok(capturedPrompt.includes('[Annotated image "checkout-annotated.png"'));
    assert.ok(capturedPrompt.includes('价格折行了'));
  } finally {
    await harness.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});
