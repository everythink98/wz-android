import { StyleSheet } from 'react-native';
import { type createUiTypography, readerRadii, type ReaderTheme } from './tokens';

export function noticeBoxStyle(theme: ReaderTheme) {
  return {
    gap: 8,
    backgroundColor: theme.surface2,
    borderColor: theme.line,
    borderRadius: readerRadii.surface,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 12
  };
}

export function inlineErrorStyles(theme: ReaderTheme, ui: ReturnType<typeof createUiTypography>) {
  return {
    errorBox: noticeBoxStyle(theme),
    errorText: ui.text(theme.danger, 13, 19)
  };
}
