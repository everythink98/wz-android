import { StatusBar as NativeStatusBar, StyleSheet } from 'react-native';
import { absoluteTop, actionTarget, fillSpace, flexBody, floatingMenu, row, screenSurface } from '@/ui/theme/layout';
import {
  alphaColor,
  createUiTypography,
  type ReaderStyleSettings,
  type ReaderTheme,
  textSizeStyle
} from '@/ui/theme/tokens';

export function createFeedStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const ui = createUiTypography(settings);
  return StyleSheet.create({
    content: screenSurface(theme),
    feedFloatingActions: {
      position: 'absolute',
      right: 16,
      bottom: 92,
      ...row(8, 'flex-end'),
      backgroundColor: 'transparent',
      zIndex: 4,
      elevation: 2
    },
    feedFixedHeader: {
      backgroundColor: theme.surface,
      ...absoluteTop,
      zIndex: 5,
      overflow: 'hidden',
      paddingHorizontal: 16,
      paddingTop: (NativeStatusBar.currentHeight ?? 0) + 8
    },
    feedSourceBar: {
      backgroundColor: 'transparent',
      elevation: 0,
      shadowOpacity: 0,
      borderBottomColor: theme.line,
      borderBottomWidth: 0
    },
    feedSourceRail: { paddingRight: 0 },
    feedSourceTab: { width: 'auto', ...actionTarget, padding: 0, paddingBottom: 6 },
    feedSourceLabel: {
      margin: 0,
      fontFamily: ui.fontFamily,
      ...textSizeStyle(ui.size(14)),
      fontWeight: '600',
      textAlign: 'center'
    },
    feedSourceIndicator: { backgroundColor: theme.primary, height: 2 },
    feedCategoryViewport: {
      position: 'absolute',
      left: 0,
      right: 0,
      zIndex: 3,
      overflow: 'hidden',
      backgroundColor: theme.surface
    },
    feedCategoryTrack: { flexDirection: 'row', alignSelf: 'flex-start' },
    feedSecondaryHeader: {
      backgroundColor: theme.surface,
      overflow: 'hidden',
      paddingHorizontal: 16,
      paddingTop: 0,
      paddingBottom: 0,
      borderBottomColor: theme.dark ? '#2B2D30' : '#ECEEF0',
      borderBottomWidth: StyleSheet.hairlineWidth
    },
    feedSecondaryRow: { minHeight: 36, ...row(12) },
    feedCategoryRailSlot: flexBody,
    linuxDoFilterButton: {
      minWidth: 48,
      maxWidth: '44%',
      minHeight: 48,
      ...row(5, 'flex-end'),
      flexShrink: 0,
      paddingLeft: 6,
      paddingRight: 0,
      paddingVertical: 3
    },
    linuxDoFilterButtonText: { flexShrink: 1, ...ui.weightedText('500', theme.accent, 12, 17) },
    linuxDoFilterMenu: {
      ...floatingMenu(theme, 3),
      top: (NativeStatusBar.currentHeight ?? 0) + 96,
      right: 16,
      minWidth: 132
    },
    linuxDoFilterMenuSectionText: {
      ...ui.weightedText('600', theme.muted, 11),
      letterSpacing: 0,
      paddingHorizontal: 12,
      paddingTop: 6,
      paddingBottom: 2
    },
    feedPager: fillSpace,
    newTopicsBanner: {
      ...actionTarget,
      alignItems: 'center',
      paddingHorizontal: 16,
      paddingVertical: 10,
      backgroundColor: alphaColor(theme.primary, theme.dark ? 0.16 : 0.08)
    },
    newTopicsLabel: { ...ui.weightedText('500', theme.accent, 14, 20) },
    newTopicHighlight: {
      ...StyleSheet.absoluteFill,
      backgroundColor: alphaColor(theme.primary, theme.dark ? 0.12 : 0.06)
    },
    feedListContentInner: { gap: 0, paddingHorizontal: 0, paddingTop: 0, paddingBottom: 96 },
    feedListFooter: { alignItems: 'center', paddingHorizontal: 16, paddingVertical: 14 },
    pageErrorText: { ...ui.text(theme.danger, 13, 19), textAlign: 'center' },
    endOfListText: { ...ui.text(theme.muted, 12, 17), paddingVertical: 18, textAlign: 'center' }
  });
}

export const DOTS_HEIGHT = 15;

export function createNodeSeekFeedCarouselStyles(theme: ReaderTheme) {
  return StyleSheet.create({
    dots: {
      position: 'absolute',
      bottom: 0,
      left: 0,
      right: 0,
      height: DOTS_HEIGHT,
      flexDirection: 'row',
      justifyContent: 'center',
      gap: 6,
      paddingTop: 3
    },
    dot: { backgroundColor: theme.line, borderRadius: 3, height: 5, width: 5 },
    selectedDot: { backgroundColor: theme.primary, width: 12 }
  });
}
