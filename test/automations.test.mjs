import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AutomationManager } from '../src/automations.mjs';
import { nextCronRun, validateCron } from '../src/cron.mjs';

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

const local = (year, month, day, hour = 0, minute = 0) => new Date(year, month - 1, day, hour, minute);

test('Cron validates 5 fields, lists, ranges, steps and Sunday aliases', () => {
  assert.equal(validateCron('  10-20/5,35 9 */2 1,12 0,7  '), '10-20/5,35 9 */2 1,12 0,7');
  for (const expr of [
    '', '* * * *', '* * * * * *', '60 * * * *', '* 24 * * *', '* * 0 * *',
    '* * 32 * *', '* * * 13 *', '* * * * 8', '*/0 * * * *',
    '*/-1 * * * *', '5-1 * * * *', '5-1/2 * * * *', '1,,2 * * * *',
    '1/2 * * * *', '1-2/ * * * *', 'abc * * * *', '? * * * *',
  ]) assert.throws(() => validateCron(expr), { code: 'INVALID_ARGUMENT' }, expr);
  assert.throws(() => validateCron(null), { code: 'INVALID_ARGUMENT' });
  for (const sunday of [0, 7]) {
    assert.equal(nextCronRun(`0 0 * * ${sunday}`, local(2025, 1, 4, 23, 59)), local(2025, 1, 5).toISOString());
  }
  assert.equal(nextCronRun('10-20/5,35 12 * * *', local(2025, 1, 2, 12, 10)),
    local(2025, 1, 2, 12, 15).toISOString());
  assert.equal(nextCronRun('0 0 * * 6-7', local(2025, 1, 4)), local(2025, 1, 5).toISOString());
});

test('Cron rolls over month and year, uses POSIX DOM/DOW OR, and rejects impossible dates', () => {
  assert.equal(nextCronRun('0 9 1 1 *', local(2024, 12, 31, 23, 59)),
    local(2025, 1, 1, 9).toISOString());
  assert.equal(nextCronRun('0 9 13 * 1', local(2025, 1, 3)),
    local(2025, 1, 6, 9).toISOString());
  assert.equal(nextCronRun('0 9 13 * 1', local(2025, 2, 10, 9)),
    local(2025, 2, 13, 9).toISOString());
  assert.equal(nextCronRun('0 9 * * *', local(2025, 1, 2, 9)),
    local(2025, 1, 3, 9).toISOString());
  assert.throws(() => nextCronRun('0 9 30 2 *', local(2025, 1, 1)), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => nextCronRun('* * * * *', new Date(NaN)), { code: 'INVALID_ARGUMENT' });
});

test('legacy SQLite schedules migrate in place and retain existing rows', async t => {
  const dataDir = fs.mkdtempSync(path.join(process.cwd(), '.test-auto-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const db = new DatabaseSync(path.join(dataDir, 'automations.sqlite'));
  db.exec(`CREATE TABLE automations (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, cwd TEXT NOT NULL, prompt TEXT NOT NULL,
    mode TEXT NOT NULL DEFAULT 'read-only', model TEXT, effort TEXT, service_tier TEXT,
    interval_mins INTEGER NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
    last_run_at TEXT, next_run_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  )`);
  db.prepare(`INSERT INTO automations (id, name, cwd, prompt, mode, interval_mins, enabled, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run('legacy', 'Legacy', input.cwd, input.prompt,
    'read-only', 30, 1, '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z');
  db.close();
  const schedules = new AutomationManager({ dataDir, manager: {} });
  t.after(async () => schedules.close());
  assert.ok(schedules.db.prepare('PRAGMA table_info(automations)').all().some(column => column.name === 'cron_expr'));
  assert.equal(schedules.listAutomations()[0].cronExpr, null);
  assert.equal(schedules.updateAutomation('legacy', { cron_expr: '0 9 * * *' }).cronExpr, '0 9 * * *');
});

test('creating and editing switches between interval and Cron schedules', async t => {
  let clock = local(2025, 1, 6, 8, 45).getTime();
  t.mock.method(Date, 'now', () => clock);
  const { schedules } = fixture(t);
  const interval = schedules.createAutomation(input);
  assert.equal(interval.cronExpr, null);
  const cron = schedules.updateAutomation(interval.id, { cronExpr: ' 0 9 * * 1-5 ' });
  assert.equal(cron.cronExpr, '0 9 * * 1-5');
  assert.equal(cron.intervalMins, 30);
  assert.equal(cron.nextRunAt, local(2025, 1, 6, 9).toISOString());
  assert.equal(schedules.updateAutomation(interval.id, { name: 'Renamed' }).nextRunAt, cron.nextRunAt);
  const paused = schedules.updateAutomation(interval.id, { enabled: false });
  assert.equal(paused.nextRunAt, null);
  clock = local(2025, 1, 6, 9, 10).getTime();
  assert.equal(schedules.updateAutomation(interval.id, { enabled: true }).nextRunAt,
    local(2025, 1, 7, 9).toISOString());
  const switched = schedules.updateAutomation(interval.id, { cron_expr: '', interval_mins: 15 });
  assert.equal(switched.cronExpr, null);
  assert.equal(switched.intervalMins, 15);
  assert.equal(switched.nextRunAt, local(2025, 1, 6, 9, 25).toISOString());
  assert.equal(schedules.updateAutomation(interval.id, { cronExpr: null }).cronExpr, null);
  const newCron = schedules.createAutomation({ name: 'Cron', cwd: input.cwd, prompt: input.prompt,
    cron_expr: ' 0 10 * * * ' });
  assert.equal(newCron.intervalMins, 60);
  assert.equal(newCron.cronExpr, '0 10 * * *');
  assert.equal(newCron.nextRunAt, local(2025, 1, 6, 10).toISOString());
  assert.throws(() => schedules.createAutomation({ ...input, intervalMins: null, cronExpr: '0 10 * * *' }),
    { code: 'INVALID_ARGUMENT' });
  assert.throws(() => schedules.createAutomation({ ...input, cronExpr: '0 25 * * *' }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => schedules.updateAutomation(interval.id, { cronExpr: 'bad' }), { code: 'INVALID_ARGUMENT' });
});

test('runDue advances Cron nextRunAt using the current schedule', async t => {
  let clock = local(2025, 1, 6, 8, 59).getTime();
  t.mock.method(Date, 'now', () => clock);
  const calls = [];
  const { schedules } = fixture(t, async options => {
    calls.push(options);
    return { status: 'completed', output: 'Done' };
  });
  const task = schedules.createAutomation({ ...input, cronExpr: '0 9 * * 1-5' });
  assert.equal(task.nextRunAt, local(2025, 1, 6, 9).toISOString());
  assert.deepEqual(await schedules.runDue(), []);
  clock = local(2025, 1, 6, 9).getTime();
  const [{ automation }] = await schedules.runDue();
  assert.equal(automation.nextRunAt, local(2025, 1, 7, 9).toISOString());
  assert.equal(automation.cronExpr, task.cronExpr);
  assert.equal(calls[0].approvalPolicy, 'never');
  assert.deepEqual(await schedules.runDue(), []);
});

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
