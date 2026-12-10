import { useEffect, useReducer, useState, type FormEvent } from 'react';
import {
  YAOHUO_EMOJI_CATEGORIES,
  yaohuoMediaUrl,
  type YaohuoEmoji,
  type YaohuoMention
} from '@/domain/forum/yaohuoUbbDocument';
import { YAOHUO_FACE_ITEMS, yaohuoFaceImageUrl } from './expressionCatalogs';
import { EditorButton, EditorInput } from './tiptapUi';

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
  return (
    <>
      <div className="expression-grid emoji-grid yaohuo-face-grid">
        {YAOHUO_FACE_ITEMS.filter((item) => !topic || item.value).map(({ label, value }) => (
          <EmojiButton
            key={value}
            emoji={{ label, urls: value ? [yaohuoFaceImageUrl(value)] : [] }}
            active={!topic && face === value}
            onSelect={(url) => {
              setError('');
              if (topic) {
                if (url) insert('[img]' + url + '[/img]');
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
        {[...YAOHUO_EMOJI_CATEGORIES, { id: 'recent', label: '最近' }].map(({ id, label }) => (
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
              insert('[img]' + url + '[/img]');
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
  insert: (mention: YaohuoMention) => boolean;
  getRaw: () => ReadonlySet<string>;
}) {
  const [query, setQuery] = useState('');
  const { items: results, feedback } = usePanelItems<YaohuoMention>(
    request,
    'load-yaohuo-mentions',
    query.trim(),
    query.trim() ? '未找到用户' : '暂无好友',
    query.trim() ? 250 : 0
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
      <div className="yaohuo-panel-actions" aria-label={query.trim() ? '搜索结果' : '好友列表'}>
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
  const tag = kind === 'video' ? 'movie' : 'img';
  const [link, setLink] = useState(false);
  const [address, setAddress] = useState('');
  const [cover, setCover] = useState('');
  const [error, setError] = useState('');
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const src = yaohuoMediaUrl(address.trim(), kind === 'image');
    const poster = cover.trim() ? yaohuoMediaUrl(cover.trim()) : '';
    if (!src || poster === null) {
      setError('请输入有效的媒体地址');
      return;
    }
    insert('[' + tag + ']' + src + (poster ? '|' + poster : '') + '[/' + tag + ']');
  };
  return link ? (
    <form
      className="builder-fields yaohuo-link-fields"
      data-video={kind === 'video' || undefined}
      onInput={() => setError('')}
      onSubmit={submit}
    >
      <EditorInput
        autoComplete="off"
        aria-label={kind === 'video' ? '视频地址' : '图片地址'}
        placeholder="https://"
        value={address}
        onChange={(event) => setAddress(event.target.value)}
      />
      {kind === 'video' ? (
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
        {kind === 'video' ? '上传视频（50 MiB 以内）' : '上传图片'}
      </EditorButton>
      <EditorButton type="button" onClick={() => setLink(true)}>
        {kind === 'video' ? '填写视频链接' : '填写图片链接'}
      </EditorButton>
    </div>
  );
}

const textTools = [
  ['b', '粗体'],
  ['i', '斜体'],
  ['u', '下划线'],
  ['text', '文本']
] as const;
const topicTools = [
  ['strike', '删除线'],
  ['code', '代码'],
  ['md', 'Markdown'],
  ['hr', '分隔线'],
  ['center', '居中'],
  ['left', '居左']
] as const;

export function YaohuoToolsPanel({
  topic,
  transform,
  undo,
  redo
}: {
  topic: boolean;
  transform: (change: string | ((selected: string) => string), emptyPrefix?: string) => void;
  undo: () => void;
  redo: () => void;
}) {
  const [field, setField] = useState<'url' | 'audio' | 'wymusic'>();
  const [address, setAddress] = useState('');
  const [error, setError] = useState('');
  const tools = topic ? [...textTools, ...topicTools] : textTools;
  const fieldLabel = field === 'wymusic' ? '歌曲 ID 或链接' : field === 'url' ? '链接地址' : '音频地址';
  const selectField = (next: typeof field) => {
    if (next === field) return;
    setField(next);
    setAddress('');
    setError('');
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!field) return;
    const value = address.trim();
    const input = field === 'wymusic' && /^\d+$/.test(value) ? value : yaohuoMediaUrl(value);
    if (!input) {
      setError('请输入有效的' + fieldLabel);
      return;
    }
    if (field === 'url') {
      transform((text) => '[url=' + input + ']' + (text || input) + '[/url]');
    } else {
      transform('[' + field + ']' + input + '[/' + field + ']');
    }
  };
  return (
    <>
      <div className="yaohuo-panel-actions">
        {tools.map(([tag, label]) => (
          <EditorButton
            key={tag}
            type="button"
            onClick={() => {
              const gap = tag === 'code' || tag === 'md' ? '\n' : '';
              const prefix = '[' + tag + ']' + gap;
              const suffix = tag === 'hr' || tag === 'center' || tag === 'left' ? '' : gap + '[/' + tag + ']';
              transform((selected) => prefix + selected + suffix, prefix);
            }}
          >
            {label}
          </EditorButton>
        ))}
        <EditorButton type="button" onClick={() => selectField('url')}>
          链接
        </EditorButton>
        <EditorButton type="button" onClick={() => selectField('audio')}>
          音频
        </EditorButton>
        {topic ? (
          <EditorButton type="button" onClick={() => selectField('wymusic')}>
            网易云音乐
          </EditorButton>
        ) : null}
        <EditorButton type="button" onClick={undo}>
          撤销
        </EditorButton>
        <EditorButton type="button" onClick={redo}>
          重做
        </EditorButton>
      </div>
      {field ? (
        <form className="builder-fields yaohuo-link-fields" onInput={() => setError('')} onSubmit={submit}>
          <EditorInput
            aria-label={fieldLabel}
            placeholder={fieldLabel}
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
