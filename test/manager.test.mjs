import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { BridgeStore } from '../src/store.mjs';
import { WorkspaceLockManager } from '../src/lock.mjs';
import { BridgeManager } from '../src/manager.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(process.cwd(), '.test-manager-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

function fakeBackend({ onRun } = {}) {
  const runs = [];
  return {
    runs,
    async startRun(options) {
      const control = deferred();
      const turnId = `turn-${runs.length + 1}`;
      const threadId = `thread-${runs.length + 1}`;
      runs.push({ options, control });
      options.onStarted({ threadId, turnId });
      onRun?.(options, control);
      return { threadId, turnId, done: control.promise };
    },
    async steer() {}, async cancel(handle) { this.runs.find(run => run.options.jobId === handle.jobId)?.control.resolve({ status: 'interrupted' }); },
    async health() { return { ok: true }; }, async close() {}
  };
}

function makeManager(root, app = fakeBackend(), exec = fakeBackend()) {
  return new BridgeManager({
    config: { dataDir: root, defaultBackend: 'app-server', lockWaitMs: 1000 },
    store: new BridgeStore(path.join(root, 'data')),
    locks: new WorkspaceLockManager(),
    appServerBackend: app, execBackend: exec
  });
}

test('getAccountQuota caches until expiry and manual refresh replaces the cached value', async t => {
  let calls = 0;
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const manager = new BridgeManager({
    config: { quotaCacheMs: 500 },
    store: { reconcileStaleJobs() {} },
    appServerBackend: { async readAccountQuota() { return { ok: true, calls: ++calls }; } }
  });
  assert.equal((await manager.getAccountQuota()).calls, 1);
  now += 499;
  assert.equal((await manager.getAccountQuota()).calls, 1);
  assert.equal((await manager.getAccountQuota({ refresh: true })).calls, 2);
  now += 1;
  assert.equal((await manager.getAccountQuota()).calls, 2);
  now += 499;
  assert.equal((await manager.getAccountQuota()).calls, 3);
});

test('getAccountQuota reports unavailable backends and retries after errors', async t => {
  const backend = fakeBackend();
  const manager = makeManager(fixture(t), backend);
  assert.deepEqual(await manager.getAccountQuota(), { ok: false, error: 'Account quota is unavailable on this backend' });
  backend.readAccountQuota = async () => { throw new Error('offline'); };
  assert.deepEqual(await manager.getAccountQuota(), { ok: false, error: 'offline' });
  backend.readAccountQuota = async () => ({ ok: true, windows: [] });
  assert.deepEqual(await manager.getAccountQuota(), { ok: true, windows: [] });
});

test('listModels caches models with config defaults until refresh or expiry', async t => {
  let now = 1000;
  let calls = 0;
  t.mock.method(Date, 'now', () => now);
  const defaults = { model: 'one', reasoningEffort: 'low', serviceTier: 'flex' };
  const manager = new BridgeManager({
    config: { modelsCacheMs: 500 },
    store: { reconcileStaleJobs() {} },
    appServerBackend: {
      async readConfig() { return defaults; },
      async listModels() { return { models: [{ id: String(++calls) }] }; }
    }
  });
  const first = await manager.listModels();
  assert.deepEqual(first, { ok: true, models: [{ id: '1' }], defaults });
  now += 499;
  assert.deepEqual(await manager.listModels(), first);
  const refreshed = await manager.listModels({ refresh: true });
  assert.deepEqual(refreshed.models, [{ id: '2' }]);
  now += 499;
  assert.deepEqual(await manager.listModels(), refreshed);
  now += 1;
  assert.deepEqual((await manager.listModels()).models, [{ id: '3' }]);
});

test('listModels preserves defaults when unavailable and retries after a failure', async t => {
  const defaults = { model: 'one' };
  const backend = { readConfig: async () => defaults };
  const manager = makeManager(fixture(t), backend);
  assert.deepEqual(await manager.listModels(), {
    ok: false, models: [], defaults, error: 'Model list is unavailable on this backend'
  });
  backend.listModels = async () => { throw new Error('offline'); };
  assert.deepEqual(await manager.listModels(), { ok: false, models: [], defaults, error: 'offline' });
  backend.listModels = async () => ({ models: [{ id: 'one' }] });
  assert.deepEqual(await manager.listModels(), { ok: true, models: [{ id: 'one' }], defaults });
});

test('runTask validates and stores explicit tiers and omits unset overrides from backend options', async t => {
  const root = fixture(t);
  const app = fakeBackend({ onRun: (_, control) => control.resolve({ status: 'completed' }) });
  const manager = makeManager(root, app);
  const task = { prompt: 'test', cwd: root, wait: true };
  await assert.rejects(manager.runTask({ ...task, serviceTier: 'invalid' }), { code: 'INVALID_ARGUMENT' });
  assert.equal(manager.listJobs().length, 0);
  assert.equal(app.runs.length, 0);
  for (const [serviceTier, expected] of [['fast', 'priority'], [' Priority ', 'priority'], ['flex', 'flex'], ['default', 'default']]) {
    const job = await manager.runTask({ ...task, serviceTier });
    assert.equal(job.serviceTier, expected);
    assert.equal(app.runs.at(-1).options.serviceTier, expected);
  }
  for (const overrides of [{}, { serviceTier: '  ', model: '', effort: '' }]) {
    const job = await manager.runTask({ ...task, ...overrides });
    for (const key of ['model', 'effort', 'serviceTier']) {
      assert.equal(Object.hasOwn(job, key), false);
      assert.equal(Object.hasOwn(app.runs.at(-1).options, key), false);
    }
  }
  await manager.shutdown();
});

test('write lock serializes tasks and reports holder on timeout', async t => {
  const root = fixture(t);
  const app = fakeBackend();
  const manager = makeManager(root, app);
  const first = await manager.runTask({ prompt: 'first', cwd: root, mode: 'workspace-write' });
  let secondStarted = false;
  const secondPromise = manager.runTask({ prompt: 'second', cwd: root, mode: 'workspace-write' }).then(value => { secondStarted = true; return value; });
  await assert.rejects(manager.runTask({ prompt: 'third', cwd: root, mode: 'workspace-write', lockWaitMs: 20 }), error => {
    assert.equal(error.code, 'WORKSPACE_LOCKED');
    assert.equal(error.details.holderJobId, first.jobId);
    return true;
  });
  assert.equal(secondStarted, false);
  app.runs[0].control.resolve({ status: 'completed', output: 'done first' });
  const second = await secondPromise;
  assert.equal(app.runs.length, 2);
  assert.equal(second.status, 'running');
  app.runs[1].control.resolve({ status: 'completed', output: 'done second' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(manager.getResult(second.jobId).output, 'done second');
  await manager.shutdown();
});

test('read-only jobs run together and timed wait keeps job alive', async t => {
  const root = fixture(t);
  const app = fakeBackend();
  const manager = makeManager(root, app);
  const [a, b] = await Promise.all([
    manager.runTask({ prompt: 'a', cwd: root, mode: 'read-only' }),
    manager.runTask({ prompt: 'b', cwd: root, mode: 'read-only' })
  ]);
  assert.equal(app.runs.length, 2);
  const pending = manager.runTask({ prompt: 'wait', cwd: root, wait: true, waitTimeoutMs: 10 });
  const timed = await pending;
  assert.equal(timed.timedOutWaiting, true);
  assert.equal(manager.getStatus(timed.jobId).status, 'running');
  for (const run of app.runs) run.control.resolve({ status: 'completed', output: run.options.prompt });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(manager.getStatus(a.jobId).status, 'completed');
  assert.equal(manager.getStatus(b.jobId).status, 'completed');
  assert.equal(manager.getStatus(timed.jobId).status, 'completed');
  await manager.shutdown();
});

test('auto backend falls back only on startup failure', async t => {
  const root = fixture(t);
  const app = { async startRun() { throw new Error('initialize failed'); }, async health() { return { ok: false }; }, async close() {} };
  const exec = fakeBackend();
  const manager = makeManager(root, app, exec);
  const job = await manager.runTask({ prompt: 'fallback', cwd: root, backend: 'auto' });
  assert.equal(job.backend, 'exec-json');
  assert.equal(exec.runs.length, 1);
  assert.equal(manager.getStatus(job.jobId).events.some(event => event.type === 'backend/fallback'), true);
  exec.runs[0].control.resolve({ status: 'completed', output: 'exec output' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(manager.getResult(job.jobId).output, 'exec output');
  await manager.shutdown();
});

test('auto backend does not retry an app turn failure through exec', async t => {
  const root = fixture(t);
  const app = { async startRun() { throw Object.assign(new Error('turn/start failed'), { canFallback: false }); }, async health() { return { ok: true }; }, async close() {} };
  const exec = fakeBackend();
  const manager = makeManager(root, app, exec);
  await assert.rejects(manager.runTask({ prompt: 'once', cwd: root, backend: 'auto' }), /turn\/start failed/);
  assert.equal(exec.runs.length, 0);
  assert.equal(manager.listJobs()[0].status, 'failed');
  await manager.shutdown();
});

test('cancellation during backend startup does not restart the job', async t => {
  const root = fixture(t);
  const startup = deferred();
  const completion = deferred();
  let cancelled = false;
  const app = {
    async startRun() { return startup.promise; },
    async cancel() { cancelled = true; completion.resolve({ status: 'interrupted' }); },
    async health() { return { ok: true }; }, async close() {}
  };
  const manager = makeManager(root, app);
  const pending = manager.runTask({ prompt: 'slow start', cwd: root, mode: 'workspace-write' });
  await new Promise(resolve => setImmediate(resolve));
  const jobId = manager.listJobs()[0].jobId;
  assert.equal(manager.getStatus(jobId).status, 'queued');
  assert.equal((await manager.cancelJob(jobId)).status, 'cancelled');
  startup.resolve({ threadId: 't', turnId: 'turn', done: completion.promise });
  assert.equal((await pending).status, 'cancelled');
  assert.equal(cancelled, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(manager.getStatus(jobId).status, 'cancelled');
  await manager.shutdown();
});

test('health degrades if a backend throws synchronously', async t => {
  const root = fixture(t);
  const manager = makeManager(root, { health() { throw new Error('broken'); } }, fakeBackend());
  const health = await manager.health();
  assert.equal(health.ok, true);
  assert.equal(health.appServer.ok, false);
  assert.match(health.appServer.error, /broken/);
});

test('session pages merge Codex and bridge threads and append matching local entries only on page one', async t => {
  const root = fixture(t);
  const calls = [];
  const app = {
    async listThreads(filters) {
      calls.push(filters);
      if (filters.cursor) return { threads: [{ threadId: 'more', preview: 'More fuzz' }] };
      return {
        threads: [
          { threadId: 'shared', name: 'Fuzz', preview: 'Preview', source: 'vscode', updatedAt: '2000-01-01' },
          { threadId: 'external', preview: 'Fuzz test', source: 'cli', updatedAt: '1999-01-01' }
        ],
        nextCursor: 'next'
      };
    }
  };
  const manager = makeManager(root, app);
  manager.store.upsertThread({ threadId: 'shared', cwd: root, backend: 'exec-json', lastJobId: 'last', summary: 'Old' });
  manager.store.upsertThread({ threadId: 'local', cwd: root, summary: 'FUZZ cases' });
  manager.store.upsertThread({ threadId: 'unrelated', cwd: root, summary: 'Unrelated' });
  manager.store.upsertThread({ threadId: 'other', cwd: process.cwd(), summary: 'Fuzz cases' });
  const filters = { cwd: path.relative(process.cwd(), root), searchTerm: 'fuzz', limit: 3 };
  const page = await manager.listSessionsPage(filters);
  assert.deepEqual(calls[0], { ...filters, cwd: root, cursor: undefined });
  assert.equal(page.nextCursor, 'next');
  assert.deepEqual(page.sessions.map(s => s.threadId), ['local', 'shared', 'external']);
  const [local, shared, external] = page.sessions;
  assert.equal(local.source, 'codex-bridge');
  assert.equal(shared.lastJobId, 'last');
  assert.equal(shared.backend, 'exec-json');
  assert.equal(shared.title, 'Fuzz');
  assert.equal(shared.summary, 'Fuzz');
  assert.equal(shared.source, 'vscode');
  assert.ok(shared.createdAt);
  assert.equal(external.backend, 'app-server');
  assert.equal(external.summary, 'Fuzz test');
  assert.deepEqual(await manager.listSessions({ ...filters, limit: 2 }), [local, shared]);
  const next = await manager.listSessionsPage({ ...filters, cursor: 'next' });
  assert.equal(calls.at(-1).cursor, 'next');
  assert.deepEqual(next.sessions.map(s => s.threadId), ['more']);
  assert.equal(next.nextCursor, null);
});

test('session search and limits also work locally with or without app-server', async t => {
  const root = fixture(t);
  let requests = 0;
  const manager = makeManager(root, { async listThreads() { requests++; throw new Error('offline'); } });
  manager.store.upsertThread({ threadId: 'alpha', cwd: root, preview: 'First preview' });
  manager.store.upsertThread({ threadId: 'beta', cwd: root, name: 'Second name' });
  const page = await manager.listSessionsPage({ searchTerm: 'PrEView', cursor: 'old' });
  assert.equal(page.nextCursor, null);
  assert.deepEqual(page.sessions.map(s => s.threadId), ['alpha']);
  assert.equal((await manager.listSessions({ includeLocalOnly: true, searchTerm: 'SECOND' }))[0].threadId, 'beta');
  assert.equal(requests, 1);
  assert.equal((await manager.listSessions({ searchTerm: root, limit: 1 })).length, 1);
  manager.appServerBackend = undefined;
  assert.equal((await manager.listSessions({ searchTerm: 'BETA' }))[0].threadId, 'beta');
});

test('renameSession syncs the trimmed name and updates only existing local threads', async t => {
  const root = fixture(t);
  const calls = [];
  const manager = makeManager(root, { async setThreadName(params) { calls.push(params); } });
  manager.store.upsertThread({ threadId: 'shared', cwd: root, lastJobId: 'last', summary: 'Old' });
  const renamed = await manager.renameSession('shared', '  New title  ');
  assert.deepEqual(renamed, { threadId: 'shared', name: 'New title', title: 'New title' });
  await manager.renameSession('external', 'External');
  assert.deepEqual(calls, [
    { threadId: 'shared', name: 'New title' },
    { threadId: 'external', name: 'External' }
  ]);
  const threads = manager.store.listThreads();
  assert.equal(threads.length, 1);
  assert.deepEqual(threads[0], { ...threads[0], ...renamed, summary: 'New title', cwd: root, lastJobId: 'last' });

  manager.appServerBackend.setThreadName = async () => { throw new Error('Rename failed'); };
  await assert.rejects(manager.renameSession('shared', 'Rejected'), /Rename failed/);
  assert.deepEqual(manager.store.listThreads(), threads);
  manager.appServerBackend = undefined;
  await manager.renameSession('shared', 'Local only');
  assert.equal(manager.store.listThreads()[0].name, 'Local only');
});

test('renameSession rejects invalid IDs and names before contacting Codex', async t => {
  const manager = makeManager(fixture(t), { async setThreadName() { assert.fail('Unexpected rename'); } });
  for (const value of ['', '  ', null, 42]) {
    await assert.rejects(manager.renameSession(value, 'Title'), {
      code: 'INVALID_THREAD_ID', message: 'threadId must be a non-empty string'
    });
    await assert.rejects(manager.renameSession('one', value), {
      code: 'INVALID_ARGUMENT', message: 'Session name must be a non-empty string'
    });
  }
});

test('getSession resolves model settings and their sources from thread, job and config', async t => {
  const root = fixture(t);
  const app = {
    async readConfig() { return { model: 'global', reasoningEffort: 'low', serviceTier: 'fast', daybreak: true }; },
    async readThread({ threadId }) {
      return { threadId, model: 'remote', reasoningEffort: 'medium', serviceTier: 'default', daybreakEnabled: false };
    }
  };
  const manager = makeManager(root, app);
  manager.store.upsertThread({ threadId: 'shared', model: 'indexed' });
  manager.store.createJob({
    jobId: 'last', threadId: 'shared', status: 'completed', createdAt: '2025-01-01',
    model: 'job-model', effort: 'high', reasoningEffort: 'medium', serviceTier: 'priority'
  });
  function checkSettings(session, settings, sources) {
    assert.deepEqual(session.modelInfo, { ...settings, ...sources });
    for (const [key, value] of Object.entries(settings)) assert.equal(session[key], value, key);
  }
  checkSettings(await manager.getSession('shared'), {
    model: 'remote', reasoningEffort: 'medium', serviceTier: 'default', fastMode: false, daybreakEnabled: false
  }, { modelSource: 'thread', effortSource: 'thread', serviceTierSource: 'thread', daybreakSource: 'thread' });

  app.readThread = async ({ threadId }) => ({ threadId, daybreakEnabled: null });
  checkSettings(await manager.getSession('external'), {
    model: 'global', reasoningEffort: 'low', serviceTier: 'fast', fastMode: true, daybreakEnabled: true
  }, { modelSource: 'config', effortSource: 'config', serviceTierSource: 'config', daybreakSource: 'config' });

  const jobSettings = { model: 'job-model', reasoningEffort: 'high', serviceTier: 'priority', fastMode: true, daybreakEnabled: true };
  const jobSources = { modelSource: 'job', effortSource: 'job', serviceTierSource: 'job', daybreakSource: 'config' };
  checkSettings(await manager.getSession('shared'), jobSettings, jobSources);
  app.readThread = async () => { throw new Error('offline'); };
  checkSettings(await manager.getSession('shared'), jobSettings, jobSources);
});

test('getSession tolerates config errors, retries and caches successful reads until expiry', async t => {
  let now = 1000;
  let calls = 0;
  t.mock.method(Date, 'now', () => now);
  const manager = makeManager(fixture(t), {
    async readConfig() {
      if (++calls === 1) throw new Error('unavailable');
      return { serviceTier: calls === 2 ? 'flex' : 'FAST', daybreak: false };
    }
  });
  manager.store.upsertThread({ threadId: 'local', model: 'indexed' });
  assert.deepEqual((await manager.getSession('local')).modelInfo, {
    model: 'indexed', modelSource: 'job', reasoningEffort: null, effortSource: null,
    serviceTier: null, serviceTierSource: null, fastMode: null, daybreakEnabled: null, daybreakSource: null
  });
  const session = await manager.getSession('local');
  assert.equal(session.fastMode, false);
  assert.equal(session.daybreakEnabled, false);
  now += 14999;
  assert.equal((await manager.getSession('local')).fastMode, false);
  assert.equal(calls, 2);
  now += 1;
  assert.equal((await manager.getSession('local')).fastMode, true);
  assert.equal(calls, 3);
});

test('getSession combines remote history with jobs and recovers chronological output when offline', async t => {
  const root = fixture(t);
  const turns = [{ id: 'remote', items: [{ type: 'userMessage', text: 'Hello' }] }];
  const app = {
    async readThread({ threadId, includeTurns }) {
      return { threadId, source: 'vscode', cwd: root, turns: includeTurns ? turns : [] };
    }
  };
  const manager = makeManager(root, app);
  const external = await manager.getSession('external');
  assert.deepEqual(external.turns, turns);
  assert.deepEqual(external.jobs, []);
  assert.equal(external.backend, 'app-server');
  manager.store.upsertThread({ threadId: 'shared', cwd: root, backend: 'exec-json', lastJobId: 'old' });
  for (const [jobId, threadId, createdAt] of [
    ['old', 'shared', '2025-01-01'], ['new', 'shared', '2025-01-02'], ['other', 'unindexed', '2025-01-03']
  ]) {
    manager.store.createJob({ jobId, threadId, createdAt, cwd: root, status: 'completed' });
    manager.store.writeOutput(jobId, jobId + ' reply');
  }
  const session = await manager.getSession('shared');
  assert.deepEqual(session.turns, turns);
  assert.equal(session.lastJobId, 'new');
  assert.equal(session.backend, 'exec-json');
  assert.equal(session.source, 'vscode');
  assert.deepEqual(session.jobs.map(j => j.jobId), ['new', 'old']);
  assert.deepEqual((await manager.getSession('shared', { includeTurns: false })).turns, []);

  app.readThread = async () => { throw new Error('missing'); };
  const fallback = await manager.getSession('shared');
  assert.equal(fallback.lastJobId, 'new');
  assert.equal(fallback.source, 'codex-bridge');
  assert.deepEqual(fallback.turns.map(turn => turn.items[0].text), ['old reply', 'new reply']);
  assert.deepEqual((await manager.getSession('shared', { includeTurns: false })).turns, []);
  await assert.rejects(manager.getSession('missing'), { code: 'SESSION_NOT_FOUND', message: 'Session not found: missing' });
  manager.appServerBackend = undefined;
  assert.equal((await manager.getSession('unindexed')).turns[0].items[0].text, 'other reply');
  await assert.rejects(manager.getSession('missing'), { code: 'SESSION_NOT_FOUND' });
  for (const id of [' ', '', null, 1]) {
    await assert.rejects(manager.getSession(id), { code: 'INVALID_THREAD_ID' });
  }
});

test('store persists metadata, ordered events, output, threads, and reconciles stale jobs', t => {
  const root = fixture(t);
  const store = new BridgeStore(root);
  const jobId = store.newJobId('task');
  store.createJob({ jobId, kind: 'task', cwd: root, status: 'running', ownerPid: 99999999, createdAt: new Date().toISOString() });
  store.appendEvent(jobId, 'first', { n: 1 });
  store.appendEvent(jobId, 'second', { n: 2 });
  store.writeOutput(jobId, 'final');
  store.upsertThread({ threadId: 'thread-1', cwd: root, backend: 'exec-json', lastJobId: jobId, summary: 'final' });
  assert.deepEqual(store.readEvents(jobId).map(event => event.seq), [1, 2]);
  assert.equal(store.readEvents(jobId, { sinceSeq: 1 }).length, 1);
  assert.equal(store.readOutput(jobId), 'final');
  assert.equal(store.listThreads()[0].threadId, 'thread-1');
  assert.equal(fs.existsSync(store.jobPaths(jobId).meta), true);
  store.reconcileStaleJobs();
  assert.equal(store.readJob(jobId).status, 'failed');
  assert.equal(store.readJob(jobId).error.message, 'Process exited before job completed');
  assert.deepEqual(store.readEvents(jobId).map(event => event.seq), [1, 2, 3]);
});
