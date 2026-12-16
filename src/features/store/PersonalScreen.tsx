import { Bell, ChevronRight, CircleUserRound, Heart, ReceiptText, Ticket } from 'lucide-react-native';
import { ScrollView, Text, View } from 'react-native';
import { TouchableRipple } from 'react-native-paper';
import { AppButton } from '@/ui/controls/ButtonControls';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { useStore } from './StoreContext';
import { usePersonalWrite } from './personalWrite';
import { createPersonalStyles } from './personalStyles';

const sections = [
  { kind: 'orders', label: '我的订单', icon: ReceiptText },
  { kind: 'favorites', label: '我的收藏', icon: Heart },
  { kind: 'coupons', label: '优惠券', icon: Ticket },
  { kind: 'messages', label: '系统消息', icon: Bell }
] as const;

export function PersonalScreen() {
  const { styles, theme } = useReaderThemeStyles(createPersonalStyles);
  const { user, open, connect, disconnect } = useStore();
  const { run, pending } = usePersonalWrite();
  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <View style={styles.account}>
        <View style={styles.identity}>
          <View style={styles.avatar}>
            {user ? (
              <Text style={styles.initial} accessible={false}>
                {Array.from(user.username)[0]?.toUpperCase()}
              </Text>
            ) : (
              <CircleUserRound size={26} strokeWidth={1.6} color={theme.muted} accessible={false} />
            )}
          </View>
          <View style={styles.identityText}>
            <Text style={styles.accountName}>{user ? '@' + user.username : '尚未连接士多'}</Text>
            <Text style={styles.accountCaption}>
              {user ? '已连接' + (user.trustLevel === undefined ? '' : ' · TL' + user.trustLevel) : '使用 L 站账号授权'}
            </Text>
          </View>
        </View>
        {user ? (
          <AppButton
            label="断开连接"
            variant="ghost"
            style={styles.action}
            loading={Boolean(pending)}
            onPress={() =>
              run({
                id: 'disconnect',
                confirm: {
                  title: '断开士多连接？',
                  message: '仅移除本机的士多授权，不影响 L 站和 LDC 的登录状态。',
                  label: '断开'
                },
                send: disconnect,
                unknown: '未能确认是否已断开，请重新检查连接状态'
              })
            }
          />
        ) : (
          <AppButton label="连接士多" style={styles.action} variant="solid" onPress={connect} />
        )}
      </View>
      {sections.map(({ kind, label, icon: Icon }) => (
        <TouchableRipple
          key={kind}
          accessibilityRole="button"
          accessibilityLabel={label}
          onPress={() => open({ kind })}
        >
          <View style={styles.menuRow}>
            <Icon size={21} color={theme.accent} strokeWidth={1.8} accessible={false} />
            <View style={styles.menuContent}>
              <Text style={styles.menuLabel}>{label}</Text>
              <ChevronRight size={18} color={theme.muted} accessible={false} />
            </View>
          </View>
        </TouchableRipple>
      ))}
    </ScrollView>
  );
}
