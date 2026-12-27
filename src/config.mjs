import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function loadConfig(overrides = {}) {
  let codexBin = process.env.CODEX_BIN;
  if (!codexBin) {
    codexBin = [path.join(os.homedir(), '.local/bin/codex'), '/usr/local/bin/codex', '/opt/homebrew/bin/codex']
      .find(candidate => fs.existsSync(candidate)) || 'codex';
  }
  return {
    codexBin,
    authToken: process.env.CODEX_BRIDGE_TOKEN || '',
    dataDir: process.env.CODEX_BRIDGE_DATA_DIR || path.join(os.homedir(), '.codex', 'codex-bridge'),
    defaultBackend: process.env.CODEX_BRIDGE_BACKEND || 'auto',
    host: process.env.CODEX_BRIDGE_HOST || '127.0.0.1',
    port: Number(process.env.CODEX_BRIDGE_PORT || 7391),
    lockWaitMs: Number(process.env.CODEX_BRIDGE_LOCK_WAIT_MS || 10000),
    rpcTimeoutMs: Number(process.env.CODEX_BRIDGE_RPC_TIMEOUT_MS || 60000),
    ...overrides
  };
}

export function isGitRepo(cwd) {
  let current = path.resolve(cwd);
  for (;;) {
    if (fs.existsSync(path.join(current, '.git'))) return true;
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}
