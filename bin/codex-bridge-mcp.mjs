#!/usr/bin/env node
import { loadConfig } from '../src/config.mjs';
import { BridgeStore } from '../src/store.mjs';
import { WorkspaceLockManager } from '../src/lock.mjs';
import { AppServerBackend } from '../src/backends/app-server.mjs';
import { ExecJsonBackend } from '../src/backends/exec-json.mjs';
import { BridgeManager } from '../src/manager.mjs';
import { createMcpDispatcher } from '../src/protocol/mcp-server.mjs';
import { McpStdioTransport } from '../src/protocol/jsonrpc.mjs';

const config = loadConfig();
const manager = new BridgeManager({
  config,
  store: new BridgeStore(config.dataDir),
  locks: new WorkspaceLockManager(),
  appServerBackend: new AppServerBackend({ codexBin: config.codexBin, rpcTimeoutMs: config.rpcTimeoutMs }),
  execBackend: new ExecJsonBackend({ codexBin: config.codexBin })
});
const dispatcher = createMcpDispatcher(manager);
let transport;
transport = new McpStdioTransport({
  input: process.stdin,
  output: process.stdout,
  onMessage: async message => {
    try {
      const response = await dispatcher.handleMessage(message);
      if (response !== undefined && response !== null) transport.send(response);
    } catch (error) { process.stderr.write(`codex-bridge MCP error: ${error.stack || error}\n`); }
  },
  onError: error => process.stderr.write(`codex-bridge MCP transport error: ${error.message}\n`)
});

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  await manager.shutdown();
}
process.on('SIGINT', () => { void stop().then(() => process.exit(0)); });
process.on('SIGTERM', () => { void stop().then(() => process.exit(0)); });
process.stdin.on('end', () => { void stop(); });
process.stdin.resume();
