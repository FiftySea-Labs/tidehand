import assert from 'node:assert/strict';
import test from 'node:test';
import {
  blockChatMath,
  chatMathBlockInterrupts,
  chatMathBlockStart,
  chatMathStart,
  inlineChatMath,
  isLikelyCurrencyOrProseMath,
} from './chat-math';

function extractAllInlineMath(input: string): Array<{ raw: string; tex: string; display: boolean }> {
  const matches: Array<{ raw: string; tex: string; display: boolean }> = [];
  let cursor = 0;
  while (cursor < input.length) {
    const offset = chatMathStart(input.slice(cursor));
    if (offset === undefined) break;
    const absIdx = cursor + offset;
    const prev = absIdx > 0 ? input[absIdx - 1] : undefined;
    const found = inlineChatMath(input.slice(absIdx), prev);
    if (found) {
      matches.push(found);
      cursor = absIdx + found.raw.length;
    } else {
      cursor = absIdx + 1;
    }
  }
  return matches;
}

test('chat-math blocks currency false positives across CJK prose and parenthesized prices', () => {
  const regressionText =
    'Namecheap 价格已取到（filmwits.com $12.08 首年 / $15.98 续费，无溢价标记）。批量核其余候选价格 + 历史存档内容。价格全部确认一致（$12.08 首年 / $15.98 续费，无溢价标记）。';
  assert.deepEqual(extractAllInlineMath(regressionText), []);
  assert.deepEqual(extractAllInlineMath('$12.08 / $15.98'), []);
  assert.deepEqual(extractAllInlineMath('($12.08/$15.98)'), []);
  assert.deepEqual(extractAllInlineMath('价格从 $50 涨到 $100，补贴 $20'), []);
  assert.deepEqual(extractAllInlineMath('预算 $100 USD，目录 $HOME 路径'), []);
  assert.deepEqual(extractAllInlineMath('环境变量 $HOME/$USER 与 $PATH'), []);
  assert.deepEqual(extractAllInlineMath('100$ 和 200$ 对比'), []);
  assert.deepEqual(extractAllInlineMath('escaped \\$x^2$ should not trigger'), []);
  assert.deepEqual(extractAllInlineMath('价格 $100 ($x)'), []);
  assert.deepEqual(extractAllInlineMath('echo "$FOO-$BAR"'), []);
  assert.deepEqual(extractAllInlineMath('总计 $100+$x 元'), []);
});

test('chat-math preserves genuine inline and display LaTeX expressions', () => {
  assert.deepEqual(extractAllInlineMath('质能方程 $E = mc^2$ 和 $\\alpha + \\beta$'), [
    { raw: '$E = mc^2$', tex: 'E = mc^2', display: false },
    { raw: '$\\alpha + \\beta$', tex: '\\alpha + \\beta', display: false },
  ]);

  assert.deepEqual(extractAllInlineMath('满足$x > 0$时成立，且 $1 + 2 = 3$'), [
    { raw: '$x > 0$', tex: 'x > 0', display: false },
    { raw: '$1 + 2 = 3$', tex: '1 + 2 = 3', display: false },
  ]);

  assert.deepEqual(extractAllInlineMath('支持 \\(a^2 + b^2 = c^2\\) 以及 \\[\\sum_{i=1}^n i\\]'), [
    { raw: '\\(a^2 + b^2 = c^2\\)', tex: 'a^2 + b^2 = c^2', display: false },
    { raw: '\\[\\sum_{i=1}^n i\\]', tex: '\\sum_{i=1}^n i', display: true },
  ]);

  assert.deepEqual(extractAllInlineMath('价格 $12.08 首年 / $15.98 续费，公式 $x^2 + 1$ 正常'), [
    { raw: '$x^2 + 1$', tex: 'x^2 + 1', display: false },
  ]);

  assert.deepEqual(extractAllInlineMath('中文公式 $总价 = 单价 \\times 数量$ 生效'), [
    { raw: '$总价 = 单价 \\times 数量$', tex: '总价 = 单价 \\times 数量', display: false },
  ]);

  assert.deepEqual(extractAllInlineMath('半开区间 $[0, 1)$ 与乘积 $a * b * c$'), [
    { raw: '$[0, 1)$', tex: '[0, 1)', display: false },
    { raw: '$a * b * c$', tex: 'a * b * c', display: false },
  ]);
});

test('chat-math parses block display math with $$ and \\[...\\]', () => {
  const dollarBlock = '$$\n\\frac{a}{b} + c\n$$\n';
  assert.equal(chatMathBlockStart(dollarBlock), 0);
  assert.deepEqual(blockChatMath(dollarBlock), {
    raw: dollarBlock,
    tex: '\\frac{a}{b} + c',
    display: true,
  });

  const bracketBlock = '  \\[\n  E = mc^2\n  \\]\n';
  assert.equal(chatMathBlockStart(bracketBlock), 0);
  assert.deepEqual(blockChatMath(bracketBlock), {
    raw: bracketBlock,
    tex: 'E = mc^2',
    display: true,
  });

  assert.equal(chatMathBlockInterrupts('intro line\n$$\nx^2\n$$\n', 20), true);
  assert.equal(isLikelyCurrencyOrProseMath('15.98 续费，无溢价标记）。'), true);
  assert.equal(isLikelyCurrencyOrProseMath('\\frac{1}{2}'), false);
});
