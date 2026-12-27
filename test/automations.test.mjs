import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { AutomationManager } from '../src/automations.mjs';

const input = { name: 'Daily', cwd: process.cwd(), prompt: 'Summarize', intervalMins: 30 };

function fixture(t, runTask) {
  const dataDir = fs.mkdtempSync(path.join(process.cwd(), '.test-auto-'));
  const schedules = new AutomationManager({ dataDir, manager: { runTask } });
  t.after(async () => {
    await schedules.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  return { schedules, dataDir };
}

test('SQLite schedules persist edits, pause and resume without starting a timer', async t => {
  const { schedules, dataDir } = fixture(t);
  assert.equal(schedules.timer, null);
  assert.ok(fs.existsSync(path.join(dataDir, 'automations.sqlite')));
  for (const patch of [{ name: '' }, { mode: 'other' }, { intervalMins: 0 }, { intervalMins: 1.5 }, { enabled: 'false' }]) {
    assert.throws(() => schedules.createAutomation({ ...input, ...patch }), { code: 'INVALID_ARGUMENT' });
  }
  const created = schedules.createAutomation(input);
  assert.equal(created.mode, 'read-only');
  assert.equal(created.enabled, true);
  assert.equal(created.lastRunAt, null);
  assert.ok(created.nextRunAt);
  const edited = schedules.updateAutomation(created.id, { interval_mins: 45, enabled: false, name: 'Edited' });
  assert.equal(edited.nextRunAt, null);
  assert.equal(edited.intervalMins, 45);
  await schedules.close();
  assert.equal(schedules.db.isOpen, false);
  const reopened = new AutomationManager({ dataDir, manager: {} });
  try {
    assert.deepEqual(reopened.listAutomations(), [edited]);
    assert.ok(reopened.updateAutomation(created.id, { enabled: true }).nextRunAt);
    reopened.deleteAutomation(created.id);
    assert.deepEqual(reopened.listAutomations(), []);
    await assert.rejects(reopened.runAutomationNow(created.id), { code: 'NOT_FOUND' });
  } finally { await reopened.close(); }
});

test('runDue only runs due, enabled tasks with approvals disabled and tracks inbox state', async t => {
  const calls = [];
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  const { schedules } = fixture(t, async options => {
    calls.push(options);
    return { status: 'completed', jobId: 'j', threadId: 't', output: 'Result' };
  });
  const { id } = schedules.createAutomation({ ...input, approvalPolicy: 'on-request' });
  schedules.createAutomation({ ...input, enabled: false });
  assert.deepEqual(await schedules.runDue(), []);
  clock += 30 * 60000;
  const [{ automation, inboxItem }] = await schedules.runDue();
  assert.equal(automation.id, id);
  assert.equal(Date.parse(automation.lastRunAt), clock);
  assert.equal(Date.parse(automation.nextRunAt), clock + 30 * 60000);
  assert.deepEqual(await schedules.runDue(), []);
  assert.deepEqual(calls, [{
    cwd: input.cwd, prompt: input.prompt, mode: 'read-only', approvalPolicy: 'never', wait: true, waitTimeoutMs: 600000
  }]);
  assert.equal(inboxItem.output, 'Result');
  assert.equal(inboxItem.jobId, 'j');
  assert.equal(inboxItem.threadId, 't');
  assert.deepEqual(schedules.listInbox({ status: 'unread' }), [inboxItem]);
  for (const status of ['accepted', 'dismissed', 'unread']) {
    assert.equal(schedules.updateInboxItem(inboxItem.id, { status }).status, status);
    assert.equal(schedules.countUnread(), Number(status === 'unread'));
  }
  assert.throws(() => schedules.updateInboxItem(inboxItem.id, { status: 'unknown' }), { code: 'INVALID_ARGUMENT' });
  schedules.deleteInboxItem(inboxItem.id);
  assert.deepEqual(schedules.listInbox(), []);
});

test('concurrent scheduler ticks coalesce, timeout notes and failures stay visible', async t => {
  const deferred = Promise.withResolvers();
  let calls = 0;
  const { schedules } = fixture(t, async () => {
    if (++calls === 1) return deferred.promise;
    throw new Error('Backend unavailable');
  });
  const { id } = schedules.createAutomation(input);
  schedules.db.prepare("UPDATE automations SET next_run_at = '2000-01-01'").run();
  const pending = schedules.runDue();
  assert.deepEqual(await schedules.runDue(), []);
  assert.equal(calls, 1);
  schedules.updateAutomation(id, { enabled: false });
  deferred.resolve({ jobId: 'long', timedOutWaiting: true });
  const [result] = await pending;
  assert.equal(result.automation.nextRunAt, null);
  assert.match(result.inboxItem.summary, /10/);
  await schedules.runAutomationNow(id);
  assert.equal(schedules.listInbox({ limit: 1 })[0].error, 'Backend unavailable');
  assert.equal(schedules.countUnread(), 2);
});

test('close drains an in-flight manual run with explicit model settings before closing SQLite', async t => {
  const deferred = Promise.withResolvers();
  const calls = [];
  const { schedules } = fixture(t, options => { calls.push(options); return deferred.promise; });
  const overrides = { model: 'custom', effort: 'high', serviceTier: 'flex' };
  const task = schedules.createAutomation({ ...input, ...overrides, enabled: false });
  const run = schedules.runAutomationNow(task.id);
  const closing = schedules.close();
  assert.equal(schedules.db.isOpen, true);
  deferred.resolve({ status: 'completed', output: 'Finished' });
  assert.equal((await run).inboxItem.output, 'Finished');
  await closing;
  assert.equal(schedules.db.isOpen, false);
  assert.deepEqual(calls, [{
    cwd: input.cwd, prompt: input.prompt, mode: 'read-only', ...overrides,
    approvalPolicy: 'never', wait: true, waitTimeoutMs: 600000
  }]);
});
