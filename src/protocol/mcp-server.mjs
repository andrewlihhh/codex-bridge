const object = (properties = {}, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const string = { type: 'string' };
const boolean = { type: 'boolean' };
const positiveInteger = { type: 'integer', minimum: 0 };
const runProperties = {
  prompt: string, cwd: string,
  mode: { type: 'string', enum: ['read-only', 'workspace-write', 'danger-full-access'] },
  threadId: string, model: string, effort: string,
  serviceTier: { type: 'string', enum: ['default', 'priority', 'flex'] },
  backend: { type: 'string', enum: ['auto', 'app-server', 'exec-json'] },
  wait: boolean, waitTimeoutMs: positiveInteger, lockWaitMs: positiveInteger
};
const targetSchema = object({
  type: { type: 'string', enum: ['uncommittedChanges', 'baseBranch', 'commit', 'custom'] },
  branch: string, sha: string, instructions: string
}, ['type']);

export const MCP_TOOLS = [
  { name: 'codex_health', description: 'Check bridge, Codex CLI, and backend availability.', inputSchema: object() },
  { name: 'codex_run', description: 'Start a Codex task and optionally wait for its result.', inputSchema: object(runProperties, ['prompt']) },
  { name: 'codex_review', description: 'Review working changes, a branch, a commit, or custom instructions.', inputSchema: object({ cwd: string, target: targetSchema, threadId: string, model: string, backend: runProperties.backend, wait: boolean, waitTimeoutMs: positiveInteger }) },
  { name: 'codex_status', description: 'Get job status and recent events.', inputSchema: object({ jobId: string, sinceSeq: positiveInteger }, ['jobId']) },
  { name: 'codex_result', description: 'Get a job result and final output.', inputSchema: object({ jobId: string }, ['jobId']) },
  { name: 'codex_steer', description: 'Send new instructions to a running app-server job.', inputSchema: object({ jobId: string, instruction: string }, ['jobId', 'instruction']) },
  { name: 'codex_cancel', description: 'Cancel a running job.', inputSchema: object({ jobId: string }, ['jobId']) },
  { name: 'codex_sessions', description: 'List or search local Codex sessions.', inputSchema: object({
    cwd: string, searchTerm: string, limit: { type: 'integer', minimum: 1 }, cursor: string
  }) }
];

function rpcError(id, code, message, data) {
  return { jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined ? { data } : {}) } };
}

function toolError(error) {
  return {
    content: [{ type: 'text', text: JSON.stringify({
      code: error?.code || 'INTERNAL_ERROR',
      message: error?.message || String(error),
      ...(error?.details !== undefined ? { details: error.details } : {})
    }, null, 2) }],
    isError: true
  };
}

export function createMcpDispatcher(manager) {
  return {
    async handleMessage(msg) {
      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return rpcError(null, -32600, 'Invalid Request');
      const id = msg.id;
      if (id === undefined) return undefined;
      if (typeof msg.method !== 'string') return rpcError(id, -32600, 'Invalid Request');
      try {
        let result;
        const params = msg.params || {};
        switch (msg.method) {
          case 'initialize':
            result = {
              protocolVersion: params.protocolVersion === '2024-11-05' ? '2024-11-05' : '2025-03-26',
              capabilities: { tools: { listChanged: false } },
              serverInfo: { name: 'codex-bridge', version: '0.1.0' }
            };
            break;
          case 'ping': result = {}; break;
          case 'tools/list': result = { tools: MCP_TOOLS }; break;
          case 'tools/call': {
            const args = params.arguments || {};
            try {
              let value;
              switch (params.name) {
                case 'codex_health': value = await manager.health(); break;
                case 'codex_run': value = await manager.runTask({ ...args, approvalPolicy: 'never' }); break;
                case 'codex_review': value = await manager.runReview(args); break;
                case 'codex_status': value = await manager.getStatus(args.jobId, { sinceSeq: args.sinceSeq }); break;
                case 'codex_result': value = await manager.getResult(args.jobId); break;
                case 'codex_steer': value = await manager.steerJob(args.jobId, args.instruction); break;
                case 'codex_cancel': value = await manager.cancelJob(args.jobId); break;
                case 'codex_sessions': value = await manager.listSessions(args); break;
                default: throw Object.assign(new Error(`Unknown tool: ${params.name}`), { code: 'UNKNOWN_TOOL' });
              }
              result = { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }], isError: false };
            } catch (error) { result = toolError(error); }
            break;
          }
          default: return rpcError(id, -32601, `Method not found: ${msg.method}`);
        }
        return { jsonrpc: '2.0', id, result };
      } catch (error) {
        return rpcError(id, -32603, error?.message || String(error));
      }
    }
  };
}
