import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { isGitRepo } from '../config.mjs';
import { BridgeError } from './interface.mjs';

function optionalModel(model) {
  return model ? ['-m', model] : [];
}

function optionalEffort(effort) {
  return effort ? ['-c', `model_reasoning_effort=${JSON.stringify(effort)}`] : [];
}

function optionalServiceTier(serviceTier) {
  return serviceTier ? ['-c', `service_tier=${JSON.stringify(serviceTier)}`] : [];
}

export function buildArgs({ kind = 'task', cwd, mode, threadId, model, effort, serviceTier, outputPath, isGit, reviewTarget, images }) {
  const overrides = [...optionalModel(model), ...optionalEffort(effort), ...optionalServiceTier(serviceTier)];
  if (threadId) {
    return ['exec', 'resume', '--json', ...overrides,
      ...(isGit ? [] : ['--skip-git-repo-check']), '-o', outputPath, threadId, '-'];
  }
  if (kind === 'review') {
    const target = reviewTarget || { type: 'uncommittedChanges' };
    const selector = target.type === 'baseBranch' ? ['--base', target.branch]
      : target.type === 'commit' ? ['--commit', target.sha]
        : target.type === 'custom' ? ['-'] : ['--uncommitted'];
    return ['exec', 'review', '--json', ...overrides,
      ...(isGit ? [] : ['--skip-git-repo-check']), '-o', outputPath, ...selector];
  }
  return ['exec', '--json', '-C', cwd, '-s', mode, ...overrides,
    ...(isGit ? [] : ['--skip-git-repo-check']), '-o', outputPath,
    ...(images || []).flatMap(imgPath => ['-i', imgPath]), '-'];
}

function errorText(error) {
  if (!error) return undefined;
  return typeof error === 'string' ? error : error.message || JSON.stringify(error);
}

function runCommand(command, args, spawnFn, timeoutMs = 5000) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnFn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ ok: false, error: errorText(error) });
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      finish({ ok: false, error: 'Command timed out' });
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr?.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', (error) => finish({ ok: false, error: errorText(error) }));
    child.on('close', (code) => finish({ ok: code === 0, output: stdout.trim(), error: code === 0 ? undefined : stderr.trim() || `Exited with code ${code}` }));
  });
}

export class ExecJsonBackend {
  constructor({ codexBin = 'codex', command, spawnFn = spawn } = {}) {
    this.codexBin = codexBin;
    this.command = command || codexBin;
    this.spawnFn = spawnFn;
    this.active = new Set();
  }

  buildArgs(options) {
    return buildArgs(options);
  }

  async startRun({ jobId, kind = 'task', cwd, mode = 'read-only', prompt = '', threadId,
    model, effort, serviceTier, reviewTarget, outputPath, images, onEvent = () => {}, onStarted = () => {} }) {
    if (!outputPath) throw new BridgeError('INVALID_OUTPUT_PATH', 'outputPath is required');
    const args = buildArgs({ kind, cwd, mode, threadId, model, effort, serviceTier, outputPath,
      isGit: isGitRepo(cwd), reviewTarget, images });
    const effectivePrompt = kind === 'review' && reviewTarget?.type === 'custom'
      ? reviewTarget.instructions
      : kind === 'review' && threadId
        ? reviewTarget?.type === 'baseBranch' ? `Review changes against ${reviewTarget.branch}.`
          : reviewTarget?.type === 'commit' ? `Review commit ${reviewTarget.sha}.`
            : 'Review uncommitted changes.'
        : prompt;
    const handle = { threadId, turnId: jobId, child: undefined, done: undefined,
      cancelled: false, finished: false };
    let child;
    try {
      child = this.spawnFn(this.command, args, {
        cwd, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      throw new BridgeError('EXEC_START_FAILED', errorText(error));
    }
    handle.child = child;
    this.active.add(handle);
    let stderr = '';
    let stdoutBuffer = Buffer.alloc(0);
    let output = '';
    let tokenUsage;
    let diff;
    const filesChanged = [];
    let failure;
    let started = false;
    const emit = (type, data) => {
      try { onEvent(type, data); } catch { /* observer errors cannot stop the process */ }
    };
    const announce = () => {
      if (started || !handle.threadId) return;
      started = true;
      try { onStarted({ threadId: handle.threadId, turnId: handle.turnId, model }); }
      catch { /* observer errors cannot stop the process */ }
    };
    const parseLine = (line) => {
      if (!line.trim()) return;
      let event;
      try { event = JSON.parse(line); }
      catch (error) {
        emit('parse_error', { message: errorText(error), line });
        return;
      }
      if (typeof event !== 'object' || event === null) return;
      const foundThreadId = event.thread_id || event.session_id || event.thread?.id;
      if (foundThreadId) handle.threadId = foundThreadId;
      const foundTurnId = event.turn_id || event.turn?.id;
      if (foundTurnId) handle.turnId = foundTurnId;
      announce();
      if (event.type === 'item.completed' && event.item?.type === 'agent_message' && typeof event.item.text === 'string') {
        output = event.item.text;
      } else if (event.type === 'item.completed' && event.item?.type === 'file_change') {
        filesChanged.push(...(event.item.changes || []));
      } else if (event.type === 'turn.diff.updated') {
        diff = event.diff;
      } else if (event.type === 'turn.completed') {
        tokenUsage = event.usage || tokenUsage;
      } else if (event.type === 'turn.failed' || event.type === 'error') {
        failure = errorText(event.error) || event.message || failure;
      }
      emit(event.type || 'event', event);
    };
    child.stdout?.on('data', (chunk) => {
      stdoutBuffer = Buffer.concat([stdoutBuffer, chunk]);
      for (;;) {
        const newline = stdoutBuffer.indexOf(10);
        if (newline < 0) break;
        parseLine(stdoutBuffer.subarray(0, newline).toString('utf8'));
        stdoutBuffer = stdoutBuffer.subarray(newline + 1);
      }
    });
    child.stderr?.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      stderr += text;
      emit('stderr', { text });
    });
    handle.done = new Promise((resolve) => {
      let settled = false;
      const finish = (status, error) => {
        if (settled) return;
        settled = true;
        handle.finished = true;
        this.active.delete(handle);
        if (stdoutBuffer.length) parseLine(stdoutBuffer.toString('utf8'));
        let fileOutput = '';
        try { fileOutput = fs.readFileSync(outputPath, 'utf8'); } catch { /* no final output file */ }
        resolve({ status, output: output || fileOutput, error, tokenUsage, diff, filesChanged,
          threadId: handle.threadId, turnId: handle.turnId });
      };
      child.on('error', (error) => finish('failed', errorText(error)));
      child.on('close', (code, signal) => {
        const status = handle.cancelled ? 'interrupted' : code === 0 && !failure ? 'completed' : 'failed';
        finish(status, status === 'failed' ? failure || stderr.trim() || `codex exec exited with ${signal || `code ${code}`}` : undefined);
      });
    });
    child.stdin.on('error', () => {});
    child.stdin.write(effectivePrompt || '');
    child.stdin.end();
    announce();
    return handle;
  }

  async steer() {
    throw new BridgeError('STEER_NOT_SUPPORTED', 'exec backend does not support mid-turn steering');
  }

  async cancel(handleOrIds) {
    const handle = handleOrIds?.child ? handleOrIds
      : [...this.active].find((entry) => entry.threadId === handleOrIds?.threadId && entry.turnId === handleOrIds?.turnId);
    if (!handle) return false;
    if (handle.cancelPromise) return handle.cancelPromise;
    if (handle.finished) return false;
    handle.cancelled = true;
    const pid = handle.child.pid;
    const signal = (name) => {
      try {
        if (process.platform === 'win32' || !pid) handle.child.kill(name);
        else process.kill(-pid, name);
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
    };
    signal('SIGTERM');
    handle.cancelPromise = (async () => {
      const deadline = Date.now() + 2000;
      const groupAlive = () => {
        if (process.platform === 'win32' || !pid) return !handle.finished;
        try { process.kill(-pid, 0); return true; }
        catch (error) { return error.code !== 'ESRCH'; }
      };
      while (groupAlive() && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      if (groupAlive()) {
        try { signal('SIGKILL'); } catch { /* process group already gone */ }
      }
      await handle.done;
      return true;
    })();
    return handle.cancelPromise;
  }

  async health() {
    const version = await runCommand(this.command, ['--version'], this.spawnFn);
    if (!version.ok) return { ok: false, backend: 'exec-json', error: version.error };
    if (this.command !== this.codexBin) return { ok: true, backend: 'exec-json', version: version.output };
    const login = await runCommand(this.command, ['login', 'status'], this.spawnFn);
    return { ok: login.ok, backend: 'exec-json', version: version.output,
      ...(login.ok ? { auth: login.output } : { error: login.error }) };
  }

  async close() {
    const handles = [...this.active];
    await Promise.all(handles.map((handle) => this.cancel(handle)));
    await Promise.allSettled(handles.map((handle) => handle.done));
  }
}
