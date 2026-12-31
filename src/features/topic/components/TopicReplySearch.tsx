import { type RefObject, useCallback, useLayoutEffect, useMemo, useRef } from 'react';
import {
  Keyboard,
  type NativeSyntheticEvent,
  type NativeTouchEvent,
  type TextInputInstance,
  View,
  type ViewInstance
} from 'react-native';
import type { FlashListRef } from '@shopify/flash-list';
import { X } from 'lucide-react-native';
import { IconButton } from '@/ui/controls/ButtonControls';
import { SearchField } from '@/ui/controls/InputControls';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import type { TopicListItem } from '../model/topicListModel';
import { createTopicStyles } from '../styles';

const KEYBOARD_GAP = 12;

export function useTopicReplySearch({
  active,
  list,
  value,
  onChangeText,
  onFocusChange
}: {
  active: boolean;
  list: RefObject<FlashListRef<TopicListItem> | null>;
  value: string;
  onChangeText: (value: string) => void;
  onFocusChange: (focused: boolean) => void;
}) {
  const { styles, theme } = useReaderThemeStyles(createTopicStyles);
  const input = useRef<TextInputInstance>(null);
  const container = useRef<ViewInstance>(null);
  const searchTouch = useRef<NativeTouchEvent | null>(null);
  const enabled = useCommittedRef(active);
  const measurement = useRef(0);

  const reveal = useCallback(() => {
    if (!enabled.current) return;
    const request = ++measurement.current;
    const field = container.current;
    if (!field || !Keyboard.isVisible()) return;
    const scroller = list.current?.getNativeScrollRef()?.getNativeScrollRef();
    if (!scroller) return;
    const current = () =>
      enabled.current &&
      request === measurement.current &&
      field === container.current &&
      scroller === list.current?.getNativeScrollRef()?.getNativeScrollRef();

    field.measureInWindow((_x, y, _width, height) => {
      const keyboard = Keyboard.metrics();
      if (!keyboard || y + height + KEYBOARD_GAP <= keyboard.screenY || !current()) return;
      // Android can scroll for focus before FlashList accepts that offset.
      field.measureLayout(scroller, (_left, contentY, _contentWidth, contentHeight) => {
        if (!current()) return;
        scroller.measureInWindow((_scrollX, viewportY, _viewportWidth, viewportHeight) => {
          const currentKeyboard = Keyboard.metrics();
          if (!currentKeyboard || !current()) return;
          const visibleHeight = Math.min(viewportHeight, currentKeyboard.screenY - viewportY);
          if (visibleHeight <= 0) return;
          list.current?.scrollToOffset({
            animated: false,
            offset: Math.max(0, contentY + contentHeight + KEYBOARD_GAP - visibleHeight)
          });
        });
      });
    });
  }, [enabled, list]);

  useLayoutEffect(() => {
    if (!active) return;
    const subscription = Keyboard.addListener('keyboardDidShow', reveal);
    reveal();
    return () => subscription.remove();
  }, [active, reveal]);

  const onListTouchStart = useCallback(({ nativeEvent }: NativeSyntheticEvent<NativeTouchEvent>) => {
    // Exempt the same bubbling touch from the search field and its controls.
    if (searchTouch.current !== nativeEvent) input.current?.blur();
    searchTouch.current = null;
  }, []);

  const field = useMemo(
    () => (
      <View
        ref={container}
        collapsable={false}
        onLayout={reveal}
        onTouchStart={({ nativeEvent }) => {
          searchTouch.current = nativeEvent;
        }}
      >
        <View pointerEvents="none" style={styles.replySearchBackground} />
        <SearchField
          inputRef={input}
          iconStyle={styles.replySearchIcon}
          selectionColor={theme.accent}
          testID="topic-reply-search"
          accessibilityLabel="评论内查找"
          focusLabel="查找评论"
          style={styles.replySearchShell}
          inputStyle={styles.replySearchInput}
          value={value}
          onChangeText={onChangeText}
          onFocus={() => onFocusChange(true)}
          onBlur={() => onFocusChange(false)}
          placeholder="评论内查找"
          submitBehavior="blurAndSubmit"
        >
          {value ? (
            <IconButton icon={X} iconOnly ghost iconSize={18} label="清空查找" onPress={() => onChangeText('')} />
          ) : null}
        </SearchField>
      </View>
    ),
    [onChangeText, onFocusChange, reveal, styles, theme.accent, value]
  );
  return { field, onListTouchStart, reveal };
}
