import * as WebBrowser from 'expo-web-browser';
import { useState } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { Checkbox } from 'react-native-paper';
import { STORE_ORIGIN } from '@/domain/store/store';
import { AppButton } from '@/ui/controls/ButtonControls';
import { ModalSheetFrame, ModalSheetHeader } from '@/ui/controls/ModalSheetFrame';
import { openHttpUrl } from '@/ui/navigation/openHttpUrl';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { createPersonalStyles } from './personalStyles';
import { storeAccountActionLabel, useStoreRouteRuntime } from './StoreRouteRuntime';

export function ConnectSheet({
  confirmed,
  skip,
  confirm
}: {
  confirmed: boolean;
  skip: () => void;
  confirm: () => void;
}) {
  const { session, notify } = useStoreRouteRuntime();
  const [agreed, setAgreed] = useState(false);
  const { styles, theme } = useReaderThemeStyles(createPersonalStyles);
  const busy = session.isVerifying || session.loggingOut || session.status === 'authorizing';
  return (
    <ModalSheetFrame visible backdropLabel="暂不连接" onRequestClose={skip}>
      <ModalSheetHeader title="连接 LD 士多" closeLabel="关闭连接提示" onClose={skip} />
      <ScrollView contentContainerStyle={styles.detail}>
        <Text style={styles.body}>连接后可搜索、收藏、领券和兑换商品。你也可以先逛逛，稍后在「我的士多」里连接。</Text>
        {confirmed ? (
          <>
            <Text style={styles.caption}>
              使用 L 站账号 @{session.currentUser?.username} 授权，阅坛会在本机加密保存士多登录凭据。支付由 LDC
              收银台处理。
            </Text>
            <View style={styles.heading}>
              <Checkbox.Item
                label="我已阅读并同意"
                position="leading"
                status={agreed ? 'checked' : 'unchecked'}
                onPress={() => setAgreed(!agreed)}
                labelStyle={styles.body}
                color={theme.accent}
              />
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
          label={confirmed ? '使用 L 站账号连接' : storeAccountActionLabel(session)}
          variant="solid"
          style={styles.action}
          disabled={!!busy || (confirmed && !agreed)}
          onPress={confirm}
        />
        <AppButton label="先逛逛" style={styles.action} variant="ghost" onPress={skip} />
      </ScrollView>
    </ModalSheetFrame>
  );
}
