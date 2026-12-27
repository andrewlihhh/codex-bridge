import fs from 'node:fs';
import path from 'node:path';
import { BridgeError } from './backends/interface.mjs';

export class WorkspaceLockManager {
  constructor() {
    this.locks = new Map();
  }

  canonical(cwd) {
    try { return fs.realpathSync(cwd); } catch { return path.resolve(cwd); }
  }

  async acquire(cwd, mode, jobId, waitMs = 10000) {
    if (mode === 'read-only') return () => {};
    const key = this.canonical(cwd);
    let lock = this.locks.get(key);
    if (!lock) {
      lock = { holderJobId: undefined, queue: [] };
      this.locks.set(key, lock);
    }
    if (!lock.holderJobId) {
      lock.holderJobId = jobId;
      return this.releaseFor(key, jobId);
    }
    if (waitMs <= 0) throw new BridgeError('WORKSPACE_LOCKED', `Workspace is locked: ${key}`, { cwd: key, holderJobId: lock.holderJobId });
    return new Promise((resolve, reject) => {
      const waiter = { jobId, resolve, reject };
      waiter.timer = setTimeout(() => {
        const index = lock.queue.indexOf(waiter);
        if (index >= 0) lock.queue.splice(index, 1);
        reject(new BridgeError('WORKSPACE_LOCKED', `Workspace is locked: ${key}`, { cwd: key, holderJobId: lock.holderJobId }));
      }, waitMs);
      lock.queue.push(waiter);
    });
  }

  releaseFor(key, jobId) {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const lock = this.locks.get(key);
      if (!lock || lock.holderJobId !== jobId) return;
      const next = lock.queue.shift();
      if (next) {
        clearTimeout(next.timer);
        lock.holderJobId = next.jobId;
        next.resolve(this.releaseFor(key, next.jobId));
      } else {
        this.locks.delete(key);
      }
    };
  }
}
