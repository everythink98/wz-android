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
import { type ComposerToolbarState as HostToolbarState } from './structuredComposerBridge';
import { type Editor as TiptapEditor, findParentNodeClosestToPos } from '@tiptap/core';
import React, { useEffect, useCallback, useState, useRef } from 'react';
import { useEditorState } from '@tiptap/react';
import { BubbleMenu } from '@tiptap/react/menus';
import {
  EditorDropdown,
  EditorButton,
  EditorDropdownItem,
  EditorSeparator,
  EditorDropdownRadioGroup,
  EditorDropdownRadioItem,
  EditorCard,
  EditorCardHeader,
  EditorCardBody,
  EditorInput,
  EditorDropdownCheckboxItem
} from './tiptapUi';
import { type LinuxDoPollCapabilities } from '@/domain/forum/linuxDoPoll';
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
  const toolbarState: ToolbarState = {
    blockquote: editor.isActive('blockquote'),
    bold: editor.isActive('bold'),
    bulletList: editor.isActive('bulletList'),
    code: editor.isActive('code'),
    codeBlock: editor.isActive('codeBlock'),
    heading: editor.isActive('heading') ? Number(editor.getAttributes('heading').level || 2) : 0,
    italic: editor.isActive('italic'),
    orderedList: editor.isActive('orderedList'),
    strike: editor.isActive('strike'),
    table: editor.isActive('table'),
    taskList: editor.isActive('taskList'),
    underline: editor.isActive('underline'),
    link: editor.isActive('link')
  };
  toolbarStateByEditor.set(editor, { editorState, toolbarState });
  return toolbarState;
}

export function ComposerToolbarState({
  children,
  editor,
  onChange
}: {
  children?: (state: ToolbarState) => React.ReactNode;
  editor: TiptapEditor;
  onChange?: (state: ToolbarState) => void;
}) {
  const state = useEditorState({ editor, selector: selectToolbarState });
  useEffect(() => {
    if (state) onChange?.(state);
  }, [onChange, state]);
  return state ? children?.(state) : null;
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
      return {
        alignment: (currentEditor.getAttributes('tableCell').align ||
          currentEditor.getAttributes('tableHeader').align ||
          'left') as TableAlignment,
        canAddColumnAfter: currentEditor.can().addColumnAfter(),
        canAddColumnBefore: currentEditor.can().addColumnBefore(),
        canAddRowAfter: currentEditor.can().addRowAfter(),
        canAddRowBefore: currentEditor.can().addRowBefore(),
        canDeleteColumn: currentEditor.can().deleteColumn(),
        canDeleteRow: currentEditor.can().deleteRow(),
        canDeleteTable: currentEditor.can().deleteTable()
      };
    }
  });
  const focusEditor = () => {
    if (!editor.isFocused) editor.commands.focus();
  };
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
      <EditorDropdown
        label="行操作"
        onCloseAutoFocus={focusEditor}
        portal={false}
        trigger={
          <EditorButton aria-label="行操作" aria-haspopup="menu" className="table-menu-trigger" type="button">
            行
            <EditorIcon name="chevronDown" />
          </EditorButton>
        }
      >
        <EditorDropdownItem
          disabled={!tableState?.canAddRowBefore}
          label="在上方插入"
          onSelect={() => editor.chain().focus().addRowBefore().run()}
        >
          在上方插入
        </EditorDropdownItem>
        <EditorDropdownItem
          disabled={!tableState?.canAddRowAfter}
          label="在下方插入"
          onSelect={() => editor.chain().focus().addRowAfter().run()}
        >
          在下方插入
        </EditorDropdownItem>
        <EditorDropdownItem
          danger
          disabled={!tableState?.canDeleteRow}
          label="删除当前行"
          onSelect={() => editor.chain().focus().deleteRow().run()}
        >
          删除当前行
        </EditorDropdownItem>
      </EditorDropdown>
      <EditorSeparator />
      <EditorDropdown
        label="列操作"
        onCloseAutoFocus={focusEditor}
        portal={false}
        trigger={
          <EditorButton aria-label="列操作" aria-haspopup="menu" className="table-menu-trigger" type="button">
            列
            <EditorIcon name="chevronDown" />
          </EditorButton>
        }
      >
        <EditorDropdownItem
          disabled={!tableState?.canAddColumnBefore}
          label="在左侧插入"
          onSelect={() => editor.chain().focus().addColumnBefore().run()}
        >
          在左侧插入
        </EditorDropdownItem>
        <EditorDropdownItem
          disabled={!tableState?.canAddColumnAfter}
          label="在右侧插入"
          onSelect={() => editor.chain().focus().addColumnAfter().run()}
        >
          在右侧插入
        </EditorDropdownItem>
        <EditorDropdownItem
          danger
          disabled={!tableState?.canDeleteColumn}
          label="删除当前列"
          onSelect={() => editor.chain().focus().deleteColumn().run()}
        >
          删除当前列
        </EditorDropdownItem>
      </EditorDropdown>
      <EditorSeparator />
      <EditorDropdown
        label="列对齐"
        onCloseAutoFocus={focusEditor}
        portal={false}
        trigger={
          <EditorButton aria-label="列对齐" aria-haspopup="menu" className="table-menu-trigger" type="button">
            对齐
            <EditorIcon name="chevronDown" />
          </EditorButton>
        }
      >
        <EditorDropdownRadioGroup>
          {(
            [
              ['left', '左对齐'],
              ['center', '居中'],
              ['right', '右对齐']
            ] as const
          ).map(([value, label]) => (
            <EditorDropdownRadioItem
              checked={tableState?.alignment === value}
              key={value}
              label={label}
              onSelect={() => setGfmColumnAlignment(editor, value)}
            >
              {label}
            </EditorDropdownRadioItem>
          ))}
        </EditorDropdownRadioGroup>
      </EditorDropdown>
      <EditorSeparator />
      <EditorButton
        aria-label="删除整个表格"
        className="table-delete"
        danger
        disabled={!tableState?.canDeleteTable}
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
  actions,
  children,
  expanded = false,
  expression = false,
  floatingExpressions = false,
  navigation,
  onClose,
  title
}: {
  actions?: React.ReactNode;
  children: React.ReactNode;
  expanded?: boolean;
  expression?: boolean;
  floatingExpressions?: boolean;
  navigation?: React.ReactNode;
  onClose: () => void;
  title: string;
}) {
  return (
    <div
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
        <EditorCardBody className="builder-body">{children}</EditorCardBody>
        {actions ? <div className="builder-actions">{actions}</div> : null}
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

export function LinuxDoGroupChooser({
  capabilities,
  error,
  loading,
  onChange,
  onRetry,
  selected
}: {
  capabilities: LinuxDoPollCapabilities | null;
  error: string;
  loading: boolean;
  onChange: (groups: string[]) => void;
  onRetry: () => void;
  selected: string[];
}) {
  const [query, setQuery] = useState('');
  const available = capabilities?.groups || [];
  const availableByName = new Map(available.map((group) => [group.name, group]));
  const normalizedQuery = query.trim().toLowerCase();
  const filtered = available.filter((group) =>
    `${group.displayName}\n${group.name}`.toLowerCase().includes(normalizedQuery)
  );
  const displayNameFor = (name: string) => availableByName.get(name)?.displayName || name;
  const triggerLabel = selected.length
    ? selected.length === 1
      ? displayNameFor(selected[0]!)
      : `已选 ${selected.length} 个用户组`
    : '选择用户组';
  return (
    <div className="tiptap-field group-chooser-field">
      <span>允许用户组</span>
      <EditorDropdown
        label="允许用户组"
        trigger={
          <EditorButton
            aria-label="允许用户组"
            aria-haspopup="menu"
            className="group-chooser-trigger"
            disabled={loading || !capabilities}
            type="button"
          >
            <span>{loading ? '正在加载用户组…' : triggerLabel}</span>
            <EditorIcon name="chevronDown" />
          </EditorButton>
        }
      >
        <div className="group-chooser-menu">
          <div className="expression-search">
            <EditorIcon name="search" />
            <EditorInput
              aria-label="搜索允许用户组"
              autoComplete="off"
              placeholder="搜索用户组"
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>
          <div className="group-option-list">
            {filtered.map((group) => {
              const checked = selected.includes(group.name);
              return (
                <EditorDropdownCheckboxItem
                  checked={checked}
                  key={group.id}
                  label={`${checked ? '取消选择' : '选择'}用户组 ${group.displayName}`}
                  onSelect={() =>
                    onChange(checked ? selected.filter((name) => name !== group.name) : [...selected, group.name])
                  }
                >
                  {group.displayName}
                </EditorDropdownCheckboxItem>
              );
            })}
            {!filtered.length ? <p className="hint">没有匹配的用户组</p> : null}
          </div>
        </div>
      </EditorDropdown>
      {selected.length ? (
        <div aria-label="已选用户组" className="group-chip-list">
          {selected.map((name) => (
            <EditorButton
              aria-label={`移除用户组 ${displayNameFor(name)}`}
              className={`group-chip${availableByName.has(name) ? '' : ' unavailable'}`}
              key={name}
              type="button"
              onClick={() => onChange(selected.filter((group) => group !== name))}
            >
              <span>{displayNameFor(name)}</span>
              {!availableByName.has(name) ? <small>不可用，已保留</small> : null}
              <EditorIcon name="close" />
            </EditorButton>
          ))}
        </div>
      ) : null}
      {error ? (
        <div className="inline-retry" role="alert">
          <span>{error}</span>
          <EditorButton type="button" onClick={onRetry}>
            重试
          </EditorButton>
        </div>
      ) : null}
    </div>
  );
}

export function linuxDoPollCloseParts(close: string) {
  const date = new Date(close);
  if (!close || Number.isNaN(date.getTime())) return { date: '', time: '' };
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString();
  return { date: local.slice(0, 10), time: local.slice(11, 16) };
}

export function linuxDoPollCloseIso(date: string, time: string) {
  if (!date) return '';
  const value = new Date(`${date}T${time || '12:00'}:00`);
  return Number.isNaN(value.getTime()) ? '' : value.toISOString();
}
