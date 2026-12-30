import { useEffect, useMemo, useReducer, useState, type FormEvent } from 'react';
import {
  YAOHUO_EMOJI_CATEGORIES,
  yaohuoMediaUrl,
  type YaohuoEmoji,
  type YaohuoMention
} from '@/domain/forum/yaohuoUbbDocument';
import { YAOHUO_FACE_ITEMS, yaohuoFaceImageUrl } from './expressionCatalogs';
import { EditorButton, EditorInput } from './tiptapUi';

const emojiCategories = [...YAOHUO_EMOJI_CATEGORIES, { id: 'recent', label: '最近' }];

function mediaMarkup(tag: 'img' | 'movie' | 'audio' | 'wymusic', value: string) {
  return `[${tag}]${value}[/${tag}]`;
}

export type YaohuoPanelRequest = (
  action: 'load-yaohuo-emoji' | 'remember-yaohuo-emoji' | 'load-yaohuo-mentions' | 'select-yaohuo-face',
  data: unknown
) => Promise<unknown>;

function usePanelItems<T>(
  request: YaohuoPanelRequest,
  action: 'load-yaohuo-emoji' | 'load-yaohuo-mentions',
  value: string,
  empty: string,
  delay = 0
) {
  const [result, setResult] = useState<T[] | Error | null>(null);
  const [attempt, retry] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    let current = true;
    setResult(null);
    const load = () =>
      void request(action, value).then(
        (items) => {
          if (current) setResult(Array.isArray(items) ? items : []);
        },
        (cause: unknown) => {
          if (current) setResult(cause instanceof Error ? cause : new Error('读取失败'));
        }
      );
    const timer = delay ? window.setTimeout(load, delay) : undefined;
    if (!delay) load();
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [request, action, value, delay, attempt]);
  const status = result === null ? '正在读取…' : Array.isArray(result) && !result.length ? empty : '';
  return {
    items: Array.isArray(result) ? result : [],
    feedback:
      result instanceof Error ? (
        <div className="inline-retry" role="alert">
          {result.message}
          <EditorButton type="button" onClick={retry}>
            重试
          </EditorButton>
        </div>
      ) : status ? (
        <p className="hint" role="status">
          {status}
        </p>
      ) : null
  };
}

function EmojiButton({
  emoji,
  onSelect,
  active
}: {
  emoji: YaohuoEmoji;
  onSelect: (url: string) => void;
  active?: boolean;
}) {
  const [index, setIndex] = useState(0);
  const src = emoji.urls[index];
  return (
    <EditorButton
      type="button"
      aria-label={emoji.label}
      active={active}
      className="expression-button"
      onClick={() => onSelect(src || emoji.urls[0] || '')}
    >
      {src ? (
        <img
          loading="lazy"
          src={src}
          alt={emoji.label}
          referrerPolicy="no-referrer"
          onError={() => setIndex(index + 1)}
        />
      ) : (
        emoji.label
      )}
    </EditorButton>
  );
}

export function YaohuoFacePanel({
  insert,
  request,
  topic,
  face = ''
}: {
  insert: (value: string) => void;
  request: YaohuoPanelRequest;
  topic: boolean;
  face?: string;
}) {
  const [error, setError] = useState('');
  const faces = useMemo(
    () =>
      YAOHUO_FACE_ITEMS.filter((item) => !topic || item.value).map(({ label, value }) => ({
        value,
        emoji: { label, urls: value ? [yaohuoFaceImageUrl(value)] : [] }
      })),
    [topic]
  );
  return (
    <>
      <div className="expression-grid emoji-grid yaohuo-face-grid">
        {faces.map(({ value, emoji }) => (
          <EmojiButton
            key={value}
            emoji={emoji}
            active={!topic && face === value}
            onSelect={(url) => {
              setError('');
              if (topic) {
                if (url) insert(mediaMarkup('img', url));
              } else {
                void request('select-yaohuo-face', value).catch(() => setError('经典表情设置失败'));
              }
            }}
          />
        ))}
      </div>
      {error ? (
        <p className="hint" role="status">
          {error}
        </p>
      ) : null}
    </>
  );
}

export function YaohuoEmojiPanel({
  floating,
  insert,
  request
}: {
  floating: boolean;
  insert: (value: string) => void;
  request: YaohuoPanelRequest;
}) {
  const [category, setCategory] = useState<string>(YAOHUO_EMOJI_CATEGORIES[0].id);
  const { items, feedback } = usePanelItems<YaohuoEmoji>(request, 'load-yaohuo-emoji', category, '暂无表情');

  return (
    <>
      <div className={floating ? 'category-rail' : 'yaohuo-panel-actions'} aria-label="表情分类">
        {emojiCategories.map(({ id, label }) => (
          <EditorButton key={id} type="button" active={id === category} onClick={() => setCategory(id)}>
            {label}
          </EditorButton>
        ))}
      </div>
      <div className="expression-grid emoji-grid">
        {items.map((emoji) => (
          <EmojiButton
            key={emoji.urls[0]}
            emoji={emoji}
            onSelect={(url) => {
              if (!url) return;
              void request('remember-yaohuo-emoji', { ...emoji, urls: [url, ...emoji.urls] }).catch(() => undefined);
              insert(mediaMarkup('img', url));
            }}
          />
        ))}
      </div>
      {feedback}
    </>
  );
}

export function YaohuoMentionPanel({
  request,
  insert,
  getRaw
}: {
  request: YaohuoPanelRequest;
  insert: (mention: YaohuoMention) => void;
  getRaw: () => ReadonlySet<string>;
}) {
  const [query, setQuery] = useState('');
  const term = query.trim();
  const { items: results, feedback } = usePanelItems<YaohuoMention>(
    request,
    'load-yaohuo-mentions',
    term,
    term ? '未找到用户' : '暂无好友',
    term ? 250 : 0
  );
  const selected = getRaw();
  return (
    <>
      <EditorInput
        autoComplete="off"
        aria-label="搜索用户"
        placeholder="输入昵称或用户 ID"
        maxLength={20}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
      />
      {selected.size >= 4 ? <p className="hint">已提及 {selected.size} 人，最多 5 人</p> : null}
      {feedback}
      <div className="yaohuo-panel-actions" aria-label={term ? '搜索结果' : '好友列表'}>
        {results.map((user) => (
          <EditorButton
            key={user.id}
            type="button"
            disabled={selected.size >= 5 && !selected.has(user.id)}
            onClick={() => insert(user)}
          >
            {user.nick} <small>{user.id}</small>
          </EditorButton>
        ))}
      </div>
    </>
  );
}

export function YaohuoMediaPanel({
  kind,
  upload,
  insert
}: {
  kind: 'image' | 'video';
  upload: () => void;
  insert: (value: string) => void;
}) {
  const video = kind === 'video';
  const [link, setLink] = useState(false);
  const [address, setAddress] = useState('');
  const [cover, setCover] = useState('');
  const [error, setError] = useState('');
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const src = yaohuoMediaUrl(address.trim(), !video);
    const coverAddress = cover.trim();
    const poster = coverAddress ? yaohuoMediaUrl(coverAddress) : '';
    if (!src || poster === null) {
      setError('请输入有效的媒体地址');
      return;
    }
    insert(mediaMarkup(video ? 'movie' : 'img', poster ? `${src}|${poster}` : src));
  };
  return link ? (
    <form
      className="builder-fields yaohuo-link-fields"
      data-video={video || undefined}
      onInput={() => setError('')}
      onSubmit={submit}
    >
      <EditorInput
        autoComplete="off"
        aria-label={video ? '视频地址' : '图片地址'}
        placeholder="https://"
        value={address}
        onChange={(event) => setAddress(event.target.value)}
      />
      {video ? (
        <EditorInput
          aria-label="封面地址"
          placeholder="封面地址（可选）"
          autoComplete="off"
          value={cover}
          onChange={(event) => setCover(event.target.value)}
        />
      ) : null}
      {error ? <p role="alert">{error}</p> : null}
      <EditorButton type="submit">插入链接</EditorButton>
    </form>
  ) : (
    <div className="yaohuo-panel-actions">
      <EditorButton type="button" onClick={upload}>
        {video ? '上传视频（50 MiB 以内）' : '上传图片'}
      </EditorButton>
      <EditorButton type="button" onClick={() => setLink(true)}>
        {video ? '填写视频链接' : '填写图片链接'}
      </EditorButton>
    </div>
  );
}

// The prefix also determines the caret position for an empty selection.
const textTools = [
  ['粗体', '[b]', '[/b]'],
  ['斜体', '[i]', '[/i]'],
  ['下划线', '[u]', '[/u]'],
  ['文本', '[text]', '[/text]']
] as const;
const topicTools = [
  ...textTools,
  ['删除线', '[strike]', '[/strike]'],
  ['代码', '[code]\n', '\n[/code]'],
  ['Markdown', '[md]\n', '\n[/md]'],
  ['分隔线', '[hr]', ''],
  ['居中', '[center]', ''],
  ['居左', '[left]', '']
] as const;
const linkFields = [
  { tag: 'url', button: '链接', label: '链接地址' },
  { tag: 'audio', button: '音频', label: '音频地址' }
] as const;
const topicFields = [...linkFields, { tag: 'wymusic', button: '网易云音乐', label: '歌曲 ID 或链接' }] as const;
type LinkField = (typeof topicFields)[number];

export function YaohuoToolsPanel({
  topic,
  transform,
  undo,
  redo
}: {
  topic: boolean;
  transform: (change: string | ((selected: string) => string), emptyPrefix?: string) => void;
  undo?: () => void;
  redo?: () => void;
}) {
  const [field, setField] = useState<LinkField>();
  const [address, setAddress] = useState('');
  const [error, setError] = useState('');
  const tools = topic ? topicTools : textTools;
  const fields = topic ? topicFields : linkFields;
  const selectField = (next: LinkField) => {
    if (next.tag === field?.tag) return;
    setField(next);
    setAddress('');
    setError('');
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!field) return;
    const value = address.trim();
    const input = field.tag === 'wymusic' && /^\d+$/.test(value) ? value : yaohuoMediaUrl(value);
    if (!input) {
      setError('请输入有效的' + field.label);
      return;
    }
    if (field.tag === 'url') {
      transform((text) => '[url=' + input + ']' + (text || input) + '[/url]');
    } else {
      transform(mediaMarkup(field.tag, input));
    }
  };
  return (
    <>
      <div className="yaohuo-panel-actions">
        {tools.map(([label, prefix, suffix]) => (
          <EditorButton
            key={prefix}
            type="button"
            onClick={() => transform((selected) => prefix + selected + suffix, prefix)}
          >
            {label}
          </EditorButton>
        ))}
        {fields.map((item) => (
          <EditorButton key={item.tag} type="button" onClick={() => selectField(item)}>
            {item.button}
          </EditorButton>
        ))}
        <EditorButton type="button" disabled={!undo} onClick={undo}>
          撤销
        </EditorButton>
        <EditorButton type="button" disabled={!redo} onClick={redo}>
          重做
        </EditorButton>
      </div>
      {field ? (
        <form className="builder-fields yaohuo-link-fields" onInput={() => setError('')} onSubmit={submit}>
          <EditorInput
            aria-label={field.label}
            placeholder={field.label}
            autoComplete="off"
            value={address}
            onChange={(event) => setAddress(event.target.value)}
          />
          {error ? <p role="alert">{error}</p> : null}
          <EditorButton type="submit">插入</EditorButton>
        </form>
      ) : null}
    </>
  );
}
