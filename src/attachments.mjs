import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { BridgeError } from './backends/interface.mjs';

export const MAX_IMAGES_PER_JOB = 4;
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_AGE_MS = 7 * 24 * 3600 * 1000;

function imageFormat(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { ext: 'png', mimeType: 'image/png' };
  }
  if (bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) {
    return { ext: 'jpg', mimeType: 'image/jpeg' };
  }
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') {
    return { ext: 'webp', mimeType: 'image/webp' };
  }
  if (bytes.toString('ascii', 0, 6) === 'GIF87a' || bytes.toString('ascii', 0, 6) === 'GIF89a') {
    return { ext: 'gif', mimeType: 'image/gif' };
  }
  throw new BridgeError('INVALID_ARGUMENT', 'Unsupported image format');
}

function decodeBase64(input) {
  if (typeof input !== 'string') throw new BridgeError('INVALID_ARGUMENT', 'Invalid base64 image data');
  const value = input.replace(/^data:image\/[a-z0-9.+-]+;base64,/i, '');
  if (!value || value.length % 4 !== 0) {
    throw new BridgeError('INVALID_ARGUMENT', 'Invalid base64 image data');
  }
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  if (value.length / 4 * 3 - padding > MAX_IMAGE_BYTES) {
    throw new BridgeError('INVALID_ARGUMENT', 'Image exceeds 10 MiB');
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    throw new BridgeError('INVALID_ARGUMENT', 'Invalid base64 image data');
  }
  const bytes = Buffer.from(value, 'base64');
  if (!bytes.length || bytes.toString('base64') !== value) {
    throw new BridgeError('INVALID_ARGUMENT', 'Invalid base64 image data');
  }
  return bytes;
}

function displayName(name, ext) {
  const cleaned = typeof name === 'string'
    ? name.replace(/\\/g, '/').split('/').at(-1).replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 255)
    : '';
  return cleaned && cleaned !== '.' && cleaned !== '..' ? cleaned : `image.${ext}`;
}

export class AttachmentStore {
  constructor({ dataDir }) {
    this.dir = path.join(path.resolve(dataDir), 'attachments');
  }

  #ensureDir() {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    if (!fs.lstatSync(this.dir).isDirectory()) throw new BridgeError('FORBIDDEN', 'Attachment directory is not a directory');
  }

  saveBase64({ name, dataBase64 } = {}) {
    const bytes = decodeBase64(dataBase64);
    const { ext, mimeType } = imageFormat(bytes);
    this.#ensureDir();
    this.cleanupExpired();
    const id = crypto.randomUUID();
    const destination = path.join(this.dir, `${id}.${ext}`);
    const temporary = path.join(this.dir, `.${id}.tmp`);
    try {
      fs.writeFileSync(temporary, bytes, { flag: 'wx', mode: 0o600 });
      fs.renameSync(temporary, destination);
    } finally {
      try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    const realPath = fs.realpathSync(destination);
    return {
      id, path: realPath, name: displayName(name, ext), mimeType, size: bytes.length,
      previewUrl: '/files?path=' + encodeURIComponent(realPath)
    };
  }

  validateAttachmentPath(filePath) {
    const forbidden = () => new BridgeError('FORBIDDEN', 'Image path is not a managed attachment');
    if (typeof filePath !== 'string' || !filePath || !path.isAbsolute(filePath) ||
        filePath.includes('\0') || filePath.split(/[\\/]/).includes('..')) throw forbidden();
    try {
      if (!fs.lstatSync(this.dir).isDirectory()) throw forbidden();
      const realDir = fs.realpathSync(this.dir);
      const info = fs.lstatSync(filePath);
      if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1) throw forbidden();
      const realPath = fs.realpathSync(filePath);
      const relative = path.relative(realDir, realPath);
      if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw forbidden();
      return realPath;
    } catch {
      throw forbidden();
    }
  }

  cleanupExpired(maxAgeMs = DEFAULT_MAX_AGE_MS) {
    let names;
    try {
      if (!fs.lstatSync(this.dir).isDirectory()) throw new BridgeError('FORBIDDEN', 'Attachment directory is not a directory');
      names = fs.readdirSync(this.dir);
    }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    const cutoff = Date.now() - maxAgeMs;
    for (const name of names) {
      const filePath = path.join(this.dir, name);
      try {
        const info = fs.lstatSync(filePath);
        if (info.isFile() && info.nlink === 1 && info.mtimeMs < cutoff) fs.unlinkSync(filePath);
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }
}
