import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { buildUnifiedFilePreview } from './file-preview';
import {
  parseDocxDocument,
  parsePptxPresentation,
  renderDocxBlocksToMarkdown,
  renderPptxSlideToMarkdown,
} from './office-docs-ooxml-reader';

function buildStructuredDocx(): Uint8Array {
  return zipSync({
    'word/styles.xml': strToU8(`<?xml version="1.0" encoding="UTF-8"?>
      <w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr></w:style>
        <w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:pPr><w:outlineLvl w:val="1"/></w:pPr></w:style>
      </w:styles>`),
    'word/document.xml': strToU8(`<?xml version="1.0" encoding="UTF-8"?>
      <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:body>
          <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Thesis Proposal</w:t></w:r></w:p>
          <w:p><w:r><w:t>Secret token sk-1234567890abcdef123456 should be masked.</w:t></w:r></w:p>
          <w:tbl>
            <w:tr><w:tc><w:p><w:r><w:t>Model</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Score</w:t></w:r></w:p></w:tc></w:tr>
            <w:tr><w:tc><w:p><w:r><w:t>Baseline</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>84.2</w:t></w:r></w:p></w:tc></w:tr>
          </w:tbl>
          <w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>Conclusion</w:t></w:r></w:p>
        </w:body>
      </w:document>`),
    'word/comments.xml': strToU8(`<?xml version="1.0" encoding="UTF-8"?>
      <w:comments xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:comment w:id="1" w:author="Advisor"><w:p><w:r><w:t>Please add ablation study.</w:t></w:r></w:p></w:comment>
      </w:comments>`),
  });
}

function buildReorderedPptx(): Uint8Array {
  // Presentation order is slide2 first, then slide1 (to test presentation.xml ordering + notes + table + image count).
  return zipSync({
    'ppt/presentation.xml': strToU8(`<?xml version="1.0" encoding="UTF-8"?>
      <p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
        <p:sldIdLst>
          <p:sldId id="256" r:id="rId2"/>
          <p:sldId id="257" r:id="rId1"/>
        </p:sldIdLst>
      </p:presentation>`),
    'ppt/_rels/presentation.xml.rels': strToU8(`<?xml version="1.0" encoding="UTF-8"?>
      <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
        <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/>
      </Relationships>`),
    'ppt/slides/slide2.xml': strToU8(`<?xml version="1.0" encoding="UTF-8"?>
      <p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
        <p:cSld><p:spTree>
          <p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Intro Deck</a:t></a:r></a:p></p:txBody></p:sp>
          <p:sp><p:txBody><a:p><a:r><a:t>First bullet point</a:t></a:r></a:p></p:txBody></p:sp>
          <p:pic/>
        </p:spTree></p:cSld>
      </p:sld>`),
    'ppt/slides/_rels/slide2.xml.rels': strToU8(`<?xml version="1.0" encoding="UTF-8"?>
      <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="rIdNotes" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/>
      </Relationships>`),
    'ppt/notesSlides/notesSlide1.xml': strToU8(`<?xml version="1.0" encoding="UTF-8"?>
      <p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
        <p:cSld><p:spTree>
          <p:sp><p:txBody><a:p><a:r><a:t>Remember to explain dataset bias here.</a:t></a:r></a:p></p:txBody></p:sp>
        </p:spTree></p:cSld>
      </p:notes>`),
    'ppt/slides/slide1.xml': strToU8(`<?xml version="1.0" encoding="UTF-8"?>
      <p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
        <p:cSld><p:spTree>
          <p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Results Table</a:t></a:r></a:p></p:txBody></p:sp>
          <a:tbl>
            <a:tr><a:tc><a:txBody><a:p><a:r><a:t>Metric</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>Value</a:t></a:r></a:p></a:txBody></a:tc></a:tr>
            <a:tr><a:tc><a:txBody><a:p><a:r><a:t>F1</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>91.4</a:t></a:r></a:p></a:txBody></a:tc></a:tr>
          </a:tbl>
        </p:spTree></p:cSld>
      </p:sld>`),
  });
}

describe('office-docs-ooxml-reader', () => {
  it('parses DOCX headings, tables, comments, and redacts secrets without using `headers` keys', () => {
    const buf = buildStructuredDocx();
    const doc = parseDocxDocument(buf);
    assert.equal(doc.outline.length, 2);
    assert.equal(doc.tableCount, 1);
    assert.equal(doc.commentCount, 1);

    const md = renderDocxBlocksToMarkdown(doc.blocks);
    assert.match(md, /# Thesis Proposal/);
    assert.match(md, /\[redacted\]/i);
    assert.doesNotMatch(md, /sk-1234567890/);
    assert.match(md, /\| Model \| Score \|/);
    assert.match(md, /Advisor/);

    // Preview payload preserves legacy paragraphs and avoids `headers` keys (remote projector safety).
    const preview = buildUnifiedFilePreview(
      { name: 'thesis.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
      Buffer.from(buf),
      { isRemote: true },
    );
    assert.equal(preview.previewKind, 'docx');
    assert.ok(preview.docx && preview.docx.paragraphs.length >= 3);
    assert.ok(preview.docx.blocks && preview.docx.blocks.length >= 4);
    assert.equal(JSON.stringify(preview).includes('"headers"'), false);
  });

  it('parses PPTX in presentation.xml order with speaker notes, tables, and image counts', () => {
    const buf = buildReorderedPptx();
    const pres = parsePptxPresentation(buf);
    assert.equal(pres.totalSlides, 2);
    assert.equal(pres.slides[0]!.title, 'Intro Deck');
    assert.equal(pres.slides[0]!.imageCount, 1);
    assert.match(pres.slides[0]!.notes ?? '', /dataset bias/);
    assert.equal(pres.slides[1]!.title, 'Results Table');
    assert.equal(pres.slides[1]!.tables?.length, 1);

    const md1 = renderPptxSlideToMarkdown(pres.slides[0]!);
    assert.match(md1, /## Slide 1: Intro Deck/);
    assert.match(md1, /Speaker notes:/);

    const preview = buildUnifiedFilePreview(
      { name: 'deck.pptx', mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' },
      Buffer.from(buf),
      { isRemote: true },
    );
    assert.equal(preview.previewKind, 'pptx');
    assert.equal(preview.pptx?.totalSlides, 2);
    assert.equal(preview.pptx?.slides[0]?.title, 'Intro Deck');
    assert.ok(preview.pptx?.slides[0]?.notes?.includes('dataset bias'));
    assert.equal(JSON.stringify(preview).includes('"headers"'), false);
  });

  it('guards against out-of-range XML entities, double unescaping, prototype rels targets, and oversized remote previews', () => {
    // 1. Invalid codepoint + double-unescaping attack inside DOCX
    const hostileDocx = zipSync({
      'word/document.xml': strToU8(
        '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>&#x110000; &#38;lt;script&#38;gt;</w:t></w:r></w:p></w:body></w:document>',
      ),
    });
    const parsedHostile = parseDocxDocument(hostileDocx);
    assert.equal(parsedHostile.paragraphs[0], '&lt;script&gt;');

    // 2. Prototype property Target="/toString" in PPTX rels never crashes
    const protoPptx = zipSync({
      'ppt/presentation.xml': strToU8(
        '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="r1"/></p:sldIdLst></p:presentation>',
      ),
      'ppt/_rels/presentation.xml.rels': strToU8(
        '<Relationships><Relationship Id="r1" Type="slide" Target="/toString"/></Relationships>',
      ),
    });
    assert.equal(parsePptxPresentation(protoPptx).totalSlides, 0);

    // 3. Large CJK DOCX remote preview strictly stays under 500 KiB UTF-8 (well below 700 KiB gateway ceiling)
    // Use varied pseudo-random CJK/ASCII content so ZIP compression ratio stays well below the 100x zip-bomb guard.
    const cjkPool =
      '春日清晨微风拂过湖面泛起涟漪山谷松涛阵阵书院灯火通明青年学者翻阅典籍推演公式记录实验数据验证模型收敛趋势探讨长文本检索与笔记沉淀方法论';
    let seed = 1337;
    const nextChar = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return cjkPool[seed % cjkPool.length]!;
    };
    const bigCjkBody = Array.from({ length: 180 }, (_, i) => {
      let body = '';
      for (let j = 0; j < 420; j += 1) body += nextChar();
      return `<w:p><w:r><w:t>P${i}-${body}</w:t></w:r></w:p>`;
    }).join('');
    const bigDocx = zipSync({
      'word/document.xml': strToU8(
        `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${bigCjkBody}</w:body></w:document>`,
      ),
    });
    const remotePreview = buildUnifiedFilePreview(
      { name: 'big.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
      Buffer.from(bigDocx),
      { isRemote: true },
    );
    assert.equal(remotePreview.previewKind, 'docx');
    assert.equal(remotePreview.docx?.truncated, true);
    assert.ok(Buffer.byteLength(JSON.stringify(remotePreview), 'utf8') < 500_000);
  });
});
