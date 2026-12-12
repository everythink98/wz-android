import { useLayoutEffect, useMemo } from 'react';
import { imageRequestHeadersForUrl } from '@/platform/media/imageRequestSource';
import { ForumContentAudio } from '@/ui/content/ForumContentAudio';
import {
  ForumContentVideo,
  type ForumContentMediaProps,
  type ForumContentMediaSource
} from '@/ui/content/ForumContentVideo';
import { StyleSheet } from 'react-native';
import { useTopicBodyMediaLease } from './TopicBodyMediaCoordinator';
import { useTopicAudioControl } from './TopicAudioSession';
import { linkDiagnosticRefs } from '@/platform/diagnostics/diagnosticPolicy';
import { ManagedTopicMediaImage } from './ManagedTopicMediaImage';

export function ManagedTopicContentVideo({
  poster,
  ...props
}: ForumContentMediaProps & { contentType?: 'hls'; poster?: string }) {
  const { admission } = useMediaAdmission('video', props);
  return (
    <ForumContentVideo
      {...props}
      admission={admission}
      poster={
        poster ? (
          <ManagedTopicMediaImage
            contentFit="contain"
            decorative
            kind="poster"
            mediaContext={props.mediaContext}
            nodeSeekMediaUserAgent={props.nodeSeekMediaUserAgent}
            referrerPolicy={props.referrerPolicy}
            src={poster}
            style={StyleSheet.absoluteFill}
          />
        ) : undefined
      }
    />
  );
}

export function ManagedTopicContentAudio({ boundarySpacing, theme, ...source }: ForumContentMediaProps) {
  const { admission, requestIdentity } = useMediaAdmission('audio', source);
  const control = useTopicAudioControl({ ...source, admission, id: requestIdentity });
  return <ForumContentAudio boundarySpacing={boundarySpacing} theme={theme} {...control} />;
}

function useMediaAdmission(
  kind: 'audio' | 'video',
  { src, mediaContext, nodeSeekMediaUserAgent, referrerPolicy }: ForumContentMediaSource
) {
  const requestIdentity = useMemo(() => {
    const headers = imageRequestHeadersForUrl(src, {
      mediaContext,
      nodeSeekUserAgent: nodeSeekMediaUserAgent,
      referrerPolicy
    });
    return `${kind}:${mediaContext.sessionIdentity}:${src}:referrer:${headers?.Referer || 'none'}`;
  }, [kind, mediaContext, nodeSeekMediaUserAgent, referrerPolicy, src]);
  useLayoutEffect(() => {
    linkDiagnosticRefs('media', [src, requestIdentity]);
  }, [requestIdentity, src]);
  const admission = useTopicBodyMediaLease({
    automaticRetry: false,
    kind,
    requestIdentity
  });
  return { admission, requestIdentity };
}
