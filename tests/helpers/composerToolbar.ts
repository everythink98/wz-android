import type { ComposerToolbarState } from '@/ui/composer/structuredComposerBridge';

export const readyToolbar: ComposerToolbarState = {
  blockquote: false,
  bold: false,
  bulletList: false,
  code: false,
  codeBlock: false,
  heading: 0,
  italic: false,
  orderedList: false,
  strike: false,
  table: false,
  taskList: false,
  underline: false,
  link: false,
  imageBusy: false,
  builder: null,
  mode: 'rich'
};
