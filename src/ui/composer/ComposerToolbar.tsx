import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import {
  ActivityIndicator,
  BackHandler,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
  type ViewInstance
} from 'react-native';
import { Portal } from '@gorhom/portal';
import {
  Bold,
  ChartNoAxesColumn,
  Check,
  ChevronDown,
  Code,
  CodeXml,
  Ellipsis,
  ImagePlus,
  Italic,
  Keyboard,
  Link,
  List,
  Minus,
  Quote,
  Smile,
  SmilePlus,
  Strikethrough,
  Table,
  Type,
  Underline,
  Wallet,
  Wrench,
  LayoutTemplate,
  Video,
  Paperclip,
  AtSign,
  type LucideIcon
} from 'lucide-react-native';
import { isTopicReplyIntent, type ComposerIntent, type ComposerSite } from '@/domain/forum/structuredComposer';
import { recordUserInteraction } from '@/platform/network/userPresence';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import {
  readerRadii,
  type ReaderStyleSettings,
  fontFamilyValue,
  type ReaderTheme,
  textSizeStyle
} from '@/ui/theme/tokens';
import type { ComposerToolbarAction, ComposerToolbarState } from './structuredComposerBridge';
import { YAOHUO_FACE_ITEMS } from './expressionCatalogs';

export type ComposerToolbarProps = {
  state: ComposerToolbarState | null;
  site: ComposerSite;
  intentKind: ComposerIntent['kind'];
  yaohuoFace?: string;
  onPickAttachment?: () => void;
  disabled: boolean;
  onAction: (action: ComposerToolbarAction) => void;
  viewportRef: RefObject<ViewInstance | null>;
  hostRef: RefObject<ViewInstance | null>;
  menuHostName: string;
};

const menus = {
  'heading-menu': {
    label: '段落与标题选项',
    maxHeight: 240,
    choices: ([0, 1, 2, 3, 4, 5, 6] as const).map((level) => ({
      action: `heading-${level}` as const,
      label: level ? `标题 ${level}` : '正文',
      level
    }))
  },
  'list-menu': {
    label: '列表选项',
    maxHeight: 144,
    choices: [
      { action: 'list', label: '无序列表', mark: 'bulletList' },
      { action: 'ordered-list', label: '有序列表', mark: 'orderedList' },
      { action: 'task-list', label: '任务列表', mark: 'taskList' }
    ]
  }
} as const;
type MenuKind = keyof typeof menus;
type ToolbarButton = {
  action: ComposerToolbarAction | MenuKind | 'pick-attachment';
  label: string;
  icon?: LucideIcon;
  text?: string;
  active?: boolean;
};
type Menu = {
  kind: MenuKind;
  left: number;
  top: number;
  width: number;
  height: number;
  anchor: { x: number; y: number; width: number; height: number };
};

const focusEditor: ToolbarButton = { action: 'focus-editor', label: '输入正文', icon: Keyboard };
const poll: ToolbarButton = { action: 'poll', label: '投票', text: '投票', icon: ChartNoAxesColumn };

function toolbarLayout({
  site,
  intentKind,
  state,
  yaohuoFace,
  hasAttachment
}: Pick<ComposerToolbarProps, 'site' | 'intentKind' | 'state' | 'yaohuoFace'> & { hasAttachment: boolean }) {
  const rich = state?.mode === 'rich';
  const topic = intentKind === 'create-topic' || intentKind === 'edit-topic';
  const inlineUpload = isTopicReplyIntent(intentKind);
  const yaohuoReply = site === 'yaohuo' && intentKind === 'reply';
  const builder = state?.builder;
  const image: ToolbarButton = {
    action: 'upload-image',
    label: !inlineUpload && state?.imageBusy ? '上传中…' : '图片',
    icon: ImagePlus
  };
  const emoji: ToolbarButton = {
    action: 'emoji',
    label: '表情',
    icon: SmilePlus,
    active: builder === 'emoji' || builder === 'stickers' || builder === 'yaohuo-emoji'
  };
  const buttons: ToolbarButton[] = [];
  if (site === 'yaohuo') {
    const face = yaohuoFace ? YAOHUO_FACE_ITEMS.find((item) => item.value === yaohuoFace)?.label : undefined;
    buttons.push(
      {
        action: 'yaohuo-face',
        label: face ? `经典表情，已选${face}` : '经典表情',
        text: face ? (yaohuoReply ? face : `经典 · ${face}`) : '经典',
        icon: Smile,
        active: builder === 'yaohuo-face' || Boolean(face)
      },
      { ...emoji, label: '正文表情', text: yaohuoReply ? '表情' : '表情包' },
      { ...image, text: yaohuoReply ? '图片' : undefined, active: builder === 'yaohuo-image' },
      {
        action: 'upload-video',
        label: '视频',
        icon: Video,
        text: yaohuoReply ? '视频' : undefined,
        active: builder === 'yaohuo-video'
      }
    );
    if (hasAttachment) buttons.push({ action: 'pick-attachment', label: '添加附件', text: '附件', icon: Paperclip });
    if (!topic)
      buttons.push({
        action: 'mention',
        label: '提及用户',
        icon: AtSign,
        text: yaohuoReply ? '提及' : undefined,
        active: builder === 'yaohuo-mention'
      });
    buttons.push({
      action: 'format',
      label: 'UBB 工具',
      icon: Type,
      text: yaohuoReply ? 'UBB' : undefined,
      active: builder === 'yaohuo-tools'
    });
    if (topic)
      buttons.push({ action: 'toggle-mode', label: rich ? '切换到源码' : '切换到可视化', icon: CodeXml }, focusEditor);
  } else if (topic) {
    buttons.push(
      image,
      emoji,
      { action: 'format', label: '文字格式', icon: Type, active: builder === 'format' },
      focusEditor,
      { action: 'more', label: '更多编辑工具', icon: Ellipsis, active: builder === 'more' }
    );
  } else {
    buttons.push(
      emoji,
      image,
      { action: 'bold', label: '粗体', icon: Bold, active: rich && state?.bold },
      { action: 'italic', label: '斜体', icon: Italic, active: rich && state?.italic },
      { action: 'heading-menu', label: '段落与标题', text: rich && state?.heading ? `标题 ${state.heading}` : '正文' },
      { action: 'strike', label: '删除线', icon: Strikethrough, active: rich && state?.strike }
    );
    if (site === 'linuxdo')
      buttons.push({ action: 'underline', label: '下划线', icon: Underline, active: rich && state?.underline });
    buttons.push(
      { action: 'link', label: '链接', icon: Link, active: rich && state?.link },
      { action: 'quote', label: '引用', icon: Quote, active: rich && state?.blockquote },
      { action: 'code', label: '代码', icon: Code, active: rich && state?.code },
      {
        action: 'list-menu',
        label: '列表选项',
        icon: List,
        active: rich && Boolean(state?.bulletList || state?.orderedList || state?.taskList)
      },
      { action: 'code-block', label: '代码块', icon: CodeXml, active: rich && state?.codeBlock },
      { action: 'divider', label: '分隔线', icon: Minus },
      { action: 'table', label: '表格', icon: Table, active: rich && state?.table }
    );
    if (site === 'nodeseek' && intentKind !== 'private-message')
      buttons.push(poll, { action: 'stardust', label: 'Stardust 收款', text: 'Stardust 收款', icon: Wallet });
    if (site === 'linuxdo')
      buttons.push(
        poll,
        { action: 'private', label: '正文工具', text: '正文工具', icon: Wrench },
        { action: 'templates', label: '动态模板', text: '动态模板', icon: LayoutTemplate }
      );
  }
  return { buttons, rich, topic, inlineUpload, yaohuoReply };
}

function createStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  return StyleSheet.create({
    root: {
      height: 58,
      flexShrink: 0,
      backgroundColor: theme.surface2,
      borderTopColor: theme.line,
      borderTopWidth: StyleSheet.hairlineWidth,
      justifyContent: 'center'
    },
    topic: { height: 56, backgroundColor: theme.surface },
    yaohuoReply: { height: 56, backgroundColor: theme.surface },
    row: { alignItems: 'center', paddingHorizontal: 8, gap: 8 },
    yaohuoReplyRow: { gap: 2 },
    topicRow: { flex: 1, flexDirection: 'row', alignItems: 'center', paddingHorizontal: 8 },
    button: {
      minWidth: 48,
      minHeight: 48,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 5,
      paddingHorizontal: 10,
      borderRadius: readerRadii.control
    },
    topicButton: { flex: 1 },
    yaohuoReplyButton: { flexDirection: 'column', gap: 2, paddingHorizontal: 3 },
    yaohuoReplyLabel: {
      ...textSizeStyle(Math.round(11 * settings.uiFontScale))
    },
    selected: { backgroundColor: theme.primarySoft },
    disabled: { opacity: 0.45 },
    text: {
      color: theme.ink,
      fontFamily: fontFamilyValue(settings.uiFontFamily),
      ...textSizeStyle(Math.round(13 * Math.min(settings.uiFontScale, 1.15)))
    },
    selectedText: { color: theme.dark ? theme.primary : theme.primaryStrong },
    overlay: { ...StyleSheet.absoluteFill, zIndex: 20 },
    menu: {
      position: 'absolute',
      backgroundColor: theme.surface,
      borderColor: theme.line,
      borderWidth: StyleSheet.hairlineWidth,
      borderRadius: readerRadii.surface,
      elevation: 4,
      overflow: 'hidden'
    },
    menuItem: {
      minHeight: 48,
      paddingHorizontal: 14,
      paddingVertical: 10,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8
    }
  });
}

export function ComposerToolbar({
  state,
  site,
  intentKind,
  yaohuoFace,
  onPickAttachment,
  disabled,
  onAction,
  viewportRef,
  hostRef,
  menuHostName
}: ComposerToolbarProps) {
  const { styles, theme } = useReaderThemeStyles(createStyles);
  const window = useWindowDimensions();
  const barRef = useRef<ViewInstance>(null);
  const requestGeneration = useRef(0);
  const [menu, setMenu] = useState<Menu | null>(null);
  const unavailable = disabled || !state;
  const hasAttachment = Boolean(onPickAttachment);
  const { buttons, rich, topic, inlineUpload, yaohuoReply } = useMemo(
    () => toolbarLayout({ site, intentKind, state, yaohuoFace, hasAttachment }),
    [site, intentKind, state, yaohuoFace, hasAttachment]
  );
  const fixedRow = topic && site !== 'yaohuo';
  const closeMenu = useCallback(() => {
    requestGeneration.current += 1;
    setMenu(null);
  }, []);

  useLayoutEffect(() => {
    closeMenu();
    return () => {
      requestGeneration.current += 1;
    };
  }, [
    closeMenu,
    unavailable,
    site,
    intentKind,
    state?.mode,
    state?.builder,
    menuHostName,
    window.width,
    window.height
  ]);

  useEffect(() => {
    if (!menu) return;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      closeMenu();
      return true;
    });
    return () => subscription.remove();
  }, [closeMenu, menu]);

  const openMenu = (kind: MenuKind) => {
    if (unavailable) return;
    if (menu?.kind === kind) {
      closeMenu();
      return;
    }
    const host = hostRef.current;
    const viewport = viewportRef.current;
    if (!host || !viewport || !barRef.current) return;
    const generation = ++requestGeneration.current;
    barRef.current.measureLayout(
      host,
      (x, y, width, barHeight) => {
        if (generation !== requestGeneration.current) return;
        viewport.measure((_x, _y, _width, availableHeight) => {
          if (generation !== requestGeneration.current) return;
          const height = Math.min(menus[kind].maxHeight, availableHeight);
          if (height <= 0 || width <= 16) return;
          setMenu({
            kind,
            top: y - height,
            left: x + 8,
            width: Math.min(240, width - 16),
            height,
            anchor: { x, y, width, height: barHeight }
          });
        });
      },
      () => {
        if (generation === requestGeneration.current) closeMenu();
      }
    );
  };

  const dispatch = (action: ComposerToolbarAction) => {
    if (unavailable || (action === 'upload-image' && state?.imageBusy)) return;
    closeMenu();
    onAction(action);
  };
  const renderedButtons = buttons.map(({ action, label, icon: Icon, text, active }) => {
    const isMenu = action === 'heading-menu' || action === 'list-menu';
    const mediaBusy = (action === 'upload-image' || action === 'upload-video') && Boolean(state?.imageBusy);
    const busy = !inlineUpload && mediaBusy;
    const blocked = unavailable || mediaBusy;
    return (
      <Pressable
        key={action}
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{
          disabled: blocked,
          selected: Boolean(active),
          ...(isMenu ? { expanded: menu?.kind === action } : {}),
          busy
        }}
        disabled={blocked}
        style={[
          styles.button,
          fixedRow && styles.topicButton,
          yaohuoReply && styles.yaohuoReplyButton,
          active && styles.selected,
          blocked && !busy && styles.disabled
        ]}
        onPress={() => {
          if (isMenu) openMenu(action);
          else if (action === 'pick-attachment') {
            closeMenu();
            onPickAttachment?.();
          } else dispatch(action);
        }}
      >
        {busy ? (
          <ActivityIndicator accessible={false} size={20} color={styles.selectedText.color} />
        ) : Icon ? (
          <Icon size={20} strokeWidth={1.8} color={active ? styles.selectedText.color : theme.ink} />
        ) : null}
        {text ? (
          <Text
            numberOfLines={1}
            style={[styles.text, yaohuoReply && styles.yaohuoReplyLabel, active && styles.selectedText]}
          >
            {text}
          </Text>
        ) : null}
        {isMenu ? <ChevronDown size={14} color={theme.muted} /> : null}
      </Pressable>
    );
  });

  return (
    <>
      <View
        ref={barRef}
        collapsable={false}
        testID="composer-toolbar"
        accessibilityRole="toolbar"
        accessibilityLabel={topic ? '发帖常用工具栏' : '回复常用工具栏'}
        style={[styles.root, topic && styles.topic, yaohuoReply && styles.yaohuoReply]}
        onTouchStart={recordUserInteraction}
        onLayout={
          menu
            ? ({ nativeEvent: { layout } }) => {
                const previous = menu.anchor;
                if (
                  Math.abs(layout.x - previous.x) > 1 ||
                  Math.abs(layout.y - previous.y) > 1 ||
                  Math.abs(layout.width - previous.width) > 1 ||
                  Math.abs(layout.height - previous.height) > 1
                )
                  closeMenu();
              }
            : undefined
        }
      >
        {fixedRow ? (
          <View style={styles.topicRow}>{renderedButtons}</View>
        ) : (
          <ScrollView
            overScrollMode="never"
            horizontal
            keyboardShouldPersistTaps="always"
            keyboardDismissMode="none"
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={[styles.row, yaohuoReply && styles.yaohuoReplyRow]}
          >
            {renderedButtons}
          </ScrollView>
        )}
      </View>
      {menu && !unavailable ? (
        <Portal hostName={menuHostName}>
          <View style={styles.overlay} pointerEvents="box-none" onTouchStart={recordUserInteraction}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="关闭工具栏菜单"
              style={StyleSheet.absoluteFill}
              onPress={closeMenu}
            />
            <View
              testID="composer-toolbar-menu"
              accessibilityRole="menu"
              accessibilityLabel={menus[menu.kind].label}
              style={[styles.menu, { left: menu.left, top: menu.top, width: menu.width, height: menu.height }]}
            >
              <ScrollView overScrollMode="never" keyboardShouldPersistTaps="always" keyboardDismissMode="none">
                {menus[menu.kind].choices.map((choice) => {
                  const selected =
                    'level' in choice
                      ? (rich ? state?.heading : 0) === choice.level
                      : Boolean(rich && state?.[choice.mark]);
                  return (
                    <Pressable
                      key={choice.action}
                      accessibilityRole="menuitem"
                      accessibilityLabel={choice.label}
                      accessibilityState={{ selected }}
                      style={[styles.menuItem, selected && styles.selected]}
                      onPress={() => dispatch(choice.action)}
                    >
                      <Text style={[styles.text, selected && styles.selectedText]}>{choice.label}</Text>
                      {selected ? <Check size={18} color={theme.primary} /> : null}
                    </Pressable>
                  );
                })}
              </ScrollView>
            </View>
          </View>
        </Portal>
      ) : null}
    </>
  );
}
