/**
 * Gujarat High Court online display board
 * (https://gujarathighcourt.nic.in/boarddisplay): one row per sitting court,
 *   COURT No | CORAM | Sr.No | CASE DETAILS
 * e.g. 5455 | NSK,J | 19 | R/SCA/17115/2026. The page refreshes the table every
 * 60 s. Courts are matched by their number (the cause list gives it for every
 * matter), never by the judges' initials, which are spelled inconsistently
 * ("AS ,J, NMT,J").
 */

export const BOARD_URL = 'https://gujarathighcourt.nic.in/boarddisplay';

export interface BoardRow {
  court: string; // the court ROOM number ("9"), not the cause list's court code (5455)
  coram: string;
  sr: number | null; // null when the court shows no serial ("---", mentioning, rising)
  list: string | null; // which list the serial is on: "DAILY", "SUPPLEMENTARY-1", ... (from "1-SUPPLEMENTARY - 1")
  srText: string;
  details: string;
}

export interface Board {
  date: string | null; // DD/MM/YYYY shown on the board
  rows: BoardRow[];
}

const cellText = (html: string) =>
  html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();

/**
 * Parse the board page. Throws when the page doesn't look like the board at
 * all (site down, error page, layout changed), so a watch can say it couldn't
 * read the board instead of reporting "nothing yet".
 */
export function parseBoard(html: string): Board {
  if (!/Online Display Board/i.test(html) || !/<th[^>]*>\s*<b[^>]*>\s*COURT No/i.test(html)) {
    throw new Error('The High Court display board page could not be read (unexpected page).');
  }
  const date = html.match(/Date\s*::\s*(\d\d\/\d\d\/\d{4})/)?.[1] ?? null;
  const rows: BoardRow[] = [];
  for (const tr of html.matchAll(/<tr[^>]*class=['"]disprow['"][^>]*>([\s\S]*?)<\/tr>/g)) {
    const cells = [...tr[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((c) => cellText(c[1]));
    if (cells.length < 3) continue;
    const [court, coram, srText, details = ''] = cells;
    const n = srText.match(/^\s*(\d{1,4})\b/);
    rows.push({ court: court.trim(), coram, sr: n ? Number(n[1]) : null, list: listOf(srText), srText, details });
  }
  return { date, rows };
}

/**
 * Which list a board serial is on: "14-DAILY" / "3-DAILY - I" -> "DAILY"; "1-SUPPLEMENTARY - 1" or
 * "1-SUPPLEMENTARY" -> "SUPPLEMENTARY-1"; "2-SEPARATELY NOTIFIED" -> "SEPARATE-1"; anything else -> null.
 */
export function listOf(srText: string): string | null {
  const t = srText.toUpperCase();
  const sup = t.match(/SUPPLEMENTARY(?:\s*-\s*(\d+))?/);
  if (sup) return `SUPPLEMENTARY-${sup[1] ?? 1}`;
  const sep = t.match(/SEP[AE]RATE(?:LY)?(?:[A-Z\s]*-\s*(\d+))?/);
  if (sep) return `SEPARATE-${sep[1] ?? 1}`;
  if (/DAILY/.test(t)) return 'DAILY';
  return null;
}

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export async function fetchBoard(fetchImpl: FetchLike = fetch): Promise<Board> {
  const res = await fetchImpl(`${BOARD_URL}?nocache=${Date.now()}`, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Miroflow board watch)', 'Cache-Control': 'no-cache', Pragma: 'no-cache' },
    signal: AbortSignal.timeout(25_000),
  });
  if (!res.ok) throw new Error(`The High Court display board answered ${res.status}.`);
  return parseBoard(await res.text());
}

/** Today's date in India as DD/MM/YYYY (the board's format). */
export function istBoardDate(now: Date): string {
  const d = new Date(now.getTime() + 330 * 60_000).toISOString();
  return `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}`;
}

/** "RTV J, MJSJ" typed in chat: one code per judge, no space before the J. */
export const joinJudgeCodes = (s: string) => s.replace(/\b([A-Za-z]{2,6})\.?\s+J\b\.?/gi, '$1J');

/**
 * The court a judge sits in now, by the short code advocates use ("RTVJ",
 * "MJS J", "AS") or initials of a name the board prints in full ("BDK").
 * Throws when it fits no court or more than one: never guess a court.
 */
export function courtOfJudge(rows: BoardRow[], code: string): string {
  const letters = (s: string) => s.toUpperCase().replace(/[^A-Z]/g, '');
  const want = letters(code);
  const fits = rows.filter((r) =>
    r.coram.split(',').some((part) => {
      const words = part
        .trim()
        .split(/[\s.]+/)
        .filter(Boolean);
      const name = letters(part);
      if (!name || name === 'J' || name === 'ACJ' || name === 'CJ') return false;
      const aliases = words.length > 1 ? [name, words.map((w) => letters(w)[0] ?? '').join('')] : [name];
      return aliases.some((a) => a.length > 1 && (a === want || `${a}J` === want));
    }),
  );
  const show = (list: BoardRow[]) => list.map((r) => `Court ${r.court} (${r.coram})`).join(', ');
  if (fits.length === 1) return fits[0].court;
  if (fits.length > 1)
    throw new Error(
      `"${code}" is on more than one bench today: ${show(fits)}. Ask which one, or use the court number.`,
    );
  throw new Error(`No bench on the board matches "${code}". Benches now: ${show(rows)}.`);
}
