import { useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Keyboard,
  Pressable,
  Text,
  TextInput,
  View,
  VirtualizedList,
  useWindowDimensions
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ArrowRight } from 'lucide-react-native';
import type { Reply, TopicDetail } from '@/domain/forum/models';
import { nodeSeekReplyFloorLimit } from '@/domain/forum/replyLocation';
import { IconButton } from '@/ui/controls/ButtonControls';
import { observeKeyboardTop } from '@/ui/controls/useAndroidModalKeyboard';
import { PopupMenu } from '@/ui/controls/PopupMenu';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { createReplyFloorMenuStyles } from '../postStyles';

type FloorChoices = { first: number; count: number } | { floors: number[]; count: number };

function replyFloorChoices(
  topic: TopicDetail,
  replies: readonly Reply[],
  confirmedTail?: number,
  countHint?: number
): FloorChoices {
  const first = topic.source === 'linuxdo' ? 2 : 1;
  if (topic.source === 'nodeseek') {
    const limit = confirmedTail ?? nodeSeekReplyFloorLimit(topic);
    if (limit !== undefined) return { first, count: limit };
  }
  const last =
    topic.source === 'nodeseek'
      ? countHint
      : (topic.replyWatermark ?? topic.reading?.highestPostNumber ?? (first === 1 ? topic.replyCount : undefined));
  let highestOrKnown =
    typeof last === 'number' && Number.isSafeInteger(last) && last >= first ? last : new Set<number>();
  for (const { floor } of replies) {
    if (typeof floor !== 'number' || !Number.isSafeInteger(floor) || floor < first) continue;
    if (typeof highestOrKnown === 'number') highestOrKnown = Math.max(highestOrKnown, floor);
    else highestOrKnown.add(floor);
  }
  if (typeof highestOrKnown === 'number') return { first, count: highestOrKnown - first + 1 };
  const floors = [...highestOrKnown].sort((a, b) => a - b);
  return { floors, count: floors.length };
}

export function ReplyFloorMenu({
  anchor,
  currentFloor,
  confirmedTail,
  loadingTail,
  onRetryTail,
  countHint,
  topic,
  replies,
  onClose,
  onJump
}: {
  anchor: { x: number; top: number; width: number };
  currentFloor?: number;
  confirmedTail?: number;
  loadingTail?: boolean;
  onRetryTail?: () => void;
  countHint?: number;
  topic: TopicDetail;
  replies: readonly Reply[];
  onClose: () => void;
  onJump: (floor: number) => void;
}) {
  const { styles, settings, theme } = useReaderThemeStyles(createReplyFloorMenuStyles);
  const { width, height, fontScale } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const [layer, setLayer] = useState<{ width: number; height: number }>();
  const [keyboardTop, setKeyboardTop] = useState(() => Keyboard.metrics()?.screenY);
  const [input, setInput] = useState('');
  const choices = useMemo(
    () => replyFloorChoices(topic, replies, confirmedTail, countHint),
    [topic, replies, confirmedTail, countHint]
  );
  const initialIndex =
    currentFloor === undefined
      ? 0
      : 'first' in choices
        ? currentFloor - choices.first
        : choices.floors.indexOf(currentFloor);
  const rowHeight = Math.max(48, Math.ceil(20 * settings.uiFontScale * fontScale) + 16);
  const text = input.trim();
  const floor = Number(text);
  const valid = /^\d+$/.test(text) && Number.isSafeInteger(floor) && floor > 0;
  const submit = () => {
    if (valid) onJump(floor);
  };
  useEffect(() => observeKeyboardTop(setKeyboardTop), []);

  const layerWidth = layer?.width ?? width;
  const layerHeight = layer?.height ?? height;
  const lastFloor = 'first' in choices ? choices.first + choices.count - 1 : (choices.floors.at(-1) ?? 1);
  const labelSize = styles.label.fontSize * fontScale;
  // Two CJK characters, spaces and tabular digits must fit between the row's horizontal insets.
  const labelWidth = 24 + Math.ceil(labelSize * Math.max(onRetryTail ? 4 : 0, 2.55 + 0.6 * String(lastFloor).length));
  const menuWidth = Math.min(Math.max(116, labelWidth, anchor.width), layerWidth - 16);
  const left = Math.max(8, Math.min(anchor.x, layerWidth - menuWidth - 8));
  const bottomEdge = Math.min(anchor.top, keyboardTop ?? layerHeight, layerHeight) - 8;

  return (
    <PopupMenu
      visible
      testID="topic-reply-floor-menu"
      accessibilityLabel="关闭楼层菜单"
      placementStyle={[
        styles.rim,
        {
          position: 'absolute',
          left,
          bottom: layerHeight - bottomEdge,
          width: menuWidth,
          maxHeight: Math.max(0, bottomEdge - insets.top - 8)
        }
      ]}
      onLayerLayout={({ nativeEvent: { layout } }) => {
        setLayer((current) => (current?.width === layout.width && current.height === layout.height ? current : layout));
      }}
      onRequestClose={onClose}
    >
      {loadingTail ? (
        <View style={[styles.item, { height: rowHeight }]}>
          <ActivityIndicator accessibilityLabel="正在读取末楼" color={theme.accent} />
        </View>
      ) : onRetryTail ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="重试末楼"
          style={[styles.item, { height: rowHeight }]}
          onPress={onRetryTail}
        >
          <Text style={[styles.label, styles.selectedLabel]}>重试末楼</Text>
        </Pressable>
      ) : null}
      {choices.count > 0 ? (
        <VirtualizedList
          accessibilityLabel="选择楼层"
          accessibilityValue={{ text: `可选至第 ${lastFloor} 楼` }}
          data={choices}
          getItem={(data: FloorChoices, index) => ('first' in data ? data.first + index : data.floors[index])}
          getItemCount={(data: FloorChoices) => data.count}
          getItemLayout={(_data, index) => ({ index, length: rowHeight, offset: index * rowHeight })}
          keyExtractor={String}
          initialScrollIndex={Math.max(0, Math.min(choices.count - 1, initialIndex))}
          initialNumToRender={6}
          keyboardShouldPersistTaps="handled"
          persistentScrollbar
          style={[styles.list, { height: rowHeight * Math.min(choices.count, 3) }]}
          renderItem={({ item }) => {
            const label = `第 ${item} 楼`;
            const selected = item === currentFloor;
            return (
              <Pressable
                accessibilityRole="menuitem"
                accessibilityLabel={label}
                accessibilityState={{ selected }}
                style={[styles.item, { height: rowHeight }, selected && styles.selected]}
                onPress={() => onJump(item)}
              >
                <Text numberOfLines={1} style={[styles.label, selected && styles.selectedLabel]}>
                  {label}
                </Text>
              </Pressable>
            );
          }}
        />
      ) : null}
      <View style={[styles.form, choices.count > 0 && styles.formDivider]}>
        <TextInput
          accessibilityLabel="楼层编号"
          placeholder="楼层"
          placeholderTextColor={theme.muted}
          selectionColor={theme.primary}
          keyboardType="number-pad"
          returnKeyType="go"
          selectTextOnFocus
          underlineColorAndroid="transparent"
          style={[styles.label, styles.input, Boolean(text) && !valid && styles.invalidInput]}
          value={input}
          onChangeText={setInput}
          onSubmitEditing={submit}
        />
        <IconButton iconOnly icon={ArrowRight} iconSize={17} label="跳转" disabled={!valid} onPress={submit} />
      </View>
    </PopupMenu>
  );
}
