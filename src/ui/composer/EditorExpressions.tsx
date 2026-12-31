import { useEffect, useMemo, useState } from 'react';
import type { ComposerInitPayload as RuntimeConfig, ComposerToolbarState } from './structuredComposerBridge';
import { NODESEEK_STICKER_CATEGORIES } from '@/domain/forum/nodeSeekStickers';
import { BuilderPanel, EditorIcon, ExpressionButton } from './markdownComposerPanels';
import { EditorButton, EditorInput } from './tiptapUi';
import type { EditorPanes } from './editorRuntimePanes';

type Props = {
  config: RuntimeConfig | null;
  builder: ComposerToolbarState['builder'];
  opened: boolean;
  closeBuilder: () => void;
  panes: Pick<EditorPanes, 'draft'>;
};

// Search text and category survive a new draft. Retained image nodes belong only to this document.
export function EditorExpressions({ config, builder, opened, closeBuilder, panes }: Props) {
  const [pageVisible, setPageVisible] = useState(() => document.visibilityState !== 'hidden');
  useEffect(() => {
    const updateVisibility = () => setPageVisible(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', updateVisibility);
    return () => document.removeEventListener('visibilitychange', updateVisibility);
  }, []);
  const [stickerCategory, setStickerCategory] = useState(NODESEEK_STICKER_CATEGORIES[0]!.label);
  const [emojiQuery, setEmojiQuery] = useState('');
  const insertExpression = (raw: string) => {
    const pane = panes.draft.input();
    if (pane?.mode === 'source') pane.source.dispatch(pane.source.state.replaceSelection(raw));
    else pane?.editor.chain().insertContent({ type: 'forumExpression', attrs: { raw } }).run();
  };
  if (!opened) return null;
  if (config?.site === 'linuxdo')
    return (
      <EmojiPanel
        key={config.documentEpoch}
        config={config}
        builder={builder}
        closeBuilder={closeBuilder}
        pageVisible={pageVisible}
        emojiQuery={emojiQuery}
        setEmojiQuery={setEmojiQuery}
        insertExpression={insertExpression}
      />
    );
  if (config?.site !== 'nodeseek') return null;
  return (
    <div data-expression-cache="stickers" hidden={builder !== 'stickers'}>
      <BuilderPanel
        title="NodeSeek 贴纸"
        onClose={closeBuilder}
        navigation={
          <div className="category-rail">
            {NODESEEK_STICKER_CATEGORIES.map((category) => (
              <EditorButton
                active={category.label === stickerCategory}
                type="button"
                key={category.label}
                onClick={(event) => {
                  if (category.label === stickerCategory) return;
                  setStickerCategory(category.label);
                  const body = event.currentTarget
                    .closest('.builder-panel')
                    ?.querySelector<HTMLElement>('.builder-body');
                  if (body) body.scrollTop = 0;
                }}
              >
                {category.label}
              </EditorButton>
            ))}
          </div>
        }
      >
        {NODESEEK_STICKER_CATEGORIES.map((category) => (
          <div className="expression-grid" hidden={category.label !== stickerCategory} key={category.label}>
            {category.items.map((item) => (
              <ExpressionButton
                label={item.label}
                src={item.imageUrl}
                visible={pageVisible && builder === 'stickers' && category.label === stickerCategory}
                key={item.code}
                onInsert={() => insertExpression(item.code)}
              />
            ))}
          </div>
        ))}
      </BuilderPanel>
    </div>
  );
}

function EmojiPanel({
  config,
  builder,
  closeBuilder,
  pageVisible,
  emojiQuery,
  setEmojiQuery,
  insertExpression
}: {
  config: RuntimeConfig;
  builder: Props['builder'];
  closeBuilder: () => void;
  pageVisible: boolean;
  emojiQuery: string;
  setEmojiQuery: (text: string) => void;
  insertExpression: (raw: string) => void;
}) {
  const [emojiLimit, setEmojiLimit] = useState(120);
  const filteredEmoji = useMemo(() => {
    const query = emojiQuery.trim().toLowerCase();
    const catalog = config.discourseEmoji;
    return catalog.filter((item) => !query || item.name.toLowerCase().includes(query));
  }, [config.discourseEmoji, emojiQuery]);
  const visibleEmoji = filteredEmoji.slice(0, emojiLimit);
  const loadMoreEmoji = () => setEmojiLimit((limit) => Math.min(limit + 120, filteredEmoji.length));
  return (
    <div
      data-expression-cache="emoji"
      hidden={builder !== 'emoji'}
      onScrollCapture={(event) => {
        const target = event.target as HTMLElement;
        if (
          target.classList.contains('builder-body') &&
          target.scrollHeight - target.scrollTop - target.clientHeight <= 96 &&
          visibleEmoji.length < filteredEmoji.length
        ) {
          loadMoreEmoji();
        }
      }}
    >
      <BuilderPanel
        title="LinuxDo Emoji"
        onClose={closeBuilder}
        navigation={
          <div className="expression-search">
            <EditorIcon name="search" />
            <EditorInput
              aria-label="搜索 Emoji"
              autoComplete="off"
              placeholder="搜索表情"
              type="search"
              value={emojiQuery}
              onChange={(event) => setEmojiQuery(event.target.value)}
            />
          </div>
        }
      >
        <div className="expression-grid emoji-grid">
          {visibleEmoji.map((item) => (
            <ExpressionButton
              label={item.name.replace(/_/g, ' ')}
              src={item.url}
              visible={pageVisible && builder === 'emoji'}
              key={`${item.name}:${item.url}`}
              onInsert={() => insertExpression(`:${item.name}:`)}
            />
          ))}
        </div>
        {!visibleEmoji.length ? (
          <p className="hint">{config.discourseEmoji.length ? '没有匹配的 Emoji' : '正在读取表情目录…'}</p>
        ) : null}
        {visibleEmoji.length < filteredEmoji.length ? (
          <EditorButton
            aria-label="加载更多 Emoji"
            className="expression-load-more"
            type="button"
            onClick={loadMoreEmoji}
          >
            加载更多
          </EditorButton>
        ) : null}
      </BuilderPanel>
    </div>
  );
}
