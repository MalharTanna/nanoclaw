/**
 * Task DB helpers used by the scheduling module.
 *
 * Tasks are `messages_in` rows with `kind='task'`. This module doesn't own
 * its own table — it piggybacks on the core schema. That's why there's no
 * `module-scheduling-*.ts` migration file.
 *
 * cancel/pause/resume match any live row in the series, not just the exact id.
 * Recurring tasks get a new row per occurrence (see handleRecurrence), all
 * sharing series_id. Matching by id alone would only hit the completed row
 * the agent remembers, missing the live next occurrence.
 */
import type Database from 'better-sqlite3';
import { CronExpressionParser } from 'cron-parser';

import { TIMEZONE } from '../../config.js';
import { nextEvenSeq } from '../../db/session-db.js';
import { plainReminderText } from './create.js';

/**
 * Insert one pending task occurrence. `seriesId` is the series join key — equal
 * to `id` for a brand-new series, or the existing series for a recurrence clone
 * or an on-demand run. Tasks never set platform/channel/thread (they fire into
 * an isolated system session), so those columns are always NULL.
 */
export function insertTaskRow(
  db: Database.Database,
  row: {
    id: string;
    seriesId: string;
    processAfter: string | null;
    recurrence: string | null;
    content: string;
    status?: 'pending' | 'paused';
  },
): void {
  db.prepare(
    `INSERT INTO messages_in (id, seq, timestamp, status, tries, process_after, recurrence, kind, platform_id, channel_type, thread_id, content, series_id)
     VALUES (@id, @seq, @timestamp, @status, 0, @processAfter, @recurrence, 'task', NULL, NULL, NULL, @content, @seriesId)`,
  ).run({
    status: 'pending',
    ...row,
    timestamp: new Date().toISOString(),
    seq: nextEvenSeq(db),
  });
}

// Cancel marks the live row 'cancelled' (not 'completed') so a never-fired
// occurrence is distinguishable from a real run and never inflates run history;
// recurrence is cleared so the series isn't re-armed by handleRecurrence.
export function cancelTask(db: Database.Database, taskId: string): number {
  return db
    .prepare(
      "UPDATE messages_in SET status = 'cancelled', recurrence = NULL WHERE (id = ? OR series_id = ?) AND kind = 'task' AND status IN ('pending', 'paused')",
    )
    .run(taskId, taskId).changes;
}

export function cancelAllTasks(db: Database.Database): number {
  return db
    .prepare(
      "UPDATE messages_in SET status = 'cancelled', recurrence = NULL WHERE kind = 'task' AND status IN ('pending', 'paused')",
    )
    .run().changes;
}

export function pauseTask(db: Database.Database, taskId: string): number {
  return db
    .prepare(
      "UPDATE messages_in SET status = 'paused' WHERE (id = ? OR series_id = ?) AND kind = 'task' AND status = 'pending'",
    )
    .run(taskId, taskId).changes;
}

export function resumeTask(db: Database.Database, taskId: string): number {
  return db
    .prepare(
      "UPDATE messages_in SET status = 'pending' WHERE (id = ? OR series_id = ?) AND kind = 'task' AND status = 'paused'",
    )
    .run(taskId, taskId).changes;
}

export function deleteTask(db: Database.Database, taskId: string): number {
  return db.prepare("DELETE FROM messages_in WHERE (id = ? OR series_id = ?) AND kind = 'task'").run(taskId, taskId)
    .changes;
}

const PLAIN_PROMPT_PREFIX = 'Send this reminder exactly as written: ';

/** The prompt a plain reminder carries, for the rare run that reaches the agent. */
export function plainReminderPrompt(message: string): string {
  return `${PLAIN_PROMPT_PREFIX}${message}`;
}

/**
 * The text a plain reminder should post once its prompt is changed: the prompt
 * in either plain form ("Send this reminder exactly as written: ..." or
 * "Reminder: ..."), else null (the task now needs the agent).
 */
function messageFromPrompt(prompt: string, script: string | null | undefined): string | null {
  const p = prompt.trim();
  if (p.startsWith(PLAIN_PROMPT_PREFIX)) return p.slice(PLAIN_PROMPT_PREFIX.length).trim() || null;
  return plainReminderText(p, script);
}

/** The next time a cron expression fires after `from`, in the install's time zone. */
function nextCronRun(recurrence: string, from: Date): string | null {
  try {
    return CronExpressionParser.parse(recurrence, { tz: TIMEZONE, currentDate: from }).next().toDate().toISOString();
  } catch {
    return null;
  }
}

export interface TaskUpdate {
  prompt?: string;
  /** New text for a plain reminder; its prompt follows unless one is given too. */
  message?: string;
  script?: string | null;
  recurrence?: string | null;
  processAfter?: string;
  /** New end time (ISO) for a repeating task; null removes the end. */
  until?: string | null;
}

// Merges content JSON in-place so callers can update prompt/script without
// clobbering other fields. Matches by id OR series_id so the live next
// occurrence of a recurring task is updated, not just the completed row the
// agent last saw. Returns the number of rows touched.
export function updateTask(db: Database.Database, taskId: string, update: TaskUpdate): number {
  // Live rows, plus a just-finished run still waiting to be cloned into the next one
  // (completed with its recurrence set): the clone copies that row, so it must carry the edit.
  const rows = db
    .prepare(
      `SELECT id, content, status FROM messages_in
        WHERE (id = ? OR series_id = ?) AND kind = 'task'
          AND (status IN ('pending', 'paused') OR (status IN ('completed', 'failed') AND recurrence IS NOT NULL))`,
    )
    .all(taskId, taskId) as Array<{ id: string; content: string; status: string }>;

  const live = rows.filter((r) => r.status === 'pending' || r.status === 'paused').length;
  if (rows.length === 0) return 0;

  const setProcessAfter = update.processAfter !== undefined;
  const setRecurrence = update.recurrence !== undefined;
  const mergeContent =
    update.prompt !== undefined ||
    update.script !== undefined ||
    update.message !== undefined ||
    update.until !== undefined;

  const tx = db.transaction(() => {
    for (const row of rows) {
      let content = row.content;
      if (mergeContent) {
        const parsed = JSON.parse(row.content) as Record<string, unknown>;
        if (update.script !== undefined) parsed.script = update.script;
        if (update.until !== undefined) {
          if (update.until) parsed.until = update.until;
          else delete parsed.until;
        }
        if (update.message !== undefined) {
          parsed.message = update.message;
          parsed.prompt = update.prompt ?? plainReminderPrompt(update.message);
        } else if (update.prompt !== undefined) {
          parsed.prompt = update.prompt;
          // A plain reminder posts its `message`, not its prompt: keep the two in step,
          // or the old text keeps going out while the agent believes it changed it.
          if (typeof parsed.message === 'string') {
            const text = messageFromPrompt(update.prompt, parsed.script as string | null | undefined);
            if (text) parsed.message = text;
            else delete parsed.message; // no longer a plain reminder: the agent runs it
          }
        }
        content = JSON.stringify(parsed);
      }

      // Build SET clause dynamically so callers can update fields independently.
      const sets: string[] = ['content = ?'];
      const params: unknown[] = [content];
      const finished = row.status === 'completed' || row.status === 'failed';
      if (setProcessAfter && !finished) {
        sets.push('process_after = ?');
        params.push(update.processAfter);
      }
      if (setRecurrence) {
        sets.push('recurrence = ?');
        params.push(update.recurrence);
        // A new schedule applies to the run already queued too: without this, an occurrence
        // armed under the old schedule (say Saturday 2 PM) still fires after "not on weekends".
        if (!setProcessAfter && update.recurrence && !finished) {
          const next = nextCronRun(update.recurrence, new Date());
          if (next) {
            sets.push('process_after = ?');
            params.push(next);
          }
        }
      }
      params.push(row.id);

      db.prepare(`UPDATE messages_in SET ${sets.join(', ')} WHERE id = ?`).run(...params);
    }
  });
  tx();
  // Callers report "touched" as live occurrences changed; a finished run awaiting its clone counts once.
  return Math.max(live, rows.length > 0 ? 1 : 0);
}

// Only tasks carry a recurrence (non-task writeSessionMessage never sets one),
// so getCompletedRecurring only ever returns task rows — the fields below are
// all that handleRecurrence needs to clone the next occurrence.
export interface RecurringMessage {
  id: string;
  content: string;
  recurrence: string;
  series_id: string;
}

// Failed occurrences (script-skip:error runs) re-arm too — a broken monitor
// must keep its series alive so backoff can throttle it and the cap can pause
// it; dropping the row would silently kill the series on first script error.
export function getCompletedRecurring(db: Database.Database): RecurringMessage[] {
  return db
    .prepare("SELECT * FROM messages_in WHERE status IN ('completed', 'failed') AND recurrence IS NOT NULL")
    .all() as RecurringMessage[];
}

/**
 * Trailing consecutive FAILED occurrences of a series, newest backwards until
 * the first completed run. This IS the script-failure streak — derived from
 * the occurrence history, no stored counter to update or reset. Deliberately
 * counts ANY failed occurrence (script-skip:error acks AND stuck-message
 * failures from host-sweep's MAX_TRIES path): a series failing for either
 * reason should throttle, not spin.
 */
export function trailingFailedRuns(db: Database.Database, seriesKey: string): number {
  const rows = db
    .prepare(
      `SELECT status FROM messages_in
        WHERE (series_id = ? OR id = ?) AND kind = 'task' AND status IN ('completed', 'failed')
        ORDER BY seq DESC`,
    )
    .all(seriesKey, seriesKey) as Array<{ status: string }>;
  let streak = 0;
  for (const r of rows) {
    if (r.status !== 'failed') break;
    streak++;
  }
  return streak;
}

export function insertRecurrence(
  db: Database.Database,
  msg: RecurringMessage,
  newId: string,
  nextRun: string | null,
  status: 'pending' | 'paused' = 'pending',
): void {
  insertTaskRow(db, {
    id: newId,
    seriesId: msg.series_id,
    processAfter: nextRun,
    recurrence: msg.recurrence,
    content: msg.content,
    status,
  });
}

export function clearRecurrence(db: Database.Database, messageId: string): void {
  db.prepare('UPDATE messages_in SET recurrence = NULL WHERE id = ?').run(messageId);
}
