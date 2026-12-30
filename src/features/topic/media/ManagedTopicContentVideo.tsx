import { useLayoutEffect, useMemo } from 'react';
import { imageRequestHeadersForUrl, mediaReferrerIdentity } from '@/platform/media/imageRequestSource';
import { ForumContentAudio } from '@/ui/content/ForumContentAudio';
import {
  ForumContentVideo,
  type ForumContentMediaProps,
  type ForumContentMediaSource
} from '@/ui/content/ForumContentVideo';
import { StyleSheet } from 'react-native';
import { useTopicBodyMediaLease, useTopicMediaRowVisible } from './TopicBodyMediaCoordinator';
import { useTopicAudioControl, useTopicAudioSelection } from './TopicAudioSession';
import { linkDiagnosticRefs } from '@/platform/diagnostics/diagnosticPolicy';
import { ManagedTopicMediaImage } from './ManagedTopicMediaImage';

export function ManagedTopicContentVideo({ poster, ...props }: ForumContentMediaProps & { poster?: string }) {
  const requestIdentity = useMediaIdentity('video', props);
  const admission = useTopicBodyMediaLease({ automaticRetry: false, kind: 'video', requestIdentity });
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
  const requestIdentity = useMediaIdentity('audio', source);
  const visible = useTopicMediaRowVisible();
  const audio = useTopicAudioSelection(requestIdentity, source.mediaContext, visible);
  const admission = useTopicBodyMediaLease({
    automaticRetry: false,
    bindAudio: audio.selection?.bindAudio,
    enabled: visible && !!audio.selection,
    kind: 'audio',
    requestIdentity
  });
  const control = useTopicAudioControl({ ...source, admission, audio });
  return <ForumContentAudio boundarySpacing={boundarySpacing} theme={theme} {...control} />;
}

function useMediaIdentity(
  kind: 'audio' | 'video',
  { contentType, src, mediaContext, nodeSeekMediaUserAgent, referrerPolicy }: ForumContentMediaSource
) {
  const requestIdentity = useMemo(() => {
    const headers = imageRequestHeadersForUrl(src, {
      mediaContext,
      nodeSeekUserAgent: nodeSeekMediaUserAgent,
      referrerPolicy
    });
    return `${kind}:${contentType ?? 'auto'}:${mediaContext.sessionIdentity}:${src}:referrer:${mediaReferrerIdentity(headers)}`;
  }, [contentType, kind, mediaContext, nodeSeekMediaUserAgent, referrerPolicy, src]);
  useLayoutEffect(() => {
    linkDiagnosticRefs('media', [src, requestIdentity]);
  }, [requestIdentity, src]);
  return requestIdentity;
}
