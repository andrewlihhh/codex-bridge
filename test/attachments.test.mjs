import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AttachmentStore, MAX_IMAGE_BYTES, MAX_IMAGES_PER_JOB } from '../src/attachments.mjs';

const samples = [
  ['png', 'image/png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
  ['jpg', 'image/jpeg', Buffer.from([0xff, 0xd8, 0xff, 0x00])],
  ['webp', 'image/webp', Buffer.from('RIFF\0\0\0\0WEBP', 'binary')],
  ['gif', 'image/gif', Buffer.from('GIF87a')],
  ['gif', 'image/gif', Buffer.from('GIF89a')],
];

function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-images-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  return new AttachmentStore({ dataDir });
}

test('accepts supported magic bytes and atomically stores private UUID files', t => {
  const store = fixture(t);
  assert.equal(MAX_IMAGES_PER_JOB, 4);
  assert.equal(MAX_IMAGE_BYTES, 10 * 1024 * 1024);
  assert.equal(fs.existsSync(store.dir), false);
  for (const [ext, mimeType, bytes] of samples) {
    const result = store.saveBase64({ name: '../photo.png', dataBase64: `data:image/png;base64,${bytes.toString('base64')}` });
    assert.match(path.basename(result.path), new RegExp(`^[0-9a-f-]{36}\\.${ext}$`));
    assert.equal(result.mimeType, mimeType);
    assert.equal(result.name, 'photo.png');
    assert.equal(result.size, bytes.length);
    assert.equal(result.previewUrl, '/files?path=' + encodeURIComponent(result.path));
    assert.deepEqual(fs.readFileSync(result.path), bytes);
    assert.equal(store.validateAttachmentPath(result.path), result.path);
    assert.equal(fs.statSync(result.path).mode & 0o777, 0o600);
  }
  assert.equal(fs.statSync(store.dir).mode & 0o777, 0o700);
  assert.equal(fs.readdirSync(store.dir).some(name => name.endsWith('.tmp')), false);
});

test('rejects unsupported bytes, malformed base64, empty and oversized images', t => {
  const store = fixture(t);
  for (const dataBase64 of [
    'data:image/png;base64,' + Buffer.from('<svg/>').toString('base64'),
    '', '%%%=', 'abc', 'data:image/png;base64,AAAA=', 'AAAA====',
    Buffer.alloc(MAX_IMAGE_BYTES + 1, 0x41).toString('base64'),
  ]) {
    assert.throws(() => store.saveBase64({ name: 'fake.png', mimeType: 'image/png', dataBase64 }),
      { code: 'INVALID_ARGUMENT' });
  }
  assert.equal(fs.existsSync(store.dir), false);
});

test('accepts an image exactly at the 10 MiB decoded limit', t => {
  const store = fixture(t);
  const bytes = Buffer.alloc(MAX_IMAGE_BYTES);
  samples[0][2].copy(bytes);
  const result = store.saveBase64({ dataBase64: bytes.toString('base64') });
  assert.equal(result.size, MAX_IMAGE_BYTES);
});

test('path validation rejects symlinks, traversal, hard links and external files', t => {
  const store = fixture(t);
  const image = store.saveBase64({ dataBase64: samples[0][2].toString('base64') });
  const alias = path.join(store.dir, 'alias.png');
  fs.symlinkSync(image.path, alias);
  const hardlink = path.join(store.dir, 'hardlink.png');
  fs.linkSync(image.path, hardlink);
  const external = path.join(path.dirname(store.dir), 'external.png');
  fs.writeFileSync(external, samples[0][2]);
  for (const filePath of [alias, hardlink, image.path, external,
    path.join(store.dir, '..', 'external.png'), `${store.dir}/../external.png`, 'relative.png', '', '/tmp/\0bad']) {
    assert.throws(() => store.validateAttachmentPath(filePath), { code: 'FORBIDDEN' }, filePath);
  }
});

test('cleanupExpired removes only old regular files', t => {
  const store = fixture(t);
  const old = store.saveBase64({ dataBase64: samples[0][2].toString('base64') });
  const recent = store.saveBase64({ dataBase64: samples[1][2].toString('base64') });
  const stale = new Date(Date.now() - 8 * 24 * 3600 * 1000);
  fs.utimesSync(old.path, stale, stale);
  const directory = path.join(store.dir, 'old-dir');
  fs.mkdirSync(directory);
  fs.utimesSync(directory, stale, stale);
  const symlink = path.join(store.dir, 'old-link');
  fs.symlinkSync(recent.path, symlink);
  store.cleanupExpired();
  assert.equal(fs.existsSync(old.path), false);
  assert.equal(fs.existsSync(recent.path), true);
  assert.equal(fs.existsSync(directory), true);
  assert.equal(fs.lstatSync(symlink).isSymbolicLink(), true);
});
