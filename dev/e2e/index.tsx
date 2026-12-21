import 'react-native-gesture-handler';
import { useState } from 'react';
import { Button, Text, View } from 'react-native';
import { registerRootComponent } from 'expo';
import './installTransport';
import { VisualGalleryApp } from '../visual-gallery/VisualGalleryApp';
import { PrivateConversation } from './PrivateConversation';
import App from '../../App';

function OfflineReader() {
  const [mode, setMode] = useState<'guest' | 'gallery' | 'conversation'>();
  if (mode === 'gallery') return <VisualGalleryApp />;
  if (mode === 'guest') return <App />;
  if (mode === 'conversation') return <PrivateConversation />;
  return (
    <View style={{ flex: 1, justifyContent: 'center', backgroundColor: 'white', padding: 32, gap: 20 }}>
      <Text accessibilityRole="header" style={{ color: '#141920', fontSize: 24 }}>
        阅坛离线验收
      </Text>
      <Text style={{ color: '#303846' }}>仅使用本机样本，禁止登录和提交真实数据。重新启动测试版可返回此页。</Text>
      <Button title="游客首页" onPress={() => setMode('guest')} />
      <Button title="私信与主题" onPress={() => setMode('conversation')} />
      <Button title="视觉画廊" onPress={() => setMode('gallery')} />
    </View>
  );
}

registerRootComponent(OfflineReader);
