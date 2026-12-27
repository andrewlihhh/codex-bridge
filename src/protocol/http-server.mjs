import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BridgeError } from '../backends/interface.mjs';
import { searchProjectFiles } from '../file-search.mjs';
import { createMcpDispatcher } from './mcp-server.mjs';

const TERMINAL = new Set(['completed', 'failed', 'cancelled']);
const defaultWebDist = path.resolve(fileURLToPath(new URL('../../web/dist', import.meta.url)));
const webConsole = fs.readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');

function sendJson(res, status, value, head = false) {
  const body = JSON.stringify(value);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
  res.end(head ? undefined : body);
}

async function readJson(req, maxBytes = 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new BridgeError('INVALID_ARGUMENT', 'Request body too large');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw Object.assign(new Error('Invalid JSON request body'), { code: 'INVALID_ARGUMENT' }); }
}

function httpError(error) {
  const code = error?.code || 'INTERNAL_ERROR';
  const invalid = new Set(['INVALID_ARGUMENT', 'VALIDATION_ERROR', 'INVALID_PROMPT', 'INVALID_MODE',
    'INVALID_CWD', 'INVALID_BACKEND', 'INVALID_REVIEW_TARGET', 'INVALID_JOB_ID', 'INVALID_THREAD_ID', 'INVALID_INSTRUCTION',
    'NOT_GIT_REPO', 'GIT_ERROR']);
  const status = code === 'WORKSPACE_LOCKED' || code === 'WORKTREE_EXISTS' ? 409
    : code === 'FORBIDDEN' ? 403
    : ['NOT_FOUND', 'JOB_NOT_FOUND', 'SESSION_NOT_FOUND', 'APPROVAL_NOT_FOUND'].includes(code) ? 404
    : invalid.has(code) ? 400 : 500;
  return { status, body: { error: { code, message: error?.message || String(error), ...(error?.details !== undefined ? { details: error.details } : {}) } } };
}

const fileTypes = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.zip': 'application/zip'
};
const webTypes = {
  ...fileTypes,
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon',
  '.map': 'application/json',
  '.txt': 'text/plain; charset=utf-8'
};
const textTypes = new Set([
  '.md', '.txt', '.json', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.sh', '.css',
  '.html', '.htm', '.xml', '.yaml', '.yml', '.toml', '.c', '.h', '.cpp', '.hpp', '.rs', '.go',
  '.java', '.sql', '.csv', '.log'
]);
const downloads = new Set(['.pptx', '.docx', '.xlsx', '.zip']);
const sensitiveFiles = new Set([
  '.codex/auth.json', '.gemini/oauth_creds.json', '.gemini/jetski-standalone-oauth-token', '.netrc'
]);

function checkFilePath(root, file) {
  const rel = path.relative(root, file);
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
    throw new BridgeError('FORBIDDEN', 'File path is outside the allowed root');
  }
  const name = rel.split(path.sep).join('/');
  if (/^\.(ssh|gnupg|aws)(\/|$)/.test(name) || sensitiveFiles.has(name)) {
    throw new BridgeError('FORBIDDEN', 'Access to this file is forbidden');
  }
}

function serveFile(req, res, url, fileRoot, attachments) {
  const remote = req.socket?.remoteAddress;
  const host = req.headers?.host;
  if ((remote && !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote)) ||
      (host && !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host))) {
    throw new BridgeError('FORBIDDEN', 'Files are only available on localhost');
  }
  const requested = url.searchParams.get('path');
  if (!requested || requested.includes('\0') || !(path.isAbsolute(requested) || requested.startsWith('~/'))) {
    throw new BridgeError('INVALID_ARGUMENT', 'An absolute file path is required');
  }

  try {
    const root = path.resolve(fileRoot);
    const allowedRoot = fs.realpathSync(root);
    const resolved = requested.startsWith('~/') ? path.join(root, requested.slice(2)) : path.resolve(requested);
    const attachmentRelative = attachments?.dir && path.relative(path.resolve(attachments.dir), resolved);
    const managedAttachment = attachmentRelative && attachmentRelative !== '..' &&
      !attachmentRelative.startsWith('..' + path.sep) && !path.isAbsolute(attachmentRelative);
    // Managed images may live outside fileRoot. All other paths keep the existing root checks.
    if (!managedAttachment) checkFilePath(root, resolved);
    const real = managedAttachment
      ? attachments.validateAttachmentPath(path.isAbsolute(requested) ? requested : resolved)
      : fs.realpathSync(resolved);
    if (!managedAttachment) checkFilePath(allowedRoot, real);
    const stat = fs.statSync(real);
    if (!stat.isFile()) throw new BridgeError('INVALID_ARGUMENT', 'Expected a regular file');

    const ext = path.extname(real).toLowerCase();
    const mime = textTypes.has(ext) ? 'text/plain; charset=utf-8' : fileTypes[ext] || 'application/octet-stream';
    const download = url.searchParams.get('download') === '1' || downloads.has(ext) || mime === 'application/octet-stream';
    const disposition = download ? 'attachment' : 'inline';
    streamFile(req, res, real, stat, {
      'content-type': mime,
      'content-disposition': `${disposition}; filename*=UTF-8''${encodeURIComponent(path.basename(real))}`,
      'cache-control': 'no-store',
      ...(ext === '.svg' ? { 'content-security-policy': 'sandbox' } : {})
    });
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    if (error.code === 'ENOENT') throw new BridgeError('NOT_FOUND', 'File not found');
    throw new BridgeError('FORBIDDEN', 'Cannot read file');
  }
}

function streamFile(req, res, real, stat, headers) {
  let fd;
  try {
    // Stream the checked descriptor so a subsequent path change cannot redirect the read.
    fd = fs.openSync(real, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const opened = fs.fstatSync(fd);
    if (opened.dev !== stat.dev || opened.ino !== stat.ino) {
      throw new BridgeError('FORBIDDEN', 'File changed during lookup');
    }
    res.writeHead(200, {
      ...headers,
      'content-length': opened.size,
      'x-content-type-options': 'nosniff'
    });
    if (req.method === 'HEAD') return res.end();
    const stream = fs.createReadStream(real, { fd });
    fd = undefined; // The stream owns the descriptor now.
    stream.on('error', () => res.destroy());
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function serveWeb(req, res, root, pathname) {
  let urlPath;
  try { urlPath = decodeURIComponent(pathname); }
  catch { throw new BridgeError('INVALID_ARGUMENT', 'Invalid URL encoding'); }
  if (urlPath === '/') urlPath = '/index.html';
  const index = urlPath === '/index.html';
  const asset = urlPath.startsWith('/assets/');
  if (urlPath.includes('\0') || (!asset && urlPath.slice(1).includes('/'))) {
    throw new BridgeError('FORBIDDEN', 'Invalid static path');
  }
  try {
    const file = path.resolve(root, '.' + urlPath);
    checkFilePath(root, file);
    const rootReal = fs.realpathSync(root);
    const fileReal = fs.realpathSync(file);
    const relative = path.relative(rootReal, fileReal);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new BridgeError('FORBIDDEN', 'Static file is outside the web root');
    }
    const stat = fs.statSync(fileReal);
    if (!stat.isFile()) throw new BridgeError('NOT_FOUND', 'Static file not found');
    streamFile(req, res, fileReal, stat, {
      'content-type': webTypes[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'cache-control': asset ? 'public, max-age=31536000, immutable' : 'no-cache'
    });
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw new BridgeError('FORBIDDEN', 'Cannot read static file');
    if (!index) throw new BridgeError('NOT_FOUND', 'Static file not found');
    res.writeHead(200, {
      'content-type': webTypes['.html'], 'cache-control': 'no-cache',
      'content-length': Buffer.byteLength(webConsole), 'x-content-type-options': 'nosniff'
    });
    res.end(req.method === 'HEAD' ? undefined : webConsole);
  }
}

function queryFilters(searchParams, sessions = false) {
  const searchTerm = searchParams.get('search') || searchParams.get('searchTerm');
  return {
    ...(searchParams.has('cwd') ? { cwd: searchParams.get('cwd') } : {}),
    ...(!sessions && searchParams.has('status') ? { status: searchParams.get('status') } : {}),
    ...(sessions && searchTerm ? { searchTerm } : {}),
    ...(sessions && searchParams.has('cursor') ? { cursor: searchParams.get('cursor') } : {}),
    ...(searchParams.has('limit') ? { limit: Number(searchParams.get('limit')) } : {})
  };
}

async function serveEvents(manager, req, res, jobId, sinceSeq) {
  // getStatus also parses the event history. Only read that history once for replay.
  const readJob = async () => manager.store?.readJob ? manager.store.readJob(jobId) : manager.getStatus(jobId);
  const initial = await (manager.store?.readEvents ? readJob() : manager.getStatus(jobId));
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive'
  });
  res.flushHeaders?.();
  let closed = false;
  let lastSeq = sinceSeq;
  let replaying = true;
  const pending = [];
  let unsubscribe = () => {};
  let heartbeat;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    unsubscribe();
  };
  const writeEvent = event => {
    if (closed || !event || event.seq <= lastSeq) return;
    lastSeq = event.seq;
    const data = JSON.stringify(event);
    res.write(`id: ${event.seq}\nevent: ${event.type}\ndata: ${data}\n\n`);
    res.write(`id: ${event.seq}\nevent: bridge-event\ndata: ${data}\n\n`);
  };
  const live = event => {
    if (replaying) pending.push(event);
    else {
      writeEvent(event);
      readJob().then(job => {
        if (!closed && TERMINAL.has(job.status)) { cleanup(); res.end(); }
      }).catch(() => { cleanup(); res.end(); });
    }
  };
  unsubscribe = manager.subscribeJobEvents(jobId, live);
  res.on('close', cleanup);
  heartbeat = setInterval(() => { if (!closed) res.write(': heartbeat\n\n'); }, 15000);
  heartbeat.unref?.();
  const events = manager.store?.readEvents
    ? await manager.store.readEvents(jobId, { sinceSeq })
    : (initial.events || []).filter(event => event.seq > sinceSeq);
  for (const event of events) writeEvent(event);
  replaying = false;
  for (const event of pending) writeEvent(event);
  const latest = await readJob();
  if (TERMINAL.has(latest.status)) { cleanup(); res.end(); }
}

function authorized(req, url, expected) {
  const bearer = /^Bearer +(.+)$/i.exec(req.headers.authorization || '')?.[1];
  return [bearer, req.headers['x-bridge-token'], url.searchParams.get('token')].some(value => {
    if (typeof value !== 'string') return false;
    const candidate = Buffer.from(value);
    return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
  });
}

export function createHttpHandler(manager, options = {}) {
  const mcp = createMcpDispatcher(manager);
  const authToken = options.authToken ?? manager.config?.authToken ?? '';
  const expected = Buffer.from(authToken);
  const automations = options.automations ?? manager.automations;
  const studio = options.studio ?? manager.studio;
  const attachments = options.attachments ?? manager.attachments;
  const webDistDir = path.resolve(options.webDistDir ?? defaultWebDist);
  return async (req, res) => {
    const url = new URL(req.url || '/', 'http://localhost');
    const path = url.pathname;
    const read = req.method === 'GET' || req.method === 'HEAD';
    const publicAsset = read && (['/', '/index.html', '/favicon.svg'].includes(path) || path.startsWith('/assets/'));
    if (!publicAsset) res.setHeader('cache-control', 'no-store');
    if (authToken && !publicAsset && !authorized(req, url, expected)) {
      if (read && path === '/health') {
        return sendJson(res, 200, { ok: true, authRequired: true }, req.method === 'HEAD');
      }
      return sendJson(res, 401, { error: { code: 'UNAUTHORIZED', message: 'Valid access token required' } }, req.method === 'HEAD');
    }
    const origin = req.headers?.origin;
    if (path !== '/files' && origin && /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(origin)) {
      res.setHeader('access-control-allow-origin', origin);
      res.setHeader('vary', 'Origin');
    }
    if (req.method === 'OPTIONS' && path === '/mcp') {
      res.writeHead(204, {
        'access-control-allow-methods': 'POST, OPTIONS',
        'access-control-allow-headers': 'Content-Type, Accept, Authorization, X-Bridge-Token, MCP-Session-Id, MCP-Protocol-Version'
      });
      res.end();
      return;
    }
    try {
      let value;
      if (read) {
        // URL normalizes dot segments, including %2e, before routing.
        const rawPath = (req.url || '/').split(/[?#]/, 1)[0];
        if (/(?:[/\\]|%2f|%5c)(?:\.|%2e){2}(?:[/\\]|%2f|%5c|$)/i.test(rawPath)) {
          throw new BridgeError('FORBIDDEN', 'Path traversal is forbidden');
        }
        if (path === '/files') {
          serveFile(req, res, url, options.fileRoot || manager.config?.fileRoot || os.homedir(), attachments);
          return;
        }
      }
      if (path === '/mcp' && req.method === 'GET') {
        res.setHeader('allow', 'POST, OPTIONS');
        sendJson(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'Method not allowed; use POST for MCP requests' } });
        return;
      }
      if (path === '/mcp' && req.method === 'DELETE') { res.writeHead(204); res.end(); return; }
      if (req.method === 'GET' && path === '/files/search') {
        value = searchProjectFiles({
          cwd: url.searchParams.get('cwd'), query: url.searchParams.get('q') || '',
          limit: url.searchParams.get('limit') ?? 20,
          homeDir: options.fileRoot || manager.config?.fileRoot || os.homedir()
        });
      } else if (read && path === '/health') value = await manager.health();
      else if (req.method === 'GET' && path === '/account/quota') {
        const refresh = ['1', 'true'].includes(url.searchParams.get('refresh'));
        res.setHeader('cache-control', 'no-store');
        value = manager.getAccountQuota ? await manager.getAccountQuota({ refresh }) : { ok: false, error: 'Quota unavailable' };
      } else if (req.method === 'GET' && path === '/models') {
        const refresh = ['1', 'true'].includes(url.searchParams.get('refresh'));
        res.setHeader('cache-control', 'no-store');
        value = manager.listModels ? await manager.listModels({ refresh })
          : { ok: false, models: [], defaults: null, error: 'Models unavailable' };
      } else if (req.method === 'POST' && path === '/attachments') {
        const body = await readJson(req, 16 * 1024 * 1024);
        if (manager.saveAttachment) value = await manager.saveAttachment(body);
        else if (attachments) value = await attachments.saveBase64(body);
        else throw new BridgeError('INVALID_ARGUMENT', 'Attachment storage is unavailable');
      } else if (req.method === 'GET' && path === '/jobs') value = await manager.listJobs(queryFilters(url.searchParams));
      else if (req.method === 'POST' && path === '/jobs') value = await manager.runTask(await readJson(req));
      else if (req.method === 'GET' && path === '/approvals') {
        value = await manager.listApprovals({ jobId: url.searchParams.get('jobId') || undefined });
      } else if (req.method === 'POST' && /^\/approvals\/[^/]+$/.test(path)) {
        value = await manager.resolveApproval(path.split('/')[2], (await readJson(req))?.decision);
      } else if (req.method === 'GET' && path === '/automations') value = await automations.listAutomations();
      else if (req.method === 'POST' && path === '/automations') value = await automations.createAutomation(await readJson(req));
      else if (req.method === 'POST' && /^\/automations\/[^/]+\/run$/.test(path)) {
        value = await automations.runAutomationNow(path.split('/')[2]);
      } else if (req.method === 'PATCH' && /^\/automations\/[^/]+$/.test(path)) {
        value = await automations.updateAutomation(path.split('/')[2], await readJson(req));
      } else if (req.method === 'DELETE' && /^\/automations\/[^/]+$/.test(path)) {
        value = await automations.deleteAutomation(path.split('/')[2]);
      } else if (read && path === '/inbox') {
        if (automations.countUnread) res.setHeader('x-unread-count', String(await automations.countUnread()));
        if (req.method === 'HEAD') { res.writeHead(200); res.end(); return; }
        value = await automations.listInbox({
          status: url.searchParams.get('status') || undefined,
          ...(url.searchParams.has('limit') ? { limit: Number(url.searchParams.get('limit')) } : {})
        });
      } else if (req.method === 'PATCH' && /^\/inbox\/[^/]+$/.test(path)) {
        value = await automations.updateInboxItem(path.split('/')[2], await readJson(req));
      } else if (req.method === 'DELETE' && /^\/inbox\/[^/]+$/.test(path)) {
        value = await automations.deleteInboxItem(path.split('/')[2]);
      } else if (req.method === 'GET' && path === '/studio/overview') {
        const files = await studio.listFiles({ cwd: url.searchParams.get('cwd') || undefined });
        value = { files, mcp: await studio.listMcpServers() };
      } else if (req.method === 'GET' && path === '/studio/mcp') value = await studio.listMcpServers();
      else if (req.method === 'GET' && path === '/studio/file') {
        value = await studio.readFile(url.searchParams.get('path'), url.searchParams.get('cwd') || undefined);
      } else if (req.method === 'PUT' && path === '/studio/file') {
        // A 512 KiB string can expand sixfold when JSON-escaped.
        const body = await readJson(req, 4 * 1024 * 1024);
        value = await studio.writeFile(body?.path, body?.content, body?.cwd);
      } else if (req.method === 'GET' && path === '/worktrees') value = await manager.listWorktrees(url.searchParams.get('cwd'));
      else if (req.method === 'POST' && path === '/worktrees') value = await manager.createWorktree(await readJson(req));
      else if (req.method === 'DELETE' && path === '/worktrees') value = await manager.removeWorktree(await readJson(req));
      else if (req.method === 'POST' && path === '/reviews') value = await manager.runReview(await readJson(req));
      else if (req.method === 'GET' && path === '/sessions') {
        const filters = queryFilters(url.searchParams, true);
        const page = manager.listSessionsPage
          ? await manager.listSessionsPage(filters)
          : { sessions: await manager.listSessions(filters), nextCursor: null };
        if (page.nextCursor) res.setHeader('x-next-cursor', page.nextCursor);
        value = page.sessions;
      } else if ((['GET', 'PATCH'].includes(req.method) && /^\/sessions\/[^/]+$/.test(path)) ||
                 (req.method === 'POST' && /^\/sessions\/[^/]+\/name$/.test(path))) {
        let threadId;
        try { threadId = decodeURIComponent(path.split('/')[2]); }
        catch { throw Object.assign(new Error('Invalid thread ID encoding'), { code: 'INVALID_THREAD_ID' }); }
        if (req.method === 'GET') {
          value = await manager.getSession(threadId, { includeTurns: url.searchParams.get('includeTurns') !== 'false' });
        } else {
          const body = await readJson(req);
          value = await manager.renameSession(threadId, body?.name);
        }
      } else if (req.method === 'POST' && path === '/mcp') {
        const body = await readJson(req);
        if (Array.isArray(body)) {
          if (!body.length) { sendJson(res, 400, { error: { code: 'INVALID_ARGUMENT', message: 'Empty JSON-RPC batch' } }); return; }
          const responses = (await Promise.all(body.map(message => mcp.handleMessage(message)))).filter(response => response !== undefined);
          if (!responses.length) { res.writeHead(202); res.end(); return; }
          sendJson(res, 200, responses);
          return;
        }
        const response = await mcp.handleMessage(body);
        if (response === undefined) { res.writeHead(202); res.end(); return; }
        sendJson(res, 200, response);
        return;
      } else if ((req.method === 'GET' || req.method === 'HEAD') &&
                 (path.startsWith('/assets/') || /^\/[^/]*$/.test(path))) {
        serveWeb(req, res, webDistDir, path);
        return;
      } else {
        const match = /^\/jobs\/([^/]+)(?:\/(result|events|steer|cancel))?$/.exec(path);
        if (!match) { sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'Endpoint not found' } }); return; }
        const id = decodeURIComponent(match[1]);
        const action = match[2];
        if (req.method === 'GET' && !action) value = await manager.getStatus(id);
        else if (req.method === 'GET' && action === 'result') value = await manager.getResult(id);
        else if (req.method === 'GET' && action === 'events') {
          const since = url.searchParams.has('sinceSeq') ? url.searchParams.get('sinceSeq') : req.headers?.['last-event-id'];
          await serveEvents(manager, req, res, id, Math.max(0, Number(since) || 0));
          return;
        } else if (req.method === 'POST' && action === 'steer') {
          const body = await readJson(req);
          value = await manager.steerJob(id, body.instruction);
        } else if (req.method === 'POST' && action === 'cancel') value = await manager.cancelJob(id);
        else { sendJson(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'Method not allowed' } }); return; }
      }
      sendJson(res, 200, value, req.method === 'HEAD');
    } catch (error) {
      if (res.headersSent) { res.end(); return; }
      const { status, body } = httpError(error);
      sendJson(res, status, body, req.method === 'HEAD');
    }
  };
}

export async function startHttpServer(manager, options = {}) {
  const { host = '127.0.0.1', port = 7391 } = options;
  const server = http.createServer(createHttpHandler(manager, options));
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => { server.off('error', reject); resolve(); });
    });
  } catch (error) { server.close(); throw error; }
  const boundPort = server.address().port;
  return {
    server,
    url: `http://${host.includes(':') ? `[${host}]` : host}:${boundPort}`,
    port: boundPort,
    close: () => new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections?.();
    })
  };
}
