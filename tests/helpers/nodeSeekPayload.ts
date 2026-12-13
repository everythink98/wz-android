export function encodeNodeSeekPayload(data: unknown) {
  return Buffer.from(JSON.stringify(data)).toString('base64');
}

export function encodeNodeSeekPostData(postData: unknown) {
  return encodeNodeSeekPayload({ postData });
}

export function nodeSeekRotatingTopic(postId: number, titleText: string, author: string, createdDate: string) {
  return {
    postId,
    titleText,
    titleLink: `/post-${postId}-1`,
    op: { name: author },
    time: { createdDate }
  };
}
