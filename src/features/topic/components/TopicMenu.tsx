import type { TopicStyles } from '../styles';
import { useEffect, useState } from 'react';
import type { YaohuoManagementAction, YaohuoTopicPage } from '@/domain/forum/yaohuoTopicManagement';
import type { ReadGateway } from '@/sources/readGateway';
import {
  ArrowUp,
  ExternalLink,
  ListRestart,
  RefreshCw,
  Settings,
  Share2,
  Pencil,
  Lock,
  Trash2
} from 'lucide-react-native';
import { PopupMenu, PopupMenuItem } from '@/ui/controls/PopupMenu';

export type YaohuoTopicMenuProps = {
  page: YaohuoTopicPage;
  authorId: string;
  closed?: boolean;
  load: ReadGateway['getYaohuoTopicManagement'];
  onSelect: (action: YaohuoManagementAction) => void;
};

export function YaohuoTopicMenuActions({ page, authorId, closed, load, onSelect }: YaohuoTopicMenuProps) {
  const [actions, setActions] = useState<YaohuoManagementAction[] | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    const update = (items: YaohuoManagementAction[]) => {
      if (!controller.signal.aborted) setActions(items);
    };
    void load(page, authorId, controller.signal).then(update, () => update([]));
    return () => controller.abort();
  }, [page, authorId, load]);
  if (!actions) return <PopupMenuItem disabled label="读取操作中…" onPress={() => {}} />;
  return (
    <>
      {actions.map((action) =>
        closed && action.kind === 'end' ? null : (
          <PopupMenuItem
            key={action.kind}
            label={action.label}
            icon={action.kind === 'del' ? Trash2 : Lock}
            onPress={() => onSelect(action)}
          />
        )
      )}
    </>
  );
}

export function TopicMenu({
  onEditTopic,
  yaohuo,
  onOpenOpening,
  onOpenOriginal,
  onOpenReadingSettings,
  onRefreshTopic,
  onRefreshWholeTopic,
  onRequestClose,
  onShareTopic,
  refreshing = false,
  runTopicMenuAction,
  styles,
  topicUrl,
  visible
}: {
  onEditTopic?: () => void;
  yaohuo?: YaohuoTopicMenuProps;
  onOpenOpening?: () => void;
  onOpenOriginal: (url: string) => void;
  onOpenReadingSettings: () => void;
  onRefreshTopic?: () => void;
  onRefreshWholeTopic: () => void;
  onRequestClose: () => void;
  onShareTopic?: () => void;
  refreshing?: boolean;
  runTopicMenuAction: (action: () => void) => void;
  styles: TopicStyles;
  topicUrl: string;
  visible: boolean;
}) {
  return (
    <PopupMenu
      scrollable
      accessibilityLabel="关闭更多操作"
      placementStyle={styles.topicOverflowMenu}
      visible={visible}
      onRequestClose={onRequestClose}
    >
      {onShareTopic ? (
        <PopupMenuItem icon={Share2} label="分享" onPress={() => runTopicMenuAction(onShareTopic)} />
      ) : null}
      {onEditTopic ? (
        <PopupMenuItem icon={Pencil} label="编辑帖子" onPress={() => runTopicMenuAction(onEditTopic)} />
      ) : null}
      {visible && yaohuo ? (
        <YaohuoTopicMenuActions
          key={JSON.stringify([yaohuo.authorId, yaohuo.page])}
          {...yaohuo}
          onSelect={(action) => runTopicMenuAction(() => yaohuo.onSelect(action))}
        />
      ) : null}
      {onOpenOpening ? (
        <PopupMenuItem icon={ArrowUp} label="回到主楼" onPress={() => runTopicMenuAction(onOpenOpening)} />
      ) : null}
      {onRefreshTopic ? (
        <PopupMenuItem
          disabled={refreshing}
          icon={ListRestart}
          label="刷新评论"
          onPress={() => runTopicMenuAction(onRefreshTopic)}
        />
      ) : null}
      <PopupMenuItem
        disabled={refreshing}
        icon={RefreshCw}
        label="刷新全文"
        onPress={() => runTopicMenuAction(onRefreshWholeTopic)}
      />
      <PopupMenuItem icon={Settings} label="阅读设置" onPress={() => runTopicMenuAction(onOpenReadingSettings)} />
      <PopupMenuItem
        last
        icon={ExternalLink}
        label="原站打开"
        onPress={() => runTopicMenuAction(() => onOpenOriginal(topicUrl))}
      />
    </PopupMenu>
  );
}
