import { Text, View } from 'react-native';
import type { DiscoursePostPolicy } from '@/domain/forum/discoursePolicy';
import { AppButton } from '@/ui/controls/ButtonControls';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { createDiscoursePolicyPanelStyles } from './styles';

export function DiscoursePolicyPanel({
  policy,
  busy = false,
  disabled = false,
  error,
  status,
  onSetAcceptance
}: {
  policy: DiscoursePostPolicy;
  busy?: boolean;
  disabled?: boolean;
  error?: string;
  status?: string;
  onSetAcceptance: (accepted: boolean) => void;
}) {
  const { styles } = useReaderThemeStyles(createDiscoursePolicyPanelStyles);
  return (
    <View style={styles.section} testID={`discourse-policy-${policy.postId}`}>
      <Text style={styles.title} accessibilityRole="header">
        阅读确认
      </Text>
      <Text style={policy.accepted ? styles.confirmed : styles.text} accessibilityLiveRegion="polite">
        {policy.accepted ? '已确认阅读当前版本' : policy.revoked ? '已撤销阅读确认' : '尚未确认阅读当前版本'}
      </Text>
      {policy.canAccept ? (
        <View style={styles.actions}>
          <AppButton
            compact
            label={busy ? '正在提交…' : policy.acceptLabel}
            accessibilityLabel={policy.acceptLabel}
            loading={busy}
            variant="primary"
            disabled={disabled || busy}
            onPress={() => onSetAcceptance(true)}
          />
        </View>
      ) : null}
      {policy.canRevoke ? (
        <View style={styles.actions}>
          <AppButton
            compact
            label={busy ? '正在提交…' : policy.revokeLabel || '撤销阅读确认'}
            accessibilityLabel={policy.revokeLabel || '撤销阅读确认'}
            loading={busy}
            disabled={disabled || busy}
            onPress={() => onSetAcceptance(false)}
          />
        </View>
      ) : null}
      {!policy.accepted && !policy.canAccept && !policy.canRevoke ? (
        <Text style={styles.text}>原站当前未开放此账号的确认操作。</Text>
      ) : null}
      {status ? (
        <Text style={styles.text} accessibilityLiveRegion="polite">
          {status}
        </Text>
      ) : null}
      {error ? (
        <Text style={styles.error} accessibilityLiveRegion="polite">
          {error}
        </Text>
      ) : null}
    </View>
  );
}
