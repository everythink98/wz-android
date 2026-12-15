import { type ReactElement, type ReactNode } from 'react';
import { fireEvent, render as renderNative, type RenderOptions } from '@testing-library/react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { View } from 'react-native';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import { ReaderStyleProvider } from '@/ui/theme/ReaderStyleProvider';
import { resolveReaderStyleSettings, createTheme } from '@/ui/theme/tokens';
import { PortalProvider } from '@gorhom/portal';

export { fireEvent };
export { act, waitFor, within } from '@testing-library/react-native';

const settings = resolveReaderStyleSettings(createEmptyReaderData().settings);
const theme = createTheme(settings);
const value = {
  settings,
  theme
};
const TestGestureHandlerRootView = GestureHandlerRootView || View;

export function render(element: ReactElement, options: RenderOptions = {}) {
  const { wrapper: Wrapper, ...rest } = options;
  function TestWrapper({ children }: { children: ReactNode }) {
    return (
      <TestGestureHandlerRootView>
        <ReaderStyleProvider value={value}>
          <PortalProvider>{Wrapper ? <Wrapper>{children}</Wrapper> : children}</PortalProvider>
        </ReaderStyleProvider>
      </TestGestureHandlerRootView>
    );
  }
  return renderNative(element, { ...rest, wrapper: TestWrapper });
}

type RenderedView = Awaited<ReturnType<typeof render>>;

// Resolve each target after the previous press has updated the screen.
export async function pressLabels(view: Pick<RenderedView, 'getByLabelText'>, ...labels: string[]) {
  for (const label of labels) await fireEvent.press(view.getByLabelText(label));
}
export async function pressTexts(view: Pick<RenderedView, 'getByText'>, ...texts: string[]) {
  for (const text of texts) await fireEvent.press(view.getByText(text));
}
export async function pressTestIds(view: Pick<RenderedView, 'getByTestId'>, ...ids: string[]) {
  for (const id of ids) await fireEvent.press(view.getByTestId(id));
}
