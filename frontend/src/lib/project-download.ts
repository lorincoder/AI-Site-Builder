import { listFiles } from './agent';
import type { ProjectFile } from './preview';

const INVALID_SEGMENT = /[<>:"\\|?*\p{Cc}]|[ .]$|^(?:aux|con|nul|prn|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu;
const IMAGE_DATA_PREFIX = /^data:image\/(?:png|jpe?g|webp|gif);base64,/i;
const pendingDownloads = new Map<number, Promise<void>>();

function decodeUpload(content: string): Uint8Array {
  const prefix = content.match(IMAGE_DATA_PREFIX)?.[0];
  if (!prefix) throw new Error('项目中有无法下载的上传图片');

  try {
    const binary = atob(content.slice(prefix.length));
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
  } catch {
    throw new Error('项目中有无法下载的上传图片');
  }
}

function validatePaths(files: ProjectFile[]) {
  const filePaths = new Set<string>();
  const directories = new Map<string, string>();

  for (const { path } of files) {
    const segments = path.split('/');
    if (segments.some((segment) => !segment || INVALID_SEGMENT.test(segment))) {
      throw new Error('项目中有不安全的文件路径');
    }

    const key = path.normalize('NFC').toLowerCase();
    if (filePaths.has(key) || directories.has(key)) {
      throw new Error('项目中有冲突的文件路径');
    }

    for (let end = path.indexOf('/'); end !== -1; end = path.indexOf('/', end + 1)) {
      const directory = path.slice(0, end);
      const directoryKey = directory.normalize('NFC').toLowerCase();
      const existing = directories.get(directoryKey);
      if (filePaths.has(directoryKey) || (existing !== undefined && existing !== directory)) {
        throw new Error('项目中有冲突的文件路径');
      }
      directories.set(directoryKey, directory);
    }

    filePaths.add(key);
  }
}

async function saveProjectArchive(projectId: number): Promise<void> {
  const [files, { Zip, ZipDeflate, ZipPassThrough }] = await Promise.all([
    listFiles(projectId),
    import('fflate'),
  ]);
  if (!files.length) throw new Error('项目中没有可下载的文件');
  validatePaths(files);

  const encoder = new TextEncoder();
  const chunks: BlobPart[] = [];
  const zip = new Zip((error, chunk) => {
    if (error) throw error;
    chunks.push(chunk);
  });
  let batchStart = performance.now();
  for (const { path, content } of files) {
    const image = path.startsWith('uploads/');
    const entry = image ? new ZipPassThrough(path) : new ZipDeflate(path, { level: 3 });
    zip.add(entry);
    entry.push(image ? decodeUpload(content) : encoder.encode(content), true);

    if (performance.now() - batchStart >= 12) {
      await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
      batchStart = performance.now();
    }
  }
  zip.end();
  const url = URL.createObjectURL(new Blob(chunks, { type: 'application/zip' }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `project-${projectId}.zip`;
  document.body.append(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

export function downloadProject(projectId: number): Promise<void> {
  const pending = pendingDownloads.get(projectId);
  if (pending) return pending;

  const download = saveProjectArchive(projectId).finally(() => pendingDownloads.delete(projectId));
  pendingDownloads.set(projectId, download);
  return download;
}
