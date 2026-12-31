import React, { useState } from 'react';
import {
  emptyLinuxDoPoll,
  parseLinuxDoPoll,
  serializeLinuxDoPoll,
  type LinuxDoPollDraft
} from '@/domain/forum/linuxDoPoll';
import type { PollSnapshot } from './editorRuntimeCatalogs';
import { BuilderPanel, EditorIcon, PollOptionFields } from './markdownComposerPanels';
import { EditorButton, EditorDropdown, EditorDropdownChoice, EditorInput } from './tiptapUi';

type PollDraft = Omit<LinuxDoPollDraft, 'publicPoll'> & { publicPoll?: boolean };

function createLinuxDoPollForm(existing: LinuxDoPollDraft | null) {
  const draft: PollDraft = existing ?? { ...emptyLinuxDoPoll(), publicPoll: undefined };
  const advanced = Boolean(
    draft.type === 'number' ||
    draft.type === 'ranked_choice' ||
    draft.title ||
    draft.dynamic ||
    draft.groups.length ||
    draft.close ||
    draft.results !== 'always'
  );
  return { draft, advanced, editing: Boolean(existing) };
}

const POLL_TYPES = [
  ['regular', '单选'],
  ['multiple', '多选'],
  ['number', '数字'],
  ['ranked_choice', '排序选择']
] as const;

const RESULTS = [
  ['always', '始终可见'],
  ['on_vote', '只在投票后'],
  ['on_close', '投票关闭后'],
  ['staff_only', '仅 Staff']
] as const;

const CHARTS = [
  ['bar', '柱状图'],
  ['pie', '饼图']
] as const;

const RANGE_FIELDS = [
  ['min', '最小值', 0],
  ['max', '最大值', 0],
  ['step', '步长', 1]
] as const;

function PollDropdown<T extends string>({
  label,
  value,
  options,
  hidden,
  onSelect
}: {
  label: string;
  value: T;
  options: readonly (readonly [T, string])[];
  hidden?: T;
  onSelect: (next: T) => void;
}) {
  return (
    <>
      <span>{label}</span>
      <EditorDropdown
        label={label}
        trigger={
          <EditorButton aria-label={label} aria-haspopup="menu" className="field-dropdown" type="button">
            <span>{options.find(([key]) => key === value)?.[1]}</span>
            <EditorIcon name="chevronDown" />
          </EditorButton>
        }
      >
        <div role="group">
          {options.map(([key, text]) =>
            key === hidden ? null : (
              <EditorDropdownChoice checked={key === value} key={key} label={text} onSelect={() => onSelect(key)} />
            )
          )}
        </div>
      </EditorDropdown>
    </>
  );
}

function PollRetry({ error, onRetry }: { error: string; onRetry: () => void }) {
  return (
    <div className="inline-retry" role="alert">
      <span>{error}</span>
      <EditorButton type="button" onClick={onRetry}>
        重试
      </EditorButton>
    </div>
  );
}

export function LinuxDoPollPanel({
  initial,
  snapshot,
  onRetry,
  onSave,
  onClose
}: {
  initial?: Record<string, unknown>;
  snapshot: PollSnapshot;
  onRetry: () => void;
  onSave: (raw: string) => void;
  onClose: () => void;
}) {
  const [{ draft, advanced, editing }, setForm] = useState(() =>
    createLinuxDoPollForm(initial?.kind === 'linuxdo-poll' ? parseLinuxDoPoll(String(initial.raw || '')) : null)
  );
  const { value: capabilities, busy, error: loadError } = snapshot;
  const blocked = !editing && capabilities?.canCreate === false;
  const update = React.useCallback(
    (changes: Partial<PollDraft>) => setForm((form) => ({ ...form, draft: { ...form.draft, ...changes } })),
    [setForm]
  );
  const { date, time } = linuxDoPollCloseParts(draft.close);
  const hideStaff = !capabilities?.canUseStaffResults;
  function save() {
    const publicPoll = draft.publicPoll ?? capabilities?.defaultPublic;
    if (publicPoll === undefined) throw new Error('请选择投票结果是否显示投票人');
    if (!editing && capabilities?.canCreate !== true) throw new Error('原站尚未确认可创建投票，请重试加载投票配置');
    onSave(
      serializeLinuxDoPoll(
        { ...draft, publicPoll },
        capabilities && editing ? { ...capabilities, canCreate: undefined } : capabilities
      )
    );
  }
  return (
    <BuilderPanel
      expanded
      submit={{ label: editing ? '保存投票' : '插入投票', disabled: blocked, save, fallback: '投票内容不正确' }}
      footer={blocked ? <p className="error">当前账号不能创建投票</p> : null}
      title="LinuxDo 投票"
      onClose={onClose}
    >
      <div className="tiptap-field">
        <span>类型</span>
        <div aria-label="投票类型" className="poll-type-segments" role="group">
          {POLL_TYPES.map(([type, label]) => {
            if (!advanced && (type === 'number' || type === 'ranked_choice')) return null;
            return (
              <EditorButton
                active={draft.type === type}
                aria-label={label}
                key={type}
                type="button"
                onClick={() => update({ type })}
              >
                {label}
              </EditorButton>
            );
          })}
        </div>
      </div>
      {draft.type !== 'number' ? (
        <PollOptionFields
          options={draft.options}
          maxOptions={capabilities?.maxOptions}
          onChange={(options) => update({ options })}
        />
      ) : null}
      <EditorButton
        active={advanced}
        aria-label={advanced ? '收起高级设置' : '展开高级设置'}
        className="poll-advanced-toggle"
        type="button"
        onClick={() => setForm((form) => ({ ...form, advanced: !form.advanced }))}
      >
        {advanced ? '收起高级设置' : '高级设置'}
        <EditorIcon name="chevronDown" />
      </EditorButton>
      {!advanced && busy ? (
        <p className="hint" role="status">
          正在读取原站用户组…
        </p>
      ) : null}
      {!advanced && loadError ? <PollRetry error={loadError} onRetry={onRetry} /> : null}
      {advanced ? (
        <section aria-label="LinuxDo 投票高级设置" className="poll-advanced-fields">
          <label className="tiptap-field">
            标题（可选）
            <EditorInput
              aria-label="投票标题"
              value={draft.title}
              onChange={(event) => update({ title: event.target.value })}
            />
          </label>
          {draft.type === 'multiple' || draft.type === 'number' ? (
            <div className="field-row">
              {RANGE_FIELDS.map(([key, name, min]) =>
                key === 'step' && draft.type !== 'number' ? null : (
                  <label key={key} className="tiptap-field">
                    {name}
                    <EditorInput
                      inputMode="numeric"
                      type="number"
                      min={draft.type === 'multiple' ? 1 : min}
                      value={draft[key]}
                      onChange={(event) => update({ [key]: Number(event.target.value || 0) })}
                    />
                  </label>
                )
              )}
            </div>
          ) : null}
          <div className="tiptap-field">
            <PollDropdown
              label="结果显示"
              options={RESULTS}
              value={draft.results}
              hidden={hideStaff ? 'staff_only' : undefined}
              onSelect={(results) => update({ results })}
            />
            {draft.results === 'staff_only' && hideStaff ? (
              <p className="hint">原投票的 Staff 结果设置将原样保留；当前账号不能新建该设置。</p>
            ) : null}
          </div>
          {draft.type === 'regular' || draft.type === 'multiple' ? (
            <div className="tiptap-field">
              <PollDropdown
                label="图表"
                options={CHARTS}
                value={draft.chartType}
                onSelect={(chartType) => update({ chartType })}
              />
            </div>
          ) : null}
          <label className="tiptap-field">
            投票公开性
            <select
              value={String(draft.publicPoll ?? capabilities?.defaultPublic ?? '')}
              onChange={(event) => update({ publicPoll: event.target.value === 'true' })}
            >
              <option value="" disabled>
                请选择
              </option>
              <option value="true">显示投票人</option>
              <option value="false">匿名</option>
            </select>
          </label>
          <label className="tiptap-field check">
            <input
              type="checkbox"
              checked={draft.dynamic}
              onChange={(event) => update({ dynamic: event.target.checked })}
            />
            允许发布后添加或删除选项
          </label>
          <LinuxDoGroupChooser snapshot={snapshot} selected={draft.groups} update={update} onRetry={onRetry} />
          <div className="tiptap-field">
            <span>自动关闭时间</span>
            <div className="field-row">
              <EditorInput
                aria-label="自动关闭日期"
                type="date"
                value={date}
                onChange={(event) => update({ close: linuxDoPollCloseIso(event.target.value, time) })}
              />
              <EditorInput
                aria-label="自动关闭时间"
                type="time"
                disabled={!date}
                value={time}
                onChange={(event) => update({ close: linuxDoPollCloseIso(date, event.target.value) })}
              />
            </div>
          </div>
        </section>
      ) : null}
      {draft.unknownAttributes.length ? (
        <p className="hint">将保留 {draft.unknownAttributes.length} 个原站未知属性。</p>
      ) : null}
    </BuilderPanel>
  );
}

const LinuxDoGroupChooser = React.memo(function LinuxDoGroupChooser({
  snapshot: { value: capabilities, error, busy: loading },
  update,
  onRetry,
  selected
}: {
  snapshot: PollSnapshot;
  update: (changes: Pick<PollDraft, 'groups'>) => void;
  onRetry: () => void;
  selected: string[];
}) {
  const onChange = (groups: string[]) => update({ groups });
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
                <EditorDropdownChoice
                  multiple
                  checked={checked}
                  key={group.id}
                  label={`${checked ? '取消选择' : '选择'}用户组 ${group.displayName}`}
                  onSelect={() =>
                    onChange(checked ? selected.filter((name) => name !== group.name) : [...selected, group.name])
                  }
                >
                  {group.displayName}
                </EditorDropdownChoice>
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
      {error ? <PollRetry error={error} onRetry={onRetry} /> : null}
    </div>
  );
});

function linuxDoPollCloseParts(close: string) {
  const date = new Date(close);
  if (!close || Number.isNaN(date.getTime())) return { date: '', time: '' };
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString();
  return { date: local.slice(0, 10), time: local.slice(11, 16) };
}

function linuxDoPollCloseIso(date: string, time: string) {
  if (!date) return '';
  const value = new Date(`${date}T${time || '12:00'}:00`);
  return Number.isNaN(value.getTime()) ? '' : value.toISOString();
}
