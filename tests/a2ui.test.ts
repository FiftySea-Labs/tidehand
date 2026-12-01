import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildA2uiSurface,
  parseA2uiText,
  resolveActionPayload,
  resolveBoundValue,
  setPointer,
} from '../src/renderer/shared/execution/a2ui';

test('A2UI parser handles v0.8 JSONL envelopes, JSON Pointer mutations, and userAction resolution', () => {
  const jsonl = [
    JSON.stringify({
      surfaceUpdate: {
        surfaceId: 'deploy-form',
        components: [
          { id: 'root', component: { Column: { children: { explicitList: ['title', 'confirmBtn'] } } } },
          { id: 'title', component: { Text: { text: { literalString: 'Deploy Release' }, usageHint: 'h2' } } },
          {
            id: 'confirmBtn',
            component: {
              Button: {
                primary: true,
                label: { literalString: 'Ship now' },
                action: {
                  name: 'ship_release',
                  context: [
                    { key: 'env', value: { path: '/target/env' } },
                    { key: 'dryRun', value: { literalBoolean: false } },
                  ],
                },
              },
            },
          },
        ],
      },
    }),
    JSON.stringify({
      dataModelUpdate: {
        surfaceId: 'deploy-form',
        path: '/target',
        contents: [{ key: 'env', valueString: 'staging' }],
      },
    }),
    JSON.stringify({ beginRendering: { surfaceId: 'deploy-form', root: 'root' } }),
  ].join('\n');

  const envelopes = parseA2uiText(jsonl);
  assert.equal(envelopes.length, 3);

  const surface = buildA2uiSurface(envelopes);
  assert.equal(surface.surfaceId, 'deploy-form');
  assert.equal(surface.rootId, 'root');
  assert.equal(resolveBoundValue({ path: '/target/env' }, surface.dataModel), 'staging');

  const updatedModel = setPointer(surface.dataModel, '/target/env', 'production');
  const btn = surface.components.get('confirmBtn')!;
  const action = resolveActionPayload(
    btn.props.action as Record<string, unknown>,
    surface.surfaceId,
    btn.id,
    updatedModel,
  );
  assert.equal(action.name, 'ship_release');
  assert.deepEqual(action.context, { env: 'production', dryRun: false });

  // Prototype pollution guard
  const safe = setPointer({}, '/__proto__/polluted', true);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  assert.deepEqual(safe, {});
});

test('A2UI parser handles v0.9 createSurface + updateComponents + updateDataModel', () => {
  const envelopes = parseA2uiText(
    JSON.stringify([
      { createSurface: { surfaceId: 'triage', title: 'Issue Triage', root: 'root' } },
      {
        updateComponents: {
          surfaceId: 'triage',
          components: [
            { id: 'root', component: 'Column', children: ['prio'] },
            {
              id: 'prio',
              component: 'MultipleChoice',
              label: 'Priority',
              selections: { path: '/priority' },
              options: [{ value: 'p0', label: 'P0' }],
            },
          ],
        },
      },
      { updateDataModel: { surfaceId: 'triage', path: '/priority', value: ['p0'] } },
    ]),
  );

  const surface = buildA2uiSurface(envelopes);
  assert.equal(surface.title, 'Issue Triage');
  assert.equal(surface.components.get('prio')?.type, 'MultipleChoice');
  assert.deepEqual(resolveBoundValue({ path: '/priority' }, surface.dataModel), ['p0']);
});
