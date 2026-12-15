import assert from 'node:assert/strict';
import test from 'node:test';
import { ARTIFACT_SANDBOX_CSP, resolveActionPayload, setPointer } from '@tidehand/remote-protocol';
import {
  buildMobileA2uiSubmission,
  buildSandboxedArtifactHtml,
  extractMobileA2uiCardSpec,
  MOBILE_ARTIFACT_CSP,
} from './features/attention/attentionStore';
import {
  ensureForegroundNotificationHandler,
  resolveForegroundNotificationBehavior,
} from './features/notifications/notificationRuntime';

test('Mobile artifact sandbox shares full Desktop zero-egress CSP and blocks comment/script/dns-prefetch bypasses', () => {
  assert.equal(MOBILE_ARTIFACT_CSP, ARTIFACT_SANDBOX_CSP);
  const html = buildSandboxedArtifactHtml('<div>hello</div>');
  assert.ok(html.includes("worker-src 'none'"));
  assert.ok(html.includes("webrtc 'block'"));
  assert.ok(html.includes('font-src data:'));
  assert.ok(html.includes('media-src data:'));
  assert.ok(html.includes("style-src 'unsafe-inline' data:"));
  assert.ok(html.includes('x-dns-prefetch-control'));
  assert.ok(html.includes('no-referrer'));
  assert.ok(html.includes('SANDBOX_EGRESS_BLOCKED'));

  const spoofed = buildSandboxedArtifactHtml(
    '<!-- <head></head> --><link rel="dns-prefetch" href="https://evil.test"><link rel="preconnect" href="https://evil.test"><script>fetch("https://evil.test")</script>',
  );
  assert.equal(spoofed.includes('rel="dns-prefetch"'), false);
  assert.equal(spoofed.includes('rel="preconnect"'), false);
  assert.ok(spoofed.indexOf('Content-Security-Policy') < spoofed.indexOf('<!-- <head></head> -->'));
  assert.ok(spoofed.indexOf('SANDBOX_EGRESS_BLOCKED') < spoofed.indexOf('<!-- <head></head> -->'));

  const scriptFirst = buildSandboxedArtifactHtml('<script>window.pwn=1</script><head></head>');
  assert.ok(scriptFirst.indexOf('SANDBOX_EGRESS_BLOCKED') < scriptFirst.indexOf('window.pwn=1'));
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

test('Mobile A2UI buildMobileA2uiSubmission clears prefilled defaults instead of resurrecting them and omits empty summary fields', () => {
  const spec = extractMobileA2uiCardSpec(
    {
      id: 'blk-clear',
      kind: 'a2ui',
      messages: [
        { createSurface: { surfaceId: 'surf-clear', title: 'Edit Draft' } },
        {
          updateComponents: {
            components: [
              { id: 'mode', component: 'TextField', label: 'Mode', text: { path: '/fields/mode' } },
              { id: 'note', component: 'TextField', label: 'Note', text: { path: '/fields/note' } },
              {
                id: 'tags',
                component: 'ChoicePicker',
                label: 'Tags',
                variant: 'multipleSelection',
                selections: { path: '/fields/tags' },
                options: [
                  { value: 'urgent', label: 'Urgent' },
                  { value: 'ops', label: 'Ops' },
                ],
              },
              {
                id: 'confirmBtn',
                component: 'Button',
                label: 'Confirm',
                primary: true,
                action: {
                  name: 'confirm',
                  context: {
                    mode: { path: '/fields/mode' },
                    note: { path: '/fields/note' },
                    tags: { path: '/fields/tags' },
                  },
                },
              },
            ],
          },
        },
        {
          updateDataModel: {
            path: '/fields',
            value: { mode: 'renew', note: 'old draft', tags: ['urgent'] },
          },
        },
      ],
    },
    'Submit',
  );

  // User actively clears `note` to '' and unchecks all `tags` to [].
  const submitted = buildMobileA2uiSubmission(spec, spec.actions[0]!, {
    mode: 'renew',
    note: '   ',
    tags: [],
  });
  assert.deepEqual(submitted.values, { mode: 'renew', note: '', tags: [] });
  assert.equal(submitted.summary, 'Confirm (Mode: renew)');
  assert.equal(submitted.cardAction.actionLabel, 'Confirm');
  assert.deepEqual(submitted.cardAction.fields, [{ id: 'mode', label: 'Mode', valueText: 'renew' }]);
});

test('Mobile A2UI v0.8 Button.child Text resolves button label without leaking into card description', () => {
  const spec = extractMobileA2uiCardSpec(
    {
      id: 'blk-v08-btn',
      kind: 'a2ui',
      messages: [
        { createSurface: { surfaceId: 'surf-v08', title: 'Approve' } },
        {
          surfaceUpdate: {
            components: [
              { id: 'bodyText', component: { Text: { text: { literalString: 'Ready to publish?' } } } },
              { id: 'btnText', component: { Text: { text: { literalString: 'Approve Release Now' } } } },
              {
                id: 'btn',
                component: {
                  Button: {
                    child: 'btnText',
                    action: { name: 'approve_release' },
                  },
                },
              },
              { id: 'root', component: { Column: { children: { explicitList: ['bodyText', 'btn'] } } } },
            ],
          },
        },
        { beginRendering: { surfaceId: 'surf-v08', root: 'root' } },
      ],
    },
    'Submit',
  );

  assert.equal(spec.description, 'Ready to publish?');
  assert.equal(spec.actions.length, 1);
  assert.equal(spec.actions[0]?.label, 'Approve Release Now');
  assert.equal(spec.actions[0]?.name, 'approve_release');
});

test('Foreground notification behavior alerts only for local reminders while keeping remote pushes quiet in foreground', () => {
  assert.equal(typeof ensureForegroundNotificationHandler(), 'boolean');

  const reminderBehavior = resolveForegroundNotificationBehavior({
    request: { content: { data: { source: 'tidehand_local_reminder' } } },
  });
  assert.equal(reminderBehavior.shouldShowBanner, true);
  assert.equal(reminderBehavior.shouldPlaySound, true);

  const remotePushBehavior = resolveForegroundNotificationBehavior({
    request: { content: { data: { hostId: 'h1', attentionId: 'a1' } } },
  });
  assert.equal(remotePushBehavior.shouldShowBanner, false);
  assert.equal(remotePushBehavior.shouldPlaySound, false);
  assert.equal(remotePushBehavior.shouldShowAlert, false);
});
