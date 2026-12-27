import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { AppServerBackend } from '../src/backends/app-server.mjs';

const mockServer = String.raw`
import readline from 'node:readline';
let initialized = false;
let nextTurn = 1;
let lastThreadParams;
const pendingRequests = new Map();
const send = (message) => process.stdout.write(JSON.stringify(message) + '\n');
const reply = (id, result) => send({ id, result });
const notify = (method, params) => send({ method, params });
const input = readline.createInterface({ input: process.stdin });
input.on('line', (line) => {
  const message = JSON.parse(line);
  if (message.id && !message.method) {
    const pending = pendingRequests.get(message.id);
    if (pending && message.error?.code === -32601) {
      pendingRequests.delete(message.id);
      notify('turn/completed', { threadId: pending.threadId, turn: { id: pending.turnId, status: 'completed' } });
      if (pending.exit) setTimeout(() => process.exit(0), 20);
    }
    return;
  }
  if (message.method === 'initialize') {
    reply(message.id, { userAgent: 'mock-app-server', codexHome: '/mock/codex' });
  } else if (message.method === 'initialized') {
    initialized = true;
  } else if (message.method === 'thread/start' || message.method === 'thread/resume') {
    if (!initialized) return send({ id: message.id, error: { code: -32000, message: 'missing initialized' } });
    lastThreadParams = message.params;
    reply(message.id, { thread: { id: message.params.threadId || 'thread-1' }, ...(message.params.model ? { model: message.params.model } : {}) });
  } else if (message.method === 'turn/start') {
    const turnId = 'turn-' + nextTurn++;
    const threadId = message.params.threadId;
    reply(message.id, { turn: { id: turnId } });
    notify('turn/started', { threadId, turn: { id: turnId } });
    if (message.params.input[0].text === 'hold') return;
    const output = message.params.input[0].text === 'inspect'
      ? JSON.stringify({ thread: lastThreadParams, turn: message.params }) : '最终答复';
    notify('item/agentMessage/delta', { threadId, turnId, delta: '增量' });
    notify('item/completed', { threadId, turnId, item: { type: 'agentMessage', text: output } });
    notify('item/completed', { threadId, turnId, item: { type: 'fileChange', changes: [{ path: 'src/file.mjs' }] } });
    notify('turn/diff/updated', { threadId, turnId, diff: 'example diff' });
    notify('thread/tokenUsage/updated', { threadId, turnId, tokenUsage: { totalTokens: 7 } });
    const requestId = 'server-' + turnId;
    pendingRequests.set(requestId, { threadId, turnId, exit: message.params.input[0].text === 'exit' });
    send({ id: requestId, method: 'unsupported/method', params: { threadId, turnId } });
  } else if (message.method === 'turn/steer') {
    reply(message.id, { received: message.params });
  } else if (message.method === 'turn/interrupt') {
    reply(message.id, {});
    notify('turn/completed', { threadId: message.params.threadId, turn: { id: message.params.turnId, status: 'interrupted' } });
  } else if (message.method === 'review/start') {
    const turnId = 'review-' + nextTurn++;
    const threadId = 'review-thread-1';
    reply(message.id, { reviewThreadId: threadId, turn: { id: turnId } });
    notify('item/completed', { threadId, turnId, item: { type: 'exitedReviewMode', review: { finding: 'reviewed' } } });
    notify('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } });
  }
});
`;

// Some restricted sandboxes refuse subprocess creation. In that case the same
// wire protocol is exercised with an in-process pipe-shaped mock child.
const subprocessAllowed = !spawnSync(process.execPath, ['--version'], { encoding: 'utf8' }).error;

function mockSpawn() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stdin = new EventEmitter();
  child.stderr = new EventEmitter();
  child.exitCode = null;
  child.killed = false;
  let initialized = false;
  let nextTurn = 1;
  let lastThreadParams;
  const pendingRequests = new Map();
  const send = (message) => child.stdout.emit('data', Buffer.from(`${JSON.stringify(message)}\n`));
  const reply = (id, result) => send({ id, result });
  const notify = (method, params) => send({ method, params });
  const exit = () => {
    if (child.exitCode !== null) return;
    child.exitCode = 0;
    child.stdout.emit('end');
    child.emit('exit', 0, null);
  };
  const handle = (message) => {
    if (message.id !== undefined && !message.method) {
      const pending = pendingRequests.get(message.id);
      if (pending && (pending.approval ? message.result?.decision === 'accept' : message.error?.code === -32601)) {
        pendingRequests.delete(message.id);
        notify('turn/completed', { threadId: pending.threadId, turn: { id: pending.turnId, status: 'completed' } });
        if (pending.exit) setTimeout(exit, 20);
      }
      return;
    }
    if (message.method === 'initialize') {
      reply(message.id, { userAgent: 'mock-app-server', codexHome: '/mock/codex' });
    } else if (message.method === 'initialized') {
      initialized = true;
    } else if (message.method === 'thread/start' || message.method === 'thread/resume') {
      if (!initialized) return send({ id: message.id, error: { code: -32000, message: 'missing initialized' } });
      lastThreadParams = message.params;
      reply(message.id, { thread: { id: message.params.threadId || 'thread-1' }, ...(message.params.model ? { model: message.params.model } : {}) });
    } else if (message.method === 'turn/start') {
      const turnId = `turn-${nextTurn++}`;
      const threadId = message.params.threadId;
      reply(message.id, { turn: { id: turnId } });
      notify('turn/started', { threadId, turn: { id: turnId } });
      if (message.params.input[0].text === 'hold') return;
      if (message.params.input[0].text === 'approve') {
        const id = 'approval-' + turnId;
        pendingRequests.set(id, { threadId, turnId, approval: true });
        notify('item/started', { threadId, turnId, item: {
          id: 'file', type: 'fileChange', changes: [{ path: 'notes.md' }]
        } });
        send({ id, method: 'item/fileChange/requestApproval', params: { threadId, turnId, itemId: 'file' } });
        return;
      }
      const output = message.params.input[0].text === 'inspect'
        ? JSON.stringify({ thread: lastThreadParams, turn: message.params }) : '最终答复';
      notify('item/agentMessage/delta', { threadId, turnId, delta: '增量' });
      notify('item/completed', { threadId, turnId, item: { type: 'agentMessage', text: output } });
      notify('item/completed', { threadId, turnId, item: { type: 'fileChange', changes: [{ path: 'src/file.mjs' }] } });
      notify('turn/diff/updated', { threadId, turnId, diff: 'example diff' });
      notify('thread/tokenUsage/updated', { threadId, turnId, tokenUsage: { totalTokens: 7 } });
      const requestId = `server-${turnId}`;
      pendingRequests.set(requestId, { threadId, turnId, exit: message.params.input[0].text === 'exit' });
      send({ id: requestId, method: 'unsupported/method', params: { threadId, turnId } });
    } else if (message.method === 'turn/steer') {
      reply(message.id, { received: message.params });
    } else if (message.method === 'turn/interrupt') {
      reply(message.id, {});
      notify('turn/completed', { threadId: message.params.threadId, turn: { id: message.params.turnId, status: 'interrupted' } });
    } else if (message.method === 'review/start') {
      const turnId = `review-${nextTurn++}`;
      const threadId = 'review-thread-1';
      reply(message.id, { reviewThreadId: threadId, turn: { id: turnId } });
      notify('item/completed', { threadId, turnId, item: { type: 'exitedReviewMode', review: { finding: 'reviewed' } } });
      notify('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } });
    }
  };
  child.stdin.write = (value) => {
    for (const line of String(value).split('\n').filter(Boolean)) queueMicrotask(() => handle(JSON.parse(line)));
    return true;
  };
  child.stdin.end = () => {};
  child.kill = () => { child.killed = true; exit(); return true; };
  return child;
}

const createBackend = () => new AppServerBackend({
  command: process.execPath,
  args: ['--input-type=module', '-e', mockServer],
  spawnFn: subprocessAllowed ? undefined : mockSpawn,
  rpcTimeoutMs: 3000,
});

test('readAccountQuota combines account details and distinct rate limit windows', async () => {
  const backend = new AppServerBackend({ rpcTimeoutMs: 1234 });
  const calls = [];
  const rateLimits = {
    limitId: 'codex', planType: 'pro',
    primary: { usedPercent: 18, windowDurationMins: 10080, resetsAt: 1700000000 },
    secondary: { usedPercent: 9.86, windowDurationMins: 300 },
    credits: { hasCredits: false, unlimited: false, balance: '0' }
  };
  const extra = {
    limitId: 'extra',
    primary: { usedPercent: 110, windowDurationMins: 45 },
    secondary: { usedPercent: -5 }
  };
  backend.connect = async () => ({ peer: { async request(...args) {
    calls.push(args);
    if (args[0] === 'account/read') {
      return { account: { type: 'chatgpt', email: 'user@example.com', workspaceName: 'Example', planType: 'plus' } };
    }
    return {
      rateLimits, rateLimitsByLimitId: { codex: rateLimits, extra }, ordinaryUsageAllowed: false,
      rateLimitResetCredits: { availableCount: '1', credits: [{ id: 'unused' }] }
    };
  } } });
  const quota = await backend.readAccountQuota();
  assert.deepEqual(calls, [
    ['account/rateLimits/read', {}, { timeoutMs: 1234 }],
    ['account/read', {}, { timeoutMs: 1234 }]
  ]);
  assert.equal(quota.ok, true);
  assert.equal(quota.planType, 'pro');
  assert.equal(quota.accountType, 'chatgpt');
  assert.equal(quota.email, 'user@example.com');
  assert.equal(quota.workspaceName, 'Example');
  assert.equal(quota.ordinaryUsageAllowed, false);
  assert.deepEqual(quota.credits, rateLimits.credits);
  assert.deepEqual(quota.resetCredits, { availableCount: 1 });
  assert.deepEqual(quota.windows[0], {
    id: 'primary', limitId: 'codex', label: '7d', windowDurationMins: 10080,
    usedPercent: 18, remainingPercent: 82, resetsAt: '2023-11-14T22:13:20.000Z'
  });
  assert.deepEqual(quota.windows.slice(1).map(w => [w.id, w.limitId, w.label, w.usedPercent, w.remainingPercent]), [
    ['secondary', 'codex', '5h', 9.86, 90.1],
    ['extra-primary', 'extra', '45m', 100, 0],
    ['extra-secondary', 'extra', 'window', 0, 100]
  ]);
});

test('readAccountQuota tolerates missing account details but propagates rate limit failures', async () => {
  const backend = new AppServerBackend();
  const peer = { async request(method) {
    if (method === 'account/read') throw new Error('account unavailable');
    return { rateLimitsByLimitId: { codex: {
      limitId: 'codex', primary: { usedPercent: 25 }, secondary: { usedPercent: 'unknown' }
    } } };
  } };
  backend.connect = async () => ({ peer });
  const quota = await backend.readAccountQuota();
  assert.equal(quota.ok, true);
  assert.equal(quota.email, null);
  assert.equal(quota.ordinaryUsageAllowed, true);
  assert.deepEqual(quota.windows.map(w => [w.id, w.remainingPercent]), [['primary', 75]]);
  peer.request = async method => { throw new Error(method); };
  await assert.rejects(backend.readAccountQuota(), /account\/rateLimits\/read/);
});

test('readConfig normalizes wrapped and unwrapped config/read responses', async () => {
  const backend = new AppServerBackend({ rpcTimeoutMs: 1234 });
  const config = { model: 'm', model_reasoning_effort: 'high', service_tier: 'priority', daybreak: false };
  const results = [{ config }, { ...config, daybreak: true }, {}];
  backend.connect = async () => ({ peer: { async request(...args) {
    assert.deepEqual(args, ['config/read', {}, { timeoutMs: 1234 }]);
    return results.shift();
  } } });
  const expected = { model: 'm', reasoningEffort: 'high', serviceTier: 'priority', daybreak: false };
  assert.deepEqual(await backend.readConfig(), expected);
  assert.deepEqual(await backend.readConfig(), { ...expected, daybreak: true });
  assert.deepEqual(await backend.readConfig(), { model: null, reasoningEffort: null, serviceTier: null, daybreak: null });
});

test('listModels filters hidden models and normalizes efforts, service tiers and Fast support', async () => {
  const backend = new AppServerBackend({ rpcTimeoutMs: 1234 });
  backend.connect = async () => ({ peer: { async request(...args) {
    assert.deepEqual(args, ['model/list', {}, { timeoutMs: 1234 }]);
    return { data: [
      { id: 'hidden', hidden: true },
      {
        id: 'one', displayName: 'First', description: 'Primary', isDefault: true,
        defaultReasoningEffort: 'medium',
        supportedReasoningEfforts: ['low', { reasoningEffort: 'medium', description: 'Balanced' }, { effort: 'high' }, {}],
        serviceTiers: [{ id: 'Priority', name: 'Fast', description: 'Quicker' }, { id: 'default' }, {}],
        availableAccessPrograms: { daybreakAvailability: 'available' }
      },
      { model: 'two', additionalSpeedTiers: ['fast'] },
      { id: 'three' }
    ] };
  } } });
  const basic = {
    description: '', isDefault: false, defaultReasoningEffort: null, supportedReasoningEfforts: [],
    serviceTiers: [], daybreakAvailability: null
  };
  assert.deepEqual(await backend.listModels(), { models: [
    {
      id: 'one', displayName: 'First', description: 'Primary', isDefault: true, defaultReasoningEffort: 'medium',
      supportedReasoningEfforts: [
        { effort: 'low', description: '' }, { effort: 'medium', description: 'Balanced' }, { effort: 'high', description: '' }
      ],
      serviceTiers: [{ id: 'Priority', name: 'Fast', description: 'Quicker' }, { id: 'default', name: 'default', description: '' }],
      supportsFast: true, daybreakAvailability: 'available'
    },
    { ...basic, id: 'two', displayName: 'two', supportsFast: true },
    { ...basic, id: 'three', displayName: 'three', supportsFast: false }
  ] });
});

test('listThreads requests a filtered page and normalizes thread metadata', async t => {
  const backend = createBackend();
  t.after(() => backend.close());
  const { peer } = await backend.connect();
  const calls = [];
  peer.request = async (...args) => {
    calls.push(args);
    return {
      data: [
        { id: 'one', name: 'Project', preview: 'Start', cwd: '/work', source: { kind: 'vscode' },
          model: 'm', reasoningEffort: 'high', cliVersion: '0.179.0', createdAt: 1700000000, updatedAt: 1700000123456 },
        { id: 'two', preview: 'Continue', source: { type: 'cli' }, updatedAt: '2026-01-01T00:00:00Z' }
      ],
      nextCursor: 'next'
    };
  };
  const filters = { limit: 2, cursor: 'prev', cwd: '/work', searchTerm: 'test' };
  const page = await backend.listThreads(filters);
  assert.deepEqual(calls[0], ['thread/list', { ...filters, sortKey: 'updated_at', archived: false }, { timeoutMs: 3000 }]);
  assert.equal(page.nextCursor, 'next');
  assert.deepEqual(page.threads[0], {
    threadId: 'one', name: 'Project', preview: 'Start', summary: 'Project', cwd: '/work', source: 'vscode',
    model: 'm', modelProvider: undefined, reasoningEffort: 'high', serviceTier: undefined,
    daybreakEnabled: null, cliVersion: '0.179.0',
    createdAt: '2023-11-14T22:13:20.000Z', updatedAt: '2023-11-14T22:15:23.456Z'
  });
  assert.equal(page.threads[1].summary, 'Continue');
  assert.equal(page.threads[1].source, 'cli');
  assert.equal(page.threads[1].updatedAt, '2026-01-01T00:00:00Z');
  await backend.listThreads();
  assert.deepEqual(calls[1][1], { limit: 50, sortKey: 'updated_at', archived: false });
});

test('setThreadName connects and sends thread/name/set with the configured timeout', async () => {
  const backend = new AppServerBackend({ rpcTimeoutMs: 1234 });
  const calls = [];
  backend.connect = async () => ({
    peer: { async request(...args) { calls.push(args); return {}; } }
  });
  const params = { threadId: 'one', name: '项目计划' };
  assert.deepEqual(await backend.setThreadName(params), params);
  assert.deepEqual(calls, [['thread/name/set', params, { timeoutMs: 1234 }]]);
});

test('readThread preserves the provider, service tier and all three Daybreak states', async () => {
  const backend = new AppServerBackend();
  for (const daybreakEnabled of [false, true, null, undefined]) {
    const thread = { id: 'one', modelProvider: 'provider', serviceTier: 'priority', daybreakEnabled };
    backend.connect = async () => ({ peer: { async request() { return { thread }; } } });
    const session = await backend.readThread({ threadId: thread.id });
    assert.equal(session.modelProvider, thread.modelProvider);
    assert.equal(session.serviceTier, thread.serviceTier);
    assert.equal(session.daybreakEnabled, daybreakEnabled ?? null);
  }
});

test('readThread includes conversation items without reasoning, raw command output or patches', async t => {
  const backend = createBackend();
  t.after(() => backend.close());
  const { peer } = await backend.connect();
  const calls = [];
  peer.request = async (...args) => {
    calls.push(args);
    if (!args[1].includeTurns) return { id: 'one', source: 'cli' };
    return { thread: { id: 'one', source: 'cli', turns: [
      { id: 'turn', status: 'completed', items: [
        { type: 'userMessage', id: 'u', content: [{ type: 'text', text: 'Hello' },
          { type: 'localImage', path: '/managed/one.png' }, { type: 'image' }, '再见'] },
        { type: 'reasoning', text: 'private' },
        { type: 'commandExecution', id: 'c', command: 'ls', cwd: '/work', status: 'completed',
          exitCode: 0, stdout: 'large', aggregatedOutput: 'large' },
        { type: 'fileChange', id: 'f', status: 'completed',
          changes: [{ path: 'a', diff: 'large' }, { filePath: 'b' }, { filename: 'c' }, {}] },
        { type: 'other' },
        { type: 'agentMessage', id: 'a', text: 'Done', phase: 'final_answer' },
        { type: 'exitedReviewMode', id: 'r', review: { finding: 'ok' } }
      ] },
      { id: 'fail', status: 'failed', error: { message: 'oops' } }
    ] } };
  };
  const session = await backend.readThread({ threadId: 'one' });
  assert.deepEqual(calls[0], ['thread/read', { threadId: 'one', includeTurns: true }, { timeoutMs: 3000 }]);
  assert.equal(session.threadId, 'one');
  assert.equal(session.source, 'cli');
  assert.deepEqual(session.turns, [
    { id: 'turn', status: 'completed', error: undefined, items: [
      { type: 'userMessage', id: 'u', text: 'Hello\n再见', images: ['/managed/one.png'] },
      { type: 'commandExecution', id: 'c', command: 'ls', cwd: '/work', status: 'completed', exitCode: 0 },
      { type: 'fileChange', id: 'f', status: 'completed', files: ['a', 'b', 'c'] },
      { type: 'agentMessage', id: 'a', text: 'Done', phase: 'final_answer' },
      { type: 'exitedReviewMode', id: 'r', text: '{\n  "finding": "ok"\n}' }
    ] },
    { id: 'fail', status: 'failed', error: { message: 'oops' }, items: [] }
  ]);
  const summary = await backend.readThread({ threadId: 'one', includeTurns: false });
  assert.deepEqual(calls[1][1], { threadId: 'one', includeTurns: false });
  assert.deepEqual(summary.turns, []);
});

test('startRun sends localImage input with text and for image-only turns', async t => {
  const backend = createBackend();
  t.after(() => backend.close());
  const { peer } = await backend.connect();
  const request = peer.request.bind(peer);
  const inputs = [];
  peer.request = async (method, params, options) => {
    if (method === 'turn/start') inputs.push(params.input);
    return request(method, params, options);
  };
  const withText = await backend.startRun({ prompt: 'inspect', images: ['/managed/one.png', '/managed/two.jpg'],
    cwd: process.cwd(), mode: 'read-only' });
  await withText.done;
  const imageOnly = await backend.startRun({ prompt: '  ', images: ['/managed/three.webp'],
    cwd: process.cwd(), mode: 'read-only' });
  await imageOnly.done;
  assert.deepEqual(inputs, [
    [{ type: 'text', text: 'inspect' }, { type: 'localImage', path: '/managed/one.png' },
      { type: 'localImage', path: '/managed/two.jpg' }],
    [{ type: 'localImage', path: '/managed/three.webp' }],
  ]);
});

test('startRun forwards explicit tiers to new threads and turns and reports overrides ahead of defaults', async t => {
  const backend = createBackend();
  t.after(() => backend.close());
  const { peer } = await backend.connect();
  const request = peer.request.bind(peer);
  peer.request = async (method, ...args) => {
    const result = await request(method, ...args);
    return method === 'thread/start' ? { ...result, reasoningEffort: 'medium', serviceTier: 'flex' } : result;
  };
  const starts = [];
  for (const overrides of [{ effort: 'high', serviceTier: 'priority' }, {}]) {
    const run = await backend.startRun({
      prompt: 'inspect', cwd: process.cwd(), mode: 'read-only', ...overrides,
      onStarted: info => starts.push([info.reasoningEffort, info.serviceTier])
    });
    const { thread, turn } = JSON.parse((await run.done).output);
    for (const params of [thread, turn]) {
      if (overrides.serviceTier) assert.equal(params.serviceTier, 'priority');
      else assert.equal(Object.hasOwn(params, 'serviceTier'), false);
    }
  }
  assert.deepEqual(starts, [['high', 'priority'], ['medium', 'flex']]);
});

test('app-server handshakes, streams, answers server requests, and omits unset model and effort', async () => {
  const backend = createBackend();
  try {
    const events = [];
    const starts = [];
    const run = await backend.startRun({
      kind: 'task', cwd: process.cwd(), mode: 'read-only', prompt: 'inspect',
      onEvent: (type, data) => events.push({ type, data }),
      onStarted: (value) => starts.push(value),
    });
    const done = await run.done;
    assert.equal(done.status, 'completed');
    assert.equal(done.tokenUsage.totalTokens, 7);
    assert.equal(done.diff, 'example diff');
    assert.deepEqual(done.filesChanged, ['src/file.mjs']);
    assert.equal(starts[0].threadId, 'thread-1');
    assert.equal(starts[0].turnId, run.turnId);
    const received = JSON.parse(done.output);
    assert.equal(received.thread.approvalPolicy, 'never');
    assert.equal(received.thread.sandbox, 'read-only');
    assert.equal(Object.hasOwn(received.thread, 'model'), false);
    assert.equal(Object.hasOwn(received.turn, 'model'), false);
    assert.equal(Object.hasOwn(received.turn, 'effort'), false);
    assert.ok(events.some(({ type }) => type === 'item/agentMessage/delta'));
    assert.ok(events.some(({ type }) => type === 'serverRequest'));

    const explicit = await backend.startRun({
      kind: 'task', cwd: process.cwd(), mode: 'workspace-write', prompt: 'inspect',
      threadId: run.threadId, model: 'caller-model', effort: 'caller-effort', serviceTier: 'default',
    });
    const explicitResult = JSON.parse((await explicit.done).output);
    assert.equal(explicitResult.thread.model, 'caller-model');
    assert.equal(explicitResult.turn.model, 'caller-model');
    assert.equal(explicitResult.turn.effort, 'caller-effort');
    assert.equal(explicitResult.thread.serviceTier, 'default');
    assert.equal(explicitResult.turn.serviceTier, 'default');

    const health = await backend.health();
    assert.equal(health.ok, true);
    assert.equal(health.userAgent, 'mock-app-server');
  } finally {
    await backend.close();
  }
});

test('app-server returns final answers without commentary and preserves phase-less output', async t => {
  const backend = createBackend();
  t.after(() => backend.close());
  const { peer } = await backend.connect();
  async function outputFor(messages) {
    const { threadId, turnId, done } = await backend.startRun({ prompt: 'hold', cwd: process.cwd(), mode: 'read-only' });
    for (const [phase, text] of messages) {
      peer.onNotification({ method: 'item/completed', params: {
        threadId, turnId, item: { type: 'agentMessage', phase, text }
      } });
    }
    peer.onNotification({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
    return (await done).output;
  }
  assert.equal(await outputFor([['commentary', 'Working'], ['final_answer', 'Done']]), 'Done');
  assert.equal(await outputFor([['final_answer', 'A'], ['commentary', 'Working'], ['final_answer', 'B']]), 'A\n\nB');
  assert.equal(await outputFor([['commentary', 'Working'], [null, 'Done']]), 'Done');
  assert.equal(await outputFor([[null, 'A'], [null, 'B']]), 'A\n\nB');
});

test('app-server supports steering, interrupting, and review turns', async () => {
  const backend = createBackend();
  try {
    const run = await backend.startRun({ kind: 'task', cwd: process.cwd(), mode: 'read-only', prompt: 'hold' });
    const steered = await backend.steer({ threadId: run.threadId, turnId: run.turnId, instruction: '继续' });
    assert.deepEqual(steered.received.input, [{ type: 'text', text: '继续' }]);
    assert.equal(steered.received.expectedTurnId, run.turnId);
    await backend.cancel({ threadId: run.threadId, turnId: run.turnId });
    assert.equal((await run.done).status, 'interrupted');

    const review = await backend.startRun({
      kind: 'review', cwd: process.cwd(), mode: 'read-only',
      reviewTarget: { type: 'baseBranch', branch: 'main' },
    });
    assert.equal(review.threadId, 'review-thread-1');
    assert.equal((await review.done).output, '{\n  "finding": "reviewed"\n}');
  } finally {
    await backend.close();
  }
});

test('app-server reconnects after an unexpected child exit', async () => {
  const backend = createBackend();
  try {
    const first = await backend.startRun({ kind: 'task', cwd: process.cwd(), mode: 'read-only', prompt: 'exit' });
    assert.equal((await first.done).status, 'completed');
    await delay(80);
    const second = await backend.startRun({ kind: 'task', cwd: process.cwd(), mode: 'read-only', prompt: 'again' });
    assert.equal((await second.done).output, '最终答复');
  } finally {
    await backend.close();
  }
});

test('an approval immediately following turn/start pauses until accept, then the server completes the turn', { timeout: 3000 }, async t => {
  const backend = new AppServerBackend({ spawnFn: mockSpawn });
  t.after(() => backend.close());
  const pending = Promise.withResolvers();
  const run = await backend.startRun({
    prompt: 'approve', threadId: 'existing', approvalPolicy: 'on-request', onApprovalRequest: pending.resolve
  });
  const approval = await pending.promise;
  assert.equal(approval.threadId, 'existing');
  assert.equal(approval.turnId, run.turnId);
  assert.deepEqual(approval.files, ['notes.md']);
  assert.equal(backend.turns.size, 1);
  backend.resolveApproval(approval.approvalId, 'accept');
  assert.equal((await run.done).status, 'completed');
  assert.equal(backend.pendingApprovals.size, 0);
});

test('on-request maps all v1/v2 decisions, never and unsupported methods reject', async t => {
  const backend = new AppServerBackend({ spawnFn: mockSpawn });
  t.after(() => backend.close());
  const { peer } = await backend.connect();
  const replies = [];
  const requests = [];
  const policies = [];
  const request = peer.request.bind(peer);
  peer.request = (method, params, opts) => {
    policies.push([method, params.approvalPolicy]);
    return request(method, params, opts);
  };
  peer.respond = (id, response) => replies.push({ id, ...response });
  const options = { prompt: 'hold', onApprovalRequest: approval => requests.push(approval) };
  const run = await backend.startRun({ ...options, approvalPolicy: 'on-request' });
  const params = { threadId: run.threadId, turn_id: run.turnId, command: 'ls' };
  const method = 'item/commandExecution/requestApproval';
  peer.onRequest({ id: 'first', method, params });
  assert.equal(replies.length, 0);
  assert.equal(requests.length, 1);
  const { approvalId } = requests[0];
  assert.equal(requests[0].turnId, run.turnId);
  assert.equal(requests[0].params.command, 'ls');
  assert.throws(() => backend.resolveApproval(approvalId, 'invalid'), { code: 'INVALID_ARGUMENT' });
  assert.deepEqual(backend.resolveApproval(approvalId, 'accept'), { ok: true, approvalId, decision: 'accept' });
  assert.deepEqual(replies.pop(), { id: 'first', result: { decision: 'accept' } });
  assert.throws(() => backend.resolveApproval(approvalId, 'accept'), { code: 'APPROVAL_NOT_FOUND' });
  for (const [decision, mapped] of [['accept', 'approved'], ['acceptForSession', 'approved_for_session'],
    ['decline', 'denied'], ['cancel', 'abort']]) {
    for (const name of [method, 'item/fileChange/requestApproval', 'applyPatchApproval', 'execCommandApproval']) {
      peer.onRequest({ id: name, method: name, params });
      backend.resolveApproval(requests.at(-1).approvalId, decision);
      assert.deepEqual(replies.pop(), { id: name, result: { decision: name.startsWith('item/') ? decision : mapped } });
    }
  }
  peer.onRequest({ method: 'other', id: 2, params });
  assert.equal(replies.pop().error.code, -32601);
  peer.onNotification({ method: 'turn/completed', params: { threadId: run.threadId, turn: { id: run.turnId } } });
  assert.equal((await run.done).status, 'completed');
  const next = await backend.startRun({ ...options, threadId: run.threadId });
  peer.onRequest({ id: 3, method, params: { threadId: next.threadId, turnId: next.turnId } });
  assert.equal(replies.pop().error.code, -32601);
  assert.equal(backend.pendingApprovals.size, 0);
  assert.deepEqual(policies, [['thread/start', 'on-request'], ['turn/start', 'on-request'],
    ['thread/resume', 'never'], ['turn/start', 'never']]);
});

test('turn finish cancels only its own approvals and disconnect aborts the rest', async t => {
  const backend = new AppServerBackend({ spawnFn: mockSpawn });
  t.after(() => backend.close());
  const { peer } = await backend.connect();
  const replies = [];
  peer.respond = (id, response) => replies.push([id, response.result.decision]);
  const options = { prompt: 'hold', approvalPolicy: 'on-request', onApprovalRequest() {} };
  const first = await backend.startRun(options);
  const second = await backend.startRun(options);
  for (const [run, method] of [[first, 'item/fileChange/requestApproval'], [second, 'applyPatchApproval']]) {
    peer.onRequest({ id: run.turnId, method, params: { threadId: run.threadId, turnId: run.turnId } });
  }
  await backend.cancel(first);
  await first.done;
  assert.equal(backend.pendingApprovals.size, 1);
  await backend.close();
  assert.equal((await second.done).status, 'failed');
  assert.equal(backend.pendingApprovals.size, 0);
  assert.deepEqual(replies, [[first.turnId, 'cancel'], [second.turnId, 'abort']]);
});

test('MCP server status handles unsupported app-servers', async () => {
  const backend = new AppServerBackend({ rpcTimeoutMs: 1000 });
  const calls = [];
  backend.connect = async () => ({ peer: { request(...args) {
    calls.push(args);
    if (calls.length > 1) throw new Error('Unsupported');
    return { data: [{ name: 'example' }] };
  } } });
  assert.deepEqual(await backend.listMcpServers(), [{ name: 'example' }]);
  assert.deepEqual(calls[0], ['mcpServerStatus/list', {}, { timeoutMs: 1000 }]);
  assert.deepEqual(await backend.listMcpServers(), []);
});
