import { createContext, type ReactNode, useContext, useMemo } from 'react';
import { DarkTheme, LightTheme, PaperProvider } from 'react-native-paper';
import {
  createUiFontSizer,
  fontFamilyValue,
  textSizeStyle,
  type ReaderStyleSettings,
  type ReaderTheme
} from './tokens';

export type ReaderStyleContextValue = {
  settings: ReaderStyleSettings;
  theme: ReaderTheme;
};

type StyleFactory<T> = (theme: ReaderTheme, settings: ReaderStyleSettings) => T;
type ThemedStyles<T> = ReaderStyleContextValue & { styles: T };
type StyleCache = WeakMap<StyleFactory<unknown>, ThemedStyles<unknown>>;

const ReaderStyleContext = createContext<(ReaderStyleContextValue & { cache: StyleCache }) | null>(null);
const paperSettings = { rippleEffectEnabled: false };

export function ReaderStyleScope({
  children,
  value: { theme, settings }
}: {
  children: ReactNode;
  value: ReaderStyleContextValue;
}) {
  const context = useMemo(() => {
    const cache: StyleCache = new WeakMap();
    return { settings, theme, cache };
  }, [settings, theme]);
  return <ReaderStyleContext.Provider value={context}>{children}</ReaderStyleContext.Provider>;
}

export function ReaderStyleProvider({ children, value }: { children: ReactNode; value: ReaderStyleContextValue }) {
  const { settings, theme } = value;
  const { uiFontFamily, uiFontScale } = settings;
  const paperTheme = useMemo(() => {
    const base = theme.dark ? DarkTheme : LightTheme;
    const fontSize = createUiFontSizer({ uiFontScale });
    const fontFamily = fontFamilyValue(uiFontFamily);
    const fonts = { ...base.fonts };
    for (const name of Object.keys(fonts) as (keyof typeof fonts)[]) {
      if (name === 'default') fonts.default = { ...fonts.default, fontFamily };
      else {
        const variant = fonts[name];
        fonts[name] = {
          ...variant,
          fontFamily,
          ...textSizeStyle(fontSize(variant.fontSize), fontSize(variant.lineHeight))
        };
      }
    }
    return {
      ...base,
      fonts,
      colors: {
        ...base.colors,
        primary: theme.accent,
        onPrimary: theme.onPrimary,
        secondaryContainer: theme.primarySoft,
        onSecondaryContainer: theme.ink,
        background: theme.background,
        surface: theme.surface,
        surfaceContainer: theme.surface2,
        surfaceContainerHighest: theme.surface2,
        onSurface: theme.ink,
        onSurfaceVariant: theme.muted,
        outline: theme.lineStrong,
        error: theme.danger
      }
    };
  }, [uiFontFamily, uiFontScale, theme]);
  return (
    <ReaderStyleScope value={value}>
      <PaperProvider theme={paperTheme} settings={paperSettings}>
        {children}
      </PaperProvider>
    </ReaderStyleScope>
  );
}

function useReaderStyleContext() {
  const context = useContext(ReaderStyleContext);
  if (!context) {
    throw new Error('ReaderStyleProvider is required');
  }
  return context;
}

export function useReaderStyle(): ReaderStyleContextValue {
  return useReaderStyleContext();
}

export function useReaderThemeStyles<T>(createStyles: StyleFactory<T>) {
  const context = useReaderStyleContext();
  const cached = context.cache.get(createStyles);
  if (cached) return cached as ThemedStyles<T>;

  const { settings, theme } = context;
  const result = { settings, styles: createStyles(theme, settings), theme };
  context.cache.set(createStyles, result);
  return result;
}
