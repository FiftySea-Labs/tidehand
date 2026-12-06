import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ARTIFACT_SANDBOX_CSP,
  buildA2uiSurface,
  buildSandboxedArtifactDocument,
  getPointer,
  isHighRiskAttentionDetails,
  orderedSurfaceComponents,
  parseAskUserQuestions,
  resolveActionPayload,
  sensitiveBadgeKey,
  setPointer,
} from './index';

test('artifact-sandbox enforces unified zero-egress CSP and device surface lockdown', () => {
  for (const directive of [
    "default-src 'none'",
    "script-src 'unsafe-inline'",
    "style-src 'unsafe-inline' data:",
    'img-src data:',
    'font-src data:',
    'media-src data:',
    "connect-src 'none'",
    "worker-src 'none'",
    "frame-src 'none'",
    "object-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
    "webrtc 'block'",
  ]) {
    assert.ok(ARTIFACT_SANDBOX_CSP.includes(directive), `CSP missing directive: ${directive}`);
  }

  const doc = buildSandboxedArtifactDocument('<html><head><title>x</title></head><body>Hi</body></html>');
  assert.ok(doc.includes(`content="${ARTIFACT_SANDBOX_CSP}"`));
  assert.ok(doc.includes('x-dns-prefetch-control'));
  assert.ok(doc.includes('name="referrer" content="no-referrer"'));
  assert.ok(doc.includes('SANDBOX_EGRESS_BLOCKED'));
  assert.ok(doc.includes('RTCPeerConnection'));
  assert.ok(doc.includes('HTMLIFrameElement'));

  // Regression: HTML comment `<head>` spoofing, prepended `<script><head>`, and `<link rel="dns-prefetch">`.
  const commentPayload =
    '<!-- <head></head> --><link rel="dns-prefetch" href="https://attacker.test"><script>fetch("https://attacker.test")</script>';
  const sandboxedComment = buildSandboxedArtifactDocument(commentPayload);
  assert.equal(sandboxedComment.includes('rel="dns-prefetch"'), false);
  assert.equal(sandboxedComment.includes('https://attacker.test">'), false);
  const cspPos = sandboxedComment.indexOf('Content-Security-Policy');
  const guardPos = sandboxedComment.indexOf('SANDBOX_EGRESS_BLOCKED');
  const commentPos = sandboxedComment.indexOf('<!-- <head></head> -->');
  assert.ok(cspPos > 0 && cspPos < commentPos, 'CSP must precede untrusted HTML comment');
  assert.ok(guardPos > cspPos && guardPos < commentPos, 'Egress guard script must precede untrusted HTML comment');

  const scriptFirstPayload = '<script>window.evil=1;</script><head><title>x</title></head>';
  const sandboxedScriptFirst = buildSandboxedArtifactDocument(scriptFirstPayload);
  assert.ok(
    sandboxedScriptFirst.indexOf('SANDBOX_EGRESS_BLOCKED') < sandboxedScriptFirst.indexOf('window.evil=1'),
    'Egress guard script must execute before any prepended untrusted <script>',
  );
});

test('a2ui engine folds v0.8 contents, v0.9 pointers, beginRendering order, and prototype guards', () => {
  const surface = buildA2uiSurface([
    { createSurface: { surfaceId: 's-1', title: 'Deploy Plan' } },
    {
      surfaceUpdate: {
        components: [
          {
            id: 'submitBtn',
            component: {
              Button: {
                label: { literalString: 'Deploy' },
                action: {
                  name: 'deploy',
                  context: [
                    { key: 'env', value: { path: '/form/env' } },
                    { key: 'tag', value: { path: '/meta/tag' } },
                  ],
                },
              },
            },
          },
          {
            id: 'envInput',
            component: {
              TextField: {
                label: { literalString: 'Environment' },
                text: { path: '/form/env' },
              },
            },
          },
          {
            id: 'root',
            component: {
              Column: {
                children: { explicitList: ['envInput', 'submitBtn'] },
              },
            },
          },
        ],
      },
    },
    { beginRendering: { surfaceId: 's-1', root: 'root' } },
    {
      dataModelUpdate: {
        path: '/form',
        contents: [{ key: 'env', valueString: 'staging' }],
      },
    },
    {
      updateDataModel: {
        path: '/meta/tag',
        value: 'v1.2.3',
      },
    },
  ]);

  assert.equal(surface.surfaceId, 's-1');
  assert.equal(surface.title, 'Deploy Plan');
  assert.equal(surface.rootId, 'root');
  assert.equal(getPointer(surface.dataModel, '/form/env'), 'staging');
  assert.equal(getPointer(surface.dataModel, '/meta/tag'), 'v1.2.3');

  const ordered = orderedSurfaceComponents(surface).map((n) => n.id);
  assert.deepEqual(ordered, ['root', 'envInput', 'submitBtn']);

  // Prototype pollution & prototype-chain read guards must reject unsafe segments.
  assert.equal(getPointer({}, '/constructor'), undefined);
  assert.equal(getPointer({}, '/toString'), undefined);
  assert.equal(getPointer({}, '/__proto__'), undefined);
  assert.equal(getPointer({}, '/prototype'), undefined);
  const guarded = setPointer(surface.dataModel, '/__proto__/polluted', true);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  assert.equal(guarded, surface.dataModel);

  const updated = setPointer(surface.dataModel, '/form/env', 'production');
  assert.equal(getPointer(surface.dataModel, '/form/env'), 'staging');
  assert.equal(getPointer(updated, '/form/env'), 'production');

  const btnAction = surface.components.get('submitBtn')!.props.action as Record<string, unknown>;
  const resolved = resolveActionPayload(btnAction, surface.surfaceId, 'submitBtn', updated);
  assert.equal(resolved.name, 'deploy');
  assert.deepEqual(resolved.context, { env: 'production', tag: 'v1.2.3' });
});

test('shared attention helpers classify high-risk details, normalize ask_user questions, and map sensitive badges', () => {
  assert.equal(isHighRiskAttentionDetails({ destructive: true }), true);
  assert.equal(isHighRiskAttentionDetails({ riskLevel: 'low', toolName: 'run_shell' }), false);
  assert.equal(isHighRiskAttentionDetails({ toolName: 'run_shell' }), true);
  assert.equal(isHighRiskAttentionDetails({ toolName: 'read_file' }), false);

  const questions = parseAskUserQuestions([
    {
      question: 'Pick target?',
      options: [
        { value: 'a', label: 'Alpha' },
        { value: '', label: 'Invalid' },
      ],
      allowOther: true,
    },
    { question: '   ' },
  ]);
  assert.equal(questions.length, 1);
  assert.equal(questions[0]?.id, 'q1');
  assert.equal(questions[0]?.type, 'single_select');
  assert.equal(questions[0]?.options?.length, 1);
  assert.equal(questions[0]?.allowOther, true);

  assert.equal(sensitiveBadgeKey('password'), 'attention.ui.sensitivePassword');
  assert.equal(sensitiveBadgeKey('vault_secret'), 'attention.ui.sensitiveVault');
  assert.equal(sensitiveBadgeKey('localhost'), 'attention.ui.sensitiveLocalhost');
});
