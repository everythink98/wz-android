import DOMPurify from 'dompurify';
import MarkdownIt from 'markdown-it';
import { useLayoutEffect, useRef } from 'react';
import { yaohuoMediaUrl, yaohuoUbbAtoms } from '@/domain/forum/yaohuoUbbDocument';
import { yaohuoAtomView, type EmojiLookup } from './yaohuoUbbEditors';

const inline = new Map([
  ['b', 'strong'],
  ['i', 'em'],
  ['u', 'u'],
  ['strike', 's'],
  ['url', 'a'],
  ['forecolor', 'span']
]);

let markdown: InstanceType<typeof MarkdownIt> | undefined;

function renderMarkdown(text: string, lookup: EmojiLookup) {
  markdown ??= new MarkdownIt({ html: false, breaks: true });
  const fragment = DOMPurify.sanitize(markdown.render(text), {
    RETURN_DOM_FRAGMENT: true,
    ALLOWED_TAGS: [
      'p',
      'br',
      'strong',
      'em',
      's',
      'code',
      'pre',
      'blockquote',
      'a',
      'img',
      'h1',
      'h2',
      'h3',
      'h4',
      'h5',
      'h6',
      'ul',
      'ol',
      'li',
      'hr',
      'table',
      'thead',
      'tbody',
      'tr',
      'th',
      'td'
    ],
    ALLOWED_ATTR: ['alt', 'src'],
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false
  });
  for (const img of fragment.querySelectorAll('img')) {
    const src = yaohuoMediaUrl(img.getAttribute('src') || '', true);
    img.replaceWith(src ? yaohuoAtomView({ kind: 'image', src }, lookup) : img.alt);
  }
  const block = document.createElement('div');
  block.className = 'yaohuo-markdown';
  block.append(fragment);
  return block;
}

// Render from the active document only. Preview nodes never enter the editable document or its undo stack.
function renderUbb(raw: string, lookup: EmojiLookup) {
  const root = document.createElement('div');
  const atoms = new Map(yaohuoUbbAtoms(raw).map((atom) => [atom.from, atom]));
  const tags =
    /\[(\/?)(b|i|u|strike|url|forecolor|img|movie|audio|wymusic|qqmusic|text|code|md|hr|center|left|br)(?:=([^\]\r\n]*))?\]/gi;
  const stack: { name: string; parent: HTMLElement; marker: string }[] = [];
  let parent: HTMLElement = root;
  let cursor = 0;
  for (let token = tags.exec(raw); token; token = tags.exec(raw)) {
    if (token.index > cursor) parent.append(raw.slice(cursor, token.index));
    const [marker, closing, tag, value] = token;
    const name = tag.toLowerCase();
    const atom = atoms.get(token.index);
    const element = inline.get(name);
    if (atom) {
      parent.append(yaohuoAtomView(atom, lookup));
      tags.lastIndex = atom.from + atom.raw.length;
    } else if (closing) {
      const open = stack.at(-1);
      if (open?.name === name && value === undefined) {
        stack.pop();
        parent = open.parent;
      } else parent.append(marker);
    } else if (element) {
      const valid =
        name === 'url'
          ? value && yaohuoMediaUrl(value, true)
          : name === 'forecolor'
            ? value && /^(?:#[\da-f]{3,8}|[a-z]{3,20})$/i.test(value)
            : value === undefined;
      if (valid && stack.length < 32) {
        const child = document.createElement(element);
        if (name === 'forecolor') child.style.color = value!;
        parent.append(child);
        stack.push({ name, parent, marker });
        parent = child;
      } else parent.append(marker);
    } else if (name === 'hr' || name === 'br') parent.append(document.createElement(name));
    else if (!stack.length && (name === 'center' || name === 'left')) {
      const section = document.createElement('div');
      section.style.textAlign = name;
      root.append(section);
      parent = section;
    } else if (
      name === 'code' ||
      name === 'md' ||
      name === 'text' ||
      name === 'audio' ||
      name === 'wymusic' ||
      name === 'qqmusic'
    ) {
      const end = new RegExp('\\[/' + name + '\\]', 'ig');
      end.lastIndex = tags.lastIndex;
      const close = end.exec(raw);
      if (!close) {
        parent.append(raw.slice(token.index));
        cursor = raw.length;
        break;
      }
      const text = raw.slice(tags.lastIndex, close.index);
      if (name === 'code') {
        const pre = document.createElement('pre');
        const code = document.createElement('code');
        code.textContent = text.replace(/^(?:\r\n?|\n)|(?:\r\n?|\n)$/g, '');
        pre.append(code);
        parent.append(pre);
      } else if (name === 'md') parent.append(renderMarkdown(text, lookup));
      else if (name === 'text')
        parent.append(text.replace(/[！-～]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0)));
      else {
        const label = document.createElement('span');
        label.className = 'yaohuo-audio';
        label.textContent = (name === 'audio' ? '音频' : name === 'wymusic' ? '网易云音乐' : 'QQ 音乐') + ' · ' + text;
        parent.append(label);
      }
      tags.lastIndex = end.lastIndex;
    } else parent.append(marker);
    cursor = tags.lastIndex;
  }
  if (cursor < raw.length) parent.append(raw.slice(cursor));
  for (const open of stack.reverse()) {
    parent.before(open.marker);
    while (parent.firstChild) parent.before(parent.firstChild);
    parent.remove();
    parent = open.parent;
  }
  return root;
}

export function YaohuoTopicPreview({ read, lookup }: { read: () => string; lookup: EmojiLookup }) {
  const host = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    // DOM text nodes render LF as a line break but ignore a standalone CR.
    const raw = read().replace(/\r\n?/g, '\n');
    try {
      host.current?.replaceChildren(raw.trim() ? renderUbb(raw, lookup) : '暂无正文');
    } catch {
      host.current?.replaceChildren('预览无法解析，以下为原文\n', raw);
    }
  }, [read, lookup]);
  return (
    <div className="editor-pane active" role="region" aria-label="帖子正文预览">
      <div className="composer-document yaohuo-preview" ref={host} />
    </div>
  );
}
