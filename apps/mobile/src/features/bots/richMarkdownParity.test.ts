import assert from 'node:assert/strict';
import test from 'node:test';
import { extractMobileA2uiCardSpec } from '../attention/attentionStore';
import { parseInlineSpans } from './inlineMarkdownSpans';
import { parseMermaidLite } from './mermaidLite';
import { parseRichBlocks } from './richMarkdownBlocks';

test('parseRichBlocks supports H1–H6, nested/task lists, nested blockquotes, images, and visual fences', () => {
  const md = [
    '##### Minor Heading',
    '###### Tiny Heading',
    '',
    '![Snow peak](snow_mountain.png)',
    '[![Badge](https://example.com/b.png)](https://example.com)',
    '',
    '- [x] Completed task',
    '  - Nested child item',
    '- [ ] Pending task',
    '',
    '> > Nested quote line',
    '',
    '```svg title="Peak"',
    '<svg viewBox="0 0 20 20"><path d="M0 20 L10 0 L20 20 Z"/></svg>',
    '```',
    '',
    '~~~html-preview',
    '<div>Hello</div>',
    '~~~',
    '',
    '```mermaid',
    'flowchart LR',
    '  A[Start] --> B[End]',
    '```',
    '',
    '```chart',
    '{"type":"bar","data":[{"label":"Q1","value":120}]}',
    '```',
  ].join('\n');

  const blocks = parseRichBlocks(md);
  assert.deepEqual(
    blocks.map((b) => b.kind),
    ['heading', 'heading', 'image', 'image', 'list', 'blockquote', 'svg', 'html', 'mermaid', 'chart'],
  );

  assert.equal(blocks[0]!.kind === 'heading' && blocks[0]!.level, 5);
  assert.equal(blocks[1]!.kind === 'heading' && blocks[1]!.level, 6);
  assert.equal(blocks[2]!.kind === 'image' && blocks[2]!.url, 'snow_mountain.png');
  assert.equal(blocks[3]!.kind === 'image' && blocks[3]!.linkHref, 'https://example.com');

  const list = blocks[4]!;
  assert.equal(list.kind, 'list');
  if (list.kind === 'list') {
    assert.equal(list.richItems.length, 3);
    assert.equal(list.richItems[0]!.checked, true);
    assert.equal(list.richItems[1]!.depth, 1);
    assert.equal(list.richItems[2]!.checked, false);
  }

  assert.equal(blocks[5]!.kind === 'blockquote' && blocks[5]!.depth, 2);
  assert.equal(blocks[6]!.kind === 'svg' && blocks[6]!.defaultView, 'preview');
  assert.equal(blocks[7]!.kind === 'html' && blocks[7]!.defaultView, 'preview');
});

test('parseInlineSpans supports underscore emphasis and inline images without corrupting snake_case', () => {
  const spans = parseInlineSpans('Check my_var_name and _italic_ and __bold__ and ***both*** plus ![img](a.png).');
  assert.ok(spans.some((s) => s.kind === 'text' && s.text.includes('my_var_name')));
  assert.ok(spans.some((s) => s.kind === 'italic' && s.text === 'italic'));
  assert.ok(spans.some((s) => s.kind === 'bold' && s.text === 'bold'));
  assert.ok(spans.some((s) => s.kind === 'bold_italic' && s.text === 'both'));
  assert.ok(spans.some((s) => s.kind === 'image' && s.url === 'a.png' && s.alt === 'img'));
});

test('parseMermaidLite lays out flowchart, sequenceDiagram, stateDiagram, and pie cleanly', () => {
  const flow = parseMermaidLite('flowchart TD\nA[Input] --> B{Valid?}\nB -->|Yes| C([Done])');
  assert.equal(flow?.kind, 'flowchart');
  assert.equal(flow?.nodes.length, 3);
  assert.equal(flow?.edges.length, 2);

  const seq = parseMermaidLite('sequenceDiagram\nClient->>Server: Request\nServer-->>Client: 200 OK');
  assert.equal(seq?.kind, 'sequence');
  assert.equal(seq?.participants.length, 2);
  assert.equal(seq?.messages.length, 2);

  const pie = parseMermaidLite('pie title Share\n"iOS" : 60\n"macOS" : 40');
  assert.equal(pie?.kind, 'pie');
  assert.equal(pie?.slices.length, 2);
  assert.equal(Math.round((pie?.slices[0]?.fraction ?? 0) * 100), 60);

  const unsupported = parseMermaidLite('gitGraph\ncommit');
  assert.equal(unsupported, null);

  // Chained edges must preserve intermediate nodes, trailing semicolons, and quoted labels with parens.
  const chained = parseMermaidLite('flowchart LR\nA[Start] --> B("说明 (v2)") --> C[End];');
  assert.equal(chained?.kind, 'flowchart');
  assert.equal(chained?.nodes.length, 3);
  assert.equal(chained?.edges.length, 2);
  assert.equal(chained?.nodes.find((n) => n.id === 'B')?.label, '说明 (v2)');

  // stateDiagram-v2 start and end [*] must stay distinct nodes without creating a cycle.
  const state = parseMermaidLite('stateDiagram-v2\n[*] --> Idle\nIdle --> Done : finish\nDone --> [*]');
  assert.equal(state?.kind, 'flowchart');
  if (state?.kind === 'flowchart') {
    const start = state.nodes.find((n) => n.id === '__start__');
    const end = state.nodes.find((n) => n.id === '__end__');
    assert.ok(start && end, 'start and end pseudo-states must be distinct');
    assert.ok(start.y < end.y, 'start must lay out above end');
  }
});

test('extractMobileA2uiCardSpec parses Image and Slider components cleanly', () => {
  const spec = extractMobileA2uiCardSpec(
    {
      id: 'b1',
      kind: 'a2ui',
      title: 'Tune',
      messages: [
        {
          updateComponents: {
            surfaceId: 's1',
            components: [
              { id: 'img1', component: 'Image', url: 'https://example.com/preview.png', alt: 'Preview' },
              {
                id: 'sl1',
                component: 'Slider',
                label: 'Quality',
                min: 10,
                max: 100,
                step: 10,
                value: { path: '/fields/quality' },
              },
              { id: 'btn1', component: 'Button', label: 'Apply', action: { name: 'apply' }, primary: true },
            ],
          },
        },
        {
          updateDataModel: {
            surfaceId: 's1',
            value: { fields: { quality: 70 } },
          },
        },
      ],
    },
    'Submit',
  );

  assert.equal(spec.images?.length, 1);
  assert.equal(spec.images?.[0]?.url, 'https://example.com/preview.png');
  assert.equal(spec.fields.length, 1);
  assert.equal(spec.fields[0]?.kind, 'slider');
  assert.equal(spec.fields[0]?.min, 10);
  assert.equal(spec.fields[0]?.max, 100);
  assert.equal(spec.fields[0]?.step, 10);
  assert.equal(spec.initialValues.quality, 70);
});
