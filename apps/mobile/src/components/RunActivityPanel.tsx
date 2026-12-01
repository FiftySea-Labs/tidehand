import React, { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { translateMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { Reicon } from './Reicon';

export interface RunActivityStep {
  id: string;
  title: string;
  status: string;
  summary?: string;
}

/**
 * Collapsible reasoning & tool-step activity panel for active BOT/Flow runs (M09 / M11).
 */
export const RunActivityPanel = React.memo(function RunActivityPanel(props: {
  language: MobileLanguage;
  reasoningText?: string;
  steps: readonly RunActivityStep[];
}) {
  const { theme } = useMobileTheme();
  const [expanded, setExpanded] = useState(false);

  const hasReasoning = Boolean(props.reasoningText?.trim());
  const hasSteps = props.steps.length > 0;
  if (!hasReasoning && !hasSteps) return null;

  return (
    <View style={[styles.wrap, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}>
      <Pressable onPress={() => setExpanded((v) => !v)} style={styles.header}>
        <View style={styles.headerLeft}>
          <Reicon name="clock" color={theme.colors.muted} size={13} boxSize={16} />
          <Text style={{ color: theme.colors.textSecondary, fontSize: 12.5, fontWeight: '600' }}>
            {hasSteps
              ? `${translateMobile(props.language, 'chatToolSteps')} (${props.steps.length})`
              : translateMobile(props.language, 'chatThinking')}
          </Text>
        </View>
        <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
          {expanded ? '−' : '+'}
        </Text>
      </Pressable>

      {expanded ? (
        <View style={[styles.body, { borderTopColor: theme.colors.border }]}>
          {hasReasoning ? (
            <Text style={{ color: theme.colors.muted, fontSize: 12.5, lineHeight: 19 }}>
              {props.reasoningText}
            </Text>
          ) : null}

          {props.steps.map((step) => {
            const done = step.status === 'succeeded' || step.status === 'completed';
            const failed = step.status === 'failed' || step.status === 'error';
            return (
              <View key={step.id} style={styles.stepRow}>
                <View
                  style={[
                    styles.dot,
                    {
                      backgroundColor: failed
                        ? theme.colors.danger
                        : done
                          ? theme.colors.success
                          : theme.colors.accent,
                    },
                  ]}
                />
                <View style={{ flex: 1 }}>
                  <Text style={{ color: theme.colors.text, fontSize: 12.5, fontWeight: '500' }}>
                    {step.title}
                  </Text>
                  {step.summary ? (
                    <Text style={{ color: theme.colors.muted, fontSize: 12, marginTop: 2 }} numberOfLines={3}>
                      {step.summary}
                    </Text>
                  ) : null}
                </View>
              </View>
            );
          })}
        </View>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  wrap: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 14,
    borderCurve: 'continuous',
    overflow: 'hidden',
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    paddingVertical: 9,
  },
  headerLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  body: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 10,
    gap: 8,
  },
  stepRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
  },
  dot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    marginTop: 6,
  },
});
