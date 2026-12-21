import { createEmptyReaderData } from '@/domain/reader/readerData';
import { createTheme, resolveReaderStyleSettings } from '@/ui/theme/tokens';
import { createMoreScreenStyles } from '@/features/more/styles';

export function morePanelFixture() {
  const readerData = createEmptyReaderData();
  const theme = createTheme(readerData.settings);
  const styles = createMoreScreenStyles(theme, resolveReaderStyleSettings(readerData.settings));
  return { readerData, theme, styles };
}
