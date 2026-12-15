/**
 * Gujarat High Court "Misc. Notifications": judge not available, special court,
 * late or single sitting, vacation notices. The page
 * (https://gujarathighcourt.nic.in/miscnotifications) lists every notice,
 * newest first, each a link to its PDF:
 *   <div class="sep"><span><a href=".../miscnotifications/Notice regarding ... .pdf">Notice regarding ...</a></span></div>
 * Read without a captcha. Notices are told apart by their link.
 */
export const NOTICES_URL = 'https://gujarathighcourt.nic.in/miscnotifications';

export interface Notice {
  title: string;
  url: string;
}

const text = (s: string) =>
  s
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** The notices on the page, newest first. Throws if the page has none (its layout changed). */
export function parseNotices(html: string): Notice[] {
  const block = html.indexOf('block-miscnotification');
  const body = block >= 0 ? html.slice(block) : html;
  const seen = new Set<string>();
  const out: Notice[] = [];
  // The quote that opens href closes it: links contain apostrophes ("Hon'ble").
  for (const m of body.matchAll(
    /<a\s[^>]*?href=(["'])((?:(?!\1).)*miscnotifications\/(?:(?!\1).)+)\1[^>]*>([\s\S]*?)<\/a>/gi,
  )) {
    const href = m[2].replace(/&amp;/g, '&');
    let url: string;
    try {
      url = encodeURI(decodeURI(href.startsWith('http') ? href : `https://gujarathighcourt.nic.in${href}`));
    } catch {
      continue;
    }
    const title = text(m[3]).replace(/\.$/, '');
    if (!title || seen.has(url)) continue;
    seen.add(url);
    out.push({ title, url });
  }
  if (out.length === 0) throw new Error('Could not read the High Court notices page: its layout has changed.');
  return out;
}

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export async function fetchNotices(fetchImpl: FetchLike = fetch): Promise<Notice[]> {
  const res = await fetchImpl(`${NOTICES_URL}?nocache=${Date.now()}`, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Miroflow notices)', 'Cache-Control': 'no-cache', Pragma: 'no-cache' },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`The High Court notices page answered ${res.status}.`);
  return parseNotices(await res.text());
}

/** One WhatsApp message for new notices (the format customers asked for). */
export function noticesMessage(notices: Notice[], mention?: string): string {
  const head = notices.length === 1 ? '📢 *Gujarat HC new notice*' : `📢 *Gujarat HC: ${notices.length} new notices*`;
  const intro = `${mention ? `${mention} ` : ''}${notices.length === 1 ? 'A new notice has' : 'New notices have'} been uploaded on the Gujarat High Court website:`;
  const items = notices.map((n) => `• *${n.title}*\n${n.url}`).join('\n\n');
  return `${head}\n\n${intro}\n\n${items}\n\n_Source: gujarathighcourt.nic.in_`;
}
