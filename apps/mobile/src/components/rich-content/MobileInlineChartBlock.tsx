import React, { useMemo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import Svg, { Circle, G, Line, Path, Rect, Text as SvgText } from 'react-native-svg';
import { formatChartValue, parseInlineChartSpec } from '@tidehand/composer-kit';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { Reicon } from '../Reicon';

/**
 * Native 60fps `react-native-svg` renderer for Markdown ```` ```chart ```` / ```` ```chart-json ````
 * blocks (`bar`, `line`, `area`, `pie`, `donut`) sharing Desktop's `parseInlineChartSpec` contract.
 */
export const MobileInlineChartBlock = React.memo(function MobileInlineChartBlock(props: {
  blockKey: string;
  raw: string;
  language: MobileLanguage;
  isCopied: boolean;
  onCopy: (key: string, text: string) => void;
  renderCodeFallback: (code: string) => React.ReactNode;
}) {
  const { theme } = useMobileTheme();
  const spec = useMemo(() => parseInlineChartSpec(props.raw), [props.raw]);
  const [mode, setMode] = useState<'preview' | 'code'>('preview');

  const palette = useMemo(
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

  if (!spec) {
    return <>{props.renderCodeFallback(props.raw)}</>;
  }

  const isRadial = spec.type === 'pie' || spec.type === 'donut';
  const chartW = Math.max(300, spec.labels.length * 52 + 64);
  const chartH = isRadial ? 188 : 210;

  return (
    <View style={[styles.card, { backgroundColor: theme.colors.surfaceL2, borderColor: theme.colors.border }]}>
      <View style={[styles.header, { borderBottomColor: theme.colors.border }]}>
        <Text style={{ color: theme.colors.text, fontSize: 12.5, fontWeight: '600', flex: 1 }} numberOfLines={1}>
          {spec.title ?? `chart · ${spec.type}`}
        </Text>
        <View style={styles.actions}>
          <Pressable onPress={() => setMode((m) => (m === 'preview' ? 'code' : 'preview'))} hitSlop={8}>
            <Text style={{ color: theme.colors.muted, fontSize: 11.5, fontWeight: '600' }}>
              {mode === 'preview'
                ? tMobile(props.language, 'mobile.inbox.source')
                : tMobile(props.language, 'mobile.inbox.preview')}
            </Text>
          </Pressable>
          <Pressable onPress={() => props.onCopy(props.blockKey, props.raw)} style={styles.copyBtn} hitSlop={8}>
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
        props.renderCodeFallback(props.raw)
      ) : isRadial ? (
        <View style={styles.radialWrap}>
          {(() => {
            const values = spec.series[0]?.values ?? [];
            const total = values.reduce((a, b) => a + Math.max(0, b), 0) || 1;
            const cx = 84;
            const cy = 84;
            const outerR = 70;
            const innerR = spec.type === 'donut' ? 38 : 0;
            let angle = -Math.PI / 2;
            return (
              <View style={styles.radialRow}>
                <Svg width={168} height={168} viewBox="0 0 168 168">
                  {values.map((val, idx) => {
                    const frac = Math.max(0, val) / total;
                    const sweep = frac * Math.PI * 2;
                    const start = angle;
                    const end = angle + sweep;
                    angle = end;
                    if (frac <= 0) return null;
                    if (frac >= 0.999) {
                      return (
                        <G key={idx}>
                          <Circle cx={cx} cy={cy} r={outerR} fill={palette[idx % palette.length]} />
                          {innerR > 0 ? <Circle cx={cx} cy={cy} r={innerR} fill={theme.colors.surfaceL2} /> : null}
                        </G>
                      );
                    }
                    const largeArc = sweep > Math.PI ? 1 : 0;
                    const x1 = cx + outerR * Math.cos(start);
                    const y1 = cy + outerR * Math.sin(start);
                    const x2 = cx + outerR * Math.cos(end);
                    const y2 = cy + outerR * Math.sin(end);
                    const d =
                      innerR > 0
                        ? [
                            `M ${x1} ${y1}`,
                            `A ${outerR} ${outerR} 0 ${largeArc} 1 ${x2} ${y2}`,
                            `L ${cx + innerR * Math.cos(end)} ${cy + innerR * Math.sin(end)}`,
                            `A ${innerR} ${innerR} 0 ${largeArc} 0 ${cx + innerR * Math.cos(start)} ${cy + innerR * Math.sin(start)}`,
                            'Z',
                          ].join(' ')
                        : `M ${cx} ${cy} L ${x1} ${y1} A ${outerR} ${outerR} 0 ${largeArc} 1 ${x2} ${y2} Z`;
                    return <Path key={idx} d={d} fill={palette[idx % palette.length]} />;
                  })}
                </Svg>
                <View style={styles.legendCol}>
                  {spec.labels.map((label, idx) => {
                    const v = values[idx] ?? 0;
                    const pct = Math.round((Math.max(0, v) / total) * 100);
                    return (
                      <View key={idx} style={styles.legendRow}>
                        <View style={[styles.swatch, { backgroundColor: palette[idx % palette.length] }]} />
                        <Text style={{ color: theme.colors.text, fontSize: 12, flex: 1 }} numberOfLines={1}>
                          {label}
                        </Text>
                        <Text
                          style={{
                            color: theme.colors.muted,
                            fontSize: 11.5,
                            fontVariant: ['tabular-nums'],
                          }}
                        >
                          {formatChartValue(v, spec.unit)} ({pct}%)
                        </Text>
                      </View>
                    );
                  })}
                </View>
              </View>
            );
          })()}
        </View>
      ) : (
        <View style={{ paddingVertical: 10 }}>
          <ScrollView horizontal showsHorizontalScrollIndicator={false}>
            {(() => {
              const allVals = spec.series.flatMap((s) => s.values);
              const rawMax = Math.max(...allVals, 0);
              const rawMin = Math.min(...allVals, 0);
              const span = rawMax - rawMin || 1;
              const padL = 44;
              const padR = 16;
              const padT = 18;
              const padB = 34;
              const plotW = chartW - padL - padR;
              const plotH = chartH - padT - padB;
              const toY = (v: number) => padT + plotH - ((v - rawMin) / span) * plotH;
              const zeroY = toY(0);
              const n = spec.labels.length;
              const groupW = plotW / Math.max(n, 1);

              return (
                <Svg width={chartW} height={chartH} viewBox={`0 0 ${chartW} ${chartH}`}>
                  {[0, 0.5, 1].map((t, i) => {
                    const val = rawMin + span * t;
                    const y = toY(val);
                    return (
                      <G key={i}>
                        <Line
                          x1={padL}
                          y1={y}
                          x2={chartW - padR}
                          y2={y}
                          stroke={theme.colors.border}
                          strokeDasharray="3,3"
                          strokeWidth={1}
                        />
                        <SvgText x={padL - 6} y={y + 3.5} fontSize={10} fill={theme.colors.muted} textAnchor="end">
                          {formatChartValue(val, spec.unit)}
                        </SvgText>
                      </G>
                    );
                  })}

                  {spec.type === 'bar'
                    ? spec.labels.map((label, idx) => {
                        const sCount = spec.series.length;
                        const innerW = Math.min(groupW * 0.72, 48);
                        const barW = Math.max(6, (innerW - (sCount - 1) * 3) / sCount);
                        const startX = padL + idx * groupW + (groupW - innerW) / 2;
                        return (
                          <G key={idx}>
                            {spec.series.map((s, sIdx) => {
                              const v = s.values[idx] ?? 0;
                              const y = toY(v);
                              const top = Math.min(y, zeroY);
                              const h = Math.max(2, Math.abs(zeroY - y));
                              return (
                                <Rect
                                  key={sIdx}
                                  x={startX + sIdx * (barW + 3)}
                                  y={top}
                                  width={barW}
                                  height={h}
                                  rx={3}
                                  fill={palette[sIdx % palette.length]}
                                />
                              );
                            })}
                            <SvgText
                              x={padL + idx * groupW + groupW / 2}
                              y={chartH - 12}
                              fontSize={10}
                              fill={theme.colors.muted}
                              textAnchor="middle"
                            >
                              {label.slice(0, 10)}
                            </SvgText>
                          </G>
                        );
                      })
                    : spec.series.map((s, sIdx) => {
                        const color = palette[sIdx % palette.length]!;
                        const pts = s.values.map((v, idx) => ({
                          x: padL + (n === 1 ? plotW / 2 : (idx / (n - 1)) * plotW),
                          y: toY(v),
                        }));
                        const lineD = pts
                          .map((p, idx) => `${idx === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`)
                          .join(' ');
                        const areaD =
                          spec.type === 'area' && pts.length > 0
                            ? `${lineD} L ${pts[pts.length - 1]!.x.toFixed(1)} ${zeroY.toFixed(1)} L ${pts[0]!.x.toFixed(1)} ${zeroY.toFixed(1)} Z`
                            : '';
                        return (
                          <G key={sIdx}>
                            {areaD ? <Path d={areaD} fill={color} fillOpacity={0.16} /> : null}
                            <Path d={lineD} fill="none" stroke={color} strokeWidth={2} />
                            {pts.map((p, idx) => (
                              <Circle key={idx} cx={p.x} cy={p.y} r={3} fill={color} />
                            ))}
                          </G>
                        );
                      })}

                  {spec.type !== 'bar'
                    ? spec.labels.map((label, idx) => {
                        const x = padL + (n === 1 ? plotW / 2 : (idx / (n - 1)) * plotW);
                        return (
                          <SvgText
                            key={idx}
                            x={x}
                            y={chartH - 12}
                            fontSize={10}
                            fill={theme.colors.muted}
                            textAnchor="middle"
                          >
                            {label.slice(0, 10)}
                          </SvgText>
                        );
                      })
                    : null}
                </Svg>
              );
            })()}
          </ScrollView>
          {spec.series.length > 1 ? (
            <View style={styles.seriesLegend}>
              {spec.series.map((s, idx) => (
                <View key={idx} style={styles.legendChip}>
                  <View style={[styles.swatch, { backgroundColor: palette[idx % palette.length] }]} />
                  <Text style={{ color: theme.colors.textSecondary, fontSize: 11.5 }}>{s.name}</Text>
                </View>
              ))}
            </View>
          ) : null}
        </View>
      )}
    </View>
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
  copyBtn: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  radialWrap: { padding: 14 },
  radialRow: { flexDirection: 'row', alignItems: 'center', gap: 14, flexWrap: 'wrap' },
  legendCol: { flex: 1, minWidth: 140, gap: 6 },
  legendRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  seriesLegend: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 12,
    paddingHorizontal: 14,
    paddingTop: 4,
  },
  legendChip: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  swatch: { width: 8, height: 8, borderRadius: 4 },
});
