import { parseHtml } from '@/domain/forum/html';
import { topicAttachmentExtension, yaohuoFileSizeLimit } from '@/domain/forum/topicComposer';
import { appendFileToFormData, type NormalizedReplyImageAsset } from '@/sources/imageUpload';
import {
  matchesYaohuoParameter,
  parseYaohuoAllowedFileExtensions,
  requireYaohuoRequestUrl,
  isYaohuoRequestUrl
} from './protocol';

export const YAOHUO_FILE_REPLY_PATH = '/bbs/book_re_addfile.aspx';
export const YAOHUO_REPLY_FILE_LIMIT = 9;
const REPLY_FILE_EXTENSIONS = new Set(
  'md py txt zip rar 7z apk jpg jpeg png gif webp heic heif torrent mp3 wav pdf xls xlsx docx'.split(' ')
);

export type YaohuoReplyFile = NormalizedReplyImageAsset & { size: number };

export function validateYaohuoReplyFile(file: YaohuoReplyFile, extensions = REPLY_FILE_EXTENSIONS) {
  const extension = topicAttachmentExtension(file.name);
  if (!extensions.has(extension) || /[/\\\r\n]/.test(file.name) || file.name.includes('\0'))
    throw new Error('妖火文件回复不支持所选文件的格式');
  const limit = yaohuoFileSizeLimit(file);
  if (!Number.isSafeInteger(file.size) || file.size <= 0) throw new Error('附件为空或无法读取');
  if (file.size > limit) throw new Error(`附件不能超过 ${limit / 1024 / 1024} MiB`);
}

export function yaohuoFileReplyEntry(root: ReturnType<typeof parseHtml>, topicId: string, baseUrl: string) {
  const entries = new Set(
    root.querySelectorAll('a[href]').flatMap((link) => {
      if (link.closest('.bbscontent, .recontent, .retext, .post-content, blockquote')) return [];
      const href = link.getAttribute('href');
      if (!href || !isYaohuoRequestUrl(href, baseUrl)) return [];
      const url = new URL(requireYaohuoRequestUrl(href, baseUrl));
      if (
        url.pathname.toLowerCase() !== YAOHUO_FILE_REPLY_PATH ||
        !matchesYaohuoParameter(url.searchParams, 'action', 'class') ||
        !matchesYaohuoParameter(url.searchParams, 'siteid', '1000') ||
        !matchesYaohuoParameter(url.searchParams, 'id', topicId) ||
        url.hash
      )
        return [];
      url.searchParams.delete('sid');
      return [url.pathname + url.search];
    })
  );
  return entries.size === 1 ? [...entries][0] : undefined;
}

export function yaohuoFileReplyBody({
  root,
  baseUrl,
  intent,
  classId,
  files
}: {
  root: ReturnType<typeof parseHtml>;
  baseUrl: string;
  intent: URLSearchParams;
  classId?: string;
  files: readonly YaohuoReplyFile[];
}) {
  const content = intent.get('book_content');
  if (!content?.trim() || !files.length || files.length > YAOHUO_REPLY_FILE_LIMIT) return;
  const forms = root.querySelectorAll('form[action]').filter((form) => {
    if (form.closest('.bbscontent, .recontent, blockquote')) return false;
    const href = form.getAttribute('action') || '';
    if (!isYaohuoRequestUrl(href, baseUrl)) return false;
    const action = new URL(requireYaohuoRequestUrl(href, baseUrl));
    return (
      action.pathname.toLowerCase() === YAOHUO_FILE_REPLY_PATH &&
      !action.search &&
      !action.hash &&
      form.getAttribute('method')?.toLowerCase() === 'post' &&
      form.getAttribute('enctype')?.toLowerCase() === 'multipart/form-data' &&
      form.querySelector('textarea[name="book_content"][required]') &&
      form.querySelector('input[type="file"]:not([disabled])')
    );
  });
  const form = forms.length === 1 ? forms[0] : undefined;
  if (!form) return;
  const body = new FormData();
  const fields = new URLSearchParams();
  for (const input of form.querySelectorAll('input[type="hidden"][name]:not([disabled])')) {
    const name = input.getAttribute('name')!;
    if (['action', 'classid', 'siteid', 'lpage', 'id', 'request_id', '__CSRFToken', 'num'].includes(name))
      fields.append(name, input.getAttribute('value') ?? '');
  }
  const bodyClassId = fields.get('classid') || '';
  if (
    !matchesYaohuoParameter(fields, 'id', intent.get('id') || '') ||
    !matchesYaohuoParameter(fields, 'action', 'gomod') ||
    !matchesYaohuoParameter(fields, 'siteid', '1000') ||
    !/^[1-9]\d*$/.test(bodyClassId) ||
    !matchesYaohuoParameter(fields, 'classid', classId ?? bodyClassId) ||
    !fields.get('__CSRFToken')?.trim() ||
    fields.getAll('__CSRFToken').length !== 1 ||
    !fields.get('request_id')?.trim() ||
    fields.getAll('request_id').length !== 1
  )
    return;
  const accepted = new Set(parseYaohuoAllowedFileExtensions(form));
  const options = form.querySelectorAll('select[name="face"] option:not([disabled])');
  const defaultFace = (options.find((option) => option.hasAttribute('selected')) ?? options[0])?.getAttribute('value');
  const face = intent.get('face') ?? defaultFace;
  if (face !== undefined && (face || options.length)) {
    if (!options.some((option) => option.getAttribute('value') === face)) return;
    fields.set('face', face);
  }
  fields.set('book_content', content);
  fields.set('num', String(files.length));
  for (const [name, value] of fields) body.append(name, value);
  for (const file of files) {
    validateYaohuoReplyFile(file, accepted);
    appendFileToFormData(body, 'book_file', file);
    body.append('book_file_info', '');
  }
  return body;
}
