import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { BridgeError, SANDBOX_MODES, TERMINAL_STATUSES } from './backends/interface.mjs';
import { WorktreeManager } from './worktree.mjs';
import { AttachmentStore, MAX_IMAGES_PER_JOB } from './attachments.mjs';

const BACKENDS = new Set(['auto', 'app-server', 'exec-json']);
const REVIEW_TYPES = new Set(['uncommittedChanges', 'baseBranch', 'commit', 'custom']);
const SERVICE_TIERS = new Set(['default', 'priority', 'flex']);

function validateThreadId(threadId) {
  if (typeof threadId !== 'string' || !threadId.trim()) {
    throw new BridgeError('INVALID_THREAD_ID', 'threadId must be a non-empty string');
  }
}

function normalizeServiceTier(tier) {
  if (tier === undefined || tier === null || tier === '') return undefined;
  const normalized = String(tier).trim().toLowerCase();
  if (!normalized) return undefined;
  const mapped = normalized === 'fast' ? 'priority' : normalized;
  if (!SERVICE_TIERS.has(mapped)) throw new BridgeError('INVALID_ARGUMENT', `Invalid serviceTier: ${tier}`);
  return mapped;
}

function isFastServiceTier(tier) {
  if (!tier) return null;
  return ['priority', 'fast'].includes(String(tier).toLowerCase());
}

function settingWithSource(thread, job, config) {
  if (thread) return [thread, 'thread'];
  if (job) return [job, 'job'];
  if (config) return [config, 'config'];
  return [null, null];
}

export class BridgeManager {
  constructor({ config, store, locks, appServerBackend, execBackend, worktreeManager, attachments }) {
    this.config = config;
    this.store = store;
    this.locks = locks;
    this.worktreeManager = worktreeManager ?? (store?.dataDir ? new WorktreeManager({ dataDir: store.dataDir }) : null);
    this.attachments = attachments ?? (store?.dataDir ? new AttachmentStore({ dataDir: store.dataDir }) : null);
    this.appServerBackend = appServerBackend;
    this.execBackend = execBackend;
    this.quotaCache = null;
    this.quotaTtlMs = config?.quotaCacheMs ?? 30000;
    this.configCache = null;
    this.configTtlMs = config?.configCacheMs ?? 15000;
    this.modelsCache = null;
    this.modelsTtlMs = config?.modelsCacheMs ?? 60000;
    this.events = new EventEmitter();
    this.events.setMaxListeners(0);
    this.active = new Map();
    this.pendingApprovals = new Map();
    this.starting = new Map();
    this.store.reconcileStaleJobs();
  }

  subscribeJobEvents(jobId, listener) {
    const key = `job:${jobId}`;
    this.events.on(key, listener);
    return () => this.events.off(key, listener);
  }

  emitJobEvent(jobId, type, data) {
    const event = this.store.appendEvent(jobId, type, data);
    this.events.emit(`job:${jobId}`, event);
    return event;
  }

  async health() {
    const [app, exec] = await Promise.allSettled([
      Promise.resolve().then(() => this.appServerBackend?.health?.() ?? { ok: false, error: 'App server unavailable' }),
      Promise.resolve().then(() => this.execBackend?.health?.() ?? { ok: false, error: 'Exec backend unavailable' })
    ]);
    const appServer = app.status === 'fulfilled' ? app.value : { ok: false, error: app.reason?.message || String(app.reason) };
    const execJson = exec.status === 'fulfilled' ? exec.value : { ok: false, error: exec.reason?.message || String(exec.reason) };
    return {
      ok: Boolean(appServer.ok || execJson.ok),
      appServer,
      execJson,
      activeJobs: this.active.size,
      dataDir: this.store.dataDir,
      defaultCwd: this.config?.defaultCwd || process.env.CODEX_BRIDGE_DEFAULT_CWD || process.cwd()
    };
  }

  async getAccountQuota({ refresh = false } = {}) {
    if (!refresh && this.quotaCache && Date.now() - this.quotaCache.at < this.quotaTtlMs) {
      return this.quotaCache.value;
    }
    if (typeof this.appServerBackend?.readAccountQuota !== 'function') {
      return { ok: false, error: 'Account quota is unavailable on this backend' };
    }
    try {
      const value = await this.appServerBackend.readAccountQuota();
      if (value.ok) this.quotaCache = { at: Date.now(), value };
      return value;
    } catch (error) {
      return { ok: false, error: error?.message || String(error) };
    }
  }

  async getCodexConfig() {
    if (this.configCache && Date.now() - this.configCache.at < this.configTtlMs) {
      return this.configCache.value;
    }
    if (typeof this.appServerBackend?.readConfig !== 'function') return null;
    try {
      const value = await this.appServerBackend.readConfig();
      this.configCache = { at: Date.now(), value };
      return value;
    } catch {
      return null;
    }
  }

  async listModels({ refresh = false } = {}) {
    if (!refresh && this.modelsCache && Date.now() - this.modelsCache.at < this.modelsTtlMs) {
      return this.modelsCache.value;
    }
    const defaults = await this.getCodexConfig() || null;
    if (typeof this.appServerBackend?.listModels !== 'function') {
      return { ok: false, models: [], defaults, error: 'Model list is unavailable on this backend' };
    }
    try {
      const result = await this.appServerBackend.listModels();
      const value = { ok: true, models: result?.models || [], defaults };
      this.modelsCache = { at: Date.now(), value };
      return value;
    } catch (error) {
      return { ok: false, models: [], defaults, error: error?.message || String(error) };
    }
  }

  listApprovals({ jobId } = {}) {
    return [...this.pendingApprovals.values()].filter(approval => !jobId || approval.jobId === jobId);
  }

  #approvalResolved({ jobId, approvalId }, decision) {
    if (this.pendingApprovals.delete(approvalId)) {
      this.emitJobEvent(jobId, 'approval/resolved', { jobId, approvalId, decision });
    }
  }

  async resolveApproval(approvalId, decision) {
    const approval = this.pendingApprovals.get(approvalId);
    if (!approval) throw new BridgeError('APPROVAL_NOT_FOUND', 'Approval is no longer pending');
    const result = await this.appServerBackend.resolveApproval(approvalId, decision);
    this.#approvalResolved(approval, decision);
    return result;
  }

  #clearApprovals(jobId, interrupt = false) {
    for (const approval of this.listApprovals({ jobId })) {
      // A finished turn has already answered its pending RPCs. An interrupt may still be blocked on one.
      if (interrupt) {
        try { this.appServerBackend.resolveApproval(approval.approvalId, 'cancel'); }
        catch { /* The turn may already have disconnected. */ }
      }
      this.#approvalResolved(approval, 'cancel');
    }
  }

  async runTask({ prompt, cwd = process.cwd(), mode = 'read-only', threadId, model, effort, serviceTier, backend,
    approvalPolicy = 'never', wait = false, waitTimeoutMs = 300000, lockWaitMs, images } = {}) {
    if (images !== undefined && (!Array.isArray(images) || images.some(image => typeof image !== 'string'))) {
      throw new BridgeError('INVALID_ARGUMENT', 'images must be an array of paths');
    }
    if (images?.length > MAX_IMAGES_PER_JOB) throw new BridgeError('INVALID_ARGUMENT', `At most ${MAX_IMAGES_PER_JOB} images are allowed`);
    const validatedImages = images?.map(image => {
      if (!this.attachments) throw new BridgeError('FORBIDDEN', 'Image path is not a managed attachment');
      return this.attachments.validateAttachmentPath(image);
    });
    if (typeof prompt !== 'string' || (!prompt.trim() && !validatedImages?.length)) {
      throw new BridgeError('INVALID_PROMPT', 'Prompt must be a non-empty string unless images are provided');
    }
    if (!SANDBOX_MODES.includes(mode)) throw new BridgeError('INVALID_MODE', `Invalid sandbox mode: ${mode}`);
    if (!['never', 'on-request'].includes(approvalPolicy)) throw new BridgeError('INVALID_ARGUMENT', 'Invalid approval policy');
    return this.startJob({ kind: 'task', prompt, cwd, mode, threadId, model, effort, serviceTier, backend, approvalPolicy, wait, waitTimeoutMs, lockWaitMs,
      ...(images !== undefined ? { images: validatedImages } : {}) });
  }

  saveAttachment(input) {
    if (!this.attachments) throw new BridgeError('INVALID_ARGUMENT', 'Attachment storage is unavailable');
    return this.attachments.saveBase64(input);
  }

  async runReview({ cwd = process.cwd(), target = { type: 'uncommittedChanges' }, threadId, model, backend, wait = false, waitTimeoutMs = 300000 } = {}) {
    if (!target || !REVIEW_TYPES.has(target.type)) throw new BridgeError('INVALID_REVIEW_TARGET', 'Invalid review target');
    if (target.type === 'baseBranch' && !target.branch) throw new BridgeError('INVALID_REVIEW_TARGET', 'Base branch is required');
    if (target.type === 'commit' && !target.sha) throw new BridgeError('INVALID_REVIEW_TARGET', 'Commit SHA is required');
    if (target.type === 'custom' && !target.instructions) throw new BridgeError('INVALID_REVIEW_TARGET', 'Custom instructions are required');
    return this.startJob({ kind: 'review', cwd, mode: 'read-only', target, threadId, model, backend, wait, waitTimeoutMs });
  }

  async startJob({ kind, prompt, cwd, mode, target, threadId, model, effort, serviceTier: tier, backend, approvalPolicy = 'never', wait, waitTimeoutMs, lockWaitMs, images }) {
    const serviceTier = normalizeServiceTier(tier);
    const overrides = {
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(serviceTier ? { serviceTier } : {})
    };
    const resolvedCwd = path.resolve(cwd);
    if (!fs.existsSync(resolvedCwd) || !fs.statSync(resolvedCwd).isDirectory()) throw new BridgeError('INVALID_CWD', `Directory does not exist: ${resolvedCwd}`);
    const requestedBackend = backend || this.config.defaultBackend || 'auto';
    if (!BACKENDS.has(requestedBackend)) throw new BridgeError('INVALID_BACKEND', `Invalid backend: ${requestedBackend}`);
    if (approvalPolicy === 'on-request' && requestedBackend === 'exec-json') {
      throw new BridgeError('INVALID_BACKEND', 'Interactive approvals require app-server');
    }
    const jobId = this.store.newJobId(kind);
    const release = await this.locks.acquire(resolvedCwd, mode, jobId, lockWaitMs ?? this.config.lockWaitMs);
    const createdAt = new Date().toISOString();
    let job;
    try {
      job = this.store.createJob({
        jobId, kind, cwd: resolvedCwd, mode, approvalPolicy, status: 'queued',
        backend: requestedBackend, ownerPid: process.pid, createdAt, updatedAt: createdAt,
        ...(threadId ? { threadId } : {}), ...overrides, ...(target ? { target } : {}),
        ...(images !== undefined ? { images } : {})
      });
      this.emitJobEvent(jobId, 'job/queued', { backend: requestedBackend });
    } catch (error) { release(); throw error; }

    const startup = { cancelled: false };
    this.starting.set(jobId, startup);
    let selected = requestedBackend === 'exec-json' ? 'exec-json' : 'app-server';
    let turnBegan = false;
    const onEvent = (type, data) => this.emitJobEvent(jobId, type, data);
    const onStarted = info => {
      turnBegan = true;
      if (startup.cancelled) return;
      const patch = { status: 'running', startedAt: new Date().toISOString() };
      if (info.threadId) patch.threadId = info.threadId;
      if (info.turnId) patch.turnId = info.turnId;
      if (info.model) patch.model = info.model;
      if (info.reasoningEffort) patch.reasoningEffort = info.reasoningEffort;
      if (info.serviceTier) patch.serviceTier = info.serviceTier;
      job = this.store.updateJob(jobId, patch);
      this.emitJobEvent(jobId, 'job/started', info);
      if (info.threadId) this.indexThread(job, info.threadId);
    };
    const options = {
      jobId, kind, cwd: resolvedCwd, mode, prompt, ...(images !== undefined ? { images } : {}),
      threadId, ...overrides, reviewTarget: target,
      outputPath: this.store.jobPaths(jobId).output,
      onEvent, onStarted, approvalPolicy,
      onApprovalRequest: approvalPolicy !== 'on-request' ? undefined : request => {
        if (startup.cancelled || this.active.get(jobId)?.cancelling) {
          this.appServerBackend.resolveApproval(request.approvalId, 'cancel');
          return;
        }
        const approval = { ...request, jobId };
        this.pendingApprovals.set(approval.approvalId, approval);
        try { onEvent('approval/requested', approval); }
        catch (error) {
          this.pendingApprovals.delete(approval.approvalId);
          throw error;
        }
      }
    };

    let handle;
    try {
      try {
        handle = await this.backendFor(selected).startRun(options);
      } catch (error) {
        if (startup.cancelled || approvalPolicy === 'on-request') throw error;
        if (requestedBackend !== 'auto' || selected !== 'app-server' || turnBegan || error.canFallback === false) throw error;
        selected = 'exec-json';
        this.emitJobEvent(jobId, 'backend/fallback', { from: 'app-server', to: 'exec-json', error: error.message });
        handle = await this.backendFor(selected).startRun(options);
      }
    } catch (error) {
      this.starting.delete(jobId);
      this.#clearApprovals(jobId, true);
      if (startup.cancelled) { release(); return this.store.readJob(jobId); }
      const details = { code: error.code || 'BACKEND_START_FAILED', message: error.message };
      this.store.updateJob(jobId, { status: 'failed', backend: selected, error: details, finishedAt: new Date().toISOString() });
      this.emitJobEvent(jobId, 'job/failed', details);
      release();
      throw error;
    }

    this.starting.delete(jobId);
    job = startup.cancelled ? this.store.readJob(jobId) : this.store.updateJob(jobId, {
      backend: selected, status: 'running', startedAt: job.startedAt || new Date().toISOString(),
      ...(handle.threadId ? { threadId: handle.threadId } : {}),
      ...(handle.turnId ? { turnId: handle.turnId } : {})
    });
    if (job.threadId) this.indexThread(job, job.threadId);
    const active = { backend: this.backendFor(selected), handle, release };
    this.active.set(jobId, active);
    const done = Promise.resolve(handle.done).then(result => {
      this.#clearApprovals(jobId);
      if (this.store.readJob(jobId).status === 'cancelled') return this.store.readJob(jobId);
      const status = result?.status === 'interrupted' ? 'cancelled' : result?.status === 'completed' ? 'completed' : 'failed';
      const output = result?.output || '';
      this.store.writeOutput(jobId, output);
      const patch = {
        status, finishedAt: new Date().toISOString(),
        ...(result?.threadId ? { threadId: result.threadId } : {}),
        ...(result?.turnId ? { turnId: result.turnId } : {}),
        ...(result?.tokenUsage ? { tokenUsage: result.tokenUsage } : {}),
        ...(result?.diff ? { diff: result.diff } : {}),
        ...(result?.filesChanged ? { filesChanged: result.filesChanged } : {}),
        ...(result?.error ? { error: result.error } : {})
      };
      const finished = this.store.updateJob(jobId, patch);
      if (finished.threadId) this.indexThread(finished, finished.threadId, output);
      this.emitJobEvent(jobId, `job/${status}`, { status, error: result?.error });
      return finished;
    }).catch(error => {
      this.#clearApprovals(jobId);
      const failure = { code: error.code || 'BACKEND_ERROR', message: error.message };
      if (this.store.readJob(jobId).status !== 'cancelled') {
        this.store.updateJob(jobId, { status: 'failed', error: failure, finishedAt: new Date().toISOString() });
        this.emitJobEvent(jobId, 'job/failed', failure);
      }
      return this.store.readJob(jobId);
    }).finally(async () => {
      if (active.cancelling) await active.cancelling.catch(() => {});
      this.active.delete(jobId);
      release();
    });
    active.done = done;

    if (startup.cancelled) {
      active.cancelling = Promise.resolve().then(() => active.backend.cancel(active.handle));
      await active.cancelling;
      return this.store.readJob(jobId);
    }

    if (!wait) return job;
    const waited = await this.waitFor(done, waitTimeoutMs);
    if (!waited) return { ...this.store.readJob(jobId), timedOutWaiting: true };
    return { ...waited, output: this.store.readOutput(jobId) };
  }

  indexThread(job, threadId, output = '') {
    this.store.upsertThread({
      threadId, cwd: job.cwd, backend: job.backend, lastJobId: job.jobId,
      ...(job.model ? { model: job.model } : {}),
      ...(output ? { summary: output.slice(0, 200) } : {})
    });
  }

  backendFor(name) { return name === 'app-server' ? this.appServerBackend : this.execBackend; }

  async waitFor(done, timeoutMs) {
    if (timeoutMs <= 0) return null;
    let timer;
    try {
      return await Promise.race([done, new Promise(resolve => { timer = setTimeout(() => resolve(null), timeoutMs); })]);
    } finally { clearTimeout(timer); }
  }

  getStatus(jobId, { sinceSeq } = {}) {
    const events = this.store.readEvents(jobId, { sinceSeq: sinceSeq ?? 0 });
    return { ...this.store.readJob(jobId), events: sinceSeq === undefined ? events.slice(-20) : events };
  }

  listJobs(filter = {}) { return this.store.listJobs(filter); }

  listWorktrees(repoCwd) { return this.worktreeManager.listWorktrees(repoCwd); }

  createWorktree(options) { return this.worktreeManager.createWorktree(options); }

  removeWorktree(options) { return this.worktreeManager.removeWorktree(options); }

  getResult(jobId) {
    const job = this.store.readJob(jobId);
    return {
      ...job, output: this.store.readOutput(jobId), tokenUsage: job.tokenUsage,
      diff: job.diff, filesChanged: job.filesChanged, error: job.error
    };
  }

  async steerJob(jobId, instruction) {
    if (typeof instruction !== 'string' || !instruction.trim()) throw new BridgeError('INVALID_INSTRUCTION', 'Instruction must be a non-empty string');
    const job = this.store.readJob(jobId);
    const active = this.active.get(jobId);
    if (!active || TERMINAL_STATUSES.has(job.status)) throw new BridgeError('JOB_NOT_ACTIVE', `Job is not active: ${jobId}`);
    await active.backend.steer({ threadId: job.threadId || active.handle.threadId, turnId: job.turnId || active.handle.turnId, instruction });
    this.emitJobEvent(jobId, 'job/steered', { instruction });
    return this.store.readJob(jobId);
  }

  async cancelJob(jobId) {
    const job = this.store.readJob(jobId);
    if (TERMINAL_STATUSES.has(job.status)) return job;
    this.#clearApprovals(jobId, true);
    const startup = this.starting.get(jobId);
    if (startup) {
      startup.cancelled = true;
      const cancelled = this.store.updateJob(jobId, { status: 'cancelled', finishedAt: new Date().toISOString() });
      this.emitJobEvent(jobId, 'job/cancelled', { status: 'cancelled' });
      return cancelled;
    }
    const active = this.active.get(jobId);
    if (active) {
      active.cancelling ||= Promise.resolve().then(() => active.backend.cancel(active.handle));
      await active.cancelling;
    }
    if (TERMINAL_STATUSES.has(this.store.readJob(jobId).status)) return this.store.readJob(jobId);
    const cancelled = this.store.updateJob(jobId, { status: 'cancelled', finishedAt: new Date().toISOString() });
    this.emitJobEvent(jobId, 'job/cancelled', { status: 'cancelled' });
    return cancelled;
  }

  async listSessionsPage({ cwd, searchTerm, limit = 50, cursor, includeLocalOnly = false } = {}) {
    const localMap = new Map(this.store.listThreads({ cwd }).map(thread => [thread.threadId, thread]));
    const query = searchTerm?.toLowerCase();
    const matches = thread => !query || [thread.summary, thread.name, thread.preview, thread.cwd, thread.threadId]
      .some(value => value?.toLowerCase().includes(query));
    const limited = sessions => limit > 0 ? sessions.slice(0, limit) : sessions;

    let remote;
    if (!includeLocalOnly && typeof this.appServerBackend?.listThreads === 'function') {
      try {
        remote = await this.appServerBackend.listThreads({
          limit, cursor, cwd: cwd ? path.resolve(cwd) : undefined, searchTerm
        });
      } catch {
        // The bridge index is still usable when Codex is unavailable.
      }
    }

    const sessions = [];
    const seen = new Set();
    for (const thread of remote?.threads || []) {
      if (seen.has(thread.threadId)) continue;
      seen.add(thread.threadId);
      const local = localMap.get(thread.threadId);
      sessions.push({
        ...thread,
        ...(local?.lastJobId ? { lastJobId: local.lastJobId } : {}),
        backend: local?.backend || 'app-server',
        source: thread.source || (local ? 'codex-bridge' : undefined),
        title: thread.name || local?.title || undefined,
        summary: thread.name || thread.preview || local?.summary || '',
        createdAt: thread.createdAt || local?.createdAt,
        updatedAt: thread.updatedAt || local?.updatedAt
      });
    }
    if (!remote || !cursor) {
      for (const local of localMap.values()) {
        if (!seen.has(local.threadId) && matches(local)) {
          sessions.push({ ...local, source: local.source || 'codex-bridge' });
        }
      }
      if (sessions.length > seen.size) {
        sessions.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
      }
    }
    return { sessions: limited(sessions), nextCursor: remote?.nextCursor || null };
  }

  async listSessions(options = {}) {
    return (await this.listSessionsPage(options)).sessions;
  }

  async renameSession(threadId, name) {
    validateThreadId(threadId);
    if (typeof name !== 'string' || !name.trim()) {
      throw new BridgeError('INVALID_ARGUMENT', 'Session name must be a non-empty string');
    }
    const trimmed = name.trim();
    if (typeof this.appServerBackend?.setThreadName === 'function') {
      await this.appServerBackend.setThreadName({ threadId, name: trimmed });
    }
    const local = this.store.listThreads().find(thread => thread.threadId === threadId);
    if (local) this.store.upsertThread({ threadId, name: trimmed, title: trimmed, summary: trimmed });
    return { threadId, name: trimmed, title: trimmed };
  }

  async getSession(threadId, { includeTurns = true } = {}) {
    validateThreadId(threadId);
    const jobs = this.store.listJobs().filter(job => job.threadId === threadId);
    const local = this.store.listThreads().find(thread => thread.threadId === threadId);
    const latest = jobs[0];
    const lastJobId = latest?.jobId || local?.lastJobId;
    const configPromise = this.getCodexConfig();
    let remote;
    if (typeof this.appServerBackend?.readThread === 'function') {
      try {
        remote = await this.appServerBackend.readThread({ threadId, includeTurns });
      } catch {
        // An older or unavailable app-server may only leave local job output.
      }
    }
    if (!remote && !local && !latest) throw new BridgeError('SESSION_NOT_FOUND', `Session not found: ${threadId}`);

    const codexConfig = await configPromise;
    const [model, modelSource] = settingWithSource(remote?.model, latest?.model || local?.model, codexConfig?.model);
    const [reasoningEffort, effortSource] = settingWithSource(
      remote?.reasoningEffort, latest?.effort || latest?.reasoningEffort, codexConfig?.reasoningEffort
    );
    const [serviceTier, serviceTierSource] = settingWithSource(remote?.serviceTier, latest?.serviceTier, codexConfig?.serviceTier);
    const [daybreakEnabled, daybreakSource] = typeof remote?.daybreakEnabled === 'boolean'
      ? [remote.daybreakEnabled, 'thread']
      : typeof codexConfig?.daybreak === 'boolean' ? [codexConfig.daybreak, 'config'] : [null, null];
    const settings = { model, reasoningEffort, serviceTier, fastMode: isFastServiceTier(serviceTier), daybreakEnabled };
    const modelInfo = { ...settings, modelSource, effortSource, serviceTierSource, daybreakSource };
    if (remote) {
      return {
        ...remote, backend: local?.backend || 'app-server',
        source: remote.source || (local ? 'codex-bridge' : undefined),
        ...settings, modelInfo, jobs, lastJobId
      };
    }
    // Job lists are newest first, but conversation turns are chronological.
    const turns = includeTurns ? jobs.toReversed().map(job => ({
      id: job.turnId || job.jobId, status: job.status, error: job.error,
      items: [{ type: 'agentMessage', id: job.jobId, text: this.store.readOutput(job.jobId), phase: 'final_answer' }]
    })) : [];
    return {
      ...local, threadId, cwd: local?.cwd || latest?.cwd || '',
      backend: local?.backend || latest?.backend || 'codex-bridge',
      source: local?.source || 'codex-bridge', ...settings, modelInfo,
      createdAt: local?.createdAt || jobs.at(-1)?.createdAt, updatedAt: local?.updatedAt || latest?.updatedAt,
      jobs, lastJobId, turns
    };
  }

  async shutdown() {
    await Promise.allSettled([this.appServerBackend?.close?.(), this.execBackend?.close?.()]);
    await Promise.allSettled([...this.active.values()].map(active => active.done));
  }
}
