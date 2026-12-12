import { StyleSheet } from 'react-native';
import { createUiTypography, readerRadii, type ReaderStyleSettings, type ReaderTheme } from '@/ui/theme/tokens';

export function createSettingsStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const ui = createUiTypography(settings);
  const accent = theme.dark ? theme.primary : theme.primaryStrong;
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
    row: { justifyContent: 'center', gap: 2, minHeight: 48, paddingVertical: 7 },
    rowLine: { alignItems: 'center', flexDirection: 'row', gap: 12 },
    title: { ...ui.text(theme.ink, 14, 20), fontWeight: '500' },
    description: { ...ui.text(theme.muted, 12, 17), marginLeft: 32 },
    trailing: { flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 1 },
    value: { ...ui.text(theme.muted, 13, 19), flexShrink: 1, textAlign: 'right' },
    actionValue: { color: accent, fontWeight: '500' },
    disabled: { opacity: 0.5 },
    pressed: { opacity: 0.65 },
    actions: { flexDirection: 'row', alignItems: 'center', gap: 8 },
    action: { justifyContent: 'center', minWidth: 48, minHeight: 48, paddingVertical: 4 },
    grow: { flex: 1, minWidth: 0 },
    face: { ...face, borderWidth: 1, borderColor: theme.line, paddingHorizontal: 12 },
    fluidFace: { paddingHorizontal: 3, gap: 4 },
    disclosure: { ...face, paddingHorizontal: 4, borderWidth: 1, borderColor: 'transparent', overflow: 'hidden' },
    primary: { backgroundColor: theme.primarySoft, borderColor: 'transparent' },
    confirm: { backgroundColor: accent, borderColor: 'transparent' },
    secondary: { borderColor: theme.lineStrong },
    danger: { borderColor: theme.line },
    actionLabel: { ...ui.text(theme.ink, 13, 19), flexShrink: 1, textAlign: 'center', fontWeight: '500' },
    formActions: { borderTopColor: theme.line, borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 8 },
    section: { paddingLeft: 32, paddingBottom: 4 },
    manualEntry: { gap: 6, paddingTop: 4, paddingBottom: 4 },
    menuSelected: { backgroundColor: theme.primarySoft, borderRadius: readerRadii.content, overflow: 'hidden' },
    menu: {
      padding: 4,
      backgroundColor: theme.surface,
      borderColor: theme.line,
      borderWidth: StyleSheet.hairlineWidth,
      borderRadius: readerRadii.control
    }
  });
}
