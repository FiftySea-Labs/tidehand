import { useEffect, useRef, type ReactNode } from 'react';
import { ScrollView, Text, View, type StyleProp, type ViewStyle } from 'react-native';

export function TabletEditorViewport(props: {
  value: string;
  end: number;
  contentContainerStyle?: StyleProp<ViewStyle>;
  children: ReactNode;
}) {
  const container = useRef<ScrollView>(null);
  const layout = useRef({ offset: 0, viewport: 0, bottom: 0 });
  const frame = useRef<number | undefined>(undefined);
  const follow = () => {
    if (frame.current !== undefined) cancelAnimationFrame(frame.current);
    frame.current = requestAnimationFrame(() => {
      const { offset, viewport, bottom } = layout.current;
      if (!viewport || !bottom) return;
      const next =
        bottom > offset + viewport - 12 ? bottom - viewport + 16 : bottom < offset + 28 ? bottom - 42 : offset;
      if (next !== offset) container.current?.scrollTo({ y: Math.max(0, next), animated: false });
    });
  };
  useEffect(
    () => () => {
      if (frame.current !== undefined) cancelAnimationFrame(frame.current);
    },
    [],
  );
  return (
    <ScrollView
      ref={container}
      style={{ flex: 1, minHeight: 74 }}
      contentContainerStyle={[{ flexGrow: 1 }, props.contentContainerStyle]}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="none"
      onScroll={(e) => {
        layout.current.offset = e.nativeEvent.contentOffset.y;
      }}
      scrollEventThrottle={32}
      onLayout={(e) => {
        layout.current.viewport = e.nativeEvent.layout.height;
        follow();
      }}
      onContentSizeChange={follow}
    >
      {props.children}
      <View
        accessible={false}
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        pointerEvents="none"
        style={{ position: 'absolute', opacity: 0, top: 12, left: 13, right: 13 }}
      >
        <Text
          style={{ fontSize: 14, lineHeight: 22 }}
          onLayout={(e) => {
            layout.current.bottom = e.nativeEvent.layout.height + 12;
            follow();
          }}
        >
          {props.value.slice(0, props.end) + '\u200b'}
        </Text>
      </View>
    </ScrollView>
  );
}
