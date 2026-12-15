/**
 * "Remind every 10 minutes until they say taken": a repeating plain reminder
 * with `untilReply` stops for the rest of the day once someone in its chat
 * answers after that day's first reminder ("taken", "done", "ok", "હા", "ले ली"...).
 * It starts again the next day. Without this the reminder kept nagging all
 * day, every day, because a scheduled reminder cannot see replies.
 */
import fs from 'fs';

import Database from 'better-sqlite3';

import { TIMEZONE } from '../../config.js';
import { getSessionsByAgentGroup } from '../../db/sessions.js';
import { inboundDbPath } from '../../session-manager.js';

/** A reply that means "done": short, and made of these words (any language the customers use). */
const DONE_WORDS =
  /\b(taken|take(n)? it|took|done|did|ok|okay|okk+|yes|yess|ya|yeah|haa+|ha|han|haan|hmm+|completed|complete|finished|given|gave|li(dhi|dhu|dha)|lai lidh[iua]|thai gay[ua]|kari did[huia]|stop)\b|👍|✅|✔️|🙏|હા|લીધ|લઈ લીધ|થઈ ગયુ|કરી દીધ|हाँ|हां|ले ली|ले लिया|हो गया|कर दिया/i;

export function isDoneReply(text: string): boolean {
  const t = text.trim();
  if (!t || t.length > 80) return false; // a long message is a conversation, not a tick
  return DONE_WORDS.test(t);
}

/** Start of today (00:00) in the install time zone, as an ISO instant. */
export function startOfLocalDay(now: Date): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: TIMEZONE,
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(now);
  const n = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0) % 24;
  const sinceMidnight = ((n('hour') * 60 + n('minute')) * 60 + n('second')) * 1000 + now.getMilliseconds();
  return new Date(now.getTime() - sinceMidnight).toISOString();
}

/** When this series first fired today (ISO), or null if this is the day's first. */
export function firstFireToday(inDb: Database.Database, seriesId: string, now: Date): string | null {
  const row = inDb
    .prepare(
      `SELECT MIN(process_after) AS at FROM messages_in
        WHERE kind = 'task' AND status = 'completed' AND (series_id = ? OR id = ?)
          AND process_after >= ? AND process_after <= ?`,
    )
    .get(seriesId, seriesId, startOfLocalDay(now), now.toISOString()) as { at: string | null } | undefined;
  return row?.at ?? null;
}

/** The "done" reply someone sent in the chat after `since`, if any (text, who). */
export function doneReplySince(
  agentGroupId: string,
  platformId: string,
  since: string,
  sessionIds?: string[],
): { text: string; who: string } | null {
  const ids = sessionIds ?? getSessionsByAgentGroup(agentGroupId).map((s) => s.id);
  for (const id of ids) {
    const file = inboundDbPath(agentGroupId, id);
    if (!fs.existsSync(file)) continue;
    let db: Database.Database | null = null;
    try {
      db = new Database(file, { readonly: true, fileMustExist: true });
      const rows = db
        .prepare(
          `SELECT timestamp, content FROM messages_in
            WHERE kind IN ('chat', 'chat-sdk') AND platform_id = ? AND timestamp > ?
            ORDER BY timestamp`,
        )
        .all(platformId, since) as Array<{ timestamp: string; content: string }>;
      for (const r of rows) {
        try {
          const c = JSON.parse(r.content) as { text?: unknown; senderName?: unknown; sender?: unknown };
          const text = typeof c.text === 'string' ? c.text : '';
          if (isDoneReply(text)) return { text, who: String(c.senderName ?? c.sender ?? 'someone') };
        } catch {
          /* not JSON */
        }
      }
    } catch {
      /* a session DB being written: skip it this time */
    } finally {
      db?.close();
    }
  }
  return null;
}
