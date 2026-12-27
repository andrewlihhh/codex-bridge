import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { BridgeError, TERMINAL_STATUSES } from './backends/interface.mjs';

function atomicJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 2));
  fs.renameSync(temp, file);
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
}

export class BridgeStore {
  constructor(dataDir) {
    this.dataDir = path.resolve(dataDir);
    this.jobsDir = path.join(this.dataDir, 'jobs');
    this.threadsFile = path.join(this.dataDir, 'threads.json');
    this.sequences = new Map();
    fs.mkdirSync(this.jobsDir, { recursive: true });
  }

  newJobId(kind = 'task') { return `${kind}-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`; }

  jobPaths(jobId) {
    if (!/^[\w-]+$/.test(jobId)) throw new BridgeError('INVALID_JOB_ID', 'Invalid job ID');
    const dir = path.join(this.jobsDir, jobId);
    return { dir, meta: path.join(dir, 'meta.json'), events: path.join(dir, 'events.jsonl'), output: path.join(dir, 'output.txt') };
  }

  createJob(meta) {
    const p = this.jobPaths(meta.jobId);
    if (fs.existsSync(p.meta)) throw new BridgeError('JOB_EXISTS', `Job already exists: ${meta.jobId}`);
    fs.mkdirSync(p.dir, { recursive: true });
    atomicJson(p.meta, meta);
    fs.writeFileSync(p.events, '', { flag: 'wx' });
    return meta;
  }

  readJob(jobId) {
    const meta = readJson(this.jobPaths(jobId).meta);
    if (!meta) throw new BridgeError('JOB_NOT_FOUND', `Job not found: ${jobId}`);
    return meta;
  }

  updateJob(jobId, patch) {
    const updated = { ...this.readJob(jobId), ...patch, updatedAt: new Date().toISOString() };
    atomicJson(this.jobPaths(jobId).meta, updated);
    return updated;
  }

  listJobs({ cwd, status, limit } = {}) {
    const jobs = fs.readdirSync(this.jobsDir, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .flatMap(entry => {
        try { return [this.readJob(entry.name)]; } catch { return []; }
      })
      .filter(job => (!cwd || job.cwd === path.resolve(cwd)) && (!status || job.status === status))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return limit === undefined ? jobs : jobs.slice(0, Math.max(0, Number(limit) || 0));
  }

  appendEvent(jobId, type, data) {
    const p = this.jobPaths(jobId);
    let seq = this.sequences.get(jobId);
    if (seq === undefined) {
      const events = this.readEvents(jobId);
      seq = events.length ? events.at(-1).seq : 0;
    }
    const event = { seq: seq + 1, ts: new Date().toISOString(), type, data };
    fs.appendFileSync(p.events, `${JSON.stringify(event)}\n`);
    this.sequences.set(jobId, event.seq);
    return event;
  }

  readEvents(jobId, { sinceSeq = 0 } = {}) {
    const p = this.jobPaths(jobId);
    try {
      return fs.readFileSync(p.events, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(event => event.seq > sinceSeq);
    } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  }

  writeOutput(jobId, text) { fs.writeFileSync(this.jobPaths(jobId).output, text ?? ''); }
  readOutput(jobId) {
    try { return fs.readFileSync(this.jobPaths(jobId).output, 'utf8'); }
    catch (error) { if (error.code === 'ENOENT') return ''; throw error; }
  }

  upsertThread(entry) {
    if (!entry.threadId) return;
    const threads = readJson(this.threadsFile, {});
    const previous = threads[entry.threadId] || {};
    threads[entry.threadId] = {
      ...previous, ...entry,
      createdAt: previous.createdAt || entry.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    atomicJson(this.threadsFile, threads);
    return threads[entry.threadId];
  }

  listThreads({ cwd } = {}) {
    const threads = Object.values(readJson(this.threadsFile, {}));
    return threads.filter(thread => !cwd || thread.cwd === path.resolve(cwd))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  reconcileStaleJobs() {
    for (const job of this.listJobs()) {
      if (!['queued', 'running'].includes(job.status)) continue;
      let alive = false;
      if (job.ownerPid) {
        try { process.kill(job.ownerPid, 0); alive = true; }
        catch (error) { alive = error.code === 'EPERM'; }
      }
      if (!alive) {
        const error = { code: 'PROCESS_EXITED', message: 'Process exited before job completed' };
        this.updateJob(job.jobId, { status: 'failed', error, finishedAt: new Date().toISOString() });
        this.appendEvent(job.jobId, 'job/failed', error);
      }
    }
  }
}
