export const writtenProofFiles = new Set<string>();

class File {
  uri: string;

  constructor(...parts: string[]) {
    this.uri = parts.join('/');
  }

  get exists() {
    return writtenProofFiles.has(this.uri);
  }

  async write() {
    writtenProofFiles.add(this.uri);
  }
}

class Directory extends File {
  get exists() {
    return [...writtenProofFiles].some((uri) => uri.startsWith(`${this.uri}/`));
  }
}

export const topicProofFileSystem = {
  Directory,
  File,
  Paths: { cache: 'file:///synthetic-cache', document: 'file:///synthetic-documents' }
};
