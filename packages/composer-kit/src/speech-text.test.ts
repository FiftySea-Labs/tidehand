import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildSpeechExcerpt,
  detectSpeechLanguage,
  prepareProjectMarkdownForSpeech,
  PROJECT_SPEECH_MAX_TOTAL_CHARS,
  splitSpeechChunks,
  stripMarkdownForSpeech,
} from './speech-text';

describe('speech-text helpers', () => {
  it('strips markdown formatting, fenced code blocks, images, and links cleanly', () => {
    const input = '## Title\nCheck `code` and [link](https://example.com).\n```ts\nconst x = 1;\n```\nDone!';
    assert.equal(stripMarkdownForSpeech(input), 'Title Check code and link. Done!');
    assert.equal(stripMarkdownForSpeech('**Bold** and `inline` [link](https://example.com)'), 'Bold and inline link');
    assert.equal(stripMarkdownForSpeech('See ![diagram](https://example.com/a.png) here.'), 'See here.');
  });

  it('resolves structured mentions and preserves numeric ranges while stripping strikethrough', () => {
    const input = 'Ask @[Release Bot](bot:bot-1) to check 10~20 items ~~deprecated~~ in @[README.md](file:README.md).';
    assert.equal(stripMarkdownForSpeech(input), 'Ask @Release Bot to check 10~20 items deprecated in @README.md.');
  });

  it('strips math delimiters while keeping currency expressions intact', () => {
    const input = 'Prices are $12.08 / $15.98, inline $a + b = c$, parens \\(x^2\\), and block $$E = mc^2$$.';
    assert.equal(
      stripMarkdownForSpeech(input),
      'Prices are $12.08 / $15.98, inline a + b = c, parens x^2, and block E = mc^2.',
    );
  });

  it('splits CJK and English text along sentence/clause boundaries without breaking versions or filenames', () => {
    const cjk =
      '第一句话描述当前状态。第二句话解释排查结论，并补充了上下文信息。第三句话给出最终修复建议！第四句话确认验收结果？';
    const cjkChunks = splitSpeechChunks(cjk, 48);
    assert.ok(cjkChunks.length >= 2);
    assert.ok(cjkChunks.every((chunk) => chunk.length <= 48));
    assert.equal(cjkChunks.join(''), cjk);

    const versionText =
      'Please verify the release candidate v3.14 and inspect AGENTS.md carefully before publishing to production.';
    const versionChunks = splitSpeechChunks(versionText, 44);
    assert.ok(versionChunks.some((chunk) => chunk.includes('v3.14')));
    assert.ok(versionChunks.some((chunk) => chunk.includes('AGENTS.md')));

    assert.deepEqual(splitSpeechChunks('   '), []);
    assert.equal(splitSpeechChunks('a'.repeat(500), 60, 100).join('').length, 100);
  });

  it('builds single-line bounded speech excerpts', () => {
    assert.equal(buildSpeechExcerpt('Hello   world'), 'Hello world');
    assert.equal(buildSpeechExcerpt('Ignored', 'Explicit   excerpt'), 'Explicit excerpt');
    const truncated = buildSpeechExcerpt('word '.repeat(40), undefined, 24);
    assert.ok(truncated.length <= 24);
    assert.ok(truncated.endsWith('…'));
  });

  it('detects zh-CN vs en-US speech language', () => {
    assert.equal(detectSpeechLanguage('你好，世界'), 'zh-CN');
    assert.equal(detectSpeechLanguage('Mixed 中英文 summary'), 'zh-CN');
    assert.equal(detectSpeechLanguage('Hello, world! 123'), 'en-US');
  });

  it('prepares long Project Markdown documents by stripping YAML frontmatter, cleaning wiki-links, skipping fences/table dividers, and exceeding 24k chars', () => {
    const md = [
      '---',
      'title: Chapter 1',
      'tags: [draft, novel]',
      'word_target: 5000',
      '---',
      '',
      '# Opening Scene',
      '',
      'Read [[Notes/Characters#Hero|Elena]] and [[World/Map#North]] plus [[#Epilogue]] and ![[cover.png]].',
      '',
      '```ts',
      'const ignoredCode = true;',
      '```',
      '',
      '| Metric | Value |',
      '| --- | ---: |',
      '| Revenue | $12.08 |',
      '',
      'Final closing paragraph.',
    ].join('\n');

    const prepared = prepareProjectMarkdownForSpeech(md);
    assert.equal(prepared.cleanedText.includes('word_target'), false);
    assert.equal(prepared.cleanedText.includes('ignoredCode'), false);
    assert.equal(prepared.cleanedText.includes('---'), false);
    assert.equal(prepared.cleanedText.includes('cover.png'), false);
    assert.ok(prepared.cleanedText.includes('Elena'));
    assert.ok(prepared.cleanedText.includes('World/Map'));
    assert.ok(prepared.cleanedText.includes('Epilogue'));
    assert.ok(prepared.cleanedText.includes('Revenue, $12.08'));
    assert.ok(prepared.chunks.length >= 3);
    assert.equal(prepared.chunks[0]!.paragraphIndex, 0);

    // Start from paragraph index 2
    const fromPara = prepareProjectMarkdownForSpeech(md, { startParagraphIndex: 2 });
    assert.equal(fromPara.chunks[fromPara.startChunkIndex]!.paragraphIndex, 2);

    // Supports long documents well beyond 24,000 chars up to 200,000 chars
    const longBody = `${'这是一段用于测试长篇小说与科研长文朗读的分段内容。'.repeat(25)}\n\n`.repeat(65);
    assert.ok(longBody.length > 30_000);
    const longPrepared = prepareProjectMarkdownForSpeech(longBody);
    assert.equal(PROJECT_SPEECH_MAX_TOTAL_CHARS, 200_000);
    assert.ok(longPrepared.cleanedText.length > 30_000);
    assert.ok(longPrepared.chunks.length > 80);
  });

  it('preserves leading horizontal rules, inline triple-backtick code spans, and late startOffsets past 200k chars', () => {
    // 1. Leading horizontal rule `---` followed by blank line or heading must NOT swallow body
    const hrDoc = [
      '---',
      '',
      '# Act I',
      '',
      'Opening prose that must be preserved.',
      '',
      '---',
      '',
      'Act II begins here.',
    ].join('\n');
    const hrPrepared = prepareProjectMarkdownForSpeech(hrDoc);
    assert.ok(hrPrepared.cleanedText.includes('Act I'));
    assert.ok(hrPrepared.cleanedText.includes('Opening prose that must be preserved.'));
    assert.ok(hrPrepared.cleanedText.includes('Act II begins here.'));

    // 2. Inline triple-backtick code span on a single line must NOT open a fenced code block
    const inlineFenceDoc = [
      '```inlineExample``` is mentioned at the start of this line.',
      '',
      'Following paragraph must still be read aloud.',
    ].join('\n');
    const inlinePrepared = prepareProjectMarkdownForSpeech(inlineFenceDoc);
    assert.ok(inlinePrepared.cleanedText.includes('Following paragraph must still be read aloud.'));

    // 3. startOffset past the maxTotalChars cap still starts reading at the late target paragraph
    const prefixPara = `${'Prefix paragraph text for offset test. '.repeat(20)}\n\n`;
    const prefixBlock = prefixPara.repeat(8); // ~6,400 chars
    const tailMarker = 'Late target chapter after the cap.';
    const hugeDoc = `${prefixBlock}${tailMarker}`;
    const latePrepared = prepareProjectMarkdownForSpeech(hugeDoc, {
      startOffset: prefixBlock.length,
      maxTotalChars: 2_000,
    });
    assert.ok(latePrepared.chunks.length >= 1);
    assert.equal(latePrepared.chunks[latePrepared.startChunkIndex]!.text, tailMarker);
  });
});
