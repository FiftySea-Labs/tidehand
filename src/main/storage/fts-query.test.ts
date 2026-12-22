import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { zipSync, strToU8 } from 'fflate';
import type { ProjectRecord } from '../../shared/projects';
import { syncProjectIndex } from '../domains/projects/indexer';
import { searchProject } from '../domains/projects/indexer-search';
import {
  buildFts5MatchExpr,
  evaluateRangeCondition,
  matchesAllTerms,
  parseFtsQuery,
  parseRangeFilterExpr,
  parseTimeBoundMs,
} from './fts-query';
import { openWorkspace } from './sqlite';

function buildMinimalDocx(paragraphs: string[]): Uint8Array {
  const body = paragraphs.map((p) => `<w:p><w:r><w:t>${p}</w:t></w:r></w:p>`).join('');
  return zipSync({
    'word/document.xml': strToU8(
      `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`,
    ),
  });
}

function makeProject(rootPath: string): ProjectRecord {
  const now = Date.now();
  return {
    id: 'prj-fts-test',
    version: 1,
    name: 'FTS Test Project',
    rootPath,
    extraReadPaths: [],
    leadBotId: 'bot-1',
    memberBotIds: ['bot-1'],
    groupChatIds: [],
    flowIds: [],
    archived: false,
    lastActivityAt: now,
    createdAt: now,
    updatedAt: now,
  };
}

describe('fts-query parser & range filters', () => {
  it('splits multi-term CJK/English queries into trigram and short terms while preserving quoted phrases', () => {
    const q1 = parseFtsQuery('林渊 青铜剑');
    assert.deepEqual(q1.shortTerms, ['林渊']);
    assert.deepEqual(q1.trigramTerms, ['青铜剑']);
    assert.equal(buildFts5MatchExpr(q1.trigramTerms), '"青铜剑"');

    const q2 = parseFtsQuery('Transformer 稀疏注意力');
    assert.deepEqual(q2.trigramTerms, ['Transformer', '稀疏注意力']);
    assert.equal(buildFts5MatchExpr(q2.trigramTerms), '"Transformer" AND "稀疏注意力"');

    const q3 = parseFtsQuery('"林渊 青铜剑" 伏笔');
    assert.deepEqual(q3.trigramTerms, ['林渊 青铜剑']);
    assert.deepEqual(q3.shortTerms, ['伏笔']);
    assert.equal(matchesAllTerms('第12章：林渊 青铜剑 的伏笔出现', q3.allTerms), true);
  });

  it('evaluates date and numeric range expressions accurately', () => {
    const monthCond = parseRangeFilterExpr('2026-03', true);
    assert.ok(monthCond);
    assert.equal(evaluateRangeCondition(monthCond, '2026-03-15'), true);
    assert.equal(evaluateRangeCondition(monthCond, '2026-04-01'), false);

    const spanCond = parseRangeFilterExpr('2026-01..2026-03', true);
    assert.ok(spanCond);
    assert.equal(evaluateRangeCondition(spanCond, '2026-01-01'), true);
    assert.equal(evaluateRangeCondition(spanCond, '2026-03-31'), true);
    assert.equal(evaluateRangeCondition(spanCond, '2025-12-31'), false);

    const yearCond = parseRangeFilterExpr('>=2024', false);
    assert.ok(yearCond);
    assert.equal(evaluateRangeCondition(yearCond, 2024), true);
    assert.equal(evaluateRangeCondition(yearCond, 2023), false);

    const startBound = parseTimeBoundMs('2026-03-01', 'start');
    const endBound = parseTimeBoundMs('2026-03-01', 'end');
    assert.ok(startBound && endBound && endBound > startBound);
  });
});

describe('SQLite Migration 21 chunked FTS5 & project search', () => {
  it('supports multi-term AND across chunks, >512 KiB exact line numbers, date ranges, and DOCX indexing', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'tidehand-fts-chunk-'));
    const dataRoot = join(tmp, 'data');
    const projectRoot = join(tmp, 'project');
    mkdirSync(join(projectRoot, '01-Daily'), { recursive: true });
    mkdirSync(join(projectRoot, '02-Chapters'), { recursive: true });

    try {
      // Create a >600 KiB Markdown chapter with terms separated across different 16 KiB chunks.
      const fillerLines = Array.from({ length: 1200 }, (_, i) =>
        `第${i + 1}行：这是一段用于测试超长篇小说分块索引与精确行号计算的填充正文，长度大约在五百字节左右以跨越多个分块边界。`.repeat(
          5,
        ),
      );
      fillerLines[4] = '林渊站在山门前，抬头望向苍穹。';
      fillerLines[900] = '直到第九百零一行，失落多年的青铜剑终于重现人间。';
      writeFileSync(join(projectRoot, '02-Chapters', 'ch-long.md'), `# 长篇测试章\n\n${fillerLines.join('\n')}\n`);

      // Daily journal files with YYYY-MM-DD filenames (no explicit frontmatter date needed).
      writeFileSync(
        join(projectRoot, '01-Daily', '2026-02-14.md'),
        '# 二月日记\n\n今天读完了一篇关于稀疏注意力的论文。\n',
      );
      writeFileSync(join(projectRoot, '01-Daily', '2026-03-20.md'), '# 三月日记\n\n今天复盘了稀疏注意力实验结果。\n');

      // DOCX lecture handout
      writeFileSync(
        join(projectRoot, 'lecture-notes.docx'),
        buildMinimalDocx(['Week 4 Lecture', 'Sparse Attention and Mixture of Experts routing mechanics']),
      );

      const store = openWorkspace(dataRoot);
      try {
        const project = makeProject(projectRoot);

        // 1. Multi-term AND across distant chunks (>512 KiB file) with exact line number beyond 24 KiB.
        const novelHit = searchProject(store, project, { query: '林渊 青铜剑', dataRoot });
        assert.equal(novelHit.files.length, 1);
        assert.equal(novelHit.files[0]!.relPath, '02-Chapters/ch-long.md');
        assert.ok(
          novelHit.files[0]!.matches?.some((m) => m.lineNumber && m.lineNumber > 800),
          'Expected chunked match with exact lineNumber > 800',
        );

        // 2. Date range filtering using YYYY-MM-DD filenames & dateFrom/dateTo.
        const marchOnly = searchProject(store, project, { query: '稀疏注意力 date:2026-03', dataRoot });
        assert.equal(marchOnly.files.length, 1);
        assert.equal(marchOnly.files[0]!.relPath, '01-Daily/2026-03-20.md');

        const febOnly = searchProject(store, project, {
          query: '稀疏注意力',
          dateFrom: '2026-02-01',
          dateTo: '2026-02-28',
          dataRoot,
        });
        assert.equal(febOnly.files.length, 1);
        assert.equal(febOnly.files[0]!.relPath, '01-Daily/2026-02-14.md');

        // 3. Automatic DOCX indexing in project search.
        const docxHit = searchProject(store, project, { query: 'Mixture routing', dataRoot });
        assert.equal(docxHit.files.length, 1);
        assert.equal(docxHit.files[0]!.relPath, 'lecture-notes.docx');
        assert.ok(typeof docxHit.hits[0]?.score === 'number' && docxHit.hits[0]!.score > 0);

        // 4. Quoted phrase stays contiguous, frontmatter lineNumber is exact, and dual date bounds don't clobber each other.
        writeFileSync(
          join(projectRoot, '01-Daily', '2026-03-25.md'),
          [
            '---',
            'title: Exact Line Test',
            'date: 2026-03-25',
            '---',
            '',
            'Line 6 alpha is far from beta.',
            'Line 7 target needle here.',
          ].join('\n'),
        );
        syncProjectIndex(store, project, { force: true, dataRoot });
        const phraseMiss = searchProject(store, project, { query: '"alpha beta"', dataRoot });
        assert.equal(phraseMiss.files.length, 0);

        const fmLineHit = searchProject(store, project, { query: 'target needle', dataRoot });
        assert.equal(fmLineHit.files.length, 1);
        assert.equal(fmLineHit.files[0]!.lineNumber, 7);

        const dualBound = searchProject(store, project, { query: 'date:>=2026-03-22 date:<=2026-03-26', dataRoot });
        assert.equal(dualBound.files.length, 1);
        assert.equal(dualBound.files[0]!.relPath, '01-Daily/2026-03-25.md');
        assert.equal(parseTimeBoundMs('2026-02-30', 'start'), undefined);
      } finally {
        store.close();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
