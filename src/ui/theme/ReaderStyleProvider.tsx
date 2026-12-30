import { createContext, type ReactNode, useContext, useMemo } from 'react';
import type { ReaderStyleSettings, ReaderTheme } from './tokens';

export type ReaderStyleContextValue = {
  settings: ReaderStyleSettings;
  theme: ReaderTheme;
};

type StyleFactory<T> = (theme: ReaderTheme, settings: ReaderStyleSettings) => T;
type ThemedStyles<T> = ReaderStyleContextValue & { styles: T };
type StyleCache = WeakMap<StyleFactory<unknown>, ThemedStyles<unknown>>;

const ReaderStyleContext = createContext<(ReaderStyleContextValue & { cache: StyleCache }) | null>(null);

export function ReaderStyleProvider({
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
