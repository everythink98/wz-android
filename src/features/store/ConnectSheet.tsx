import * as WebBrowser from 'expo-web-browser';
import { useState } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { CheckSquare2, Square } from 'lucide-react-native';
import { STORE_ORIGIN } from '@/domain/store/store';
import { AppButton } from '@/ui/controls/ButtonControls';
import { ModalSheetFrame, ModalSheetHeader } from '@/ui/controls/ModalSheetFrame';
import { openHttpUrl } from '@/ui/navigation/openHttpUrl';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { createPersonalStyles } from './personalStyles';
import { useStoreOwner } from './StoreContext';
import { useStoreRouteRuntime } from './StoreRouteRuntime';

export function ConnectSheet({ page }: { page: string }) {
  const { session, accountAction, notify } = useStoreRouteRuntime();
  const { confirmed, dismissPrompt, confirm, checkAccount } = useStoreOwner();
  const [agreed, setAgreed] = useState(false);
  const { styles, theme } = useReaderThemeStyles(createPersonalStyles);
  const AgreementIcon = agreed ? CheckSquare2 : Square;
  const busy = session.isVerifying || session.loggingOut || session.status === 'authorizing';
  const cancel = () => dismissPrompt('cancel');
  return (
    <ModalSheetFrame visible backdropLabel="暂不连接" onRequestClose={cancel}>
      <ModalSheetHeader title="连接 LD 士多" closeLabel="关闭连接提示" onClose={cancel} />
      <ScrollView contentContainerStyle={styles.detail}>
        <Text style={styles.body}>连接后可搜索、收藏、领券和兑换商品。你也可以先逛逛，稍后在「我的士多」里连接。</Text>
        {confirmed ? (
          <>
            <Text style={styles.caption}>
              使用 L 站账号 @{session.currentUser?.username} 授权，阅坛会在本机加密保存士多登录凭据。支付由 LDC
              收银台处理。
            </Text>
            <View style={styles.heading}>
              <Pressable
                accessibilityRole="checkbox"
                accessibilityState={{ checked: agreed }}
                accessibilityLabel="我已阅读并同意"
                onPress={() => setAgreed(!agreed)}
                style={styles.agreement}
              >
                <AgreementIcon accessible={false} color={agreed ? theme.accent : theme.muted} size={22} />
                <Text style={styles.body}>我已阅读并同意</Text>
              </Pressable>
              <Pressable
                accessibilityRole="link"
                style={({ pressed }) => [styles.action, pressed && styles.termsPressed]}
                onPress={() => openHttpUrl(STORE_ORIGIN + '/docs/terms', notify, WebBrowser.openBrowserAsync)}
              >
                <Text style={styles.emphasis}>《士多服务条款》</Text>
              </Pressable>
            </View>
          </>
        ) : null}
        <AppButton
          label={accountAction.label}
          variant="solid"
          style={styles.action}
          disabled={!!busy || (confirmed && !agreed)}
          onPress={confirmed ? confirm : () => checkAccount(page)}
        />
        <AppButton label="先逛逛" style={styles.action} variant="ghost" onPress={() => dismissPrompt('browse')} />
      </ScrollView>
    </ModalSheetFrame>
  );
}
