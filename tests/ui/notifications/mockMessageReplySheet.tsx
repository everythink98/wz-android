import { jest } from '@jest/globals';
import React from 'react';

jest.mock('@/features/notifications/MessageReplyComposerSheet', () => {
  const ReactModule = require('react') as typeof React;
  const { Text, TextInput, View } = require('react-native') as typeof import('react-native');
  const Stub = ({
    replyBusy: busy,
    replyContent: content = '',
    discourseEmojiUrls,
    replyError: error,
    pendingReplyImageMarkup: pendingImageMarkup,
    replyStatus: status,
    replyVisible: visible,
    onReplyContentChange: onChangeContent = () => undefined,
    onReplyClose: onClose = () => undefined,
    onDismissPendingReplyImage: onDismissPendingImage,
    onInsertPendingReplyImage: onInsertPendingImage,
    onLoadLinuxDoPollCapabilities,
    onLoadLinuxDoTemplates,
    onSubmitReply: onSubmit = () => undefined,
    onReplyImageInserted,
    onUploadReplyImage: onUploadImage,
    onUseLinuxDoTemplate
  }: React.ComponentProps<
    typeof import('@/features/notifications/MessageReplyComposerSheet').MessageReplyComposerSheet
  >) =>
    visible
      ? ReactModule.createElement(
          View,
          null,
          error ? ReactModule.createElement(Text, null, error) : null,
          status ? ReactModule.createElement(Text, null, status) : null,
          pendingImageMarkup
            ? ReactModule.createElement(
                View,
                { testID: 'stub-pending-image' },
                ReactModule.createElement(
                  Text,
                  {
                    accessibilityLabel: '插入已上传图片',
                    onPress: () => onInsertPendingImage?.({ start: content.length, end: content.length })
                  },
                  '插入已上传图片'
                ),
                ReactModule.createElement(
                  Text,
                  {
                    accessibilityLabel: '放弃图片',
                    onPress: () => onDismissPendingImage?.()
                  },
                  '放弃图片'
                )
              )
            : null,
          ReactModule.createElement(TextInput, {
            accessibilityLabel: '私信回复内容',
            value: content,
            onChangeText: onChangeContent
          }),
          ReactModule.createElement(
            Text,
            {
              accessibilityLabel: '测试关闭私信编辑',
              onPress: () => onClose()
            },
            '关闭'
          ),
          ReactModule.createElement(Text, { testID: 'message-composer-emoji-heart' }, discourseEmojiUrls?.heart || ''),
          ReactModule.createElement(
            Text,
            {
              accessibilityLabel: '测试发送私信',
              onPress: busy || !content.trim() ? undefined : () => void onSubmit()
            },
            '发送'
          ),
          ReactModule.createElement(
            Text,
            {
              accessibilityLabel: '从最新编辑器快照发送',
              onPress: () => {
                const markdown = content + '  ';
                onChangeContent(markdown);
                void onSubmit({
                  revision: 1,
                  mode: 'rich',
                  isEmpty: false,
                  markdown,
                  validationIssues: [],
                  pendingNodeSeekPolls: []
                });
              }
            },
            '从编辑器发送'
          ),
          ReactModule.createElement(
            Text,
            {
              accessibilityLabel: '测试上传图片',
              onPress:
                busy || !onUploadImage
                  ? undefined
                  : async () => {
                      const markup = await onUploadImage();
                      if (typeof markup === 'string') {
                        onChangeContent(`${content}${markup}`);
                        onReplyImageInserted?.();
                      }
                    }
            },
            '上传图片'
          ),
          ReactModule.createElement(
            Text,
            {
              accessibilityLabel: '测试加载投票能力',
              onPress: onLoadLinuxDoPollCapabilities
                ? () => void onLoadLinuxDoPollCapabilities().catch(() => undefined)
                : undefined
            },
            '加载投票能力'
          ),
          ReactModule.createElement(
            Text,
            {
              accessibilityLabel: '测试加载模板',
              onPress: onLoadLinuxDoTemplates ? () => void onLoadLinuxDoTemplates() : undefined
            },
            '加载模板'
          ),
          ReactModule.createElement(
            Text,
            {
              accessibilityLabel: '测试记录模板使用',
              onPress: onUseLinuxDoTemplate ? () => void onUseLinuxDoTemplate('7') : undefined
            },
            '记录模板使用'
          )
        )
      : null;
  return { MessageReplyComposerSheet: Stub };
});
