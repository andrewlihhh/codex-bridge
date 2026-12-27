export const SANDBOX_MODES = ['read-only', 'workspace-write', 'danger-full-access'];
export const JOB_STATUSES = ['queued', 'running', 'completed', 'failed', 'cancelled'];
export const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled']);

export class BridgeError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'BridgeError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}
