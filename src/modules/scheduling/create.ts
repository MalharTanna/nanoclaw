import { randomUUID } from 'crypto';
import fs from 'fs';

import { CronExpressionParser } from 'cron-parser';

import { TIMEZONE } from '../../config.js';
import { inboundDbPath, resolveTaskSession, withInboundDb } from '../../session-manager.js';
import { parseZonedToUtc } from '../../timezone.js';
import { insertTaskRow, plainReminderPrompt } from './db.js';

export const MAX_DAILY_FIRES = 24;

const RECURRENCE_LIMIT_WARNING =
  'Warning: this task has not been scheduled. Frequent running tasks consume the ' +
  "user's subscription quota or unnecessarily use tokens and can cause the user's " +
  'account to be banned. Instead, use a pre-task run script that you write that can ' +
  'check some kind of external condition, usually via one or more API calls. The ' +
  'script returns a decision programmatically whether the task needs to be run now ' +
  'or not. For example, an API call to GitHub to check if there are open PRs, and ' +
  'only run when there are new open PRs.\n' +
  'Run `ncl tasks create --help` to get full directions on how to write a script and test it.\n\n' +
  'Note: if and only if you explicitly need to schedule a task more frequently and ' +
  "you've verified with the user that they understand and that this is what they " +
  'want and based on your judgment you agree that this is the right thing to do in ' +
  'this situation, you can override this with --dangerously-override-recurrence-limit';

export interface PreparedScheduledTask {
  name?: string;
  prompt: string;
  recurrence: string | null;
  script: string | null;
  processAfter: string;
  /** Plain reminder: this exact text is posted to the origin chat by the host, without waking the agent. */
  message?: string | null;
  /** A recurring task stops after this time (ISO): "today only" requests end today instead of running for weeks. */
  until?: string | null;
  /** Repeating plain reminder that stops for the day once someone in the chat replies "taken" / "done". */
  untilReply?: boolean;
}

export interface ScheduledTaskRow {
  row_id: string;
  series_id: string | null;
  status: string;
  process_after: string | null;
  recurrence: string | null;
  content: string;
  timestamp: string;
  tries: number;
  seq: number;
}

/**
 * Short, readable, filesystem/thread-safe task id. With a name → `<slug>-<4hex>`;
 * without one → `t-<6hex>`. Always matches /^[a-z0-9-]+$/ so it is safe as a
 * thread suffix, filename, and copy-pasteable CLI argument.
 */
export function makeTaskId(name: unknown): string {
  const hex = (n: number): string => randomUUID().replace(/-/g, '').slice(0, n);
  const slug =
    typeof name === 'string'
      ? name
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-+|-+$/g, '')
          .slice(0, 24)
          .replace(/-+$/g, '')
      : '';
  return slug ? `${slug}-${hex(4)}` : `t-${hex(6)}`;
}

export function parseProcessAfter(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error('--process-after is required');
  const date = parseZonedToUtc(value, TIMEZONE);
  if (Number.isNaN(date.getTime())) throw new Error(`invalid --process-after: ${value}`);
  return date.toISOString();
}

/** Longest a recurring check may run before it needs a new end date. */
export const MAX_UNTIL_DAYS = 92;

/**
 * `--until`: "today", a date (YYYY-MM-DD, meaning the end of that day), or a
 * date and time, all in the install time zone. Returns ISO, or null for
 * "none"/empty (no end).
 */
export function parseUntil(value: unknown, now: Date = new Date()): string | null {
  if (value === undefined || value === null) return null;
  const v = String(value).trim();
  if (!v || /^(none|null|never)$/i.test(v)) return null;
  let local = v;
  if (/^today$/i.test(v)) local = `${localDate(now)} 23:59:59`;
  else if (/^tomorrow$/i.test(v)) local = `${localDate(new Date(now.getTime() + 86_400_000))} 23:59:59`;
  else if (/^\d{4}-\d{2}-\d{2}$/.test(v)) local = `${v} 23:59:59`;
  const date = parseZonedToUtc(local, TIMEZONE);
  if (Number.isNaN(date.getTime()))
    throw new Error(`invalid --until: ${v} (use today, tomorrow, YYYY-MM-DD or "YYYY-MM-DD HH:MM")`);
  return date.toISOString();
}

/** YYYY-MM-DD of `d` in the install time zone. */
function localDate(d: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
}

export function validateRecurrence(value: string | null | undefined): void {
  if (!value) return;
  try {
    CronExpressionParser.parse(value, { tz: TIMEZONE });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`invalid --recurrence: ${msg}`, { cause: err });
  }
}

export function enforceRecurrenceLimit(recurrence: string | null, override: boolean, hasScript: boolean): void {
  // A gate script is the sanctioned mitigation: a skipped fire costs no agent
  // tokens, so scripted tasks may poll faster without the explicit override.
  if (!recurrence || override || hasScript) return;
  const horizon = Date.now() + 24 * 60 * 60 * 1000;
  const interval = CronExpressionParser.parse(recurrence, { tz: TIMEZONE });
  let fires = 0;
  while (fires <= MAX_DAILY_FIRES) {
    const next = interval.next();
    if (next.getTime() > horizon) break;
    fires++;
  }
  if (fires > MAX_DAILY_FIRES) throw new Error(RECURRENCE_LIMIT_WARNING);
}

/**
 * A prompt that is just the reminder text to post ("Reminder: Krina, take the
 * i-cards") rather than an instruction that needs the agent. Such tasks are
 * sent directly by the host (direct-reminders.ts) whatever flag created them.
 */
export function plainReminderText(prompt: string, script: string | null | undefined): string | null {
  if (script) return null;
  const p = prompt.trim();
  if (p.length > 600 || !/^(\p{Extended_Pictographic}\s*)?reminder\s*[:\-]/iu.test(p)) return null;
  if (/send (a |the )?(whatsapp )?message to|whatsapp-[0-9a-f]{6,}|\bncl\b|https?:\/\//i.test(p)) return null;
  return p;
}

/** Comparable form of a reminder's text: lower case, punctuation and filler words dropped. */
export function reminderKey(text: string): string {
  const filler = new Set(['the', 'a', 'an', 'my', 'to', 'please', 'pls', 'reminder', 'remind']);
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter((w) => w && !filler.has(w))
    .join(' ');
}

/** Validate task semantics and derive its first run without writing anything. */
export function prepareScheduledTask(input: {
  name?: string;
  prompt: string;
  recurrence?: string | null;
  processAfter?: string;
  script?: string | null;
  message?: string | null;
  dangerouslyOverrideRecurrenceLimit?: boolean;
  until?: unknown;
  /** Customers' recurring checks (a script) must say when they end: open-ended ones ran for weeks on stale targets. */
  requireUntilForChecks?: boolean;
  untilReply?: boolean;
}): PreparedScheduledTask {
  const message = input.message?.trim() || plainReminderText(input.prompt ?? '', input.script) || null;
  if (message && input.script)
    throw new Error('--message cannot be combined with --script (a plain reminder needs no gate)');
  if (message && message.length > 4_000) throw new Error('--message is too long (max 4000 characters)');
  const prompt = input.prompt || (message ? plainReminderPrompt(message) : '');
  if (!prompt) throw new Error('--prompt or --message is required');
  const recurrence = input.recurrence ?? null;
  const script = input.script ?? null;
  validateRecurrence(recurrence);
  enforceRecurrenceLimit(recurrence, input.dangerouslyOverrideRecurrenceLimit === true, script !== null);

  let processAfter: string;
  if (input.processAfter === undefined && recurrence) {
    const next = CronExpressionParser.parse(recurrence, { tz: TIMEZONE }).next().toISOString();
    if (!next) throw new Error(`--recurrence has no upcoming run: ${recurrence}`);
    processAfter = next;
  } else {
    processAfter = parseProcessAfter(input.processAfter);
  }

  const until = parseUntil(input.until);
  if (until && !recurrence) throw new Error('--until only applies to a repeating task (with --recurrence)');
  if (recurrence && script && !until && input.requireUntilForChecks)
    throw new Error(
      'A repeating check needs an end: add --until today (a one-day watch), --until YYYY-MM-DD, or a date and time. ' +
        `At most ${MAX_UNTIL_DAYS} days ahead; extend it later with ncl tasks update --until.`,
    );
  if (until) {
    if (until <= processAfter) throw new Error('--until is before the first run: nothing would ever run');
    if (Date.parse(until) - Math.max(Date.now(), Date.parse(processAfter)) > MAX_UNTIL_DAYS * 86_400_000)
      throw new Error(`--until is too far ahead (at most ${MAX_UNTIL_DAYS} days after the first run)`);
  }
  if (input.untilReply && !(recurrence && message))
    throw new Error('--until-reply needs a repeating reminder with fixed text (--message and --recurrence)');
  return {
    name: input.name,
    prompt,
    recurrence,
    script,
    processAfter,
    message,
    until,
    ...(input.untilReply ? { untilReply: true } : {}),
  };
}

/** Persist a prepared task through NanoClaw's single task/session representation. */
export function createScheduledTask(
  agentGroupId: string,
  task: PreparedScheduledTask,
  options?: { status?: 'pending' | 'paused'; originSessionId?: string | null; originDestination?: string | null },
): { session: { id: string; agent_group_id: string }; row: ScheduledTaskRow } {
  const id = makeTaskId(task.name);
  const { session } = resolveTaskSession(agentGroupId, id);

  if (!fs.existsSync(inboundDbPath(agentGroupId, session.id))) {
    throw new Error('task system session inbound.db not found');
  }
  const row = withInboundDb(agentGroupId, session.id, (db) => {
    insertTaskRow(db, {
      id,
      seriesId: id,
      processAfter: task.processAfter,
      recurrence: task.recurrence,
      content: JSON.stringify({
        prompt: task.prompt,
        script: task.script,
        ...(task.message ? { message: task.message } : {}),
        ...(task.until ? { until: task.until } : {}),
        ...(task.untilReply ? { untilReply: true } : {}),
        originSessionId: options?.originSessionId ?? null,
        // The chat the task was created in (its destination name): the default
        // place to deliver when the task fires.
        originDestination: options?.originDestination ?? null,
      }),
      status: options?.status ?? 'pending',
    });
    return db
      .prepare(
        `SELECT id AS row_id, series_id, status, process_after, recurrence, content, timestamp, tries, seq
           FROM messages_in WHERE id = ?`,
      )
      .get(id) as ScheduledTaskRow;
  });

  return { session: { id: session.id, agent_group_id: session.agent_group_id }, row };
}
