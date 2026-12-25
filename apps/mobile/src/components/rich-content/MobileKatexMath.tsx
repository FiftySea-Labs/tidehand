import React, { useEffect, useSyncExternalStore, type ReactNode } from 'react';
import { Platform, ScrollView, Text, View, type ColorValue, type ViewStyle } from 'react-native';
import { resolveInlineAttachmentTranslateY } from '../../features/bots/inlineTextLayout';
import {
  ensureKatexFontsLoaded,
  getKatexFontsLoaded,
  KATEX_FONT_METRICS,
  subscribeKatexFontsLoaded,
  type KatexFontFamily,
} from '../../features/media/katexFonts';
import {
  LARGE_OPERATORS,
  mathLength,
  mathText,
  operatorSpacing,
  sanitizeKatexMathColor,
  type MathElement,
  type MathNode,
} from '../../features/media/mobileKatexNative';

const AXIS_HEIGHT = 0.25;
const INK_OFFSET = 0.09;
const LINE_BOX_MARGIN = 0.25;
const TEXT_DESCENT = 0.24;
const INLINE_MATH_SCALE = 1.06;
const DISPLAY_MATH_SCALE = 1.15;
const SCRIPT_SCALES = [1, 0.7, 0.5] as const;
const LINE_HEIGHT = 1.2;
const SCRIPT_LINE_HEIGHT = 1.18;
const RULE_THICKNESS = 0.05;
const FUNCTION_APPLICATION = 0x2061;

const VARIANT_FONTS: Readonly<Record<string, KatexFontFamily>> = {
  normal: 'KaTeX_Main-Regular',
  italic: 'KaTeX_Math-Italic',
  bold: 'KaTeX_Main-Bold',
  'bold-italic': 'KaTeX_Math-BoldItalic',
  'double-struck': 'KaTeX_AMS-Regular',
  monospace: 'KaTeX_Typewriter-Regular',
};

const ARROWS_RIGHT = new Set([...'→⟶⇒⟹↦⟼']);
const ARROWS_LEFT = new Set([...'←⟵⇐⟸']);
const ARROWS_BOTH = new Set([...'↔⟷⇔⟺']);
const BRACES = new Set([...'⏞⏟⎴⎵']);
const RULES = new Set([...'‾¯_―─']);

interface MathContext {
  base: number;
  level: number;
  display: boolean;
  color: ColorValue;
}

function baselineCorrection(font: KatexFontFamily): number {
  const [ascender, descender, gap] = KATEX_FONT_METRICS[font];
  return (ascender - descender + gap) / 2 - AXIS_HEIGHT;
}

function metrics(context: MathContext) {
  const scale = SCRIPT_SCALES[Math.min(context.level, SCRIPT_SCALES.length - 1)] ?? 1;
  const size = context.base * scale;
  const lineHeight = context.level > 0 ? SCRIPT_LINE_HEIGHT : LINE_HEIGHT;
  return { size, lineHeight, line: size * lineHeight, rule: Math.max(1, RULE_THICKNESS * size) };
}

function scriptContext(context: MathContext, levels = 1): MathContext {
  return { ...context, level: context.level + levels, display: false };
}

function isElement(node: MathNode): node is MathElement {
  return typeof node !== 'string';
}

function keyedElements(nodes: readonly MathNode[]): Array<{ node: MathElement; key: string }> {
  const seen = new Map<string, number>();
  return nodes.filter(isElement).map((node) => {
    const count = seen.get(node.tag) ?? 0;
    seen.set(node.tag, count + 1);
    return { node, key: `${node.tag}-${count}` };
  });
}

function isLeafOperator(node: MathElement | undefined): boolean {
  return node?.tag === 'mo' && node.children.every((child) => !isElement(child));
}

function isFence(node: MathElement): boolean {
  return isLeafOperator(node) && (node.attributes.fence === 'true' || node.attributes.stretchy === 'true');
}

function isStretchy(node: MathElement | undefined): node is MathElement {
  return node !== undefined && isLeafOperator(node) && node.attributes.stretchy === 'true';
}

function isInvisibleOperator(text: string): boolean {
  const code = text.length === 1 ? text.codePointAt(0) : undefined;
  return code !== undefined && code >= FUNCTION_APPLICATION && code <= 0x2064;
}

function isArrow(text: string): boolean {
  return ARROWS_RIGHT.has(text) || ARROWS_LEFT.has(text) || ARROWS_BOTH.has(text);
}

function styledContext(node: MathElement, context: MathContext): MathContext {
  const { scriptlevel, displaystyle, mathcolor } = node.attributes;
  const parsedLevel = scriptlevel === undefined ? context.level : Number.parseInt(scriptlevel, 10);
  const nextLevel = Number.isNaN(parsedLevel)
    ? context.level
    : scriptlevel?.startsWith('+') || scriptlevel?.startsWith('-')
      ? Math.max(0, context.level + parsedLevel)
      : Math.max(0, parsedLevel);
  const safeColor = sanitizeKatexMathColor(mathcolor);
  return {
    ...context,
    level: nextLevel,
    display: displaystyle === undefined ? context.display : displaystyle === 'true',
    color: safeColor ?? context.color,
  };
}

function leafFont(node: MathElement): KatexFontFamily {
  const variant = node.attributes.mathvariant;
  if (variant && VARIANT_FONTS[variant]) {
    return VARIANT_FONTS[variant]!;
  }
  if (node.tag === 'mtext') return 'KaTeX_Main-Regular';
  if (node.tag !== 'mi') return 'KaTeX_Main-Regular';
  const chars = [...mathText(node)];
  return chars.length === 1 ? 'KaTeX_Math-Italic' : 'KaTeX_Main-Regular';
}

const heightCache = new WeakMap<MathElement, Map<string, number>>();

function heightOf(node: MathElement, context: MathContext): number {
  const key = `${context.base.toFixed(2)}:${context.level}:${context.display ? 1 : 0}`;
  let byContext = heightCache.get(node);
  if (!byContext) {
    byContext = new Map();
    heightCache.set(node, byContext);
  }
  const cached = byContext.get(key);
  if (cached !== undefined) return cached;
  const h = computeHeight(node, context);
  byContext.set(key, h);
  return h;
}

function rowHeight(nodes: readonly MathNode[], context: MathContext): number {
  return Math.max(0, ...nodes.filter(isElement).map((node) => heightOf(node, context)));
}

function operatorLayout(node: MathElement, context: MathContext) {
  const { size, lineHeight: baseLh } = metrics(context);
  const text = mathText(node);
  if (isInvisibleOperator(text)) return { text, large: false, lineHeight: 0, height: 0 };
  const large = LARGE_OPERATORS.has(text);
  const lineHeight = large ? (context.display ? 2.2 : 1.6) : baseLh;
  return { text, large, lineHeight, height: size * lineHeight };
}

function scriptsLayout(node: MathElement, context: MathContext) {
  const [base, first, second] = node.children.filter(isElement);
  const { line } = metrics(context);
  const script = scriptContext(context);
  const superscript = node.tag === 'msub' ? undefined : node.tag === 'msup' ? first : second;
  const subscript = node.tag === 'msup' ? undefined : first;
  const baseHeight = base ? heightOf(base, context) : 0;
  const gap = Math.max(0, baseHeight - line);
  const reserve = Math.max(
    superscript ? heightOf(superscript, script) : 0,
    subscript ? heightOf(subscript, script) : 0,
  );
  return { base, superscript, subscript, script, gap, reserve, height: Math.max(baseHeight, gap + 2 * reserve) };
}

function fractionLayout(node: MathElement, context: MathContext) {
  const [numerator, denominator] = node.children.filter(isElement);
  const { size, rule } = metrics(context);
  const part = context.display ? { ...context, display: false } : scriptContext(context);
  const thickness = node.attributes.linethickness === '0px' || node.attributes.linethickness === '0' ? 0 : rule;
  const margin = size * (context.display ? 0.05 : 0.02);
  const reserve = Math.max(numerator ? heightOf(numerator, part) : 0, denominator ? heightOf(denominator, part) : 0);
  return {
    numerator,
    denominator,
    part,
    thickness,
    margin,
    reserve,
    inkOffset: INK_OFFSET * metrics(part).size,
    height: thickness + 2 * margin + 2 * reserve,
  };
}

function radicalLayout(content: readonly MathNode[], index: MathNode | undefined, context: MathContext) {
  const { size, line, rule } = metrics(context);
  const padding = size * 0.08;
  const inner = rowHeight(content, context) + rule + padding;
  const indexElement = index && isElement(index) ? index : undefined;
  const indexContext = scriptContext(context, 2);
  const indexReserve = indexElement ? heightOf(indexElement, indexContext) : 0;
  return {
    padding,
    inner,
    scale: inner > line ? inner / line : 1,
    index: indexElement,
    indexContext,
    indexReserve,
    height: Math.max(inner, line, 2 * indexReserve),
  };
}

function stretchyHeight(text: string, context: MathContext): number {
  const { size, line, rule } = metrics(context);
  if (isArrow(text)) return line;
  if (BRACES.has(text)) return size * 0.25;
  if (RULES.has(text)) return rule + 2 * size * 0.08;
  return line;
}

function underOverLayout(node: MathElement, context: MathContext) {
  const [base, first, second] = node.children.filter(isElement);
  const over = node.tag === 'munder' ? undefined : node.tag === 'mover' ? first : second;
  const under = node.tag === 'mover' ? undefined : first;
  const script = scriptContext(context);
  const partHeight = (child: MathElement | undefined) => {
    if (!child) return 0;
    return isStretchy(child) ? stretchyHeight(mathText(child), context) : heightOf(child, script);
  };
  const baseHeight = base ? (isStretchy(base) ? stretchyHeight(mathText(base), context) : heightOf(base, context)) : 0;
  const accent = node.attributes.accent === 'true' && over !== undefined && isLeafOperator(over) && !isStretchy(over);
  const reserve = accent ? 0 : Math.max(partHeight(over), partHeight(under));
  return { base, over, under, script, accent, reserve, height: baseHeight + 2 * reserve };
}

function tableLayout(node: MathElement, context: MathContext) {
  const { size } = metrics(context);
  const rows = keyedElements(node.children).map(({ node: row, key }) => {
    const cells = keyedElements(row.children);
    return { key, cells, height: Math.max(0, ...cells.map((cell) => rowHeight(cell.node.children, context))) };
  });
  const alignments = (node.attributes.columnalign ?? 'center').split(/\s+/u);
  const colCount = Math.max(0, ...rows.map((row) => row.cells.length));
  const columns: Array<{ key: string; index: number; align: 'flex-start' | 'flex-end' | 'center' }> = [];
  for (let index = 0; index < colCount; index += 1) {
    const align = alignments[Math.min(index, alignments.length - 1)];
    columns.push({
      key: `col-${index}`,
      index,
      align: align === 'left' ? 'flex-start' : align === 'right' ? 'flex-end' : 'center',
    });
  }
  const columnSpacing = mathLength(node.attributes.columnspacing ?? '1em') * size;
  const rowSpacing = mathLength(node.attributes.rowspacing ?? '0.25em') * size;
  const height = rows.reduce((total, row) => total + row.height, 0) + rowSpacing * Math.max(0, rows.length - 1);
  return { rows, columns, columnSpacing, rowSpacing, height };
}

function computeHeight(node: MathElement, context: MathContext): number {
  const { size, line, rule } = metrics(context);
  switch (node.tag) {
    case 'mstyle':
      return rowHeight(node.children, styledContext(node, context));
    case 'mi':
    case 'mn':
    case 'mtext':
    case 'ms':
      return line;
    case 'mo':
      return isLeafOperator(node) ? operatorLayout(node, context).height : rowHeight(node.children, context);
    case 'mspace':
      return Math.max(0, mathLength(node.attributes.height) * size);
    case 'msup':
    case 'msub':
    case 'msubsup':
      return scriptsLayout(node, context).height;
    case 'mfrac':
      return fractionLayout(node, context).height;
    case 'msqrt':
      return radicalLayout(node.children, undefined, context).height;
    case 'mroot':
      return radicalLayout(node.children.slice(0, 1), node.children[1], context).height;
    case 'mover':
    case 'munder':
    case 'munderover':
      return underOverLayout(node, context).height;
    case 'menclose':
      return (
        rowHeight(node.children, context) +
        ((node.attributes.notation ?? '').includes('box') ? 2 * rule + 0.3 * size : 0)
      );
    case 'mtable':
      return tableLayout(node, context).height;
    default:
      return rowHeight(node.children, context);
  }
}

function rowOperatorSpacing(elements: readonly MathElement[], index: number, context: MathContext) {
  const node = elements[index];
  if (!node) return { before: 0, after: 0 };
  const { lspace, rspace } = node.attributes;
  if (lspace !== undefined || rspace !== undefined) {
    return { before: mathLength(lspace), after: mathLength(rspace) };
  }
  const text = mathText(node);
  if (text === String.fromCodePoint(FUNCTION_APPLICATION)) {
    const next = elements[index + 1];
    return { before: 0, after: next && isLeafOperator(next) && mathText(next) === '(' ? 0 : 0.1667 };
  }
  if (context.level > 0) return { before: 0, after: 0 };
  const spacing = operatorSpacing(text);
  if (spacing.before === 0.2222) {
    const previous = elements[index - 1];
    const closing = previous && isLeafOperator(previous) && /^[)\]}|⟩⌋⌉]$/u.test(mathText(previous));
    if (!previous || (isLeafOperator(previous) && !closing)) return { before: 0, after: 0 };
  }
  return {
    before: index > 0 ? spacing.before : 0,
    after: index < elements.length - 1 ? spacing.after : 0,
  };
}

function selectFenceFontAndScale(
  stretchTo: number | undefined,
  baseHeight: number,
  baseLineHeight: number,
): { font: KatexFontFamily; scaleY: number; lineHeight: number } {
  if (!stretchTo || stretchTo <= baseHeight * 1.1) {
    return { font: 'KaTeX_Main-Regular', scaleY: 1, lineHeight: baseLineHeight };
  }
  const ratio = stretchTo / Math.max(1, baseHeight);
  if (ratio <= 1.35) {
    return { font: 'KaTeX_Size1-Regular', scaleY: 1, lineHeight: baseLineHeight * 1.2 };
  }
  if (ratio <= 1.85) {
    return { font: 'KaTeX_Size2-Regular', scaleY: 1, lineHeight: baseLineHeight * 1.65 };
  }
  if (ratio <= 2.4) {
    return { font: 'KaTeX_Size3-Regular', scaleY: 1, lineHeight: baseLineHeight * 2.1 };
  }
  if (ratio <= 3.0) {
    return { font: 'KaTeX_Size4-Regular', scaleY: 1, lineHeight: baseLineHeight * 2.6 };
  }
  return {
    font: 'KaTeX_Size4-Regular',
    scaleY: Math.min(2.2, ratio / 2.6),
    lineHeight: baseLineHeight * 2.6,
  };
}

function Glyph({
  text,
  font,
  context,
  lineHeight = metrics(context).lineHeight,
  scaleY = 1,
  style,
}: {
  text: string;
  font: KatexFontFamily;
  context: MathContext;
  lineHeight?: number;
  scaleY?: number;
  style?: ViewStyle;
}) {
  const { size } = metrics(context);
  const [ascender, descender, gap] = KATEX_FONT_METRICS[font];
  const textLineHeight = Math.max(lineHeight, ascender + descender + gap + LINE_BOX_MARGIN) * size;
  return (
    <View style={[{ height: size * lineHeight, justifyContent: 'center' }, style]}>
      <Text
        allowFontScaling={false}
        style={{
          fontFamily: font,
          fontSize: size,
          lineHeight: textLineHeight,
          color: context.color,
          transform: [{ translateY: -baselineCorrection(font) * size }, { scaleY }],
        }}
      >
        {text}
      </Text>
    </View>
  );
}

function Operator({
  node,
  context,
  stretchTo,
  style,
}: {
  node: MathElement;
  context: MathContext;
  stretchTo?: number;
  style?: ViewStyle;
}) {
  const layout = operatorLayout(node, context);
  if (layout.height === 0) return <View style={style} />;

  if (stretchTo && isFence(node) && !layout.large) {
    const picked = selectFenceFontAndScale(stretchTo, layout.height, layout.lineHeight);
    return (
      <View style={style}>
        <Glyph
          text={layout.text}
          font={picked.font}
          context={context}
          lineHeight={picked.lineHeight}
          scaleY={picked.scaleY}
        />
      </View>
    );
  }

  const scale = stretchTo && stretchTo > layout.height ? stretchTo / layout.height : 1;
  const font: KatexFontFamily = layout.large
    ? context.display
      ? 'KaTeX_Size2-Regular'
      : 'KaTeX_Size1-Regular'
    : (VARIANT_FONTS[node.attributes.mathvariant ?? ''] ?? 'KaTeX_Main-Regular');
  return (
    <View style={style}>
      <Glyph text={layout.text} font={font} context={context} lineHeight={layout.lineHeight} scaleY={scale} />
    </View>
  );
}

function Space({ node, context }: { node: MathElement; context: MathContext }) {
  const { size } = metrics(context);
  const width = mathLength(node.attributes.width) * size;
  const height = mathLength(node.attributes.height) * size;
  const background = node.attributes.mathbackground ? context.color : undefined;
  return (
    <View
      style={width < 0 ? { marginRight: width } : { width, height, backgroundColor: background }}
      accessibilityElementsHidden
    />
  );
}

function Stack({
  above,
  middle,
  below,
  reserve,
  align = 'center',
}: {
  above?: ReactNode;
  middle?: ReactNode;
  below?: ReactNode;
  reserve: number;
  align?: 'center' | 'flex-start';
}) {
  return (
    <View style={{ alignItems: align }}>
      <View style={{ height: reserve, justifyContent: 'flex-end', alignItems: align }}>{above}</View>
      {middle}
      <View style={{ height: reserve, justifyContent: 'flex-start', alignItems: align }}>{below}</View>
    </View>
  );
}

function Scripts({ node, context }: { node: MathElement; context: MathContext }) {
  const layout = scriptsLayout(node, context);
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center' }}>
      {layout.base ? <MathNodeView node={layout.base} context={context} /> : null}
      <Stack
        align="flex-start"
        reserve={layout.reserve}
        above={layout.superscript ? <MathNodeView node={layout.superscript} context={layout.script} /> : null}
        middle={<View style={{ height: layout.gap }} />}
        below={layout.subscript ? <MathNodeView node={layout.subscript} context={layout.script} /> : null}
      />
    </View>
  );
}

function Fraction({ node, context }: { node: MathElement; context: MathContext }) {
  const layout = fractionLayout(node, context);
  const { size } = metrics(context);
  return (
    <View style={{ paddingHorizontal: size * 0.12 }}>
      <Stack
        reserve={layout.reserve}
        above={
          layout.numerator ? (
            <View style={{ transform: [{ translateY: layout.inkOffset }] }}>
              <MathNodeView node={layout.numerator} context={layout.part} />
            </View>
          ) : null
        }
        middle={
          <View
            style={{
              alignSelf: 'stretch',
              height: layout.thickness,
              marginVertical: layout.margin,
              backgroundColor: layout.thickness ? context.color : undefined,
            }}
          />
        }
        below={
          layout.denominator ? (
            <View style={{ transform: [{ translateY: layout.inkOffset }] }}>
              <MathNodeView node={layout.denominator} context={layout.part} />
            </View>
          ) : null
        }
      />
    </View>
  );
}

function Radical({
  content,
  index,
  context,
}: {
  content: readonly MathNode[];
  index?: MathNode;
  context: MathContext;
}) {
  const layout = radicalLayout(content, index, context);
  const { size, rule } = metrics(context);
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center' }}>
      {layout.index ? (
        <View style={{ marginRight: -size * 0.35, zIndex: 1 }}>
          <Stack
            reserve={layout.indexReserve}
            above={<MathNodeView node={layout.index} context={layout.indexContext} />}
          />
        </View>
      ) : null}
      <Glyph text="√" font="KaTeX_Main-Regular" context={context} scaleY={layout.scale} />
      <View style={{ borderTopWidth: rule, borderColor: context.color, paddingTop: layout.padding }}>
        <MathRow nodes={content} context={context} style={{ paddingHorizontal: size * 0.06 }} />
      </View>
    </View>
  );
}

function StretchyMark({ text, context, over }: { text: string; context: MathContext; over: boolean }) {
  const { size, rule } = metrics(context);
  const line = <View style={{ flexGrow: 1, height: rule, backgroundColor: context.color }} />;
  const arrow = (glyph: string, side: 'left' | 'right') => (
    <Glyph
      text={glyph}
      font="KaTeX_Main-Regular"
      context={context}
      style={side === 'right' ? { marginLeft: -size * 0.5 } : { marginRight: -size * 0.5 }}
    />
  );
  if (isArrow(text)) {
    const both = ARROWS_BOTH.has(text);
    return (
      <View style={{ alignSelf: 'stretch', flexDirection: 'row', alignItems: 'center', minWidth: size }}>
        {ARROWS_LEFT.has(text) || both ? arrow(both ? '←' : text, 'left') : null}
        {line}
        {ARROWS_RIGHT.has(text) || both ? arrow(both ? '→' : text, 'right') : null}
      </View>
    );
  }
  if (BRACES.has(text)) {
    return (
      <View
        style={{
          alignSelf: 'stretch',
          height: stretchyHeight(text, context),
          borderColor: context.color,
          borderLeftWidth: rule,
          borderRightWidth: rule,
          ...(over ? { borderTopWidth: rule } : { borderBottomWidth: rule }),
        }}
      />
    );
  }
  if (RULES.has(text)) {
    return (
      <View
        style={{ alignSelf: 'stretch', height: rule, marginVertical: size * 0.08, backgroundColor: context.color }}
      />
    );
  }
  return <Glyph text={text} font="KaTeX_Main-Regular" context={context} />;
}

function UnderOver({ node, context }: { node: MathElement; context: MathContext }) {
  const layout = underOverLayout(node, context);
  const { size } = metrics(context);
  const renderPart = (child: MathElement | undefined, over: boolean) => {
    if (!child) return null;
    if (isStretchy(child)) return <StretchyMark text={mathText(child)} context={context} over={over} />;
    return <MathNodeView node={child} context={layout.script} />;
  };
  const base = layout.base;
  const baseView = base ? (
    isStretchy(base) ? (
      <View style={{ alignSelf: 'stretch', minWidth: mathLength(base.attributes.minsize) * size }}>
        <StretchyMark text={mathText(base)} context={context} over />
      </View>
    ) : (
      <MathNodeView node={base} context={context} />
    )
  ) : null;

  if (layout.accent && layout.over) {
    return (
      <View style={{ alignItems: 'center' }}>
        {baseView}
        <View
          pointerEvents="none"
          style={{ position: 'absolute', top: -size * 0.2, left: 0, right: 0, alignItems: 'center' }}
        >
          <Glyph text={mathText(layout.over)} font="KaTeX_Main-Regular" context={context} />
        </View>
      </View>
    );
  }
  return (
    <Stack
      reserve={layout.reserve}
      above={renderPart(layout.over, true)}
      middle={baseView}
      below={renderPart(layout.under, false)}
    />
  );
}

function MathTable({ node, context }: { node: MathElement; context: MathContext }) {
  const layout = tableLayout(node, context);
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: layout.columnSpacing }}>
      {layout.columns.map((column) => (
        <View key={column.key} style={{ alignItems: column.align, gap: layout.rowSpacing }}>
          {layout.rows.map((row) => {
            const cell = row.cells[column.index];
            return (
              <View key={row.key} style={{ height: row.height, justifyContent: 'center' }}>
                {cell ? <MathRow nodes={cell.node.children} context={context} /> : null}
              </View>
            );
          })}
        </View>
      ))}
    </View>
  );
}

function MathNodeView({ node, context }: { node: MathElement; context: MathContext }): ReactNode {
  switch (node.tag) {
    case 'mstyle':
      return <MathRow nodes={node.children} context={styledContext(node, context)} />;
    case 'mpadded': {
      const { size } = metrics(context);
      const left = mathLength(node.attributes.lspace);
      const width = node.attributes.width?.startsWith('+') ? mathLength(node.attributes.width) : 0;
      return (
        <MathRow
          nodes={node.children}
          context={context}
          style={{ paddingLeft: left * size, paddingRight: Math.max(0, width - left) * size }}
        />
      );
    }
    case 'mphantom':
      return <MathRow nodes={node.children} context={context} style={{ opacity: 0 }} />;
    case 'menclose': {
      const { size, rule } = metrics(context);
      const boxed = (node.attributes.notation ?? '').includes('box');
      return (
        <View
          style={
            boxed
              ? { borderWidth: rule, borderColor: context.color, padding: size * 0.15 }
              : { paddingHorizontal: size * 0.05 }
          }
        >
          <MathRow nodes={node.children} context={context} />
        </View>
      );
    }
    case 'mi':
    case 'mn':
    case 'mtext':
    case 'ms':
      return <Glyph text={mathText(node)} font={leafFont(node)} context={context} />;
    case 'mo':
      return isLeafOperator(node) ? (
        <Operator node={node} context={context} />
      ) : (
        <MathRow nodes={node.children} context={context} />
      );
    case 'mspace':
      return <Space node={node} context={context} />;
    case 'msup':
    case 'msub':
    case 'msubsup':
      return <Scripts node={node} context={context} />;
    case 'mfrac':
      return <Fraction node={node} context={context} />;
    case 'msqrt':
      return <Radical content={node.children} context={context} />;
    case 'mroot':
      return <Radical content={node.children.slice(0, 1)} index={node.children[1]} context={context} />;
    case 'mover':
    case 'munder':
    case 'munderover':
      return <UnderOver node={node} context={context} />;
    case 'mtable':
      return <MathTable node={node} context={context} />;
    default:
      return <MathRow nodes={node.children} context={context} />;
  }
}

function MathRow({ nodes, context, style }: { nodes: readonly MathNode[]; context: MathContext; style?: ViewStyle }) {
  const keyed = keyedElements(nodes);
  const elements = keyed.map((entry) => entry.node);
  const enclosed = Math.max(0, ...elements.filter((node) => !isFence(node)).map((node) => heightOf(node, context)));
  const { size } = metrics(context);
  return (
    <View style={[{ flexDirection: 'row', alignItems: 'center' }, style]}>
      {keyed.map(({ node, key }, index) => {
        if (!isLeafOperator(node)) {
          return <MathNodeView key={key} node={node} context={context} />;
        }
        const spacing = rowOperatorSpacing(elements, index, context);
        return (
          <Operator
            key={key}
            node={node}
            context={context}
            stretchTo={isFence(node) ? enclosed : undefined}
            style={{ marginLeft: spacing.before * size, marginRight: spacing.after * size }}
          />
        );
      })}
    </View>
  );
}

/**
 * Tier 1 zero-WebView React Native KaTeX renderer.
 * Renders a pre-parsed MathML AST directly as `<View>` + `<Text>` primitives using the
 * bundled core KaTeX `.ttf` fonts at 60fps with zero WebView slot consumption.
 */
export const MobileKatexMath = React.memo(function MobileKatexMath(props: {
  tree: MathElement;
  tex: string;
  displayMode: boolean;
  fontSize: number;
  lineHeight?: number;
  color: ColorValue;
}) {
  const fontsLoaded = useSyncExternalStore(subscribeKatexFontsLoaded, getKatexFontsLoaded, getKatexFontsLoaded);
  useEffect(() => {
    if (!fontsLoaded) {
      void ensureKatexFontsLoaded();
    }
  }, [fontsLoaded]);
  const fontEpochKey = fontsLoaded ? 'katex-loaded' : 'katex-pending';
  const scale = props.displayMode ? DISPLAY_MATH_SCALE : INLINE_MATH_SCALE;
  const context: MathContext = {
    base: props.fontSize * scale,
    level: 0,
    display: props.displayMode,
    color: props.color,
  };

  if (props.displayMode) {
    return (
      <ScrollView
        horizontal
        nestedScrollEnabled
        directionalLockEnabled
        alwaysBounceHorizontal={false}
        showsHorizontalScrollIndicator={false}
        style={{ flexGrow: 0 }}
        contentContainerStyle={{
          flexGrow: 1,
          justifyContent: 'center',
          alignItems: 'center',
          paddingHorizontal: 14,
          paddingVertical: 12,
        }}
        accessible
        accessibilityLabel={props.tex}
      >
        <MathRow key={fontEpochKey} nodes={props.tree.children} context={context} />
      </ScrollView>
    );
  }

  const height = rowHeight(props.tree.children, context);
  const effectiveLineHeight = props.lineHeight ?? Math.max(24, Math.round(props.fontSize) + 10);
  // Compensate for `Glyph`'s internal upward `-baselineCorrection` shift (~0.18 * fontSize)
  // so inline KaTeX formulas center visually against surrounding CJK and Latin prose.
  const iosMathGlyphCompensation = Math.round(props.fontSize * 0.22 * 2) / 2;
  const shift =
    Platform.OS === 'ios'
      ? resolveInlineAttachmentTranslateY({
          platform: 'ios',
          fontSize: props.fontSize,
          lineHeight: effectiveLineHeight,
          boxHeight: height,
        }) + iosMathGlyphCompensation
      : height / 2 - TEXT_DESCENT * props.fontSize - AXIS_HEIGHT * metrics(context).size;
  return (
    <View
      collapsable={false}
      accessible
      accessibilityLabel={props.tex}
      style={{
        transform: [{ translateY: shift }],
        paddingHorizontal: Math.max(2, props.fontSize * 0.12),
      }}
    >
      <MathRow key={fontEpochKey} nodes={props.tree.children} context={context} />
    </View>
  );
});
