import { Alert } from 'react-native';
import type { PendingNodeSeekPoll, NodeSeekStardustReceive } from '@/domain/forum/structuredComposer';

export function confirmTopicAction(
  title: string,
  message: string,
  confirmLabel: string,
  submit: () => void,
  onCancel?: () => void
) {
  let phase: 'pending' | 'consumed' = 'pending';
  const cancel = () => {
    if (phase === 'consumed') return;
    phase = 'consumed';
    onCancel?.();
  };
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
        style: 'destructive',
        onPress: () => {
          if (phase === 'consumed') return;
          phase = 'consumed';
          submit();
        }
      }
    ],
    {
      cancelable: true,
      onDismiss: cancel
    }
  );
}

export function confirmNodeSeekPollReplacement(poll: PendingNodeSeekPoll) {
  return new Promise<boolean>((resolve) => {
    Alert.alert(
      '投票内容已修改',
      `“${poll.title}”已经分配过远端投票。NodeSeek 不支持修改远端投票；继续会创建一个新投票，旧投票会保留。`,
      [
        { text: '取消', style: 'cancel', onPress: () => resolve(false) },
        { text: '创建新投票', onPress: () => resolve(true) }
      ],
      { cancelable: true, onDismiss: () => resolve(false) }
    );
  });
}

export function confirmNodeSeekStardustPayment(receive: NodeSeekStardustReceive, receiverName: string) {
  return new Promise<boolean>((resolve) => {
    Alert.alert(
      '确认 Stardust 付款？',
      `收款人 ${receiverName} (#${receive.receiverMemberId})\n金额 ${receive.amount} Stardust\n\n付款提交后不可退回。`,
      [
        { text: '取消', style: 'cancel', onPress: () => resolve(false) },
        { text: '确认付款', style: 'destructive', onPress: () => resolve(true) }
      ],
      { cancelable: true, onDismiss: () => resolve(false) }
    );
  });
}
