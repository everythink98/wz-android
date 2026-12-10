import { Fragment, useState, type Dispatch, type SetStateAction } from 'react';
import { Image, Pressable, Text, View } from 'react-native';
import { ActivityIndicator } from 'react-native-paper';
import {
  Check,
  CornerDownLeft,
  FileText,
  ImagePlus,
  Paperclip,
  Pencil,
  RotateCw,
  Upload,
  X
} from 'lucide-react-native';
import { AppSwitch as Switch, AppTextInput } from '@/ui/controls/InputControls';
import { AppButton, IconButton } from '@/ui/controls/ButtonControls';
import { UploadFeedback } from '@/ui/composer/UploadFeedback';
import { UNKNOWN_UPLOAD_FILE_MISSING } from '@/platform/media/topicDraftAttachments';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import type { TopicDraft, TopicDraftAttachment, YaohuoTopicKind } from '@/domain/forum/topicComposer';
import { createTopicComposerStyles } from './topicComposerStyles';
import type { useTopicComposerController } from './useTopicComposerController';

type Controller = ReturnType<typeof useTopicComposerController>;
function AttachmentThumbnail({ file }: { file: TopicDraftAttachment }) {
  const { styles, theme } = useReaderThemeStyles(createTopicComposerStyles);
  const [failed, setFailed] = useState(false);
  const localImage =
    /^(file|content):\/\//.test(file.uri) && /^image\/(jpeg|jpg|png|gif|webp|bmp|avif)$/.test(file.mimeType);
  return localImage && !failed ? (
    <Image
      source={{ uri: file.uri }}
      style={styles.thumbnail}
      resizeMode="cover"
      accessibilityLabel={`${file.name} 缩略图`}
      onError={() => setFailed(true)}
    />
  ) : (
    <View style={styles.fileIcon} accessible={false}>
      <FileText size={26} color={theme.muted} />
    </View>
  );
}

function fileSize(size: number) {
  return size >= 1024 * 1024
    ? `${(size / 1024 / 1024).toFixed(1)} MiB`
    : `${Math.max(0.1, size / 1024).toFixed(1)} KiB`;
}

export function Field({
  label,
  value,
  onChange,
  numeric,
  multiline,
  error,
  disabled = false
}: {
  label: string;
  value: string;
  onChange: (text: string) => void;
  numeric?: boolean;
  multiline?: boolean;
  error?: string;
  disabled?: boolean;
}) {
  const { styles } = useReaderThemeStyles(createTopicComposerStyles);
  return (
    <View style={styles.field}>
      <AppTextInput
        accessibilityLabel={label}
        accessibilityHint={error}
        accessibilityState={{ disabled }}
        editable={!disabled}
        value={value}
        onChangeText={onChange}
        style={styles.input}
        error={Boolean(error)}
        keyboardType={numeric ? 'number-pad' : 'default'}
        multiline={multiline}
        autoCapitalize="none"
      />
      {error ? (
        <Text accessibilityLiveRegion="polite" style={styles.error}>
          {error}
        </Text>
      ) : null}
    </View>
  );
}

export const kindLabels: Record<YaohuoTopicKind, string> = {
  normal: '普通／悬赏',
  gift: '派币',
  poll: '投票',
  files: '本地文件',
  resources: '外站资源'
};
const IMAGE_EXTENSIONS = new Set([
  'jpg',
  'jpeg',
  'png',
  'gif',
  'webp',
  'avif',
  'svg',
  'bmp',
  'heic',
  'heif',
  'tiff',
  'ico'
]);

export function YaohuoTopicOptions({
  draft,
  kinds,
  busy,
  errors,
  attachmentBusy,
  changeDraft,
  openAttachments
}: {
  draft: Extract<TopicDraft, { source: 'yaohuo' }>;
  kinds: readonly YaohuoTopicKind[];
  busy: boolean;
  errors: Controller['errors'];
  attachmentBusy: boolean;
  changeDraft: (update: (value: TopicDraft) => TopicDraft) => void;
  openAttachments: () => void;
}) {
  const { styles, theme } = useReaderThemeStyles(createTopicComposerStyles);
  const updateYaohuo = (update: (value: Extract<TopicDraft, { source: 'yaohuo' }>) => TopicDraft) =>
    changeDraft((value) => (value.source === 'yaohuo' ? update(value) : value));
  const giftKind = draft.kind === 'gift' ? 'gift' : 'poll';
  return (
    <>
      <Text style={[styles.label, styles.sectionLabel]}>帖子类型</Text>
      <View style={styles.row}>
        {kinds.map((kind) => (
          <Pressable
            key={kind}
            accessibilityRole="radio"
            accessibilityLabel={kindLabels[kind]}
            accessibilityState={{ checked: draft.kind === kind, disabled: busy }}
            disabled={busy}
            style={[styles.chip, draft.kind === kind && styles.selectedChip]}
            onPress={() => updateYaohuo((value) => ({ ...value, kind }))}
          >
            <Check size={16} color={draft.kind === kind ? theme.primary : 'transparent'} />
            <Text style={[styles.text, draft.kind === kind && styles.selectedText]}>{kindLabels[kind]}</Text>
          </Pressable>
        ))}
      </View>
      <View style={styles.section}>
        {draft.kind === 'normal' ? (
          <Field
            disabled={busy}
            label="悬赏妖晶（选填，至少 1000）"
            numeric
            value={draft.reward}
            error={errors.reward}
            onChange={(reward) => updateYaohuo((value) => ({ ...value, reward }))}
          />
        ) : null}
        {draft.kind === 'poll' ? (
          <>
            {errors.poll ? <Text style={styles.error}>{errors.poll}</Text> : null}
            {draft.poll.options.map((option, index) => (
              <View key={index} style={styles.row}>
                <View style={styles.flex}>
                  <Field
                    disabled={busy}
                    label={`投票选项 ${index + 1}（最多 15 字）`}
                    value={option}
                    onChange={(text) =>
                      updateYaohuo((value) => ({
                        ...value,
                        poll: {
                          ...value.poll,
                          options: value.poll.options.map((old, at) => (at === index ? text : old))
                        }
                      }))
                    }
                  />
                </View>
                <IconButton
                  icon={X}
                  iconOnly
                  label={`删除投票选项 ${index + 1}`}
                  disabled={busy || draft.poll.options.length <= 2}
                  onPress={() =>
                    updateYaohuo((value) => ({
                      ...value,
                      poll: {
                        ...value.poll,
                        options: value.poll.options.filter((_, at) => at !== index)
                      }
                    }))
                  }
                />
              </View>
            ))}
            <AppButton
              label="添加投票选项"
              disabled={busy || draft.poll.options.length >= 9}
              onPress={() =>
                updateYaohuo((value) => ({
                  ...value,
                  poll: { ...value.poll, options: [...value.poll.options, ''] }
                }))
              }
            />
            <View style={styles.spread}>
              <Text style={styles.text}>投票派币</Text>
              <Switch
                accessibilityLabel="投票派币"
                disabled={busy}
                value={draft.poll.giftEnabled}
                onValueChange={(giftEnabled) =>
                  updateYaohuo((value) => ({ ...value, poll: { ...value.poll, giftEnabled } }))
                }
              />
            </View>
          </>
        ) : null}
        {draft.kind === 'gift' || (draft.kind === 'poll' && draft.poll.giftEnabled) ? (
          <Fragment key={giftKind}>
            <Field
              disabled={busy}
              label={`${giftKind === 'poll' ? '投票' : ''}派币总额（至少 2000）`}
              numeric
              value={draft[giftKind].total}
              error={errors.gift}
              onChange={(total) => updateYaohuo((value) => ({ ...value, [giftKind]: { ...value[giftKind], total } }))}
            />
            <Field
              disabled={busy}
              label={`${giftKind === 'poll' ? '投票' : ''}每人妖晶（200–10000）`}
              numeric
              value={draft[giftKind].perPerson}
              onChange={(perPerson) =>
                updateYaohuo((value) => ({ ...value, [giftKind]: { ...value[giftKind], perPerson } }))
              }
            />
          </Fragment>
        ) : null}
        {draft.kind === 'files' ? (
          <>
            <Text style={styles.muted}>选择 1–9 个文件，发布时一起上传。</Text>
            <AppButton label="管理文件" disabled={busy || attachmentBusy} onPress={openAttachments} />
          </>
        ) : null}
        {draft.kind === 'resources' ? (
          <>
            {errors.resources ? <Text style={styles.error}>{errors.resources}</Text> : null}
            {draft.resources.map((resource, index) => (
              <View key={index} style={styles.section}>
                <View style={styles.spread}>
                  <Text style={styles.heading}>资源 {index + 1}</Text>
                  <IconButton
                    icon={X}
                    iconOnly
                    label={`删除资源 ${index + 1}`}
                    disabled={busy || draft.resources.length <= 1}
                    onPress={() =>
                      updateYaohuo((value) => ({
                        ...value,
                        resources: value.resources.filter((_, at) => at !== index)
                      }))
                    }
                  />
                </View>
                {(['title', 'url', 'size', 'extension', 'description'] as const).map((key) => (
                  <Field
                    disabled={busy}
                    key={key}
                    label={`资源 ${index + 1} ${{ title: '名称', url: '链接', size: '大小（选填）', extension: '后缀（选填）', description: '说明（选填）' }[key]}`}
                    value={resource[key]}
                    multiline={key === 'description'}
                    onChange={(text) =>
                      updateYaohuo((value) => ({
                        ...value,
                        resources: value.resources.map((row, at) => (at === index ? { ...row, [key]: text } : row))
                      }))
                    }
                  />
                ))}
              </View>
            ))}
            <AppButton
              label="添加资源"
              disabled={busy || draft.resources.length >= 9}
              onPress={() =>
                updateYaohuo((value) => ({
                  ...value,
                  resources: [...value.resources, { title: '', url: '', size: '', extension: '', description: '' }]
                }))
              }
            />
          </>
        ) : null}
      </View>
    </>
  );
}

export function TopicAttachmentPanel({
  controller: c,
  draft,
  panel,
  bodyEditable,
  preview,
  imageAttachments,
  fileAttachments,
  imageHistoryLabel,
  mediaTitle,
  openPanel,
  pickAttachment,
  insertMarkup,
  panelAction,
  descriptionFileUri,
  setDescriptionFileUri
}: {
  controller: Pick<
    Controller,
    | 'context'
    | 'attachmentPhase'
    | 'attachmentProgress'
    | 'cancelAttachmentUpload'
    | 'change'
    | 'errors'
    | 'busy'
    | 'uploadFiles'
    | 'removeAttachment'
  >;
  draft: TopicDraft;
  panel: 'images' | 'attachments';
  bodyEditable: boolean;
  preview: boolean;
  imageAttachments: TopicDraftAttachment[];
  fileAttachments: TopicDraftAttachment[];
  imageHistoryLabel: string;
  mediaTitle: string;
  openPanel: (panel: 'images' | 'attachments') => void;
  pickAttachment: (kind: 'attachment' | 'yaohuo-file') => void;
  insertMarkup: (markup: string) => void;
  panelAction: <Args extends unknown[]>(action: (...args: Args) => unknown) => (...args: Args) => void;
  descriptionFileUri: string | null;
  setDescriptionFileUri: Dispatch<SetStateAction<string | null>>;
}) {
  const { styles, theme } = useReaderThemeStyles(createTopicComposerStyles);
  const { context } = c;
  const changePanelDraft = panelAction(c.change);
  const attachmentBusy = c.attachmentPhase !== 'idle';
  const visibleAttachments = panel === 'images' ? imageAttachments : fileAttachments;
  const canPickFiles =
    context?.source === 'linuxdo' &&
    context.canUploadAttachments &&
    context.allowedExtensions.some((extension) => !IMAGE_EXTENSIONS.has(extension));
  return (
    <>
      {c.errors.attachments ? <Text style={styles.error}>{c.errors.attachments}</Text> : null}
      {c.errors.attachments && imageAttachments.length && fileAttachments.length ? (
        <AppButton
          variant="ghost"
          label={panel === 'images' ? `查看${mediaTitle}` : `查看${imageHistoryLabel}`}
          onPress={() => openPanel(panel === 'images' ? 'attachments' : 'images')}
        />
      ) : null}
      {panel === 'attachments' ? (
        <View style={styles.mediaPickers}>
          {canPickFiles ? (
            <AppButton
              icon={Paperclip}
              label="添加附件"
              accessibilityLabel="选择附件"
              style={styles.mediaPicker}
              disabled={c.busy || attachmentBusy || preview || !bodyEditable}
              onPress={() => void pickAttachment('attachment')}
            />
          ) : null}
          {draft.source === 'yaohuo' && draft.kind === 'files' ? (
            <AppButton
              icon={Paperclip}
              label="添加文件"
              accessibilityLabel="选择本地文件"
              style={styles.mediaPicker}
              disabled={c.busy || attachmentBusy || !context}
              onPress={() => void pickAttachment('yaohuo-file')}
            />
          ) : null}
        </View>
      ) : null}
      {!context && panel === 'attachments' ? (
        <Text style={styles.muted}>读取原站规则后即可选择文件。已保存的内容会继续保留。</Text>
      ) : null}
      {preview ? <Text style={styles.muted}>继续编辑后可添加文件或插入正文。</Text> : null}
      <UploadFeedback progress={c.attachmentProgress?.event} onCancel={c.cancelAttachmentUpload} />
      {panel === 'attachments' && context?.source === 'linuxdo' && !canPickFiles ? (
        <Text style={styles.muted}>当前账号和站点规则不支持普通附件。</Text>
      ) : null}
      {panel === 'attachments' && context?.source === 'linuxdo' && canPickFiles ? (
        <Text style={styles.muted}>附件最多 {fileSize(context.maxAttachmentBytes)}</Text>
      ) : null}
      {!visibleAttachments.length ? (
        <View style={styles.emptyMedia}>
          {panel === 'images' ? (
            <ImagePlus size={32} color={theme.muted} />
          ) : (
            <Paperclip size={32} color={theme.muted} />
          )}
          <Text style={styles.text}>{panel === 'images' ? '还没有' + imageHistoryLabel : '还没有添加文件'}</Text>
        </View>
      ) : null}
      {visibleAttachments.map((file) => (
        <View key={file.uri} style={styles.section}>
          <View style={styles.attachmentIdentity}>
            <AttachmentThumbnail file={file} />
            <View style={styles.attachmentInfo}>
              <Text numberOfLines={2} style={styles.text}>
                {file.name}
              </Text>
              <View style={styles.saveLine}>
                {file.status === 'uploading' ? <ActivityIndicator size="small" color={theme.primary} /> : null}
                <Text
                  accessibilityLiveRegion="polite"
                  style={file.status === 'failed' || file.status === 'unknown' ? styles.error : styles.muted}
                >
                  {file.kind === 'yaohuo-file'
                    ? '随帖文件'
                    : file.kind === 'image'
                      ? '图片'
                      : file.kind === 'video'
                        ? '视频'
                        : '附件'}{' '}
                  · {fileSize(file.size)} ·{' '}
                  {file.kind === 'yaohuo-file' && file.status === 'queued'
                    ? '发布时上传'
                    : {
                        queued: '待上传',
                        uploading: '上传中',
                        uploaded: '已上传',
                        failed: '上传失败',
                        unknown: '上传结果待核对'
                      }[file.status]}
                </Text>
              </View>
              {file.description && descriptionFileUri !== file.uri ? (
                <Text numberOfLines={2} style={styles.muted}>
                  {file.description}
                </Text>
              ) : null}
            </View>
            <View style={styles.attachmentActions}>
              {file.kind === 'yaohuo-file' ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`${descriptionFileUri === file.uri ? '收起说明' : file.description ? '编辑说明' : '添加说明'} ${file.name}`}
                  accessibilityState={{ disabled: c.busy, expanded: descriptionFileUri === file.uri }}
                  style={[styles.attachmentAction, c.busy && styles.disabled]}
                  disabled={c.busy}
                  onPress={panelAction(() =>
                    setDescriptionFileUri((current) => (current === file.uri ? null : file.uri))
                  )}
                >
                  <Pencil size={20} color={theme.muted} />
                </Pressable>
              ) : null}
              {file.kind !== 'yaohuo-file' &&
              file.error !== UNKNOWN_UPLOAD_FILE_MISSING &&
              !['uploaded', 'uploading'].includes(file.status) ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`${file.status === 'failed' ? '重试上传' : file.status === 'unknown' ? '核对后重传' : '上传并插入'} ${file.name}`}
                  accessibilityState={{
                    disabled: c.busy || attachmentBusy || preview || !bodyEditable
                  }}
                  style={[
                    styles.attachmentAction,
                    (c.busy || attachmentBusy || preview || !bodyEditable) && styles.disabled
                  ]}
                  disabled={c.busy || attachmentBusy || preview || !bodyEditable}
                  onPress={panelAction(() => c.uploadFiles([file]))}
                >
                  {file.status === 'queued' ? (
                    <Upload size={20} color={theme.primary} />
                  ) : (
                    <RotateCw size={20} color={theme.primary} />
                  )}
                </Pressable>
              ) : null}
              {file.markup ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`插入正文 ${file.name}`}
                  accessibilityState={{ disabled: c.busy || preview || !bodyEditable }}
                  style={[styles.attachmentAction, (c.busy || preview || !bodyEditable) && styles.disabled]}
                  disabled={c.busy || preview || !bodyEditable}
                  onPress={() => void insertMarkup(file.markup!)}
                >
                  <CornerDownLeft size={20} color={theme.primary} />
                </Pressable>
              ) : null}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`移出草稿 ${file.name}`}
                accessibilityState={{ disabled: c.busy || attachmentBusy }}
                style={[styles.attachmentAction, (c.busy || attachmentBusy) && styles.disabled]}
                disabled={c.busy || attachmentBusy}
                onPress={panelAction(() => c.removeAttachment(file))}
              >
                <X size={20} color={theme.muted} />
              </Pressable>
            </View>
          </View>
          {file.error ? <Text style={styles.error}>{file.error}</Text> : null}
          {file.kind === 'yaohuo-file' && descriptionFileUri === file.uri ? (
            <View style={styles.attachmentDescription}>
              <AppTextInput
                accessibilityLabel={`${file.name} 文件说明`}
                label="文件说明"
                editable={!c.busy}
                placeholder="文件说明（选填）"
                placeholderTextColor={theme.muted}
                multiline
                value={file.description}
                onChangeText={(description) =>
                  changePanelDraft((value) => ({
                    ...value,
                    attachments: value.attachments.map((item) =>
                      item.uri === file.uri ? { ...item, description } : item
                    )
                  }))
                }
              />
            </View>
          ) : null}
        </View>
      ))}
      {visibleAttachments.length ? (
        <Text style={styles.muted}>移出草稿不会删除已插入的正文链接，也不会删除网站上的文件。</Text>
      ) : null}
    </>
  );
}
