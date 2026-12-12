import type { NodeSeekStardustReceive, PendingNodeSeekPoll } from '@/domain/forum/structuredComposer';
import { Alert, type AlertButton } from 'react-native';

export function confirmTopicAction(
  title: string,
  message: string,
  confirmLabel: string,
  submit: () => void,
  onCancel?: () => void,
  style: AlertButton['style'] = 'destructive'
) {
  // Each dialog settles one decision and its diagnostic. The mutation handles competing dialogs.
  let pending = true;
  const settle = (action?: () => void) => {
    if (!pending) return;
    pending = false;
    action?.();
  };
  const cancel = () => settle(onCancel);
  Alert.alert(
    title,
    message,
    [
      {
        text: '取消',
        style: 'cancel',
        onPress: cancel
      },
      {
        text: confirmLabel,
        style,
        onPress: () => settle(submit)
      }
    ],
    {
      cancelable: true,
      onDismiss: cancel
    }
  );
}

export function askTopicAction(
  title: string,
  message: string,
  label: string,
  style: AlertButton['style'] = 'destructive'
) {
  return new Promise<boolean>((resolve) =>
    confirmTopicAction(
      title,
      message,
      label,
      () => resolve(true),
      () => resolve(false),
      style
    )
  );
}

export function confirmNodeSeekPollReplacement(poll: PendingNodeSeekPoll) {
  return askTopicAction(
    '投票内容已修改',
    `“${poll.title}”已经分配过远端投票。NodeSeek 不支持修改远端投票；继续会创建一个新投票，旧投票会保留。`,
    '创建新投票',
    'default'
  );
}

export function confirmNodeSeekStardustPayment(receive: NodeSeekStardustReceive, receiverName: string) {
  return askTopicAction(
    '确认 Stardust 付款？',
    `收款人 ${receiverName} (#${receive.receiverMemberId})\n金额 ${receive.amount} Stardust\n\n付款提交后不可退回。`,
    '确认付款'
  );
}
