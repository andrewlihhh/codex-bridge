import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { WorkspaceLockManager } from '../src/lock.mjs';
import { BridgeManager } from '../src/manager.mjs';
import { WorktreeManager } from '../src/worktree.mjs';

const dependencies = ['node_modules', '.venv', 'venv', 'web/node_modules'];

function fixture(t) {
  const root = fs.mkdtempSync(path.join(process.cwd(), '.test-worktree-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repoCwd = path.join(root, 'my repo');
  const dataDir = path.join(root, 'data');
  const git = (...args) => execFileSync('git', ['-C', repoCwd, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8'
  }).trim();
  fs.mkdirSync(repoCwd);
  git('init', '-b', 'main');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  git('config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(repoCwd, '.gitignore'), 'node_modules\n.venv\nvenv\nsetup.log\n');
  git('add', '.gitignore');
  git('commit', '-m', 'Initial commit');
  for (const dir of dependencies) fs.mkdirSync(path.join(repoCwd, dir), { recursive: true });
  fs.mkdirSync(path.join(repoCwd, 'node_modules/pkg'));
  fs.writeFileSync(path.join(repoCwd, 'node_modules/pkg/index.js'), 'export {}');
  fs.mkdirSync(path.join(repoCwd, '.codex'));
  const hook = path.join(repoCwd, '.codex/setup.sh');
  fs.writeFileSync(hook, `set -eu
test -f node_modules/pkg/index.js
printf '%s\\n' "$CODEX_MAIN_REPO" "$CODEX_WORKTREE_PATH" "$PWD" > setup.log
echo ready
echo warning >&2
`);
  return { git, root, repoCwd, dataDir, hook, manager: new WorktreeManager({ dataDir }) };
}

test('managed worktrees share dependencies, initialize in the checkout and take independent write locks', async t => {
  const { git, repoCwd, dataDir, manager } = fixture(t);
  const head = git('rev-parse', 'HEAD');
  const main = {
    path: repoCwd, branch: 'main', head, isMain: true,
    bare: false, detached: false, locked: false, prunable: false, managed: false
  };
  assert.deepEqual(manager.listWorktrees(path.join(repoCwd, 'web')), { repoRoot: repoCwd, worktrees: [main] });
  const result = manager.createWorktree({ repoCwd, name: '  task-01  ' });
  const worktreePath = path.join(dataDir, 'worktrees/my_repo-task-01');
  assert.deepEqual(result, {
    repoRoot: repoCwd,
    worktree: { path: worktreePath, branch: 'codex/task-01', isMain: false, managed: true },
    symlinked: dependencies,
    setupHook: { ran: true, ok: true, exitCode: 0, output: 'ready\nwarning\n' }
  });
  for (const dir of dependencies) {
    const dest = path.join(worktreePath, dir);
    assert.ok(fs.lstatSync(dest).isSymbolicLink());
    assert.equal(fs.realpathSync(dest), path.join(repoCwd, dir));
  }
  assert.equal(fs.readFileSync(path.join(worktreePath, 'setup.log'), 'utf8'),
    `${repoCwd}\n${worktreePath}\n${worktreePath}\n`);
  assert.deepEqual(manager.listWorktrees(worktreePath), {
    repoRoot: repoCwd, worktrees: [main, { ...main, ...result.worktree }]
  });

  const locks = new WorkspaceLockManager();
  const releaseMain = await locks.acquire(repoCwd, 'workspace-write', 'a', 0);
  const releaseLinked = await locks.acquire(worktreePath, 'workspace-write', 'b', 0);
  await assert.rejects(locks.acquire(worktreePath, 'workspace-write', 'c', 0), { code: 'WORKSPACE_LOCKED' });
  releaseLinked();
  releaseMain();

  assert.throws(() => manager.createWorktree({ repoCwd, name: 'task-01' }), { code: 'WORKTREE_EXISTS' });
  assert.deepEqual(manager.removeWorktree({ repoCwd, worktreePath }), { ok: true, removed: worktreePath });
  assert.equal(fs.existsSync(worktreePath), false);
  assert.ok(fs.existsSync(path.join(repoCwd, 'node_modules/pkg/index.js')));
  assert.deepEqual(manager.listWorktrees(repoCwd).worktrees, [main]);
});

test('removal protects the main checkout and unlisted paths, and requires explicit force for changes', t => {
  const { root, repoCwd, manager } = fixture(t);
  const { path: linked } = manager.createWorktree({ repoCwd, name: 'changes' }).worktree;
  const alias = path.join(root, 'main alias');
  fs.symlinkSync(repoCwd, alias, 'dir');
  for (const worktreePath of [repoCwd, alias]) {
    assert.throws(() => manager.removeWorktree({ repoCwd: linked, worktreePath, force: true }),
      { code: 'INVALID_ARGUMENT', message: 'Cannot remove the main worktree' });
  }
  const arbitrary = path.join(manager.baseDir, 'unlisted');
  fs.mkdirSync(arbitrary);
  for (const worktreePath of [null, '', 'relative', arbitrary, path.join(repoCwd, 'web')]) {
    assert.throws(() => manager.removeWorktree({ repoCwd, worktreePath, force: true }), { code: 'INVALID_ARGUMENT' });
  }
  assert.ok(fs.existsSync(arbitrary));
  fs.writeFileSync(path.join(linked, 'untracked'), 'keep');
  const options = { repoCwd, worktreePath: linked };
  assert.throws(() => manager.removeWorktree(options), { code: 'GIT_ERROR' });
  assert.throws(() => manager.removeWorktree({ ...options, force: 'false' }), { code: 'INVALID_ARGUMENT' });
  assert.ok(fs.existsSync(path.join(linked, 'untracked')));
  manager.removeWorktree({ ...options, force: true });
  assert.equal(fs.existsSync(linked), false);
});

test('BridgeManager uses the store data directory and honors custom refs and initialization opt-outs', t => {
  const { git, repoCwd, dataDir } = fixture(t);
  const manager = new BridgeManager({ store: { dataDir, reconcileStaleJobs() {} } });
  const initial = git('rev-parse', 'HEAD');
  git('commit', '--allow-empty', '-m', 'Second');
  const { worktree, symlinked, setupHook } = manager.createWorktree({
    repoCwd, name: 'custom', branch: ' feature/test ', baseRef: ' HEAD~1 ', symlinkDeps: false, runSetupHook: false
  });
  assert.equal(worktree.path, path.join(dataDir, 'worktrees/my_repo-custom'));
  assert.deepEqual(symlinked, []);
  assert.equal(fs.existsSync(path.join(worktree.path, 'node_modules')), false);
  assert.deepEqual(setupHook, { ran: false, ok: true, output: '' });
  const entry = manager.listWorktrees(repoCwd).worktrees[1];
  assert.equal(entry.head, initial);
  assert.equal(entry.branch, 'feature/test');
  manager.removeWorktree({ repoCwd, worktreePath: worktree.path });
});

test('creation preserves checked-out dependencies and reports bounded hook failures without losing the checkout', t => {
  const { git, repoCwd, manager, hook } = fixture(t);
  fs.writeFileSync(path.join(repoCwd, 'venv/keep'), 'tracked');
  git('add', '-f', 'venv/keep');
  git('commit', '-m', 'Track existing dependency');
  fs.writeFileSync(hook, 'printf "%05000d" 1\nexit 9\n');
  const { symlinked, worktree, setupHook } = manager.createWorktree({ repoCwd, name: 'broken' });
  assert.deepEqual(symlinked, ['node_modules', '.venv', 'web/node_modules']);
  assert.ok(fs.lstatSync(path.join(worktree.path, 'venv')).isDirectory());
  assert.deepEqual(setupHook, { ran: true, ok: false, exitCode: 9, output: '0'.repeat(4000) });
  fs.unlinkSync(hook);
  assert.deepEqual(manager.createWorktree({ repoCwd, name: 'no-hook' }).setupHook, { ran: false, ok: true, output: '' });
});

test('dependency setup respects dangling links and never writes through a checked-out web symlink', t => {
  const { git, root, repoCwd, manager } = fixture(t);
  const outside = path.join(root, 'other');
  fs.mkdirSync(outside);
  for (const dir of ['web', '.venv']) {
    const source = path.join(repoCwd, dir);
    fs.renameSync(source, source + '-original');
    fs.symlinkSync(dir === 'web' ? outside : 'missing', source, 'dir');
    git('add', '-f', dir);
    fs.unlinkSync(source);
    fs.renameSync(source + '-original', source);
  }
  git('commit', '-m', 'Track symlinks');
  const { symlinked, worktree } = manager.createWorktree({ repoCwd, name: 'protected' });
  assert.deepEqual(symlinked, ['node_modules', 'venv']);
  assert.equal(fs.readlinkSync(path.join(worktree.path, '.venv')), 'missing');
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('list parses detached, locked and prunable worktrees outside the managed directory', t => {
  const { git, repoCwd, manager } = fixture(t);
  const worktreePath = manager.baseDir + '-external checkout';
  git('worktree', 'add', '--detach', worktreePath);
  git('worktree', 'lock', '--reason', 'in use\nby another task', worktreePath);
  const entry = manager.listWorktrees(repoCwd).worktrees[1];
  assert.equal(entry.path, worktreePath);
  assert.equal(entry.managed, false);
  assert.equal(entry.detached, true);
  assert.equal(entry.branch, null);
  assert.equal(entry.locked, true);
  git('worktree', 'unlock', worktreePath);
  fs.rmSync(worktreePath, { recursive: true, force: true });
  assert.equal(manager.listWorktrees(repoCwd).worktrees[1].prunable, true);
});

test('invalid directories, names and option-like refs fail before worktree creation', t => {
  const { root, repoCwd, manager } = fixture(t);
  for (const dir of [null, '', path.join(root, 'missing'), path.join(repoCwd, '.gitignore')]) {
    assert.throws(() => manager.listWorktrees(dir), { code: 'INVALID_CWD' });
  }
  // Keep Git from discovering the enclosing project above this fixture.
  fs.writeFileSync(path.join(root, '.git'), 'gitdir: missing\n');
  assert.throws(() => manager.listWorktrees(root), { code: 'NOT_GIT_REPO' });
  for (const name of [null, 1, '', '  ', 'a/b', 'a..b', 'a b', 'x'.repeat(65)]) {
    assert.throws(() => manager.createWorktree({ repoCwd, name }), { code: 'INVALID_ARGUMENT' });
  }
  assert.throws(() => manager.createWorktree({ repoCwd, name: 'test', baseRef: '--force' }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => manager.createWorktree({ repoCwd, name: 'test', baseRef: 'missing' }), { code: 'GIT_ERROR' });
  assert.equal(manager.listWorktrees(repoCwd).worktrees.length, 1);
});
