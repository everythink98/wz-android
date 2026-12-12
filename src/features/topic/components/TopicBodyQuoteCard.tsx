import type { TopicStyles } from '../styles';
import type { ReactNode } from 'react';
import { Pressable, Text, View } from 'react-native';
import { ActivityIndicator } from 'react-native-paper';
import { type ReaderTheme } from '@/ui/theme/tokens';
import { DisclosureChevron } from '@/ui/controls/ExpandableControls';

type QuoteToggleProps = {
  expanded: boolean;
  loading: boolean;
  onToggle?: () => void;
  styles: TopicStyles;
  theme: ReaderTheme;
};

export function renderQuoteToggle({ expanded, loading, onToggle, styles, theme }: QuoteToggleProps) {
  if (!onToggle) return null;
  const label = loading ? '读取中' : expanded ? '收起' : '展开';
  return (
    <Pressable
      accessibilityLabel={label}
      accessibilityRole="button"
      accessibilityState={{ busy: loading, disabled: loading, expanded }}
      disabled={loading}
      style={styles.quotePanelState}
      onPress={onToggle}
    >
      <Text style={styles.quotePanelStateText}>{label}</Text>
      <View style={styles.quotePanelStateIcon}>
        {loading ? (
          <ActivityIndicator accessible={false} size={14} color={theme.primary} />
        ) : (
          <DisclosureChevron expanded={expanded} color={theme.ink} size={16} />
        )}
      </View>
    </Pressable>
  );
}

export function TopicBodyQuoteCard({
  completeContent,
  completeContentMountedExternally,
  completeTestID,
  expanded,
  header,
  loading,
  onToggle,
  preview,
  previewTestID,
  styles,
  testID,
  theme,
  title
}: QuoteToggleProps & {
  completeContent?: ReactNode;
  completeContentMountedExternally?: boolean;
  completeTestID?: string;
  header: ReactNode;
  preview?: ReactNode;
  previewTestID?: string;
  testID?: string;
  title?: ReactNode;
}) {
  return (
    <View style={[styles.quoteBox, completeContentMountedExternally && styles.quoteRowTop]} testID={testID}>
      <View style={styles.quotePanelHeader}>
        <View style={styles.quoteAuthorSummary}>{header}</View>
        {renderQuoteToggle({ expanded, loading, onToggle, styles, theme })}
      </View>
      {title}
      {preview && !completeContent && !completeContentMountedExternally ? (
        <View style={[styles.quoteBody, styles.quotePanelBody]} testID={previewTestID}>
          {preview}
        </View>
      ) : null}
      {completeContent ? (
        <View style={[styles.quoteBody, styles.quotePanelBody]} testID={completeTestID}>
          {completeContent}
        </View>
      ) : null}
    </View>
  );
}
