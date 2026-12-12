import assert from 'node:assert/strict';
import test from 'node:test';
import { allocateAvatarPreset, presetAvatar } from '@tidehand/avatar-kit';
import { flowWithOverviewAvatar, previewNewBotAvatar } from './preview';

test('BOT creation previews the host allocation including archives without overriding a manual choice', () => {
  const archived = { id: 'old', name: 'Old', archived: true, avatar: presetAvatar('breaker') };
  const active = { id: 'new', name: 'New', avatar: presetAvatar('blue-whale') };
  assert.deepEqual(previewNewBotAvatar([], []), presetAvatar('breaker'));
  assert.deepEqual(previewNewBotAvatar([], [archived]), presetAvatar('blue-whale'));
  assert.deepEqual(previewNewBotAvatar([active], [archived]), allocateAvatarPreset('bot', [active, archived]));
  const manual = presetAvatar('panda');
  assert.equal(previewNewBotAvatar([active], [archived], manual), manual);
});

test('same-version overview refresh replaces only the open Flow badge and preserves detail and draft inputs', () => {
  const detail = { id: 'daily', name: 'Daily', version: 4, goal: 'Digest', avatar: presetAvatar('route') };
  const overview = { ...detail, name: 'Other', goal: '', avatar: presetAvatar('timer') };
  assert.deepEqual(flowWithOverviewAvatar(detail, overview), { ...detail, avatar: overview.avatar });
  assert.deepEqual(detail.avatar, presetAvatar('route'));
  assert.equal(flowWithOverviewAvatar(detail, undefined), detail);
  assert.equal(flowWithOverviewAvatar(detail, { ...overview, avatar: undefined }), detail);
  assert.equal(flowWithOverviewAvatar(detail, { ...overview, id: 'other' }), detail);
  assert.equal(flowWithOverviewAvatar(detail, { ...overview, version: 3 }), detail);
  assert.equal(flowWithOverviewAvatar(null, overview), null);
});
