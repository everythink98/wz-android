import { Extension, Node as TiptapNode, type Editor, type JSONContent } from '@tiptap/core';
import { UndoRedo } from '@tiptap/extensions';
import { isHistoryTransaction } from '@tiptap/pm/history';
import { Fragment, Slice, type Node } from '@tiptap/pm/model';
import { Plugin, PluginKey, TextSelection } from '@tiptap/pm/state';
import { Mapping } from '@tiptap/pm/transform';
import { EditorState, MapMode, StateEffect, StateField, Transaction, type Text } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { invertedEffects } from '@codemirror/commands';
import {
  isYaohuoExpressionImage,
  joinYaohuoLines,
  splitYaohuoLines,
  yaohuoUbbAtoms,
  type YaohuoLineBreak,
  type YaohuoUbbAtom
} from '@/domain/forum/yaohuoUbbDocument';

const atomNames = { image: 'yaohuoImage', video: 'yaohuoVideo', mention: 'yaohuoMention' } as const;
const atomNodeNames = new Set<string>(Object.values(atomNames));

export function yaohuoUbbContent(raw: string): JSONContent {
  const { lines, breaks } = splitYaohuoLines(raw);
  const atoms = yaohuoUbbAtoms(raw);
  let next = 0;
  let offset = 0;
  const content = lines.map((line, index) => {
    const parts: JSONContent[] = [];
    let from = 0;
    const end = offset + line.length;
    while (next < atoms.length && atoms[next]!.from < end) {
      const atom = atoms[next++]!;
      const at = atom.from - offset;
      if (at > from) parts.push({ type: 'text', text: line.slice(from, at) });
      parts.push({ type: atomNames[atom.kind], attrs: { raw: atom.raw } });
      from = at + atom.raw.length;
    }
    if (from < line.length) parts.push({ type: 'text', text: line.slice(from) });
    const eol = breaks[index] ?? '';
    offset = end + eol.length;
    return { type: 'paragraph', attrs: { eol }, content: parts };
  });
  return { type: 'doc', content };
}

function ubbText(node: Node) {
  return node.text ?? String(node.attrs.raw ?? '');
}

export function serializeYaohuoRich(content: Fragment) {
  if (content.firstChild?.isInline) {
    let raw = '';
    content.forEach((node) => {
      raw += ubbText(node);
    });
    return raw;
  }
  const lines: string[] = [];
  const breaks: YaohuoLineBreak[] = [];
  content.forEach((line, _offset, index) => {
    let text = '';
    line.forEach((node) => {
      text += ubbText(node);
    });
    lines.push(text);
    if (index + 1 < content.childCount) breaks.push(line.attrs.eol || '\n');
  });
  return joinYaohuoLines(lines, breaks);
}

const richLineEndings = new PluginKey<null>('yaohuoLineEndings');
type InsertedLineEnd = { pos: number; eol: YaohuoLineBreak };

export function replaceYaohuoRich(editor: Editor, value: string) {
  editor
    .chain()
    .setMeta(richLineEndings, 'replace')
    .setMeta('addToHistory', false)
    .setContent(yaohuoUbbContent(value), { emitUpdate: false })
    .run();
}

export function insertYaohuoRich(
  editor: Editor,
  raw: string,
  range: { from: number; to: number } = editor.state.selection,
  caretAfter?: string
) {
  const { state, view } = editor;
  const { from, to } = range;
  const { content = [] } = yaohuoUbbContent(raw);
  const nodes = content.map((json) => state.schema.nodeFromJSON(json));
  const tr = state.tr.replaceRange(from, to, new Slice(Fragment.fromArray(nodes), 1, 1));
  const mappedFrom = tr.mapping.map(from, -1);
  const insertedEnd = tr.mapping.map(to, 1);
  const initialLine = tr.doc.resolve(mappedFrom).index(0);
  const endings: InsertedLineEnd[] = [];
  tr.doc.forEach((line, offset, index) => {
    const inserted = nodes[index - initialLine];
    if (inserted?.attrs.eol) endings.push({ pos: offset + line.nodeSize - 1, eol: inserted.attrs.eol });
  });
  tr.setMeta(richLineEndings, endings);
  if (tr.docChanged) {
    // A paragraph's two enclosing tokens are outside the open insertion slice.
    const caret =
      caretAfter === undefined
        ? insertedEnd
        : mappedFrom + state.schema.nodeFromJSON(yaohuoUbbContent(caretAfter)).content.size - 2;
    tr.setSelection(TextSelection.near(tr.doc.resolve(caret), -1));
    view.dispatch(tr.scrollIntoView());
  }
}

function previewImage(alt: string) {
  const image = document.createElement('img');
  image.alt = alt;
  image.setAttribute('referrerpolicy', 'no-referrer');
  image.draggable = false;
  return image;
}

type EmojiLookup = (src: string) => boolean | Promise<boolean>;
function renderYaohuoImage(dom: HTMLElement, src: string, lookup: EmojiLookup) {
  const status = document.createElement('span');
  status.className = 'yaohuo-preview-status';
  status.setAttribute('role', 'status');
  dom.append(status);
  if (!src.startsWith('https:')) {
    status.textContent = '无法预览此图片';
    return;
  }
  const image = previewImage('图片');
  image.hidden = true;
  status.textContent = '图片加载中…';
  image.addEventListener(
    'load',
    () => {
      image.hidden = false;
      status.hidden = true;
    },
    { once: true }
  );
  image.addEventListener(
    'error',
    () => {
      image.remove();
      if (dom.classList.contains('yaohuo-inline-expression')) dom.textContent = image.alt;
      else status.textContent = '图片加载失败';
    },
    { once: true }
  );
  dom.prepend(image);
  const showExpression = (matched: boolean) => {
    if (!matched) return;
    dom.classList.replace('yaohuo-image-card', 'yaohuo-inline-expression');
    image.alt = '表情';
    image.hidden = false;
    status.remove();
    if (!dom.contains(image)) dom.textContent = image.alt;
  };
  const match = isYaohuoExpressionImage(src) || lookup(src);
  if (typeof match === 'boolean') showExpression(match);
  else void match.then(showExpression);
  image.src = src;
}

function renderYaohuoVideo(dom: HTMLElement, src: string, poster?: string) {
  const address = new URL(src);
  const label = document.createElement('span');
  label.className = 'yaohuo-video-label';
  label.textContent = '视频';
  const details = document.createElement('small');
  details.textContent = [address.host, address.pathname.split('/').filter(Boolean).at(-1)].filter(Boolean).join(' · ');
  if (poster?.startsWith('https:')) {
    const image = previewImage('视频封面');
    image.addEventListener('error', () => image.remove(), { once: true });
    dom.append(image);
    image.src = poster;
  }
  dom.append(label, details);
}

function yaohuoAtomNode(kind: YaohuoUbbAtom['kind'], lookup: EmojiLookup) {
  return TiptapNode.create({
    name: atomNames[kind],
    group: 'inline',
    inline: true,
    atom: true,
    selectable: true,
    draggable: false,
    addAttributes: () => ({ raw: { default: '' } }),
    renderHTML: ({ node }) => ['span', { 'data-composer-node': 'yaohuo-' + kind }, ubbText(node)],
    addNodeView() {
      return ({ node }) => {
        const raw = ubbText(node);
        const dom = document.createElement('span');
        dom.dataset.composerNode = 'yaohuo-' + kind;
        dom.contentEditable = 'false';
        dom.className = 'yaohuo-' + kind + '-card';
        const atom = yaohuoUbbAtoms(raw)[0];
        if (!atom || atom.raw !== raw) dom.textContent = raw;
        else if (atom.kind === 'mention') dom.textContent = '@' + atom.nick;
        else if (atom.kind === 'image') renderYaohuoImage(dom, atom.src, lookup);
        else renderYaohuoVideo(dom, atom.src, atom.poster);
        return { dom };
      };
    },
    extendNodeSchema: (extension) => (extension.name === atomNames[kind] ? { leafText: ubbText } : {})
  });
}

export const yaohuoRichExtensions = (lookup: EmojiLookup) => [
  TiptapNode.create({ name: 'doc', topNode: true, content: 'paragraph+' }),
  TiptapNode.create({ name: 'text', group: 'inline' }),
  TiptapNode.create({
    name: 'paragraph',
    group: 'block',
    content: 'inline*',
    whitespace: 'pre',
    addAttributes: () => ({ eol: { default: '', rendered: false } }),
    parseHTML: () => [{ tag: 'p' }],
    renderHTML: () => ['p', 0]
  }),
  ...(['image', 'video', 'mention'] as const).map((kind) => yaohuoAtomNode(kind, lookup)),
  UndoRedo,
  Extension.create({
    name: 'yaohuoUbbEditing',
    addKeyboardShortcuts() {
      return { Enter: () => this.editor.commands.splitBlock(), 'Shift-Enter': () => this.editor.commands.splitBlock() };
    },
    addProseMirrorPlugins() {
      const editor = this.editor;
      return [
        new Plugin({
          props: {
            clipboardTextSerializer: (slice) => serializeYaohuoRich(slice.content),
            handlePaste: (_view, event) => {
              if (!event.clipboardData) return false;
              event.preventDefault();
              const text = event.clipboardData.getData('text/plain');
              if (text) insertYaohuoRich(editor, text);
              return true;
            }
          },
          appendTransaction(transactions, oldState, state) {
            if (
              !transactions.some((tr) => tr.docChanged) ||
              transactions.some((tr) => tr.getMeta(richLineEndings) === 'replace' || isHistoryTransaction(tr))
            )
              return null;
            const mapping = new Mapping();
            transactions.forEach((tr) => mapping.appendMapping(tr.mapping));
            const endings = new Map<number, YaohuoLineBreak>();
            oldState.doc.forEach((line, offset) => {
              if (!line.attrs.eol) return;
              const mapped = mapping.mapResult(offset + line.nodeSize - 1, 1);
              if (!mapped.deleted) endings.set(mapped.pos, line.attrs.eol);
            });
            let firstMap = 0;
            for (const transaction of transactions) {
              firstMap += transaction.mapping.maps.length;
              const inserted = transaction.getMeta(richLineEndings) as InsertedLineEnd[] | undefined;
              if (inserted) for (const { pos, eol } of inserted) endings.set(mapping.slice(firstMap).map(pos, 1), eol);
            }
            const tr = state.tr;
            state.doc.forEach((line, offset, index) => {
              const eol = index === state.doc.childCount - 1 ? '' : (endings.get(offset + line.nodeSize - 1) ?? '\n');
              if (line.attrs.eol !== eol) tr.setNodeAttribute(offset, 'eol', eol);
            });
            const raw = serializeYaohuoRich(tr.doc.content);
            const verified = new Map(yaohuoUbbAtoms(raw).map((atom) => [atom.from, atom.raw]));
            const { breaks } = splitYaohuoLines(raw);
            let rawOffset = 0;
            const protectedAtoms: { pos: number; raw: string }[] = [];
            tr.doc.forEach((line, offset, index) => {
              line.forEach((child, innerOffset) => {
                const text = ubbText(child);
                if (atomNodeNames.has(child.type.name) && verified.get(rawOffset) !== text)
                  protectedAtoms.push({ pos: offset + 1 + innerOffset, raw: text });
                rawOffset += text.length;
              });
              rawOffset += breaks[index]?.length ?? 0;
            });
            for (const { pos, raw } of protectedAtoms.reverse()) tr.replaceWith(pos, pos + 1, state.schema.text(raw));
            return tr.docChanged ? tr : null;
          }
        })
      ];
    }
  })
];

type SourceLineEnd = { pos: number; eol: YaohuoLineBreak };
function sourceLineEnds(doc: Text, breaks: readonly YaohuoLineBreak[]) {
  return breaks.map((eol, index): SourceLineEnd => ({ pos: doc.line(index + 1).to, eol }));
}

const restoreSourceEndings = StateEffect.define<readonly SourceLineEnd[]>({
  map(endings, changes) {
    return endings.flatMap(({ pos, eol }) => {
      const next = changes.mapPos(pos, 1, MapMode.TrackAfter);
      return next === null ? [] : [{ pos: next, eol }];
    });
  }
});

export const yaohuoLineBreaksField = StateField.define<readonly YaohuoLineBreak[]>({
  create: (state) => Array<YaohuoLineBreak>(state.doc.lines - 1).fill('\n'),
  update(breaks, tr) {
    const overrides = tr.effects.filter((effect) => effect.is(restoreSourceEndings));
    if (!tr.docChanged && !overrides.length) return breaks;
    const kept = new Map<number, YaohuoLineBreak>();
    for (const { pos, eol } of sourceLineEnds(tr.startState.doc, breaks)) {
      const next = tr.changes.mapPos(pos, 1, MapMode.TrackAfter);
      if (next !== null) kept.set(next, eol);
    }
    for (const effect of overrides) for (const { pos, eol } of effect.value) kept.set(pos, eol);
    return Array.from({ length: tr.newDoc.lines - 1 }, (_, index) => kept.get(tr.newDoc.line(index + 1).to) ?? '\n');
  }
});

export function serializeYaohuoSource(doc: Text, breaks: readonly YaohuoLineBreak[]) {
  return joinYaohuoLines(doc.toJSON(), breaks);
}

export function yaohuoSourceRange(state: EditorState, from: number, to: number) {
  const start = state.doc.lineAt(from).number - 1;
  const fragment = state.doc.slice(from, to);
  return serializeYaohuoSource(fragment, state.field(yaohuoLineBreaksField).slice(start, start + fragment.lines - 1));
}

export function yaohuoSourceChange(state: EditorState, from: number, to: number, raw: string) {
  const { breaks } = splitYaohuoLines(raw);
  const insert = state.toText(raw);
  return {
    changes: { from, to, insert },
    effects: restoreSourceEndings.of(sourceLineEnds(insert, breaks).map(({ pos, eol }) => ({ pos: from + pos, eol })))
  };
}

export function yaohuoSourceExtensions(raw: string) {
  return [
    yaohuoLineBreaksField.init(() => splitYaohuoLines(raw).breaks),
    invertedEffects.of((tr) => {
      const deleted = sourceLineEnds(tr.startState.doc, tr.startState.field(yaohuoLineBreaksField)).filter(
        ({ pos }) => tr.changes.mapPos(pos, 1, MapMode.TrackAfter) === null
      );
      return deleted.length ? [restoreSourceEndings.of(deleted)] : [];
    }),
    EditorView.clipboardOutputFilter.of((text, state) => {
      const { from, to, empty } = state.selection.main;
      const line = state.doc.lineAt(from);
      const breaks = state.field(yaohuoLineBreaksField);
      if (empty) return line.text + (breaks[line.number - 1] ?? '');
      return from !== to ? yaohuoSourceRange(state, from, to) : text;
    }),
    EditorView.domEventHandlers({
      paste(event, view) {
        if (!event.clipboardData || view.state.readOnly) return false;
        event.preventDefault();
        const { from, to } = view.state.selection.main;
        const raw = event.clipboardData.getData('text/plain');
        if (!raw) return true;
        const change = yaohuoSourceChange(view.state, from, to, raw);
        view.dispatch({
          ...change,
          selection: { anchor: from + change.changes.insert.length },
          annotations: Transaction.userEvent.of('input.paste')
        });
        return true;
      }
    })
  ];
}
