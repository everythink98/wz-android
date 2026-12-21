import { useLayoutEffect, useRef, useState } from 'react';
import { ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import type { YaohuoTopicOperation, YaohuoOperationResult } from '@/domain/forum/yaohuoTopicManagement';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { createUiTypography, readerRadii, type ReaderStyleSettings, type ReaderTheme } from '@/ui/theme/tokens';
import { AppButton } from './ButtonControls';
import { ModalSheetFrame, ModalSheetHeader } from './ModalSheetFrame';

type Phase = 'confirm' | 'password' | 'rejected' | 'sending' | 'not-sent' | 'unknown' | 'verification-lost';
type Completed = Exclude<YaohuoOperationResult, 'not-sent' | 'password' | 'unknown' | 'verification-lost'>;

export function YaohuoTopicOperationSheet({
  target,
  title,
  onSubmit,
  onComplete,
  onClose
}: {
  target: YaohuoTopicOperation;
  title?: string;
  onSubmit: (password: string | undefined, signal: AbortSignal) => Promise<YaohuoOperationResult>;
  onComplete: (status: Completed) => void;
  onClose: (uncertain: boolean) => void;
}) {
  const { styles, theme } = useReaderThemeStyles(operationStyles);
  const editing = target.kind === 'edit';
  const deleting = !editing && target.action.kind === 'del';
  const label = editing ? '编辑帖子' : target.action.label;
  const confirm = editing ? '验证密码' : deleting ? '确认删除' : '确认结束';
  const [phase, setPhase] = useState<Phase>(editing ? 'password' : 'confirm');
  const [password, setPassword] = useState('');
  const request = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => request.current?.abort(), []);
  const asking = phase === 'password' || phase === 'rejected';
  const busy = phase === 'sending';
  const unknown = phase === 'unknown' || phase === 'verification-lost';
  const finished = unknown || phase === 'not-sent';
  const disabled = busy || finished || (asking && !password);
  const close = () => {
    if (!request.current) onClose(unknown);
  };
  const submit = async () => {
    if (request.current || disabled) return;
    const controller = new AbortController();
    request.current = controller;
    setPhase('sending');
    setPassword('');
    try {
      const result = await onSubmit(asking ? password : undefined, controller.signal);
      if (controller.signal.aborted) return;
      if (result === 'password') setPhase(asking ? 'rejected' : 'password');
      else if (result === 'not-sent' || result === 'unknown' || result === 'verification-lost') setPhase(result);
      else onComplete(result);
    } catch {
      if (!controller.signal.aborted) setPhase('unknown');
    } finally {
      request.current = null;
    }
  };
  return (
    <ModalSheetFrame visible backdropLabel="关闭操作" onRequestClose={close}>
      <ModalSheetHeader title={label} closeLabel="关闭" closeDisabled={busy} onClose={close} />
      <ScrollView
        keyboardShouldPersistTaps="handled"
        overScrollMode="never"
        style={styles.content}
        contentContainerStyle={styles.stack}
      >
        {title ? <Text style={styles.title}>{title}</Text> : null}
        {finished ? (
          <Text accessibilityRole="alert" style={styles.error}>
            {phase === 'not-sent'
              ? '操作未发送，请检查账号和网络后重新打开。'
              : phase === 'verification-lost'
                ? '妖火验证后仍要求输入密码，本次验证未生效。请关闭后重新打开。'
                : editing
                  ? '暂时无法确认验证结果，请关闭后重新打开编辑。'
                  : '暂时无法确认操作结果。关闭后将刷新帖子，请核对后再操作。'}
          </Text>
        ) : (
          <>
            <Text style={styles.message}>
              {editing
                ? '妖火要求验证密码，验证后将读取帖子内容。'
                : deleting
                  ? '删除后可能无法恢复，确定要删除这篇帖子吗？'
                  : '结束后将无法继续回复，确定要结束这篇帖子吗？'}
            </Text>
            {asking ? (
              <>
                {phase === 'rejected' ? (
                  <Text accessibilityRole="alert" style={styles.error}>
                    验证未通过，请检查密码。
                  </Text>
                ) : null}
                <TextInput
                  accessibilityLabel="妖火密码"
                  placeholder="请输入妖火密码"
                  placeholderTextColor={theme.muted}
                  secureTextEntry
                  autoComplete="off"
                  importantForAutofill="no"
                  autoCapitalize="none"
                  autoCorrect={false}
                  style={styles.input}
                  value={password}
                  onChangeText={setPassword}
                />
              </>
            ) : null}
          </>
        )}
        <View style={styles.buttons}>
          <AppButton
            style={styles.button}
            label={finished ? '知道了' : '取消'}
            size="lg"
            disabled={busy}
            onPress={close}
          />
          {!finished ? (
            <AppButton
              style={styles.button}
              label={confirm}
              size="lg"
              variant={editing ? 'primary' : 'danger'}
              disabled={disabled}
              loading={busy}
              onPress={() => void submit()}
            />
          ) : null}
        </View>
      </ScrollView>
    </ModalSheetFrame>
  );
}

function operationStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const ui = createUiTypography(settings);
  return StyleSheet.create({
    content: { flexShrink: 1 },
    stack: { gap: 14 },
    title: ui.weightedText('600', theme.ink, 16, 24),
    message: ui.text(theme.muted, 14, 21),
    error: ui.text(theme.danger, 14, 21),
    input: {
      ...ui.text(theme.ink, 16),
      paddingHorizontal: 14,
      paddingVertical: 12,
      borderWidth: 1,
      borderColor: theme.line,
      borderRadius: readerRadii.control,
      minHeight: 48
    },
    buttons: { flexDirection: 'row', gap: 12, paddingTop: 4 },
    button: { flex: 1 }
  });
}
