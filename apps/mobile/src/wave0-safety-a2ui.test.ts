import assert from 'node:assert/strict';
import test from 'node:test';
import { ARTIFACT_SANDBOX_CSP, resolveActionPayload, setPointer } from '@tidehand/remote-protocol';
import {
  buildSandboxedArtifactHtml,
  extractMobileA2uiCardSpec,
  MOBILE_ARTIFACT_CSP,
} from './features/attention/attentionStore';
import { ensureForegroundNotificationHandler } from './features/notifications/notificationRuntime';

test('Mobile artifact sandbox shares full Desktop zero-egress CSP directives', () => {
  assert.equal(MOBILE_ARTIFACT_CSP, ARTIFACT_SANDBOX_CSP);
  const html = buildSandboxedArtifactHtml('<div>hello</div>');
  assert.ok(html.includes("worker-src 'none'"));
  assert.ok(html.includes("webrtc 'block'"));
  assert.ok(html.includes('font-src data:'));
  assert.ok(html.includes('media-src data:'));
  assert.ok(html.includes("style-src 'unsafe-inline' data:"));
  assert.ok(html.includes('SANDBOX_EGRESS_BLOCKED'));
});

test('Mobile A2UI parser resolves arbitrary JSON Pointers, v0.8 contents, beginRendering order, and action.context', () => {
  const spec = extractMobileA2uiCardSpec(
    {
      id: 'blk-1',
      kind: 'a2ui',
      messages: [
        { createSurface: { surfaceId: 'surf-deploy', title: 'Release Approval' } },
        {
          surfaceUpdate: {
            components: [
              {
                id: 'btnApprove',
                component: {
                  Button: {
                    label: { literalString: 'Ship It' },
                    primary: true,
                    action: {
                      name: 'ship',
                      context: {
                        targetEnv: { path: '/form/env' },
                        note: { path: '/fields/note' },
                      },
                    },
                  },
                },
              },
              {
                id: 'noteField',
                component: {
                  TextField: {
                    label: { literalString: 'Note' },
                    text: { path: '/fields/note' },
                  },
                },
              },
              {
                id: 'envField',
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
                    children: { explicitList: ['envField', 'noteField', 'btnApprove'] },
                  },
                },
              },
            ],
          },
        },
        { beginRendering: { surfaceId: 'surf-deploy', root: 'root' } },
        {
          dataModelUpdate: {
            path: '/form',
            contents: [{ key: 'env', valueString: 'staging' }],
          },
        },
        {
          updateDataModel: {
            path: '/fields/note',
            value: 'canary ok',
          },
        },
      ],
    },
    'Submit',
  );

  assert.equal(spec.surfaceId, 'surf-deploy');
  assert.equal(spec.title, 'Release Approval');
  // Respects beginRendering tree order (`envField` before `noteField`, even though `noteField` appeared earlier).
  assert.deepEqual(
    spec.fields.map((f) => f.id),
    ['form/env', 'note'],
  );
  assert.equal(spec.initialValues['form/env'], 'staging');
  assert.equal(spec.initialValues.note, 'canary ok');
  assert.equal(spec.fields[0]?.bindingPath, '/form/env');
  assert.equal(spec.fields[1]?.bindingPath, '/fields/note');

  const btn = spec.actions[0]!;
  assert.ok(btn.rawActionSpec);
  const updatedModel = setPointer(spec.dataModel ?? {}, '/form/env', 'prod');
  const payload = resolveActionPayload(btn.rawActionSpec!, spec.surfaceId, btn.sourceComponentId, updatedModel);
  assert.deepEqual(payload.context, { targetEnv: 'prod', note: 'canary ok' });
});

test('ensureForegroundNotificationHandler is safe and non-throwing in Node test runtime', () => {
  assert.equal(typeof ensureForegroundNotificationHandler(), 'boolean');
});
