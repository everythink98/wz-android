import { useContext, type ReactNode } from 'react';
import { Text, View, type LayoutChangeEvent } from 'react-native';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { SafeAreaInsetsContext } from 'react-native-safe-area-context';
import { createScreenTopBarStyles } from './styles';

export { createScreenTopBarStyles };

export function ScreenTopBar({
  children,
  onLayout
}: {
  children: ReactNode;
  onLayout?: (event: LayoutChangeEvent) => void;
}) {
  const { styles } = useReaderThemeStyles(createScreenTopBarStyles);
  const insets = useContext(SafeAreaInsetsContext);
  return (
    <View style={[styles.bar, insets && { paddingTop: insets.top + 8 }]} onLayout={onLayout}>
      {children}
    </View>
  );
}

export function ScreenTopBarTitle({ children }: { children: ReactNode }) {
  const { styles } = useReaderThemeStyles(createScreenTopBarStyles);
  return (
    <Text style={styles.title} numberOfLines={1}>
      {children}
    </Text>
  );
}

export function ScreenTopBarActions({ children }: { children: ReactNode }) {
  const { styles } = useReaderThemeStyles(createScreenTopBarStyles);
  return <View style={styles.actions}>{children}</View>;
}
