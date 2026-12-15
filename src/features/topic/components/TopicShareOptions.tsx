import { ActivityIndicator } from 'react-native-paper';
import { useEffect, useRef, useState } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { Copy, Image, Share2, ChevronRight } from 'lucide-react-native';
import type { Topic } from '@/domain/forum/models';
import { sourceLabel } from '@/domain/forum/presentation';
import { errorMessage } from '@/platform/network/errors';
import { ModalSheetFrame, ModalSheetHeader } from '@/ui/controls/ModalSheetFrame';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { createTopicShareOptionsStyles } from '../shareStyles';

type ShareActivity =
  { phase: 'idle' } | { phase: 'acquiring-controller' } | { phase: 'in-flight'; controller: AbortController };

export type TopicShareCopyResult = 'copied' | 'skipped';

type ShareOwner = { lifetime: 'current' | 'retired'; activity: ShareActivity };
type ShareFeedback = 'copied' | { error: string } | null;

export function TopicShareOptions({
  topic,
  onClose,
  onShareLink,
  onCopyLink,
  onShareImage
}: {
  topic: Topic;
  onClose: () => void;
  onShareLink: (signal: AbortSignal) => Promise<unknown>;
  onCopyLink: () => Promise<TopicShareCopyResult> | TopicShareCopyResult;
  onShareImage?: () => void;
}) {
  const { styles, theme } = useReaderThemeStyles(createTopicShareOptionsStyles);
  const owner = useRef<ShareOwner>({ lifetime: 'current', activity: { phase: 'idle' } });
  const [busy, setBusy] = useState<'idle' | 'link' | 'copy'>('idle');
  const [feedback, setFeedback] = useState<ShareFeedback>(null);
  const showBusy = busy !== 'idle' && (busy !== 'copy' || feedback !== 'copied');
  const retire = () => {
    owner.current = { ...owner.current, lifetime: 'retired' };
    const { activity } = owner.current;
    if (activity.phase === 'in-flight') activity.controller.abort();
  };
  useEffect(() => {
    owner.current = { ...owner.current, lifetime: 'current' };
    return retire;
  }, []);
  const close = () => {
    retire();
    onClose();
  };
  const run = async (action: 'link' | 'copy') => {
    if (owner.current.activity.phase !== 'idle' || owner.current.lifetime !== 'current') return;
    owner.current = { ...owner.current, activity: { phase: 'acquiring-controller' } };
    const abort = new AbortController();
    owner.current = { ...owner.current, activity: { phase: 'in-flight', controller: abort } };
    setBusy(action);
    if (action === 'link' || feedback !== 'copied') setFeedback(null);
    try {
      if (action === 'link') await onShareLink(abort.signal);
      else {
        const result = await onCopyLink();
        if (owner.current.lifetime === 'current') setFeedback(result === 'copied' ? 'copied' : null);
      }
    } catch (cause) {
      if (owner.current.lifetime === 'current') setFeedback({ error: errorMessage(cause) });
    } finally {
      owner.current = { ...owner.current, activity: { phase: 'idle' } };
      if (owner.current.lifetime === 'current') setBusy('idle');
    }
  };
  const actions = [
    {
      key: 'link',
      label: '分享链接',
      description: '',
      icon: Share2,
      disabled: false,
      onPress: () => void run('link')
    },
    {
      key: 'copy',
      label: '复制链接',
      description: '',
      icon: Copy,
      disabled: false,
      onPress: () => void run('copy')
    },
    {
      key: 'image',
      label: '生成长图',
      description: onShareImage ? '' : '正文加载后可生成',
      icon: Image,
      disabled: !onShareImage,
      onPress: () => {
        if (owner.current.lifetime === 'current' && owner.current.activity.phase === 'idle') onShareImage?.();
      }
    }
  ];
  return (
    <ModalSheetFrame visible keyboardAvoiding={false} backdropLabel="关闭分享" onRequestClose={close}>
      <ModalSheetHeader title="分享帖子" closeLabel="关闭分享" onClose={close} />
      <ScrollView overScrollMode="never" style={styles.content}>
        <View style={styles.topic}>
          <Text numberOfLines={2} style={styles.title}>
            {topic.title}
          </Text>
          <Text style={styles.source}>
            {sourceLabel(topic.source)}
            {topic.author ? ` · ${topic.author}` : ''}
          </Text>
        </View>
        {actions.map(({ key, label, description, icon: Icon, disabled, onPress }) => (
          <Pressable
            key={key}
            accessibilityRole="button"
            accessibilityLabel={label}
            accessibilityState={{ disabled: disabled || busy !== 'idle', busy: busy === key }}
            disabled={disabled || busy !== 'idle'}
            onPress={onPress}
            style={[styles.action, (disabled || (showBusy && busy !== key)) && styles.disabled]}
          >
            <View style={styles.icon}>
              {showBusy && busy === key ? (
                <ActivityIndicator color={theme.primary} />
              ) : (
                <Icon size={22} color={theme.primary} strokeWidth={1.8} />
              )}
            </View>
            <View style={styles.labelGroup}>
              <Text style={styles.label}>{label}</Text>
              {description ? <Text style={styles.description}>{description}</Text> : null}
            </View>
            <ChevronRight size={18} color={theme.muted} />
          </Pressable>
        ))}
        {feedback === 'copied' ? (
          <Text accessibilityLiveRegion="polite" style={styles.feedback}>
            链接已复制
          </Text>
        ) : feedback?.error ? (
          <Text accessibilityRole="alert" style={styles.error}>
            {feedback.error}
          </Text>
        ) : null}
      </ScrollView>
    </ModalSheetFrame>
  );
}
