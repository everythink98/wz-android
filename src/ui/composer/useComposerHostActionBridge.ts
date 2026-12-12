import { useCallback, useRef, type RefObject } from 'react';
import { readRecentYaohuoEmoji, rememberYaohuoEmoji } from '@/platform/storage/composerPreferences';
import { normalizeYaohuoEmoji, type YaohuoEmoji, type YaohuoMention } from '@/domain/forum/yaohuoUbbDocument';
import type { LinuxDoPollCapabilities } from '@/domain/forum/linuxDoPoll';
import type { LinuxDoTemplate } from '@/domain/forum/topicComposer';
import type { ComposerIntent } from '@/domain/forum/structuredComposer';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { YAOHUO_FACE_ITEMS } from './expressionCatalogs';
import {
  MAX_COMPOSER_ACTION_ERROR_LENGTH,
  type ComposerHostActionRequest,
  type ComposerHostMessage
} from './structuredComposerBridge';

export type LinuxDoComposerServices = {
  onLoadLinuxDoPollCapabilities?: () => Promise<LinuxDoPollCapabilities>;
  onResolveLinuxDoUpload?: (shortUrl: string) => Promise<string>;
  onLoadLinuxDoTemplates?: () => Promise<LinuxDoTemplate[]>;
  onUseLinuxDoTemplate?: (id: string) => Promise<void>;
};

export type ComposerHostServices = LinuxDoComposerServices & {
  onLoadYaohuoEmoji?: (category: string, signal?: AbortSignal) => Promise<YaohuoEmoji[]>;
  onLoadYaohuoMentions?: (query: string, signal?: AbortSignal) => Promise<YaohuoMention[]>;
  onSelectYaohuoFace?: (face: string) => void;
};

export function useComposerHostActionBridge(
  input: ComposerHostServices & {
    site: ComposerIntent['site'];
    document: { readonly epoch: number };
    mountedRef: RefObject<boolean>;
    uploadAvailableRef: RefObject<boolean>;
    send: (message: ComposerHostMessage) => void;
  }
) {
  const services = useCommittedRef(input);
  const panelRead = useRef<AbortController | null>(null);
  const cancelPanelRead = useCallback(() => panelRead.current?.abort(), []);
  const beginHostAction = useCallback(
    (request: ComposerHostActionRequest) => {
      const service = services.current;
      const { action, data } = request;
      const requiresEpoch = action === 'prepare-panel' || action === 'upload-image' || action === 'upload-video';
      const legacyEpoch = requiresEpoch ? (data as { documentEpoch?: unknown } | undefined)?.documentEpoch : undefined;
      const requestedEpoch = request.documentEpoch ?? legacyEpoch;
      const epoch = service.document.epoch;
      if ((requestedEpoch ?? 0) !== epoch || !service.mountedRef.current) return;
      const current = () => epoch === service.document.epoch && service.mountedRef.current;
      const localEmoji = action === 'load-yaohuo-emoji' && data === 'recent';
      const read =
        !localEmoji && (action === 'load-yaohuo-emoji' || action === 'load-yaohuo-mentions')
          ? new AbortController()
          : null;
      if (read) {
        cancelPanelRead();
        panelRead.current = read;
      }
      const reply = (result?: unknown, error?: string) => {
        if (!current()) return;
        if (read?.signal.aborted) {
          result = undefined;
          error = '面板已关闭';
        }
        service.send({
          type: 'COMMAND',
          payload: {
            name: 'host-action-result',
            requestId: request.requestId,
            ...(result === undefined ? {} : { result }),
            ...(error ? { error: error.slice(0, MAX_COMPOSER_ACTION_ERROR_LENGTH) } : {})
          }
        });
      };
      if (requiresEpoch && (requestedEpoch == null || (legacyEpoch !== undefined && legacyEpoch !== epoch))) {
        reply(undefined, '编辑文档已变化，请重新打开工具');
        return;
      }
      return {
        epoch,
        reply,
        finish() {
          if (read && panelRead.current === read) panelRead.current = null;
        },
        async runService() {
          switch (action) {
            case 'load-yaohuo-emoji':
            case 'remember-yaohuo-emoji': {
              if (service.site !== 'yaohuo' || (!localEmoji && !service.uploadAvailableRef.current))
                throw new Error('表情面板已关闭');
              if (action === 'remember-yaohuo-emoji') {
                const emoji = normalizeYaohuoEmoji(data);
                if (!emoji) throw new Error('表情无效');
                await rememberYaohuoEmoji(emoji, current);
                return;
              }
              if (localEmoji) return readRecentYaohuoEmoji();
              if (typeof data !== 'string' || !service.onLoadYaohuoEmoji) throw new Error('表情分类无效');
              return service.onLoadYaohuoEmoji(data, read?.signal);
            }
            case 'load-yaohuo-mentions':
              if (
                service.site !== 'yaohuo' ||
                !service.onLoadYaohuoMentions ||
                !service.uploadAvailableRef.current ||
                typeof data !== 'string'
              )
                throw new Error('当前入口不支持提及用户');
              return service.onLoadYaohuoMentions(data.slice(0, 20), read?.signal);
            case 'select-yaohuo-face':
              if (
                service.site !== 'yaohuo' ||
                !service.onSelectYaohuoFace ||
                !service.uploadAvailableRef.current ||
                typeof data !== 'string' ||
                !YAOHUO_FACE_ITEMS.some((item) => item.value === data)
              )
                throw new Error('经典表情无效');
              service.onSelectYaohuoFace(data);
              return;
            case 'resolve-linuxdo-upload': {
              if (service.site !== 'linuxdo' || !service.onResolveLinuxDoUpload)
                throw new Error('当前入口不支持图片地址解析');
              const shortUrl = (data as { shortUrl?: unknown } | undefined)?.shortUrl;
              if (typeof shortUrl !== 'string') throw new Error('图片短地址不正确');
              return { url: await service.onResolveLinuxDoUpload(shortUrl) };
            }
            case 'load-linuxdo-templates':
              if (!service.onLoadLinuxDoTemplates) throw new Error('当前入口不支持动态模板');
              return { templates: await service.onLoadLinuxDoTemplates() };
            case 'load-linuxdo-poll-capabilities':
              if (!service.onLoadLinuxDoPollCapabilities) throw new Error('当前入口不支持 LinuxDo 投票配置');
              return service.onLoadLinuxDoPollCapabilities();
            case 'use-linuxdo-template': {
              if (!service.onUseLinuxDoTemplate) throw new Error('当前入口不支持动态模板');
              const id = String((data as { id?: unknown } | undefined)?.id || '').trim();
              if (!id) throw new Error('模板 id 不正确');
              await service.onUseLinuxDoTemplate(id);
              return { used: true };
            }
            default:
              throw new Error('当前入口不支持此操作');
          }
        }
      };
    },
    [cancelPanelRead, services]
  );
  return { beginHostAction, cancelPanelRead };
}
