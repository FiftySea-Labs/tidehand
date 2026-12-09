import React, { useMemo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import Svg, { Circle, G, Line, Path, Polygon, Rect, Text as SvgText } from 'react-native-svg';
import {
  measureVisualUnits,
  parseMermaidLite,
  truncateByVisualUnits,
  type MermaidFlowNode,
} from '../../features/bots/mermaidLite';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { AdaptiveSheetModal } from '../AdaptiveSheetFrame';
import { Reicon } from '../Reicon';

/**
 * Native 60fps offline `react-native-svg` Mermaid renderer for Mobile
 * (`flowchart`, `graph`, `stateDiagram`, `sequenceDiagram`, `pie`).
 * Falls back cleanly to syntax-highlighted code for unsupported exotic dialects.
 */
export const MobileMermaidBlock = React.memo(function MobileMermaidBlock(props: {
  blockKey: string;
  code: string;
  language: MobileLanguage;
  isCopied: boolean;
  onCopy: (key: string, text: string) => void;
  renderCodeFallback: (code: string) => React.ReactNode;
}) {
  const { theme } = useMobileTheme();
  const parsed = useMemo(() => parseMermaidLite(props.code), [props.code]);
  const [mode, setMode] = useState<'preview' | 'code'>('preview');
  const [expanded, setExpanded] = useState(false);

  const piePalette = useMemo(
    () => [
      theme.colors.accent,
      theme.colors.info,
      theme.colors.success,
      theme.colors.warning,
      theme.colors.danger,
      theme.colors.textSecondary,
    ],
    [theme.colors],
  );

  if (!parsed) {
    return <>{props.renderCodeFallback(props.code)}</>;
  }

  const renderDiagram = () => {
    if (parsed.kind === 'flowchart') {
      const nodeById = new Map<string, MermaidFlowNode>(parsed.nodes.map((n) => [n.id, n]));
      return (
        <Svg width={parsed.width} height={parsed.height} viewBox={`0 0 ${parsed.width} ${parsed.height}`}>
          {parsed.edges.map((edge, idx) => {
            const from = nodeById.get(edge.from);
            const to = nodeById.get(edge.to);
            if (!from || !to) return null;
            const isLR = parsed.direction === 'LR';
            const isBackEdge = isLR ? to.x < from.x : to.y < from.y;
            const x1 = isLR ? from.x + from.w : from.x + from.w / 2;
            const y1 = isLR ? from.y + from.h / 2 : from.y + from.h;
            const x2 = isLR ? to.x : to.x + to.w / 2;
            const y2 = isLR ? to.y + to.h / 2 : to.y;
            const mx = (x1 + x2) / 2;
            const my = (y1 + y2) / 2;
            const d = isBackEdge
              ? isLR
                ? `M ${x1} ${y1} C ${x1 + 36} ${y1 - 44}, ${x2 - 36} ${y2 - 44}, ${x2} ${y2}`
                : `M ${x1} ${y1} C ${Math.max(x1, x2) + 64} ${y1 + 24}, ${Math.max(x1, x2) + 64} ${y2 - 24}, ${x2} ${y2}`
              : isLR
                ? `M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`
                : `M ${x1} ${y1} C ${x1} ${my}, ${x2} ${my}, ${x2} ${y2}`;
            // Use terminal Bezier tangent so arrowheads enter target nodes along the curve axis.
            const ang = isLR ? 0 : Math.PI / 2;
            const ah = 7;
            const p1x = x2 - ah * Math.cos(ang - 0.45);
            const p1y = y2 - ah * Math.sin(ang - 0.45);
            const p2x = x2 - ah * Math.cos(ang + 0.45);
            const p2y = y2 - ah * Math.sin(ang + 0.45);
            const edgeLabelText = edge.label ? truncateByVisualUnits(edge.label, 16) : '';
            const edgeLabelW = edgeLabelText ? Math.min(132, measureVisualUnits(edgeLabelText) * 6.4 + 16) : 0;
            return (
              <G key={`e-${idx}`}>
                <Path
                  d={d}
                  fill="none"
                  stroke={theme.colors.muted}
                  strokeWidth={edge.thick ? 2.2 : 1.4}
                  strokeDasharray={edge.dashed ? '4,4' : undefined}
                />
                <Polygon points={`${x2},${y2} ${p1x},${p1y} ${p2x},${p2y}`} fill={theme.colors.muted} />
                {edgeLabelText ? (
                  <G>
                    <Rect
                      x={mx - edgeLabelW / 2}
                      y={my - 9}
                      width={edgeLabelW}
                      height={18}
                      rx={6}
                      fill={theme.colors.surface}
                      stroke={theme.colors.border}
                      strokeWidth={0.8}
                    />
                    <SvgText x={mx} y={my + 3.5} fontSize={10} fill={theme.colors.textSecondary} textAnchor="middle">
                      {edgeLabelText}
                    </SvgText>
                  </G>
                ) : null}
              </G>
            );
          })}
          {parsed.nodes.map((node) => {
            const cx = node.x + node.w / 2;
            const cy = node.y + node.h / 2;
            const maxLabelUnits = Math.max(8, Math.floor((node.w - 22) / 6.8));
            const labelText = truncateByVisualUnits(node.label, maxLabelUnits);
            return (
              <G key={node.id}>
                {node.shape === 'diamond' ? (
                  <Polygon
                    points={`${cx},${node.y - 3} ${node.x + node.w + 4},${cy} ${cx},${node.y + node.h + 3} ${node.x - 4},${cy}`}
                    fill={theme.colors.surface}
                    stroke={theme.colors.fieldBorder}
                    strokeWidth={1.3}
                  />
                ) : node.shape === 'circle' ? (
                  <Circle
                    cx={cx}
                    cy={cy}
                    r={Math.min(node.w, node.h) / 2}
                    fill={theme.colors.surface}
                    stroke={theme.colors.fieldBorder}
                    strokeWidth={1.3}
                  />
                ) : (
                  <Rect
                    x={node.x}
                    y={node.y}
                    width={node.w}
                    height={node.h}
                    rx={node.shape === 'stadium' ? 21 : node.shape === 'round' ? 12 : 8}
                    fill={theme.colors.surface}
                    stroke={theme.colors.fieldBorder}
                    strokeWidth={1.3}
                  />
                )}
                <SvgText
                  x={cx}
                  y={cy + 4}
                  fontSize={11.5}
                  fontWeight="500"
                  fill={theme.colors.text}
                  textAnchor="middle"
                >
                  {labelText}
                </SvgText>
              </G>
            );
          })}
        </Svg>
      );
    }

    if (parsed.kind === 'sequence') {
      return (
        <Svg width={parsed.width} height={parsed.height} viewBox={`0 0 ${parsed.width} ${parsed.height}`}>
          {parsed.participants.map((p) => (
            <G key={p.id}>
              <Line
                x1={p.x}
                y1={46}
                x2={p.x}
                y2={parsed.height - 14}
                stroke={theme.colors.border}
                strokeDasharray="4,4"
                strokeWidth={1.2}
              />
              <Rect
                x={p.x - p.w / 2}
                y={12}
                width={p.w}
                height={34}
                rx={8}
                fill={theme.colors.surface}
                stroke={theme.colors.fieldBorder}
                strokeWidth={1.2}
              />
              <SvgText x={p.x} y={33} fontSize={11.5} fontWeight="600" fill={theme.colors.text} textAnchor="middle">
                {p.label}
              </SvgText>
            </G>
          ))}
          {parsed.messages.map((m, idx) => {
            if (m.self) {
              return (
                <G key={idx}>
                  <Path
                    d={`M ${m.fromX} ${m.y} H ${m.fromX + 32} V ${m.y + 18} H ${m.fromX}`}
                    fill="none"
                    stroke={theme.colors.muted}
                    strokeWidth={1.4}
                    strokeDasharray={m.dashed ? '4,3' : undefined}
                  />
                  <SvgText x={m.fromX + 38} y={m.y + 12} fontSize={10.5} fill={theme.colors.textSecondary}>
                    {truncateByVisualUnits(m.label, 22)}
                  </SvgText>
                </G>
              );
            }
            const dir = m.toX >= m.fromX ? 1 : -1;
            const mx = (m.fromX + m.toX) / 2;
            return (
              <G key={idx}>
                <Line
                  x1={m.fromX}
                  y1={m.y}
                  x2={m.toX}
                  y2={m.y}
                  stroke={theme.colors.muted}
                  strokeWidth={1.4}
                  strokeDasharray={m.dashed ? '4,3' : undefined}
                />
                <Polygon
                  points={`${m.toX},${m.y} ${m.toX - dir * 7},${m.y - 4} ${m.toX - dir * 7},${m.y + 4}`}
                  fill={theme.colors.muted}
                />
                <SvgText x={mx} y={m.y - 6} fontSize={10.5} fill={theme.colors.textSecondary} textAnchor="middle">
                  {truncateByVisualUnits(m.label, 26)}
                </SvgText>
              </G>
            );
          })}
        </Svg>
      );
    }

    const cx = 76;
    const cy = 76;
    const r = 64;
    let angle = -Math.PI / 2;
    return (
      <View style={styles.pieWrap}>
        <View style={styles.pieRow}>
          <Svg width={152} height={152} viewBox="0 0 152 152">
            {parsed.slices.map((slice, idx) => {
              const sweep = slice.fraction * Math.PI * 2;
              const start = angle;
              const end = angle + sweep;
              angle = end;
              if (slice.fraction >= 0.999) {
                return <Circle key={idx} cx={cx} cy={cy} r={r} fill={piePalette[idx % piePalette.length]} />;
              }
              const largeArc = sweep > Math.PI ? 1 : 0;
              const x1 = cx + r * Math.cos(start);
              const y1 = cy + r * Math.sin(start);
              const x2 = cx + r * Math.cos(end);
              const y2 = cy + r * Math.sin(end);
              return (
                <Path
                  key={idx}
                  d={`M ${cx} ${cy} L ${x1} ${y1} A ${r} ${r} 0 ${largeArc} 1 ${x2} ${y2} Z`}
                  fill={piePalette[idx % piePalette.length]}
                />
              );
            })}
          </Svg>
          <View style={styles.pieLegend}>
            {parsed.slices.map((s, idx) => (
              <View key={idx} style={styles.pieLegendRow}>
                <View style={[styles.swatch, { backgroundColor: piePalette[idx % piePalette.length] }]} />
                <Text style={{ color: theme.colors.text, fontSize: 12, flex: 1 }} numberOfLines={1}>
                  {s.label}
                </Text>
                <Text style={{ color: theme.colors.muted, fontSize: 11.5, fontVariant: ['tabular-nums'] }}>
                  {Math.round(s.fraction * 100)}%
                </Text>
              </View>
            ))}
          </View>
        </View>
      </View>
    );
  };

  return (
    <>
      <View style={[styles.card, { backgroundColor: theme.colors.surfaceL2, borderColor: theme.colors.border }]}>
        <View style={[styles.header, { borderBottomColor: theme.colors.border }]}>
          <Text style={{ color: theme.colors.muted, fontSize: 11.5, fontWeight: '600', flex: 1 }} numberOfLines={1}>
            {parsed.kind === 'pie' && parsed.title ? `mermaid · ${parsed.title}` : `mermaid · ${parsed.kind}`}
          </Text>
          <View style={styles.actions}>
            <Pressable onPress={() => setExpanded(true)} hitSlop={8}>
              <Text style={{ color: theme.colors.accent, fontSize: 11.5, fontWeight: '600' }}>
                {tMobile(props.language, 'mobile.inbox.expand')}
              </Text>
            </Pressable>
            <Pressable onPress={() => setMode((m) => (m === 'preview' ? 'code' : 'preview'))} hitSlop={8}>
              <Text style={{ color: theme.colors.muted, fontSize: 11.5, fontWeight: '600' }}>
                {mode === 'preview'
                  ? tMobile(props.language, 'mobile.inbox.source')
                  : tMobile(props.language, 'mobile.inbox.preview')}
              </Text>
            </Pressable>
            <Pressable onPress={() => props.onCopy(props.blockKey, props.code)} hitSlop={8}>
              <Reicon
                name={props.isCopied ? 'check' : 'copy'}
                color={props.isCopied ? theme.colors.successFg : theme.colors.muted}
                size={13}
                boxSize={16}
              />
            </Pressable>
          </View>
        </View>

        {mode === 'code' ? (
          props.renderCodeFallback(props.code)
        ) : parsed.kind === 'pie' ? (
          renderDiagram()
        ) : (
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.stagePad}>
            {renderDiagram()}
          </ScrollView>
        )}
      </View>

      <AdaptiveSheetModal visible={expanded} onClose={() => setExpanded(false)} showIosGrabber maxWidth={900}>
        <View style={[styles.header, { borderBottomColor: theme.colors.border, paddingVertical: 12 }]}>
          <Pressable onPress={() => setExpanded(false)} hitSlop={12}>
            <Reicon name="x" color={theme.colors.text} size={18} />
          </Pressable>
          <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '600', flex: 1 }}>Mermaid</Text>
        </View>
        <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 16 }}>
          {parsed.kind === 'pie' ? (
            renderDiagram()
          ) : (
            <ScrollView horizontal showsHorizontalScrollIndicator={false}>
              {renderDiagram()}
            </ScrollView>
          )}
        </ScrollView>
      </AdaptiveSheetModal>
    </>
  );
});

const styles = StyleSheet.create({
  card: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  actions: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  stagePad: { padding: 8 },
  pieWrap: { padding: 14 },
  pieRow: { flexDirection: 'row', alignItems: 'center', gap: 14, flexWrap: 'wrap' },
  pieLegend: { flex: 1, minWidth: 130, gap: 6 },
  pieLegendRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  swatch: { width: 8, height: 8, borderRadius: 4 },
});
