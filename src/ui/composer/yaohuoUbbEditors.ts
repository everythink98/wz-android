import { Extension, Node as TiptapNode, type Editor, type JSONContent } from '@tiptap/core';
import { UndoRedo } from '@tiptap/extensions';
import { isHistoryTransaction } from '@tiptap/pm/history';
import { Fragment, Slice, type Node } from '@tiptap/pm/model';
import { Plugin, PluginKey, TextSelection, type Transaction as RichTransaction } from '@tiptap/pm/state';
import { Mapping, ReplaceStep } from '@tiptap/pm/transform';
import { EditorState, MapMode, StateEffect, StateField, Transaction, type Text } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { invertedEffects } from '@codemirror/commands';
import {
  isYaohuoExpressionImage,
  joinYaohuoLines,
  splitYaohuoLines,
  yaohuoLineBreaks,
  yaohuoUbbAtoms,
  type YaohuoLineBreak,
  type YaohuoUbbAtom,
  type YaohuoUbbNode
} from '@/domain/forum/yaohuoUbbDocument';

const atomNames = { image: 'yaohuoImage', video: 'yaohuoVideo', mention: 'yaohuoMention' } as const;
const atomNodeNames = new Set<string>(Object.values(atomNames));

function yaohuoUbbContent(raw: string): JSONContent {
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

function inlineUbb(content: Fragment) {
  return content.content.reduce((raw, node) => raw + ubbText(node), '');
}

export function serializeYaohuoRich(content: Fragment) {
  if (content.firstChild?.isInline) return inlineUbb(content);
  const lines: string[] = [];
  const breaks: YaohuoLineBreak[] = [];
  content.forEach((line, _offset, index) => {
    lines.push(inlineUbb(line.content));
    if (index + 1 < content.childCount) breaks.push(line.attrs.eol || '\n');
  });
  return joinYaohuoLines(lines, breaks);
}

const richLineEndings = new PluginKey<null>('yaohuoLineEndings');
type LineEnd = { pos: number; eol: YaohuoLineBreak };

function singleLineEdit(previous: Node, change: RichTransaction) {
  const [step] = change.steps;
  if (change.steps.length !== 1 || !(step instanceof ReplaceStep) || change.getMeta(richLineEndings)?.length) return;
  const start = previous.resolve(step.from);
  if (start.parent.inlineContent && step.to <= start.end() && !step.slice.openStart && !step.slice.openEnd)
    return { before: start.parent.content, inserted: step.slice.content };
}

function isPlainText(node: Node) {
  return node.isText && !/[\r\n[]/.test(node.text!);
}

function restoreRichLineEndings(previous: Node, changes: readonly RichTransaction[], correction: RichTransaction) {
  const doc = correction.doc;
  if (doc.childCount === 1 && doc.firstChild?.attrs.eol === '') return;
  const mapping = new Mapping();
  for (const change of changes) mapping.appendMapping(change.mapping);
  const endings = new Map<number, YaohuoLineBreak>();
  previous.forEach((line, offset) => {
    if (!line.attrs.eol) return;
    const mapped = mapping.mapResult(offset + line.nodeSize - 1, 1);
    if (!mapped.deleted) endings.set(mapped.pos, line.attrs.eol);
  });
  let firstMap = 0;
  for (const change of changes) {
    firstMap += change.mapping.maps.length;
    const inserted = change.getMeta(richLineEndings) as LineEnd[] | undefined;
    if (!inserted?.length) continue;
    const remaining = mapping.slice(firstMap);
    for (const { pos, eol } of inserted) endings.set(remaining.map(pos, 1), eol);
  }
  doc.forEach((line, offset, index) => {
    const eol = index === doc.childCount - 1 ? '' : (endings.get(offset + line.nodeSize - 1) ?? '\n');
    if (line.attrs.eol !== eol) correction.setNodeAttribute(offset, 'eol', eol);
  });
}

function isUbbAtom(node: Node) {
  return atomNodeNames.has(node.type.name);
}

function invalidRichAtoms(doc: Node) {
  if (!doc.content.content.some((line) => line.content.content.some(isUbbAtom))) return [];
  // An earlier [code] or [md] can turn a later preview into literal markup.
  const raw = serializeYaohuoRich(doc.content);
  const verified = new Map(yaohuoUbbAtoms(raw).map((atom) => [atom.from, atom.raw]));
  const breaks = yaohuoLineBreaks(raw);
  let rawOffset = 0;
  const invalid: { pos: number; raw: string }[] = [];
  doc.forEach((line, offset, index) => {
    line.forEach((child, innerOffset) => {
      const text = ubbText(child);
      if (isUbbAtom(child) && verified.get(rawOffset) !== text)
        invalid.push({ pos: offset + 1 + innerOffset, raw: text });
      rawOffset += text.length;
    });
    rawOffset += breaks[index]?.length ?? 0;
  });
  return invalid;
}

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
  const endings: LineEnd[] = [];
  if (nodes.length > 1) {
    // Pasted paragraphs can merge with existing text, so match each break to its resulting line.
    const start = tr.doc.resolve(mappedFrom);
    const first = start.index(0);
    const count = Math.min(nodes.length - 1, tr.doc.childCount - first);
    let offset = start.before(1);
    for (let i = 0; i < count; i++) {
      offset += tr.doc.child(first + i).nodeSize;
      endings.push({ pos: offset - 1, eol: nodes[i]!.attrs.eol });
    }
  }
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

export type EmojiLookup = (src: string) => boolean | Promise<boolean>;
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

export function yaohuoAtomView(atom: YaohuoUbbNode, lookup: EmojiLookup) {
  const dom = document.createElement('span');
  dom.dataset.composerNode = 'yaohuo-' + atom.kind;
  dom.contentEditable = 'false';
  dom.className = 'yaohuo-' + atom.kind + '-card';
  if (atom.kind === 'mention') dom.textContent = '@' + atom.nick;
  else if (atom.kind === 'image') renderYaohuoImage(dom, atom.src, lookup);
  else renderYaohuoVideo(dom, atom.src, atom.poster);
  return dom;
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
        const atom = yaohuoUbbAtoms(raw)[0];
        if (atom?.raw === raw && atom.kind === kind) return { dom: yaohuoAtomView(atom, lookup) };
        const dom = document.createElement('span');
        dom.textContent = raw;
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
            const edit = transactions.length === 1 && singleLineEdit(oldState.doc, transactions[0]!);
            // Only a line containing "[" before or after the edit can change a [code] or [md] boundary.
            if (edit && edit.before.content.every(isPlainText) && edit.inserted.content.every(isPlainText)) return null;
            const tr = state.tr;
            if (!edit) restoreRichLineEndings(oldState.doc, transactions, tr);
            for (const { pos, raw } of invalidRichAtoms(tr.doc).reverse())
              tr.replaceWith(pos, pos + 1, state.schema.text(raw));
            return tr.docChanged ? tr : null;
          }
        })
      ];
    }
  })
];

// CodeMirror represents every line break as one character. Translate changed
// character ranges to slices of the original CR/LF/CRLF array, in document order.
function sourceBreakChanges(tr: Transaction) {
  const edits: { from: number; to: number; inserted: number }[] = [];
  tr.changes.iterChanges((fromA, toA, _fromB, _toB, text) => {
    const inserted = text.lines - 1;
    if (!inserted && fromA === toA) return;
    const line = tr.startState.doc.lineAt(fromA);
    const from = line.number - 1;
    const to = toA <= line.to ? from : tr.startState.doc.lineAt(toA).number - 1;
    if (from !== to || inserted) edits.push({ from, to, inserted });
  });
  return edits;
}

const restoreSourceEndings = StateEffect.define<readonly LineEnd[]>({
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
    if (!tr.docChanged && !tr.effects.length) return breaks;
    const overrides = tr.effects.flatMap((effect) => (effect.is(restoreSourceEndings) ? effect.value : []));
    const edits = sourceBreakChanges(tr);
    if (!edits.length && !overrides.length) return breaks;
    const next: YaohuoLineBreak[] = [];
    let cursor = 0;
    const keepUntil = (end: number) => {
      while (cursor < end) next.push(breaks[cursor++]!);
    };
    for (const { from, to, inserted } of edits) {
      keepUntil(from);
      cursor = to;
      for (let i = 0; i < inserted; i++) next.push('\n');
    }
    keepUntil(breaks.length);
    for (const { pos, eol } of overrides) {
      if (pos >= tr.newDoc.length) continue;
      const line = tr.newDoc.lineAt(pos);
      if (line.to === pos) next[line.number - 1] = eol;
    }
    return next;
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
  const insert = state.toText(raw);
  const lines = insert.toJSON();
  let pos = from - 1;
  const endings = yaohuoLineBreaks(raw).map((eol, index) => {
    pos += lines[index]!.length + 1;
    return { pos, eol };
  });
  return { changes: { from, to, insert }, effects: restoreSourceEndings.of(endings) };
}

export function yaohuoSourceExtensions(raw: string) {
  return [
    yaohuoLineBreaksField.init(() => yaohuoLineBreaks(raw)),
    invertedEffects.of((tr) => {
      if (!tr.docChanged) return [];
      const breaks = tr.startState.field(yaohuoLineBreaksField);
      const deleted: LineEnd[] = [];
      for (const { from, to } of sourceBreakChanges(tr)) {
        for (let i = from; i < to; i++) deleted.push({ pos: tr.startState.doc.line(i + 1).to, eol: breaks[i]! });
      }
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
