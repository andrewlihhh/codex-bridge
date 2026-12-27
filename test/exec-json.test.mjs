import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ExecJsonBackend, buildArgs } from '../src/backends/exec-json.mjs';

function fixtureDir(t) {
  const dir = fs.mkdtempSync(path.join(process.cwd(), '.exec-json-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function executable(dir, name, source) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!/usr/bin/env node\n${source}\n`);
  fs.chmodSync(file, 0o755);
  return file;
}

test('buildArgs uses exact task and resume forms without implicit model or effort', () => {
  const fresh = buildArgs({ cwd: '/example', mode: 'workspace-write', outputPath: '/out', isGit: false });
  assert.deepEqual(fresh, ['exec', '--json', '-C', '/example', '-s', 'workspace-write', '--skip-git-repo-check', '-o', '/out', '-']);
  const resume = buildArgs({ cwd: '/example', mode: 'workspace-write', threadId: 'thread-1', outputPath: '/out', isGit: true });
  assert.deepEqual(resume, ['exec', 'resume', '--json', '-o', '/out', 'thread-1', '-']);
  assert.ok(!resume.includes('-C'));
  assert.ok(!resume.includes('-s'));
  assert.deepEqual(buildArgs({ kind: 'review', outputPath: '/out', isGit: true, reviewTarget: { type: 'baseBranch', branch: 'main' } }),
    ['exec', 'review', '--json', '-o', '/out', '--base', 'main']);
});

test('buildArgs adds image flags for fresh exec only', () => {
  const options = { cwd: '/example', mode: 'read-only', outputPath: '/out', isGit: true,
    images: ['/managed/one.png', '/managed/two.jpg'] };
  assert.deepEqual(buildArgs(options), ['exec', '--json', '-C', '/example', '-s', 'read-only', '-o', '/out',
    '-i', '/managed/one.png', '-i', '/managed/two.jpg', '-']);
  assert.equal(buildArgs({ ...options, threadId: 'thread-1' }).includes('-i'), false);
});

test('buildArgs only sets service_tier when requested for fresh, resume and review commands', () => {
  for (const variant of [{}, { threadId: 'thread-1' }, { kind: 'review' }]) {
    const options = { cwd: '/work', mode: 'read-only', isGit: true, effort: 'high', outputPath: '/out', ...variant };
    const inherited = buildArgs(options);
    assert.ok(!inherited.some(arg => arg.startsWith('service_tier=')));
    const explicit = buildArgs({ ...options, serviceTier: 'priority' });
    const start = explicit.indexOf('-c');
    assert.deepEqual(explicit.slice(start, start + 4), ['-c', 'model_reasoning_effort="high"', '-c', 'service_tier="priority"']);
  }
});

test('exec receives the full prompt on stdin and reads JSONL output', async (t) => {
  const dir = fixtureDir(t);
  const command = executable(dir, 'fake-codex.mjs', `
import fs from 'node:fs';
const args = process.argv.slice(2);
const prompt = fs.readFileSync(0, 'utf8');
const outputPath = args[args.indexOf('-o') + 1];
fs.writeFileSync(outputPath + '.capture.json', JSON.stringify({ args, prompt }));
const lines = [
  { type: 'thread.started', thread_id: 'thread-new' },
  { type: 'item.completed', item: { type: 'agent_message', text: '完成：你好' } },
  { type: 'turn.completed', usage: { input_tokens: 5, output_tokens: 6 } },
];
for (const line of lines) {
  const bytes = Buffer.from(JSON.stringify(line) + '\\n');
  if (line.type === 'item.completed') {
    const middle = bytes.indexOf(Buffer.from('你')) + 1;
    fs.writeSync(1, bytes.subarray(0, middle));
    fs.writeSync(1, bytes.subarray(middle));
  } else fs.writeSync(1, bytes);
}
fs.writeFileSync(outputPath, 'file fallback');
`);
  const backend = new ExecJsonBackend({ command });
  t.after(() => backend.close());
  const prompt = '第一行\n"quoted" --fake-flag 你好\nthird line';
  const outputPath = path.join(dir, 'output.txt');
  const events = [];
  let started;
  const handle = await backend.startRun({ jobId: 'job-1', cwd: dir, mode: 'read-only', prompt,
    images: ['/managed/one.png', '/managed/two.jpg'],
    outputPath, onEvent: (type, data) => events.push({ type, data }), onStarted: (value) => { started = value; } });
  const result = await handle.done;
  const capture = JSON.parse(fs.readFileSync(outputPath + '.capture.json', 'utf8'));
  assert.equal(capture.prompt, prompt, JSON.stringify(capture));
  assert.ok(!capture.args.includes(prompt));
  assert.deepEqual(capture.args.slice(-5), ['-i', '/managed/one.png', '-i', '/managed/two.jpg', '-']);
  assert.equal(result.threadId, 'thread-new', JSON.stringify({ result, events }));
  assert.equal(started.threadId, 'thread-new');
  assert.equal(result.status, 'completed');
  assert.equal(result.output, '完成：你好');
  assert.deepEqual(result.tokenUsage, { input_tokens: 5, output_tokens: 6 });
  assert.ok(events.some((entry) => entry.type === 'item.completed'));
});

test('resume argv excludes -C and -s and preserves stdin prompt', async (t) => {
  const dir = fixtureDir(t);
  const command = executable(dir, 'fake-resume.mjs', `
import fs from 'node:fs';
const args = process.argv.slice(2);
const prompt = fs.readFileSync(0, 'utf8');
const outputPath = args[args.indexOf('-o') + 1];
fs.writeFileSync(outputPath + '.capture.json', JSON.stringify({ args, prompt }));
fs.writeSync(1, JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'resumed' } }) + '\\n');
`);
  const backend = new ExecJsonBackend({ command });
  t.after(() => backend.close());
  const outputPath = path.join(dir, 'output.txt');
  const handle = await backend.startRun({ jobId: 'job-2', cwd: dir, mode: 'workspace-write',
    threadId: 'existing-thread', prompt: '继续 --fake-flag', serviceTier: 'flex', outputPath });
  assert.equal((await handle.done).status, 'completed');
  const { args, prompt } = JSON.parse(fs.readFileSync(outputPath + '.capture.json', 'utf8'));
  assert.deepEqual(args.slice(0, 3), ['exec', 'resume', '--json']);
  assert.deepEqual(args.slice(3, 5), ['-c', 'service_tier="flex"']);
  assert.ok(args.includes('existing-thread'));
  assert.ok(!args.includes('-C'));
  assert.ok(!args.includes('-s'));
  assert.equal(prompt, '继续 --fake-flag');
});

test('cancel kills the detached process group, including a grandchild', { skip: process.platform === 'win32' }, async (t) => {
  const dir = fixtureDir(t);
  const heartbeat = path.join(dir, 'heartbeat.txt');
  const command = executable(dir, 'fake-hang.mjs', `
import fs from 'node:fs';
import { spawn } from 'node:child_process';
const args = process.argv.slice(2);
for await (const _ of process.stdin) {}
const outputPath = args[args.indexOf('-o') + 1];
const worker = 'const fs=require("fs"); process.on("SIGTERM",()=>{}); setInterval(()=>fs.appendFileSync(' + JSON.stringify(${JSON.stringify(heartbeat)}) + ', "x"), 40);';
const grandchild = spawn(process.execPath, ['-e', worker], { stdio: 'ignore' });
fs.writeFileSync(outputPath + '.pid', String(grandchild.pid));
process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'hanging-thread' }) + '\\n');
setInterval(() => {}, 1000);
`);
  const backend = new ExecJsonBackend({ command });
  let handle;
  t.after(async () => {
    if (handle?.child?.pid) {
      try { process.kill(-handle.child.pid, 'SIGKILL'); } catch { /* already gone */ }
    }
    await backend.close();
  });
  const outputPath = path.join(dir, 'output.txt');
  handle = await backend.startRun({ jobId: 'job-3', cwd: dir, mode: 'read-only', prompt: '__HANG__', outputPath });
  await new Promise((resolve, reject) => {
    const deadline = Date.now() + 3000;
    const poll = () => {
      if (fs.existsSync(heartbeat)) return resolve();
      if (Date.now() > deadline) return reject(new Error('Grandchild did not start'));
      setTimeout(poll, 25);
    };
    poll();
  });
  assert.equal(await backend.cancel(handle), true);
  assert.equal((await handle.done).status, 'interrupted');
  await new Promise((resolve) => setTimeout(resolve, 100));
  const before = fs.statSync(heartbeat).size;
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(fs.statSync(heartbeat).size, before);
});
