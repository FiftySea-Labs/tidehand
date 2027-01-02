import { type ReactNode, useState } from 'react';
import { View } from 'react-native';
import { projectDetailStyles as styles } from './projectDetailStyles';

/** Preserve the viewer and chat subtrees across width changes, including unsaved text and drafts. */
export function ProjectAdaptiveStage(props: {
  wide: boolean;
  split: boolean;
  chatWidth: number;
  border: string;
  navigation: ReactNode;
  railResizer?: ReactNode;
  viewer: ReactNode;
  chatResizer?: ReactNode;
  chat: ReactNode;
  floatingOverlay?: (stageMetrics: { width: number; height: number }) => ReactNode;
  drawerOverlay?: ReactNode;
  other: ReactNode;
}) {
  const [stageMetrics, setStageMetrics] = useState({ width: 0, height: 0 });

  return (
    <View style={props.wide ? styles.padBody : styles.root}>
      {props.navigation}
      {props.wide ? props.railResizer : null}
      <View
        style={props.wide ? styles.padStage : styles.root}
        onLayout={(e) => {
          const w = Math.round(e.nativeEvent.layout.width);
          const h = Math.round(e.nativeEvent.layout.height);
          if (w > 0 && h > 0 && (Math.abs(w - stageMetrics.width) > 2 || Math.abs(h - stageMetrics.height) > 2)) {
            setStageMetrics({ width: w, height: h });
          }
        }}
      >
        {props.viewer ? (
          <View
            key="document"
            style={
              props.wide
                ? [
                    styles.padDocPane,
                    props.chat && props.split ? { borderRightColor: props.border } : { borderRightWidth: 0 },
                  ]
                : styles.root
            }
          >
            {props.viewer}
          </View>
        ) : null}
        {props.wide && props.split && props.chat ? props.chatResizer : null}
        {props.chat ? (
          <View
            key="conversation"
            style={props.wide && props.split ? [styles.padChatSplit, { width: props.chatWidth }] : styles.padChatFull}
          >
            {props.chat}
          </View>
        ) : null}
        {props.other}
        {props.wide && props.floatingOverlay ? props.floatingOverlay(stageMetrics) : null}
      </View>
      {props.wide ? props.drawerOverlay : null}
    </View>
  );
}
