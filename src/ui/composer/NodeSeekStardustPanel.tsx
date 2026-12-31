import { useState } from 'react';
import { generateNodeSeekStardustRefId, serializeNodeSeekStardustReceive } from '@/domain/forum/structuredComposer';
import { BuilderPanel } from './markdownComposerPanels';
import { EditorInput } from './tiptapUi';

const emptyStardustForm = { amount: '1', refId: '', description: 'Pay with Stardust', oneTime: false };
type StardustForm = typeof emptyStardustForm;

function createStardustForm(attrs?: Record<string, unknown>): StardustForm {
  return {
    amount: String(attrs?.amount || emptyStardustForm.amount),
    refId: String(attrs?.refId ?? generateNodeSeekStardustRefId()),
    description: String(attrs?.description || emptyStardustForm.description),
    oneTime: Boolean(attrs?.oneTime)
  };
}

export function stardustCardFromForm(form: StardustForm, receiverMemberId?: string) {
  if (!receiverMemberId) throw new Error('当前 NodeSeek 账号尚未确认');
  const receive = { ...form, receiverMemberId, amount: Number(form.amount), refId: Number(form.refId) };
  return { ...receive, modified: true, rawMarker: serializeNodeSeekStardustReceive(receive) };
}

export function NodeSeekStardustPanel({
  initial,
  memberId,
  onSave,
  onClose
}: {
  initial?: Record<string, unknown>;
  memberId?: string;
  onSave: (form: StardustForm) => void;
  onClose: () => void;
}) {
  const [form, setForm] = useState(() => createStardustForm(initial));
  const update = (fields: Partial<StardustForm>) => setForm((current) => ({ ...current, ...fields }));
  return (
    <BuilderPanel
      expanded
      submit={{ label: '生成付款码', save: () => onSave(form), fallback: '收款卡片不正确' }}
      footer={<p className="hint">生成卡片不会扣款，也不会发出网络请求。</p>}
      title="Stardust 收款卡片"
      onClose={onClose}
    >
      <label className="tiptap-field">
        收款人
        <EditorInput disabled value={memberId || '账号待确认'} />
      </label>
      <label className="tiptap-field">
        数额
        <EditorInput
          inputMode="numeric"
          value={form.amount}
          onChange={(event) => update({ amount: event.target.value })}
        />
      </label>
      <label className="tiptap-field">
        Ref ID
        <EditorInput
          inputMode="numeric"
          value={form.refId}
          onChange={(event) => update({ refId: event.target.value })}
        />
      </label>
      <label className="tiptap-field">
        备注
        <EditorInput value={form.description} onChange={(event) => update({ description: event.target.value })} />
      </label>
      <label className="tiptap-field check">
        <input type="checkbox" checked={form.oneTime} onChange={(event) => update({ oneTime: event.target.checked })} />
        一次性付款
      </label>
    </BuilderPanel>
  );
}
