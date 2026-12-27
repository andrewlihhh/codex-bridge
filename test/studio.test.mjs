import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { StudioManager } from '../src/studio.mjs';

function fixture(t, appServerBackend) {
  const root = fs.mkdtempSync(path.join(process.cwd(), '.test-studio-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homeDir = path.join(root, 'home');
  const cwd = path.join(homeDir, 'project');
  fs.mkdirSync(cwd, { recursive: true });
  const studio = new StudioManager({ homeDir, appServerBackend });
  function put(name, content = 'original') {
    const file = path.resolve(homeDir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
  }
  return { studio, root, homeDir, cwd, put };
}

test('Studio discovers exact global and project targets, limits skill depth and creates project rules atomically', t => {
  const { studio, cwd, put } = fixture(t);
  const config = put('.codex/config.toml');
  const global = put('.gemini/config/plugins/codex/rules/AGENTS.md');
  const project = path.join(cwd, 'AGENTS.md');
  const skills = ['.codex/skills/a/b/c', '.gemini/config/skills/x', 'project/.agents/skills/y']
    .map(name => put(name + '/SKILL.md'));
  const denied = ['.codex/skills/a/b/c/d/SKILL.md', '.codex/skills/.git/SKILL.md',
    'project/.agents/skills/node_modules/SKILL.md', '.codex/skills/a/OTHER.md', 'project/SKILL.md',
    '.ssh/id_rsa', 'project/src.js', '.gemini/config/mcp_config.json'].map(name => put(name));
  const files = studio.listFiles({ cwd });
  assert.deepEqual(files.map(f => f.path), [config, global, project, ...skills]);
  assert.equal(files[2].exists, false);
  for (const file of [...denied, '/etc/passwd', project + '.bak']) {
    assert.throws(() => studio.readFile(file, cwd), { code: 'FORBIDDEN' });
    assert.throws(() => studio.writeFile(file, 'bad', cwd), { code: 'FORBIDDEN' });
  }
  for (const file of [config, global, ...skills]) {
    const inode = fs.statSync(file).ino;
    assert.equal(studio.readFile(file, cwd).content, 'original');
    assert.equal(studio.writeFile(file, '更新', cwd).size, 6);
    assert.notEqual(fs.statSync(file).ino, inode);
    assert.equal(fs.readFileSync(file, 'utf8'), '更新');
  }
  assert.equal(studio.writeFile(project, 'x'.repeat(512 * 1024), cwd).ok, true);
  for (const content of [123, 'é'.repeat(256 * 1024 + 1)]) {
    assert.throws(() => studio.writeFile(project, content, cwd), { code: 'INVALID_ARGUMENT' });
  }
  assert.equal(studio.readFile(project, cwd).size, 512 * 1024);
  assert.deepEqual(fs.readdirSync(cwd).sort(), ['.agents', 'AGENTS.md', 'SKILL.md', 'src.js']);
});

test('Studio rejects symlink escapes, redirected roots, missing parents and sensitive cwd paths', t => {
  const { studio, homeDir, cwd, put, root } = fixture(t);
  const secret = put('.ssh/id_rsa');
  const outside = put('../other/SKILL.md');
  const unrelated = put('unrelated/SKILL.md');
  const config = path.join(homeDir, '.codex/config.toml');
  const skill = path.join(homeDir, '.codex/skills/alias/SKILL.md');
  fs.mkdirSync(path.dirname(skill), { recursive: true });
  fs.symlinkSync(secret, config);
  fs.symlinkSync(unrelated, skill);
  fs.symlinkSync(path.dirname(outside), path.join(cwd, 'linked'));
  fs.symlinkSync(path.join(homeDir, 'unrelated'), path.join(homeDir, '.codex/skills/redirect'));
  fs.symlinkSync(path.join(root, 'missing'), path.join(cwd, 'AGENTS.md'));
  for (const file of [config, skill, path.join(homeDir, '.codex/skills/redirect/SKILL.md'),
    path.join(cwd, 'AGENTS.md'), path.join(cwd, 'linked/new/AGENTS.md'), path.join(homeDir, '.ssh/AGENTS.md'),
    path.join(root, 'other/AGENTS.md')]) {
    const project = path.dirname(file);
    assert.throws(() => studio.readFile(file, project), { code: 'FORBIDDEN' });
    assert.throws(() => studio.writeFile(file, 'bad', project), { code: 'FORBIDDEN' });
  }
  assert.deepEqual(studio.listFiles({ cwd }), []);
  assert.equal(fs.readFileSync(secret, 'utf8'), 'original');
  assert.equal(fs.existsSync(path.join(root, 'other/new')), false);
});

test('MCP monitor exposes HTTP URLs, redacts secret query and env keys, and tolerates unavailable servers', async t => {
  const env = { MY_TOKEN: 'hidden', Key: 'hidden', client_secret: 'hidden', PASSWORD: 'hidden', AuthId: 'hidden', PATH: '/bin' };
  const backend = { listMcpServers: async () => [{ name: 'a', env, url: 'https://example.test/mcp?auth=hidden&mode=read' }] };
  const { studio, put } = fixture(t, backend);
  put('.gemini/config/mcp_config.json', JSON.stringify({ mcpServers: {
    clean: { url: 'http://127.0.0.1:7391/mcp', env },
    secret: { url: 'https://example.test/mcp?token=hidden&api%5Fkey=hidden&SECRET=hidden&password=hidden&AuthId=hidden&mode=read#section', env },
  } }));
  const result = await studio.listMcpServers();
  assert.doesNotMatch(JSON.stringify(result), /hidden/);
  assert.equal(result.codexServers[0].url, 'https://example.test/mcp?auth=***&mode=read');
  assert.equal(result.antigravityServers[0].url, 'http://127.0.0.1:7391/mcp');
  assert.equal(result.antigravityServers[1].url,
    'https://example.test/mcp?token=***&api%5Fkey=***&SECRET=***&password=***&AuthId=***&mode=read#section');
  for (const server of [result.codexServers[0], ...result.antigravityServers]) {
    assert.equal(server.env.PATH, '/bin');
    assert.equal(server.env.MY_TOKEN, '***');
    assert.equal(server.env.Key, '***');
    assert.equal(server.env.client_secret, '***');
    assert.equal(server.env.PASSWORD, '***');
    assert.equal(server.env.AuthId, '***');
  }
  assert.equal(env.MY_TOKEN, 'hidden');
  backend.listMcpServers = async () => { throw new Error('unsupported'); };
  put('.gemini/config/mcp_config.json', 'invalid');
  assert.deepEqual(await studio.listMcpServers(), { codexServers: [], antigravityServers: [] });
});

test('creating nested project rules validates the nearest parent and a failed rename leaves no temporary file', t => {
  const { studio, cwd } = fixture(t);
  const project = path.join(cwd, 'new/subdir');
  const file = path.join(project, 'AGENTS.md');
  studio.writeFile(file, 'initial', project);
  assert.equal(studio.readFile(file, project).content, 'initial');
  t.mock.method(fs, 'renameSync', () => { throw new Error('Rename failed'); });
  assert.throws(() => studio.writeFile(file, 'replacement', project), /Rename failed/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'initial');
  assert.deepEqual(fs.readdirSync(project), ['AGENTS.md']);
});
