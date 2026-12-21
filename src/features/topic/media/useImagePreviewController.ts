import { sameMediaSequence } from './mediaSequence';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { PixelRatio } from 'react-native';
import type { ForumImagePreviewDescriptor } from '@/domain/forum/forumContentMedia';
import { isHttpOrHttpsUrl } from '@/platform/media/imageRequestSource';
import { isLinuxDoPacketCover } from '@/domain/forum/linuxDoPacket';
import type { DisplayedPacketCover } from '@/platform/media/linuxDoPacketDocument';
import {
  imagePreviewItemAt,
  imagePreviewListFromCatalog,
  prepareImagePreviewCatalog,
  projectImagePreviewCatalog,
  type ImagePreviewCatalog,
  type ImagePreviewList,
  type OpenImagePreview,
  type PreparedImagePreviewCatalog
} from '@/platform/media/imagePreviewCatalog';
import { errorMessage } from '@/platform/network/errors';
import { saveImageUriToLibrary } from '@/platform/media/imageSave';
import { useForumMediaRequestContext } from '@/platform/media/mediaSessionEpoch';
import type { ForumMediaRequestContext } from '@/platform/media/mediaRequestContext';
import type { Source } from '@/domain/forum/models';
import type { MediaReferrerContext } from '@/domain/forum/mediaReferrer';
import { beginDiagnosticTrace, finishDiagnosticTrace, markDiagnosticStage } from '@/platform/diagnostics/diagnostics';
import { normalizeDiagnosticReason } from '@/platform/diagnostics/diagnosticPolicy';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';

export function useImagePreviewController({
  beforeSave,
  contentSource,
  contentWidth,
  mediaReferrer,
  nodeSeekMediaUserAgent,
  notify,
  scope
}: {
  beforeSave: () => Promise<void>;
  contentSource: Source | null;
  contentWidth: number;
  mediaReferrer?: MediaReferrerContext;
  nodeSeekMediaUserAgent?: string;
  notify: (message: string) => void;
  scope: string | null;
}) {
  const [selection, setSelection] = useState<{ scope: string; gallery: ImagePreviewList } | null>(null);
  const imagePreview = selection && selection.scope === scope ? selection.gallery : null;
  const currentScope = useCommittedRef(scope);
  useEffect(() => {
    setSelection((current) => (current?.scope === scope ? current : null));
  }, [scope]);
  const catalogSessionContext = useForumMediaRequestContext(contentSource);
  const catalogMediaContext = useMemo<ForumMediaRequestContext>(
    () => (mediaReferrer ? { ...catalogSessionContext, referrer: mediaReferrer } : catalogSessionContext),
    [catalogSessionContext, mediaReferrer]
  );
  const previewSessionContext = useForumMediaRequestContext(imagePreview?.contentSource);
  const previewMediaContext = useMemo(
    () =>
      imagePreview?.referrer ? { ...previewSessionContext, referrer: imagePreview.referrer } : previewSessionContext,
    [imagePreview?.referrer, previewSessionContext]
  );
  const saveRef = useRef<AbortController | null>(null);
  const currentPreview = useRef<{ imagePreview: ImagePreviewList; sessionIdentity: string } | null>(null);
  useLayoutEffect(() => {
    currentPreview.current = imagePreview && { imagePreview, sessionIdentity: previewMediaContext.sessionIdentity };
  }, [imagePreview, previewMediaContext.sessionIdentity]);
  const endPreview = useCallback(() => {
    // Reject a queued save even before React commits the new selection.
    currentPreview.current = null;
    const save = saveRef.current;
    saveRef.current = null;
    save?.abort();
  }, [currentPreview]);
  useLayoutEffect(() => endPreview, [endPreview, previewMediaContext.sessionIdentity, scope]);
  const catalogRegistrationRef = useRef<{
    catalog: ImagePreviewCatalog;
    descriptors: readonly ForumImagePreviewDescriptor[];
    mediaRevision: string;
    prepared: PreparedImagePreviewCatalog;
    scope: string | null;
  } | null>(null);
  const catalogMediaContextRef = useCommittedRef(catalogMediaContext);
  const mediaRevision = [
    catalogMediaContext.contentSource || '',
    catalogMediaContext.sessionIdentity,
    catalogMediaContext.referrer?.documentUrl || '',
    catalogMediaContext.referrer?.documentPolicy || ''
  ].join('\n');
  const pixelRatio = PixelRatio.get();
  const registerImagePreviewDescriptors = useCallback(
    (descriptors: readonly ForumImagePreviewDescriptor[]) => {
      const current = catalogRegistrationRef.current;
      const canReusePrepared =
        current !== null &&
        sameMediaSequence(current.descriptors, descriptors) &&
        current.prepared.pixelRatio === pixelRatio &&
        current.prepared.contentWidth === contentWidth;
      if (canReusePrepared && current.mediaRevision === mediaRevision && current.scope === scope) {
        return;
      }
      const prepared = canReusePrepared
        ? current.prepared
        : prepareImagePreviewCatalog(descriptors, contentWidth, pixelRatio, current?.prepared);
      catalogRegistrationRef.current = {
        catalog: projectImagePreviewCatalog(prepared, catalogMediaContext),
        descriptors,
        mediaRevision,
        prepared,
        scope
      };
    },
    [catalogMediaContext, contentWidth, mediaRevision, pixelRatio, scope]
  );

  const openImagePreview = useCallback<OpenImagePreview>(
    (...tap) => {
      const owner = currentScope.current;
      if (!owner) return;
      const context = catalogMediaContextRef.current;
      const registration = catalogRegistrationRef.current;
      const catalog =
        registration?.scope === owner
          ? registration.catalog
          : {
              items: [],
              indexForUrl: () => undefined,
              referrer: context.referrer
            };
      const nextPreview = imagePreviewListFromCatalog(catalog, context.contentSource, ...tap);
      if (nextPreview.items.length > 0) {
        endPreview();
        setSelection({ scope: owner, gallery: nextPreview });
      }
    },
    [catalogMediaContextRef, currentScope, endPreview]
  );
  const closeImagePreview = useCallback(() => {
    endPreview();
    setSelection(null);
  }, [endPreview]);
  const selectPreviewImage = useCallback((index: number) => {
    setSelection((current) =>
      current
        ? {
            ...current,
            gallery: { ...current.gallery, index: Math.max(0, Math.min(index, current.gallery.items.length - 1)) }
          }
        : current
    );
  }, []);
  const savePreviewImage = useCallback(
    async (displayedCover?: DisplayedPacketCover) => {
      const trace = beginDiagnosticTrace('media', 'save-preview', {
        itemCount: imagePreview?.items.length || 0
      });
      if (
        !imagePreview?.items.length ||
        currentPreview.current?.imagePreview !== imagePreview ||
        currentPreview.current?.sessionIdentity !== previewMediaContext.sessionIdentity ||
        currentScope.current !== scope
      ) {
        markDiagnosticStage(trace, 'guard', { state: 'empty-preview' });
        finishDiagnosticTrace(trace, 'noop', { reason: 'not_ready' });
        return;
      }
      if (saveRef.current) {
        markDiagnosticStage(trace, 'guard', { state: 'busy' });
        finishDiagnosticTrace(trace, 'blocked', { reason: 'busy' });
        return;
      }
      const abortController = new AbortController();
      saveRef.current = abortController;
      const assertCurrent = () => {
        if (
          abortController.signal.aborted ||
          currentScope.current !== scope ||
          currentPreview.current?.sessionIdentity !== previewMediaContext.sessionIdentity
        ) {
          throw new Error('图片保存已取消');
        }
      };
      try {
        const item = imagePreviewItemAt(imagePreview, imagePreview.index) || imagePreview.items[0];
        let uri = item.originalUri;
        if (previewMediaContext.contentSource === 'linuxdo' && isLinuxDoPacketCover(uri)) {
          if (displayedCover?.cover !== uri) throw new Error('红包封面尚未就绪，请稍后重试。');
          uri = await displayedCover.readPng(abortController.signal);
        } else if (isHttpOrHttpsUrl(uri)) {
          await beforeSave();
          markDiagnosticStage(trace, 'guard', { state: 'network-ready' });
        }
        assertCurrent();
        const savedFormat = await saveImageUriToLibrary(
          uri,
          {
            mediaContext: previewMediaContext,
            nodeSeekUserAgent: nodeSeekMediaUserAgent,
            referrerPolicy: item.referrerPolicy,
            signal: abortController.signal,
            assertCurrent
          },
          trace
        );
        assertCurrent();
        markDiagnosticStage(trace, 'apply', { state: 'saved' });
        finishDiagnosticTrace(trace, 'success');
        notify(savedFormat === 'svg-as-png' ? 'SVG 已保存为 PNG 图片' : '图片已保存');
      } catch (error) {
        const reason = normalizeDiagnosticReason(error);
        finishDiagnosticTrace(trace, reason === 'permission_denied' ? 'blocked' : 'failure', { reason });
        if (!abortController.signal.aborted) notify(errorMessage(error));
      } finally {
        if (saveRef.current === abortController) saveRef.current = null;
      }
    },
    [beforeSave, currentPreview, currentScope, imagePreview, nodeSeekMediaUserAgent, notify, previewMediaContext, scope]
  );

  return {
    closeImagePreview,
    imagePreview,
    openImagePreview,
    registerImagePreviewDescriptors,
    savePreviewImage,
    selectPreviewImage
  };
}
