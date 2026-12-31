import { useLayoutEffect, useRef, useState } from 'react';
import { Pressable, Text, useWindowDimensions, View, type ViewInstance, type ViewStyle } from 'react-native';
import { ChevronDown } from 'lucide-react-native';
import type { ReplyOrder } from '@/domain/forum/models';
import { PopupMenu, PopupMenuItem } from '@/ui/controls/PopupMenu';
import { verticalPopupPosition } from '@/ui/controls/popupPlacement';
import { PillRail } from '@/ui/controls/SelectionControls';
import { TOUCH_HIT_SLOP } from '@/ui/controls/touchTarget';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import type { ReplyFilter } from '../model/types';
import { createTopicStyles } from '../styles';

type OrderMenu = { phase: 'measuring' } | { phase: 'open'; placement: ViewStyle } | null;

export function TopicReplySelection({
  active,
  filter,
  order,
  onFilterChange,
  onOrderChange
}: {
  active: boolean;
  filter: ReplyFilter;
  order: ReplyOrder;
  onFilterChange: (filter: ReplyFilter) => void;
  onOrderChange: (order: ReplyOrder) => void;
}) {
  const { styles, theme } = useReaderThemeStyles(createTopicStyles);
  const { width, height } = useWindowDimensions();
  const trigger = useRef<ViewInstance>(null);
  const [menu, setMenu] = useState<OrderMenu>(null);
  const visible = active && menu?.phase === 'open';
  const orderLabel = order === 'newest' ? '倒序' : '正序';

  useLayoutEffect(() => setMenu(null), [active, width, height]);

  function open() {
    if (!active || !trigger.current) return;
    const request = { phase: 'measuring' } as const;
    setMenu(request);
    trigger.current.measureInWindow((x, y, anchorWidth, anchorHeight) => {
      // Only the latest request can open the menu after a resize, blur or second press.
      setMenu((current) => {
        if (current !== request) return current;
        return {
          phase: 'open',
          placement: {
            position: 'absolute',
            right: Math.max(8, width - x - anchorWidth),
            ...verticalPopupPosition(y, anchorHeight, height),
            minWidth: 104
          }
        };
      });
    });
  }

  function select(next: ReplyOrder) {
    setMenu(null);
    if (next !== order) onOrderChange(next);
  }

  return (
    <View style={styles.replySelectionRow}>
      <View style={styles.replyFilterRailSlot}>
        <PillRail
          layout="wrap"
          variant="subtabs"
          items={[
            { value: 'all', label: '全部' },
            { value: 'author', label: '只看楼主' },
            { value: 'images', label: '只看带图' }
          ]}
          value={filter}
          onChange={(value) => onFilterChange(value as ReplyFilter)}
        />
      </View>
      <Pressable
        ref={trigger}
        collapsable={false}
        accessibilityRole="button"
        accessibilityLabel={`回复排序，当前${orderLabel}`}
        accessibilityState={{ expanded: visible }}
        hitSlop={TOUCH_HIT_SLOP}
        style={styles.replyOrderButton}
        onPress={open}
      >
        <Text style={styles.replyOrderButtonText}>{orderLabel}</Text>
        <ChevronDown size={14} color={theme.primary} strokeWidth={1.8} />
      </Pressable>
      <PopupMenu
        scrollable
        accessibilityLabel="关闭回复排序菜单"
        placementStyle={visible ? menu.placement : undefined}
        visible={visible}
        onRequestClose={() => setMenu(null)}
      >
        <PopupMenuItem compact label="正序" selected={order === 'oldest'} onPress={() => select('oldest')} />
        <PopupMenuItem compact label="倒序" last selected={order === 'newest'} onPress={() => select('newest')} />
      </PopupMenu>
    </View>
  );
}
