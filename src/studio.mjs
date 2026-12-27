import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BridgeError } from './backends/interface.mjs';

const MAX_BYTES = 512 * 1024;
const MAX_DEPTH = 3;
const skipped = new Set(['node_modules', '.git']);
const secret = /TOKEN|KEY|SECRET|PASSWORD|AUTH/i;

function redactUrl(value) {
  const query = value.indexOf('?');
  if (query < 0) return value;
  const fragment = value.indexOf('#', query);
  const end = fragment < 0 ? value.length : fragment;
  const params = value.slice(query + 1, end).split('&').map(param => {
    const equals = param.indexOf('=');
    const key = equals < 0 ? param : param.slice(0, equals);
    const decoded = new URLSearchParams(param).keys().next().value || key;
    return secret.test(decoded) ? `${key}=***` : param;
  });
  return value.slice(0, query + 1) + params.join('&') + value.slice(end);
}

function forbidden() {
  throw new BridgeError('FORBIDDEN', 'Path is not in Studio allowlist');
}

function inside(root, file) {
  const rel = path.relative(root, file);
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

// Resolve from the nearest existing ancestor. A dangling symlink is an existing
// directory entry and must fail realpath, even when creating project rules.
function canonical(file) {
  try {
    let parent = file;
    while (!fs.lstatSync(parent, { throwIfNoEntry: false })) parent = path.dirname(parent);
    const real = fs.realpathSync(parent);
    if (parent !== file && !fs.statSync(real).isDirectory()) forbidden();
    return path.resolve(real, path.relative(parent, file));
  } catch { forbidden(); }
}

function isSkill(root, file) {
  if (!inside(root, file) || path.basename(file) !== 'SKILL.md') return false;
  const parts = path.relative(root, file).split(path.sep);
  return parts.length <= MAX_DEPTH + 1 && !parts.some(part => skipped.has(part));
}

function redact(value, inEnv = false) {
  if (Array.isArray(value)) return value.map(entry => redact(entry, inEnv));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [
    key, inEnv && secret.test(key) ? '***' : key.toLowerCase() === 'url' && typeof entry === 'string'
      ? redactUrl(entry) : redact(entry, inEnv || key.toLowerCase() === 'env')
  ]));
}

function metadata(file) {
  const stat = fs.statSync(file);
  return { path: file, size: stat.size, updatedAt: stat.mtime.toISOString() };
}

export class StudioManager {
  constructor({ homeDir = os.homedir(), appServerBackend } = {}) {
    this.homeDir = fs.realpathSync(homeDir);
    this.appServerBackend = appServerBackend;
  }

  #inHome(file) {
    return inside(this.homeDir, file) && !path.relative(this.homeDir, file).split(path.sep).includes('.ssh');
  }

  #targets(cwd) {
    const config = path.join(this.homeDir, '.codex/config.toml');
    const rules = path.join(this.homeDir, '.gemini/config/plugins/codex/rules/AGENTS.md');
    const roots = [path.join(this.homeDir, '.codex/skills'), path.join(this.homeDir, '.gemini/config/skills')];
    let project;
    if (typeof cwd === 'string' && path.isAbsolute(cwd) && !cwd.includes('\0')) {
      const dir = path.resolve(cwd);
      // Do not derive an allowlist from a redirected project directory.
      if (this.#inHome(dir) && canonical(dir) === dir) {
        project = path.join(dir, 'AGENTS.md');
        roots.push(path.join(dir, '.agents/skills'));
      }
    }
    return { config, rules, roots, project };
  }

  assertAllowedPath(requestedPath, cwd) {
    if (typeof requestedPath !== 'string' || !path.isAbsolute(requestedPath) || requestedPath.includes('\0')) forbidden();
    const file = path.resolve(requestedPath);
    const { config, rules, project, roots } = this.#targets(cwd);
    const allowed = target => this.#inHome(target) && (target === config || target === rules ||
      target === project || roots.some(root => isSkill(root, target)));
    if (!allowed(file)) forbidden();
    const real = canonical(file);
    if (!allowed(real)) forbidden();
    const stat = fs.lstatSync(real, { throwIfNoEntry: false });
    if (!stat && real !== project) throw new BridgeError('NOT_FOUND', 'Studio file not found');
    if (stat && (!stat.isFile() || stat.nlink !== 1)) forbidden();
    return real;
  }

  listFiles({ cwd } = {}) {
    const { config, rules, project, roots } = this.#targets(cwd);
    const files = [];
    const add = (file, label, category) => {
      try {
        const real = this.assertAllowedPath(file, cwd);
        files.push({ path: file, label, category, exists: fs.existsSync(real) });
      } catch { /* Omit unavailable or redirected entries. */ }
    };
    add(config, 'Codex config.toml', 'config');
    add(rules, 'Global AGENTS.md', 'rules');
    if (project) add(project, 'Project AGENTS.md', 'rules');
    function visit(dir, depth) {
      let entries;
      try {
        if (fs.realpathSync(dir) !== dir) return;
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch { return; }
      for (const entry of entries) {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory() && depth < MAX_DEPTH && !skipped.has(entry.name)) visit(file, depth + 1);
        if (entry.name === 'SKILL.md') add(file, path.basename(dir) + '/SKILL.md', 'skill');
      }
    }
    for (const root of roots) visit(root, 0);
    return files;
  }

  readFile(requestedPath, cwd) {
    const file = this.assertAllowedPath(requestedPath, cwd);
    if (!fs.existsSync(file)) throw new BridgeError('NOT_FOUND', 'Studio file not found');
    const info = metadata(file);
    if (info.size > MAX_BYTES) throw new BridgeError('INVALID_ARGUMENT', 'Studio files are limited to 512 KiB');
    return { ...info, content: fs.readFileSync(file, { encoding: 'utf8', flag: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW }) };
  }

  writeFile(requestedPath, content, cwd) {
    const file = this.assertAllowedPath(requestedPath, cwd);
    if (typeof content !== 'string' || Buffer.byteLength(content) > MAX_BYTES) {
      throw new BridgeError('INVALID_ARGUMENT', 'Expected text up to 512 KiB');
    }
    const dir = path.dirname(file);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    if (this.assertAllowedPath(file, cwd) !== file) forbidden();
    const tmp = path.join(dir, `.studio-${randomUUID()}.tmp`);
    const mode = fs.statSync(file, { throwIfNoEntry: false })?.mode ?? 0o600;
    const fd = fs.openSync(tmp, 'wx', mode & 0o777);
    try {
      try { fs.writeFileSync(fd, content, 'utf8'); }
      finally { fs.closeSync(fd); }
      fs.renameSync(tmp, file);
    } catch (error) {
      fs.rmSync(tmp, { force: true });
      throw error;
    }
    return { ok: true, ...metadata(file) };
  }

  async listMcpServers() {
    let codexServers = [];
    let antigravityServers = [];
    try {
      const servers = await this.appServerBackend?.listMcpServers?.();
      if (Array.isArray(servers)) codexServers = redact(servers);
    } catch { /* Older app-servers may not support status queries. */ }
    try {
      const file = path.join(this.homeDir, '.gemini/config/mcp_config.json');
      if (fs.realpathSync(file) === file && fs.statSync(file).isFile()) {
        const { mcpServers } = JSON.parse(fs.readFileSync(file, 'utf8'));
        antigravityServers = Object.entries(mcpServers || {}).map(([name, server]) => ({
          name, disabled: Boolean(server?.disabled), command: server?.command,
          ...(typeof server?.url === 'string' && { url: redactUrl(server.url) }),
          env: redact(server?.env || {}, true)
        }));
      }
    } catch { /* Missing or invalid Antigravity configuration is non-fatal. */ }
    return { antigravityServers, codexServers };
  }
}
