import { useInfiniteQuery, useQueryClient, type QueryFunctionContext } from '@tanstack/react-query';
import { memo, useCallback, useMemo, useState, type ReactElement } from 'react';
import { FlatList, Text, View } from 'react-native';
import { formatDateTime } from '@/domain/forum/presentation';
import type { StoreComment, StorePage } from '@/domain/store/catalog';
import { AppButton } from '@/ui/controls/ButtonControls';
import { LoadingState } from '@/ui/controls/FeedbackStates';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { useStore } from './StoreContext';
import { createProductStyles } from './productStyles';

function Comment({ item }: { item: StoreComment }) {
  const { styles } = useReaderThemeStyles(createProductStyles);
  return (
    <View style={styles.comment}>
      <View style={styles.line}>
        <View style={styles.tags}>
          <Text style={styles.strong}>{item.nickname || item.username || '匿名用户'}</Text>
          {item.isSeller ? (
            <Text style={styles.badge}>商家</Text>
          ) : item.isPurchased ? (
            <Text style={styles.caption}>已购</Text>
          ) : null}
          {item.moderation ? (
            <Text style={styles.caption}>{item.moderation === 'pending' ? '审核中' : '未通过审核'}</Text>
          ) : null}
          {item.isPurchased && item.rating !== undefined && item.rating > 0 ? (
            <Text style={styles.badge}>{item.rating} 分</Text>
          ) : null}
        </View>
        {item.createdAt ? <Text style={styles.caption}>{formatDateTime(item.createdAt)}</Text> : null}
      </View>
      <Text selectable style={styles.body}>
        {item.content}
      </Text>
    </View>
  );
}

function uniqueComments(pages: StorePage<StoreComment>[], preview?: StorePage<StoreComment>) {
  const rows = new Map<string, StoreComment>();
  for (const page of preview ? [preview, ...pages] : pages) {
    for (const item of page.items) if (!rows.has(item.id)) rows.set(item.id, item);
  }
  return [...rows.values()];
}

function nextPage(last: StorePage<StoreComment>, _pages: StorePage<StoreComment>[], current: number) {
  return last.nextPage && last.nextPage > current ? last.nextPage : undefined;
}

type CommentProps = {
  item: StoreComment;
  productId: string;
  expanded: boolean;
  onExpand: (id: string) => void;
};

// A preview already contains the first reply page.
function MoreReplies({ item, productId, expanded, onExpand }: CommentProps) {
  const { active, isCurrent, gateway, queryKey } = useStore();
  const preview = item.replyPreview;
  const replies = useInfiniteQuery({
    queryKey: [...queryKey, 'replies', productId, item.id, preview?.nextPage ?? 1],
    enabled: active && expanded,
    initialPageParam: preview?.nextPage ?? 1,
    queryFn: ({ pageParam, signal }) => gateway.replies(item.id, pageParam, signal),
    getNextPageParam: nextPage,
    staleTime: Infinity,
    retry: false
  });
  const rows = useMemo(
    () => uniqueComments(expanded ? (replies.data?.pages ?? []) : [], preview),
    [expanded, replies.data, preview]
  );
  return (
    <>
      {rows.map((row) => (
        <Comment key={row.id} item={row} />
      ))}
      {!expanded || !replies.data || replies.hasNextPage || replies.isError ? (
        <AppButton
          label={replies.isError ? '重新加载回复' : '查看其余回复'}
          loading={replies.isFetching}
          disabled={!active || replies.isFetching}
          variant="ghost"
          compact
          onPress={() => {
            if (!active || !isCurrent() || replies.isFetching) return;
            if (!expanded) onExpand(item.id);
            else if (replies.isRefetchError) void replies.refetch({ cancelRefetch: false });
            else void replies.fetchNextPage({ cancelRefetch: false });
          }}
        />
      ) : null}
    </>
  );
}

const CommentRow = memo(function CommentRow(props: CommentProps) {
  const { item } = props;
  const { styles } = useReaderThemeStyles(createProductStyles);
  const preview = item.replyPreview?.items ?? [];
  const more = !!item.replyPreview?.nextPage || (item.replyCount ?? 0) > preview.length;
  return (
    <View style={styles.inset}>
      <View style={styles.rule}>
        <Comment item={item} />
        {more || preview.length > 0 ? (
          <View style={styles.content}>
            <View style={styles.reply}>
              {more ? <MoreReplies {...props} /> : preview.map((row) => <Comment key={row.id} item={row} />)}
            </View>
          </View>
        ) : null}
      </View>
    </View>
  );
});

type Props = {
  productId: string;
  header: ReactElement;
  refreshing: boolean;
  onRefresh: () => void;
  enabled: boolean;
};

export function ProductComments({ enabled, ...props }: Props) {
  if (enabled) return <CommentList key={props.productId} {...props} />;
  return (
    <FlatList
      testID="store-product-details"
      data={[]}
      refreshing={props.refreshing}
      onRefresh={props.onRefresh}
      ListHeaderComponent={props.header}
    />
  );
}

function CommentList({ productId, header, refreshing, onRefresh }: Omit<Props, 'enabled'>) {
  const { styles } = useReaderThemeStyles(createProductStyles);
  const { queryKey, active, isCurrent, gateway } = useStore();
  const client = useQueryClient();
  const options = {
    queryKey: [...queryKey, 'comments', productId],
    queryFn: ({ pageParam, signal }: QueryFunctionContext<readonly string[], number>) =>
      gateway.comments(productId, pageParam, signal),
    initialPageParam: 1,
    getNextPageParam: nextPage,
    retry: false
  };
  const comments = useInfiniteQuery({ ...options, enabled: active });
  // Keep the user's expansion across FlatList unmounting offscreen rows.
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const expand = useCallback((id: string) => setExpanded((previous) => new Set(previous).add(id)), []);
  const renderComment = useCallback(
    ({ item }: { item: StoreComment }) => (
      <CommentRow item={item} productId={productId} expanded={expanded.has(item.id)} onExpand={expand} />
    ),
    [productId, expanded, expand]
  );
  function refreshComments() {
    if (active && isCurrent() && !comments.isFetching) {
      void client.infiniteQuery({ ...options, pages: 1, staleTime: 0 }).catch(() => {});
      void client.invalidateQueries({ queryKey: [...queryKey, 'replies', productId] });
    }
  }
  const first = comments.data?.pages[0];
  const rows = useMemo(() => uniqueComments(comments.data?.pages ?? []), [comments.data]);
  const showComments = first?.commentEnabled !== false || rows.length > 0;
  function loadMore() {
    if (!active || !isCurrent() || comments.isFetching || refreshing) return;
    if (comments.isError && !comments.isFetchNextPageError) refreshComments();
    else void comments.fetchNextPage({ cancelRefetch: false });
  }

  return (
    <FlatList
      testID="store-product-details"
      data={rows}
      renderItem={renderComment}
      keyExtractor={(item) => item.id}
      refreshing={refreshing || comments.isRefetching}
      onRefresh={() => {
        onRefresh();
        refreshComments();
      }}
      initialNumToRender={4}
      windowSize={7}
      ListHeaderComponent={
        <>
          {header}
          <View style={styles.inset}>
            <View style={styles.comment}>
              {showComments ? (
                <View style={styles.line}>
                  <Text accessibilityRole="header" style={styles.heading}>
                    商品评价{first?.total ? <Text style={styles.caption}> {first.total} 条</Text> : null}
                  </Text>
                  {first?.averageRating !== undefined && first.ratedCount ? (
                    <Text style={styles.rating}>{first.averageRating.toFixed(1)} 分</Text>
                  ) : null}
                </View>
              ) : null}
              {comments.isPending ? <LoadingState compact text="加载评价" /> : null}
              {first && !rows.length && !comments.isError ? (
                <Text style={styles.caption}>
                  {first.commentEnabled ? '暂无评价' : first.disabledReason || '该商品暂未开启评价'}
                </Text>
              ) : null}
            </View>
          </View>
        </>
      }
      ListFooterComponent={
        <View style={styles.inset}>
          {comments.isError || comments.hasNextPage ? (
            <AppButton
              label={comments.isError ? '重新加载评价' : '查看更多评价'}
              variant="ghost"
              loading={comments.isFetching}
              disabled={!active || comments.isFetching || refreshing}
              onPress={loadMore}
            />
          ) : null}
          <View style={styles.bottom} />
        </View>
      }
    />
  );
}
