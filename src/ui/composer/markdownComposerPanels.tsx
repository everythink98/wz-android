import {
  Bold,
  Italic,
  Strikethrough,
  Underline,
  Link as LinkIcon,
  Quote,
  CodeXml,
  List,
  SquareCode,
  Minus,
  Table2,
  ChartColumnIncreasing,
  Wallet,
  Wrench,
  FileText,
  Trash2,
  Plus,
  Search,
  ChevronDown,
  Type,
  Pilcrow,
  Eye,
  Undo2,
  Redo2,
  X
} from 'lucide-react';
import type {
  ComposerToolbarState as HostToolbarState,
  ComposerToolbarAction,
  ComposerInitPayload
} from './structuredComposerBridge';
import { type Editor as TiptapEditor, findParentNodeClosestToPos } from '@tiptap/core';
import React, { useEffect, useCallback, useState, useRef } from 'react';
import { useEditorState } from '@tiptap/react';
import { BubbleMenu } from '@tiptap/react/menus';
import {
  EditorDropdown,
  EditorButton,
  EditorDropdownItem,
  EditorSeparator,
  EditorDropdownChoice,
  EditorToolbar,
  EditorCard,
  EditorCardHeader,
  EditorCardBody,
  EditorInput
} from './tiptapUi';
import { setGfmColumnAlignment } from './markdownComposerEditors';

const editorIcons = {
  bold: Bold,
  italic: Italic,
  strike: Strikethrough,
  underline: Underline,
  link: LinkIcon,
  quote: Quote,
  code: CodeXml,
  list: List,
  codeBlock: SquareCode,
  divider: Minus,
  table: Table2,
  poll: ChartColumnIncreasing,
  wallet: Wallet,
  tools: Wrench,
  template: FileText,
  trash: Trash2,
  plus: Plus,
  search: Search,
  chevronDown: ChevronDown,
  type: Type,
  paragraph: Pilcrow,
  eye: Eye,
  undo: Undo2,
  redo: Redo2,
  close: X
};

type EditorIconName = keyof typeof editorIcons;

export function EditorIcon({ name }: { name: EditorIconName }) {
  const Icon = editorIcons[name];
  return <Icon aria-hidden="true" className="tool-icon" />;
}

type TableAlignment = 'left' | 'center' | 'right';

export type ToolbarState = Omit<HostToolbarState, 'imageBusy' | 'builder' | 'mode'>;

export const EMPTY_TOOLBAR_STATE: ToolbarState = {
  blockquote: false,
  bold: false,
  bulletList: false,
  code: false,
  codeBlock: false,
  heading: 0,
  italic: false,
  orderedList: false,
  strike: false,
  table: false,
  taskList: false,
  underline: false,
  link: false
};

const toolbarStateByEditor = new WeakMap<
  TiptapEditor,
  { editorState: TiptapEditor['state']; toolbarState: ToolbarState }
>();

function selectToolbarState({ editor }: { editor: TiptapEditor | null }): ToolbarState {
  if (!editor) return EMPTY_TOOLBAR_STATE;
  const editorState = editor.state;
  const cached = toolbarStateByEditor.get(editor);
  if (cached?.editorState === editorState) return cached.toolbarState;

  // At a cursor, nodesBetween would scan preceding siblings to find only the resolved ancestors.
  const { empty, $from } = editorState.selection;
  const inNode = (name: string) =>
    empty ? Boolean(findParentNodeClosestToPos($from, (node) => node.type.name === name)) : editor.isActive(name);
  const toolbarState: ToolbarState = {
    blockquote: inNode('blockquote'),
    bold: editor.isActive('bold'),
    bulletList: inNode('bulletList'),
    code: editor.isActive('code'),
    codeBlock: inNode('codeBlock'),
    heading: inNode('heading') ? Number(editor.getAttributes('heading').level || 2) : 0,
    italic: editor.isActive('italic'),
    orderedList: inNode('orderedList'),
    strike: editor.isActive('strike'),
    table: inNode('table'),
    taskList: inNode('taskList'),
    underline: editor.isActive('underline'),
    link: editor.isActive('link')
  };
  toolbarStateByEditor.set(editor, { editorState, toolbarState });
  return toolbarState;
}

export function MarkdownToolbar({
  editor,
  open,
  rich,
  site,
  privateMessage,
  onChange,
  onAction,
  onClose
}: {
  editor: TiptapEditor;
  open: boolean;
  rich: boolean;
  site: ComposerInitPayload['site'];
  privateMessage: boolean;
  onChange: (state: ToolbarState) => void;
  onAction: (action: ComposerToolbarAction) => void;
  onClose: () => void;
}) {
  const selection = useEditorState({ editor, selector: selectToolbarState });
  useEffect(() => {
    if (selection) onChange(selection);
  }, [onChange, selection]);

  if (!open || !selection) return null;
  const state = rich ? selection : EMPTY_TOOLBAR_STATE;
  function format(action: ComposerToolbarAction, label: string, icon: EditorIconName, active?: boolean) {
    return (
      <EditorButton active={active} aria-label={label} iconOnly type="button" onClick={() => onAction(action)}>
        <EditorIcon name={icon} />
      </EditorButton>
    );
  }
  function tool(action: ComposerToolbarAction, label: string, icon: EditorIconName) {
    return (
      <EditorButton aria-label={label} type="button" onClick={() => onAction(action)}>
        <EditorIcon name={icon} />
        {label}
      </EditorButton>
    );
  }

  return (
    <BuilderPanel title="文字格式" onClose={onClose}>
      <div className="toolbar-stack">
        <div className="toolbar-shell">
          <EditorToolbar aria-label="格式与插入选项" className="toolbar toolbar-scroll">
            {format('bold', '粗体', 'bold', state.bold)}
            {format('italic', '斜体', 'italic', state.italic)}
            <EditorDropdown
              label="段落与标题选项"
              trigger={
                <EditorButton aria-label="段落与标题" aria-haspopup="menu" className="block-type" type="button">
                  <EditorIcon name="paragraph" />
                  <EditorIcon name="chevronDown" />
                </EditorButton>
              }
            >
              <div role="group">
                {([0, 1, 2, 3, 4, 5, 6] as const).map((level) => (
                  <EditorDropdownChoice
                    key={level}
                    checked={(state.heading || 0) === level}
                    label={level === 0 ? '正文' : `标题 ${level}`}
                    onSelect={() => onAction(`heading-${level}`)}
                  />
                ))}
              </div>
            </EditorDropdown>
            {format('strike', '删除线', 'strike', state.strike)}
            {site === 'linuxdo' ? format('underline', '下划线', 'underline', state.underline) : null}
            {format('link', '链接', 'link', state.link)}
            {format('quote', '引用', 'quote', state.blockquote)}
            {format('code', '代码', 'code', state.code)}
            <EditorDropdown
              label="列表选项"
              trigger={
                <EditorButton
                  active={state.bulletList || state.orderedList || state.taskList}
                  aria-label="列表选项"
                  aria-haspopup="menu"
                  className="list-type"
                  type="button"
                >
                  <EditorIcon name="list" />
                  <EditorIcon name="chevronDown" />
                </EditorButton>
              }
            >
              <div role="group">
                <EditorDropdownChoice checked={state.bulletList} label="无序列表" onSelect={() => onAction('list')} />
                <EditorDropdownChoice
                  checked={state.orderedList}
                  label="有序列表"
                  onSelect={() => onAction('ordered-list')}
                />
                <EditorDropdownChoice
                  checked={state.taskList}
                  label="任务列表"
                  onSelect={() => onAction('task-list')}
                />
              </div>
            </EditorDropdown>
            {format('code-block', '代码块', 'codeBlock', state.codeBlock)}
            {format('divider', '分隔线', 'divider')}
            {format('table', '表格', 'table', state.table)}
            <div className="toolbar-site-tools">
              {site === 'nodeseek' && !privateMessage ? (
                <>
                  {tool('poll', '投票', 'poll')}
                  {tool('stardust', 'Stardust 收款', 'wallet')}
                </>
              ) : null}
              {site === 'linuxdo' ? (
                <>
                  {tool('poll', '投票', 'poll')}
                  {tool('private', '正文工具', 'tools')}
                  {tool('templates', '动态模板', 'template')}
                </>
              ) : null}
            </div>
          </EditorToolbar>
        </div>
      </div>
    </BuilderPanel>
  );
}

/*
 * Whole-table anchoring follows mui-tiptap's MIT TableBubbleMenu pattern at
 * https://github.com/sjdemartini/mui-tiptap/blob/d8258685e23fdb150a61168553c52ef15420fd74/src/TableBubbleMenu.tsx
 * See ./mui-tiptap.LICENSE.
 */
export function TableContextMenu({ editor }: { editor: TiptapEditor }) {
  const tableState = useEditorState({
    editor,
    selector: ({ editor: currentEditor }) => {
      if (!currentEditor || !selectToolbarState({ editor: currentEditor }).table) return null;
      const can = currentEditor.can();
      return {
        alignment: (currentEditor.getAttributes('tableCell').align ||
          currentEditor.getAttributes('tableHeader').align ||
          'left') as TableAlignment,
        actions: {
          addColumnAfter: can.addColumnAfter(),
          addColumnBefore: can.addColumnBefore(),
          addRowAfter: can.addRowAfter(),
          addRowBefore: can.addRowBefore(),
          deleteColumn: can.deleteColumn(),
          deleteRow: can.deleteRow(),
          deleteTable: can.deleteTable()
        }
      };
    }
  });
  const focusEditor = () => {
    if (!editor.isFocused) editor.commands.focus();
  };
  function menuProps(label: string, caption: string) {
    return {
      label,
      onCloseAutoFocus: focusEditor,
      portal: false,
      trigger: (
        <EditorButton aria-label={label} aria-haspopup="menu" className="table-menu-trigger" type="button">
          {caption}
          <EditorIcon name="chevronDown" />
        </EditorButton>
      )
    };
  }
  function menuItem(command: keyof NonNullable<typeof tableState>['actions'], label: string) {
    return (
      <EditorDropdownItem
        danger={command === 'deleteRow' || command === 'deleteColumn'}
        disabled={!tableState?.actions[command]}
        label={label}
        onSelect={() => editor.chain().focus()[command]().run()}
      />
    );
  }
  const getTableReference = useCallback(() => {
    const parent = findParentNodeClosestToPos(editor.state.selection.$anchor, (node) => node.type.name === 'table');
    if (!parent) return null;
    const node = editor.view.nodeDOM(parent.pos);
    if (!(node instanceof HTMLElement)) return null;
    const table = node.matches('table') ? node : node.querySelector('table');
    if (!table) return null;
    return {
      contextElement: table,
      getBoundingClientRect: () => table.getBoundingClientRect(),
      getClientRects: () => [table.getBoundingClientRect()]
    };
  }, [editor]);

  return (
    <BubbleMenu
      appendTo={() => document.body}
      aria-label="表格操作"
      className="tiptap-card table-context-toolbar"
      editor={editor}
      getReferencedVirtualElement={getTableReference}
      options={{
        strategy: 'fixed',
        placement: 'top-start',
        offset: 6,
        flip: { fallbackPlacements: ['bottom-start'], padding: 8 },
        shift: { padding: 8 }
      }}
      pluginKey="composerTableMenu"
      resizeDelay={60}
      role="toolbar"
      shouldShow={({ editor: currentEditor }) => currentEditor.isEditable && currentEditor.isActive('table')}
      updateDelay={250}
    >
      <EditorDropdown {...menuProps('行操作', '行')}>
        {menuItem('addRowBefore', '在上方插入')}
        {menuItem('addRowAfter', '在下方插入')}
        {menuItem('deleteRow', '删除当前行')}
      </EditorDropdown>
      <EditorSeparator />
      <EditorDropdown {...menuProps('列操作', '列')}>
        {menuItem('addColumnBefore', '在左侧插入')}
        {menuItem('addColumnAfter', '在右侧插入')}
        {menuItem('deleteColumn', '删除当前列')}
      </EditorDropdown>
      <EditorSeparator />
      <EditorDropdown {...menuProps('列对齐', '对齐')}>
        <div role="group">
          {(
            [
              ['left', '左对齐'],
              ['center', '居中'],
              ['right', '右对齐']
            ] as const
          ).map(([value, label]) => (
            <EditorDropdownChoice
              checked={tableState?.alignment === value}
              key={value}
              label={label}
              onSelect={() => setGfmColumnAlignment(editor, value)}
            />
          ))}
        </div>
      </EditorDropdown>
      <EditorSeparator />
      <EditorButton
        aria-label="删除整个表格"
        className="table-delete"
        danger
        disabled={!tableState?.actions.deleteTable}
        type="button"
        onClick={() => editor.chain().focus().deleteTable().run()}
      >
        <EditorIcon name="trash" />
        删除表格
      </EditorButton>
    </BubbleMenu>
  );
}

export function ExpressionButton({
  label,
  src,
  visible,
  onInsert
}: {
  label: string;
  src: string;
  visible: boolean;
  onInsert: () => void;
}) {
  const [requested, setRequested] = useState(visible);
  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState<'loading' | 'loaded' | 'failed'>('loading');
  const current = useRef({ attempt: 0, failed: false });
  const retry = useCallback(() => {
    if (!current.current.failed) return;
    current.current = { attempt: current.current.attempt + 1, failed: false };
    setAttempt(current.current.attempt);
    setStatus('loading');
  }, []);
  useEffect(() => {
    if (visible) setRequested(true);
    if (visible && current.current.failed) retry();
  }, [retry, visible]);
  useEffect(() => {
    if (!visible || status !== 'failed') return;
    const delay = Math.min(1000 * 2 ** Math.min(attempt, 5), 30000);
    const timer = window.setTimeout(retry, delay);
    return () => window.clearTimeout(timer);
  }, [attempt, retry, status, visible]);
  const settle = (next: 'loaded' | 'failed') => {
    if (current.current.attempt !== attempt) return;
    current.current.failed = next === 'failed';
    setStatus(next);
  };
  return (
    <EditorButton
      aria-label={status === 'failed' ? `${label}，加载失败，点击重试` : label}
      aria-busy={status === 'loading'}
      data-image-status={status}
      type="button"
      onPointerDown={(event) => event.preventDefault()}
      onClick={() => {
        if (status === 'failed') retry();
        else if (attempt === 0 || status === 'loaded') onInsert();
      }}
    >
      <img
        key={attempt}
        alt=""
        decoding="async"
        loading="lazy"
        src={requested ? src : undefined}
        onLoad={() => settle('loaded')}
        onError={() => settle('failed')}
      />
      {status === 'failed' ? <span className="expression-retry">重试</span> : null}
    </EditorButton>
  );
}

export function BuilderPanel({
  submit,
  footer,
  children,
  expanded = false,
  expression = false,
  floatingExpressions = false,
  navigation,
  onClose,
  title
}: {
  submit?: { label: string; disabled?: boolean; save: () => void; fallback: string };
  footer?: React.ReactNode;
  children: React.ReactNode;
  expanded?: boolean;
  expression?: boolean;
  floatingExpressions?: boolean;
  navigation?: React.ReactNode;
  onClose: () => void;
  title: string;
}) {
  const [error, setError] = useState('');
  function onSubmit() {
    if (!submit) return;
    try {
      submit.save();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : submit.fallback);
    }
  }
  return (
    <div
      onInputCapture={error ? () => setError('') : undefined}
      className="builder-backdrop"
      data-expanded={expanded || undefined}
      data-expression={Boolean(navigation) || expression || undefined}
      data-floating-expressions={floatingExpressions || undefined}
      role="presentation"
    >
      <EditorCard aria-label={title} aria-modal={expanded || undefined} className="builder-panel" role="dialog">
        <EditorCardHeader className="builder-header">
          {navigation ? <div className="expression-navigation">{navigation}</div> : <strong>{title}</strong>}
          <EditorButton aria-label="关闭" iconOnly type="button" onClick={onClose}>
            <EditorIcon name="close" />
          </EditorButton>
        </EditorCardHeader>
        <EditorCardBody className="builder-body">
          {children}
          {error ? <p className="error">{error}</p> : null}
          {footer}
        </EditorCardBody>
        {submit ? (
          <div className="builder-actions">
            <EditorButton className="primary" type="button" disabled={submit.disabled} onClick={onSubmit}>
              {submit.label}
            </EditorButton>
          </div>
        ) : null}
      </EditorCard>
    </div>
  );
}

export function PollOptionFields({
  options,
  maxOptions,
  onChange
}: {
  options: string[];
  maxOptions?: number;
  onChange: (options: string[]) => void;
}) {
  return (
    <fieldset className="poll-options">
      <legend>选项</legend>
      <div className="poll-option-list">
        {options.map((option, index) => (
          <div className="poll-option-row" key={index}>
            <span aria-hidden="true" className="poll-option-number">
              {index + 1}
            </span>
            <EditorInput
              aria-label={`投票选项 ${index + 1}`}
              autoComplete="off"
              placeholder={`选项 ${index + 1}`}
              value={option}
              onChange={(event) =>
                onChange(options.map((value, optionIndex) => (optionIndex === index ? event.target.value : value)))
              }
            />
            <EditorButton
              aria-label={`删除投票选项 ${index + 1}`}
              disabled={options.length <= 1}
              iconOnly
              type="button"
              onClick={() => onChange(options.filter((_, optionIndex) => optionIndex !== index))}
            >
              <EditorIcon name="trash" />
            </EditorButton>
          </div>
        ))}
      </div>
      <EditorButton
        aria-label="添加投票选项"
        disabled={maxOptions !== undefined && options.length >= maxOptions}
        className="poll-option-add"
        type="button"
        onClick={() => onChange([...options, ''])}
      >
        <EditorIcon name="plus" />
        添加选项
      </EditorButton>
    </fieldset>
  );
}
