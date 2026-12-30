import { describe, expect, it, jest } from '@jest/globals';
import { fireEvent, render } from '@testing-library/react-native';
import { Text } from 'react-native';

import { ForumCallout } from '@/ui/content/ForumCallout';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import { alphaColor, createTheme } from '@/ui/theme/tokens';

const readerData = createEmptyReaderData();
const lightTheme = createTheme(readerData.settings);
const darkTheme = createTheme({ ...readerData.settings, theme: 'dark' });

describe('shared ForumCallout', () => {
  it('reports a controlled toggle without animating the external body header geometry', async () => {
    const onExpandedChange = jest.fn();
    const view = await render(
      <ForumCallout
        expanded={false}
        foldable
        onExpandedChange={onExpandedChange}
        theme={lightTheme}
        title={<Text>警告标题</Text>}
        titleLabel="警告标题"
        type="warning"
      />
    );

    const header = view.getByRole('button', { name: '警告标题' });
    expect(header.props.accessibilityState).toEqual({ expanded: false });
    expect(header).toHaveStyle({ minHeight: 48 });
    expect(view.getByTestId('forum-callout').props.layout).toBeUndefined();
    const [icon] = view.root?.queryAll((instance) => instance.props.testID === 'forum-callout-icon') || [];
    expect(icon.props.accessible).toBe(false);

    await fireEvent.press(header);

    expect(onExpandedChange).toHaveBeenCalledWith(true);
  });

  it('uses static header semantics when there is no foldable body', async () => {
    const view = await render(
      <ForumCallout
        expanded
        foldable={false}
        onExpandedChange={jest.fn()}
        theme={lightTheme}
        title={<Text>只有标题</Text>}
        titleLabel="只有标题"
        type="tip"
      />
    );

    expect(view.getByRole('header', { name: '只有标题' })).toBeTruthy();
    expect(view.queryByRole('button')).toBeNull();
  });

  it.each([
    { name: 'light', theme: lightTheme, backgroundAlpha: 0.08, borderAlpha: 0.22 },
    { name: 'dark', theme: darkTheme, backgroundAlpha: 0.12, borderAlpha: 0.28 }
  ])('uses App warning tone in $name theme', async ({ theme, backgroundAlpha, borderAlpha }) => {
    const view = await render(
      <ForumCallout
        expanded
        foldable={false}
        onExpandedChange={jest.fn()}
        theme={theme}
        title={<Text>标题</Text>}
        titleLabel="标题"
        type="warning"
      />
    );

    expect(view.getByTestId('forum-callout')).toHaveStyle({
      backgroundColor: alphaColor(theme.warning, backgroundAlpha),
      borderColor: alphaColor(theme.warning, borderAlpha),
      color: theme.warning
    });
  });
});
