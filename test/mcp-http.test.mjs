import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { Readable, PassThrough } from 'node:stream';
import { BridgeError } from '../src/backends/interface.mjs';
import { BridgeManager } from '../src/manager.mjs';
import { AutomationManager } from '../src/automations.mjs';
import { StudioManager } from '../src/studio.mjs';
import { BridgeStore } from '../src/store.mjs';
import { WorkspaceLockManager } from '../src/lock.mjs';
import { createHttpHandler, startHttpServer } from '../src/protocol/http-server.mjs';

function fakeManager() {
  const emitter = new EventEmitter();
  const job = { jobId: 'j1', status: 'completed', cwd: process.cwd() };
  const event = { seq: 1, ts: new Date().toISOString(), type: 'job.completed', data: { status: 'completed' } };
  return {
    store: { readEvents: () => [event] },
    health: async () => ({ ok: true }),
    runTask: async args => ({ ...job, prompt: args.prompt }),
    runReview: async args => ({ ...job, kind: 'review', target: args.target }),
    getStatus: async () => ({ ...job, events: [event] }),
    getResult: async () => ({ ...job, output: 'done' }),
    listJobs: async () => [job],
    listSessions: async () => [{ threadId: 't1' }],
    steerJob: async () => ({ ...job }),
    cancelJob: async () => ({ ...job, status: 'cancelled' }),
    subscribeJobEvents: (_id, listener) => { emitter.on('event', listener); return () => emitter.off('event', listener); }
  };
}

async function direct(handler, method, url, body, headers = {}) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
  req.method = method;
  req.url = url;
  req.headers = headers;
  const res = new PassThrough();
  const chunks = [];
  res.on('data', chunk => chunks.push(chunk));
  res.statusCode = 200;
  res.headers = {};
  res.setHeader = (name, value) => { res.headers[name.toLowerCase()] = value; };
  res.writeHead = (status, more = {}) => { res.statusCode = status; Object.assign(res.headers, more); };
  res.flushHeaders = () => {};
  await handler(req, res);
  if (!res.writableEnded) await once(res, 'finish');
  const text = Buffer.concat(chunks).toString('utf8');
  const json = text && res.headers['content-type']?.startsWith('application/json') ? JSON.parse(text) : undefined;
  return { status: res.statusCode, text, json, headers: res.headers };
}

test('MCP stdio process initializes, lists eight tools, and handles health', async t => {
  const dataDir = mkdtempSync(join(process.cwd(), '.test-mcp-'));
  const executable = resolve('bin/codex-bridge-mcp.mjs');
  // Node uses socket pairs for child stdio. Use ordinary pipes when sockets are restricted.
  const pipes = process.platform !== 'win32' && spawnSync(process.execPath, ['--version']).error?.code === 'EPERM';
  if (pipes) t.diagnostic('Testing the MCP executable over POSIX pipes');
  const args = pipes ? ['-o', 'pipefail', '-c', 'cat | "$1" | cat', 'stdio', executable] : [];
  const child = spawn(pipes ? 'bash' : executable, args, {
    cwd: process.cwd(),
    env: { ...process.env, CODEX_BRIDGE_DATA_DIR: dataDir, CODEX_BIN: '/nonexistent/codex' },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  const spawnError = await new Promise(resolveSpawn => {
    child.once('spawn', () => resolveSpawn(null));
    child.once('error', resolveSpawn);
  });
  if (spawnError) {
    rmSync(dataDir, { recursive: true, force: true });
    if (spawnError.code === 'EPERM' || spawnError.code === 'EACCES') {
      t.skip(`Child process launch denied by sandbox: ${spawnError.code}`);
      return;
    }
    throw spawnError;
  }
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
  let buffer = '';
  const messages = [];
  const waiters = [];
  child.stdout.on('data', chunk => {
    buffer += chunk.toString('utf8');
    while (buffer.includes('\n')) {
      const index = buffer.indexOf('\n');
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (!line.trim()) continue;
      const message = JSON.parse(line);
      messages.push(message);
      for (const waiter of waiters.splice(0)) waiter();
    }
  });
  const request = async (id, method, params) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const response = messages.find(message => message.id === id);
      if (response) return response;
      await Promise.race([new Promise(resolve => waiters.push(resolve)), new Promise(resolve => setTimeout(resolve, 50))]);
    }
    throw new Error(`No MCP response for ${method}; child exit=${child.exitCode}; stdout=${buffer}; messages=${JSON.stringify(messages)}; stderr=${stderr}`);
  };
  let failure;
  try {
    const initialized = await request(1, 'initialize', { protocolVersion: '2025-03-26' });
    assert.equal(initialized.result.serverInfo.name, 'codex-bridge');
    child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    const listed = await request(2, 'tools/list', {});
    assert.equal(listed.result.tools.length, 8);
    assert.deepEqual(listed.result.tools.map(tool => tool.name), ['codex_health', 'codex_run', 'codex_review', 'codex_status', 'codex_result', 'codex_steer', 'codex_cancel', 'codex_sessions']);
    const health = await request(3, 'tools/call', { name: 'codex_health', arguments: {} });
    assert.equal(health.result.isError, false);
    assert.equal(typeof JSON.parse(health.result.content[0].text), 'object');
  } catch (error) { failure = error; }
  finally {
    child.stdin.end();
    if (child.exitCode === null) await Promise.race([once(child, 'exit'), new Promise(resolve => setTimeout(resolve, 1000))]);
    if (!child.killed && child.exitCode === null) child.kill('SIGTERM');
    rmSync(dataDir, { recursive: true, force: true });
  }
  if (failure) {
    if (!pipes && child.exitCode === 0 && !messages.length && !buffer && !stderr) {
      t.skip('Child Node process exited without executing in restricted sandbox');
      return;
    }
    throw failure;
  }
});

test('console serves the web build and confines assets to the dist directory', async t => {
  const webDistDir = mkdtempSync(join(process.cwd(), '.test-web-'));
  t.after(() => rmSync(webDistDir, { recursive: true, force: true }));
  const handler = createHttpHandler(fakeManager(), { webDistDir });
  mkdirSync(join(webDistDir, 'assets'));
  writeFileSync(join(webDistDir, 'index.html'), '<title>Built console</title>');
  writeFileSync(join(webDistDir, 'assets/app.js'), 'export {}');
  writeFileSync(join(webDistDir, 'favicon.svg'), '<svg/>');
  symlinkSync(resolve('package.json'), join(webDistDir, 'assets/escape.js'));
  for (const method of ['GET', 'HEAD']) {
    for (const url of ['/', '/index.html']) {
      const page = await direct(handler, method, url);
      assert.equal(page.status, 200);
      assert.equal(page.text, method === 'GET' ? '<title>Built console</title>' : '');
      assert.equal(page.headers['content-type'], 'text/html; charset=utf-8');
      assert.equal(page.headers['cache-control'], 'no-cache');
      assert.equal(page.headers['x-frame-options'], undefined);
    }
    const script = await direct(handler, method, '/assets/app.js?v=1');
    assert.equal(script.status, 200);
    assert.equal(script.text, method === 'GET' ? 'export {}' : '');
    assert.equal(script.headers['content-type'], 'text/javascript; charset=utf-8');
    assert.equal(script.headers['x-content-type-options'], 'nosniff');
    assert.equal(script.headers['cache-control'], 'public, max-age=31536000, immutable');
    const icon = await direct(handler, method, '/favicon.svg');
    assert.equal(icon.headers['content-type'], 'image/svg+xml');
    assert.equal(icon.text, method === 'GET' ? '<svg/>' : '');
    for (const url of ['/assets/../../etc/passwd', '/assets/%2e%2e/health', '/assets/escape.js']) {
      const denied = await direct(handler, method, url);
      assert.equal(denied.status, 403, url);
      if (method === 'GET') assert.equal(denied.json.error.code, 'FORBIDDEN');
      else assert.equal(denied.text, '');
    }
    for (const url of ['/assets/missing.js', '/assets/']) {
      assert.equal((await direct(handler, method, url)).status, 404);
    }
  }
});

test('both console URLs fall back to the same embeddable legacy HTML without a web index', async t => {
  const webDistDir = mkdtempSync(join(process.cwd(), '.test-web-'));
  t.after(() => rmSync(webDistDir, { recursive: true, force: true }));
  const handler = createHttpHandler(fakeManager(), { webDistDir });
  const pages = await Promise.all(['/', '/index.html'].map(url => direct(handler, 'GET', url)));
  for (const page of pages) {
    assert.equal(page.status, 200);
    assert.equal(page.headers['content-type'], 'text/html; charset=utf-8');
    assert.equal(page.headers['cache-control'], 'no-cache');
    assert.equal(page.headers['x-frame-options'], undefined);
    assert.match(page.text, /Codex Bridge/);
  }
  assert.equal(pages[0].text, pages[1].text);
  assert.match(pages[0].text, /function renderMarkdown\(/);
  assert.match(pages[0].text, /function resolveLink\(/);
  assert.ok(pages[0].text.includes('/files?path='));
  assert.match(pages[0].text, /<button id="quota"[^>]*aria-controls="quota-panel"/);
  assert.match(pages[0].text, /<section id="quota-panel"[^>]*hidden/);
  assert.match(pages[0].text, /<button id="quota-refresh">刷新额度/);
  assert.ok(pages[0].text.includes('/account/quota?refresh=1'));
  for (const id of ['model', 'effort', 'service-tier']) {
    assert.ok(pages[0].text.includes(`<select id="${id}"`), id);
  }
  assert.ok(pages[0].text.includes('/models?refresh=1'));
  assert.doesNotMatch(pages[0].text, /id="review(-form)?"|\/reviews/);
  for (const label of ['session-model-info', '模型', '努力程度', 'Fast', 'Daybreak']) {
    assert.ok(pages[0].text.includes(label), label);
  }
  assert.doesNotMatch(pages[0].text, /innerHTML|outerHTML|insertAdjacentHTML/i);
  for (const url of ['/', '/index.html']) {
    const head = await direct(handler, 'HEAD', url);
    assert.equal(head.status, 200);
    assert.equal(head.text, '');
    assert.equal(head.headers['content-type'], 'text/html; charset=utf-8');
    assert.equal(head.headers['cache-control'], 'no-cache');
  }
});

test('GET /models forwards refresh flags and returns defaults or an unavailable response', async () => {
  const manager = fakeManager();
  const handler = createHttpHandler(manager);
  const unavailable = await direct(handler, 'GET', '/models');
  assert.equal(unavailable.status, 200);
  assert.deepEqual(unavailable.json, { ok: false, models: [], defaults: null, error: 'Models unavailable' });
  const calls = [];
  const models = { ok: true, models: [{ id: 'one' }], defaults: { model: 'one' } };
  manager.listModels = async options => {
    calls.push(options);
    return models;
  };
  for (const query of ['', '?refresh=1', '?refresh=true', '?refresh=false']) {
    const result = await direct(handler, 'GET', '/models' + query);
    assert.equal(result.status, 200);
    assert.deepEqual(result.json, models);
  }
  assert.deepEqual(calls, [{ refresh: false }, { refresh: true }, { refresh: true }, { refresh: false }]);
});

test('POST /jobs and codex_run forward optional overrides and expose the supported MCP tiers', async () => {
  const manager = fakeManager();
  manager.runTask = async args => args;
  const handler = createHttpHandler(manager);
  const list = await direct(handler, 'POST', '/mcp', { id: 1, method: 'tools/list' });
  const schema = list.json.result.tools.find(tool => tool.name === 'codex_run').inputSchema;
  assert.deepEqual(schema.required, ['prompt']);
  assert.equal(Object.hasOwn(schema.properties, 'approvalPolicy'), false);
  assert.deepEqual(schema.properties.serviceTier, { type: 'string', enum: ['default', 'priority', 'flex'] });
  for (const args of [{ prompt: 'inherit' }, { prompt: 'explicit', approvalPolicy: 'on-request', model: 'one', effort: 'high', serviceTier: 'priority' }]) {
    assert.deepEqual((await direct(handler, 'POST', '/jobs', args)).json, args);
    const call = await direct(handler, 'POST', '/mcp', {
      id: 2, method: 'tools/call', params: { name: 'codex_run', arguments: args }
    });
    assert.deepEqual(JSON.parse(call.json.result.content[0].text), { ...args, approvalPolicy: 'never' });
  }
});

test('GET /account/quota forwards explicit refresh flags and returns JSON even when unavailable', async () => {
  const manager = fakeManager();
  const handler = createHttpHandler(manager);
  const unavailable = await direct(handler, 'GET', '/account/quota');
  assert.equal(unavailable.status, 200);
  assert.deepEqual(unavailable.json, { ok: false, error: 'Quota unavailable' });
  const calls = [];
  const quota = { ok: true, windows: [{ label: '7d', remainingPercent: 82 }] };
  manager.getAccountQuota = async options => {
    calls.push(options);
    return quota;
  };
  for (const query of ['', '?refresh=1', '?refresh=true', '?refresh=false']) {
    const result = await direct(handler, 'GET', '/account/quota' + query);
    assert.equal(result.status, 200);
    assert.deepEqual(result.json, quota);
    assert.equal(result.headers['cache-control'], 'no-store');
  }
  assert.deepEqual(calls, [{ refresh: false }, { refresh: true }, { refresh: true }, { refresh: false }]);
});

function fileFixture(t) {
  const fileRoot = mkdtempSync(join(process.cwd(), '.test-files-'));
  t.after(() => rmSync(fileRoot, { recursive: true, force: true }));
  const handler = createHttpHandler(fakeManager(), { fileRoot });
  const fileUrl = path => '/files?path=' + encodeURIComponent(path);
  return { handler, fileRoot, fileUrl };
}

test('GET /files/search returns ranked project files and rejects cwd outside fileRoot', async t => {
  const { handler, fileRoot } = fileFixture(t);
  const cwd = join(fileRoot, 'project');
  mkdirSync(cwd);
  writeFileSync(join(cwd, 'notes.md'), 'ok');
  const url = '/files/search?' + new URLSearchParams({ cwd, q: 'not', limit: '20' });
  const found = await direct(handler, 'GET', url);
  assert.equal(found.status, 200);
  assert.equal(found.json.cwd, cwd);
  assert.deepEqual(found.json.files.map(file => file.relativePath), ['notes.md']);
  const denied = await direct(handler, 'GET', '/files/search?' + new URLSearchParams({ cwd: process.cwd() }));
  assert.equal(denied.status, 403);
  assert.equal(denied.json.error.code, 'FORBIDDEN');
});

test('GET and HEAD /files provide safe previews and UTF-8 downloads', async t => {
  const { handler, fileRoot, fileUrl } = fileFixture(t);
  const files = [
    ['preview.PNG', 'image/png', 'inline'],
    ['分子标记 (A版)（辽宁绒山羊）.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation', 'attachment'],
    ['page.html', 'text/plain; charset=utf-8', 'inline'],
    ['image.svg', 'image/svg+xml', 'inline'],
    ['archive.zip', 'application/zip', 'attachment'],
    ['unknown.bin', 'application/octet-stream', 'attachment']
  ];
  for (const [name, mime, disposition] of files) {
    const file = join(fileRoot, name);
    const body = '<sample>' + name;
    writeFileSync(file, body);
    const get = await direct(handler, 'GET', fileUrl(file));
    assert.equal(get.status, 200);
    assert.equal(get.text, body);
    assert.equal(get.headers['content-type'], mime);
    assert.equal(get.headers['content-disposition'], `${disposition}; filename*=UTF-8''${encodeURIComponent(name)}`);
    assert.equal(get.headers['content-length'], Buffer.byteLength(body));
    assert.equal(get.headers['x-content-type-options'], 'nosniff');
    assert.equal(get.headers['cache-control'], 'no-store');
    if (name.endsWith('.svg')) assert.equal(get.headers['content-security-policy'], 'sandbox');
    const head = await direct(handler, 'HEAD', fileUrl('~/' + name));
    assert.equal(head.status, 200);
    assert.deepEqual(head.headers, get.headers);
    assert.equal(head.text, '');
  }
  const download = await direct(handler, 'GET', fileUrl('~/preview.PNG') + '&download=1');
  assert.match(download.headers['content-disposition'], /^attachment;/);
});

test('attachments upload, preview outside fileRoot, job image validation and token protection', async t => {
  const root = mkdtempSync(join(process.cwd(), '.test-attachments-http-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fileRoot = join(root, 'files');
  mkdirSync(fileRoot);
  const manager = new BridgeManager({
    config: { defaultBackend: 'app-server', lockWaitMs: 1000 },
    store: new BridgeStore(join(root, 'data')),
    locks: new WorkspaceLockManager(),
    appServerBackend: { async startRun(options) {
      options.onStarted({ threadId: 'image-thread', turnId: 'image-turn' });
      return { threadId: 'image-thread', turnId: 'image-turn', done: Promise.resolve({ status: 'completed', output: 'ok' }) };
    } }
  });
  t.after(() => manager.shutdown());
  const handler = createHttpHandler(manager, { fileRoot });
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const body = { name: 'pasted.png', mimeType: 'image/jpeg', dataBase64: bytes.toString('base64') };
  const upload = await direct(handler, 'POST', '/attachments', body);
  assert.equal(upload.status, 200);
  assert.equal(upload.json.name, 'pasted.png');
  assert.equal(upload.json.mimeType, 'image/png');
  assert.equal(upload.json.size, bytes.length);
  assert.equal(upload.json.path.startsWith(fileRoot), false);
  const preview = await direct(handler, 'GET', upload.json.previewUrl);
  assert.equal(preview.status, 200);
  assert.equal(preview.headers['content-type'], 'image/png');
  assert.equal(preview.headers['content-length'], bytes.length);
  assert.equal(preview.headers['x-content-type-options'], 'nosniff');
  assert.equal((await direct(handler, 'HEAD', upload.json.previewUrl)).status, 200);
  const alias = join(manager.attachments.dir, 'alias.png');
  symlinkSync(upload.json.path, alias);
  assert.equal((await direct(handler, 'GET', '/files?path=' + encodeURIComponent(alias))).status, 403);
  assert.equal((await direct(handler, 'GET', '/files?path=' +
    encodeURIComponent(`${manager.attachments.dir}/../attachments/${upload.json.id}.png`))).status, 403);
  const accepted = await direct(handler, 'POST', '/jobs', { prompt: ' ', images: [upload.json.path], cwd: root });
  assert.equal(accepted.status, 200);
  assert.deepEqual(accepted.json.images, [upload.json.path]);
  const outside = await direct(handler, 'POST', '/jobs', { prompt: 'look', images: ['/etc/passwd'], cwd: root });
  assert.equal(outside.status, 403);
  assert.equal(outside.json.error.code, 'FORBIDDEN');
  const tooMany = await direct(handler, 'POST', '/jobs', { prompt: 'look', images: Array(5).fill(upload.json.path), cwd: root });
  assert.equal(tooMany.status, 400);
  assert.equal(tooMany.json.error.code, 'INVALID_ARGUMENT');
  const protectedHandler = createHttpHandler(manager, { fileRoot, authToken: 'secret' });
  assert.equal((await direct(protectedHandler, 'POST', '/attachments', body)).status, 401);
  assert.equal((await direct(protectedHandler, 'GET', upload.json.previewUrl)).status, 401);
  assert.equal((await direct(protectedHandler, 'POST', '/attachments', body,
    { 'x-bridge-token': 'secret' })).status, 200);
  assert.equal((await direct(protectedHandler, 'GET', upload.json.previewUrl + '&token=secret')).status, 200);
});

test('/files confines regular files to the configured root and denies credentials and symlink escapes', async t => {
  const { handler, fileRoot, fileUrl } = fileFixture(t);
  const outside = resolve('package.json');
  const sensitive = ['.ssh/id_rsa', '.gnupg/key', '.aws/credentials', '.codex/auth.json',
    '.gemini/oauth_creds.json', '.gemini/jetski-standalone-oauth-token', '.netrc'];
  for (const name of sensitive) {
    const file = join(fileRoot, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, 'denied');
  }
  symlinkSync(outside, join(fileRoot, 'escape'));
  symlinkSync('.codex/auth.json', join(fileRoot, 'alias'));
  for (const path of [outside, '~/../missing', '~/escape', '~/alias', ...sensitive.map(name => '~/' + name)]) {
    const get = await direct(handler, 'GET', fileUrl(path));
    assert.equal(get.status, 403, path);
    assert.equal(get.json.error.code, 'FORBIDDEN');
    const head = await direct(handler, 'HEAD', fileUrl(path));
    assert.equal(head.status, 403);
    assert.equal(head.text, '');
  }
  const missing = await direct(handler, 'GET', fileUrl(join(fileRoot, 'missing.txt')));
  assert.equal(missing.status, 404);
  assert.equal(missing.json.error.code, 'NOT_FOUND');
  for (const url of ['/files', fileUrl('relative.txt'), fileUrl(fileRoot)]) {
    const invalid = await direct(handler, 'GET', url);
    assert.equal(invalid.status, 400);
    assert.equal(invalid.json.error.code, 'INVALID_ARGUMENT');
  }
});

test('HTTP worktrees decode cwd and forward creation and removal JSON to the injected manager', async t => {
  const repoCwd = '/projects/project + one';
  const worktreePath = '/data/worktrees/project_one-test';
  const create = { repoCwd, name: 'test', branch: 'feature/test', baseRef: 'main', symlinkDeps: false, runSetupHook: false };
  const remove = { repoCwd, worktreePath, force: true };
  const request = await httpClient(t, new BridgeManager({
    store: { reconcileStaleJobs() {} },
    worktreeManager: {
      async listWorktrees(cwd) { return { repoRoot: cwd, worktrees: [] }; },
      async createWorktree(options) { return { created: options }; },
      async removeWorktree(options) { return { removed: options }; }
    }
  }));
  const headers = { 'content-type': 'application/json' };
  const list = await request('/worktrees?cwd=' + encodeURIComponent(repoCwd));
  const created = await request('/worktrees', { method: 'POST', headers, body: JSON.stringify(create) });
  const removed = await request('/worktrees', { method: 'DELETE', headers, body: JSON.stringify(remove) });
  for (const response of [list, created, removed]) assert.equal(response.status, 200);
  assert.deepEqual(await list.json(), { repoRoot: repoCwd, worktrees: [] });
  assert.deepEqual(await created.json(), { created: create });
  assert.deepEqual(await removed.json(), { removed: remove });
});

test('HTTP worktrees map repository, conflict and Git errors', async () => {
  const handler = createHttpHandler({
    listWorktrees() { throw new BridgeError('NOT_GIT_REPO', 'Not a repository'); },
    createWorktree() { throw new BridgeError('WORKTREE_EXISTS', 'Already exists'); },
    removeWorktree() { throw new BridgeError('GIT_ERROR', 'Untracked files'); }
  });
  for (const [method, status, code] of [
    ['GET', 400, 'NOT_GIT_REPO'], ['POST', 409, 'WORKTREE_EXISTS'], ['DELETE', 400, 'GIT_ERROR']
  ]) {
    const response = await direct(handler, method, '/worktrees');
    assert.equal(response.status, status);
    assert.equal(response.json.error.code, code);
  }
});

test('HTTP session lists forward search and pagination filters and keep an array response', async () => {
  const manager = fakeManager();
  const calls = [];
  manager.listSessionsPage = async filters => {
    calls.push(filters);
    return { sessions: [{ threadId: 't1' }], nextCursor: filters.cursor ? null : 'page+/=' };
  };
  const handler = createHttpHandler(manager);
  const first = await direct(handler, 'GET', '/sessions?search=fuzz&limit=2');
  assert.equal(first.status, 200);
  assert.deepEqual(calls[0], { searchTerm: 'fuzz', limit: 2 });
  assert.deepEqual(first.json, [{ threadId: 't1' }]);
  assert.equal(first.headers['x-next-cursor'], 'page+/=');
  const next = await direct(handler, 'GET', '/sessions?cwd=%2Fwork&searchTerm=fuzz&cursor=page%2B%2F%3D');
  assert.deepEqual(calls[1], { cwd: '/work', searchTerm: 'fuzz', cursor: 'page+/=' });
  assert.equal(next.headers['x-next-cursor'], undefined);
});

test('HTTP session detail decodes thread IDs, supports metadata only, and maps session errors', async () => {
  const turns = [{ id: 'turn', items: [{ type: 'userMessage', text: 'Hi' }] }];
  const handler = createHttpHandler(new BridgeManager({
    store: { reconcileStaleJobs() {}, listJobs: () => [], listThreads: () => [] },
    appServerBackend: {
      async readThread({ threadId, includeTurns }) {
        if (threadId !== 'test/1') throw new Error('not found');
        return { threadId, model: 'm', daybreakEnabled: false, turns: includeTurns ? turns : [] };
      },
      async readConfig() { return { reasoningEffort: 'high', serviceTier: 'priority', daybreak: true }; }
    }
  }));
  const session = await direct(handler, 'GET', '/sessions/test%2F1');
  assert.equal(session.status, 200);
  assert.equal(session.json.threadId, 'test/1');
  assert.deepEqual(session.json.turns, turns);
  assert.deepEqual(session.json.modelInfo, {
    model: 'm', modelSource: 'thread', reasoningEffort: 'high', effortSource: 'config',
    serviceTier: 'priority', serviceTierSource: 'config', fastMode: true, daybreakEnabled: false, daybreakSource: 'thread'
  });
  const summary = await direct(handler, 'GET', '/sessions/test%2F1?includeTurns=false');
  assert.deepEqual(summary.json.turns, []);
  assert.deepEqual(summary.json.modelInfo, session.json.modelInfo);
  const missing = await direct(handler, 'GET', '/sessions/unknown');
  assert.equal(missing.status, 404);
  assert.equal(missing.json.error.code, 'SESSION_NOT_FOUND');
  assert.equal((await direct(handler, 'GET', '/sessions/%20')).status, 400);
  assert.equal((await direct(handler, 'GET', '/sessions/%zz')).status, 400);
});

test('HTTP POST and PATCH rename sessions and validate names and encoded IDs', async () => {
  const handler = createHttpHandler(new BridgeManager({
    store: { reconcileStaleJobs() {}, listThreads: () => [] }
  }));
  for (const [method, url] of [['POST', '/sessions/test%2F1/name'], ['PATCH', '/sessions/test%2F1']]) {
    const result = await direct(handler, method, url, { name: '  Project notes  ' });
    assert.equal(result.status, 200);
    assert.deepEqual(result.json, { threadId: 'test/1', name: 'Project notes', title: 'Project notes' });
    for (const body of [{ name: '' }, { name: '   ' }, {}, null]) {
      const invalid = await direct(handler, method, url, body);
      assert.equal(invalid.status, 400);
      assert.equal(invalid.json.error.code, 'INVALID_ARGUMENT');
    }
    for (const id of ['%20', '%zz']) {
      const invalid = await direct(handler, method, url.replace('test%2F1', id), { name: 'Valid' });
      assert.equal(invalid.status, 400);
      assert.equal(invalid.json.error.code, 'INVALID_THREAD_ID');
    }
  }
});

test('codex_sessions exposes and forwards optional search and pagination arguments', async () => {
  const manager = fakeManager();
  const args = { cwd: '/work', searchTerm: 'test', limit: 3, cursor: 'next' };
  manager.listSessions = async filters => [filters];
  const handler = createHttpHandler(manager);
  const list = await direct(handler, 'POST', '/mcp', { id: 1, method: 'tools/list' });
  const schema = list.json.result.tools.find(tool => tool.name === 'codex_sessions').inputSchema;
  assert.deepEqual(schema.required, []);
  assert.deepEqual(schema.properties, {
    cwd: { type: 'string' }, searchTerm: { type: 'string' }, limit: { type: 'integer', minimum: 1 }, cursor: { type: 'string' }
  });
  const call = await direct(handler, 'POST', '/mcp', {
    id: 2, method: 'tools/call', params: { name: 'codex_sessions', arguments: args }
  });
  assert.deepEqual(JSON.parse(call.json.result.content[0].text), [args]);
});

test('HTTP health reports the default working directory and respects configuration', async () => {
  const manager = new BridgeManager({
    config: {},
    store: { dataDir: process.cwd(), reconcileStaleJobs() {} },
    appServerBackend: { health: () => ({ ok: true }) }
  });
  const handler = createHttpHandler(manager);
  const { json } = await direct(handler, 'GET', '/health');
  assert.equal(json.ok, true);
  assert.ok(json.defaultCwd);
  manager.config.defaultCwd = resolve('test');
  assert.equal((await direct(handler, 'GET', '/health')).json.defaultCwd, manager.config.defaultCwd);
});

test('stateless MCP rejects GET and acknowledges DELETE without a body', async () => {
  const handler = createHttpHandler(fakeManager());
  const get = await direct(handler, 'GET', '/mcp');
  assert.equal(get.status, 405);
  assert.equal(get.headers.allow, 'POST, OPTIONS');
  assert.deepEqual(get.json, {
    error: { code: 'METHOD_NOT_ALLOWED', message: 'Method not allowed; use POST for MCP requests' }
  });
  const del = await direct(handler, 'DELETE', '/mcp');
  assert.equal(del.status, 204);
  assert.equal(del.text, '');
});

test('HTTP handler exposes jobs, reviews, SSE, sessions, and MCP', async () => {
  const handler = createHttpHandler(fakeManager());
  assert.equal((await direct(handler, 'GET', '/health')).json.ok, true);
  assert.equal((await direct(handler, 'GET', '/jobs')).json.length, 1);
  assert.equal((await direct(handler, 'POST', '/jobs', { prompt: 'hello' })).json.prompt, 'hello');
  assert.equal((await direct(handler, 'GET', '/jobs/j1')).json.status, 'completed');
  assert.equal((await direct(handler, 'GET', '/jobs/j1/result')).json.output, 'done');
  assert.match((await direct(handler, 'GET', '/jobs/j1/events')).text, /id: 1\nevent: job\.completed\ndata:/);
  assert.equal((await direct(handler, 'POST', '/reviews', { target: { type: 'uncommittedChanges' } })).json.kind, 'review');
  assert.equal((await direct(handler, 'GET', '/sessions')).json[0].threadId, 't1');
  const init = await direct(handler, 'POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } });
  assert.equal(init.json.result.protocolVersion, '2024-11-05');
  const list = await direct(handler, 'POST', '/mcp', { jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.equal(list.json.result.tools.length, 8);
  assert.equal((await direct(handler, 'POST', '/mcp', { jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
  const batch = await direct(handler, 'POST', '/mcp', [{ id: 4, method: 'ping' }, { method: 'notifications/initialized' }]);
  assert.equal(batch.json.length, 1);
  assert.equal((await direct(handler, 'OPTIONS', '/mcp', undefined, { origin: 'http://localhost:3000' })).status, 204);
});

async function httpClient(t, manager) {
  const options = { host: '127.0.0.1', port: 0, fileRoot: process.cwd() };
  try {
    const running = await startHttpServer(manager, options);
    t.after(running.close);
    return (path, init) => fetch(running.url + path, init);
  } catch (error) {
    if (!['EPERM', 'EACCES'].includes(error.code)) throw error;
    t.diagnostic(`Localhost bind denied (${error.code}), testing HTTP over in-memory streams`);
  }
  // Keep the HTTP parser, headers, body framing and streaming assertions even without a port.
  const { duplexPair } = await import('node:stream');
  const server = http.createServer(createHttpHandler(manager, options));
  return (path, { method, headers, body } = {}) => new Promise((resolve, reject) => {
    const [client, socket] = duplexPair();
    server.emit('connection', socket);
    const request = http.request({ host: options.host, path, method, headers, createConnection: () => client }, res => {
      resolve(new Response(Readable.toWeb(res), { status: res.statusCode, headers: res.headers }));
    });
    if (body !== undefined) request.setHeader('Content-Length', Buffer.byteLength(body));
    request.on('error', reject);
    request.end(body);
  });
}

test('HTTP, SSE, and MCP over localhost or in-memory streams', async t => {
  const request = await httpClient(t, fakeManager());
  const health = await request('/health').then(response => response.json());
  assert.equal(health.ok, true);
  const file = await request('/files?path=~/package.json');
  assert.equal(file.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal((await file.json()).name, 'codex-bridge');
  const events = await request('/jobs/j1/events').then(response => response.text());
  assert.match(events, /event: job\.completed/);
  const response = await request('/mcp', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/list' })
  });
  assert.equal((await response.json()).result.tools.length, 8);
});

test('HTTP interactively resolves approvals and clears them before terminal job events', async t => {
  const dataDir = mkdtempSync(join(process.cwd(), '.test-approval-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const done = Promise.withResolvers();
  const decisions = [];
  const manager = new BridgeManager({
    config: {}, store: new BridgeStore(dataDir), locks: new WorkspaceLockManager(),
    appServerBackend: {
      startRun({ onApprovalRequest, approvalPolicy, onStarted }) {
        assert.equal(approvalPolicy, 'on-request');
        const ids = { threadId: 'thread1', turnId: 'turn1' };
        onStarted(ids);
        for (const approvalId of ['one', 'two']) onApprovalRequest({ ...ids, approvalId });
        return { ...ids, done: done.promise };
      },
      resolveApproval(approvalId, decision) {
        decisions.push([approvalId, decision]);
        return { ok: true, approvalId, decision };
      },
      cancel() { done.resolve({ status: 'interrupted' }); }
    }
  });
  const handler = createHttpHandler(manager);
  const input = { prompt: 'hello', approvalPolicy: 'on-request' };
  assert.equal((await direct(handler, 'POST', '/jobs', { ...input, approvalPolicy: 'bad' })).status, 400);
  assert.equal((await direct(handler, 'POST', '/jobs', { ...input, backend: 'exec-json' })).status, 400);
  const { jobId } = (await direct(handler, 'POST', '/jobs', input)).json;
  assert.equal((await direct(handler, 'GET', '/approvals?jobId=' + jobId)).json.length, 2);
  assert.deepEqual((await direct(handler, 'GET', '/approvals?jobId=missing')).json, []);
  assert.equal((await direct(handler, 'POST', '/approvals/one', { decision: 'accept' })).json.ok, true);
  assert.equal((await direct(handler, 'POST', '/approvals/one', { decision: 'accept' })).status, 404);
  await direct(handler, 'POST', '/jobs/' + jobId + '/cancel');
  assert.deepEqual(decisions, [['one', 'accept'], ['two', 'cancel']]);
  assert.deepEqual((await direct(handler, 'GET', '/approvals')).json, []);
  const events = manager.store.readEvents(jobId).map(e => e.type);
  assert.deepEqual(events.slice(-5), ['approval/requested', 'approval/requested', 'approval/resolved', 'approval/resolved', 'job/cancelled']);
});

test('HTTP schedules and inbox use persistent records and force non-interactive jobs', async t => {
  const dataDir = mkdtempSync(join(process.cwd(), '.test-automation-http-'));
  const manager = fakeManager();
  const calls = [];
  manager.runTask = async options => { calls.push(options); return { jobId: 'j', output: 'Done' }; };
  const automations = new AutomationManager({ dataDir, manager });
  t.after(async () => { await automations.close(); rmSync(dataDir, { recursive: true, force: true }); });
  const handler = createHttpHandler(manager, { automations });
  const input = { name: 'Task', prompt: 'Check', cwd: dataDir, intervalMins: 5, approvalPolicy: 'on-request' };
  const task = (await direct(handler, 'POST', '/automations', input)).json;
  assert.deepEqual((await direct(handler, 'GET', '/automations')).json, [task]);
  const path = '/automations/' + task.id;
  assert.equal((await direct(handler, 'PATCH', path, { enabled: false })).json.enabled, false);
  const { inboxItem } = (await direct(handler, 'POST', path + '/run')).json;
  assert.equal(calls[0].approvalPolicy, 'never');
  assert.equal((await direct(handler, 'HEAD', '/inbox')).headers['x-unread-count'], '1');
  assert.deepEqual((await direct(handler, 'GET', '/inbox?status=unread')).json, [inboxItem]);
  const item = '/inbox/' + inboxItem.id;
  assert.equal((await direct(handler, 'PATCH', item, { status: 'accepted' })).json.status, 'accepted');
  assert.deepEqual((await direct(handler, 'GET', '/inbox?status=unread')).json, []);
  for (const url of [item, path]) {
    assert.equal((await direct(handler, 'DELETE', url)).status, 200);
    assert.equal((await direct(handler, 'DELETE', url)).status, 404);
  }
});

test('HTTP Studio lists and atomically saves project rules, denying arbitrary targets', async t => {
  const homeDir = mkdtempSync(join(process.cwd(), '.test-studio-http-'));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const cwd = join(homeDir, 'project');
  mkdirSync(cwd);
  const path = join(cwd, 'AGENTS.md');
  const query = new URLSearchParams({ path, cwd });
  const handler = createHttpHandler(fakeManager(), { studio: new StudioManager({ homeDir }) });
  const overview = (await direct(handler, 'GET', '/studio/overview?' + query)).json;
  assert.equal(overview.files[0].path, path);
  assert.deepEqual(overview.mcp, (await direct(handler, 'GET', '/studio/mcp')).json);
  const input = { path, cwd, content: 'hello' };
  assert.equal((await direct(handler, 'PUT', '/studio/file', input)).json.size, 5);
  assert.equal((await direct(handler, 'GET', '/studio/file?' + query)).json.content, input.content);
  assert.equal((await direct(handler, 'GET', '/studio/file?path=/etc/passwd')).status, 403);
  assert.equal((await direct(handler, 'PUT', '/studio/file', { ...input, path: join(cwd, 'code') })).status, 403);
});

test('optional token guards all API methods including MCP, SSE and files, leaving static assets and minimal health public', async t => {
  const webDistDir = mkdtempSync(join(process.cwd(), '.test-auth-'));
  t.after(() => rmSync(webDistDir, { recursive: true, force: true }));
  mkdirSync(join(webDistDir, 'assets'));
  for (const name of ['index.html', 'assets/app.js', 'favicon.svg', 'other.txt']) writeFileSync(join(webDistDir, name), 'ok');
  const manager = fakeManager();
  manager.config = { authToken: 'a+b?c' };
  const handler = createHttpHandler(manager, { webDistDir, fileRoot: webDistDir });
  for (const url of ['/', '/index.html', '/favicon.svg', '/assets/app.js', '/health']) {
    for (const method of ['GET', 'HEAD']) assert.equal((await direct(handler, method, url)).status, 200);
    assert.equal((await direct(handler, 'POST', url)).status, 401);
  }
  assert.deepEqual((await direct(handler, 'GET', '/health')).json, { ok: true, authRequired: true });
  for (const url of ['/other.txt', '/jobs', '/sessions', '/models', '/account/quota', '/worktrees', '/approvals',
    '/automations', '/inbox', '/studio/mcp', '/mcp', '/files?path=~/other.txt',
    '/files/search?' + new URLSearchParams({ cwd: webDistDir }), '/jobs/j1/events', '/jobs?token=a-b?c']) {
    const response = await direct(handler, 'GET', url);
    assert.equal(response.status, 401);
    assert.deepEqual(response.json.error, { code: 'UNAUTHORIZED', message: 'Valid access token required' });
  }
  for (const method of ['POST', 'OPTIONS', 'DELETE']) assert.equal((await direct(handler, method, '/mcp')).status, 401);
  const headers = { authorization: 'Bearer a+b?c' };
  assert.deepEqual((await direct(handler, 'GET', '/health', undefined, headers)).json, { ok: true });
  assert.equal((await direct(handler, 'POST', '/mcp', { method: 'ping', id: 1 }, headers)).status, 200);
  assert.equal((await direct(handler, 'GET', '/jobs', undefined, { 'x-bridge-token': 'a+b?c' })).status, 200);
  assert.match((await direct(handler, 'GET', '/jobs/j1/events?token=a%2Bb%3Fc')).text, /bridge-event/);
  assert.equal((await direct(handler, 'GET', '/files?path=~/other.txt&token=a%2Bb%3Fc')).text, 'ok');
  const search = await direct(handler, 'GET', '/files/search?' + new URLSearchParams({ cwd: webDistDir }),
    undefined, { 'x-bridge-token': 'a+b?c' });
  assert.equal(search.status, 200);
  assert.ok(search.json.files.some(file => file.name === 'other.txt'));
  assert.equal((await direct(createHttpHandler(manager, { authToken: '' }), 'GET', '/jobs')).status, 200);
});

test('interactive jobs fail closed if app-server is unavailable and never fall back to exec-json', async t => {
  const dataDir = mkdtempSync(join(process.cwd(), '.test-interactive-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  let execCalls = 0;
  const manager = new BridgeManager({
    config: {}, store: new BridgeStore(dataDir), locks: new WorkspaceLockManager(),
    appServerBackend: { startRun() { throw new Error('Unavailable'); } },
    execBackend: { startRun() { execCalls++; throw new Error('Unexpected fallback'); } }
  });
  await assert.rejects(manager.runTask({ prompt: 'Check', approvalPolicy: 'on-request', backend: 'auto' }), /Unavailable/);
  assert.equal(execCalls, 0);
  assert.equal(manager.listJobs()[0].status, 'failed');
});
