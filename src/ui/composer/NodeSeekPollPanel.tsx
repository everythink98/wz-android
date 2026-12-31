import { useState } from 'react';
import { NODESEEK_POLL_LIMITS, type PendingNodeSeekPoll } from '@/domain/forum/structuredComposer';
import { BuilderPanel, PollOptionFields } from './markdownComposerPanels';
import { EditorInput } from './tiptapUi';

export type NodeSeekPollForm = Pick<PendingNodeSeekPoll, 'title' | 'options' | 'multiple' | 'isPublic'>;

function pollForm(initial?: Record<string, unknown>): NodeSeekPollForm {
  let options = ['选项一', '选项二'];
  if (initial) {
    try {
      const parsed = JSON.parse(String(initial.options || '[]'));
      if (Array.isArray(parsed)) options = parsed.map(String);
    } catch {
      // Keep editable defaults for malformed draft options.
    }
  }
  return {
    title: String(initial?.title || ''),
    multiple: Boolean(initial?.multiple),
    isPublic: Boolean(initial?.isPublic),
    options
  };
}

export function NodeSeekPollPanel({
  initial,
  onSave,
  onClose
}: {
  initial?: Record<string, unknown>;
  onSave: (form: NodeSeekPollForm) => void;
  onClose: () => void;
}) {
  const [form, setForm] = useState(() => pollForm(initial));
  const update = (fields: Partial<NodeSeekPollForm>) => setForm((current) => ({ ...current, ...fields }));
  return (
    <BuilderPanel
      expanded
      title="NodeSeek 投票"
      onClose={onClose}
      submit={{ label: '插入投票', save: () => onSave(form), fallback: '投票内容不正确' }}
      footer={<p className="hint">这里只保存本地草稿；发表前不会创建远端投票。</p>}
    >
      <label className="tiptap-field">
        标题
        <EditorInput
          aria-label="投票标题"
          value={form.title}
          onChange={(event) => update({ title: event.target.value })}
        />
      </label>
      <PollOptionFields
        options={form.options}
        maxOptions={NODESEEK_POLL_LIMITS.maxOptions}
        onChange={(options) => update({ options })}
      />
      <label className="tiptap-field check">
        <input
          type="checkbox"
          checked={form.multiple}
          onChange={(event) => update({ multiple: event.target.checked })}
        />
        允许多选
      </label>
      <label className="tiptap-field check">
        <input
          type="checkbox"
          checked={form.isPublic}
          onChange={(event) => update({ isPublic: event.target.checked })}
        />
        公开投票人
      </label>
    </BuilderPanel>
  );
}
