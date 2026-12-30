import { useMemo } from 'react';
import { DarkTheme, DefaultTheme } from '@react-navigation/native';
import type { ReaderSettings } from '@/domain/reader/readerData';
import { useStableQueryValue } from '@/ui/hooks/useStableQueryValue';
import { readerContentInset } from '@/ui/theme/layout';
import { contentWidthValue, createTheme, fontFamilyValue, resolveReaderStyleSettings } from '@/ui/theme/tokens';
import { createAppStyles } from './styles';

export function useAppTheme(settings: ReaderSettings, width: number) {
  // Only visual preferences may invalidate the style provider.
  const style = useStableQueryValue(
    resolveReaderStyleSettings({
      theme: settings.theme,
      fontFamily: settings.fontFamily,
      fontScale: settings.fontScale,
      lineHeight: settings.lineHeight,
      listDensity: settings.listDensity,
      showUnreadDot: settings.showUnreadDot,
      contentWidth: settings.contentWidth,
      uiFontFamily: settings.uiFontFamily,
      uiFontScale: settings.uiFontScale
    })
  );
  const mode = style.theme;
  const theme = useMemo(() => createTheme({ theme: mode }), [mode]);
  const readerStyleContext = useMemo(() => ({ theme, settings: style }), [theme, style]);
  const family = fontFamilyValue(style.uiFontFamily);
  const scale = style.uiFontScale;
  const appStyles = useMemo(() => createAppStyles(theme, family, scale), [theme, family, scale]);
  const navigationTheme = useMemo(() => {
    const base = theme.dark ? DarkTheme : DefaultTheme;
    const fonts = { ...base.fonts };
    for (const key of Object.keys(fonts) as (keyof typeof fonts)[]) fonts[key] = { ...fonts[key], fontFamily: family };
    return {
      ...base,
      fonts,
      colors: {
        primary: theme.primary,
        background: theme.background,
        card: theme.surface,
        text: theme.ink,
        border: theme.line,
        notification: theme.danger
      }
    };
  }, [theme, family]);
  return {
    appStyles,
    readerStyleContext,
    theme,
    navigationTheme,
    contentWidth: Math.min(contentWidthValue(style.contentWidth), width - 2 * readerContentInset)
  };
}
