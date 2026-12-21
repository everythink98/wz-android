import { StyleSheet, View } from 'react-native';
import type { LucideIcon, LucideProps } from 'lucide-react-native';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import { DiscourseReactionPill } from '@/features/topic/components/ReplyItem';
import { DetailActionButton, type DetailActionTone } from '@/features/topic/components/TopicActionBar';
import { createTopicStyles } from '@/features/topic/styles';
import { resolveReaderStyleSettings, createTheme } from '@/ui/theme/tokens';
import { fireEvent, render } from '../render';
import { expectNoTexts, expectTexts } from '../checks';

const TestIcon = (({ color, fill, size, strokeWidth }: LucideProps) => (
  <View
    accessibilityValue={{ text: [color, fill, size, strokeWidth].map(String).join('|') }}
    style={{ height: Number(size), width: Number(size) }}
    testID="topic-action-icon"
  />
)) as LucideIcon;

const SelectedTestIcon = (({ size }: LucideProps) => (
  <View style={{ height: Number(size), width: Number(size) }} testID="topic-action-selected-icon" />
)) as LucideIcon;

async function renderAction({
  active = false,
  activeIcon,
  appearance = 'light',
  compact = false,
  count = 12,
  disabled = false,
  uiFontScale = 1,
  iconSize,
  onLongPress,
  pending = false,
  tone = 'success'
}: {
  active?: boolean;
  activeIcon?: LucideIcon;
  appearance?: 'dark' | 'light';
  compact?: boolean;
  count?: number;
  disabled?: boolean;
  uiFontScale?: number;
  iconSize?: number;
  onLongPress?: () => void;
  pending?: boolean;
  tone?: DetailActionTone;
} = {}) {
  const settings = { ...createEmptyReaderData().settings, uiFontScale, theme: appearance };
  const theme = createTheme(settings);
  const styles = createTopicStyles(theme, resolveReaderStyleSettings(settings));
  const onPress = jest.fn();
  const view = await render(
    <DetailActionButton
      accessibilityLabel="点赞"
      active={active}
      activeIcon={activeIcon}
      compact={compact}
      count={count}
      disabled={disabled}
      icon={TestIcon}
      iconSize={iconSize}
      label="赞"
      pending={pending}
      styles={styles}
      theme={theme}
      tone={tone}
      onLongPress={onLongPress}
      onPress={onPress}
    />
  );
  function expectIcon(stroke: string, fill: string, strokeWidth: number) {
    expect(view.getByTestId('topic-action-icon').props.accessibilityValue.text).toBe(
      [stroke, fill, 18, strokeWidth].join('|')
    );
  }
  return { onPress, theme, view, expectIcon };
}

describe('topic post action rail', () => {
  it('keeps counts visible without showing emoji shortcodes while reaction images are unavailable', async () => {
    const { settings } = createEmptyReaderData();
    const styles = createTopicStyles(createTheme(settings), resolveReaderStyleSettings(settings));
    const stats = [
      { id: 'heart', label: 'heart', value: 2 },
      { id: 'party_blob', label: 'party blob', value: 3 },
      { id: 'boost', label: '加电', value: 4 }
    ];
    const view = await render(
      <>
        {stats.map((stat) => (
          <DiscourseReactionPill key={stat.id} contentSource="linuxdo" stat={stat} styles={styles} />
        ))}
      </>
    );

    expectNoTexts(view, 'heart', 'party blob');
    expect(view.getByLabelText('heart 2')).toBeTruthy();
    expect(view.getByText('2')).toBeTruthy();
    expect(view.getByLabelText('party blob 3')).toBeTruthy();
    expectTexts(view, '3', '加电');
  });

  it('offers the reaction accessibility action only while the button can be used', async () => {
    const onLongPress = jest.fn();
    const disabled = await renderAction({ disabled: true, onLongPress });
    expect(disabled.view.getByLabelText('点赞').props.accessibilityActions).toBeUndefined();
    await disabled.view.unmount();

    const available = await renderAction({ onLongPress });
    const button = available.view.getByLabelText('点赞');
    await fireEvent(button, 'accessibilityAction', { nativeEvent: { actionName: 'activate' } });
    expect(onLongPress).not.toHaveBeenCalled();
    await fireEvent(button, 'accessibilityAction', { nativeEvent: { actionName: 'longpress' } });
    expect(onLongPress).toHaveBeenCalledTimes(1);
  });

  it('keeps compact actions labeled, caps their count, and invokes the action once', async () => {
    const { onPress, view } = await renderAction({ compact: true, count: 100 });

    expectTexts(view, '赞', '99+');
    expect(view.queryByText('100')).toBeNull();
    await fireEvent.press(view.getByRole('button', { name: '点赞' }));
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  it('keeps a selected non-repeatable action transparent and fully legible', async () => {
    const { theme, view, expectIcon } = await renderAction({ active: true, disabled: true });
    const button = view.getByLabelText('点赞');

    expect(button.props.accessibilityState).toEqual({ busy: false, disabled: true, selected: true });
    expect(StyleSheet.flatten(button.props.style)).toMatchObject({
      backgroundColor: 'transparent',
      gap: 6,
      minHeight: 48
    });
    expect(StyleSheet.flatten(button.props.style).opacity).toBeUndefined();
    expect(StyleSheet.flatten(view.getByTestId('topic-action-icon').parent?.props.style)).toMatchObject({
      height: 22,
      width: 22
    });
    expect(StyleSheet.flatten(view.getByTestId('topic-action-icon').props.style)).toMatchObject({
      height: 18,
      width: 18
    });
    expectIcon(theme.primary, theme.primary, 2.1);
    expect(StyleSheet.flatten(view.getByText('赞').props.style)).toMatchObject({
      color: theme.ink,
      fontWeight: '600'
    });
    expect(StyleSheet.flatten(view.getByText('12').props.style)).toMatchObject({
      color: theme.muted,
      fontWeight: '500'
    });
  });

  it('keeps default outline icons neutral instead of forming a rainbow rail', async () => {
    const { theme, expectIcon } = await renderAction();
    expectIcon(theme.muted, 'none', 1.8);
  });

  it('keeps the favorite outline in its established deep-gold color', async () => {
    const { theme, expectIcon } = await renderAction({ tone: 'favorite' });
    expectIcon(theme.warning, 'none', 1.8);
  });

  it('keeps the established yellow fill and deep-gold outline on selected favorite', async () => {
    const { theme, expectIcon } = await renderAction({ active: true, tone: 'favorite' });
    expectIcon(theme.warning, theme.favorite, 2.1);
  });

  it.each([
    ['a warm roast-red color for the selected chicken action', 'warning', '#B75D42', '#E09678'],
    ['a vivid red for the selected negative action', 'danger', '#EB3B3B', '#FF5C5C']
  ] as const)('uses %s', async (_description, tone, light, dark) => {
    const lightAction = await renderAction({ active: true, tone });
    const darkAction = await renderAction({ active: true, appearance: 'dark', tone });
    lightAction.expectIcon(light, light, 2.1);
    darkAction.expectIcon(dark, dark, 2.1);
  });

  it('uses the selected glyph without changing the normal icon geometry', async () => {
    const { view } = await renderAction({ active: true, activeIcon: SelectedTestIcon });

    expect(view.queryByTestId('topic-action-icon')).toBeNull();
    expect(StyleSheet.flatten(view.getByTestId('topic-action-selected-icon').props.style)).toMatchObject({
      height: 18,
      width: 18
    });
  });

  it('honors an optically calibrated icon size inside the fixed slot', async () => {
    const { view } = await renderAction({ iconSize: 20 });

    expect(StyleSheet.flatten(view.getByTestId('topic-action-icon').props.style)).toMatchObject({
      height: 20,
      width: 20
    });
  });

  it('shows a pending action without stacking disabled opacity', async () => {
    const { theme, view } = await renderAction({ disabled: true, pending: true });
    const button = view.getByLabelText('点赞');

    expect(button.props.accessibilityState).toEqual({ busy: true, disabled: true, selected: false });
    expect(StyleSheet.flatten(button.props.style).backgroundColor).toBe('transparent');
    expect(StyleSheet.flatten(button.props.style).opacity).toBeUndefined();
    const indicators = view.container.queryAll((node) => node.props.accessibilityRole === 'progressbar');
    expect(indicators).toHaveLength(1);
    expect(
      indicators[0]?.queryAll((node) => StyleSheet.flatten(node.props.style)?.borderColor === theme.primary).length
    ).toBeGreaterThan(0);
    expect(StyleSheet.flatten(indicators[0]?.parent?.props.style)).toMatchObject({ height: 22, width: 22 });
  });

  it('keeps ordinary unavailable actions visibly disabled', async () => {
    const { view } = await renderAction({ disabled: true });

    expect(StyleSheet.flatten(view.getByLabelText('点赞').props.style).opacity).toBe(0.45);
  });

  it('scales main action labels and counts with the interface size', async () => {
    const { theme, view } = await renderAction({ uiFontScale: 1.4 });
    const labelStyle = StyleSheet.flatten(view.getByText('赞').props.style);
    const countStyle = StyleSheet.flatten(view.getByText('12').props.style);

    expect(labelStyle).toMatchObject({ color: theme.ink, fontSize: 17, lineHeight: 22 });
    expect(countStyle).toMatchObject({ color: theme.muted, fontSize: 17, lineHeight: 22 });
  });
});
