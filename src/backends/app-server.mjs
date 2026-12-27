import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { LineJsonRpcPeer } from '../protocol/jsonrpc.mjs';
import { BridgeError } from './interface.mjs';

const APPROVAL_METHODS = new Set([
  'item/commandExecution/requestApproval', 'item/fileChange/requestApproval',
  'applyPatchApproval', 'execCommandApproval',
]);
const LEGACY_DECISIONS = new Map([
  ['accept', 'approved'], ['acceptForSession', 'approved_for_session'],
  ['decline', 'denied'], ['cancel', 'abort'],
]);

const DEFAULT_CLIENT_INFO = {
  name: 'codex-bridge',
  title: 'Codex Bridge',
  version: '0.1.0',
};

const eventKey = (threadId, turnId) => JSON.stringify([threadId, turnId]);
const errorText = (error) => error?.message || String(error);

function toIsoTime(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(value < 1e12 ? value * 1000 : value).toISOString();
  }
  if (typeof value === 'string' && value) return value;
}

function formatWindowLabel(mins) {
  if (!mins || mins <= 0) return 'window';
  if (mins % 1440 === 0) return `${mins / 1440}d`;
  if (mins % 60 === 0) return `${mins / 60}h`;
  return `${mins}m`;
}

function normalizeWindow(id, win, limitId) {
  if (!win || typeof win.usedPercent !== 'number') return null;
  const usedPercent = Math.max(0, Math.min(100, win.usedPercent));
  const remainingPercent = Math.max(0, Math.min(100, Math.round((100 - usedPercent) * 10) / 10));
  return {
    id, limitId: limitId || 'codex', label: formatWindowLabel(win.windowDurationMins),
    windowDurationMins: win.windowDurationMins ?? null, usedPercent, remainingPercent,
    resetsAt: toIsoTime(win.resetsAt),
  };
}

function normalizeSource(source) {
  if (typeof source === 'string' && source) return source;
  if (source && typeof source === 'object') return source.kind || source.type || source.name || 'unknown';
}

function normalizeModel(model) {
  const id = model.id || model.model;
  const efforts = Array.isArray(model.supportedReasoningEfforts) ? model.supportedReasoningEfforts : [];
  const serviceTiers = (Array.isArray(model.serviceTiers) ? model.serviceTiers : [])
    .filter(tier => tier?.id)
    .map(tier => ({ id: tier.id, name: tier.name || tier.id, description: tier.description || '' }));
  return {
    id,
    displayName: model.displayName || id,
    description: model.description || '',
    isDefault: Boolean(model.isDefault),
    defaultReasoningEffort: model.defaultReasoningEffort || null,
    supportedReasoningEfforts: efforts.map(entry => typeof entry === 'string'
      ? { effort: entry, description: '' }
      : { effort: entry?.reasoningEffort || entry?.effort, description: entry?.description || '' })
      .filter(entry => entry.effort),
    serviceTiers,
    supportsFast: serviceTiers.some(tier => ['priority', 'fast'].includes(String(tier.id).toLowerCase())) ||
      (Array.isArray(model.additionalSpeedTiers) && model.additionalSpeedTiers.includes('fast')),
    daybreakAvailability: model.availableAccessPrograms?.daybreakAvailability || null,
  };
}

function normalizeThreadSummary(thread) {
  return {
    threadId: thread.id,
    name: thread.name || null,
    preview: thread.preview || '',
    summary: thread.name || thread.preview || '',
    cwd: thread.cwd || '',
    source: normalizeSource(thread.source),
    model: thread.model || undefined,
    modelProvider: thread.modelProvider || undefined,
    reasoningEffort: thread.reasoningEffort || undefined,
    serviceTier: thread.serviceTier || undefined,
    daybreakEnabled: typeof thread.daybreakEnabled === 'boolean' ? thread.daybreakEnabled : null,
    cliVersion: thread.cliVersion || undefined,
    createdAt: toIsoTime(thread.createdAt),
    updatedAt: toIsoTime(thread.updatedAt),
  };
}

function reviewText(review) {
  return typeof review === 'string' ? review : JSON.stringify(review, null, 2);
}

function changedFiles(changes) {
  return (Array.isArray(changes) ? changes : [])
    .map(change => change.path || change.filePath || change.filename).filter(Boolean);
}

function normalizeTurnItem(item) {
  const { type, id } = item;
  switch (type) {
    case 'userMessage': {
      const parts = Array.isArray(item.content) ? item.content : [];
      const text = parts.filter(part => typeof part === 'string' || part?.type === 'text')
        .map(part => typeof part === 'string' ? part : part.text).join('\n');
      const images = parts.filter(part => part?.type === 'localImage' && typeof part.path === 'string')
        .map(part => part.path);
      return { type, id, text, ...(images.length ? { images } : {}) };
    }
    case 'agentMessage':
      return { type, id, text: item.text || '', phase: item.phase || null };
    case 'exitedReviewMode':
      return { type, id, text: reviewText(item.review) };
    case 'commandExecution':
      return {
        type, id, command: item.command || '', cwd: item.cwd || '',
        status: item.status || '', exitCode: item.exitCode ?? null,
      };
    case 'fileChange':
      return { type, id, status: item.status || '', files: changedFiles(item.changes) };
    default:
      return null;
  }
}

export class AppServerBackend {
  constructor({ codexBin = 'codex', spawnFn = spawn, command, args, rpcTimeoutMs = 60000, clientInfo } = {}) {
    this.command = command || codexBin;
    this.args = args || ['app-server', '--listen', 'stdio://'];
    this.spawnFn = spawnFn;
    this.rpcTimeoutMs = rpcTimeoutMs;
    this.clientInfo = clientInfo || DEFAULT_CLIENT_INFO;
    this.connection = null;
    this.connecting = null;
    this.turns = new Map();
    this.pendingApprovals = new Map();
    this.earlyEvents = new Map();
    this.closed = false;
  }

  async connect() {
    if (this.closed) throw new Error('App-server backend is closed');
    if (this.connecting) return this.connecting;
    if (this.connection && !this.connection.dead) return this.connection;
    this.connecting = this.#startConnection();
    try {
      return await this.connecting;
    } catch (error) {
      error.canFallback = true;
      throw error;
    } finally {
      this.connecting = null;
    }
  }

  async #startConnection() {
    const child = this.spawnFn(this.command, this.args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const connection = { child, peer: null, dead: false, initializeResult: null };
    const peer = new LineJsonRpcPeer({
      input: child.stdout,
      output: child.stdin,
      onNotification: (message) => this.#onNotification(connection, message),
      onRequest: (message) => this.#onRequest(connection, message),
    });
    connection.peer = peer;
    this.connection = connection;
    child.on('error', (error) => this.#onDisconnect(connection, error));
    // A queued cancellation write can fail after the peer has removed its stream listeners.
    child.stdin.on('error', (error) => this.#onDisconnect(connection, error));
    child.on('exit', (code, signal) => {
      this.#onDisconnect(connection, new Error(`App-server exited (${signal || code})`));
    });
    peer.on('close', () => this.#onDisconnect(connection, new Error('App-server output closed')));
    try {
      connection.initializeResult = await peer.request('initialize', {
        clientInfo: this.clientInfo,
      }, { timeoutMs: this.rpcTimeoutMs });
      if (connection.dead) throw new Error('App-server exited during initialization');
      peer.notify('initialized');
      return connection;
    } catch (error) {
      this.#onDisconnect(connection, error);
      if (child.exitCode === null && !child.killed) child.kill('SIGTERM');
      throw error;
    }
  }

  #onDisconnect(connection, error) {
    if (connection.dead) return;
    connection.dead = true;
    if (this.connection === connection) this.connection = null;
    this.#cancelApprovals(connection);
    connection.peer?.close(error);
    this.earlyEvents.clear();
    for (const context of this.turns.values()) {
      if (context.connection === connection) {
        this.#finish(context, 'failed', errorText(error));
      }
    }
  }

  #onRequest(connection, message, retry = true) {
    const { method, id: rpcId, params = {} } = message;
    if (APPROVAL_METHODS.has(method) && params && !connection.dead) {
      const legacy = !method.startsWith('item/');
      const threadId = params.threadId ?? (legacy ? params.conversationId : undefined);
      const turnId = params.turnId ?? params.turn_id;
      // Older requests may only identify the thread. Never guess between simultaneous turns.
      let context = this.turns.get(eventKey(threadId, turnId));
      if (legacy && turnId == null) {
        const matches = [...this.turns.values()].filter(turn => turn.connection === connection && turn.threadId === threadId);
        if (matches.length === 1) context = matches[0];
      }
      if (!context && retry && threadId && (turnId || legacy)) {
        // A turn/start reply and its first request can share a single stdio chunk.
        queueMicrotask(() => this.#onRequest(connection, message, false));
        return;
      }
      if (context?.connection === connection && context.approvalPolicy === 'on-request' && typeof context.onApprovalRequest === 'function') {
        const approvalId = crypto.randomUUID();
        const resolve = decision => connection.peer.respond(rpcId, {
          result: { decision: legacy ? LEGACY_DECISIONS.get(decision) : decision },
        });
        this.pendingApprovals.set(approvalId, { connection, rpcId, method, threadId, turnId: context.turnId, resolve });
        try {
          context.onApprovalRequest({
            approvalId, method, params, threadId, turnId: context.turnId, createdAt: new Date().toISOString(),
            ...context.approvalDetails.get(params.itemId),
          });
          return;
        } catch {
          // If the request cannot be delivered, fail closed instead of leaving the turn blocked.
          if (!this.pendingApprovals.delete(approvalId)) return;
        }
      }
    }
    const data = { ...message.params, method: message.method, params: message.params };
    try {
      connection.peer.respond(message.id, {
        error: { code: -32601, message: 'Unsupported server request in headless middleware' },
      });
    } catch {
      // A simultaneous child exit will fail the active turn through #onDisconnect.
    }
    this.#routeEvent(connection, 'serverRequest', data);
  }

  resolveApproval(approvalId, decision) {
    if (!LEGACY_DECISIONS.has(decision)) throw new BridgeError('INVALID_ARGUMENT', 'Invalid approval decision');
    const entry = this.pendingApprovals.get(approvalId);
    if (!entry) throw new BridgeError('APPROVAL_NOT_FOUND', 'Approval is no longer pending');
    this.pendingApprovals.delete(approvalId);
    entry.resolve(decision);
    return { ok: true, approvalId, decision };
  }

  #cancelApprovals(connection, context) {
    for (const [id, entry] of this.pendingApprovals) {
      if (entry.connection !== connection) continue;
      if (context && (entry.threadId !== context.threadId || entry.turnId !== context.turnId)) continue;
      try { this.resolveApproval(id, 'cancel'); } catch { /* The pipe may already be closed. */ }
    }
  }

  #onNotification(connection, message) {
    this.#routeEvent(connection, message.method, message.params || {});
  }

  #routeEvent(connection, type, data) {
    const threadId = data.threadId ?? data.conversationId;
    const turnId = data.turnId ?? data.turn_id ?? data.turn?.id;
    const matches = [...this.turns.values()].filter((context) =>
      context.connection === connection &&
      (!threadId || context.threadId === threadId) &&
      (!turnId || context.turnId === turnId));
    if (matches.length) {
      for (const context of matches) this.#record(context, type, data);
    } else if (threadId && turnId) {
      const key = eventKey(threadId, turnId);
      const events = this.earlyEvents.get(key) || [];
      events.push({ type, data });
      this.earlyEvents.set(key, events.slice(-100));
    }
  }

  #record(context, type, data) {
    try {
      context.onEvent?.(type, data);
    } catch {
      // Event persistence errors must not block the app-server protocol reader.
    }
    if (type === 'item/started' && data.item?.id && context.approvalPolicy === 'on-request') {
      const { id, type, changes, command } = data.item;
      if (type === 'fileChange') context.approvalDetails.set(id, { files: changedFiles(changes) });
      if (type === 'commandExecution') context.approvalDetails.set(id, { command });
    } else if (type === 'item/agentMessage/delta') {
      context.deltas += typeof data.delta === 'string' ? data.delta : (data.delta?.text || '');
    } else if (type === 'item/completed') {
      const item = data.item || {};
      context.approvalDetails.delete(item.id);
      if (item.type === 'agentMessage' && typeof item.text === 'string') {
        context.messages.push(item.text);
        if (item.phase === 'final_answer') context.finalMessages.push(item.text);
        if (item.phase === 'commentary') context.sawCommentary = true;
      } else if (item.type === 'exitedReviewMode' && item.review !== undefined) {
        context.review = reviewText(item.review);
      } else if (item.type === 'fileChange') {
        for (const path of changedFiles(item.changes)) context.filesChanged.add(path);
      }
    } else if (type === 'turn/diff/updated') {
      context.diff = data.diff ?? data;
    } else if (type === 'thread/tokenUsage/updated') {
      context.tokenUsage = data.tokenUsage ?? data.usage ?? data;
    } else if (type === 'error') {
      if (!data.willRetry) context.error = data.error;
    } else if (type === 'turn/completed') {
      const status = data.turn?.status || data.status || 'completed';
      this.#finish(context, status, data.turn?.error || context.error);
    }
  }

  #finish(context, status, error) {
    if (context.finished) return;
    context.finished = true;
    this.#cancelApprovals(context.connection, context);
    this.turns.delete(eventKey(context.threadId, context.turnId));
    const messageOutput = context.finalMessages.length
      ? context.finalMessages.join('\n\n')
      : context.sawCommentary
        ? (context.messages.at(-1) || '')
        : context.messages.join('\n\n');
    const output = context.review ?? (messageOutput || context.deltas);
    context.resolveDone({
      status,
      output,
      error: error || undefined,
      tokenUsage: context.tokenUsage,
      diff: context.diff,
      filesChanged: [...context.filesChanged],
    });
  }

  async readAccountQuota() {
    const { peer } = await this.connect();
    const [rlRes, acctRes] = await Promise.allSettled([
      peer.request('account/rateLimits/read', {}, { timeoutMs: this.rpcTimeoutMs }),
      peer.request('account/read', {}, { timeoutMs: this.rpcTimeoutMs }),
    ]);
    if (rlRes.status === 'rejected') throw rlRes.reason;
    const rl = rlRes.value;
    const account = acctRes.status === 'fulfilled' ? acctRes.value?.account || null : null;
    const entries = Object.values(rl?.rateLimitsByLimitId || {});
    const rateLimits = rl?.rateLimits || entries[0] || null;
    const windows = [];
    function addWindows(entry, prefix = '') {
      for (const id of ['primary', 'secondary']) {
        const win = normalizeWindow(prefix + id, entry[id], entry.limitId);
        if (win) windows.push(win);
      }
    }
    if (rateLimits) addWindows(rateLimits);
    for (const entry of entries) {
      if (entry && entry.limitId !== rateLimits?.limitId) addWindows(entry, `${entry.limitId}-`);
    }
    return {
      ok: true,
      planType: rateLimits?.planType || account?.planType || null,
      accountType: account?.type || null,
      email: account?.email || null,
      workspaceName: account?.workspaceName || null,
      ordinaryUsageAllowed: rl?.ordinaryUsageAllowed ?? true,
      spendControlReached: Boolean(rateLimits?.spendControlReached),
      rateLimitReachedType: rateLimits?.rateLimitReachedType || null,
      windows,
      credits: rateLimits?.credits ? {
        hasCredits: Boolean(rateLimits.credits.hasCredits),
        unlimited: Boolean(rateLimits.credits.unlimited),
        balance: rateLimits.credits.balance ?? null,
      } : null,
      resetCredits: rl?.rateLimitResetCredits ? {
        availableCount: Number(rl.rateLimitResetCredits.availableCount || 0),
      } : null,
      fetchedAt: new Date().toISOString(),
    };
  }

  async readConfig() {
    const connection = await this.connect();
    const result = await connection.peer.request('config/read', {}, { timeoutMs: this.rpcTimeoutMs });
    const cfg = result?.config || result || {};
    return {
      model: cfg.model || null,
      reasoningEffort: cfg.model_reasoning_effort || null,
      serviceTier: cfg.service_tier || null,
      daybreak: typeof cfg.daybreak === 'boolean' ? cfg.daybreak : null,
    };
  }

  async listMcpServers() {
    try {
      const { peer } = await this.connect();
      const result = await peer.request('mcpServerStatus/list', {}, { timeoutMs: this.rpcTimeoutMs });
      return result?.data || [];
    } catch { return []; }
  }

  async listModels() {
    const { peer } = await this.connect();
    const result = await peer.request('model/list', {}, { timeoutMs: this.rpcTimeoutMs });
    const models = (result?.data || []).filter(model => model.hidden !== true).map(normalizeModel);
    return { models };
  }

  async listThreads({ limit = 50, cursor, cwd, searchTerm, sortKey = 'updated_at', archived = false } = {}) {
    const { peer } = await this.connect();
    const result = await peer.request('thread/list', {
      ...(limit ? { limit } : {}),
      ...(cursor ? { cursor } : {}),
      ...(cwd ? { cwd } : {}),
      ...(searchTerm ? { searchTerm } : {}),
      sortKey: sortKey || 'updated_at',
      archived: Boolean(archived),
    }, { timeoutMs: this.rpcTimeoutMs });
    return {
      threads: (result?.data || []).map(normalizeThreadSummary),
      nextCursor: result?.nextCursor || null,
    };
  }

  async readThread({ threadId, includeTurns = true } = {}) {
    const { peer } = await this.connect();
    const result = await peer.request('thread/read', { threadId, includeTurns }, { timeoutMs: this.rpcTimeoutMs });
    const thread = result?.thread || result;
    const turns = Array.isArray(thread?.turns) ? thread.turns.map(turn => ({
      id: turn.id,
      status: turn.status,
      error: turn.error || undefined,
      items: (turn.items || []).map(normalizeTurnItem).filter(Boolean),
    })) : [];
    return { ...normalizeThreadSummary(thread), turns };
  }

  async setThreadName({ threadId, name }) {
    const connection = await this.connect();
    await connection.peer.request('thread/name/set', { threadId, name }, { timeoutMs: this.rpcTimeoutMs });
    return { threadId, name };
  }

  async startRun(options = {}) {
    const connection = await this.connect();
    try {
      return await this.#startTurn(connection, options);
    } catch (error) {
      error.canFallback = false;
      throw error;
    }
  }

  async #startTurn(connection, { kind = 'task', cwd, mode, prompt, images, threadId, model, effort, serviceTier,
    reviewTarget, onEvent, onStarted, approvalPolicy = 'never', onApprovalRequest } = {}) {
    if (!['never', 'on-request'].includes(approvalPolicy)) throw new BridgeError('INVALID_ARGUMENT', 'Invalid approval policy');
    const { peer } = connection;
    const threadParams = {
      ...(threadId ? { threadId } : {}),
      cwd,
      sandbox: mode,
      approvalPolicy,
      ...(model ? { model } : {}),
      ...(serviceTier ? { serviceTier } : {}),
    };
    const threadResult = await peer.request(threadId ? 'thread/resume' : 'thread/start', threadParams, {
      timeoutMs: this.rpcTimeoutMs,
    });
    const activeThreadId = threadResult?.thread?.id || threadId;
    if (!activeThreadId) throw new Error('App-server did not return a thread ID');
    const input = [
      ...(prompt && prompt.trim() ? [{ type: 'text', text: prompt }] : []),
      ...(images || []).map(imgPath => ({ type: 'localImage', path: imgPath })),
    ];
    if (!input.length) input.push({ type: 'text', text: prompt });
    const turnResult = kind === 'review'
      ? await peer.request('review/start', {
        threadId: activeThreadId,
        target: reviewTarget || { type: 'uncommittedChanges' },
      }, { timeoutMs: this.rpcTimeoutMs })
      : await peer.request('turn/start', {
        threadId: activeThreadId,
        input,
        cwd,
        approvalPolicy,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        ...(serviceTier ? { serviceTier } : {}),
      }, { timeoutMs: this.rpcTimeoutMs });
    const runThreadId = turnResult?.reviewThreadId || activeThreadId;
    const turnId = turnResult?.turn?.id;
    if (!turnId) throw new Error('App-server did not return a turn ID');
    let resolveDone;
    const done = new Promise((resolve) => { resolveDone = resolve; });
    const context = {
      connection, threadId: runThreadId, turnId, onEvent, resolveDone,
      finished: false, deltas: '', messages: [], finalMessages: [], sawCommentary: false, review: undefined,
      tokenUsage: undefined, diff: undefined, error: undefined,
      filesChanged: new Set(), approvalDetails: new Map(), approvalPolicy, onApprovalRequest,
    };
    const key = eventKey(runThreadId, turnId);
    this.turns.set(key, context);
    onStarted?.({
      threadId: runThreadId,
      turnId,
      model: threadResult?.model ?? model,
      reasoningEffort: effort ?? threadResult?.reasoningEffort,
      serviceTier: serviceTier ?? threadResult?.serviceTier,
    });
    for (const event of this.earlyEvents.get(key) || []) this.#record(context, event.type, event.data);
    this.earlyEvents.delete(key);
    if (connection.dead) this.#finish(context, 'failed', 'App-server exited before turn completed');
    return { threadId: runThreadId, turnId, done };
  }

  async steer({ threadId, turnId, instruction }) {
    const connection = await this.connect();
    return connection.peer.request('turn/steer', {
      threadId,
      expectedTurnId: turnId,
      input: [{ type: 'text', text: instruction }],
    }, { timeoutMs: this.rpcTimeoutMs });
  }

  async cancel({ threadId, turnId }) {
    const connection = await this.connect();
    return connection.peer.request('turn/interrupt', { threadId, turnId }, {
      timeoutMs: this.rpcTimeoutMs,
    });
  }

  async health() {
    const version = spawnSync(this.command, ['--version'], { encoding: 'utf8', timeout: 5000 });
    try {
      const connection = await this.connect();
      return {
        ok: true,
        backend: 'app-server',
        version: version.error || version.status !== 0 ? undefined : version.stdout.trim(),
        userAgent: connection.initializeResult?.userAgent,
        codexHome: connection.initializeResult?.codexHome,
      };
    } catch (error) {
      return {
        ok: false,
        backend: 'app-server',
        version: version.error || version.status !== 0 ? undefined : version.stdout.trim(),
        error: errorText(error),
      };
    }
  }

  async close() {
    this.closed = true;
    const connection = this.connection;
    if (!connection) return;
    this.#onDisconnect(connection, new Error('App-server backend closed'));
    connection.child.stdin.end();
    if (connection.child.exitCode === null && !connection.child.killed) connection.child.kill('SIGTERM');
  }
}
