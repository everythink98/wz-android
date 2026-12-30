import { StyleSheet } from 'react-native';
import { actionTarget, flexBody, outlinedSurface, row, topDivider } from '@/ui/theme/layout';
import { type ReaderStyleSettings, type ReaderTheme, createUiTypography, readerRadii } from '@/ui/theme/tokens';

export function createSettingsStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const ui = createUiTypography(settings);
  const accent = theme.accent;
  const face = {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 38,
    paddingVertical: 6,
    borderRadius: readerRadii.control,
    gap: 6
  } as const;
  return StyleSheet.create({
    accent: { color: accent },
    row: { ...actionTarget, gap: 2, paddingVertical: 7 },
    rowLine: row(12),
    title: ui.weightedText('500', theme.ink, 14, 20),
    description: { ...ui.text(theme.muted, 12, 17), marginLeft: 32 },
    trailing: { ...row(6), flexShrink: 1 },
    value: { ...ui.text(theme.muted, 13, 19), flexShrink: 1, textAlign: 'right' },
    actionValue: { color: accent, fontWeight: '500' },
    disabled: { opacity: 0.5 },
    pressed: { opacity: 0.65 },
    actions: row(8),
    action: { ...actionTarget, minWidth: 48, paddingVertical: 4 },
    grow: flexBody,
    face: { ...face, borderWidth: 1, borderColor: theme.line, paddingHorizontal: 12 },
    fluidFace: { paddingHorizontal: 3, gap: 4 },
    disclosure: { ...face, paddingHorizontal: 4, borderWidth: 1, borderColor: 'transparent', overflow: 'hidden' },
    primary: { backgroundColor: theme.primarySoft, borderColor: 'transparent' },
    plain: { borderColor: 'transparent', paddingHorizontal: 6 },
    confirm: { backgroundColor: accent, borderColor: 'transparent' },
    secondary: { borderColor: theme.lineStrong },
    danger: { borderColor: theme.line },
    actionLabel: { ...ui.weightedText('500', theme.ink, 13, 19), flexShrink: 1, textAlign: 'center' },
    formActions: { ...topDivider(theme), paddingTop: 8 },
    section: { paddingLeft: 32, paddingBottom: 4 },
    manualEntry: { gap: 6, paddingTop: 4, paddingBottom: 4 },
    menuSelected: { backgroundColor: theme.primarySoft, borderRadius: readerRadii.content, overflow: 'hidden' },
    menu: { padding: 4, ...outlinedSurface(theme, 'control') }
  });
}
