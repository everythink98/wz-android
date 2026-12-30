import { useMemo } from 'react';
import { DarkTheme, DefaultTheme } from '@react-navigation/native';
import type { ReaderSettings } from '@/domain/reader/readerData';
import { readerContentInset } from '@/ui/theme/layout';
import { contentWidthValue, createTheme, fontFamilyValue, resolveReaderStyleSettings } from '@/ui/theme/tokens';
import { createAppStyles } from './styles';

export function useAppTheme(settings: ReaderSettings, width: number) {
  const {
    theme: mode,
    fontFamily,
    fontScale,
    lineHeight,
    listDensity,
    showUnreadDot,
    contentWidth,
    uiFontFamily,
    uiFontScale
  } = settings;
  const theme = useMemo(() => createTheme({ theme: mode }), [mode]);
  const readerStyleContext = useMemo(
    () => ({
      theme,
      settings: resolveReaderStyleSettings({
        theme: mode,
        fontFamily,
        fontScale,
        lineHeight,
        listDensity,
        showUnreadDot,
        contentWidth,
        uiFontFamily,
        uiFontScale
      })
    }),
    [
      theme,
      mode,
      fontFamily,
      fontScale,
      lineHeight,
      listDensity,
      showUnreadDot,
      contentWidth,
      uiFontFamily,
      uiFontScale
    ]
  );
  const family = fontFamilyValue(uiFontFamily);
  const scale = readerStyleContext.settings.uiFontScale;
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
    contentWidth: Math.min(contentWidthValue(contentWidth), width - 2 * readerContentInset)
  };
}
