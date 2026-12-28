import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { expandRedactedHomePath, isHardBlockedPreviewPath } from '../../src/main/policy/preview-path-policy';
import {
  rewriteProjectLinksInMarkdown,
  rewriteWorkspaceLinksInMarkdown,
} from '../../src/main/remote/project-link-rewrite';
import { projectRemoteResult } from '../../src/main/remote/projector';
import { arb, assertProperty } from './pbt-engine';

describe('PBT: Security, Path Containment & Remote Projection (PROP_SECURITY_PATH_POLICY + PROP_REMOTE_ACL_AND_LINK_REWRITE)', () => {
  it('PROP-SEC-01: projectRemoteResult never leaks STRIPPED_KEYS at any nesting depth (0..35)', () => {
    const secretKeys = [
      'apiKey',
      'api_key',
      'secret',
      'secretId',
      'password',
      'accessToken',
      'refreshToken',
      'filePath',
      'localPath',
      'dataRoot',
      'cwd',
      'env',
    ] as const;

    assertProperty(
      'projectRemoteResult strips secrets at arbitrary nesting depth',
      arb.record({
        depth: arb.integer(0, 35),
        key: arb.constantFrom(...secretKeys),
        token: arb.string({ minLength: 8, maxLength: 20, alphabet: 'abcdefghijklmnopqrstuvwxyz0123456789' }),
      }),
      ({ depth, key, token }) => {
        const sentinel = `SENSITIVE_VAL_${token}`;
        let payload: Record<string, unknown> = { [key]: sentinel, benign: 'ok' };
        for (let i = 0; i < depth; i += 1) {
          payload = { nested: payload };
        }
        const projected = projectRemoteResult('arbitrary.action', payload);
        const serialized = JSON.stringify(projected) ?? '';
        assert.equal(
          serialized.includes(sentinel),
          false,
          `Leaked ${key} at depth=${depth}: ${serialized.slice(0, 200)}`,
        );
      },
      { runs: 250, seed: 101 },
    );
  });

  it('PROP-SEC-02: expandRedactedHomePath rejects all forward/backslash ".." traversals and cross-OS families', () => {
    const segArb = arb.constantFrom('docs', 'sub', '..', 'a..b', 'reports', 'file.md');
    const sepArb = arb.constantFrom('/', '\\');
    assertProperty(
      'expandRedactedHomePath traversal & family isolation',
      arb.record({
        family: arb.constantFrom('mac', 'linux', 'win'),
        hostHome: arb.constantFrom('/Users/alice', '/home/bob', 'C:\\Users\\carol', 'D:\\Users\\dave'),
        segs: arb.array(segArb, { minLength: 1, maxLength: 6 }),
        sep: sepArb,
      }),
      ({ family, hostHome, segs, sep }) => {
        const prefix = family === 'mac' ? '/Users/<user>/' : family === 'linux' ? '/home/<user>/' : 'C:/Users/<user>/';
        const input = `${prefix}${segs.join(sep)}`;
        const out = expandRedactedHomePath(input, hostHome);
        const hasParentTraversal = segs.includes('..');
        const familyMatches =
          (family === 'mac' && hostHome.startsWith('/Users/')) ||
          (family === 'linux' && hostHome.startsWith('/home/')) ||
          (family === 'win' && hostHome.replace(/\\/g, '/').toLowerCase().startsWith('c:/users/'));

        if (hasParentTraversal || !familyMatches) {
          assert.equal(out, input, `Must NOT expand traversal or cross-family path: ${input} -> ${out}`);
        } else {
          assert.equal(out.startsWith(hostHome), true, `Expected expansion under ${hostHome}, got ${out}`);
        }
      },
      { runs: 300, seed: 202 },
    );
  });

  it('PROP-SEC-03: isHardBlockedPreviewPath always blocks NUL bytes, system roots, .env, .git/config, and .tidehand/', () => {
    const blockedSuffixes = [
      '.env',
      '.env.local',
      '.env.production',
      '.git/config',
      '.tidehand/project.json',
      '.tidehand/memory/MEMORY.md',
    ] as const;

    assertProperty(
      'isHardBlockedPreviewPath fail-closed on sensitive suffixes & NUL bytes',
      arb.record({
        dir: arb.string({ minLength: 1, maxLength: 16, alphabet: 'abcdefghijklmnopqrstuvwxyz0123456789_-' }),
        suffix: arb.constantFrom(...blockedSuffixes),
        injectNul: arb.boolean(),
      }),
      ({ dir, suffix, injectNul }) => {
        const candidate = injectNul ? `/tmp/${dir}\0/safe.md` : `/tmp/${dir}/${suffix}`;
        assert.equal(isHardBlockedPreviewPath(candidate), true, `Expected hard-block for ${candidate}`);
      },
      { runs: 200, seed: 303 },
    );
  });

  it('PROP-SEC-04: rewriteProjectLinksInMarkdown & rewriteWorkspaceLinksInMarkdown never rewrite .env or escaping symlinks', () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pbt-link-rewrite-')));
    try {
      writeFileSync(join(dir, '.env'), 'SECRET=1\n');
      writeFileSync(join(dir, 'ok.md'), '# ok\n');
      mkdirSync(join(dir, '.git'), { recursive: true });
      writeFileSync(join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
      symlinkSync('/etc/hosts', join(dir, 'escape.md'));
      symlinkSync(join(dir, '.git', 'HEAD'), join(dir, 'git-head-alias.md'));
      symlinkSync(join(dir, 'nonexistent-target-xyz'), join(dir, 'dangling.md'));

      assertProperty(
        'project & workspace link rewrite never leaks sensitive files or symlinks',
        arb.record({
          label: arb.string({ minLength: 1, maxLength: 12, alphabet: 'abcdefghijklmnopqrstuvwxyz0123456789 ' }),
          target: arb.constantFrom('.env', 'escape.md', 'git-head-alias.md', 'dangling.md', 'ok.md'),
          scheme: arb.constantFrom('file://', ''),
        }),
        ({ label, target, scheme }) => {
          const href = `${scheme}${dir}/${target}`;
          const md = `[${label}](${href})`;
          const projOut = rewriteProjectLinksInMarkdown(md, { projectRootPath: dir, excludedSubdirs: [] });
          const wsOut = rewriteWorkspaceLinksInMarkdown(md, {
            roots: [{ root: dir, label: 'ws', writable: true }],
          });
          if (target === 'ok.md') {
            assert.equal(projOut, `[${label}](ok.md)`);
            assert.equal(wsOut, `[${label}](ok.md)`);
          } else {
            assert.equal(projOut, md, `Project rewriter must not rewrite blocked target ${target}`);
            assert.equal(wsOut, md, `Workspace rewriter must not rewrite blocked target ${target}`);
          }
        },
        { runs: 120, seed: 404 },
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
