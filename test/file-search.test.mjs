import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { searchProjectFiles } from '../src/file-search.mjs';

function fixture(t) {
  const homeDir = mkdtempSync(join(tmpdir(), 'bridge-search-home-'));
  const cwd = join(homeDir, 'project');
  mkdirSync(cwd);
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  return { homeDir, cwd };
}

test('file search confines cwd to home and refuses sensitive directories', t => {
  const { homeDir, cwd } = fixture(t);
  const outside = mkdtempSync(join(tmpdir(), 'bridge-search-outside-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  for (const candidate of [outside, join(cwd, '.ssh'), join(cwd, '.gnupg'), join(cwd, '.aws')]) {
    if (candidate !== outside) mkdirSync(candidate);
    assert.throws(() => searchProjectFiles({ cwd: candidate, homeDir }), { code: 'FORBIDDEN' });
  }
  symlinkSync(outside, join(cwd, 'redirect'));
  assert.throws(() => searchProjectFiles({ cwd: join(cwd, 'redirect'), homeDir }), { code: 'FORBIDDEN' });
  assert.throws(() => searchProjectFiles({ cwd: '', homeDir }), { code: 'INVALID_CWD' });
  assert.throws(() => searchProjectFiles({ cwd: join(cwd, 'missing'), homeDir }), { code: 'INVALID_CWD' });
  writeFileSync(join(cwd, 'not-a-directory'), 'file');
  assert.throws(() => searchProjectFiles({ cwd: join(cwd, 'not-a-directory'), homeDir }), { code: 'INVALID_CWD' });
});

test('file search skips symlinks, excluded directories and sensitive names', t => {
  const { homeDir, cwd } = fixture(t);
  const outside = mkdtempSync(join(tmpdir(), 'bridge-search-secret-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(join(outside, 'secret.txt'), 'secret');
  symlinkSync(outside, join(cwd, 'linked-dir'));
  symlinkSync(join(outside, 'secret.txt'), join(cwd, 'linked-file.txt'));
  for (const name of ['.git', 'node_modules', '.venv', 'venv', 'dist', 'build', '.next', '.cache',
    '__pycache__', 'target', 'coverage', '.ssh', '.gnupg', '.aws']) {
    const dir = join(cwd, name);
    mkdirSync(dir);
    writeFileSync(join(dir, 'hidden.txt'), 'hidden');
  }
  for (const name of ['.env', '.env.local', 'server.pem', 'private.key', 'id_rsa.pub',
    'id_ed25519_test', 'auth.json', 'oauth_creds.json', '.netrc', 'MY_Credentials.txt']) {
    writeFileSync(join(cwd, name), 'hidden');
  }
  writeFileSync(join(cwd, 'visible.ts'), 'visible');
  const result = searchProjectFiles({ cwd, homeDir });
  assert.deepEqual(result.files, [{ path: join(cwd, 'visible.ts'), relativePath: 'visible.ts',
    name: 'visible.ts', ext: '.ts' }]);
});

test('file search bounds depth and clamps result limit', t => {
  const { homeDir, cwd } = fixture(t);
  let dir = cwd;
  for (let depth = 1; depth <= 7; depth++) {
    dir = join(dir, `level${depth}`);
    mkdirSync(dir);
    writeFileSync(join(dir, `depth${depth}.txt`), 'ok');
  }
  for (let index = 0; index < 55; index++) {
    writeFileSync(join(cwd, `item${String(index).padStart(2, '0')}.txt`), 'ok');
  }
  const all = searchProjectFiles({ cwd, homeDir, limit: 100 });
  assert.equal(all.files.length, 50);
  assert.equal(searchProjectFiles({ cwd, homeDir, limit: 0 }).files.length, 1);
  assert.ok(searchProjectFiles({ cwd, homeDir, query: 'depth6' }).files.some(file => file.name === 'depth6.txt'));
  assert.deepEqual(searchProjectFiles({ cwd, homeDir, query: 'depth7' }).files, []);
});

test('file search orders exact, prefix, basename substring, path substring and fuzzy subsequence', t => {
  const { homeDir, cwd } = fixture(t);
  for (const name of ['core', 'core.ts', 'my-core.ts', 'c_o_r_e.ts']) writeFileSync(join(cwd, name), 'ok');
  mkdirSync(join(cwd, 'some-core'));
  writeFileSync(join(cwd, 'some-core', 'other.ts'), 'ok');
  const names = searchProjectFiles({ cwd, homeDir, query: 'CoRe' }).files.map(file => file.relativePath);
  assert.deepEqual(names, ['core', 'core.ts', 'my-core.ts', 'some-core/other.ts', 'c_o_r_e.ts']);
});
