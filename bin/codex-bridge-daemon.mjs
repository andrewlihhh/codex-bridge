#!/usr/bin/env node
import { loadConfig } from '../src/config.mjs';
import { BridgeStore } from '../src/store.mjs';
import { WorkspaceLockManager } from '../src/lock.mjs';
import { AppServerBackend } from '../src/backends/app-server.mjs';
import { ExecJsonBackend } from '../src/backends/exec-json.mjs';
import { BridgeManager } from '../src/manager.mjs';
import { AutomationManager } from '../src/automations.mjs';
import { StudioManager } from '../src/studio.mjs';
import { startHttpServer } from '../src/protocol/http-server.mjs';

function flag(name) {
  const index = process.argv.indexOf(`--${name}`);
  return index < 0 ? undefined : process.argv[index + 1];
}
const config = loadConfig({
  ...(flag('host') ? { host: flag('host') } : {}),
  ...(flag('port') ? { port: Number(flag('port')) } : {}),
  ...(flag('data-dir') ? { dataDir: flag('data-dir') } : {})
});
// Keep the daemon's HTTP token out of Codex and worktree setup subprocesses.
delete process.env.CODEX_BRIDGE_TOKEN;
const manager = new BridgeManager({
  config,
  store: new BridgeStore(config.dataDir),
  locks: new WorkspaceLockManager(),
  appServerBackend: new AppServerBackend({ codexBin: config.codexBin, rpcTimeoutMs: config.rpcTimeoutMs }),
  execBackend: new ExecJsonBackend({ codexBin: config.codexBin })
});
const automations = new AutomationManager({ dataDir: config.dataDir, manager });
const studio = new StudioManager({ appServerBackend: manager.appServerBackend });
const http = await startHttpServer(manager, { host: config.host, port: config.port, automations, studio });
automations.startScheduler();
process.stdout.write(`codex-bridge daemon listening at ${http.url}\n`);

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  automations.stopScheduler();
  try {
    await http.close();
    await manager.shutdown();
  } finally {
    await automations.close();
  }
}
process.on('SIGINT', () => { void stop().then(() => process.exit(0)); });
process.on('SIGTERM', () => { void stop().then(() => process.exit(0)); });
