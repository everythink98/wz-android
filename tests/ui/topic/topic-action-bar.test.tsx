import { StyleSheet } from 'react-native';
import { ThumbsUp } from 'lucide-react-native';
import type { ComponentProps } from 'react';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import { DiscourseReactionPill } from '@/features/topic/components/ReplyItem';
import { DetailActionButton } from '@/features/topic/components/TopicActionBar';
import { createTopicStyles } from '@/features/topic/styles';
import { resolveReaderStyleSettings, createTheme } from '@/ui/theme/tokens';
import { fireEvent, render } from '../render';
import { expectNoTexts, expectTexts } from '../checks';

async function renderAction(options: Partial<ComponentProps<typeof DetailActionButton>> = {}, uiFontScale = 1) {
  const settings = { ...createEmptyReaderData().settings, uiFontScale };
  const theme = createTheme(settings);
  const onPress = jest.fn();
  const view = await render(
    <DetailActionButton
      accessibilityLabel="点赞"
      count={12}
      icon={ThumbsUp}
      label="赞"
      styles={createTopicStyles(theme, resolveReaderStyleSettings(settings))}
      theme={theme}
      onPress={onPress}
      {...options}
    />
  );
  return { onPress, view };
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
    expect(button.props.accessibilityActions).toContainEqual({ name: 'longpress', label: '选择表情反应' });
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

  it.each([
    { active: true, pending: false },
    { active: false, pending: true }
  ])('prevents repeat submission while selected=$active or busy=$pending', async ({ active, pending }) => {
    const { view, onPress } = await renderAction({ active, pending, disabled: true });
    const button = view.getByRole('button', { name: '点赞' });
    expect(button.props.accessibilityState).toMatchObject({ selected: active, busy: pending, disabled: true });
    await fireEvent.press(button);
    expect(onPress).not.toHaveBeenCalled();
  });

  it('scales action labels and counts with the interface', async () => {
    const standard = await renderAction();
    const larger = await renderAction({}, 1.4);
    for (const label of ['赞', '12']) {
      const size = StyleSheet.flatten(standard.view.getByText(label).props.style).fontSize;
      expect(StyleSheet.flatten(larger.view.getByText(label).props.style).fontSize).toBeGreaterThan(size);
    }
  });
});
