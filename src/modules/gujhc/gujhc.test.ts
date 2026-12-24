import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { courtOfJudge, joinJudgeCodes, listOf, parseBoard, type Board } from './board.js';
import {
  benchFrom,
  findAdvocate,
  listKind,
  nameVariants,
  parseCauselist,
  partiesOf,
  purposeOf,
  similarNames,
} from './causelist.js';
import { noticesMessage, parseNotices } from './notices.js';
import {
  evaluate,
  listMessage,
  loadState,
  nextCourtDay,
  saveState,
  summary,
  tick,
  withRetry,
  type Follow,
  type Watch,
} from './watch.js';

// ─────────────────────────────── A cause list in the PDF's real layout ───────────────────────────────

/** One printed line: words at x positions (relative to the page's SNO column). */
type L = Array<[number, string]>;

function page(shift: number, court: string, coram: string, lines: L[]): string {
  const sno = 24 + shift;
  let y = 32;
  const words: string[] = [];
  const put = (x: number, text: string) => {
    for (const [i, w] of text.split(' ').entries())
      words.push(
        `<word xMin="${(x + i * 30).toFixed(2)}" yMin="${y.toFixed(2)}" xMax="${(x + i * 30 + 20).toFixed(2)}" yMax="${(y + 8).toFixed(2)}">${w.replace(/&/g, '&amp;')}</word>`,
      );
  };
  put(38 + shift, `LIST DATE: 15/12/2026`);
  put(280, `CORAM: ${coram}`);
  put(462, `COURT: ${court}`);
  y += 12;
  put(sno, 'SNO');
  put(78 + shift, 'CASE DETAILS');
  put(203 + shift, 'NAME OF PARTIES');
  put(328 + shift, 'NAME OF ADVOCATES');
  put(474 + shift, 'REMARKS');
  for (const line of lines) {
    y += 10;
    for (const [dx, text] of line) put(sno + dx, text);
  }
  return `<page width="595" height="842">\n${words.join('\n')}\n</page>`;
}

// column offsets from SNO, as in the real list
const SNO = -2;
const CASE = 24;
const PARTY = 161;
const ADV = 292;
const REM = 423;

const LIST = `<html><head><meta name="CreationDate" content="2026-12-14T21:11:37+05:30"/></head><body><doc>
${page(0, '5455', 'NSK,J', [
  [[250, 'URGENT MATTER - ON THE TOP OF THE BOARD']],
  [
    [SNO, '1'],
    [CASE, 'R/SCA/990/2026'],
    [PARTY, 'JAYKUMAR NATHALAL'],
    [ADV, 'ADITYA A GUPTA 1'],
  ],
  [
    [CASE, '(RAJKOT)'],
    [PARTY, 'DAMANI'],
  ],
  [[PARTY, 'V/S']],
  [
    [PARTY, 'STATE OF GUJARAT'],
    [ADV, 'GOVERNMENT PLEADER 1'],
  ],
  [[200, 'FRESH MATTERS']],
  [
    [SNO, '2'],
    [CASE, 'R/CR.MA/2669/2020'],
    [PARTY, 'PRABHUBHAI'],
    [ADV, 'MR.ADITYA J PANDYA 1-'],
    [REM, 'FOR QUASHING &'],
  ],
  [
    [CASE, '(KACHCHH)'],
    [PARTY, 'KAIYANABHAI PARMAR &'],
    [ADV, '4'],
    [REM, 'SET ASIDE'],
  ],
  [
    [PARTY, 'ORS.'],
    [ADV, 'NISHITH P'],
    [REM, 'FIR/ORDER'],
  ],
  [[ADV, 'ACHARYA 1-4']],
  [[PARTY, 'V/S']],
  [
    [PARTY, 'STATE OF GUJARAT &'],
    [ADV, 'PUBLIC PROSECUTOR 1'],
  ],
  [
    [PARTY, 'ANR.'],
    [ADV, 'NOTICE SERVED 5'],
  ],
])}
${page(30, '5455', 'NSK,J', [
  [
    [SNO, '3'],
    [CASE, 'R/CA/5096/2025'],
    [PARTY, 'DECD MADHAVJIBHAI'],
    [ADV, 'MR P K SHAH 1'],
    [REM, 'FOR CONDONATION'],
  ],
  [
    [CASE, 'F/SA/21795/2025'],
    [PARTY, 'BARVALIYA & ORS.'],
  ],
  [[PARTY, 'V/S']],
  [
    [PARTY, 'HEIRS OF NARANBHAI'],
    [ADV, 'NISHIT P. ACHARYA'],
  ],
  [
    [CASE, 'CR-I/1121/2023 - THANGADH POLICE STATION'],
    [PARTY, 'Title- KIRTIKUMAR V/s STATE'],
  ],
  [[PARTY, 'Court details COURT, AMRELI']],
])}
${page(0, '5455', 'NSK,J', [
  [[60, 'SUPPLEMENTARY BOARD - I COURT NO : C WING - FIRST FLOOR COURT ROOM NO: 3']],
  [[200, 'FRESH MATTERS']],
  [
    [SNO, '1'],
    [CASE, 'F/SCA/38177/2026'],
    [PARTY, 'GURUDEV ENTERPRISE'],
    [ADV, 'N P ACHARYA 1'],
  ],
  [[PARTY, 'V/S']],
  [[PARTY, 'UNION OF INDIA']],
])}
${page(30, '5468', 'MJS,J', [
  [
    [SNO, '108'],
    [CASE, 'R/SCA/15280/2025'],
    [PARTY, 'LH OF LATE DIWALIBEN'],
    [ADV, 'NISHITH P PATEL 1'],
  ],
  [[PARTY, 'V/S']],
  [[PARTY, 'SHIVABHAI RATHOD']],
])}
</doc></body></html>`;

describe('judge codes', () => {
  const rows = [
    ['2', 'AS ,J,NMT,J'],
    ['3', 'BHARGAV D. KARIA, J,HMP,J'],
    ['1', 'MRP,ACJ,NSD,J'],
    ['51', 'BHARGAV D. KARIA, J,NSD,J'],
    ['15', 'MRM,J'],
    ['22', 'MJS,J'],
    ['24', 'RTV,J'],
  ].map(([court, coram]) => ({ court, coram, sr: null, list: null, srText: '', details: '' }));

  it('finds the court from the code an advocate types', () => {
    for (const [code, court] of [
      ['RTVJ', '24'],
      ['rtv j', '24'],
      ['MJSJ', '22'],
      ['Mrmj', '15'],
      ['AS J', '2'],
      ['HMP', '3'],
    ])
      expect(courtOfJudge(rows, code), code).toBe(court);
    expect(joinJudgeCodes('RTV J/24, MJSJ/54')).toBe('RTVJ/24, MJSJ/54');
  });

  it('never guesses: two benches or none is an error', () => {
    expect(() => courtOfJudge(rows, 'NSDJ')).toThrow('more than one bench');
    expect(() => courtOfJudge(rows, 'BDKJ')).toThrow('more than one bench');
    expect(() => courtOfJudge(rows, 'XYZJ')).toThrow('No bench');
  });
});

describe('complete cause list', () => {
  const list = parseCauselist(LIST);

  it('reads courts, boards, serials, case numbers and districts', () => {
    expect(list).toMatchObject({
      listDate: '15/12/2026',
      createdAt: '2026-12-14T21:11:37+05:30',
      courts: { '5455': 'NSK,J', '5468': 'MJS,J' },
    });
    expect(list.matters.map((m) => [m.court, m.board, m.sr, m.caseNo])).toEqual([
      ['5455', 1, 1, 'R/SCA/990/2026'],
      ['5455', 1, 2, 'R/CR.MA/2669/2020'],
      ['5455', 1, 3, 'R/CA/5096/2025'],
      ['5455', 2, 1, 'F/SCA/38177/2026'], // a second board of the same court, numbered from 1
      ['5468', 1, 108, 'R/SCA/15280/2025'],
    ]);
    expect(list.matters[1]).toMatchObject({ district: 'KACHCHH', heading: 'FRESH MATTERS', list: 'DAILY' });
    expect(list.matters[3]).toMatchObject({ list: 'SUPPLEMENTARY-1', sr: 1 });
    expect(list.matters[2].connected).toEqual(['F/SA/21795/2025']);
  });

  it('finds an advocate by every spelling, on either side, with the name wrapped across lines; not a namesake', () => {
    const hits = findAdvocate(list, ['Nishith P Acharya']);
    expect(hits.map((h) => [h.matter.court, h.matter.board, h.matter.sr, h.side])).toEqual([
      ['5455', 1, 2, 'petitioner'], // "NISHITH P" / "ACHARYA 1-4" on two lines
      ['5455', 1, 3, 'respondent'], // "NISHIT P. ACHARYA"
      ['5455', 2, 1, 'petitioner'], // "N P ACHARYA"
    ]);
    expect(nameVariants(['Nishith P Acharya'])).toEqual(
      expect.arrayContaining(['NISHITH P ACHARYA', 'NISHIT P ACHARYA', 'N P ACHARYA', 'NISHITH ACHARYA']),
    );
  });

  it('finds the advocate without the middle initial, as people say the name', () => {
    const want = findAdvocate(list, ['Nishith P Acharya']).map((h) => h.matter.caseNo);
    for (const n of ['Nishith Acharya', 'Nishithbhai Acharya', 'nishith bhai acharya', 'Adv. Nishith Acharya'])
      expect(
        findAdvocate(list, [n]).map((h) => h.matter.caseNo),
        n,
      ).toEqual(expect.arrayContaining(want.slice(0, 2)));
    expect(findAdvocate(list, ['Nishith Acharya'])[0].printed).toBe('NISHITH P ACHARYA');
    expect(findAdvocate(list, ['Nishith K Acharya'])).toEqual([]); // another middle initial is another person
  });

  it('offers the names in the list instead of a bare "no matters"', () => {
    expect(similarNames(list, ['Ramesh Acharya'])).toContain('NISHITH P ACHARYA');
    expect(listMessage(['Ramesh Acharya'], '2026-12-24', list, [])).toContain('NISHITH P ACHARYA');
  });

  it('tries the High Court site again when a request drops', async () => {
    let n = 0;
    const flaky = async () => {
      if (++n < 3) throw new Error('fetch failed');
      return 'ok';
    };
    expect(await withRetry(flaky, 3, 0)).toBe('ok');
    n = 0;
    await expect(withRetry(flaky, 2, 0)).rejects.toThrow('fetch failed');
  });

  it('gives clean parties and purpose; lower-court lines and remarks stay out', () => {
    const [first, second] = findAdvocate(list, ['Nishith P Acharya']);
    expect(partiesOf(first.matter)).toBe('PRABHUBHAI KAIYANABHAI PARMAR & ORS. vs STATE OF GUJARAT & ANR.');
    expect(purposeOf(first.matter)).toBe('FOR QUASHING & SET ASIDE FIR/ORDER');
    expect(partiesOf(second.matter)).toBe('DECD MADHAVJIBHAI BARVALIYA & ORS. vs HEIRS OF NARANBHAI');
  });

  it('fails loudly when the layout is not understood, instead of finding nothing', () => {
    const broken = LIST.replace(/>SNO</g, '>NO<');
    expect(() => parseCauselist(broken)).toThrow('Could not read the cause list');
  });
});

// ─────────────────────────────── The display board ───────────────────────────────

const boardHtml = (date: string, rows: Array<[string, string, string, string]>) =>
  `<h2 class="block-title">Online Display Board</h2><table><tr><td> Date :: ${date}</td></tr></table><table border="1"><tr><th><b style="color:#ffffff;">COURT No</b></th></tr>` +
  rows
    .map(([c, j, s, d]) => `<tr class='disprow' ><td>${c}</td><td>${j}</td><td>${s}</td><td>${d}</td></tr>`)
    .join('') +
  '</table>';

describe('bench names and list kinds', () => {
  it("reads the bench in full from a board's first page, two judges or one, registrars too", () => {
    expect(
      benchFrom([
        'FIRST PAGE',
        'HIGH COURT OF GUJARAT',
        'IN THE DIVISION COURT OF',
        'HONOURABLE THE ACTING CHIEF JUSTICE MR. JUSTICE MANASH LIST DATE: 15/12/2026',
        'RANJAN PATHAK 1st Sitting:11:00 AM - 01:45 PM',
        'AND 2nd Sitting:02:30 PM - 05:00 PM',
        'HONOURABLE MR. JUSTICE NIRZAR S. DESAI',
      ]),
    ).toBe('Justice Manash Ranjan Pathak and Justice Nirzar S. Desai');
    expect(
      benchFrom([
        'HIGH COURT OF GUJARAT',
        'LIST DATE: 15/12/2026',
        'IN THE COURT OF 1st Sitting:11:00 AM',
        'HONOURABLE MR.JUSTICE MAULIK J.SHELAT',
      ]),
    ).toBe('Justice Maulik J. Shelat');
    expect(
      benchFrom(['HIGH COURT OF GUJARAT', 'IN THE COURT OF 1st Sitting:11:00 AM', 'ADDITIONAL REGISTRAR (JUDICIAL)']),
    ).toBe('Additional Registrar (Judicial)');
  });

  it('names each board the way the display board does', () => {
    expect(listKind('DAILY BOARD COURT NO : 5447')).toBe('DAILY');
    expect(listKind('DAILY BOARD NO. I COURT NO : 5447')).toBe('DAILY');
    expect(listKind('SUPPLEMENTARY BOARD- II COURT NO : 5470')).toBe('SUPPLEMENTARY-2');
    expect(listKind('SUPPLEMENTARY BOARD COURT NO : 5470')).toBe('SUPPLEMENTARY-1');
    expect(listKind('SEPERATE BOARD - I COURT NO : 5460')).toBe('SEPARATE-1');
    expect(listKind('SEPARATELY NOTIFIED BOARD COURT NO : 5460')).toBe('SEPARATE-1');
    expect(listKind('OFFICE OBJECTIONS BOARD COURT NO :')).toBe('OFFICE-OBJECTIONS');
    expect(
      ['14-DAILY', '3-DAILY - I', '1-SUPPLEMENTARY - 1', '1-SUPPLEMENTARY', '2-SEPARATELY NOTIFIED', '4--'].map(listOf),
    ).toEqual(['DAILY', 'DAILY', 'SUPPLEMENTARY-1', 'SUPPLEMENTARY-1', 'SEPARATE-1', null]);
  });
});

describe('display board', () => {
  it('reads court, bench and serial per row', () => {
    const b = parseBoard(
      boardHtml('15/12/2026', [
        // As the live board shows it: COURT No is the court room, the serial carries its list.
        ['9', 'NSK,J', '19-DAILY', 'R/SCA/17115/2026'],
        ['8', 'VDN,J', '1-SUPPLEMENTARY - 1', 'R/SCA/18773/2026'],
        ['', 'DNR,J', '---', 'MENTIONING'],
      ]),
    );
    expect(b).toEqual({
      date: '15/12/2026',
      rows: [
        { court: '9', coram: 'NSK,J', sr: 19, list: 'DAILY', srText: '19-DAILY', details: 'R/SCA/17115/2026' },
        {
          court: '8',
          coram: 'VDN,J',
          sr: 1,
          list: 'SUPPLEMENTARY-1',
          srText: '1-SUPPLEMENTARY - 1',
          details: 'R/SCA/18773/2026',
        },
        { court: '', coram: 'DNR,J', sr: null, list: null, srText: '---', details: 'MENTIONING' },
      ],
    });
  });
  it('refuses a page that is not the board', () => {
    expect(() => parseBoard('<html>Service Unavailable</html>')).toThrow('could not be read');
  });
});

// ─────────────────────────────── Watches ───────────────────────────────

const at = (hhmm: string, day = '2026-12-15') => new Date(`${day}T${hhmm}:00+05:30`);
const board = (rows: Array<[string, number] | [string, number, string]>, date = '15/12/2026'): Board => ({
  date,
  rows: rows.map(([court, sr, list = 'DAILY']) => ({
    court,
    coram: 'NSK,J',
    sr,
    list,
    srText: `${sr}-${list}`,
    details: '',
  })),
});

function watch(over: Partial<Watch> = {}): Watch {
  return {
    id: 'w1',
    agentGroupId: 'ag',
    destination: 'whatsapp-mg1',
    date: '2026-12-15',
    from: '11:00',
    to: '17:00',
    mention: '@919999900000',
    items: [{ court: '5455', sr: 22, caseNo: 'R/SCA/17115/2026', before: [10, 5], at: [], fired: [] }],
    createdAt: '',
    failures: 0,
    noticed: [],
    ...over,
  };
}

describe('board watch alerts', () => {
  it('10 away, then 5 away, then reached: each once', () => {
    const w = watch();
    expect(evaluate(w, board([['5455', 11]]), at('12:00')).lines).toEqual([]);
    expect(evaluate(w, board([['5455', 12]]), at('12:10')).lines).toEqual([
      'Court 5455 (NSK,J) is at Sr 12: your matter Sr 22 (R/SCA/17115/2026) is 10 away.',
    ]);
    expect(evaluate(w, board([['5455', 13]]), at('12:12')).lines).toEqual([]);
    expect(evaluate(w, board([['5455', 17]]), at('12:30')).lines).toEqual([
      'Court 5455 (NSK,J) is at Sr 17: your matter Sr 22 (R/SCA/17115/2026) is 5 away.',
    ]);
    expect(evaluate(w, board([['5455', 22]]), at('12:50')).lines).toEqual([
      'Court 5455 (NSK,J) is at Sr 22: your matter Sr 22 (R/SCA/17115/2026) is being called now.',
    ]);
    expect(evaluate(w, board([['5455', 25]]), at('13:00')).lines).toEqual([]);
  });

  it('a jump straight past the 10 mark to 3 away is one message, not two', () => {
    const w = watch();
    expect(evaluate(w, board([['5455', 19]]), at('12:00')).lines).toEqual([
      'Court 5455 (NSK,J) is at Sr 19: your matter Sr 22 (R/SCA/17115/2026) is 3 away.',
    ]);
    expect(evaluate(w, board([['5455', 20]]), at('12:02')).lines).toEqual([]);
  });

  it('thresholds crossed together are one line ("crossed 5 and 10")', () => {
    const w = watch({ items: [{ court: '5464', sr: 0, before: [], at: [5, 10], fired: [] }] });
    expect(evaluate(w, board([['5464', 11]]), at('13:30')).lines).toEqual([
      'Court 5455 (NSK,J) has crossed Sr 5 and 10: now at Sr 11.'.replace('5455', '5464'),
    ]);
  });

  it("the court's other list says nothing about a matter; the matching list does", () => {
    const w = watch({
      items: [
        { court: '9', list: 'SUPPLEMENTARY-1', sr: 14, caseNo: 'F/SCA/38177/2026', before: [10, 5], at: [], fired: [] },
      ],
    });
    expect(evaluate(w, board([['9', 40, 'DAILY']]), at('12:00')).lines).toEqual([]); // the daily list's Sr 40
    expect(evaluate(w, board([['9', 4, 'SUPPLEMENTARY-1']]), at('15:00')).lines).toEqual([
      'Court 9 (NSK,J) is at Sr 4 of supplementary 1: your matter Sr 14 of supplementary 1 (F/SCA/38177/2026) is 10 away.',
    ]);
  });

  it('a court not on the board sends nothing; the summary says it never showed', () => {
    const w = watch();
    evaluate(w, board([['5447', 40]]), at('12:00'));
    expect(summary(w)).toContain(
      'Court 5455, Sr 22 (R/SCA/17115/2026): the court did not show a serial on the board today.',
    );
  });
});

describe('the host tick', () => {
  let dir: string;
  let sent: string[];
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gujhc-'));
    sent = [];
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  const send = async (_g: string, _d: string, text: string) => {
    sent.push(text);
    return true;
  };

  it('checks every 2 minutes in the window, tags the advocate, and reports at the end', async () => {
    saveState({ watches: [watch()], follows: [], notices: [] }, dir);
    await tick({ now: at('10:58'), readBoard: async () => board([['5455', 12]]), send }, dir);
    expect(sent).toEqual([]); // before the window
    await tick({ now: at('12:00'), readBoard: async () => board([['5455', 12]]), send }, dir);
    expect(sent).toEqual([
      '@919999900000 Board update, 12:00 PM:\n- Court 5455 (NSK,J) is at Sr 12: your matter Sr 22 (R/SCA/17115/2026) is 10 away.',
    ]);
    await tick({ now: at('12:01'), readBoard: async () => board([['5455', 18]]), send }, dir);
    expect(sent).toHaveLength(1); // not yet 2 minutes since the last check
    await tick({ now: at('17:05'), readBoard: async () => board([]), send }, dir);
    expect(sent.at(-1)).toContain('Board watch for Tue, 15 Dec has ended.');
    expect(sent.at(-1)).toContain('last seen at Sr 12 at 12:00 PM');
  });

  it('--every sends where the court is at that interval, with the alerts', async () => {
    saveState({ watches: [{ ...watch(), every: 10 }], follows: [], notices: [] }, dir);
    await tick({ now: at('11:00'), readBoard: async () => board([['5455', 2]]), send }, dir);
    expect(sent).toEqual(['@919999900000 Board update, 11:00 AM:\n- Court 5455 (NSK,J): at Sr 2, your matter Sr 22']);
    await tick({ now: at('11:02'), readBoard: async () => board([['5455', 3]]), send }, dir);
    expect(sent).toHaveLength(1); // checked, nothing to alert, status not due
    await tick({ now: at('11:10'), readBoard: async () => board([['5455', 4]]), send }, dir);
    expect(sent.at(-1)).toContain('Court 5455 (NSK,J): at Sr 4, your matter Sr 22');
  });

  it('a notice watch sends each new notice once, never the ones already there', async () => {
    const n = (t: string) => ({ title: t, url: `https://x/${t}.pdf` });
    saveState(
      {
        watches: [],
        follows: [],
        notices: [
          {
            id: 'n1',
            agentGroupId: 'g',
            destination: 'd',
            from: '07:00',
            to: '22:00',
            days: [0, 1, 2, 3, 4, 5, 6],
            seen: ['https://x/old.pdf'],
            createdAt: '',
            failures: 0,
          },
        ],
      },
      dir,
    );
    let page = [n('old')];
    const readNotices = async () => page;
    await tick({ now: at('11:00'), readNotices, send }, dir);
    expect(sent).toEqual([]);
    page = [n('Special Court on 16.12.2026'), n('old')];
    await tick({ now: at('11:15'), readNotices, send }, dir);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('*Special Court on 16.12.2026*');
    await tick({ now: at('11:30'), readNotices, send }, dir);
    await tick({ now: at('11:45'), readNotices, send }, dir);
    expect(sent).toHaveLength(1); // never twice
    await tick({ now: at('23:00'), readNotices: async () => [n('late'), ...page], send }, dir);
    expect(sent).toHaveLength(1); // outside its hours
  });

  it('says once when the board cannot be read, and again when it is back', async () => {
    saveState({ watches: [watch()], follows: [], notices: [] }, dir);
    const fail = async () => {
      throw new Error('The High Court display board answered 503.');
    };
    for (const t of ['11:00', '11:02', '11:04', '11:06', '11:08'])
      await tick({ now: at(t), readBoard: fail, send }, dir);
    expect(sent).toEqual([
      "I can't read the High Court display board right now (The High Court display board answered 503.). I'll keep checking and tell you as soon as it's back.",
    ]);
    await tick({ now: at('11:10'), readBoard: async () => board([['5455', 2]]), send }, dir);
    expect(sent.at(-1)).toBe('The High Court display board is readable again; the watch is running.');
  });

  it("an old day's board triggers no alerts, and says so once an hour in", async () => {
    saveState({ watches: [watch()], follows: [], notices: [] }, dir);
    const stale = async () => board([['5455', 20]], '12/12/2026');
    await tick({ now: at('11:00'), readBoard: stale, send }, dir);
    expect(sent).toEqual([]);
    await tick({ now: at('12:02'), readBoard: stale, send }, dir);
    expect(sent).toEqual([
      "The High Court display board still shows 12/12/2026, not today. Court may not have started; I'm still watching.",
    ]);
  });
});

describe('daily routine', () => {
  let dir: string;
  let sent: string[];
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gujhc-'));
    sent = [];
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  const send = async (_g: string, _d: string, text: string) => {
    sent.push(text);
    return true;
  };
  const follow = (): Follow => ({
    id: 'f1',
    agentGroupId: 'ag',
    destination: 'whatsapp-mg1',
    names: ['Nishith P Acharya'],
    before: [10, 5],
    from: '11:00',
    to: '17:00',
    runAt: '19:00',
    done: [],
    createdAt: '',
  });

  it('Friday evening reads Monday, posts the matters and sets the alerts', async () => {
    expect(nextCourtDay('2026-12-11')).toBe('2026-12-14'); // Friday -> Monday
    saveState({ watches: [], follows: [follow()], notices: [] }, dir);
    const asked: string[] = [];
    const readList = async (d: string) => {
      asked.push(d);
      return parseCauselist(LIST);
    };
    await tick({ now: at('18:59', '2026-12-11'), readList, send }, dir);
    expect(asked).toEqual([]);
    await tick({ now: at('19:00', '2026-12-11'), readList, send }, dir);
    expect(asked).toEqual(['2026-12-14']);
    expect(sent[0]).toContain('Nishith P Acharya: 3 matters on Mon, 14 Dec');
    expect(sent[0]).toContain('Court 5455 - NSK,J - Sr 2 - R/CR.MA/2669/2020');
    expect(sent[0]).toContain('Sr 1 (supplementary 1)');
    expect(sent[1]).toContain('Board alerts are set for Mon, 14 Dec');
    const s = loadState(dir);
    expect(s.watches).toHaveLength(1);
    expect(s.watches[0]).toMatchObject({ date: '2026-12-14', from: '11:00', to: '17:00' });
    expect(s.watches[0].items.map((i) => `${i.court}/${i.board}/${i.sr}`)).toEqual([
      '5455/1/2',
      '5455/1/3',
      '5455/2/1',
    ]);
    // Not again the same evening.
    await tick({ now: at('19:30', '2026-12-11'), readList, send }, dir);
    expect(asked).toHaveLength(1);
  });

  it('a list not out yet: retries quietly, says so once at 10 PM, gives up at 9:30 AM on the day', async () => {
    saveState({ watches: [], follows: [follow()], notices: [] }, dir);
    const none = async () => null;
    await tick({ now: at('19:00', '2026-12-15'), readList: none, send }, dir);
    await tick({ now: at('19:31', '2026-12-15'), readList: none, send }, dir);
    expect(sent).toEqual([]);
    await tick({ now: at('22:05', '2026-12-15'), readList: none, send }, dir);
    expect(sent).toEqual([
      "The High Court has not published the cause list for Wed, 16 Dec yet. I'll keep checking and send Nishith P Acharya's matters as soon as it's out.",
    ]);
    await tick({ now: at('22:40', '2026-12-15'), readList: none, send }, dir);
    expect(sent).toHaveLength(1);
    await tick({ now: at('09:31', '2026-12-16'), readList: none, send }, dir);
    expect(sent.at(-1)).toBe(
      'The High Court has not published a cause list for Wed, 16 Dec (a holiday, or not sitting). No board alerts for that day.',
    );
  });
});

describe('High Court notices page', () => {
  it('reads titles and links in page order, once each', () => {
    const html = `<div id="block-miscnotification-miscnotification"><div class="sep"><span><a href="https://gujarathighcourt.nic.in/hccms/sites/default/files/miscnotifications/Notice regarding Special Court on 16.12.2026.pdf" target="_blank">Notice regarding Special Court on 16.12.2026.</a></span></div>
      <div class="sep"><span><a href="/hccms/sites/default/files/miscnotifications/Notice regarding non availability of Hon'ble Mr. Justice X on 15.12.2026.pdf">Notice regarding non availability of Hon&#039;ble Mr. Justice X on 15.12.2026.</a></span></div>
      <div class="sep"><span><a href="https://gujarathighcourt.nic.in/hccms/sites/default/files/miscnotifications/Notice regarding Special Court on 16.12.2026.pdf">dup</a></span></div></div>`;
    const list = parseNotices(html);
    expect(list).toHaveLength(2);
    expect(list[0].title).toBe('Notice regarding Special Court on 16.12.2026');
    expect(list[0].url).toBe(
      'https://gujarathighcourt.nic.in/hccms/sites/default/files/miscnotifications/Notice%20regarding%20Special%20Court%20on%2016.12.2026.pdf',
    );
    expect(list[1].url).toContain("Hon'ble%20Mr.%20Justice%20X%20on%2015.12.2026.pdf");
    expect(list[1].title).toBe("Notice regarding non availability of Hon'ble Mr. Justice X on 15.12.2026");
    expect(() => parseNotices('<html>nothing</html>')).toThrow(/layout/);
    expect(noticesMessage(list.slice(0, 1), '@91999')).toContain('@91999 A new notice has been uploaded');
  });
});
