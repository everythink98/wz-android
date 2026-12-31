// The stack and the views it animates must refer to the same native descendants.
export const transitionTargets = {
  feedList: 'wz-retained-feed-scroll',
  topicSvgOverlay: 'topic-svg-overlay',
  topicSvgPoster: 'topic-svg-poster'
} as const;
