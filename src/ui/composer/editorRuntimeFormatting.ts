import type { Editor as TiptapEditor } from '@tiptap/core';
import type { ComposerToolbarState, ComposerToolbarAction } from './structuredComposerBridge';
import type { EditorPanes } from './editorRuntimePanes';
import type { EditorRuntimeDocument } from './editorRuntimeDocument';
import { insertMarkdown, markdownCodeBlock, markdownCodeSpan } from './markdownComposerEditors';
import { markdownLink } from './markdownLink';

type SourceFormat = string | ((selected: string) => string | { block: string });
type FormatChain = ReturnType<TiptapEditor['chain']>;

function fencedCode(text: string) {
  return { block: markdownCodeBlock(text || '代码') };
}

function wrapSelection(marker: string, placeholder: string) {
  return (selected: string) => `${marker}${selected || placeholder}${marker}`;
}

function mapLines(text: string, format: (line: string, index: number) => string) {
  return text.split('\n').map(format).join('\n');
}

function prefixLines(prefix: string, placeholder: string) {
  return (selected: string) => prefix + (selected || placeholder).replaceAll('\n', '\n' + prefix);
}

// Pair each toolbar action's Markdown and rich-editor behavior, preserving the open panel's focus.
export function markdownFormatting(
  runtimeDocument: EditorRuntimeDocument,
  panes: Pick<EditorPanes, 'draft'>,
  builder: ComposerToolbarState['builder'],
  expandedPanel: boolean
) {
  const transformSourceSelection = (format: SourceFormat, layout: 'inline' | 'block' = 'inline') => {
    const pane = panes.draft.input();
    if (pane?.mode !== 'source') return false;
    const view = pane.source;
    const { state } = view;
    const { from, to } = state.selection.main;
    const formatted = typeof format === 'string' ? format : format(state.sliceDoc(from, to));
    let insert = typeof formatted === 'string' ? formatted : formatted.block;
    if (layout === 'block' || typeof formatted !== 'string') {
      // Only the two adjacent line breaks can affect paragraph separation.
      const before = state.sliceDoc(Math.max(0, from - 2), from);
      const after = state.sliceDoc(to, Math.min(to + 2, state.doc.length));
      if (before && !before.endsWith('\n\n')) insert = (before.endsWith('\n') ? '\n' : '\n\n') + insert;
      if (after && !after.startsWith('\n\n')) insert += after.startsWith('\n') ? '\n' : '\n\n';
    }
    view.dispatch({
      changes: { from, to, insert },
      selection: { anchor: from + insert.length },
      scrollIntoView: true
    });
    if (view.state.doc === state.doc) return false;
    if (builder !== 'format' && !expandedPanel) view.focus();
    return true;
  };

  const insertSourceBlock = (markdown: string) => transformSourceSelection(markdown, 'block');

  const applyFormat = (
    source: SourceFormat,
    rich: (chain: FormatChain, editor: TiptapEditor) => FormatChain | null,
    layout: 'inline' | 'block' = 'inline'
  ) => {
    if (runtimeDocument.mode === 'source') return transformSourceSelection(source, layout);
    const current = panes.draft.rich();
    if (!current) return;
    const chain = current.chain();
    if (builder !== 'format') chain.focus();
    rich(chain, current)?.run();
  };

  const applyLink = (href: string) => {
    if (runtimeDocument.mode === 'source') {
      transformSourceSelection((selected) => markdownLink(selected || '链接文字', href));
    } else {
      const current = panes.draft.rich();
      if (!current) return;
      if (current.state.selection.empty && !current.isActive('link'))
        insertMarkdown(current, markdownLink('链接文字', href));
      else current.chain().focus().extendMarkRange('link').setLink({ href }).run();
    }
  };

  function format(action: ComposerToolbarAction) {
    switch (action) {
      case 'bold':
        return applyFormat(wrapSelection('**', '粗体'), (chain) => chain.toggleBold());
      case 'italic':
        return applyFormat(wrapSelection('*', '斜体'), (chain) => chain.toggleItalic());
      case 'strike':
        return applyFormat(wrapSelection('~~', '删除线'), (chain) => chain.toggleStrike());
      case 'underline':
        if (runtimeDocument.config?.site === 'linuxdo')
          applyFormat(wrapSelection('++', '下划线'), (chain) => chain.toggleUnderline());
        break;
      case 'quote':
        return applyFormat(prefixLines('> ', '引用内容'), (chain) => chain.toggleBlockquote(), 'block');
      case 'list':
        return applyFormat(prefixLines('- ', '列表项'), (chain) => chain.toggleBulletList(), 'block');
      case 'ordered-list':
        return applyFormat(
          (text) => mapLines(text || '列表项', (line, index) => `${index + 1}. ${line}`),
          (chain) => chain.toggleOrderedList(),
          'block'
        );
      case 'task-list':
        return applyFormat(prefixLines('- [ ] ', '任务项'), (chain) => chain.toggleTaskList(), 'block');
      case 'code':
        return applyFormat(
          (text) => (text.includes('\n') ? fencedCode(text) : markdownCodeSpan(text || '代码')),
          (chain) => chain.toggleCode()
        );
      case 'code-block':
        return applyFormat(fencedCode, (chain) => chain.toggleCodeBlock());
      case 'divider':
        return applyFormat('---', (chain) => chain.setHorizontalRule(), 'block');
      case 'heading-0':
        return applyFormat(
          (text) => (text || '标题').replace(/^#{1,6}\s+/gm, ''),
          (chain) => chain.setParagraph()
        );
      case 'heading-1':
      case 'heading-2':
      case 'heading-3':
      case 'heading-4':
      case 'heading-5':
      case 'heading-6': {
        const level = Number(action.slice(-1)) as 1 | 2 | 3 | 4 | 5 | 6;
        const prefix = '#'.repeat(level) + ' ';
        return applyFormat(
          (text) => mapLines(text || '标题', (line) => prefix + line.replace(/^#{1,6}\s+/, '')),
          (chain) => chain.setHeading({ level }),
          'block'
        );
      }
      case 'table':
        return applyFormat(
          '| 表头 1 | 表头 2 |\n| --- | --- |\n| 内容 | 内容 |',
          (chain, editor) =>
            editor.isActive('table') ? null : chain.insertTable({ rows: 3, cols: 3, withHeaderRow: true }),
          'block'
        );
    }
  }
  return { insertSourceBlock, applyLink, format };
}
