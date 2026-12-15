import fs from 'fs';

import type Database from 'better-sqlite3';

import { CronExpressionParser } from 'cron-parser';

import { GROUPS_DIR, TIMEZONE } from '../../config.js';
import { getAgentGroup } from '../../db/agent-groups.js';
import {
  findTaskSessions,
  getActiveSessions,
  getSession,
  isTaskThread,
  TASKS_SYSTEM_THREAD_ID,
} from '../../db/sessions.js';
import {
  cancelAllTasks,
  cancelTask,
  deleteTask,
  insertTaskRow,
  pauseTask,
  resumeTask,
  updateTask,
  type TaskUpdate,
} from '../../modules/scheduling/db.js';
import {
  createScheduledTask,
  enforceRecurrenceLimit,
  makeTaskId,
  MAX_DAILY_FIRES,
  parseProcessAfter,
  parseUntil,
  plainReminderText,
  prepareScheduledTask,
  reminderKey,
  type ScheduledTaskRow,
  validateRecurrence,
} from '../../modules/scheduling/create.js';
import { getDestinationByName, getDestinationByTarget } from '../../modules/agent-to-agent/db/agent-destinations.js';
import { tenantLocked } from '../../tenant-lock.js';
import { isOwnNumber } from '../../install-mode.js';
import { inboundDbPath, withInboundDb } from '../../session-manager.js';
import { registerResource } from '../crud.js';
import { appendRunLog } from '../../modules/scheduling/run-log.js';
import { formatTasksTable } from '../format-tasks.js';
import type { CallerContext } from '../frame.js';

type TaskStatus = 'pending' | 'paused';

type TaskRow = ScheduledTaskRow;

interface ScopedSession {
  id: string;
  agent_group_id: string;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function bool(value: unknown): boolean {
  return value === true || value === 'true' || value === '1';
}

function normalizeNullableString(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string') return String(value);
  const trimmed = value.trim();
  if (trimmed === '' || trimmed === 'null' || trimmed === 'none') return null;
  return value;
}

function statusFilter(args: Record<string, unknown>): TaskStatus | undefined {
  const status = str(args.status);
  if (!status) return undefined;
  if (status !== 'pending' && status !== 'paused') {
    throw new Error('--status must be pending or paused');
  }
  return status;
}

function groupArg(args: Record<string, unknown>, ctx: CallerContext): string | undefined {
  if (ctx.caller === 'agent') return ctx.agentGroupId;
  return str(args.group) ?? str(args.agent_group_id);
}

function ownSession(sessionId: string, ctx: CallerContext): ScopedSession {
  const session = getSession(sessionId);
  if (!session) throw new Error(`session not found: ${sessionId}`);
  if (ctx.caller === 'agent' && session.agent_group_id !== ctx.agentGroupId) {
    throw new Error(`session not found: ${sessionId}`);
  }
  return { id: session.id, agent_group_id: session.agent_group_id };
}

function selectedSessions(args: Record<string, unknown>, ctx: CallerContext): ScopedSession[] {
  const sessionId = str(args.session);
  if (sessionId) return [ownSession(sessionId, ctx)];

  const group = groupArg(args, ctx);
  if (group) {
    // One session per live task series — the loops below already fan out across them.
    return findTaskSessions(group).map((s) => ({ id: s.id, agent_group_id: s.agent_group_id }));
  }

  if (ctx.caller === 'agent') return [];
  return getActiveSessions().map((s) => ({ id: s.id, agent_group_id: s.agent_group_id }));
}

/**
 * The chat a task belongs to: the messaging group of the session that created
 * it, else the target of its recorded delivery destination. Null when the task
 * cannot be attributed (host-created or pre-origin rows).
 */
function taskChat(agentGroupId: string, raw: string): string | null {
  const c = parseContent(raw);
  const fromSession = c.originSessionId ? getSession(c.originSessionId)?.messaging_group_id : null;
  if (fromSession) return fromSession;
  if (c.originDestination) {
    const d = getDestinationByName(agentGroupId, c.originDestination);
    if (d?.target_type === 'channel') return d.target_id;
  }
  return null;
}

/**
 * Shared-number (Miroflow) installs: one agent group serves every chat of a
 * business, so without this a group could list, change or cancel reminders set
 * in another group or a personal chat (and see their names). A chat caller only
 * sees tasks created in its own chat; a task run sees its own chat's tasks.
 * Returns undefined when no restriction applies (host callers, personal installs).
 */
function chatScope(ctx: CallerContext): { chat: string | null } | undefined {
  if (ctx.caller !== 'agent' || !tenantLocked()) return undefined;
  if (ctx.messagingGroupId) return { chat: ctx.messagingGroupId };
  // A task run: scope to the chat its own series was created in.
  const sess = getSession(ctx.sessionId);
  if (sess?.thread_id && isTaskThread(sess.thread_id)) {
    const series = sess.thread_id.slice(`${TASKS_SYSTEM_THREAD_ID}:`.length);
    const row = withInbound({ id: sess.id, agent_group_id: sess.agent_group_id }, (db) => selectTask(db, series));
    if (row) return { chat: taskChat(sess.agent_group_id, row.content) };
  }
  return { chat: null }; // unattributable caller: sees nothing
}

function inScope(
  scope: { chat: string | null } | undefined,
  session: ScopedSession,
  row: { content: string },
): boolean {
  if (!scope) return true;
  return scope.chat !== null && taskChat(session.agent_group_id, row.content) === scope.chat;
}

/** Whether the live series `id` in this session belongs to the caller's chat. */
function seriesInScope(
  db: Database.Database,
  session: ScopedSession,
  id: string,
  scope: { chat: string | null } | undefined,
): boolean {
  if (!scope) return true;
  const row = selectTask(db, id);
  return !!row && inScope(scope, session, row);
}

function withInbound<T>(session: ScopedSession, fn: (db: Database.Database) => T): T | undefined {
  if (!fs.existsSync(inboundDbPath(session.agent_group_id, session.id))) return undefined;
  return withInboundDb(session.agent_group_id, session.id, fn);
}

function parseContent(raw: string): {
  prompt: string;
  script: string | null;
  originSessionId: string | null;
  originDestination: string | null;
  until?: string;
  until_reply?: true;
} {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      prompt: typeof parsed.prompt === 'string' ? parsed.prompt : '',
      script: typeof parsed.script === 'string' ? parsed.script : null,
      originSessionId: typeof parsed.originSessionId === 'string' ? parsed.originSessionId : null,
      originDestination: typeof parsed.originDestination === 'string' ? parsed.originDestination : null,
      ...(typeof parsed.until === 'string' ? { until: parsed.until } : {}),
      ...(parsed.untilReply === true ? { until_reply: true } : {}),
    };
  } catch {
    // LEGACY-COMPAT(v1-tasks): plain-string content from rows that predate the
    // JSON envelope. Removable once no pre-v2 session DBs remain in the wild.
    return { prompt: raw, script: null, originSessionId: null, originDestination: null };
  }
}

function toOutput(session: ScopedSession, row: TaskRow) {
  const content = parseContent(row.content);
  return {
    agent_group_id: session.agent_group_id,
    session_id: session.id,
    series_id: row.series_id ?? row.row_id,
    row_id: row.row_id,
    status: row.status,
    process_after: row.process_after,
    recurrence: row.recurrence,
    prompt: content.prompt.length > 120 ? content.prompt.slice(0, 117) + '...' : content.prompt,
    has_script: content.script ? 1 : 0,
    ...(content.until ? { until: content.until } : {}),
    ...(content.until_reply ? { until_reply: true } : {}),
    origin_session_id: content.originSessionId, // which session created the task (null for CLI-created)
    origin_destination: content.originDestination, // chat the task delivers to by default
    created_at: row.timestamp,
    tries: row.tries,
  };
}

function selectLiveTasks(db: Database.Database, status?: TaskStatus): TaskRow[] {
  const statusSql = status ? 'status = ?' : "status IN ('pending', 'paused')";
  return db
    .prepare(
      `SELECT id AS row_id, series_id, status, process_after, recurrence, content, timestamp, tries, MAX(seq) AS seq
         FROM messages_in
        WHERE kind = 'task'
          AND ${statusSql}
        GROUP BY series_id
        ORDER BY datetime(process_after) ASC, seq ASC`,
    )
    .all(...(status ? [status] : [])) as TaskRow[];
}

function selectTask(db: Database.Database, id: string): TaskRow | undefined {
  return db
    .prepare(
      `SELECT id AS row_id, series_id, status, process_after, recurrence, content, timestamp, tries, seq
         FROM messages_in
        WHERE kind = 'task'
          AND (id = ? OR series_id = ?)
        ORDER BY CASE WHEN status IN ('pending', 'paused') THEN 0 ELSE 1 END, seq DESC
        LIMIT 1`,
    )
    .get(id, id) as TaskRow | undefined;
}

function taskId(args: Record<string, unknown>): string {
  const id = str(args.id);
  if (!id) throw new Error('task series id is required');
  return id;
}

function createTask(args: Record<string, unknown>, ctx: CallerContext) {
  const group = groupArg(args, ctx);
  if (!group) throw new Error('--group is required');
  const prompt = str(args.prompt) ?? '';
  const message = str(args.message);
  if (!prompt && !message) throw new Error('--prompt or --message is required');
  const recurrence = normalizeNullableString(args.recurrence) ?? null;
  const script = normalizeNullableString(args.script) ?? null;
  const prepared = prepareScheduledTask({
    name: str(args.name),
    prompt,
    message,
    recurrence,
    processAfter: str(args.process_after),
    script,
    // Shared bot number: no override for tasks that wake the agent; plain
    // reminders (posted as written, no AI cost) skip the per-task limit and
    // are held to the per-chat daily cap instead (enforceDailyChatLimit).
    dangerouslyOverrideRecurrenceLimit: tenantLocked()
      ? Boolean(message) || plainReminderText(prompt, script) !== null
      : bool(args.dangerously_override_recurrence_limit),
    until: args.until,
    requireUntilForChecks: tenantLocked(),
    untilReply: bool(args.until_reply),
  });
  const originSessionId = ctx.caller === 'agent' ? ctx.sessionId : null;
  const originDestination = originDestinationOf(group, originSessionId);
  // A watch with a check script messages only when its condition is met, so
  // its checks don't count toward the chat's daily reminder messages.
  // The per-chat cap protects the one shared number; a business's own number has its own daily send limit (wa-limits).
  if (tenantLocked() && !isOwnNumber() && originDestination && !script)
    enforceDailyChatLimit(group, originDestination, prepared);
  // The same reminder asked for twice (a repeated or quoted request) is not created twice.
  if (originDestination) {
    const dup = findDuplicateTask(group, originDestination, prepared);
    if (dup)
      return {
        ...toOutput(dup.session, dup.row),
        duplicate: true,
        note: 'An identical reminder already exists in this chat; nothing new was created.',
      };
  }
  const { session, row } = createScheduledTask(group, prepared, { originSessionId, originDestination });
  return toOutput(session, row);
}

/** Shared bot number: reminder messages a chat may get on one day (repeating ones counted per fire). */
export const DAILY_REMINDERS_PER_CHAT = 150;

/** Calendar day (install time zone) of a timestamp, as YYYY-MM-DD. */
function dayOf(ms: number): string {
  return new Date(ms).toLocaleDateString('en-CA', { timeZone: TIMEZONE });
}

/**
 * How many times a task fires on `day` (YYYY-MM-DD, install time zone): its
 * cron fires that day for a repeating task, else 1 if its time falls on it.
 * Exported for unit testing.
 */
export function firesOnDay(task: { processAfter: string | null; recurrence: string | null }, day: string): number {
  if (!task.processAfter) return 0;
  const first = new Date(task.processAfter).getTime();
  if (!task.recurrence) return dayOf(first) === day ? 1 : 0;
  // Scan a little past the day either side; count fires whose local day matches.
  const from = new Date(new Date(`${day}T00:00:00Z`).getTime() - 15 * 3_600_000);
  const until = new Date(from.getTime() + 54 * 3_600_000);
  const it = CronExpressionParser.parse(task.recurrence, {
    tz: TIMEZONE,
    currentDate: new Date(Math.max(from.getTime(), first - 1)),
  });
  let n = 0;
  for (let i = 0; i < 200; i++) {
    const next = it.next().getTime();
    if (next > until.getTime()) break;
    if (next >= first && dayOf(next) === day) n++;
  }
  return n;
}

function enforceDailyChatLimit(
  group: string,
  destination: string,
  task: { recurrence: string | null; processAfter: string },
): void {
  const day = dayOf(new Date(task.processAfter).getTime());
  const adding = firesOnDay(task, day);
  if (adding === 0) return;
  let existing = 0;
  for (const s of findTaskSessions(group)) {
    const session = { id: s.id, agent_group_id: s.agent_group_id };
    existing +=
      withInbound(session, (db) =>
        selectLiveTasks(db).reduce((sum, row) => {
          try {
            const c = JSON.parse(row.content) as { originDestination?: string; script?: string | null };
            if (c.originDestination !== destination || c.script) return sum; // watches don't count
          } catch {
            return sum;
          }
          return sum + firesOnDay({ processAfter: row.process_after, recurrence: row.recurrence ?? null }, day);
        }, 0),
      ) ?? 0;
  }
  if (existing + adding > DAILY_REMINDERS_PER_CHAT) {
    throw new Error(
      `This chat already has ${existing} reminder message${existing === 1 ? '' : 's'} on ${day}. ` +
        `On the Miroflow number a chat can get at most ${DAILY_REMINDERS_PER_CHAT} a day, so combine reminders into fewer messages or choose another day.`,
    );
  }
}

/** A live task in the same chat with the same time, schedule and (normalised) text. */
function findDuplicateTask(
  group: string,
  destination: string,
  task: { prompt: string; message?: string | null; recurrence: string | null; processAfter: string },
): { session: ScopedSession; row: TaskRow } | null {
  const key = reminderKey(task.message ?? task.prompt);
  if (!key) return null;
  const at = new Date(task.processAfter).getTime();
  for (const s of findTaskSessions(group)) {
    const session = { id: s.id, agent_group_id: s.agent_group_id };
    const hit = withInbound(session, (db) =>
      selectLiveTasks(db).find((row) => {
        let c: { prompt?: string; message?: string; originDestination?: string };
        try {
          c = JSON.parse(row.content);
        } catch {
          return false;
        }
        return (
          c.originDestination === destination &&
          (row.recurrence ?? null) === (task.recurrence ?? null) &&
          Math.abs(new Date(row.process_after ?? 0).getTime() - at) < 60_000 &&
          reminderKey(c.message ?? c.prompt ?? '') === key
        );
      }),
    );
    if (hit) return { session, row: hit };
  }
  return null;
}

/**
 * The destination name of the chat a task was created from, so the task can
 * deliver back there by default. Without it a business with several chats
 * left the firing session guessing (reminders landed in the wrong group).
 */
function originDestinationOf(agentGroupId: string, sessionId: string | null | undefined): string | null {
  if (!sessionId) return null;
  const mg = getSession(sessionId)?.messaging_group_id;
  if (!mg) return null;
  return getDestinationByTarget(agentGroupId, 'channel', mg)?.local_name ?? null;
}

/**
 * Append one host-timestamped line to a task's run log
 * (`<GROUPS_DIR>/<folder>/tasks/<series>.md`). This is NOT a delivery — it writes
 * nothing to messages_out; it just records what happened so the agent (and human)
 * can see when and why each run happened. Inside a task run the series is derived from
 * the caller's own task session, so the agent supplies only --msg.
 */
function appendTaskLog(
  args: Record<string, unknown>,
  ctx: CallerContext,
): { series: string; timestamp: string; path: string; ok: true } {
  const msg = str(args.msg);
  if (!msg) throw new Error('--msg is required');

  let series = str(args.id);
  let group = groupArg(args, ctx);
  if (!series && ctx.caller === 'agent' && ctx.sessionId) {
    const sess = getSession(ctx.sessionId);
    if (sess && sess.thread_id && isTaskThread(sess.thread_id)) {
      series = sess.thread_id.slice(`${TASKS_SYSTEM_THREAD_ID}:`.length);
      group ??= sess.agent_group_id;
    }
  }
  if (!series) throw new Error('--id is required (no task session to derive it from)');
  if (!group) throw new Error('could not resolve the agent group');

  // Group scope is enforced by groupArg (a cli_scope=group caller can only
  // ever resolve its own folder), so a foreign id at worst writes a stray log
  // under the caller's OWN folder — no leak. appendRunLog guards the charset.
  return { ...appendRunLog(group, series, msg), ok: true };
}

/**
 * Run history for one task series, aggregated over its occurrence rows: number
 * of successful fires, the last fire time, and failed fires (a row reaches
 * `failed` after MAX_TRIES on a stuck claim). Cancelled occurrences are
 * `cancelled`, not `completed`, so they never inflate the run count.
 */
function seriesStats(
  db: Database.Database,
  seriesKey: string,
): { runs: number; last_run: string | null; failed_runs: number } {
  return db
    .prepare(
      `SELECT
         COUNT(*) FILTER (WHERE status = 'completed') AS runs,
         MAX(process_after) FILTER (WHERE status = 'completed') AS last_run,
         COUNT(*) FILTER (WHERE status = 'failed') AS failed_runs
       FROM messages_in
      WHERE kind = 'task' AND (id = ? OR series_id = ?)`,
    )
    .get(seriesKey, seriesKey) as { runs: number; last_run: string | null; failed_runs: number };
}

/** Last ~10 lines of a series' run log (`tasks/<series>.md`), newest last. */
function tailRunLog(agentGroupId: string, seriesKey: string, lines = 10): string[] {
  const ag = getAgentGroup(agentGroupId);
  if (!ag) return [];
  const file = `${GROUPS_DIR}/${ag.folder}/tasks/${seriesKey}.md`;
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').trimEnd().split('\n').filter(Boolean).slice(-lines);
}

/**
 * A task series is CronJob-like: the live (pending/paused) row is the next run,
 * and the `completed` rows are its run history. Enrich each listed series with
 * that history — run count, failures, last fire, next fire, schedule, and a
 * pointer to the agent's own run log — so `tasks list` reads as a compact
 * run-history table.
 */
function enrichListRow(db: Database.Database, base: ReturnType<typeof toOutput>) {
  const seriesKey = base.series_id;
  const stats = seriesStats(db, seriesKey);
  return {
    ...base,
    schedule: base.recurrence ?? 'once',
    runs: stats.runs,
    failed_runs: stats.failed_runs,
    last_run: stats.last_run,
    next_run: base.process_after,
    log: `tasks/${seriesKey}.md`,
  };
}

function listTasks(args: Record<string, unknown>, ctx: CallerContext) {
  const status = statusFilter(args);
  const scope = chatScope(ctx);
  const rows = [];
  for (const session of selectedSessions(args, ctx)) {
    const sessionRows = withInbound(session, (db) =>
      selectLiveTasks(db, status)
        .filter((row) => inScope(scope, session, row))
        .map((row) => enrichListRow(db, toOutput(session, row))),
    );
    if (sessionRows) rows.push(...sessionRows);
  }
  return rows;
}

function getTask(args: Record<string, unknown>, ctx: CallerContext) {
  const id = taskId(args);
  const scope = chatScope(ctx);
  for (const session of selectedSessions(args, ctx)) {
    const found = withInbound(session, (db) => {
      const row = selectTask(db, id);
      if (!row || !inScope(scope, session, row)) return undefined;
      const seriesKey = row.series_id ?? row.row_id;
      const stats = seriesStats(db, seriesKey);
      const content = parseContent(row.content);
      return {
        ...toOutput(session, row),
        prompt: content.prompt,
        script: content.script,
        origin_session_id: content.originSessionId,
        completed_runs: stats.runs,
        failed_runs: stats.failed_runs,
        recent_log: tailRunLog(session.agent_group_id, seriesKey),
      };
    });
    if (found) return found;
  }
  throw new Error(`task not found: ${id}`);
}

function mutateTask(
  args: Record<string, unknown>,
  ctx: CallerContext,
  fn: (db: Database.Database, id: string) => number,
) {
  const id = taskId(args);
  const scope = chatScope(ctx);
  let touched = 0;
  for (const session of selectedSessions(args, ctx)) {
    touched += withInbound(session, (db) => (seriesInScope(db, session, id, scope) ? fn(db, id) : 0)) ?? 0;
  }
  if (touched === 0) throw new Error(`no live task matched: ${id}`);
  return { series_id: id, touched };
}

function updateTaskCommand(args: Record<string, unknown>, ctx: CallerContext) {
  const id = taskId(args);
  const scope = chatScope(ctx);
  const update: TaskUpdate = {};
  if (typeof args.prompt === 'string') update.prompt = args.prompt;
  if (typeof args.message === 'string') {
    const message = args.message.trim();
    if (!message) throw new Error('--message cannot be empty');
    if (message.length > 4_000) throw new Error('--message is too long (max 4000 characters)');
    update.message = message;
  }
  if (args.process_after !== undefined) update.processAfter = parseProcessAfter(args.process_after);
  const recurrence = normalizeNullableString(args.recurrence);
  const script = normalizeNullableString(args.script);
  if (recurrence !== undefined) {
    validateRecurrence(recurrence);
    // Effective script AFTER this update: the new value when provided
    // (including an explicit clear), else whatever the task already has.
    let scriptAfter: string | null = script !== undefined ? script : null;
    if (script === undefined) {
      for (const session of selectedSessions(args, ctx)) {
        const row = withInbound(session, (db) => selectTask(db, id));
        if (row && inScope(scope, session, row)) {
          scriptAfter = parseContent(row.content).script;
          break;
        }
      }
    }
    enforceRecurrenceLimit(
      recurrence,
      !tenantLocked() && bool(args.dangerously_override_recurrence_limit),
      scriptAfter != null,
    );
    update.recurrence = recurrence;
  }
  if (script !== undefined) update.script = script;
  if (args.until !== undefined) update.until = parseUntil(args.until);
  const fields = Object.keys(update);
  if (fields.length === 0) throw new Error('nothing to update');

  let touched = 0;
  let after: { text: string | null; next_run: string | null; schedule: string } | null = null;
  for (const session of selectedSessions(args, ctx)) {
    touched +=
      withInbound(session, (db) => {
        if (!seriesInScope(db, session, id, scope)) return 0;
        const n = updateTask(db, id, update);
        // Read it back: what will actually go out next, so a confirmation is never a guess.
        const row = n > 0 ? selectTask(db, id) : undefined;
        if (row) {
          const c = parseContent(row.content) as { message?: unknown; prompt?: unknown };
          after = {
            text: typeof c.message === 'string' ? c.message : typeof c.prompt === 'string' ? c.prompt : null,
            next_run: row.process_after ?? null,
            schedule: row.recurrence ?? 'once',
          };
        }
        return n;
      }) ?? 0;
  }
  if (touched === 0) throw new Error(`no live task matched: ${id}`);
  return {
    series_id: id,
    touched,
    fields,
    ...(after
      ? {
          now: after,
          note: 'This is what the next run will send. Confirm to the person from this, not from what you asked for.',
        }
      : {}),
  };
}

function cancelTaskCommand(args: Record<string, unknown>, ctx: CallerContext) {
  if (!bool(args.all)) {
    return mutateTask(args, ctx, cancelTask);
  }

  const scope = chatScope(ctx);
  let touched = 0;
  for (const session of selectedSessions(args, ctx)) {
    touched +=
      withInbound(session, (db) => {
        if (!scope) return cancelAllTasks(db);
        // Only this chat's series: cancel them one by one.
        return selectLiveTasks(db)
          .filter((row) => inScope(scope, session, row))
          .reduce((n, row) => n + cancelTask(db, row.series_id ?? row.row_id), 0);
      }) ?? 0;
  }
  return { cancelled: touched };
}

/**
 * `ncl tasks run <id>` — fire a task on demand without disturbing its schedule.
 * Inserts a fresh pending occurrence (same series, content, no recurrence) due
 * now, which the next sweep delivers through the normal fire path. Unlike
 * `update --process-after now`, it neither consumes a one-shot nor force-advances
 * a recurring series' armed occurrence, so it is safe for testing a task.
 */
function runTaskCommand(args: Record<string, unknown>, ctx: CallerContext) {
  const id = taskId(args);
  const scope = chatScope(ctx);
  for (const session of selectedSessions(args, ctx)) {
    const fired = withInbound(session, (db) => {
      const row = selectTask(db, id);
      if (!row || !inScope(scope, session, row)) return undefined;
      const seriesKey = row.series_id ?? row.row_id;
      const rowId = makeTaskId(`${seriesKey}-run`);
      // recurrence=NULL is load-bearing: a run-now row must not be re-armed by
      // handleRecurrence into a phantom series.
      insertTaskRow(db, {
        id: rowId,
        seriesId: seriesKey,
        processAfter: new Date().toISOString(),
        recurrence: null,
        content: row.content,
      });
      return { series_id: seriesKey, row_id: rowId, status: 'pending' };
    });
    if (fired) return fired;
  }
  throw new Error(`task not found: ${id}`);
}

registerResource({
  name: 'task',
  plural: 'tasks',
  table: 'messages_in',
  description:
    'Scheduled task — prompt plus run time. Tasks run from the agent group system session and the agent chooses delivery destination at fire time.',
  idColumn: 'series_id',
  scopeField: 'agent_group_id',
  columns: [
    { name: 'series_id', type: 'string', description: 'Stable task handle.', generated: true },
    { name: 'agent_group_id', type: 'string', description: 'Agent group that owns the task.' },
    { name: 'session_id', type: 'string', description: 'System session that runs the task.' },
    { name: 'status', type: 'string', description: 'Live state.', enum: ['pending', 'paused'] },
    {
      name: 'process_after',
      type: 'string',
      // Not flagged required: with --recurrence the first run is derived from the
      // cron grid (firstRunIso). Required only for one-shots, enforced in the
      // create handler — so the generic col.required validator must stay off here.
      description:
        'Next run time (ISO 8601 or naive local). Required for one-shots; with --recurrence the first run is derived from the cron grid.',
      updatable: true,
    },
    { name: 'recurrence', type: 'string', description: 'Optional cron expression.', updatable: true },
    { name: 'prompt', type: 'string', description: 'Task prompt.', required: true, updatable: true },
    { name: 'script', type: 'string', description: 'Optional pre-task bash script.', updatable: true },
  ],
  operations: {},
  customOperations: {
    list: {
      access: 'open',
      description: 'List live tasks with per-series run history (schedule, runs, failures, next fire).',
      args: [
        { name: 'status', type: 'string', description: 'Filter by live state.', enum: ['pending', 'paused'] },
        {
          name: 'group',
          type: 'string',
          description: 'Agent group id (host callers; auto-filled to your own group inside a container).',
        },
        { name: 'session', type: 'string', description: 'Limit to one task session id.' },
        {
          name: 'all',
          type: 'boolean',
          description: 'List across all groups (host default when no --group; accepted for explicitness).',
        },
      ],
      handler: async (args, ctx) => listTasks(args, ctx),
      // Server-rendered run-history table (frame `human` field) — the container
      // agent gets the same legible view as the host CLI without a Bun-side
      // formatter copy.
      formatHuman: (rows) => formatTasksTable(rows as Parameters<typeof formatTasksTable>[0]),
    },
    get: {
      access: 'open',
      description: 'Get a task by series id.',
      args: [
        { name: 'id', type: 'string', description: 'Task series id.', required: true },
        {
          name: 'group',
          type: 'string',
          description: 'Agent group id (host callers; auto-filled to your own group inside a container).',
        },
        { name: 'session', type: 'string', description: 'Limit to one task session id.' },
      ],
      handler: async (args, ctx) => getTask(args, ctx),
    },
    create: {
      access: 'open',
      description:
        `Create a scheduled task (recurring or one-shot) in the agent group system session.\n\n` +
        `Requires --prompt (or --message) plus EITHER --recurrence (recurring; first run derived from the cron grid) OR --process-after (one-shot, ISO 8601 or naive local). Always pass --name for a readable id.\n\n` +
        `PLAIN REMINDERS: use --message "<exact text>" instead of --prompt. The host posts it to this chat at the time without waking you (no tokens, much cheaper). Use --prompt only when the run needs thinking (checking a website, summarising, deciding).\n\n` +
        `--script contract (pre-task gate, runs BEFORE the agent wakes):\n` +
        `  bash, 30s timeout, 1MB output cap. Its LAST stdout line must be JSON:\n` +
        `    {"wakeAgent": <bool>, "data": {...}}\n` +
        `  wakeAgent=false marks the run handled without waking the agent (zero tokens);\n` +
        `  wakeAgent=true wakes the agent with data attached to the prompt.\n` +
        `  DO: print the JSON as the very last line, exit 0, keep data small (a summary, not a dump).\n` +
        `  DON'T: print anything after the JSON, prompt for input, or rely on state from previous runs.\n` +
        `  Always test with bash -c '<script>' before scheduling.\n` +
        `  Persist state between fires under the group workspace (e.g. a last-seen id file).\n` +
        `  Use good judgement on whether to share with the user the script (only if they are technical), a description of the script condition, or whether there's no need.\n\n` +
        `Frequency limit: recurrences more frequent than ${MAX_DAILY_FIRES} fires/day are refused unless the task\n` +
        `carries a --script gate (the script decides whether each fire needs you — a gated fire that\n` +
        `finds nothing costs zero tokens) or you pass --dangerously-override-recurrence-limit after\n` +
        `the user explicitly confirmed they want an ungated frequent task.\n\n` +
        `Failure backoff: a script that ERRORS repeatedly backs the series off (2,4,8,…60 min between fires; each errored fire counts as a failed run); after 8 consecutive failures the series is auto-paused with a note in its run log — fix the script, then \`ncl tasks resume <id>\`. A deliberate wakeAgent=false is a normal run and never backs off. \`ncl tasks get <id>\` shows failed_runs and the run log.`,
      args: [
        {
          name: 'name',
          type: 'string',
          description: 'Short descriptive name → readable task id (<slug>-<hex>). Without it, ids are t-<hex>.',
        },
        { name: 'prompt', type: 'string', description: 'Task prompt the agent wakes to (omit when using --message).' },
        {
          name: 'message',
          type: 'string',
          description:
            'Plain reminder: the exact text to post in this chat at the time, sent by the host WITHOUT waking you (no tokens). Use this for any reminder that is just a message; use --prompt only when the run needs thinking (checking a website, summarising, deciding).',
        },
        {
          name: 'recurrence',
          type: 'string',
          description:
            'Cron expression (instance TZ). First run derives from the cron grid when --process-after is omitted.',
        },
        {
          name: 'dangerously_override_recurrence_limit',
          type: 'boolean',
          description: `Schedule more than ${MAX_DAILY_FIRES} fires/day anyway. Only after the user explicitly confirmed they understand the quota/token cost and you agree it is right.`,
        },
        {
          name: 'process_after',
          type: 'string',
          description: 'First/next run time (ISO 8601 or naive local). Required for one-shots.',
        },
        {
          name: 'until_reply',
          type: 'boolean',
          description:
            'Repeating reminder that stops for the rest of the day once someone in the chat replies "taken", "done", "ok", "હા"... after that day\'s first reminder; it starts again the next day. Use for "keep reminding until she says taken".',
        },
        {
          name: 'until',
          type: 'string',
          description:
            'When a repeating task ends: today, tomorrow, YYYY-MM-DD (end of that day) or "YYYY-MM-DD HH:MM". A one-day request ("today till 9 PM", "for today\'s board") must end today. Required for repeating checks (--script).',
        },
        {
          name: 'script',
          type: 'string',
          description: 'Pre-task gate script (bash) — see the --script contract above.',
        },
        {
          name: 'group',
          type: 'string',
          description: 'Agent group id (host callers; auto-filled to your own group inside a container).',
        },
      ],
      examples: [
        `# Recurring — --recurrence alone is enough; the first run comes off the cron grid:\nncl tasks create --name "sales briefing" --prompt "Send the weekday sales briefing" --recurrence "0 9 * * 1-5"`,
        `# One-shot — --process-after required (UTC, offset, or naive-local in the instance TZ):\nncl tasks create --name "ping" --prompt "Remind me to call Dana" --process-after "tomorrow 18:00"`,
        `# Monitor — script gates the run; the agent wakes only when something matters:\nncl tasks create --name "alert watch" --recurrence "*/15 * * * *" \\\n  --prompt "Investigate the alerts in the script data and notify me if serious" \\\n  --script 'c=$(curl -sf https://example.com/api/alerts | jq length) || exit 0\necho "{\\"wakeAgent\\": $([ "$c" -gt 0 ] && echo true || echo false), \\"data\\": {\\"alerts\\": $c}}"'`,
      ],
      handler: async (args, ctx) => createTask(args, ctx),
    },
    'append-log': {
      access: 'open',
      description:
        'Append a one-line note to a task run log (tasks/<id>.md).\n\nOptional: every task run auto-logs its final text, so use this only for additive mid-run notes. The host stamps the local timestamp; you supply --msg. This is a LOG ENTRY, not a message — it sends nothing to anyone. Inside a task run --id is auto-derived from your session.',
      examples: [
        `# Inside a task run (--id auto-derived) — optional progress note:\nncl tasks append-log --msg "one feed returned 403; continuing with the remaining feeds"`,
      ],
      args: [
        {
          name: 'msg',
          type: 'string',
          description:
            'Your work-log entry: what you did and why it mattered (like a human work log). The host prepends the local timestamp; this is logged, never sent to the user.',
          required: true,
        },
        {
          name: 'id',
          type: 'string',
          description: 'Task series id. Auto-derived when called from inside a task run; required otherwise.',
        },
        {
          name: 'group',
          type: 'string',
          description: 'Agent group id (host callers; auto-filled to your own group inside a container).',
        },
      ],
      handler: async (args, ctx) => appendTaskLog(args, ctx),
    },
    update: {
      access: 'open',
      description: 'Update a live task by series id.',
      args: [
        { name: 'id', type: 'string', description: 'Task series id.', required: true },
        { name: 'prompt', type: 'string', description: 'Replace the task prompt.' },
        {
          name: 'message',
          type: 'string',
          description: 'Replace the text of a plain reminder (one made with --message), e.g. to add a tag.',
        },
        { name: 'process_after', type: 'string', description: 'New next-run time (ISO 8601 or naive local).' },
        { name: 'recurrence', type: 'string', description: 'New cron expression; "null"/"none" clears it (one-shot).' },
        {
          name: 'dangerously_override_recurrence_limit',
          type: 'boolean',
          description: `Schedule more than ${MAX_DAILY_FIRES} fires/day anyway. Only after the user explicitly confirmed they understand the quota/token cost and you agree it is right.`,
        },
        { name: 'script', type: 'string', description: 'New pre-task script; "null"/"none" removes it.' },
        {
          name: 'until',
          type: 'string',
          description: 'New end for a repeating task (today, YYYY-MM-DD, ...); "none" removes it.',
        },
        {
          name: 'group',
          type: 'string',
          description: 'Agent group id (host callers; auto-filled to your own group inside a container).',
        },
        { name: 'session', type: 'string', description: 'Limit to one task session id.' },
      ],
      handler: async (args, ctx) => updateTaskCommand(args, ctx),
    },
    cancel: {
      access: 'open',
      description: 'Cancel a live task by series id, or use --all as a kill switch.',
      args: [
        { name: 'id', type: 'string', description: 'Task series id (omit with --all).' },
        { name: 'all', type: 'boolean', description: 'Cancel every live task in scope — kill switch.' },
        {
          name: 'group',
          type: 'string',
          description: 'Agent group id (host callers; auto-filled to your own group inside a container).',
        },
        { name: 'session', type: 'string', description: 'Limit to one task session id.' },
      ],
      handler: async (args, ctx) => cancelTaskCommand(args, ctx),
    },
    run: {
      access: 'open',
      description:
        'Fire a task now without changing its schedule (queues an extra run due immediately). Safe for testing — unlike update --process-after now, it neither consumes a one-shot nor advances a recurring series.',
      args: [
        { name: 'id', type: 'string', description: 'Task series id.', required: true },
        {
          name: 'group',
          type: 'string',
          description: 'Agent group id (host callers; auto-filled to your own group inside a container).',
        },
        { name: 'session', type: 'string', description: 'Limit to one task session id.' },
      ],
      handler: async (args, ctx) => runTaskCommand(args, ctx),
    },
    pause: {
      access: 'open',
      description: 'Pause a pending task by series id.',
      args: [
        { name: 'id', type: 'string', description: 'Task series id.', required: true },
        {
          name: 'group',
          type: 'string',
          description: 'Agent group id (host callers; auto-filled to your own group inside a container).',
        },
        { name: 'session', type: 'string', description: 'Limit to one task session id.' },
      ],
      handler: async (args, ctx) => mutateTask(args, ctx, pauseTask),
    },
    resume: {
      access: 'open',
      description: 'Resume a paused task by series id.',
      args: [
        { name: 'id', type: 'string', description: 'Task series id.', required: true },
        {
          name: 'group',
          type: 'string',
          description: 'Agent group id (host callers; auto-filled to your own group inside a container).',
        },
        { name: 'session', type: 'string', description: 'Limit to one task session id.' },
      ],
      handler: async (args, ctx) => mutateTask(args, ctx, resumeTask),
    },
    delete: {
      access: 'open',
      description: 'Hard-delete a task series and its history.',
      args: [
        { name: 'id', type: 'string', description: 'Task series id.', required: true },
        {
          name: 'group',
          type: 'string',
          description: 'Agent group id (host callers; auto-filled to your own group inside a container).',
        },
        { name: 'session', type: 'string', description: 'Limit to one task session id.' },
      ],
      handler: async (args, ctx) => mutateTask(args, ctx, deleteTask),
    },
  },
});
