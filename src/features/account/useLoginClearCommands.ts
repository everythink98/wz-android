import { useCallback, type RefObject } from 'react';
import type { WebView } from 'react-native-webview';
import { errorMessage } from '@/platform/network/errors';

export function useLoginClearCommands({
  clearLoginState,
  notify,
  resetLinuxDoLevelState,
  resetLinuxDoWebView,
  webViewRef
}: {
  clearLoginState: (site: 'linuxdo' | 'nodeseek') => Promise<boolean>;
  notify: (message: string) => void;
  resetLinuxDoLevelState: () => void;
  resetLinuxDoWebView: () => void;
  webViewRef: RefObject<WebView | null>;
}) {
  const clearLogin = useCallback(async () => {
    try {
      if (!(await clearLoginState('nodeseek'))) return;
      webViewRef.current?.reload();
      notify('已清除 NodeSeek 登录 Cookie，访问验证 Cookie 保持不变。');
    } catch (error) {
      notify(errorMessage(error));
    }
  }, [clearLoginState, notify, webViewRef]);

  const clearLinuxDoCookie = useCallback(async () => {
    try {
      if (!(await clearLoginState('linuxdo'))) return;
      resetLinuxDoLevelState();
      resetLinuxDoWebView();
      notify('已清除 linux.do 登录 Cookie，访问验证 Cookie 保持不变。');
    } catch (error) {
      notify(errorMessage(error));
    }
  }, [clearLoginState, notify, resetLinuxDoLevelState, resetLinuxDoWebView]);

  return { clearLogin, clearLinuxDoCookie };
}
