import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  formatMentionToken,
  inlineChatMath,
  isDangerousExecutableFileName,
  parseLocalFileTarget,
  renderMentionDisplayText,
  splitMentionSegments,
} from '@tidehand/composer-kit';
import { computeFloatingHeaderCenterShift } from '../../apps/mobile/src/features/chat/floatingHeaderCentering';
import {
  isPathInExcludedSubdir,
  isProjectMetadataRelPath,
  normalizeProjectRelPath,
} from '../../src/main/policy/project-scope';
import { sanitizeSkillMetadataText } from '../../src/main/skills/frontmatter';
import { truncateSkillDescription } from '../../src/main/skills/prompt-budget';
import { formatAppVersion, normalizeGitCommit } from '../../src/shared/build-info';
import { compareSemver, parseSemverString } from '../../src/shared/model-runtimes';
import { arb, assertProperty } from './pbt-engine';

describe('PBT: Parsers, Links, Math, Mentions & Layout Geometry (PROP_PARSER_LINKS_MATH_MENTIONS + PROP_UI_LAYOUT_AND_MOBILE)', () => {
  it('PROP-PARSE-01: parseLocalFileTarget never allows control chars, encoded separators, UNC hosts, relative "..", or sentinel elevation', () => {
    assertProperty(
      'parseLocalFileTarget rejects unsafe inputs and preserves invariants',
      arb.oneOf(
        arb.map(arb.unicodeString({ maxLength: 30 }), (s) => `file://evil.host/${s}`),
        arb.map(arb.string({ minLength: 1, maxLength: 12, alphabet: 'abcdef012345' }), (s) => `docs/%2f${s}.md`),
        arb.map(arb.string({ minLength: 1, maxLength: 12, alphabet: 'abcdef012345' }), (s) => `docs/a/../${s}.md`),
        arb.map(
          arb.constantFrom('C:/Windows/win.ini', 'D:/secret.txt', '~/secret'),
          (tail) => `/__tidehand_workspace__/${tail}`,
        ),
        arb.map(arb.constantFrom('C:/Windows/win.ini', '~/secret'), (tail) => `/__tidehand_project__/${tail}`),
        arb.map(arb.integer(0, 31), (code) => `docs/file${String.fromCharCode(code)}.md`),
      ),
      (raw) => {
        const parsed = parseLocalFileTarget(raw);
        if (parsed !== null) {
          assert.equal(parsed.cleanPath.includes('\0'), false);
          assert.equal(/[\u0000-\u001f\u007f]/.test(parsed.cleanPath), false);
          if (!parsed.isAbsolute && !parsed.isHomeRelative) {
            assert.equal(parsed.cleanPath.split('/').includes('..'), false);
          }
        }
        // Specific strict rejections for sentinel elevation and control chars
        if (raw.startsWith('/__tidehand_workspace__/') || raw.startsWith('/__tidehand_project__/')) {
          assert.equal(parsed, null, `Sentinel elevation must return null for ${raw}`);
        }
        if (/[\u0000-\u001f\u007f]/.test(raw)) {
          assert.equal(parsed, null, `Control char input must return null`);
        }
        if (/^file:\/\/evil\.host\//i.test(raw)) {
          assert.equal(parsed, null, `Remote UNC file:// host must return null`);
        }
      },
      { runs: 300, seed: 505 },
    );
  });

  it('PROP-PARSE-02: inlineChatMath never misparses currency pairs or CJK prose as LaTeX and never throws on arbitrary Unicode', () => {
    assertProperty(
      'currency pairs never parse as single-dollar inline math',
      arb.record({
        a: arb.integer(1, 99999),
        b: arb.integer(1, 99999),
        centsA: arb.integer(0, 99),
        centsB: arb.integer(0, 99),
        sep: arb.constantFrom(' / ', ' to ', ' 至 ', '，约 '),
      }),
      ({ a, b, centsA, centsB, sep }) => {
        const s = `$${a}.${String(centsA).padStart(2, '0')}${sep}$${b}.${String(centsB).padStart(2, '0')}`;
        const match = inlineChatMath(s);
        assert.equal(match, null, `Currency string falsely parsed as math: ${s} -> ${JSON.stringify(match)}`);
      },
      { runs: 300, seed: 606 },
    );

    assertProperty(
      'inlineChatMath is total and never throws on arbitrary Unicode strings',
      arb.unicodeString({ maxLength: 40 }),
      (raw) => {
        const match = inlineChatMath(raw);
        if (match) {
          assert.equal(raw.startsWith(match.raw), true);
          assert.equal(match.tex.length > 0, true);
        }
      },
      { runs: 300, seed: 607 },
    );
  });

  it('PROP-PARSE-03: isDangerousExecutableFileName is case-insensitive and trailing-slash invariant', () => {
    const exts = ['exe', 'sh', 'bat', 'cmd', 'app', 'dmg', 'pkg', 'ps1', 'vbs', 'jar', 'apk'] as const;
    assertProperty(
      'dangerous executable extensions always detected regardless of case or trailing slashes',
      arb.record({
        base: arb.string({ minLength: 1, maxLength: 14, alphabet: 'abcdefghijklmnopqrstuvwxyz0123456789_-' }),
        ext: arb.constantFrom(...exts),
        upper: arb.boolean(),
        trailingSlash: arb.boolean(),
      }),
      ({ base, ext, upper, trailingSlash }) => {
        const casedExt = upper ? ext.toUpperCase() : ext;
        const name = `folder/${base}.${casedExt}${trailingSlash ? '/' : ''}`;
        assert.equal(isDangerousExecutableFileName(name), true);
      },
      { runs: 200, seed: 707 },
    );
  });

  it('PROP-PARSE-04: Mention wire format round-trips safely across splitMentionSegments and renderMentionDisplayText', () => {
    assertProperty(
      'mention wire tokens round-trip cleanly without losing ID or crashing',
      arb.record({
        kind: arb.constantFrom('bot', 'file', 'dir', 'skill', 'flow', 'session') as ReturnType<
          typeof arb.constantFrom<'bot' | 'file' | 'dir' | 'skill' | 'flow' | 'session'>
        >,
        id: arb.string({ minLength: 1, maxLength: 16, alphabet: 'abcdefghijklmnopqrstuvwxyz0123456789_-/' }),
        label: arb.string({ minLength: 1, maxLength: 16, alphabet: 'abcdefghijklmnopqrstuvwxyz0123456789 _-.' }),
      }),
      ({ kind, id, label }) => {
        const cleanLabel = label.trim() || 'item';
        const token = formatMentionToken(kind, id, cleanLabel);
        const segments = splitMentionSegments(`Check ${token} now`);
        const mentionSeg = segments.find((s) => s.kind === 'mention');
        assert.ok(mentionSeg && mentionSeg.kind === 'mention', `Expected mention segment in ${token}`);
        assert.equal(mentionSeg.mentionKind, kind);
        assert.equal(mentionSeg.id, id);
        const plain = renderMentionDisplayText(`Check ${token} now`);
        assert.equal(plain.includes('@['), false, `Raw wire syntax leaked in display text: ${plain}`);
      },
      { runs: 250, seed: 808 },
    );
  });

  it('PROP-UI-01: real computeFloatingHeaderCenterShift never overflows safe slot across any viewport width', () => {
    assertProperty(
      'computeFloatingHeaderCenterShift keeps title pill strictly inside safe slot and centers when room permits',
      arb.record({
        headerWidth: arb.integer(320, 1366),
        leadingWidth: arb.integer(40, 80),
        trailingWidth: arb.integer(40, 96),
        gap: arb.integer(8, 16),
        pillWidth: arb.integer(60, 420),
      }),
      ({ headerWidth, leadingWidth, trailingWidth, gap, pillWidth }) => {
        const slotX = leadingWidth + gap;
        const slotWidth = Math.max(20, headerWidth - leadingWidth - trailingWidth - gap * 2);
        const effectivePillWidth = Math.min(pillWidth, slotWidth);
        const shiftX = computeFloatingHeaderCenterShift({
          headerWidth,
          slotX,
          slotWidth,
          pillWidth: effectivePillWidth,
        });

        const pillLeft = slotX + (slotWidth - effectivePillWidth) / 2 + shiftX;
        const pillRight = pillLeft + effectivePillWidth;
        const halfRoom = Math.max(0, (slotWidth - effectivePillWidth) / 2);
        const idealShift = headerWidth / 2 - (slotX + slotWidth / 2);

        assert.ok(pillLeft >= slotX - 1e-6, `Pill overlapped leading control: ${pillLeft} < ${slotX}`);
        assert.ok(
          pillRight <= slotX + slotWidth + 1e-6,
          `Pill overlapped trailing control: ${pillRight} > ${slotX + slotWidth}`,
        );
        if (Math.abs(idealShift) <= halfRoom && Math.abs(idealShift) >= 0.5) {
          const pillCenter = (pillLeft + pillRight) / 2;
          assert.ok(Math.abs(pillCenter - headerWidth / 2) < 1e-6, 'Expected exact center when room exists');
        }
      },
      { runs: 400, seed: 909 },
    );
  });

  it('PROP-SKILLS-01 (PROP_FLOWS_MCP_SKILLS): truncateSkillDescription & sanitizeSkillMetadataText stay bounded and surrogate-safe', () => {
    assertProperty(
      'skill metadata sanitization & code-point truncation obey bounds and preserve valid UTF-16',
      arb.record({
        raw: arb.unicodeString({ minLength: 0, maxLength: 60 }),
        cap: arb.integer(8, 32),
      }),
      ({ raw, cap }) => {
        const sanitized = sanitizeSkillMetadataText(raw);
        assert.equal(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(sanitized), false);
        const truncated = truncateSkillDescription(raw, cap);
        assert.ok(Array.from(truncated).length <= cap + 1);
        // Never produce lone UTF-16 surrogates
        for (let i = 0; i < truncated.length; i += 1) {
          const code = truncated.charCodeAt(i);
          if (code >= 0xd800 && code <= 0xdbff) {
            const next = truncated.charCodeAt(i + 1);
            assert.ok(next >= 0xdc00 && next <= 0xdfff, 'Unpaired high surrogate after truncation');
            i += 1;
          }
        }
      },
      { runs: 250, seed: 910 },
    );
  });

  it('PROP-PROJECTS-01 (PROP_PROJECTS_AND_FILES): project rel-path normalization, .tidehand metadata guard, and excludedSubdirs containment', () => {
    assertProperty(
      'project metadata paths are always blocked regardless of casing or separator and excludedSubdirs match descendants',
      arb.record({
        subdir: arb.constantFrom('private', 'secret/nested', 'notes'),
        leaf: arb.string({ minLength: 1, maxLength: 12, alphabet: 'abcdefghijklmnopqrstuvwxyz0123456789._-' }),
        metaCase: arb.constantFrom('.tidehand', '.TIDEHAND', '.TideHand'),
      }),
      ({ subdir, leaf, metaCase }) => {
        const norm = normalizeProjectRelPath(`/${subdir}\\${leaf}/`);
        assert.equal(norm.startsWith('/'), false);
        assert.equal(norm.includes('\\'), false);
        assert.equal(isProjectMetadataRelPath(`${metaCase}/${leaf}`), true);
        assert.equal(isPathInExcludedSubdir('/proj', `${subdir}/${leaf}`, [subdir]), true);
      },
      { runs: 200, seed: 911 },
    );
  });

  it('PROP-RELEASE-01 (PROP_RELEASE_CI_PACKAGING): semver parsing/comparison total order and build-info formatting invariants', () => {
    const semverArb = arb.record({
      major: arb.integer(0, 9),
      minor: arb.integer(0, 20),
      patch: arb.integer(0, 30),
    });
    assertProperty(
      'compareSemver is antisymmetric and reflexive; formatAppVersion & normalizeGitCommit are deterministic',
      arb.record({
        a: semverArb,
        b: semverArb,
        commit: arb.string({ minLength: 7, maxLength: 16, alphabet: '0123456789abcdef' }),
      }),
      ({ a, b, commit }) => {
        const sa = `${a.major}.${a.minor}.${a.patch}`;
        const sb = `${b.major}.${b.minor}.${b.patch}`;
        assert.equal(parseSemverString(`v${sa}`), sa);
        assert.equal(compareSemver(sa, sa), 0);
        const cmpAB = compareSemver(sa, sb);
        const cmpBA = compareSemver(sb, sa);
        assert.equal(cmpAB, cmpBA === 0 ? 0 : (-cmpBA! as -1 | 0 | 1));
        assert.equal(normalizeGitCommit(commit).length, 7);
        assert.equal(formatAppVersion(sa, commit).includes(sa), true);
      },
      { runs: 250, seed: 912 },
    );
  });
});
