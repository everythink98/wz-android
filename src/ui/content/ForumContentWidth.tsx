import { createContext, type ReactNode, useContext } from 'react';
import { StyleSheet, type StyleProp, type ViewStyle } from 'react-native';
import { useContentWidth } from 'react-native-render-html';

const ForumContentWidthContext = createContext<number | null>(null);

function inset(...values: unknown[]) {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) return Math.max(0, value);
  }
  return 0;
}

export function ForumContentWidthBoundary({
  children,
  width,
  frameStyle
}: {
  children: ReactNode;
  width: number;
  frameStyle?: StyleProp<ViewStyle>;
}) {
  let contentWidth = Number.isFinite(width) && width > 0 ? width : null;
  if (frameStyle && contentWidth) {
    const box = StyleSheet.flatten(frameStyle) || {};
    const left =
      inset(box.paddingLeft, box.paddingHorizontal, box.padding) + inset(box.borderLeftWidth, box.borderWidth);
    const right =
      inset(box.paddingRight, box.paddingHorizontal, box.padding) + inset(box.borderRightWidth, box.borderWidth);
    contentWidth = Math.max(1, contentWidth - left - right);
  }
  return <ForumContentWidthContext.Provider value={contentWidth}>{children}</ForumContentWidthContext.Provider>;
}

export function useForumContentWidth() {
  const contentWidth = useContentWidth();
  return useContext(ForumContentWidthContext) ?? contentWidth;
}
