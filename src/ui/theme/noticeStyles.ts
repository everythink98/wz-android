import { outlinedSurface } from './layout';
import type { createUiTypography, ReaderTheme } from './tokens';

export function noticeBoxStyle(theme: ReaderTheme) {
  return { ...outlinedSurface(theme, 'surface', 'surface2'), gap: 8, padding: 12 };
}

export function inlineErrorStyles(theme: ReaderTheme, ui: ReturnType<typeof createUiTypography>) {
  return {
    errorBox: noticeBoxStyle(theme),
    errorText: ui.text(theme.danger, 13, 19)
  };
}
