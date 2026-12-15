import { MoreUtilityPanels } from '@/features/more/components/MoreUtilityPanels';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { createSafeAreaMetrics, createVisualMoreUtilityCapabilities, noop, noStyles } from '../../scenarioFixtures';
import type { VisualScenarioDefinition } from '../../types';

function BackupScenario() {
  const { settings } = useReaderThemeStyles(noStyles);
  return (
    <SafeAreaProvider initialMetrics={createSafeAreaMetrics()}>
      <MoreUtilityPanels
        runtime={createVisualMoreUtilityCapabilities(settings)}
        contentSourcesExpanded={false}
        onContentSourcesExpandedChange={noop}
      />
    </SafeAreaProvider>
  );
}

export const dataVisualScenarios: readonly VisualScenarioDefinition[] = [
  {
    capabilityIds: ['DATA-01'],
    id: 'data.reader.persistence',
    kind: 'non-visual',
    note: 'ReaderData 写入排队、失败回滚和旧保存结算是后台语义；可见结果由 Library 生产 Screen 独立覆盖。',
    tags: ['data', 'reader-data', 'persistence'],
    title: 'ReaderData 持久化与回滚'
  },
  {
    capabilityIds: ['DATA-02'],
    id: 'data.reader.migration',
    kind: 'non-visual',
    note: '存储 key、v2 迁移、3 秒读取上限和迟到结果隔离不对应独立 App 页面。',
    tags: ['data', 'migration', 'storage'],
    title: 'ReaderData 迁移与读取时序'
  },
  {
    capabilityIds: ['DATA-03'],
    id: 'data.backup.entry',
    kind: 'rendered',
    tags: ['data', 'backup', 'app-framing'],
    title: '备份 / 恢复·App 入口',
    render: () => <BackupScenario />
  },
  {
    capabilityIds: ['DATA-03'],
    id: 'data.backup.system-picker',
    kind: 'device-only',
    note: '画廊只渲染 App 内的备份入口与忙碌语义；系统文件选择、导出与分享不模拟。',
    tags: ['data', 'backup', 'file-picker', 'system-ui'],
    title: '备份 / 恢复·系统文件选择'
  }
];
