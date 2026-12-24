/**
 * Gujarat High Court board watches and daily cause-list routines, run by the
 * host (not by scripts the agent writes): one tested board reader for every
 * business, matched by court number and serial.
 *
 *   - A watch follows matters on one day's board and tells the chat when a
 *     court is N matters away from a matter, or crosses a serial. All alerts of
 *     one check go out as one message. If the board can't be read for a while in
 *     court hours it says so once; at the end of the day it reports what
 *     happened to every matter, including courts that never reached it.
 *   - A follow is a standing routine for an advocate: every court-day evening it
 *     reads the next court day's complete cause list (Friday: Monday), posts the
 *     matters to the chat and sets that day's watch. If the list isn't published
 *     yet it keeps trying and says so.
 *
 * State lives in data/gujhc.json (no chat content: court numbers, serials,
 * case numbers and the advocate names to look for).
 */
import fs from 'fs';
import path from 'path';

import { getChannelAdapterExact } from '../../channels/channel-registry.js';
import { getContainerConfig } from '../../db/container-configs.js';
import { getMessagingGroup } from '../../db/messaging-groups.js';
import { DATA_DIR } from '../../config.js';
import { log } from '../../log.js';
import { adapterPrefixesReplies, replyPrefixMode, withGroupPrefix } from '../../reply-prefix.js';
import { getDestinationByName } from '../agent-to-agent/db/agent-destinations.js';
import { fetchBoard, istBoardDate, type Board } from './board.js';
import { fetchNotices, noticesMessage, type Notice } from './notices.js';
import {
  fetchCompleteCauselistPdf,
  findAdvocate,
  similarNames,
  parseCauselist,
  partiesOf,
  pdfWords,
  purposeOf,
  withRooms,
  type Hit,
} from './causelist.js';

// ─────────────────────────────── Types and state ───────────────────────────────

export interface WatchItem {
  court: string; // the court ROOM number, as the display board shows it ("9")
  code?: string; // the cause list's court code (5455), for reference
  judge?: string; // "Justice J. C. Doshi", named in every alert
  list?: string; // "DAILY" (default) or "SUPPLEMENTARY-1"...: the board list the serial is on
  sr: number;
  board?: number; // which of the court's lists in the cause list (1 = daily)
  caseNo?: string;
  label?: string; // e.g. the petitioner's name, for the message
  before: number[]; // alert when the court is this many matters away, e.g. [10, 5]
  at: number[]; // alert when the court crosses these serials, e.g. [10, 15]
  fired: string[]; // alert keys already sent today
  lastSeen?: { sr: number; at: string };
}

export interface Watch {
  id: string;
  agentGroupId: string;
  destination: string; // the chat, as the agent group's destination name
  date: string; // YYYY-MM-DD, IST
  from: string; // HH:MM IST
  to: string;
  mention?: string; // "@9198...": tagged in every alert
  items: WatchItem[];
  followId?: string;
  createdAt: string;
  failures: number;
  noticed: string[]; // one-off notices already sent ("unreadable", "stale", "summary")
  lastCheckAt?: string;
  every?: number; // also send where each court is, every this many minutes ("update me every 10 minutes")
  lastStatusAt?: string;
}

/** Watching the High Court notices page for one chat: each new notice is sent once. */
export interface NoticeWatch {
  id: string;
  agentGroupId: string;
  destination: string;
  mention?: string;
  from: string; // HH:MM IST
  to: string;
  days: number[]; // 0 Sunday .. 6 Saturday
  seen: string[]; // notice links already known (sent, or there when the watch began)
  createdAt: string;
  lastCheckAt?: string;
  failures: number;
  told?: 'unreadable';
}

export interface Follow {
  id: string;
  agentGroupId: string;
  destination: string;
  names: string[];
  mention?: string;
  before: number[];
  from: string;
  to: string;
  runAt: string; // HH:MM IST, court-day evenings
  done: string[]; // target dates already handled (YYYY-MM-DD)
  retry?: { target: string; nextAt: string; told: boolean }; // nextAt: ISO time of the next try
  createdAt: string;
}

interface State {
  watches: Watch[];
  follows: Follow[];
  notices: NoticeWatch[];
}

const stateFile = (dataDir = DATA_DIR) => path.join(dataDir, 'gujhc.json');

export function loadState(dataDir = DATA_DIR): State {
  try {
    const s = JSON.parse(fs.readFileSync(stateFile(dataDir), 'utf8')) as Partial<State>;
    return { watches: s.watches ?? [], follows: s.follows ?? [], notices: s.notices ?? [] };
  } catch {
    return { watches: [], follows: [], notices: [] };
  }
}

export function saveState(state: State, dataDir = DATA_DIR): void {
  fs.mkdirSync(dataDir, { recursive: true });
  const tmp = `${stateFile(dataDir)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 1));
  fs.renameSync(tmp, stateFile(dataDir));
}

export const newId = (prefix: string) =>
  `${prefix}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

// ─────────────────────────────── IST time helpers ───────────────────────────────

const IST_MS = 330 * 60_000;
export const istDate = (now: Date) => new Date(now.getTime() + IST_MS).toISOString().slice(0, 10);
export const istTime = (now: Date) => new Date(now.getTime() + IST_MS).toISOString().slice(11, 16);
const istWeekday = (iso: string) => new Date(`${iso}T12:00:00Z`).getUTCDay(); // 0 Sunday .. 6 Saturday
const addDays = (iso: string, n: number) =>
  new Date(Date.parse(`${iso}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const hhmm = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
export const clock = (t: string) => {
  const h = Number(t.slice(0, 2));
  const m = t.slice(3, 5);
  return `${((h + 11) % 12) + 1}:${m} ${h < 12 ? 'AM' : 'PM'}`;
};
export const niceDate = (iso: string) =>
  new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-IN', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  });

/** The next court day (Monday to Friday) after `iso`. */
export function nextCourtDay(iso: string): string {
  let d = addDays(iso, 1);
  while (istWeekday(d) === 0 || istWeekday(d) === 6) d = addDays(d, 1);
  return d;
}

// ─────────────────────────────── Evaluating a check ───────────────────────────────

export interface CheckResult {
  lines: string[]; // alert lines for one message
  changed: boolean;
}

/** Apply one board reading to a watch: which alerts are due now. Mutates the watch's items. */
export function evaluate(watch: Watch, board: Board, now: Date): CheckResult {
  const lines: string[] = [];
  let changed = false;
  const at = istTime(now);
  for (const item of watch.items) {
    // The court's row, on the same list (a court may be on its supplementary list, numbered from 1 again).
    const wanted = item.list ?? 'DAILY';
    // A row whose list can't be read ("3--") is only trusted for the daily list.
    const row = board.rows.find(
      (r) => r.court === item.court && (r.list === wanted || (r.list === null && wanted === 'DAILY')),
    );
    if (!row || row.sr === null) continue;
    const cur = row.sr;
    item.lastSeen = { sr: cur, at };
    changed = true;
    const listName = wanted === 'DAILY' ? '' : ` of ${wanted.replace('-', ' ').toLowerCase()}`;
    const courtName = `Court ${item.court} (${item.judge ?? row.coram})`;
    const what = `Sr ${item.sr}${listName}${item.caseNo ? ` (${item.caseNo}${item.label ? `, ${item.label}` : ''})` : ''}`;
    const key = (k: string) => `${item.court}/${item.sr}/${k}`;
    const fire = (k: string) => {
      if (item.fired.includes(key(k))) return false;
      item.fired.push(key(k));
      return true;
    };
    // The court has reached or passed the matter: say so once, and drop the earlier "N away" alerts.
    if (cur >= item.sr && item.before.length > 0) {
      if (fire('reached')) {
        for (const n of item.before) fire(`before${n}`);
        lines.push(
          `${courtName} is at Sr ${cur}${listName}: your matter ${what} ${cur === item.sr ? 'is being called now' : 'has been reached'}.`,
        );
      }
    } else {
      // Closest first: if the board jumped past the 10-away mark straight to 3 away, one line says 3 away.
      const due = [...item.before]
        .sort((a, b) => a - b)
        .filter((n) => cur >= item.sr - n && !item.fired.includes(key(`before${n}`)));
      if (due.length > 0) {
        for (const n of due) fire(`before${n}`);
        lines.push(`${courtName} is at Sr ${cur}${listName}: your matter ${what} is ${item.sr - cur} away.`);
      }
    }
    const crossed = [...item.at].sort((a, b) => a - b).filter((t) => cur >= t && !item.fired.includes(key(`at${t}`)));
    if (crossed.length > 0) {
      for (const t of crossed) fire(`at${t}`);
      lines.push(`${courtName} has crossed Sr ${crossed.join(' and ')}: now at Sr ${cur}.`);
    }
  }
  return { lines, changed };
}

/** The end-of-day report: what happened to every matter. */
export function summary(watch: Watch): string {
  const out = [`Board watch for ${niceDate(watch.date)} has ended.`];
  for (const item of watch.items) {
    const what = `Court ${item.court}${item.judge ? ` (${item.judge})` : ''}, Sr ${item.sr}${item.caseNo ? ` (${item.caseNo})` : ''}`;
    const targets = [...item.before.map((n) => `before${n}`), 'reached', ...item.at.map((t) => `at${t}`)];
    const sent = targets.filter((t) => item.fired.includes(`${item.court}/${item.sr}/${t}`)).length;
    if (!item.lastSeen) out.push(`- ${what}: the court did not show a serial on the board today.`);
    else if (item.fired.includes(`${item.court}/${item.sr}/reached`)) out.push(`- ${what}: reached (alerts sent).`);
    else if (sent > 0) out.push(`- ${what}: last seen at Sr ${item.lastSeen.sr} at ${clock(item.lastSeen.at)}.`);
    else
      out.push(
        `- ${what}: the board did not get close; last seen at Sr ${item.lastSeen.sr} at ${clock(item.lastSeen.at)}.`,
      );
  }
  return out.join('\n');
}

// ─────────────────────────────── Sending ───────────────────────────────

/** Post text to a watch's chat, as the business's assistant. False if the chat or channel isn't available. */
export async function sendToChat(agentGroupId: string, destination: string, text: string): Promise<boolean> {
  const dest = getDestinationByName(agentGroupId, destination);
  if (!dest || dest.target_type !== 'channel') return false;
  const mg = getMessagingGroup(dest.target_id);
  if (!mg) return false;
  const adapter = getChannelAdapterExact(mg.channel_type);
  if (!adapter || (typeof adapter.isConnected === 'function' && !adapter.isConnected())) return false;
  let content = JSON.stringify({ text });
  if (replyPrefixMode() === 'group' && !adapterPrefixesReplies(mg.channel_type)) {
    content = withGroupPrefix('chat', content, getContainerConfig(agentGroupId)?.assistant_name);
  }
  await adapter.deliver(mg.platform_id, null, { kind: 'chat', content: JSON.parse(content) });
  return true;
}

// ─────────────────────────────── The tick ───────────────────────────────

export interface Deps {
  now: Date;
  readBoard: () => Promise<Board>;
  readList: (isoDate: string) => Promise<ReturnType<typeof parseCauselist> | null>;
  send: (agentGroupId: string, destination: string, text: string) => Promise<boolean>;
  readNotices: () => Promise<Notice[]>;
}

/** Check the notices page every this many minutes inside a notice watch's hours. */
export const NOTICE_EVERY_MIN = 15;
/** More new notices than this at once means the page changed (links renamed), not a flood of notices. */
const NOTICE_FLOOD = 12;

/** Check the board every this many minutes while a watch is open. */
export const CHECK_EVERY_MIN = 2;
/** Say the board can't be read after this many failed checks in a row. */
export const FAILURES_BEFORE_NOTICE = 3;

const withMention = (w: { mention?: string }, text: string) => (w.mention ? `${w.mention} ${text}` : text);

async function tickWatches(state: State, deps: Deps): Promise<boolean> {
  const { now } = deps;
  const today = istDate(now);
  const t = hhmm(istTime(now));
  let dirty = false;
  const open = state.watches.filter((w) => w.date === today && t >= hhmm(w.from) && t <= hhmm(w.to) + CHECK_EVERY_MIN);
  const due = open.filter(
    (w) => !w.lastCheckAt || now.getTime() - Date.parse(w.lastCheckAt) >= CHECK_EVERY_MIN * 60_000 - 5_000,
  );
  if (due.length > 0) {
    let board: Board | null = null;
    let error: string | null = null;
    try {
      board = await deps.readBoard();
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    for (const w of due) {
      w.lastCheckAt = now.toISOString();
      dirty = true;
      if (!board) {
        w.failures += 1;
        if (w.failures >= FAILURES_BEFORE_NOTICE && !w.noticed.includes('unreadable')) {
          w.noticed.push('unreadable');
          await deps.send(
            w.agentGroupId,
            w.destination,
            `I can't read the High Court display board right now (${error}). I'll keep checking and tell you as soon as it's back.`,
          );
        }
        continue;
      }
      if (w.noticed.includes('unreadable') && !w.noticed.includes('readable-again')) {
        w.noticed.push('readable-again');
        await deps.send(
          w.agentGroupId,
          w.destination,
          'The High Court display board is readable again; the watch is running.',
        );
      }
      w.failures = 0;
      if (board.date !== istBoardDate(now)) {
        // The board still shows an earlier day: court hasn't started. Say so once, an hour into the window.
        if (t >= hhmm(w.from) + 60 && !w.noticed.includes('stale')) {
          w.noticed.push('stale');
          await deps.send(
            w.agentGroupId,
            w.destination,
            `The High Court display board still shows ${board.date ?? 'no date'}, not today. Court may not have started; I'm still watching.`,
          );
        }
        continue;
      }
      const r = evaluate(w, board, now);
      // "Update me every 10 minutes": where each watched court is, alongside the alerts.
      if (w.every && (!w.lastStatusAt || now.getTime() - Date.parse(w.lastStatusAt) >= w.every * 60_000 - 5_000)) {
        w.lastStatusAt = now.toISOString();
        const status = statusLines(w, board);
        if (status.length > 0)
          r.lines.push(...status.filter((l) => !r.lines.some((x) => x.startsWith(l.split(':')[0]))));
      }
      if (r.lines.length > 0) {
        const head = `Board update, ${clock(istTime(now))}:`;
        await deps.send(
          w.agentGroupId,
          w.destination,
          withMention(w, `${head}\n${r.lines.map((l) => `- ${l}`).join('\n')}`),
        );
      }
    }
  }
  // End of day: one report per watch, then the watch is done.
  for (const w of state.watches.filter(
    (x) => x.date === today && t > hhmm(x.to) + CHECK_EVERY_MIN && !x.noticed.includes('summary'),
  )) {
    w.noticed.push('summary');
    dirty = true;
    await deps.send(w.agentGroupId, w.destination, withMention(w, summary(w)));
  }
  // Forget watches older than a week.
  const before = state.watches.length;
  state.watches = state.watches.filter((w) => w.date >= addDays(today, -7));
  return dirty || state.watches.length !== before;
}

/** Where each watched court is now, one line per court (for periodic updates). */
export function statusLines(w: Watch, board: Board): string[] {
  const lines: string[] = [];
  const done = new Set<string>();
  for (const item of w.items) {
    const key = `${item.court}/${item.list ?? 'DAILY'}`;
    if (done.has(key)) continue;
    done.add(key);
    const wanted = item.list ?? 'DAILY';
    const row = board.rows.find(
      (r) => r.court === item.court && (r.list === wanted || (r.list === null && wanted === 'DAILY')),
    );
    const name = `Court ${item.court} (${item.judge ?? row?.coram ?? 'bench not shown'})`;
    const mine = w.items
      .filter((i) => i.court === item.court && (i.list ?? 'DAILY') === wanted && i.sr > 0)
      .map((i) => i.sr)
      .sort((a, b) => a - b);
    const yours = mine.length ? `, your matter${mine.length > 1 ? 's' : ''} Sr ${mine.join(', ')}` : '';
    lines.push(row?.sr != null ? `${name}: at Sr ${row.sr}${yours}` : `${name}: not on the board now${yours}`);
  }
  return lines;
}

async function tickNotices(state: State, deps: Deps): Promise<boolean> {
  const { now } = deps;
  const t = hhmm(istTime(now));
  const day = istWeekday(istDate(now));
  const due = state.notices.filter(
    (n) =>
      n.days.includes(day) &&
      t >= hhmm(n.from) &&
      t <= hhmm(n.to) &&
      (!n.lastCheckAt || now.getTime() - Date.parse(n.lastCheckAt) >= NOTICE_EVERY_MIN * 60_000 - 5_000),
  );
  if (due.length === 0) return false;
  let list: Notice[] | null = null;
  let error = '';
  try {
    list = await deps.readNotices();
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  for (const n of due) {
    n.lastCheckAt = now.toISOString();
    if (!list) {
      n.failures += 1;
      if (n.failures >= FAILURES_BEFORE_NOTICE && n.told !== 'unreadable') {
        n.told = 'unreadable';
        await deps.send(
          n.agentGroupId,
          n.destination,
          `I can't read the High Court notices page right now (${error}). I'll keep checking and send anything new once it's back.`,
        );
      }
      continue;
    }
    if (n.told === 'unreadable') {
      n.told = undefined;
      await deps.send(
        n.agentGroupId,
        n.destination,
        'The High Court notices page is readable again; I am watching it.',
      );
    }
    n.failures = 0;
    const known = new Set(n.seen);
    const fresh = list.filter((x) => !known.has(x.url));
    if (fresh.length > 0 && fresh.length <= NOTICE_FLOOD)
      await deps.send(n.agentGroupId, n.destination, noticesMessage(fresh, n.mention));
    else if (fresh.length > NOTICE_FLOOD)
      log.warn('High Court notices: too many new links at once, not sent', { count: fresh.length, watch: n.id });
    // Remember everything on the page now, so nothing is ever sent twice.
    n.seen = [...new Set([...list.map((x) => x.url), ...n.seen])].slice(0, 3000);
  }
  return true;
}

/** Shorten long text at a word boundary. */
const cut = (s: string, n: number) =>
  s.length <= n ? s : `${s.slice(0, s.lastIndexOf(' ', n) > n / 2 ? s.lastIndexOf(' ', n) : n)}...`;

/** The message listing an advocate's matters for a day. */
export function listMessage(
  names: string[],
  isoDate: string,
  list: ReturnType<typeof parseCauselist>,
  hits: Hit[],
): string {
  const who = names[0];
  const created = list.createdAt
    ? `, published ${list.createdAt.slice(8, 10)}/${list.createdAt.slice(5, 7)} ${list.createdAt.slice(11, 16)}`
    : '';
  if (hits.length === 0) {
    const similar = similarNames(list, names);
    return (
      `No matters for ${who} in the Gujarat High Court complete cause list for ${niceDate(isoDate)}${created}.` +
      (similar.length
        ? `\nThe list has these similar names: ${similar.join(', ')}. If one of them is right, tell me and I'll use it.`
        : '')
    );
  }
  // A first name and surname can fit two advocates (different middle initials): say so, don't mix them silently.
  const printed = [...new Set(hits.map((h) => h.printed))];
  const twoPeople = printed.length > 1 ? `\n\nNames as printed in the list: ${printed.join(', ')}.` : '';
  const lines = hits.map((h, i) => {
    const m = h.matter;
    const extra = m.connected.length ? ` (with ${m.connected.join(', ')})` : '';
    const side = h.side === 'respondent' ? ' - for the respondent' : '';
    const purpose = cut(purposeOf(m), 90);
    const list = m.list === 'DAILY' ? '' : ` (${m.list.replace('-', ' ').toLowerCase()})`;
    return `${i + 1}. Court ${m.room ?? m.court} - ${m.judge ?? m.coram} - Sr ${m.sr}${list} - ${m.caseNo}${extra}${m.district ? ` (${m.district})` : ''}\n   ${cut(partiesOf(m), 120)}${side}${purpose ? `\n   ${purpose}` : ''}`;
  });
  return `${who}: ${hits.length} matter${hits.length === 1 ? '' : 's'} on ${niceDate(isoDate)}\n\n${lines.join('\n\n')}${twoPeople}\n\nSource: Gujarat High Court complete cause list for ${list.listDate}${created}.`;
}

/** Make (or replace) the watch for a follow's day from the list's matters. */
export function watchFromHits(f: Follow, isoDate: string, hits: Hit[], now: Date): Watch {
  return {
    id: newId('w'),
    agentGroupId: f.agentGroupId,
    destination: f.destination,
    date: isoDate,
    from: f.from,
    to: f.to,
    mention: f.mention,
    items: hits.map((h) => ({
      court: h.matter.room ?? h.matter.court,
      code: h.matter.court,
      judge: h.matter.judge ?? undefined,
      list: h.matter.list,
      sr: h.matter.sr,
      board: h.matter.board,
      caseNo: h.matter.caseNo,
      before: f.before,
      at: [],
      fired: [],
    })),
    followId: f.id,
    createdAt: now.toISOString(),
    failures: 0,
    noticed: [],
  };
}

async function tickFollows(state: State, deps: Deps): Promise<boolean> {
  const { now } = deps;
  const today = istDate(now);
  const t = hhmm(istTime(now));
  let dirty = false;
  for (const f of state.follows) {
    let target: string | null = null;
    if (f.retry && now.getTime() >= Date.parse(f.retry.nextAt)) target = f.retry.target;
    // The evening run, Sunday to Friday (Saturday: Friday already read Monday).
    if (!target && t >= hhmm(f.runAt) && istWeekday(today) !== 6) {
      const next = nextCourtDay(today);
      if (!f.done.includes(next) && f.retry?.target !== next) target = next;
    }
    if (!target || f.done.includes(target)) continue;
    let list: ReturnType<typeof parseCauselist> | null = null;
    let error: string | null = null;
    try {
      list = await deps.readList(target);
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    dirty = true;
    if (!list) {
      // Not published yet (or unreadable): try every 30 minutes until 9:30 AM on the day itself.
      const giveUp = Date.parse(`${target}T09:30:00+05:30`);
      if (now.getTime() >= giveUp) {
        await deps.send(
          f.agentGroupId,
          f.destination,
          error
            ? `I could not read the High Court cause list for ${niceDate(target)}: ${error}`
            : `The High Court has not published a cause list for ${niceDate(target)} (a holiday, or not sitting). No board alerts for that day.`,
        );
        f.done.push(target);
        f.retry = undefined;
        continue;
      }
      const told = f.retry?.target === target ? f.retry.told : false;
      f.retry = { target, nextAt: new Date(now.getTime() + 30 * 60_000).toISOString(), told };
      // Tell the chat once, from 10 PM, that the list isn't out yet.
      if (!told && (t >= hhmm('22:00') || istDate(now) === target)) {
        f.retry.told = true;
        await deps.send(
          f.agentGroupId,
          f.destination,
          error
            ? `I couldn't read the High Court cause list for ${niceDate(target)} yet (${error}). I'll keep trying.`
            : `The High Court has not published the cause list for ${niceDate(target)} yet. I'll keep checking and send ${f.names[0]}'s matters as soon as it's out.`,
        );
      }
      continue;
    }
    const hits = findAdvocate(list, f.names);
    await deps.send(f.agentGroupId, f.destination, withMention(f, listMessage(f.names, target, list, hits)));
    state.watches = state.watches.filter((w) => !(w.followId === f.id && w.date === target));
    if (hits.length > 0 && f.before.length > 0) {
      state.watches.push(watchFromHits(f, target, hits, now));
      const later = '';
      await deps.send(
        f.agentGroupId,
        f.destination,
        `Board alerts are set for ${niceDate(target)}, ${clock(f.from)} to ${clock(f.to)}: ${f.before.join(' and ')} matters before each matter, and when it is reached.${later}`,
      );
    }
    f.done.push(target);
    f.done = f.done.slice(-30);
    f.retry = undefined;
  }
  return dirty;
}

let ticking = false;

/** One host tick: board watches and daily follows. Never throws. */
export async function tick(deps: Partial<Deps> = {}, dataDir = DATA_DIR): Promise<void> {
  if (ticking) return;
  ticking = true;
  try {
    const state = loadState(dataDir);
    if (state.watches.length === 0 && state.follows.length === 0 && state.notices.length === 0) return;
    const full: Deps = {
      now: deps.now ?? new Date(),
      readBoard: deps.readBoard ?? (() => fetchBoard()),
      readList: deps.readList ?? readCauselist,
      send: deps.send ?? sendToChat,
      readNotices: deps.readNotices ?? (() => fetchNotices()),
    };
    const a = await tickFollows(state, full);
    const b = await tickWatches(state, full);
    const c = await tickNotices(state, full);
    if (a || b || c) saveState(state, dataDir);
  } catch (err) {
    log.error('High Court watch tick failed', { err });
  } finally {
    ticking = false;
  }
}

// ─────────────────────────────── Reading a day's list (cached) ───────────────────────────────

const cache = new Map<string, { at: number; list: ReturnType<typeof parseCauselist> }>();

/** The portal drops a connection now and then; one failure must not become "I can't read it". */
export async function withRetry<T>(fn: () => Promise<T>, tries = 3, waitMs = 2_000): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (i >= tries) throw err;
      log.warn('High Court site: request failed, trying again', { attempt: i, err });
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
}

/** A day's complete cause list, parsed. Null when it isn't published. Cached for 30 minutes. */
export async function readCauselist(isoDate: string): Promise<ReturnType<typeof parseCauselist> | null> {
  const hit = cache.get(isoDate);
  if (hit && Date.now() - hit.at < 30 * 60_000) return hit.list;
  const got = await withRetry(() => fetchCompleteCauselistPdf(isoDate));
  if (!got) return null;
  const list = withRooms(parseCauselist(await pdfWords(got.pdf)), got.rooms);
  cache.set(isoDate, { at: Date.now(), list });
  for (const k of [...cache.keys()]) if (k < addDays(isoDate, -3)) cache.delete(k);
  return list;
}
