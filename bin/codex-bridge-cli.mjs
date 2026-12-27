#!/usr/bin/env node
import fs from 'node:fs';
import { loadConfig } from '../src/config.mjs';
import { BridgeStore } from '../src/store.mjs';
import { WorkspaceLockManager } from '../src/lock.mjs';
import { AppServerBackend } from '../src/backends/app-server.mjs';
import { ExecJsonBackend } from '../src/backends/exec-json.mjs';
import { BridgeManager } from '../src/manager.mjs';

function parse(argv) {
  const flags = {};
  const args = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) { args.push(token); continue; }
    const [key, inline] = token.slice(2).split('=', 2);
    flags[key] = inline ?? (argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true);
  }
  return { args, flags };
}

async function stdinText() {
  if (process.stdin.isTTY) return '';
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

const { args, flags } = parse(process.argv.slice(2));
const [command, id] = args;
const daemonUrl = flags.daemon || process.env.CODEX_BRIDGE_URL;
const config = loadConfig();
let manager;

function query(params) {
  const q = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value !== undefined) q.set(key, String(value));
  return q.size ? `?${q}` : '';
}

async function remote(method, endpoint, body) {
  const url = new URL(endpoint, daemonUrl);
  const headers = body === undefined ? {} : { 'content-type': 'application/json' };
  if (config.authToken && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    headers.authorization = `Bearer ${config.authToken}`;
  }
  const response = await fetch(url, {
    method, headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error?.message || `HTTP ${response.status}`);
  return result;
}

function embedded() {
  if (!manager) manager = new BridgeManager({
    config,
    store: new BridgeStore(config.dataDir),
    locks: new WorkspaceLockManager(),
    appServerBackend: new AppServerBackend({ codexBin: config.codexBin, rpcTimeoutMs: config.rpcTimeoutMs }),
    execBackend: new ExecJsonBackend({ codexBin: config.codexBin })
  });
  return manager;
}

async function main() {
  const cwd = flags.cwd;
  const wait = flags.wait === true || flags.wait === 'true' || !daemonUrl;
  const waitTimeoutMs = flags['wait-timeout-ms'] === undefined ? undefined : Number(flags['wait-timeout-ms']);
  switch (command) {
    case 'health': return daemonUrl ? remote('GET', '/health') : embedded().health();
    case 'run': {
      const prompt = flags.prompt ?? (flags['prompt-file'] ? fs.readFileSync(flags['prompt-file'], 'utf8') : await stdinText());
      const options = { prompt, cwd, mode: flags.mode, threadId: flags.thread, model: flags.model, effort: flags.effort, backend: flags.backend, wait, waitTimeoutMs };
      return daemonUrl ? remote('POST', '/jobs', options) : embedded().runTask(options);
    }
    case 'review': {
      const target = flags.base ? { type: 'baseBranch', branch: flags.base }
        : flags.commit ? { type: 'commit', sha: flags.commit }
          : flags.instructions ? { type: 'custom', instructions: flags.instructions }
            : { type: 'uncommittedChanges' };
      const options = { cwd, target, threadId: flags.thread, model: flags.model, backend: flags.backend, wait, waitTimeoutMs };
      return daemonUrl ? remote('POST', '/reviews', options) : embedded().runReview(options);
    }
    case 'status': return id
      ? daemonUrl ? remote('GET', `/jobs/${encodeURIComponent(id)}`) : embedded().getStatus(id)
      : daemonUrl ? remote('GET', `/jobs${query({ cwd, status: flags.status, limit: flags.limit })}`) : embedded().listJobs({ cwd, status: flags.status, limit: flags.limit });
    case 'result':
      if (!id) throw new Error('result requires a job ID');
      return daemonUrl ? remote('GET', `/jobs/${encodeURIComponent(id)}/result`) : embedded().getResult(id);
    case 'steer':
      if (!id || !flags.instruction) throw new Error('steer requires a job ID and --instruction');
      return daemonUrl ? remote('POST', `/jobs/${encodeURIComponent(id)}/steer`, { instruction: flags.instruction }) : embedded().steerJob(id, flags.instruction);
    case 'cancel':
      if (!id) throw new Error('cancel requires a job ID');
      return daemonUrl ? remote('POST', `/jobs/${encodeURIComponent(id)}/cancel`, {}) : embedded().cancelJob(id);
    case 'sessions': return daemonUrl ? remote('GET', `/sessions${query({ cwd })}`) : embedded().listSessions({ cwd });
    default: throw new Error('Usage: codex-bridge <health|run|review|status|result|steer|cancel|sessions> [options]');
  }
}

try { process.stdout.write(`${JSON.stringify(await main(), null, 2)}\n`); }
catch (error) { process.stderr.write(`${error.code ? `${error.code}: ` : ''}${error.message}\n`); process.exitCode = 1; }
finally {
  if (manager) {
    await Promise.allSettled([...manager.active.values()].map(active => active.done));
    await manager.shutdown();
  }
}
