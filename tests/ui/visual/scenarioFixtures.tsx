import type { ReactElement } from 'react';
import type { Source, Topic } from '@/domain/forum/models';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import type { MoreUtilityCapabilities } from '@/features/more/components/MoreUtilityPanels';
import type { ReaderStyleSettings } from '@/ui/theme/tokens';
import type { VisualScenarioDefinition } from './types';

export const VISUAL_FIXED_TIME = '2026-08-29T08:00:00.000Z';
export const ALL_VISUAL_SOURCES: readonly Source[] = ['v2ex', 'linuxdo', 'nodeseek', 'yaohuo'];

export const noop = () => undefined;
export const noopAsync = async () => undefined;
export const noStyles = () => null;

export function createSafeAreaMetrics(width = 390, height = 844) {
  return {
    frame: { x: 0, y: 0, width, height },
    insets: { top: 0, right: 0, bottom: 0, left: 0 }
  };
}

export function createVisualMoreUtilityCapabilities(settings: ReaderStyleSettings): MoreUtilityCapabilities {
  return {
    library: { open: noop },
    backup: { readerStatus: 'ready', operation: 'idle', exportFile: noop, importFile: noop },
    diagnostics: { busy: false, exportLog: noop },
    proxy: { summary: '跟随系统', open: noop },
    settings: {
      value: { ...createEmptyReaderData().settings, ...settings },
      visible: false,
      changeVisible: noop,
      update: noop
    }
  };
}

export function createVisualTopic(overrides: Partial<Topic> & { id: string; source: Source }): Topic {
  const { id, source, ...rest } = overrides;
  return {
    author: '示例作者',
    createdAt: VISUAL_FIXED_TIME,
    id,
    replyCount: 3,
    source,
    title: `${source} 主题 ${id}`,
    url: `https://visual.invalid/${source}/${id}`,
    ...rest
  };
}

export function createRenderedVisualScenario(
  domainTag: string,
  id: string,
  title: string,
  capabilityIds: VisualScenarioDefinition['capabilityIds'],
  tags: readonly string[],
  render: () => ReactElement
): VisualScenarioDefinition {
  return {
    capabilityIds,
    id,
    kind: 'rendered',
    tags: [domainTag, ...tags],
    title,
    render
  };
}
