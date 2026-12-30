import assert from 'node:assert/strict';
import test from 'node:test';
import { parseProjectWindowRoute, projectWindowRoute, projectWindowRequestError } from './project-window';

test('project window links round trip reserved filename characters once', () => {
  const path = '第一章/100% + #1 & 2?.md';
  const route = projectWindowRoute('p', path, 'remote:17');
  assert.deepEqual(parseProjectWindowRoute(route), { projectId: 'p', path, hostId: 'remote:17' });
  assert.equal(parseProjectWindowRoute(route + '&file=other.md'), undefined);
  assert.equal(parseProjectWindowRoute('projects/p?file=%XY&host=local'), undefined);
  assert.equal(parseProjectWindowRoute('projects/p?file=ok.md&host=%XY'), undefined);
});

test('project window links exclude invalid ids and non-relative paths', () => {
  for (const path of ['../secret', 'docs/..', 'a//b', '/etc/data', 'C:/docs', 'a\\b', 'a\n.md', 'a'.repeat(513)]) {
    assert.equal(parseProjectWindowRoute(projectWindowRoute('p', path, 'local')), undefined);
  }
  for (const id of ['.', '..', 'p/other', 'p?file=x']) {
    assert.equal(parseProjectWindowRoute(projectWindowRoute(id, 'file.md', 'local')), undefined);
  }
});

test('invalid parameter order cannot degrade to a blank window or another host', () => {
  for (const route of [
    'projects/p?x=1&file=notes.md&host=local',
    '#/projects/p?host=local&file=a.md',
    '/projects/p?file=notes.md',
  ]) {
    assert.equal(projectWindowRequestError(route, 'local'), 'INVALID_FIELD');
  }
  assert.equal(projectWindowRequestError('projects/p?file=notes.md&host=remote', 'local'), 'HOST_CHANGED');
  assert.equal(projectWindowRequestError('#/projects/p?file=a.md&host=local', 'local'), undefined);
  assert.equal(projectWindowRequestError(undefined, 'local'), undefined);
  assert.equal(projectWindowRequestError('projects/p', 'local'), undefined);
});
