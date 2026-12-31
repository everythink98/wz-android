import 'react-native-gesture-handler';
import { useState } from 'react';
import { Button, Text, View } from 'react-native';
import { registerRootComponent } from 'expo';
import './installTransport';
import { registerNewTopicTask } from '@/platform/android/newTopicBackground';
import { VisualGalleryApp } from '../visual-gallery/VisualGalleryApp';
import { LinuxDoNewTopics } from './LinuxDoNewTopics';
import { NodeSeekFloors } from './NodeSeekFloors';
import { DownloadPreview } from './DownloadPreview';
import { PrivateConversation } from './PrivateConversation';
import { UploadEdit } from './UploadEdit';
import { AudioSwitch } from './AudioSwitch';
import { ImagePreview } from './ImagePreview';
import App from '../../App';

function OfflineReader() {
  const [mode, setMode] = useState<
    | 'guest'
    | 'gallery'
    | 'conversation'
    | 'new-topics'
    | 'ns-floors'
    | 'download'
    | 'rich'
    | 'source'
    | 'audio'
    | 'preview'
  >();
  if (mode === 'preview') return <ImagePreview />;
  if (mode === 'audio') return <AudioSwitch />;
  if (mode === 'rich' || mode === 'source') return <UploadEdit mode={mode} onClose={() => setMode(undefined)} />;
  if (mode === 'download') return <DownloadPreview />;
  if (mode === 'ns-floors') return <NodeSeekFloors />;
  if (mode === 'new-topics') return <LinuxDoNewTopics />;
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
      <Button title="新帖累计" onPress={() => setMode('new-topics')} />
      <Button title="多页楼层" onPress={() => setMode('ns-floors')} />
      <Button title="更新预览" onPress={() => setMode('download')} />
      <Button title="私信与主题" onPress={() => setMode('conversation')} />
      <Button title="视觉画廊" onPress={() => setMode('gallery')} />
      <View style={{ flexDirection: 'row', justifyContent: 'space-evenly' }}>
        <Button title="音轨切换" onPress={() => setMode('audio')} />
        <Button title="图片预览" onPress={() => setMode('preview')} />
      </View>
      <View style={{ flexDirection: 'row', justifyContent: 'space-evenly' }}>
        <Button title="插图富文本" onPress={() => setMode('rich')} />
        <Button title="插图源码" onPress={() => setMode('source')} />
      </View>
    </View>
  );
}

registerNewTopicTask();
registerRootComponent(OfflineReader);
