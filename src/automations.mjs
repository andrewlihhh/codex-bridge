import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { BridgeError, SANDBOX_MODES } from './backends/interface.mjs';
import { nextCronRun, validateCron } from './cron.mjs';

const statuses = ['unread', 'accepted', 'dismissed'];
const now = () => new Date(Date.now()).toISOString();
const nextRun = minutes => new Date(Date.now() + minutes * 60000).toISOString();
const nextScheduledRun = values => values.cronExpr
  ? nextCronRun(values.cronExpr, new Date(Date.now())) : nextRun(values.intervalMins);
const invalid = message => { throw new BridgeError('INVALID_ARGUMENT', message); };

function row(record) {
  if (!record) throw new BridgeError('NOT_FOUND', 'Record not found');
  return Object.fromEntries(Object.entries(record).map(([key, value]) => [
    key.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase()), key === 'enabled' ? Boolean(value) : value
  ]));
}

function fields(input, previous = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) invalid('Expected an automation object');
  const values = { mode: 'read-only', enabled: true, ...previous, ...input };
  if ('interval_mins' in input) values.intervalMins = input.interval_mins;
  if ('cron_expr' in input) values.cronExpr = input.cron_expr;
  if ('service_tier' in input) values.serviceTier = input.service_tier;
  const { name, cwd, prompt, mode, model, effort, serviceTier, enabled } = values;
  if (values.cronExpr != null && typeof values.cronExpr !== 'string') invalid('Expected a Cron expression');
  const cronExpr = values.cronExpr?.trim() ? validateCron(values.cronExpr) : null;
  const intervalMins = values.intervalMins === undefined && cronExpr ? 60 : values.intervalMins;
  for (const [key, value] of Object.entries({ name, cwd, prompt })) {
    if (typeof value !== 'string' || !value.trim()) invalid(`${key} is required`);
  }
  if (!SANDBOX_MODES.includes(mode)) invalid('Invalid sandbox mode');
  if (!Number.isSafeInteger(intervalMins) || intervalMins < 1 || !Number.isFinite(new Date(Date.now() + intervalMins * 60000).getTime())) {
    invalid('Expected a positive interval in minutes');
  }
  if (typeof enabled !== 'boolean' && enabled !== 0 && enabled !== 1) invalid('Invalid enabled flag');
  for (const value of [model, effort, serviceTier]) {
    if (value != null && typeof value !== 'string') invalid('Expected a text override');
  }
  if (serviceTier && !['default', 'priority', 'flex'].includes(serviceTier)) invalid('Invalid serviceTier');
  return {
    name: name.trim(), cwd: path.resolve(cwd.trim()), prompt, mode, model: model?.trim() || null,
    effort: effort?.trim() || null, serviceTier: serviceTier || null, intervalMins, cronExpr,
    enabled: Number(enabled)
  };
}

export class AutomationManager {
  constructor({ dataDir, manager }) {
    this.manager = manager;
    this.running = new Map();
    this.timer = null;
    fs.mkdirSync(path.resolve(dataDir), { recursive: true });
    this.db = new DatabaseSync(path.join(path.resolve(dataDir), 'automations.sqlite'));
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS automations (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, cwd TEXT NOT NULL, prompt TEXT NOT NULL,
        mode TEXT NOT NULL DEFAULT 'read-only', model TEXT, effort TEXT, service_tier TEXT,
        interval_mins INTEGER NOT NULL, cron_expr TEXT, enabled INTEGER NOT NULL DEFAULT 1,
        last_run_at TEXT, next_run_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS inbox (
        id TEXT PRIMARY KEY, automation_id TEXT, automation_name TEXT, job_id TEXT, thread_id TEXT,
        status TEXT NOT NULL DEFAULT 'unread', summary TEXT, output TEXT, error TEXT, created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS inbox_status ON inbox(status, created_at);
    `);
    const columns = this.db.prepare('PRAGMA table_info(automations)').all();
    if (!columns.some(column => column.name === 'cron_expr')) {
      this.db.exec('ALTER TABLE automations ADD COLUMN cron_expr TEXT');
    }
  }

  listAutomations() {
    return this.db.prepare('SELECT * FROM automations ORDER BY created_at DESC, rowid DESC').all().map(row);
  }

  #get(id) {
    return row(this.db.prepare('SELECT * FROM automations WHERE id = ?').get(id));
  }

  createAutomation(input) {
    const values = fields(input);
    return row(this.db.prepare(`INSERT INTO automations
      (id, name, cwd, prompt, mode, model, effort, service_tier, interval_mins, cron_expr, enabled, next_run_at, created_at, updated_at)
      VALUES ($id,$name,$cwd,$prompt,$mode,$model,$effort,$serviceTier,$intervalMins,$cronExpr,$enabled,$next,$now,$now)
      RETURNING *`).get({ ...values, id: randomUUID(), now: now(), next: values.enabled ? nextScheduledRun(values) : null }));
  }

  updateAutomation(id, patch) {
    const previous = this.#get(id);
    const values = fields(patch, previous);
    const reschedule = (!previous.enabled && values.enabled) || previous.intervalMins !== values.intervalMins ||
      previous.cronExpr !== values.cronExpr;
    const next = !values.enabled ? null : reschedule ? nextScheduledRun(values) : previous.nextRunAt;
    return row(this.db.prepare(`UPDATE automations SET name=$name, cwd=$cwd, prompt=$prompt,
      mode=$mode, model=$model, effort=$effort, service_tier=$serviceTier, interval_mins=$intervalMins,
      cron_expr=$cronExpr, enabled=$enabled, next_run_at=$next, updated_at=$now WHERE id=$id RETURNING *`)
      .get({ ...values, next, now: now(), id }));
  }

  deleteAutomation(id) {
    row(this.db.prepare('DELETE FROM automations WHERE id = ? RETURNING id').get(id));
    return { ok: true, id };
  }

  async runAutomationNow(id) {
    if (this.running.has(id)) return this.running.get(id);
    const run = this.#run(this.#get(id));
    this.running.set(id, run);
    try { return await run; }
    finally { this.running.delete(id); }
  }

  async #run(automation) {
    const { id, name, prompt, cwd, mode, model, effort, serviceTier } = automation;
    let job;
    try {
      job = await this.manager.runTask({
        prompt, cwd, mode, ...(model && { model }), ...(effort && { effort }), ...(serviceTier && { serviceTier }),
        approvalPolicy: 'never', wait: true, waitTimeoutMs: 600000
      });
    } catch (error) {
      job = { status: 'failed', error: error.message || String(error) };
    }
    const output = job.output || '';
    const error = job.error ? (job.error.message || String(job.error)) : null;
    const summary = job.timedOutWaiting ? '等待超过 10 分钟，请在任务中查看进度。'
      : (error || output || job.status || '已完成').slice(0, 240);
    const timestamp = now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const inboxItem = row(this.db.prepare(`INSERT INTO inbox
        (id, automation_id, automation_name, job_id, thread_id, summary, output, error, created_at)
        VALUES (?,?,?,?,?,?,?,?,?) RETURNING *`)
        .get(randomUUID(), id, name, job.jobId ?? null, job.threadId ?? null, summary, output, error, timestamp));
      // A user may have edited, paused or removed the schedule during the wait.
      const current = this.db.prepare('SELECT interval_mins, cron_expr, enabled FROM automations WHERE id = ?').get(id);
      const updated = current && this.db.prepare(`UPDATE automations SET last_run_at=?, next_run_at=?,
        updated_at=? WHERE id=? RETURNING *`).get(timestamp, current.enabled
        ? nextScheduledRun({ intervalMins: current.interval_mins, cronExpr: current.cron_expr }) : null, timestamp, id);
      this.db.exec('COMMIT');
      return { automation: updated ? row(updated) : null, inboxItem };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  listInbox({ status, limit = 50 } = {}) {
    if (status != null && !statuses.includes(status)) invalid('Invalid inbox status');
    if (!Number.isSafeInteger(limit) || limit <= 0) invalid('Invalid inbox limit');
    return this.db.prepare(`SELECT * FROM inbox WHERE (? IS NULL OR status = ?)
      ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(status ?? null, status ?? null, limit).map(row);
  }

  countUnread() {
    return this.db.prepare("SELECT COUNT(*) AS count FROM inbox WHERE status = 'unread'").get().count;
  }

  updateInboxItem(id, patch) {
    if (!statuses.includes(patch?.status)) invalid('Invalid inbox status');
    return row(this.db.prepare('UPDATE inbox SET status = ? WHERE id = ? RETURNING *').get(patch.status, id));
  }

  deleteInboxItem(id) {
    row(this.db.prepare('DELETE FROM inbox WHERE id = ? RETURNING id').get(id));
    return { ok: true, id };
  }

  async runDue() {
    const due = this.db.prepare('SELECT id FROM automations WHERE enabled = 1 AND next_run_at <= ?').all(now());
    return Promise.all(due.filter(({ id }) => !this.running.has(id)).map(({ id }) => this.runAutomationNow(id)));
  }

  startScheduler(intervalMs = 30000) {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.runDue().catch(error => console.error('Automation scheduler:', error.message));
    }, intervalMs);
    this.timer.unref();
  }

  stopScheduler() {
    clearInterval(this.timer);
    this.timer = null;
  }

  async close() {
    this.stopScheduler();
    if (this.running.size) await Promise.allSettled(this.running.values());
    if (this.db.isOpen) this.db.close();
  }
}
