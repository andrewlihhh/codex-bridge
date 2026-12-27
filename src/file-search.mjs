import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BridgeError } from './backends/interface.mjs';

const MAX_DEPTH = 6;
const MAX_ENTRIES = 5000;
const skippedDirectories = new Set([
  '.git', 'node_modules', '.venv', 'venv', 'dist', 'build', '.next', '.cache',
  '__pycache__', 'target', 'coverage', '.ssh', '.gnupg', '.aws'
]);
const forbiddenSegments = new Set(['.ssh', '.gnupg', '.aws']);

function hasForbiddenSegment(value) {
  return value.split(/[\\/]+/).some(segment => forbiddenSegments.has(segment));
}

function inside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
}

function sensitive(name) {
  const lower = name.toLowerCase();
  return lower === '.env' || lower.startsWith('.env.') || lower.endsWith('.pem') ||
    lower.endsWith('.key') || lower.startsWith('id_rsa') || lower.startsWith('id_ed25519') ||
    lower === 'auth.json' || lower === 'oauth_creds.json' || lower === '.netrc' ||
    /credentials/i.test(name);
}

function subsequence(needle, haystack) {
  let index = 0;
  for (const char of haystack) if (char === needle[index]) index++;
  return index === needle.length;
}

function rank(file, query) {
  if (!query) return 0;
  const name = file.name.toLocaleLowerCase();
  const relative = file.relativePath.toLocaleLowerCase();
  if (name === query) return 0;
  if (name.startsWith(query)) return 1;
  if (name.includes(query)) return 2;
  if (relative.includes(query)) return 3;
  if (subsequence(query, relative)) return 4;
  return Infinity;
}

export function searchProjectFiles({ cwd, query = '', limit = 20, homeDir = os.homedir() }) {
  if (typeof cwd !== 'string' || !cwd.trim() || cwd.includes('\0')) {
    throw new BridgeError('INVALID_CWD', 'An existing directory is required');
  }
  if (hasForbiddenSegment(cwd) || hasForbiddenSegment(path.resolve(cwd))) {
    throw new BridgeError('FORBIDDEN', 'Cannot search a sensitive directory');
  }

  let realHome;
  let realCwd;
  try {
    realHome = fs.realpathSync(homeDir);
    realCwd = fs.realpathSync(cwd);
    if (!fs.statSync(realCwd).isDirectory()) throw new BridgeError('INVALID_CWD', 'An existing directory is required');
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    throw new BridgeError('INVALID_CWD', 'An existing directory is required');
  }
  if (!inside(realHome, realCwd) || hasForbiddenSegment(realCwd)) {
    throw new BridgeError('FORBIDDEN', 'Directory is outside the allowed root');
  }

  const requestedLimit = Number(limit);
  const maxResults = Number.isNaN(requestedLimit) ? 20 : Math.max(1, Math.min(50, Math.trunc(requestedLimit)));
  const needle = typeof query === 'string' ? query.slice(0, 256).toLocaleLowerCase() : '';
  const matches = [];
  const pending = [{ directory: realCwd, depth: 0 }];
  let visited = 0;

  while (pending.length && visited < MAX_ENTRIES) {
    const { directory, depth } = pending.shift();
    let handle;
    try {
      if (!fs.lstatSync(directory).isDirectory() || fs.realpathSync(directory) !== directory ||
        !inside(realCwd, directory)) continue;
      handle = fs.opendirSync(directory);
      while (visited < MAX_ENTRIES) {
        const entry = handle.readSync();
        if (!entry) break;
        visited++;
        if (entry.isSymbolicLink()) continue;
        const file = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          if (depth < MAX_DEPTH && !skippedDirectories.has(entry.name) && !sensitive(entry.name)) {
            pending.push({ directory: file, depth: depth + 1 });
          }
          continue;
        }
        if (!entry.isFile() || sensitive(entry.name)) continue;
        let real;
        try { real = fs.realpathSync(file); }
        catch { continue; }
        if (!inside(realCwd, real) || hasForbiddenSegment(real)) continue;
        const relativePath = path.relative(realCwd, real).split(path.sep).join('/');
        const result = { path: real, relativePath, name: entry.name, ext: path.extname(entry.name) };
        const score = rank(result, needle);
        if (score !== Infinity) matches.push({ result, score, depth });
      }
    } catch { /* Unreadable or changed directories are omitted. */ }
    finally { try { handle?.closeSync(); } catch { /* Directory may have changed. */ } }
  }

  matches.sort((a, b) => a.score - b.score || a.depth - b.depth ||
    a.result.relativePath.localeCompare(b.result.relativePath));
  return { cwd: realCwd, files: matches.slice(0, maxResults).map(item => item.result) };
}
