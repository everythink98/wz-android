import type { NodeSeekStardustReceive, PendingNodeSeekPoll } from '@/domain/forum/structuredComposer';
import { AppDialog, type DialogButton } from '@/ui/controls/appDialog';

export function confirmTopicAction(
  signal: AbortSignal | null,
  title: string,
  message: string,
  confirmLabel: string,
  submit: () => void,
  onCancel?: () => void,
  style: DialogButton['style'] = 'destructive'
) {
  if (!signal) return onCancel?.();
  // Each dialog settles one decision and its diagnostic. The mutation handles competing dialogs.
  let pending = true;
  const settle = (action?: () => void) => {
    if (!pending) return;
    pending = false;
    action?.();
  };
  const cancel = () => settle(onCancel);
  AppDialog.confirm(
    title,
    message,
    { text: confirmLabel, style, onPress: () => settle(submit) },
    { signal, onDismiss: cancel }
  );
}

export function askTopicAction(
  signal: AbortSignal | null,
  title: string,
  message: string,
  label: string,
  style: DialogButton['style'] = 'destructive'
) {
  return signal ? AppDialog.ask(title, message, { text: label, style }, { signal }) : Promise.resolve(false);
}

export function confirmNodeSeekPollReplacement(signal: AbortSignal | null, poll: PendingNodeSeekPoll) {
  return askTopicAction(
    signal,
    '投票内容已修改',
    `“${poll.title}”已经分配过远端投票。NodeSeek 不支持修改远端投票；继续会创建一个新投票，旧投票会保留。`,
    '创建新投票',
    'default'
  );
}

export function confirmNodeSeekStardustPayment(
  signal: AbortSignal | null,
  receive: NodeSeekStardustReceive,
  receiverName: string
) {
  return askTopicAction(
    signal,
    '确认 Stardust 付款？',
    `收款人 ${receiverName} (#${receive.receiverMemberId})\n金额 ${receive.amount} Stardust\n\n付款提交后不可退回。`,
    '确认付款'
  );
}
