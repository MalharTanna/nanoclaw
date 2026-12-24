/**
 * Gujarat High Court: complete cause list by advocate, the live display board,
 * board watches and daily routines. The host does the reading and the
 * watching (src/modules/gujhc/), so the agent never writes its own scripts for
 * these.
 *
 *   ncl hc causelist --advocate "Nishith P Acharya" [--alias "Nishit Acharya"] [--date 2026-12-15]
 *   ncl hc board [--court 9,2]
 *   ncl hc watch --matters 9/22,1/71,9/14s1 [--before 10,5] [--at 9:10,15] [--from 11:00 --to 17:00] [--date ..] [--mention @9198..]
 *   ncl hc watches | ncl hc unwatch --id <id>
 *   ncl hc follow --advocate "Nishith P Acharya" [--alias ..] [--before 10,5] [--from 11:00 --to 17:00] [--mention @9198..]
 *   ncl hc follows | ncl hc unfollow --id <id>
 *
 * Watches and follows belong to the chat they were set in.
 */
import { fetchNotices } from '../../modules/gujhc/notices.js';
import { getDestinationByTarget } from '../../modules/agent-to-agent/db/agent-destinations.js';
import { courtOfJudge, fetchBoard, istBoardDate, joinJudgeCodes, type Board } from '../../modules/gujhc/board.js';
import { findAdvocate, nameVariants, partiesOf, purposeOf, similarNames } from '../../modules/gujhc/causelist.js';
import {
  istDate,
  istTime,
  listMessage,
  loadState,
  newId,
  type NoticeWatch,
  nextCourtDay,
  niceDate,
  readCauselist,
  saveState,
  watchFromHits,
  withRetry,
  type Follow,
  type Watch,
  type WatchItem,
} from '../../modules/gujhc/watch.js';
import { registerResource } from '../crud.js';
import type { CallerContext } from '../frame.js';

const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

function groupOf(args: Record<string, unknown>, ctx: CallerContext): string {
  const g = ctx.caller === 'agent' ? ctx.agentGroupId : str(args.group);
  if (!g || !/^[A-Za-z0-9_-]{1,80}$/.test(g)) throw new Error('--group is required');
  return g;
}

/** The chat the command came from, as the agent group's destination name. */
function chatOf(group: string, args: Record<string, unknown>, ctx: CallerContext): string {
  if (ctx.caller !== 'agent') {
    const d = str(args.destination);
    if (!d) throw new Error('--destination is required');
    return d;
  }
  const mg = ctx.messagingGroupId;
  const dest = mg ? getDestinationByTarget(group, 'channel', mg)?.local_name : undefined;
  if (!dest) throw new Error('Run this from the chat the alerts should go to.');
  return dest;
}

function numbers(v: unknown, what: string): number[] {
  const s = str(v);
  if (!s) return [];
  const out = s
    .split(/[,\s]+/)
    .filter(Boolean)
    .map(Number);
  if (out.some((n) => !Number.isInteger(n) || n < 1 || n > 999)) throw new Error(`${what}: whole numbers, e.g. 10,5`);
  return [...new Set(out)];
}

function time(v: unknown, fallback: string): string {
  const s = str(v) ?? fallback;
  const m = s.match(/^(\d{1,2}):(\d{2})$/);
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) throw new Error(`Time like 11:00 or 17:30 (24-hour), got "${s}"`);
  return `${m[1].padStart(2, '0')}:${m[2]}`;
}

function mentionOf(v: unknown): string | undefined {
  const s = str(v);
  if (!s) return undefined;
  const digits = s.replace(/[^\d]/g, '');
  if (digits.length < 10 || digits.length > 15)
    throw new Error("--mention: the person's number as tagged in the chat, e.g. @919876543210");
  return `@${digits}`;
}

function names(args: Record<string, unknown>): string[] {
  const main = str(args.advocate);
  if (!main) throw new Error('--advocate is required, e.g. "Nishith P Acharya"');
  const alias = str(args.alias);
  return [main, ...(alias ? alias.split(/\s*;\s*/) : [])];
}

function isoDateArg(v: unknown, fallback: string): string {
  const s = str(v) ?? fallback;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new Error('--date as YYYY-MM-DD');
  return s;
}

/** What the board shows right now for the watched courts: so a confirmation is a reading, not a promise. */
async function boardNow(courts: string[]): Promise<Record<string, unknown>> {
  try {
    const board = await fetchBoard();
    const now = new Date();
    const today = board.date === istBoardDate(now);
    return {
      readable: true,
      board_date: board.date,
      shows_today: today,
      courts: Object.fromEntries(
        courts.map((c) => {
          const row = board.rows.find((r) => r.court === c);
          return [
            c,
            row
              ? { sr: row.sr, coram: row.coram, shows: row.srText }
              : today
                ? 'not on the board right now'
                : 'board not started today',
          ];
        }),
      ),
      checked_at: istTime(now),
    };
  } catch (err) {
    return { readable: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** The --matters value for a matter: 9/22, 9/14s1 (supplementary 1), 9/3p1 (separate 1); null if the board can't place it. */
function watchAs(m: { room: string | null; court: string; sr: number; list: string }): string | null {
  const [kind, n] = m.list.split('-');
  const suffix = kind === 'DAILY' ? '' : kind === 'SUPPLEMENTARY' ? `s${n}` : kind === 'SEPARATE' ? `p${n}` : null;
  return m.room && suffix !== null ? `${m.room}/${m.sr}${suffix}` : null;
}

const CONFIRM_NOTE =
  'Confirm to the person from this reading only: say what the board shows now (or that court has not started), when alerts will come, and that a summary comes at the end of the day. Never say a watch is "working" unless readable is true.';

registerResource({
  name: 'hc',
  plural: 'hc',
  table: '',
  description:
    'Gujarat High Court: complete cause list by advocate, live display board, board watches and daily routines. Use these, never your own scripts, for the Gujarat High Court.',
  idColumn: 'id',
  columns: [],
  operations: {},
  customOperations: {
    causelist: {
      access: 'open',
      description:
        "An advocate's matters in the Gujarat High Court complete cause list for a day (default: the next court day after today, or today before 10 AM). Finds every spelling (Nishith/Nishit, initials). Returns each matter's court, bench, serial, case number, parties, side and purpose, and when the list was published. published:false means the High Court hasn't put the list out yet: say so, never guess.",
      args: [
        {
          name: 'advocate',
          type: 'string',
          required: true,
          description: 'Advocate name as usually written, e.g. "Nishith P Acharya".',
        },
        { name: 'alias', type: 'string', description: 'Other spellings, separated by ";".' },
        { name: 'date', type: 'string', description: 'YYYY-MM-DD.' },
      ],
      handler: async (args) => {
        const now = new Date();
        const fallback = istTime(now) < '10:00' ? istDate(now) : nextCourtDay(istDate(now));
        const date = isoDateArg(args.date, fallback);
        const n = names(args);
        const list = await readCauselist(date);
        if (!list)
          return {
            date,
            published: false,
            note: `The High Court has not published the cause list for ${niceDate(date)} yet.`,
          };
        const hits = findAdvocate(list, n);
        return {
          date,
          published: true,
          list_date: list.listDate,
          published_at: list.createdAt,
          searched_for: nameVariants(n),
          count: hits.length,
          names_in_list: [...new Set(hits.map((h) => h.printed))],
          ...(hits.length === 0 ? { similar_names: similarNames(list, n) } : {}),
          matters: hits.map((h) => ({
            court: h.matter.room ?? h.matter.court,
            court_code: h.matter.court,
            judge: h.matter.judge,
            list: h.matter.list,
            watch_as: watchAs(h.matter),
            coram: h.matter.coram,
            board: h.matter.board,
            sr: h.matter.sr,
            case_no: h.matter.caseNo,
            connected: h.matter.connected,
            district: h.matter.district,
            parties: partiesOf(h.matter),
            side: h.side,
            heading: h.matter.heading,
            purpose: purposeOf(h.matter),
          })),
          message: listMessage(n, date, list, hits),
          note: 'Send `message` as it is (or shorten it), keeping every matter. Do not drop or invent matters.',
        };
      },
    },
    board: {
      access: 'open',
      description:
        'The live Gujarat High Court display board now: the serial each court is at. --court limits it to some courts.',
      args: [
        {
          name: 'court',
          type: 'string',
          description: 'Court numbers as on the board or judge codes, comma-separated, e.g. 9,2 or RTVJ,MJSJ.',
        },
      ],
      handler: async (args) => {
        const board = await withRetry(() => fetchBoard());
        // Court numbers as on the board, cause-list codes (5455) or judge codes (RTVJ).
        const given = joinJudgeCodes(str(args.court) ?? '')
          .split(/[,\s]+/)
          .filter(Boolean);
        const rooms = given.some((c) => /^\d{4,}$/.test(c))
          ? ((await readCauselist(istDate(new Date())))?.rooms ?? {})
          : {};
        const wanted = given.length
          ? given.map((c) => (/^[A-Za-z]/.test(c) ? courtOfJudge(board.rows, c) : (rooms[c] ?? c)))
          : null;
        const rows = wanted ? board.rows.filter((r) => wanted.includes(r.court)) : board.rows;
        return {
          board_date: board.date,
          shows_today: board.date === istBoardDate(new Date()),
          checked_at: istTime(new Date()),
          rows,
        };
      },
    },
    watch: {
      access: 'open',
      description:
        "Watch matters on a day's board (default today): alerts when a court is N matters away (--before 10,5) and when it reaches the matter; or when a court crosses serials (--at 9:10,15;2:20). Runs from --from to --to (default 10:30 to 17:30), checks every 2 minutes, one message per check, says so if the board cannot be read, and sends a summary at the end. Get courts and serials from `ncl hc causelist`, never from memory.",
      args: [
        {
          name: 'destination',
          type: 'string',
          description: 'From the server only: the chat to post in. In a chat it is always this chat.',
        },
        {
          name: 'matters',
          type: 'string',
          description:
            'court/serial pairs as on the board, e.g. 9/22,1/71; add s1 for supplementary list 1 (9/14s1). Court codes like 5455 and judge codes as advocates write them (RTVJ/24) also work.',
        },
        { name: 'before', type: 'string', description: 'Alert this many matters before, e.g. 10,5.' },
        { name: 'at', type: 'string', description: 'Serial thresholds per court or judge code, e.g. 9:10,15;MJSJ:54.' },
        { name: 'date', type: 'string', description: 'YYYY-MM-DD (default today).' },
        { name: 'from', type: 'string', description: 'Start, e.g. 11:00.' },
        { name: 'to', type: 'string', description: 'End, e.g. 17:00.' },
        { name: 'mention', type: 'string', description: 'Number to tag in alerts, e.g. @919876543210.' },
        {
          name: 'every',
          type: 'string',
          description:
            'Also send where each watched court is every N minutes (5 to 120), e.g. 10, when they ask for regular updates ("update me every 10 minutes").',
        },
      ],
      handler: async (args, ctx) => {
        const group = groupOf(args, ctx);
        const destination = chatOf(group, args, ctx);
        const before = numbers(args.before, '--before');
        const every = args.every === undefined ? undefined : Number(args.every);
        if (every !== undefined && (!Number.isInteger(every) || every < 5 || every > 120))
          throw new Error('--every: minutes between 5 and 120, e.g. 10');
        const date = isoDateArg(args.date, istDate(new Date()));
        // The board shows court ROOM numbers ("9"); the cause list prints court codes (5455). Accept either,
        // and take the bench's full name from that day's cause list so every alert names the judge.
        let day: Awaited<ReturnType<typeof readCauselist>> | undefined;
        // Advocates name the judge, not the court ("RTV J"): find where that judge sits on today's board.
        let live: Board | undefined;
        const roomFor = async (given: string): Promise<{ court: string; code?: string; judge?: string }> => {
          let court = given;
          if (/^[A-Za-z]/.test(given)) {
            live ??= await withRetry(() => fetchBoard());
            if (live.date !== istBoardDate(new Date(`${date}T12:00:00+05:30`)))
              throw new Error(
                `Judge codes can only be looked up on the board of the day itself. For ${date} use watch_as from \`ncl hc causelist\`.`,
              );
            court = courtOfJudge(live.rows, given);
          }
          if (day === undefined) day = await readCauselist(date).catch(() => null);
          const rooms = day?.rooms ?? {};
          const code = court.length <= 3 ? Object.keys(rooms).find((c) => rooms[c] === court) : court;
          if (court.length > 3 && !rooms[court])
            throw new Error(
              `Court code ${court} is not in the cause list for ${date}. Use the court number shown on the board (e.g. 9).`,
            );
          const judge = code ? day?.judges[code] : undefined;
          return {
            court: court.length <= 3 ? court : rooms[court],
            ...(code ? { code } : {}),
            ...(judge ? { judge } : {}),
          };
        };
        const listOf = (kind?: string, n?: string) =>
          !kind ? 'DAILY' : `${kind.toLowerCase() === 's' ? 'SUPPLEMENTARY' : 'SEPARATE'}-${n}`;
        const items: WatchItem[] = [];
        for (const pair of joinJudgeCodes(str(args.matters) ?? '')
          .split(/[,\s]+/)
          .filter(Boolean)) {
          const m = pair.match(/^(\d{1,6}|[A-Za-z]{2,8})[/:](\d{1,4})(?:([sp])(\d))?$/i);
          if (!m)
            throw new Error(
              `--matters: court/serial like 9/22 (court 9, Sr 22), 9/14s1 for Sr 14 of supplementary list 1, 9/3p1 for separate board 1; got "${pair}"`,
            );
          items.push({
            ...(await roomFor(m[1])),
            list: listOf(m[3], m[4]),
            sr: Number(m[2]),
            before: before.length ? before : [10, 5],
            at: [],
            fired: [],
          });
        }
        for (const part of joinJudgeCodes(str(args.at) ?? '')
          .split(';')
          .map((x) => x.trim())
          .filter(Boolean)) {
          const m = part.match(/^(\d{1,6}|[A-Za-z]{2,8}):([\d,\s]+)$/);
          if (!m) throw new Error(`--at: court:serials like 9:10,15, got "${part}"`);
          items.push({
            ...(await roomFor(m[1])),
            list: 'DAILY',
            sr: 0,
            before: [],
            at: numbers(m[2], '--at'),
            fired: [],
          });
        }
        if (items.length === 0) throw new Error('Give --matters (court/serial) and/or --at (court:serials).');
        const now = new Date();
        const w: Watch = {
          id: newId('w'),
          agentGroupId: group,
          destination,
          date,
          from: time(args.from, '10:30'),
          to: time(args.to, '17:30'),
          mention: mentionOf(args.mention),
          items,
          createdAt: now.toISOString(),
          failures: 0,
          noticed: [],
          ...(every ? { every } : {}),
        };
        if (w.from >= w.to) throw new Error('--from must be before --to');
        const state = loadState();
        state.watches.push(w);
        saveState(state);
        return {
          id: w.id,
          date: w.date,
          from: w.from,
          to: w.to,
          items: w.items.map(({ court, sr, before: b, at }) => ({ court, sr, before: b, at })),
          ...(every ? { status_every_min: every } : {}),
          board_now: await boardNow([...new Set(items.map((i) => i.court))]),
          note: CONFIRM_NOTE,
        };
      },
    },
    watches: {
      access: 'open',
      description: "This chat's board watches, with what each has seen and sent.",
      args: [
        {
          name: 'destination',
          type: 'string',
          description: 'From the server only: the chat to post in. In a chat it is always this chat.',
        },
      ],
      handler: async (args, ctx) => {
        const group = groupOf(args, ctx);
        const destination = chatOf(group, args, ctx);
        return loadState().watches.filter((w) => w.agentGroupId === group && w.destination === destination);
      },
    },
    unwatch: {
      access: 'open',
      description: 'Stop a board watch.',
      args: [
        {
          name: 'destination',
          type: 'string',
          description: 'From the server only: the chat to post in. In a chat it is always this chat.',
        },
        { name: 'id', type: 'string', required: true, description: 'Watch id from `ncl hc watches`.' },
      ],
      handler: async (args, ctx) => {
        const group = groupOf(args, ctx);
        const destination = chatOf(group, args, ctx);
        const state = loadState();
        const before = state.watches.length;
        state.watches = state.watches.filter(
          (w) => !(w.id === str(args.id) && w.agentGroupId === group && w.destination === destination),
        );
        if (state.watches.length === before) throw new Error('No such watch in this chat.');
        saveState(state);
        return { stopped: str(args.id) };
      },
    },
    notices: {
      access: 'open',
      description:
        'The latest Gujarat High Court notices (Misc. Notifications: judge not available, special court, late sitting...), newest first, with PDF links.',
      args: [{ name: 'limit', type: 'string', description: 'How many (default 10).' }],
      handler: async (args) => {
        const n = Math.min(Math.max(Number(args.limit ?? 10) || 10, 1), 50);
        return (await fetchNotices()).slice(0, n);
      },
    },
    'watch-notices': {
      access: 'open',
      description:
        'Send every NEW Gujarat High Court notice to this chat, once each (checked every 15 minutes in the hours given; notices already on the page now are not sent). One per chat: running it again changes the hours. Use this, never a self-made task, for "tell me when a new notice comes".',
      args: [
        { name: 'from', type: 'string', description: 'Start, e.g. 07:00 (default 07:00).' },
        { name: 'to', type: 'string', description: 'End, e.g. 22:00 (default 22:00).' },
        { name: 'days', type: 'string', description: 'Days, e.g. mon-sat (default) or mon-fri or all.' },
        { name: 'mention', type: 'string', description: 'Number to tag, e.g. @919876543210.' },
        {
          name: 'destination',
          type: 'string',
          description: 'Host only: the chat (destination name) when not run from a chat.',
        },
      ],
      handler: async (args, ctx) => {
        const group = groupOf(args, ctx);
        const destination = chatOf(group, args, ctx);
        const daysArg = (str(args.days) ?? 'mon-sat').toLowerCase();
        const days =
          daysArg === 'all'
            ? [0, 1, 2, 3, 4, 5, 6]
            : daysArg === 'mon-fri'
              ? [1, 2, 3, 4, 5]
              : daysArg === 'mon-sat'
                ? [1, 2, 3, 4, 5, 6]
                : null;
        if (!days) throw new Error('--days: mon-sat, mon-fri or all');
        const from = time(args.from, '07:00');
        const to = time(args.to, '22:00');
        if (from >= to) throw new Error('--from must be before --to');
        const current = await fetchNotices(); // also proves the page can be read
        const state = loadState();
        const existing = state.notices.find((n) => n.agentGroupId === group && n.destination === destination);
        const watch: NoticeWatch = existing ?? {
          id: newId('n'),
          agentGroupId: group,
          destination,
          from,
          to,
          days,
          seen: current.map((x) => x.url),
          createdAt: new Date().toISOString(),
          failures: 0,
        };
        Object.assign(watch, { from, to, days, mention: mentionOf(args.mention) ?? watch.mention });
        if (!existing) state.notices.push(watch);
        saveState(state);
        return {
          id: watch.id,
          from,
          to,
          days: daysArg,
          updated_existing: Boolean(existing),
          latest_on_page: current.slice(0, 3),
          note: 'New notices only; the ones on the page now are not re-sent. Confirm the hours and days to the user from this result.',
        };
      },
    },
    'notice-watches': {
      access: 'open',
      description: "This chat's High Court notice watch, if any.",
      args: [
        {
          name: 'destination',
          type: 'string',
          description: 'Host only: the chat (destination name) when not run from a chat.',
        },
      ],
      handler: async (args, ctx) => {
        const group = groupOf(args, ctx);
        const destination = chatOf(group, args, ctx);
        return loadState()
          .notices.filter((n) => n.agentGroupId === group && n.destination === destination)
          .map(({ seen, ...n }) => ({ ...n, notices_known: seen.length }));
      },
    },
    'unwatch-notices': {
      access: 'open',
      description: 'Stop sending new High Court notices to this chat.',
      args: [
        {
          name: 'destination',
          type: 'string',
          description: 'Host only: the chat (destination name) when not run from a chat.',
        },
      ],
      handler: async (args, ctx) => {
        const group = groupOf(args, ctx);
        const destination = chatOf(group, args, ctx);
        const state = loadState();
        const before = state.notices.length;
        state.notices = state.notices.filter((n) => !(n.agentGroupId === group && n.destination === destination));
        if (state.notices.length === before) throw new Error('This chat has no notice watch.');
        saveState(state);
        return { stopped: true };
      },
    },
    follow: {
      access: 'open',
      description:
        "Daily routine for an advocate: every court-day evening (Friday: Monday) read the next court day's complete cause list, post their matters here, and set that day's board alerts (--before 10,5 by default). If the list isn't published yet it keeps trying and says so. Also runs once now for the next court day.",
      args: [
        {
          name: 'destination',
          type: 'string',
          description: 'From the server only: the chat to post in. In a chat it is always this chat.',
        },
        { name: 'advocate', type: 'string', required: true, description: 'e.g. "Nishith P Acharya".' },
        { name: 'alias', type: 'string', description: 'Other spellings, separated by ";".' },
        {
          name: 'before',
          type: 'string',
          description: 'Alert this many matters before, e.g. 10,5. "0" for no alerts.',
        },
        { name: 'from', type: 'string', description: 'Alerts from, e.g. 11:00.' },
        { name: 'to', type: 'string', description: 'Alerts until, e.g. 17:00.' },
        { name: 'run_at', type: 'string', description: "When to read the next day's list (default 19:00)." },
        { name: 'mention', type: 'string', description: 'Number to tag, e.g. @919876543210.' },
      ],
      handler: async (args, ctx) => {
        const group = groupOf(args, ctx);
        const destination = chatOf(group, args, ctx);
        const n = names(args);
        const beforeRaw = str(args.before);
        const before = beforeRaw === '0' ? [] : numbers(args.before, '--before');
        const now = new Date();
        const f: Follow = {
          id: newId('f'),
          agentGroupId: group,
          destination,
          names: n,
          mention: mentionOf(args.mention),
          before: beforeRaw === '0' ? [] : before.length ? before : [10, 5],
          from: time(args.from, '10:30'),
          to: time(args.to, '17:30'),
          runAt: time(args.run_at, '19:00'),
          done: [],
          createdAt: now.toISOString(),
        };
        const state = loadState();
        // One routine per advocate per chat: a new one replaces the old.
        state.follows = state.follows.filter(
          (x) =>
            !(
              x.agentGroupId === group &&
              x.destination === destination &&
              x.names[0].toUpperCase() === n[0].toUpperCase()
            ),
        );
        state.follows.push(f);
        // Run once now for the next court day (or today before 10 AM), so the person sees it working.
        const target =
          istTime(now) < '10:00' && ![0, 6].includes(new Date(`${istDate(now)}T12:00:00Z`).getUTCDay())
            ? istDate(now)
            : nextCourtDay(istDate(now));
        let first: Record<string, unknown>;
        try {
          const list = await readCauselist(target);
          if (!list) {
            first = {
              date: target,
              published: false,
              note: `The list for ${niceDate(target)} is not out yet; the routine will post it when it is.`,
            };
            f.retry = { target, nextAt: new Date(now.getTime() + 30 * 60_000).toISOString(), told: false };
          } else {
            const hits = findAdvocate(list, n);
            state.watches = state.watches.filter((w) => !(w.followId === f.id && w.date === target));
            if (hits.length > 0 && f.before.length > 0) state.watches.push(watchFromHits(f, target, hits, now));
            f.done.push(target);
            first = {
              date: target,
              published: true,
              count: hits.length,
              message: listMessage(n, target, list, hits),
              alerts_set: hits.length > 0 && f.before.length > 0,
            };
          }
        } catch (err) {
          first = {
            date: target,
            error: err instanceof Error ? err.message : String(err),
            note: 'The routine is saved and will retry; tell the person the list could not be read just now.',
          };
          f.retry = { target, nextAt: new Date(now.getTime() + 30 * 60_000).toISOString(), told: false };
        }
        saveState(state);
        return {
          id: f.id,
          advocate: n[0],
          searching_for: nameVariants(n),
          runs: `every court-day evening at ${f.runAt} for the next court day (Friday: Monday)`,
          alerts: f.before.length ? `${f.before.join(' and ')} matters before, ${f.from}-${f.to}` : 'none',
          first_run: first,
          note: 'Send first_run.message if present, then confirm the routine in one line. If first_run has an error, say the list could not be read just now and that it will retry.',
        };
      },
    },
    follows: {
      access: 'open',
      description: "This chat's daily cause-list routines.",
      args: [
        {
          name: 'destination',
          type: 'string',
          description: 'From the server only: the chat to post in. In a chat it is always this chat.',
        },
      ],
      handler: async (args, ctx) => {
        const group = groupOf(args, ctx);
        const destination = chatOf(group, args, ctx);
        return loadState().follows.filter((f) => f.agentGroupId === group && f.destination === destination);
      },
    },
    unfollow: {
      access: 'open',
      description: 'Stop a daily cause-list routine (and its upcoming watches).',
      args: [
        {
          name: 'destination',
          type: 'string',
          description: 'From the server only: the chat to post in. In a chat it is always this chat.',
        },
        { name: 'id', type: 'string', required: true, description: 'Routine id from `ncl hc follows`.' },
      ],
      handler: async (args, ctx) => {
        const group = groupOf(args, ctx);
        const destination = chatOf(group, args, ctx);
        const id = str(args.id);
        const state = loadState();
        const before = state.follows.length;
        state.follows = state.follows.filter(
          (f) => !(f.id === id && f.agentGroupId === group && f.destination === destination),
        );
        if (state.follows.length === before) throw new Error('No such routine in this chat.');
        state.watches = state.watches.filter((w) => w.followId !== id);
        saveState(state);
        return { stopped: id };
      },
    },
  },
});
