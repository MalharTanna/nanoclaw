/**
 * Gujarat High Court cause list, read from the official "complete cause list"
 * PDF that the case-status portal serves for a date (no captcha, no login):
 * gujarathc-casestatus.nic.in/gujarathc/printBoard with listflag=5.
 *
 * The PDF is laid out in columns (SNO, CASE DETAILS, NAME OF PARTIES, NAME OF
 * ADVOCATES, REMARKS). Every page starts with
 *   "LIST DATE: 15/12/2026   CORAM: NSK,J   COURT: 5455"
 * and a matter starts on a line "<sr> <case no>". One court can hold several
 * boards in a day, each numbered from 1 (main board, then e.g. a fresh-matters
 * or old-stayed board), each opened by a SNO header after a totals table.
 *
 * Words are read with their positions (pdftotext -bbox) and put into those
 * columns by where they sit, so a party name running into the advocates
 * column can't be mixed up with it. Then an advocate's matters are found by
 * any spelling of the name.
 */
import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

export const PORTAL = 'https://gujarathc-casestatus.nic.in/gujarathc';

export interface Row {
  sno: string;
  caseCol: string;
  parties: string;
  advocates: string;
  remarks: string;
}

export interface Matter {
  court: string; // court code, the board's "COURT No", e.g. 5455
  coram: string; // judges' short names as on the board, e.g. "NSK,J"
  board: number; // which of the court's boards this day (1 = first)
  list: string; // the board it is on, as the display board names it: "DAILY", "SUPPLEMENTARY-1", ...
  judge: string | null; // the bench in full: "Justice J. C. Doshi", or two judges joined with " and "
  room: string | null; // the court room number the display board shows ("9"), from the portal's court list
  boardTitle: string; // first heading of that board, e.g. "URGENT MATTER - ON THE TOP OF THE BOARD"
  heading: string; // section heading the matter sits under, e.g. "FRESH MATTERS"
  sr: number;
  caseNo: string;
  connected: string[]; // other case numbers listed under the same serial
  district: string | null;
  rows: Row[];
  closed?: boolean; // lower-court details started: later lines are not the matter's own
}

export interface Causelist {
  listDate: string; // DD/MM/YYYY
  createdAt: string | null; // "2026-12-14T21:11:37+05:30", from the PDF
  courts: Record<string, string>; // court code -> coram
  judges: Record<string, string>; // court code -> the bench in full, from each board's first page
  rooms: Record<string, string>; // court code -> court room number, e.g. 5455 -> "9"
  matters: Matter[];
}

const CASE_NO = String.raw`[A-Z][A-Z0-9.()&\-]*(?:\/[A-Z0-9.()&\-]+)*\/\d+\/\d{4}`;
const CASE_AT_START = new RegExp(String.raw`^(${CASE_NO})\b`);
const DISTRICT = /^\(([A-Z][A-Z .&-]+)\)$/;
const HEADING =
  /^(URGENT|FRESH|FOR |NOTICE|ON THE TOP|AT THE BOTTOM|DIRECTION|ADMISSION|SUPREME|STUDENTS|EDUCATION|OLD STAYED|LOWER COURT|CRITICALLY|CANCELLATION|ADJOURNED|PART HEARD|SPECIAL|MAINTENANCE)/;

interface Word {
  x: number;
  y: number;
  text: string;
}

const decode = (s: string) =>
  s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");

/** Pages of words from `pdftotext -bbox` output. */
export function bboxPages(html: string): Word[][] {
  const pages: Word[][] = [];
  for (const page of html.split('<page ').slice(1)) {
    const words: Word[] = [];
    for (const m of page.matchAll(/<word xMin="([\d.]+)" yMin="([\d.]+)"[^>]*>([^<]*)<\/word>/g)) {
      words.push({ x: Number(m[1]), y: Number(m[2]), text: decode(m[3]) });
    }
    pages.push(words);
  }
  return pages;
}

/** Words grouped into printed lines, top to bottom, each left to right. */
function lines(words: Word[]): Word[][] {
  const sorted = [...words].sort((a, b) => a.y - b.y || a.x - b.x);
  const out: Word[][] = [];
  for (const w of sorted) {
    const last = out[out.length - 1];
    if (last && Math.abs(last[0].y - w.y) < 2.5) last.push(w);
    else out.push([w]);
  }
  for (const l of out) l.sort((a, b) => a.x - b.x);
  return out;
}

interface Columns {
  caseX: number;
  partiesX: number;
  advocatesX: number;
  remarksX: number;
}

/**
 * Column starts for a page, from where its "SNO" title sits. The titles are
 * centred over their columns, but the data columns start at fixed distances
 * from SNO on every page (the list is one fixed-width table; odd and even
 * pages are only shifted sideways): case +24, parties +161, advocates +292,
 * remarks +423. The bounds below leave a margin either side of those.
 */
function columnsOf(line: Word[]): Columns | null {
  const t = line.map((w) => w.text);
  const sno = line[t.indexOf('SNO')];
  if (!sno || !t.includes('CASE') || !t.includes('PARTIES') || !t.includes('ADVOCATES') || !t.includes('REMARKS'))
    return null;
  return { caseX: sno.x + 16, partiesX: sno.x + 150, advocatesX: sno.x + 282, remarksX: sno.x + 413 };
}

function rowOf(line: Word[], col: Columns): Row {
  const pick = (from: number, to: number) =>
    line
      .filter((w) => w.x >= from && w.x < to)
      .map((w) => w.text)
      .join(' ');
  return {
    sno: pick(-1, col.caseX),
    caseCol: pick(col.caseX, col.partiesX),
    parties: pick(col.partiesX, col.advocatesX),
    advocates: pick(col.advocatesX, col.remarksX),
    remarks: pick(col.remarksX, 10_000),
  };
}

/** Parse the complete cause list from `pdftotext -bbox` output. */
const ROMAN: Record<string, number> = { I: 1, II: 2, III: 3, IV: 4, V: 5, VI: 6 };

/** A board title -> its list, named as the display board names it ("SUPPLEMENTARY-2"). */
export function listKind(title: string): string {
  const t = title.toUpperCase();
  const n = (m: RegExpMatchArray) => (m[1] ? (ROMAN[m[1]] ?? Number(m[1])) || 1 : 1);
  const sup = t.match(/SUPPLEMENTARY\s*BOARD(?:\s*-\s*([IVX]+|\d+)\b)?/);
  if (sup) return `SUPPLEMENTARY-${n(sup)}`;
  const sep = t.match(/SEP[AE]RATE(?:LY)?[A-Z\s]*BOARD(?:\s*-\s*([IVX]+|\d+)\b)?/);
  if (sep) return `SEPARATE-${n(sep)}`;
  if (/OFFICE OBJECTIONS/.test(t)) return 'OFFICE-OBJECTIONS';
  return 'DAILY';
}

/** "HONOURABLE MR. JUSTICE J. C. DOSHI" -> "J. C. Doshi" style title case. */
function titleCase(name: string): string {
  return name
    .toLowerCase()
    .replace(/(^|[\s.(])([a-z])/g, (_, a: string, b: string) => a + b.toUpperCase())
    .replace(/\.(?=[A-Za-z]{2,})/g, '. ') // "J.Shelat" -> "J. Shelat"
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * The bench from the lines above a board's "COURT NO :" line:
 *   HONOURABLE THE ACTING CHIEF JUSTICE MR. JUSTICE MANASH   LIST DATE: ..
 *   RANJAN PATHAK                                            1st Sitting: ..
 *   AND
 *   HONOURABLE MR. JUSTICE NIRZAR S. DESAI
 * -> "Justice Manash Ranjan Pathak and Justice Nirzar S. Desai". Registrars keep their title.
 */
export function benchFrom(lines: string[]): string | null {
  const start = lines.findIndex((l) => /HIGH COURT OF GUJARAT/.test(l));
  const text = lines
    .slice(start + 1)
    .map((l) =>
      l
        .replace(/LIST DATE:.*$/, '')
        .replace(/\d(st|nd|rd|th) Sitting.*$/i, '')
        .replace(/IN THE (DIVISION )?COURT OF/, '')
        .replace(/^\s*AND\s*$/, ' | ')
        .replace(/\b(DAILY|SUPPLEMENTARY|SEPERATE|SEPARATE|OFFICE OBJECTIONS)\b.*$/, '')
        .trim(),
    )
    .filter(Boolean)
    .join(' ');
  const parts = text
    .split(/\s*\|\s*|(?=HONOURABLE)/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => {
      const j = p.match(/JUSTICE\s+(?!.*JUSTICE)(.+)$/);
      if (j) return `Justice ${titleCase(j[1])}`;
      return titleCase(p.replace(/^HONOURABLE\s*/, ''));
    })
    .filter((p) => p.length > 2);
  return parts.length ? parts.join(' and ') : null;
}

/** Put the court room numbers (from the portal's court list) on a parsed list. */
export function withRooms(list: Causelist, rooms: Record<string, string>): Causelist {
  list.rooms = rooms;
  for (const m of list.matters) m.room = rooms[m.court] ?? null;
  return list;
}

/** "Court - 9" -> "9"; special courts ("Special Court - 51") keep their number too. */
export function roomOf(courtname: string): string | null {
  return courtname.match(/(\d+)\s*$/)?.[1] ?? null;
}

export function parseCauselist(html: string, createdAt: string | null = null): Causelist {
  const meta = html.match(/<meta name="CreationDate" content="([^"]+)"/);
  let listDate = '';
  const courts: Record<string, string> = {};
  const matters: Matter[] = [];
  let court = '';
  let coram = '';
  let col: Columns | null = null;
  let board = 0;
  let boardTitle = '';
  let heading = '';
  let current: Matter | null = null;
  let newBoard = false;
  let lastSr = 0;
  let nextList: string | null = null; // a "SUPPLEMENTARY BOARD - II" title seen: the next board is that list
  let list = 'DAILY';

  const judges: Record<string, string> = {};
  for (const words of bboxPages(html)) {
    const pageLines: string[] = [];
    for (const line of lines(words)) {
      const text = line.map((w) => w.text).join(' ');
      pageLines.push(text);
      // A board's first page names its bench above "... COURT NO : 5460".
      const bench = text.match(/COURT NO\s*:\s*(\d{4,6})\b/);
      if (bench && !judges[bench[1]]) {
        const who = benchFrom(pageLines.slice(0, -1));
        if (who) judges[bench[1]] = who;
      }
      const h = text.match(/LIST DATE:\s*(\d\d\/\d\d\/\d{4}).*?CORAM:\s*(.*?)\s*COURT:\s*(\d+)/);
      if (h) {
        listDate ||= h[1];
        if (h[3] !== court) {
          court = h[3];
          board = 0;
          lastSr = 0;
          current = null;
          heading = '';
          nextList = null;
          list = 'DAILY';
        }
        coram = h[2].trim();
        courts[court] = coram;
        continue;
      }
      // The board's title sits on its "COURT NO :" line: DAILY BOARD, SUPPLEMENTARY BOARD - II,
      // SEPERATE BOARD - I, SEPARATELY NOTIFIED BOARD, OFFICE OBJECTIONS BOARD. Its serials start from 1.
      if (/COURT NO\s*:/.test(text)) nextList = listKind(text);
      const c = columnsOf(line);
      if (c) {
        col = c;
        newBoard = true;
        continue;
      }
      if (!court || !col || /^IT CELL\b|Page \d+ of \d+/.test(text)) continue;
      const row = rowOf(line, col);
      const caseM = row.caseCol.match(CASE_AT_START);
      if (/^\d{1,4}$/.test(row.sno) && caseM) {
        const sr = Number(row.sno);
        if (board === 0 || sr < lastSr || (newBoard && sr <= lastSr)) {
          board += 1;
          boardTitle = heading;
          list = board === 1 && !nextList ? 'DAILY' : (nextList ?? `BOARD-${board}`);
          nextList = null;
        }
        newBoard = false;
        lastSr = sr;
        current = {
          court,
          coram,
          judge: null,
          board,
          list,
          room: null,
          boardTitle,
          heading,
          sr,
          caseNo: caseM[1],
          connected: [],
          district: null,
          rows: [row],
        };
        matters.push(current);
        continue;
      }
      // A section heading sits across the middle of the page, never in the advocates or remarks columns alone.
      if (!row.sno && !row.caseCol && line[0].x < col.advocatesX && HEADING.test(text) && !/\d/.test(text)) {
        heading = text.replace(/\s+/g, ' ').trim();
        if (newBoard || board === 0) boardTitle = heading;
        continue;
      }
      if (!current) continue;
      // Lower-court details printed under some matters ("Title- ... Status- ...") are not part of the parties.
      if (/\bTitle-|\bStatus-|Court details/.test(text)) current.closed = true;
      if (current.closed) continue;
      const conn = row.caseCol.match(CASE_AT_START);
      if (conn && !row.sno && conn[1] !== current.caseNo && !current.connected.includes(conn[1]))
        current.connected.push(conn[1]);
      const d = row.caseCol.match(DISTRICT);
      if (d && !current.district) current.district = d[1].trim();
      current.rows.push(row);
    }
  }
  // Never fail quietly: a list with courts but no matters means the layout changed.
  if (Object.keys(courts).length > 0 && matters.length === 0) {
    throw new Error(
      'Could not read the cause list: its layout has changed. Tell the person the list could not be read, and do not guess.',
    );
  }
  for (const m of matters) m.judge = judges[m.court] ?? null;
  return { listDate, createdAt: createdAt ?? meta?.[1] ?? null, courts, judges, rooms: {}, matters };
}

// ─────────────────────────────── Finding an advocate ───────────────────────────────

const norm = (s: string) =>
  s
    .toUpperCase()
    .replace(/[.,]/g, ' ')
    .replace(/\b(MR|MS|MRS|DR|ADV|ADVOCATE|SHRI|SMT)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/**
 * Spellings to look for: what the person gave, plus the usual variants of a
 * first name ("NISHITH"/"NISHIT", without "bhai"/"ben"), and initials
 * ("N P ACHARYA"). A middle initial may be missing in the list too. The other
 * way round (no middle name given, "Dhruvin Bhuptani", while the list prints
 * "DHRUVIN P BHUPTANI") is handled when matching, see namePatterns.
 */
export function nameVariants(names: string[]): string[] {
  const out = new Set<string>();
  for (const raw of names) {
    const n = queryName(raw);
    if (!n) continue;
    out.add(n);
    const parts = n.split(' ');
    if (parts.length < 2) continue;
    const [first, ...rest] = parts;
    const last = rest[rest.length - 1];
    const middle = rest.slice(0, -1);
    const firsts = firstNames(first);
    for (const f of firsts) {
      out.add([f, ...middle, last].join(' '));
      out.add([f, last].join(' '));
      if (middle.length) {
        out.add([f, ...middle.map((x) => x[0]), last].join(' '));
        out.add([f[0], ...middle.map((x) => x[0]), last].join(' '));
      }
    }
  }
  return [...out].filter((v) => v.split(' ').length >= 2);
}

/** A name as typed by a person: "Dhruvin bhai Bhuptani" is DHRUVIN BHUPTANI. */
const queryName = (s: string) =>
  norm(s)
    .replace(/\b(BHAI|BEN|SAHEB|SIR|JI)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** "DHRUVINBHAI" is also DHRUVIN, "RITABEN" also RITA; "NISHITH" also NISHIT, and back. */
function firstNames(first: string): Set<string> {
  const out = new Set([first]);
  const short = first.replace(/(BHAI|BEN)$/, '');
  if (short.length > 2) out.add(short);
  for (const f of [...out]) if (f.length > 3) out.add(f.endsWith('H') ? f.slice(0, -1) : `${f}H`);
  return out;
}

/**
 * What to search the advocates column for. The list nearly always prints a
 * middle initial, and people nearly never say it: with only a first name and
 * a surname, one middle name or up to two initials may stand between them.
 * When a middle name IS given, another one is another person.
 */
function namePatterns(names: string[]): RegExp[] {
  const noMiddle = new Set(names.map(queryName).filter((n) => n.split(' ').length === 2));
  const loose = nameVariants([...noMiddle]);
  const gap = '(?:\\s+[A-Z]{1,2}){0,2}\\s+|\\s+[A-Z]{3,}\\s+';
  const wrap = (body: string) => new RegExp(`(?:^|[^A-Z])(${body})(?![A-Z])`);
  return [
    ...nameVariants(names).map((v) => wrap(v.replace(/ /g, '\\s+'))),
    ...loose.map((v) => {
      const [f, last] = v.split(' ');
      return wrap(`${f}(?:${gap})${last}`);
    }),
  ];
}

/** Advocates printed in the list with the same surname: to offer when a name finds nothing. */
export function similarNames(list: Causelist, names: string[], max = 6): string[] {
  const surnames = new Set(names.map((n) => queryName(n).split(' ').pop()!).filter((s) => s.length > 2));
  const count = new Map<string, number>();
  for (const s of surnames) {
    const re = new RegExp(`(?:^|[^A-Z])((?:[A-Z]+ ){1,2}${s})(?![A-Z])`, 'g');
    for (const m of list.matters)
      for (const hit of norm(m.rows.map((r) => r.advocates).join(' ')).matchAll(re))
        count.set(hit[1], (count.get(hit[1]) ?? 0) + 1);
  }
  return [...count]
    .sort((a, b) => b[1] - a[1])
    .slice(0, max)
    .map(([n]) => n);
}

export interface Hit {
  matter: Matter;
  side: 'petitioner' | 'respondent';
  /** The advocate's name as the list prints it. */
  printed: string;
}

/** The matters an advocate appears in, by any of the given spellings, each once. */
export function findAdvocate(list: Causelist, names: string[]): Hit[] {
  const patterns = namePatterns(names);
  const find = (s: string): string | null => {
    const n = norm(s);
    for (const re of patterns) {
      const m = re.exec(n);
      if (m) return m[1];
    }
    return null;
  };
  const hits: Hit[] = [];
  for (const matter of list.matters) {
    const vs = matter.rows.findIndex((r) => /^V\/S$/.test(r.parties.trim()));
    const petRows = vs < 0 ? matter.rows : matter.rows.slice(0, vs);
    const resRows = vs < 0 ? [] : matter.rows.slice(vs);
    // Advocate names can wrap onto the next line: search each side's column as one text.
    const pet = find(petRows.map((r) => r.advocates).join(' '));
    const res = pet ? null : find(resRows.map((r) => r.advocates).join(' '));
    if (pet) hits.push({ matter, side: 'petitioner', printed: pet });
    else if (res) hits.push({ matter, side: 'respondent', printed: res });
  }
  return hits;
}

/** "PETITIONER vs RESPONDENT", from the party column. */
export function partiesOf(m: Matter): string {
  const pet: string[] = [];
  const res: string[] = [];
  let afterVs = false;
  for (const r of m.rows) {
    const t = r.parties.trim();
    if (!t) continue;
    if (/^V\/S$/.test(t)) {
      afterVs = true;
      continue;
    }
    (afterVs ? res : pet).push(t);
  }
  const join = (a: string[]) => a.join(' ').replace(/\s+/g, ' ').trim();
  return res.length ? `${join(pet)} vs ${join(res)}` : join(pet);
}

/** What the matter is listed for, from the remarks column (e.g. "FOR QUASHING & SET ASIDE FIR/ORDER"). */
export function purposeOf(m: Matter): string {
  return m.rows
    .map((r) => r.remarks.trim())
    .filter((t) => t && !/^Rs\.?\s*[\d.]+$/.test(t))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// ─────────────────────────────── Fetching ───────────────────────────────

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** DD/MM/YYYY for an ISO date (YYYY-MM-DD). */
export const portalDate = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;

/**
 * Download the complete cause list PDF for a date. Null when the court has not
 * published it (yet): the portal then answers with no PDF.
 */
export async function fetchCompleteCauselistPdf(
  isoDate: string,
  fetchImpl: FetchLike = fetch,
): Promise<{ pdf: Buffer; rooms: Record<string, string> } | null> {
  const ua = { 'User-Agent': 'Mozilla/5.0 (Miroflow cause-list reader)' };
  // The portal keeps a session: open it, then load the date's court list, then ask for the PDF.
  const jar = new Map<string, string>();
  const keep = (res: Response) => {
    const raw =
      typeof res.headers.getSetCookie === 'function'
        ? res.headers.getSetCookie()
        : (res.headers.get('set-cookie') ?? '').split(/,(?=\s*\w+=)/);
    for (const c of raw) {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      if (i > 0) jar.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
    }
  };
  const cookie = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  keep(await fetchImpl(`${PORTAL}/`, { headers: ua, signal: AbortSignal.timeout(30_000) }));
  const day = await fetchImpl(`${PORTAL}/GetCauseListData`, {
    method: 'POST',
    headers: { ...ua, 'Content-Type': 'application/x-www-form-urlencoded', Referer: `${PORTAL}/`, Cookie: cookie() },
    body: new URLSearchParams({ listingdate: portalDate(isoDate), dummy: 'Y' }),
    signal: AbortSignal.timeout(60_000),
  });
  keep(day);
  const dayJson = (await day.json().catch(() => null)) as {
    finaldata?: Array<{ ERRORS?: unknown; courtdata?: Array<{ courtcode?: string; courtname?: string }> }>;
  } | null;
  // No courts for the date: the list isn't published (or the court isn't sitting).
  if (!dayJson?.finaldata?.[0] || dayJson.finaldata[0].ERRORS !== undefined || !dayJson.finaldata[0].courtdata?.length)
    return null;
  const rooms: Record<string, string> = {};
  for (const c of dayJson.finaldata[0].courtdata) {
    const room = c.courtname ? roomOf(c.courtname) : null;
    if (c.courtcode && room) rooms[c.courtcode.trim()] = room;
  }
  const body = new URLSearchParams({
    coram: '',
    coramOrder: '',
    sidecode: '',
    listflag: '5',
    courtcode: '0',
    courtroom: 'empty-undefined-undefined',
    listingdate: portalDate(isoDate),
    advocatecodeval: '',
    advocatenameval: '',
    ccinval: '',
    download_token: '',
  });
  const res = await fetchImpl(`${PORTAL}/printBoard`, {
    method: 'POST',
    headers: { ...ua, 'Content-Type': 'application/x-www-form-urlencoded', Referer: `${PORTAL}/`, Cookie: cookie() },
    body,
    signal: AbortSignal.timeout(180_000),
  });
  if (!res.ok) throw new Error(`The High Court portal answered ${res.status}.`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 1000 || buf.subarray(0, 4).toString() !== '%PDF') return null;
  return { pdf: buf, rooms };
}

/** `pdftotext -bbox` (every word with its position), from a buffer. */
export async function pdfWords(pdf: Buffer): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gujhc-'));
  const file = path.join(dir, 'list.pdf');
  try {
    fs.writeFileSync(file, pdf);
    return await new Promise<string>((resolve, reject) =>
      execFile('pdftotext', ['-bbox', file, '-'], { maxBuffer: 64 * 1024 * 1024, timeout: 120_000 }, (err, out) =>
        err ? reject(err) : resolve(out),
      ),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
