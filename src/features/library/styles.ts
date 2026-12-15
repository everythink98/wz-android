import { StyleSheet } from 'react-native';
import {
  avatarFrame,
  bottomDivider,
  centered,
  centeredSquare,
  fillSpace,
  flexBody,
  invisible,
  outlinedSurface,
  row,
  screenSurface
} from '@/ui/theme/layout';
import { createUiTypography, type ReaderStyleSettings, type ReaderTheme } from '@/ui/theme/tokens';

export function createLibraryStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const ui = createUiTypography(settings);
  const hairlineBottom = bottomDivider(theme);
  return StyleSheet.create({
    content: screenSurface(theme),
    flex: fillSpace,
    menuButton: { ...row(10), minHeight: 44 },
    menuLabel: ui.weightedText('600', theme.ink, 15),
    meta: ui.text(theme.muted, 12, 17),

    toolbarRow: { ...row(10), minHeight: 48 },
    toolbarRail: flexBody,
    stack: { ...hairlineBottom, paddingHorizontal: 16, width: '100%' },
    categoryFilterSlot: { maxWidth: '45%', justifyContent: 'center' },
    categoryFilterButton: { ...row(4), alignSelf: 'flex-start', minHeight: 48, maxWidth: '100%', paddingLeft: 8 },
    categoryFilterButtonText: { ...ui.weightedText('600', theme.accent, 12), flexShrink: 1 },
    categoryFilterButtonTextDisabled: { color: theme.muted },
    libraryContentInner: { gap: 0, paddingHorizontal: 0, paddingTop: 8, paddingBottom: 16 },
    libraryEmpty: { paddingHorizontal: 16 },
    libraryViewportStack: fillSpace,
    libraryViewport: {
      ...StyleSheet.absoluteFill,
      // Keep the native stacking context across visibility changes.
      zIndex: 0
    },
    hiddenLibraryViewport: invisible,
    libraryItem: hairlineBottom,
    libraryInlineAction: {
      ...centered,
      ...outlinedSurface(theme, 'control', 'surface2'),
      flexShrink: 0,
      minHeight: 36,
      paddingHorizontal: 10,
      paddingVertical: 6
    },
    libraryInlineActionText: ui.weightedText('500', theme.ink, 12),
    libraryActionGlyph: { width: 18, height: 18 },
    libraryIconAction: { ...centeredSquare(48), flexShrink: 0 },
    librarySectionTitle: {
      ...ui.weightedText('600', theme.muted, 12),
      letterSpacing: 0,
      paddingHorizontal: 16,
      paddingTop: 12,
      paddingBottom: 2
    },
    libraryFirstSectionTitle: { paddingTop: 10 },
    userPlaceholderAvatar: avatarFrame(42),
    userPlaceholderCopy: { gap: 6 },
    libraryUserRow: { ...row(10), ...hairlineBottom, paddingHorizontal: 16, paddingTop: 8, paddingBottom: 10 },
    libraryUserButton: flexBody,
    libraryUserAction: { flexShrink: 0 }
  });
}

export type LibraryStyles = ReturnType<typeof createLibraryStyles>;
