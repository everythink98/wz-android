import * as fs from 'node:fs';
import { copyFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { fileUriFor, type FileUriPart } from './expoFileUri';

export function joinVirtualFileUri(parts: FileUriPart[]) {
  return parts
    .map((part, index) => {
      const text = typeof part === 'string' ? part : part.uri;
      return index === 0 ? text.replace(/\/+$/, '') : text.replace(/^\/+|\/+$/g, '');
    })
    .filter(Boolean)
    .join('/');
}

export function createNodeExpoFileSystemMock(options: {
  getDirectory: () => string;
  rootKey?: 'cache' | 'document';
  trailingSlash?: boolean;
  asyncCopy?: boolean;
  beforeCopy?: () => Promise<void> | void;
  shouldFailCopy?: () => boolean;
  onCopied?: () => void;
}) {
  const { rootKey = 'cache', trailingSlash = false, asyncCopy = true } = options;
  const toPath = (uri: string) => fileURLToPath(uri);
  class Directory {
    uri: string;
    constructor(...parts: FileUriPart[]) {
      this.uri = fileUriFor(parts) + (trailingSlash ? '/' : '');
    }
    create = () => fs.mkdirSync(toPath(this.uri), { recursive: true });
    get exists() {
      return fs.existsSync(toPath(this.uri));
    }
    get name() {
      return basename(toPath(this.uri));
    }
    list = (): (Directory | File)[] =>
      fs
        .readdirSync(toPath(this.uri), { withFileTypes: true })
        .map((e) => (e.isDirectory() ? new Directory(this, e.name) : new File(this, e.name)));
  }
  class File {
    uri: string;
    constructor(...parts: FileUriPart[]) {
      this.uri = fileUriFor(parts);
    }
    get name() {
      return basename(toPath(this.uri));
    }
    get exists() {
      return fs.existsSync(toPath(this.uri));
    }
    get size() {
      return fs.statSync(toPath(this.uri)).size;
    }
    copy(target: File) {
      const failIfRequested = () => {
        if (!options.shouldFailCopy?.()) return;
        fs.writeFileSync(toPath(target.uri), 'partial');
        throw new Error('disk full');
      };
      if (asyncCopy) {
        return (async () => {
          await options.beforeCopy?.();
          failIfRequested();
          await copyFile(toPath(this.uri), toPath(target.uri));
          options.onCopied?.();
        })();
      }
      failIfRequested();
      fs.copyFileSync(toPath(this.uri), toPath(target.uri));
      options.onCopied?.();
    }
    delete = () => fs.unlinkSync(toPath(this.uri));
  }
  const rootHref = () => pathToFileURL(options.getDirectory()).href + (trailingSlash ? '/' : '');
  const Paths =
    rootKey === 'document'
      ? {
          get document() {
            return rootHref();
          }
        }
      : {
          get cache() {
            return rootHref();
          }
        };
  return { Directory, File, Paths };
}

export function createHeaderExpoFileSystemMock(
  files: Map<string, { size: number; header: Uint8Array }>,
  options: { onDelete?: (uri: string) => void } = {}
) {
  return {
    File: class {
      constructor(readonly uri: string) {}
      get exists() {
        return files.has(this.uri);
      }
      get size() {
        return files.get(this.uri)?.size ?? 0;
      }
      open() {
        const bytes = files.get(this.uri)!.header;
        return {
          offset: 0,
          readBytesSync(length: number) {
            const part = bytes.subarray(this.offset, this.offset + length);
            this.offset += part.length;
            return part;
          },
          close: () => undefined
        };
      }
      delete() {
        options.onDelete?.(this.uri);
        files.delete(this.uri);
      }
    }
  };
}

export function createMemoryTextExpoFileSystemMock(options: {
  files: Map<string, string>;
  getSizeError?: (uri: string) => unknown;
  onWrite?: (uri: string, value: string) => void;
  extra?: Record<string, unknown>;
}) {
  const join = (parts: FileUriPart[]) => parts.map((p) => (typeof p === 'string' ? p : p.uri)).join('/');
  class Directory {
    uri: string;
    constructor(...parts: FileUriPart[]) {
      this.uri = join(parts);
    }
    create() {}
    get exists() {
      return true;
    }
  }
  class File {
    uri: string;
    constructor(...parts: FileUriPart[]) {
      this.uri = join(parts);
    }
    get exists() {
      return options.files.has(this.uri);
    }
    get size() {
      const error = options.getSizeError?.(this.uri);
      if (error) throw error;
      return options.files.get(this.uri)?.length ?? 0;
    }
    textSync = () => options.files.get(this.uri) ?? '';
    create() {}
    write = async (value: string) => this.writeSync(value);
    writeSync(value: string) {
      options.files.set(this.uri, value);
      options.onWrite?.(this.uri, value);
    }
    delete = () => options.files.delete(this.uri);
    move(target: File) {
      options.files.set(target.uri, this.textSync());
      options.files.delete(this.uri);
      this.uri = target.uri;
    }
  }
  return { Directory, File, Paths: { document: 'document', cache: 'cache' }, ...options.extra };
}
