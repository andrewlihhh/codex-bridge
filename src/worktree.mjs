import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { BridgeError } from './backends/interface.mjs';

const dependencies = ['node_modules', '.venv', 'venv', 'web/node_modules'];
const stdio = ['ignore', 'pipe', 'pipe'];

function git(cwd, args) {
  const result = spawnSync('git', ['-C', cwd, ...args], { stdio, encoding: 'utf8', timeout: 30000 });
  if (result.error || result.status !== 0) {
    throw new BridgeError('GIT_ERROR', result.stderr?.trim() || result.stdout?.trim() || 'git command failed');
  }
  return result.stdout;
}

function resolveRepoRoot(repoCwd) {
  if (typeof repoCwd !== 'string' || !repoCwd.trim() || !fs.existsSync(repoCwd) || !fs.statSync(repoCwd).isDirectory()) {
    throw new BridgeError('INVALID_CWD', 'Expected an existing repository directory');
  }
  try {
    return fs.realpathSync(git(repoCwd, ['rev-parse', '--show-toplevel']).replace(/\n$/, ''));
  } catch (error) {
    if (error.code !== 'GIT_ERROR') throw error;
    throw new BridgeError('NOT_GIT_REPO', 'Directory is not inside a Git repository');
  }
}

function canonical(dir) {
  // A prunable checkout or the managed directory may not exist yet.
  return fs.existsSync(dir) ? fs.realpathSync(dir) : path.resolve(dir);
}

function isInside(dir, base) {
  const relative = path.relative(base, dir);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function parseWorktreeList(stdout, mainRoot, managedBase) {
  const base = canonical(managedBase);
  return stdout.split('\0\0').filter(Boolean).map(block => {
    const fields = new Map(block.split('\0').map(line => {
      const space = line.indexOf(' ');
      return space < 0 ? [line, true] : [line.slice(0, space), line.slice(space + 1)];
    }));
    const dir = fields.get('worktree');
    const real = canonical(dir);
    return {
      path: dir,
      branch: fields.get('branch')?.replace(/^refs\/heads\//, '') || null,
      head: fields.get('HEAD') || null,
      isMain: real === mainRoot,
      bare: fields.has('bare'),
      detached: fields.has('detached'),
      locked: fields.has('locked'),
      prunable: fields.has('prunable'),
      managed: isInside(real, base)
    };
  });
}

function linkDependencies(mainRoot, targetPath) {
  const symlinked = [];
  for (const rel of dependencies) {
    const source = path.join(mainRoot, rel);
    if (!fs.existsSync(source) || !fs.statSync(source).isDirectory()) continue;
    const dest = path.join(targetPath, rel);
    const parent = path.dirname(dest);
    // Don't follow a checked-out web symlink or overwrite a dangling link.
    const parentStat = fs.lstatSync(parent, { throwIfNoEntry: false });
    if (parentStat && !parentStat.isDirectory()) continue;
    if (fs.lstatSync(dest, { throwIfNoEntry: false })) continue;
    fs.mkdirSync(parent, { recursive: true });
    fs.symlinkSync(source, dest, 'dir');
    symlinked.push(rel);
  }
  return symlinked;
}

function runSetup(mainRoot, targetPath, enabled) {
  const hookPath = path.join(mainRoot, '.codex', 'setup.sh');
  if (!enabled || !fs.existsSync(hookPath) || !fs.statSync(hookPath).isFile()) {
    return { ran: false, ok: true, output: '' };
  }
  const result = spawnSync('bash', [hookPath], {
    stdio,
    cwd: targetPath,
    env: { ...process.env, CODEX_MAIN_REPO: mainRoot, CODEX_WORKTREE_PATH: targetPath },
    encoding: 'utf8',
    timeout: 60000
  });
  return {
    ran: true,
    ok: result.status === 0 && !result.error,
    exitCode: result.status ?? null,
    output: `${result.stdout || ''}${result.stderr || ''}`.slice(0, 4000)
  };
}

function refOrDefault(value, fallback) {
  if (value == null) return fallback;
  if (typeof value !== 'string' || value.includes('\0') || value.trim().startsWith('-')) {
    throw new BridgeError('INVALID_ARGUMENT', 'Expected a Git reference');
  }
  return value.trim() || fallback;
}

export class WorktreeManager {
  constructor({ dataDir }) {
    this.baseDir = path.join(path.resolve(dataDir), 'worktrees');
  }

  listWorktrees(repoCwd) {
    const root = resolveRepoRoot(repoCwd);
    // NUL delimiters preserve paths and lock reasons containing newlines.
    const stdout = git(root, ['worktree', 'list', '--porcelain', '-z']);
    // Git lists the main worktree first even when invoked from a linked checkout.
    const mainRoot = canonical(stdout.split('\0', 1)[0].slice('worktree '.length));
    return { repoRoot: mainRoot, worktrees: parseWorktreeList(stdout, mainRoot, this.baseDir) };
  }

  createWorktree(options) {
    const { repoCwd, name, branch, baseRef, symlinkDeps = true, runSetupHook = true } = options ?? {};
    const { repoRoot } = this.listWorktrees(repoCwd);
    const trimmed = typeof name === 'string' ? name.trim() : '';
    if (!/^[\w.-]{1,64}$/.test(trimmed) || trimmed.includes('..')) {
      throw new BridgeError('INVALID_ARGUMENT', 'Use 1–64 letters, digits, dots, underscores or hyphens, without ".."');
    }
    const repoSlug = path.basename(repoRoot).replace(/[^\w.-]+/g, '_') || 'repo';
    const targetPath = path.join(this.baseDir, `${repoSlug}-${trimmed}`);
    if (fs.lstatSync(targetPath, { throwIfNoEntry: false })) {
      throw new BridgeError('WORKTREE_EXISTS', `Worktree path already exists: ${targetPath}`);
    }
    const branchName = refOrDefault(branch, `codex/${trimmed}`);
    const start = refOrDefault(baseRef, 'HEAD');
    fs.mkdirSync(this.baseDir, { recursive: true });
    git(repoRoot, ['worktree', 'add', '-b', branchName, targetPath, start]);
    const symlinked = symlinkDeps !== false ? linkDependencies(repoRoot, targetPath) : [];
    const setupHook = runSetup(repoRoot, targetPath, runSetupHook !== false);
    return {
      repoRoot, worktree: { path: targetPath, branch: branchName, isMain: false, managed: true },
      symlinked, setupHook
    };
  }

  removeWorktree(options) {
    const { repoCwd, worktreePath, force = false } = options ?? {};
    const { repoRoot, worktrees } = this.listWorktrees(repoCwd);
    if (typeof worktreePath !== 'string' || !path.isAbsolute(worktreePath) || worktreePath.includes('\0')) {
      throw new BridgeError('INVALID_ARGUMENT', 'An absolute worktree path is required');
    }
    if (canonical(worktreePath) === repoRoot) {
      throw new BridgeError('INVALID_ARGUMENT', 'Cannot remove the main worktree');
    }
    if (!worktrees.some(entry => !entry.isMain && entry.path === worktreePath)) {
      throw new BridgeError('INVALID_ARGUMENT', 'Worktree is not listed for this repository');
    }
    if (typeof force !== 'boolean') throw new BridgeError('INVALID_ARGUMENT', 'force must be a boolean');
    git(repoRoot, ['worktree', 'remove', ...(force ? ['--force'] : []), worktreePath]);
    git(repoRoot, ['worktree', 'prune']);
    return { ok: true, removed: worktreePath };
  }
}
