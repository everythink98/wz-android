import { StyleSheet } from 'react-native';
import {
  actionTarget,
  avatarFrame,
  bodyColumn,
  bottomDivider,
  centeredRow,
  centeredTarget,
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

export function createCatalogStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const ui = createUiTypography(settings);
  const column = { width: '100%', alignSelf: 'center', maxWidth: contentWidthValue(settings.contentWidth) } as const;
  return StyleSheet.create({
    screen: screenSurface(theme),
    row: centeredRow,
    heading: { ...flexBody, ...actionTarget },
    headingText: ui.weightedText('600', theme.ink, 20),
    search: { ...column, paddingHorizontal: 16, paddingTop: 4, paddingBottom: 6 },
    searchShell: {
      minWidth: 0,
      minHeight: 48,
      ...centeredRow,
      ...outlinedSurface(theme, 'surface', 'background')
    },
    searchInput: {
      ...flexBody,
      minHeight: 48,
      ...ui.text(theme.ink, 15, 22),
      includeFontPadding: false,
      textAlignVertical: 'center',
      paddingHorizontal: 0,
      paddingVertical: 0
    },
    submit: { ...actionTarget, paddingHorizontal: 16, backgroundColor: 'transparent' },
    separator: { height: 18, width: 1, backgroundColor: theme.line },
    toolbar: { ...column, ...centeredRow, paddingHorizontal: 10, ...bottomDivider(theme) },
    choice: { ...centeredTarget, ...row(3), flex: 1 },
    category: { flex: 1.3 },
    choiceLabel: { flexShrink: 1 },
    menu: { position: 'absolute', minWidth: 140, maxWidth: '60%', maxHeight: 384, backgroundColor: theme.surface },
    sortText: ui.weightedText('500', theme.ink, 14, 20),
    selectedSort: ui.weightedText('600', theme.accent, 14, 20),
    filter: { ...centeredTarget, ...row(5) },
    filterWithText: { paddingLeft: 14, paddingRight: 6 },
    applied: { ...actionTarget, flexShrink: 0 },
    products: { ...column, paddingHorizontal: 10, paddingBottom: 24 },
    item: { ...centeredRow, marginHorizontal: 6, ...bottomDivider(theme) },
    itemContent: { ...flexBody, ...row(14), paddingVertical: 14 },
    tile: { width: '50%', paddingHorizontal: 6, paddingTop: 14, paddingBottom: 10 },
    tileContent: { flexGrow: 1, gap: 9, borderRadius: readerRadii.surface },
    pressed: { backgroundColor: theme.mist },
    cover: { width: '100%', aspectRatio: 1.58, borderRadius: readerRadii.surface },
    thumbnail: { width: 100, maxWidth: '32%', aspectRatio: 1, borderRadius: readerRadii.content },
    gridCopy: { flexGrow: 1, gap: 4, paddingHorizontal: 2 },
    copy: bodyColumn(5),
    title: ui.weightedText('600', theme.ink, 15, 21),
    attributes: { ...wrappedRow(8), rowGap: 2 },
    sellerLabel: { ...ui.text(theme.muted, 13, 19), maxWidth: '100%', flexShrink: 1 },
    promoted: ui.weightedText('500', theme.muted, 12, 17),
    tag: ui.weightedText('500', theme.accent, 12, 19),
    meta: ui.text(theme.muted, 13, 19),
    priceLine: { ...wrappedRow(7), alignItems: 'baseline', rowGap: 0, marginTop: 'auto' },
    price: { ...ui.numericText(theme.accent, 19, 25, '700'), maxWidth: '100%' },
    unit: ui.weightedText('600', theme.accent, 12, 17),
    unavailable: { color: theme.muted },
    originalPrice: { ...ui.numericText(theme.muted, 12, 17), textDecorationLine: 'line-through' },
    inventory: { ...wrappedRow(14), rowGap: 0 },
    soldOut: ui.weightedText('600', theme.danger, 13, 19),
    merchant: { marginHorizontal: 6 },
    seller: { ...row(14), paddingVertical: 18 },
    avatar: avatarFrame(48),
    name: ui.weightedText('700', theme.ink, 19, 26),
    merchantProducts: { ...row(8, 'space-between'), minHeight: 48, ...topDivider(theme) },
    sheet: { flexShrink: 1 },
    fields: { gap: 12, paddingTop: 6 },
    fieldsRow: wrappedRow(12),
    field: { flexGrow: 1, flexBasis: 124, maxWidth: '100%', ...actionTarget },
    stock: { ...row(12, 'space-between'), minHeight: 48 },
    error: ui.text(theme.danger, 14, 21)
  });
}
