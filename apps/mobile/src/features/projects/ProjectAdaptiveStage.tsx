import type { ReactNode } from 'react';
import { View } from 'react-native';
import { projectDetailStyles as styles } from './projectDetailStyles';

/** Preserve the viewer subtree across width changes, including its unsaved text and selection. */
export function ProjectAdaptiveStage(props: {
  wide: boolean;
  split: boolean;
  chatWidth: number;
  border: string;
  navigation: ReactNode;
  viewer: ReactNode;
  chat: ReactNode;
  other: ReactNode;
}) {
  return (
    <View style={props.wide ? styles.padBody : styles.root}>
      {props.navigation}
      <View style={props.wide ? styles.padStage : styles.root}>
        {props.viewer ? (
          <View
            key="document"
            style={
              props.wide
                ? [styles.padDocPane, props.chat ? { borderRightColor: props.border } : { borderRightWidth: 0 }]
                : styles.root
            }
          >
            {props.viewer}
          </View>
        ) : null}
        {props.chat ? (
          <View
            key="conversation"
            style={props.wide && props.split ? [styles.padChatSplit, { width: props.chatWidth }] : styles.padChatFull}
          >
            {props.chat}
          </View>
        ) : null}
        {props.other}
      </View>
    </View>
  );
}
