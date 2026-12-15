import { StyleSheet } from 'react-native';
import { alphaColor, createUiTypography, type ReaderStyleSettings, type ReaderTheme } from '@/ui/theme/tokens';

export function createNavigationGlassStyles(theme: ReaderTheme) {
  return StyleSheet.create({
    glass: {
      ...StyleSheet.absoluteFill,
      backgroundColor: alphaColor(theme.surface, theme.dark ? 0.52 : 0.34)
    },
    toolbar: { backgroundColor: alphaColor(theme.surface, theme.dark ? 0.72 : 0.65) },
    surface: { backgroundColor: alphaColor(theme.surface, theme.dark ? 0.82 : 0.72) },
    media: { backgroundColor: 'rgba(16, 17, 19, 0.52)' },
    control: { backgroundColor: alphaColor(theme.surface, theme.dark ? 0.5 : 0.38) }
  });
}

export function createNavBarStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const ui = createUiTypography(settings);
  return StyleSheet.create({
    navIconWrap: { position: 'relative' },
    navBadge: {
      position: 'absolute',
      top: -2,
      right: -7,
      width: 8,
      height: 8,
      borderRadius: 999,
      borderColor: theme.surface,
      borderWidth: StyleSheet.hairlineWidth,
      backgroundColor: theme.danger
    },
    navText: { ...ui.weightedText('500', theme.muted, 10), letterSpacing: 0 },
    navTextActive: { color: theme.accent, fontWeight: '600' }
  });
}
