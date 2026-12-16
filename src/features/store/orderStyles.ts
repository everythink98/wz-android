import { StyleSheet } from 'react-native';
import {
  actionTarget,
  bodyColumn,
  bottomDivider,
  centered,
  flexBody,
  outlinedSurface,
  row,
  screenSurface,
  topDivider,
  wrappedRow
} from '@/ui/theme/layout';
import {
  contentWidthValue,
  createUiTypography,
  readerRadii,
  type ReaderStyleSettings,
  type ReaderTheme
} from '@/ui/theme/tokens';

export function createOrderStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const ui = createUiTypography(settings);
  const column = { width: '100%', alignSelf: 'center', maxWidth: contentWidthValue(settings.contentWidth) } as const;
  const couponRow = { ...row(12), minHeight: 58, paddingVertical: 12 };
  return StyleSheet.create({
    screen: screenSurface(theme),
    content: { ...column, paddingHorizontal: 18, paddingBottom: 20 },
    section: { gap: 12, paddingVertical: 18, ...bottomDivider(theme) },
    overview: { gap: 10, paddingTop: 10, paddingBottom: 18 },
    orderNumber: row(12),
    group: { gap: 6 },
    line: wrappedRow(8, 'space-between'),
    pair: { ...wrappedRow(8, 'space-between'), alignItems: 'baseline', rowGap: 4 },
    info: { ...row(8), flexShrink: 1 },
    orderTotal: { ...wrappedRow(8, 'flex-end'), marginLeft: 'auto', maxWidth: '100%' },
    cover: { width: 84, height: 84, borderRadius: readerRadii.content },
    summary: { ...row(14), marginBottom: 6 },
    copy: bodyColumn(5),
    title: ui.weightedText('600', theme.ink, 16, 23),
    heading: { ...ui.weightedText('600', theme.ink, 21, 29), flexShrink: 1 },
    label: ui.text(theme.ink, 14, 21),
    meta: ui.text(theme.muted, 13, 20),
    price: ui.numericText(theme.ink, 16, 23, '600'),
    total: { ...ui.numericText(theme.accent, 21, 30, '700'), maxWidth: '100%' },
    payable: { flexGrow: 1, flexBasis: '40%', maxWidth: '100%', minHeight: 50, justifyContent: 'center' },
    value: { ...ui.numericText(theme.ink, 14, 21), maxWidth: '100%', marginLeft: 'auto', textAlign: 'right' },
    highlight: { color: theme.accent },
    secondary: { color: theme.muted },
    status: ui.weightedText('600', theme.accent, 14, 21),
    error: ui.text(theme.danger, 14, 21),
    flex: flexBody,
    button: actionTarget,
    primary: { ...actionTarget, flexGrow: 1, minWidth: 124, maxWidth: '100%' },
    dock: {
      ...column,
      ...topDivider(theme),
      backgroundColor: theme.surface,
      paddingHorizontal: 18,
      paddingVertical: 10,
      gap: 8
    },
    checkPayment: { ...actionTarget, alignSelf: 'flex-start' },
    stepper: { ...row(2), ...outlinedSurface(theme, 'control', 'background') },
    stepValue: { ...actionTarget, ...centered, minWidth: 48, maxWidth: 124, backgroundColor: theme.surface },
    quantity: ui.numericText(theme.ink, 16, 23, '600'),
    couponPicker: { ...row(10), minHeight: 48 },
    coupons: { paddingVertical: 6, ...bottomDivider(theme) },
    coupon: { ...couponRow, ...bottomDivider(theme) },
    noCoupon: { ...couponRow, ...topDivider(theme) },
    sheetForm: { gap: 12 },
    sheetList: { flexShrink: 1 },
    actionLabel: { ...ui.text(theme.accent, 14, 21), flexShrink: 1, marginLeft: 'auto' },
    hint: { ...ui.text(theme.muted, 13, 20), flexShrink: 1 },
    explanation: { gap: 4, paddingVertical: 14 },
    footer: { paddingVertical: 18, ...centered },
    purchase: { gap: 8, paddingVertical: 16, paddingHorizontal: 18, ...bottomDivider(theme) },
    right: { marginLeft: 'auto' },
    event: { flexDirection: 'row', gap: 10 },
    eventSpacing: { paddingBottom: 14 },
    track: { width: 10, alignItems: 'center' },
    before: { width: 1, height: 6, backgroundColor: theme.line },
    after: { width: 1, flex: 1, backgroundColor: theme.line },
    marker: { width: 8, height: 8, borderRadius: readerRadii.badge, backgroundColor: theme.lineStrong },
    latest: { backgroundColor: theme.accent, marginTop: 6 },
    receipt: {
      ...wrappedRow(12, 'space-between'),
      backgroundColor: theme.mist,
      borderRadius: readerRadii.surface,
      padding: 14
    },
    copyDelivery: { ...actionTarget, marginTop: 14 },
    delivery: {
      ...ui.text(theme.ink, 15, 24),
      fontFamily: 'monospace',
      backgroundColor: theme.background,
      borderRadius: readerRadii.content,
      padding: 12
    }
  });
}
