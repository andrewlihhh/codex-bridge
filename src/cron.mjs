import { BridgeError } from './backends/interface.mjs';

const minuteMs = 60_000;
const limits = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
const names = ['minute', 'hour', 'day of month', 'month', 'day of week'];
const invalid = message => { throw new BridgeError('INVALID_ARGUMENT', message); };

function field(source, index) {
  const [min, max] = limits[index];
  const allowed = new Set();
  for (const part of source.split(',')) {
    const match = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part);
    if (!match) invalid(`Invalid Cron ${names[index]} field`);
    const [range, stepText] = [match[1], match[2]];
    if (stepText && range !== '*' && !range.includes('-')) invalid(`Invalid Cron ${names[index]} step`);
    const step = stepText == null ? 1 : Number(stepText);
    if (!Number.isSafeInteger(step) || step <= 0) invalid(`Invalid Cron ${names[index]} step`);
    const [start, end] = range === '*' ? [min, max] : range.split('-').map(Number);
    const last = end ?? start;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(last) ||
        start < min || start > max || last < min || last > max || start > last) {
      invalid(`Cron ${names[index]} is out of range or reversed`);
    }
    for (let value = start; value <= last; value += step) {
      allowed.add(index === 4 && value === 7 ? 0 : value);
    }
  }
  return allowed;
}

function parse(expr) {
  if (typeof expr !== 'string') invalid('Expected a 5-field Cron expression');
  const trimmed = expr.trim();
  const parts = trimmed.split(/\s+/);
  if (parts.length !== 5) invalid('Expected a 5-field Cron expression');
  return { expression: trimmed, parts, fields: parts.map(field) };
}

export function validateCron(expr) {
  return parse(expr).expression;
}

export function nextCronRun(expr, fromDate = new Date()) {
  const { parts, fields } = parse(expr);
  if (!(fromDate instanceof Date) || !Number.isFinite(fromDate.getTime())) invalid('Invalid Cron start date');
  const deadline = new Date(fromDate.getTime());
  deadline.setFullYear(deadline.getFullYear() + 5);
  const [minutes, hours, days, months, weekdays] = fields;
  for (let time = Math.floor(fromDate.getTime() / minuteMs) * minuteMs + minuteMs;
       time <= deadline.getTime(); time += minuteMs) {
    const candidate = new Date(time);
    if (!months.has(candidate.getMonth() + 1)) continue;
    const dom = days.has(candidate.getDate());
    const dow = weekdays.has(candidate.getDay());
    const dayMatches = parts[2] === '*' ? dow : parts[4] === '*' ? dom : dom || dow;
    if (dayMatches && hours.has(candidate.getHours()) && minutes.has(candidate.getMinutes())) {
      return candidate.toISOString();
    }
  }
  invalid('Cron expression has no matching minute within 5 years');
}
