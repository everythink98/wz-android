import { StyleSheet, type ViewStyle } from 'react-native';
import { readerRadii, type ReaderTheme } from './tokens';

export { tabularNumbers } from './tokens';

export const fillSpace = { flex: 1 } as const;
export const flexBody = { flex: 1, minWidth: 0 } as const;
export const centered = { alignItems: 'center', justifyContent: 'center' } as const;
export const centeredRow = { alignItems: 'center', flexDirection: 'row' } as const;
export const absoluteTop = { position: 'absolute', top: 0, left: 0, right: 0 } as const;

export const actionTarget = { minHeight: 48, justifyContent: 'center' } as const;
export const centeredTarget = { ...centered, minHeight: 48, minWidth: 48 };
export const invisible = { opacity: 0 };
export const transparentBackground = { backgroundColor: 'transparent' };
export const clipped = { overflow: 'hidden' } as const;
export const readerContentInset = 20;

export function avatarFrame(size: number) {
  return { width: size, height: size, borderRadius: size / 2 };
}

export function centeredSquare(size: number) {
  return { ...centered, width: size, height: size };
}

export function bodyColumn(gap: number) {
  return { ...flexBody, gap };
}

export function row(gap: number, justifyContent?: ViewStyle['justifyContent']) {
  return justifyContent ? { ...centeredRow, gap, justifyContent } : { ...centeredRow, gap };
}

export function wrappedRow(gap: number, justifyContent?: ViewStyle['justifyContent']) {
  return { ...row(gap, justifyContent), flexWrap: 'wrap' } as const;
}

export function screenSurface(theme: ReaderTheme) {
  return { flex: 1, backgroundColor: theme.surface };
}

export function outlinedSurface(
  theme: ReaderTheme,
  radius: keyof typeof readerRadii,
  background: 'surface' | 'surface2' | 'background' = 'surface'
) {
  return {
    backgroundColor: theme[background],
    borderColor: theme.line,
    borderRadius: readerRadii[radius],
    borderWidth: StyleSheet.hairlineWidth
  };
}

export function floatingMenu(theme: ReaderTheme, elevation: number) {
  return { ...outlinedSurface(theme, 'surface'), position: 'absolute', overflow: 'hidden', elevation } as const;
}

export function topDivider(theme: ReaderTheme) {
  return { borderTopColor: theme.line, borderTopWidth: StyleSheet.hairlineWidth };
}

export function bottomDivider(theme: ReaderTheme) {
  return { borderBottomColor: theme.line, borderBottomWidth: StyleSheet.hairlineWidth };
}
