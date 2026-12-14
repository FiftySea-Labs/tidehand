import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildSpeechExcerpt, detectSpeechLanguage, splitSpeechChunks, stripMarkdownForSpeech } from './speech-text';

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
});
