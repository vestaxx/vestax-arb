// highvalue.ts - "HIGH VALUE" player props: finds Polymarket props that are priced at least 10% below what a sportsbook's odds say they are worth.
//
// How it works (every few minutes, pre-game only):
//   1. For each NBA / NFL game that Polymarket lists and Goated also has, fetch ALL of Goated's markets for that game and read every player prop that has an Over and an Under
//      (points, rebounds, assists, threes; passing / rushing / receiving yards, receptions, passing touchdowns).
//   2. Remove the sportsbook's margin from the Over/Under pair -> the book's fair chance that the player goes Over ("fair").
//   3. Find the Polymarket market for the same player, stat and number ("Jalen Brunson 25+ points" is the same bet as Over 24.5) and read its real buy price and depth.
//   4. value = fair / (price + Polymarket's fee) - 1.  YES is compared with Over, NO with Under.  Anything at or above HV_MIN_EDGE (10%) is listed on /hv and sent to your phone.
//   Everything at or above HV_LOG_EDGE (3%) is also written to the hv_log table and settled later from Polymarket's own result, so we can see whether the big edges really win.
// Buying is OFF unless HV_BUY_ON=1. A buy re-reads the price first and refuses if the value has shrunk below HV_BUY_MIN_EDGE.
//
// ONE sportsbook's price is not the truth. Big gaps are often an injury, a stale line or a mismatched player, so anything above HV_SUSPECT_EDGE is marked "CHECK" on the page.

type Deps = {
  sql: any;
  pm: any;
  gt: (path: string, attempt?: number, tries?: number, hi?: boolean) => Promise<any>;
  getGames: () => any[];                        // Polymarket games the scanner already lists (pmGames + pmNameGames)
  pmSideNames: (g: any) => [string, string] | null;
  matchName: (g: any) => { ge: any; lid: string; sid: string; why?: string } | null;
  nameToks: (x: string) => string[];
  ntfy: (title: string, body: string, priority?: string, click?: string | null, actions?: string) => Promise<boolean>;
  pageUrl: string;
  fee: (p: number) => number;                   // Polymarket's taker fee per share at this price
  tradeOn: () => boolean;
  placeBuy: (slug: string, long: boolean, cash: number, p0: number, bips: number) => Promise<any>;
  pmSettlementValue: (slug: string) => Promise<number | null>;
};

const env = (k: string, d: string) => (process.env[k] ?? d);
const HV_ON = env("HV_ON", "1") !== "0";
const HV_MIN_EDGE = Number(env("HV_MIN_EDGE", "10")) / 100;          // listed and alerted at this value or better
const HV_LOG_EDGE = Number(env("HV_LOG_EDGE", "3")) / 100;           // research log (settled later) at this value or better
const HV_SUSPECT_EDGE = Number(env("HV_SUSPECT_EDGE", "35")) / 100;  // above this the page says CHECK
const HV_WINDOW_H = Number(env("HV_WINDOW_H", "20"));                // games starting within this many hours
const HV_LEAGUES = new RegExp("(^|-)(" + env("HV_LEAGUES", "nba,nfl").split(",").map((s) => s.trim()).filter(Boolean).join("|") + ")-", "i");
const HV_EVERY_MS = Number(env("HV_EVERY_MS", "240000"));
const HV_BBO_PER_SCAN = Number(env("HV_BBO_PER_SCAN", "90"));
const HV_MIN_LIQ = Number(env("HV_MIN_LIQ_USD", "10"));
const HV_MIN_PX = 0.05, HV_MAX_PX = 0.95;
const HV_ALERT_PER_DAY = Number(env("HV_ALERTS_PER_DAY", "8"));
const BUY_ON = env("HV_BUY_ON", "0") === "1";
const BUY_MAX_USD = Number(env("HV_BUY_MAX_USD", "25"));
const BUY_MIN_EDGE = Number(env("HV_BUY_MIN_EDGE", "8")) / 100;      // a buy needs the FRESH price to still clear this
const BUY_SLIP_BIPS = Number(env("HV_BUY_SLIP_BIPS", "50"));

// ---------------- stat names: one list used for BOTH the sportsbook's market titles and Polymarket's questions ----------------
const COMBO = /[a-z)]\s*\+\s*[a-z(]|&|\bcombo\b|double[- ]double|triple[- ]double|\b(pra|pr|pa|ra)\b|\b(1st|2nd|3rd|4th|first|second|third|fourth)\s+(quarter|half|q|qtr)\b|\bhalf\b|\bquarter\b|team total|\bteam\b|\balt(ernate)?\b/i;
const STATS: [string, RegExp][] = [
  ["threes", /\b(3[- ]?pt|3[- ]?point(er)?s?|three[- ]?point(er)?s?|threes?)\b/i],
  ["passing_yards", /\bpass(ing)?\s*(yards|yds)\b/i],
  ["rushing_yards", /\brush(ing)?\s*(yards|yds)\b/i],
  ["receiving_yards", /\brec(eiving)?\s*(yards|yds)\b/i],
  ["pass_tds", /\bpass(ing)?\s*(td|tds|touchdowns?)\b/i],
  ["receptions", /\breceptions?\b/i],
  ["rebounds", /\brebounds?\b|\breb\b/i],
  ["assists", /\bassists?\b|\bast\b/i],
  ["points", /\bpoints?\b|\bpts\b/i],
];
export function statOf(text: string): string | null {
  const t = String(text ?? "");
  if (COMBO.test(t.replace(/\(incl[^)]*\)/gi, ""))) return null;
  for (const [k, re] of STATS) if (re.test(t)) return k;
  return null;
}
const STAT_LABEL: Record<string, string> = { threes: "threes", passing_yards: "passing yards", rushing_yards: "rushing yards", receiving_yards: "receiving yards", pass_tds: "passing TDs", receptions: "receptions", rebounds: "rebounds", assists: "assists", points: "points" };
const lc = (x: any) => String(x ?? "").toLowerCase();
const stripNoise = (s: string) => s.replace(/\(incl[^)]*\)/gi, "").replace(/\b(player|total|over\/under|over|under|alternate|alt)\b/gi, " ").replace(/\b(threes?|3[- ]?pt|3[- ]?point(er)?s?|points?|pts|rebounds?|assists?|receptions?|yards|yds|passing|rushing|receiving|made|touchdowns?|tds?)\b/gi, " ").replace(/[()\d.:+\-]/g, " ").replace(/\s+/g, " ").trim();

export type GtProp = { player: string; stat: string; line: number; over: number; under: number; title: string };
// Goated's player-prop markets. The title format was not known when this was written, so two layouts are read:
//   A) one market per player and stat:  "<Player> - Total Points (incl. overtime)"  with Over / Under groups
//   B) one market per stat:             "Total Points"  with one group per player, holding "Over 24.5" / "Under 24.5" selections
export function parseGoatedProps(mk: any[], sample?: (s: string) => void): GtProp[] {
  const acc = new Map<string, { player: string; stat: string; line: number; title: string; over?: number; under?: number }>();
  for (const m of mk ?? []) {
    const title = String(m?.title ?? m?.name ?? "");
    const stat = statOf(title);
    if (!stat) continue;
    const groups: any[] = m?.selectionGroups ?? [];
    if (!groups.length) continue;
    if (sample) sample(`${title} | groups ${groups.slice(0, 3).map((g: any) => g?.name).join("/")} | sel ${JSON.stringify((groups[0]?.selections ?? [])[0] ?? {}).slice(0, 260)}`);
    const parts = title.split(/\s+[-–|:]\s+|:\s+/).map((x) => x.trim()).filter(Boolean);
    const titlePlayer = parts.length > 1 ? (parts.find((p) => !statOf(p) && stripNoise(p).length > 2) ?? "") : "";
    const overUnderGroups = groups.every((g: any) => /^(over|under)$/i.test(String(g?.name ?? "").trim()));
    for (const g of groups) {
      const gname = String(g?.name ?? "").trim();
      for (const s of g?.selections ?? []) {
        if (!s?.active || String(s?.market_status) !== "1") continue;
        const odds = Number(s?.odds);
        if (!(odds > 1)) continue;
        const sname = String(s?.name ?? "");
        const side = /over/i.test(sname) ? "over" : /under/i.test(sname) ? "under" : /^over$/i.test(gname) ? "over" : /^under$/i.test(gname) ? "under" : null;
        if (!side) continue;
        const km = /(?:total|line|handicap|points?)=([0-9.]+)/i.exec(String(s?.market_key ?? ""));
        const nm = /(\d+(?:\.\d+)?)/.exec(sname);
        const line = km ? Number(km[1]) : nm ? Number(nm[1]) : NaN;
        if (!Number.isFinite(line)) continue;
        const player = titlePlayer || (overUnderGroups ? "" : stripNoise(gname));
        if (!player || player.length < 3) continue;
        const key = `${lc(player)}|${stat}|${line}`;
        const e = acc.get(key) ?? { player, stat, line, title };
        e[side] = odds;
        acc.set(key, e);
      }
    }
  }
  return [...acc.values()].filter((e) => e.over && e.under).map((e) => ({ player: e.player, stat: e.stat, line: e.line, over: e.over!, under: e.under!, title: e.title }));
}

// the book's fair chance of Over once its margin is removed (both prices are decimal odds)
export const fairOver = (over: number, under: number) => (1 / over) / (1 / over + 1 / under);
export const valueOf = (fair: number, price: number, fee: (p: number) => number) => fair / (price + fee(price)) - 1;

// price to BUY a side of a Polymarket market from its best bid/offer: long costs the ask, short costs 1 - bid
export function sidePrice(md: any, yesIsLong: boolean, side: "YES" | "NO"): { price: number; depthUsd: number } | null {
  if (md?.state && md.state !== "MARKET_STATE_OPEN") return null;
  const ask = Number(md?.bestAsk?.value), bid = Number(md?.bestBid?.value);
  if (!(ask > 0 && ask < 1 && bid > 0 && bid <= ask)) return null;
  const long = side === "YES" ? yesIsLong : !yesIsLong;
  const price = long ? ask : 1 - bid;
  const shares = Number(long ? md?.askShares : md?.bidShares) || 0;
  return { price, depthUsd: shares * price };
}

export type HvRow = { key: string; slug: string; side: "YES" | "NO"; yesIsLong: boolean; bet: string; player: string; stat: string; thr: number; line: number; game: string; league: string; start: number;
  price: number; fair: number; edge: number; over: number; under: number; depthUsd: number; suspect: boolean; seenAt: number };

export function makeHighValue(d: Deps) {
  const rows = new Map<string, HvRow>();
  const goatedCache = new Map<string, { at: number; props: GtProp[] }>();
  const pmCache = new Map<string, { at: number; markets: any[] }>();
  const loggedAt = new Map<string, number>();
  const alertedAt = new Map<string, number>();
  const buyBusy = new Set<string>();
  let alertDay = "", alertCount = 0, running = false, ready = false, rot = 0;
  let sampleN = 0, noMatchN = 0;
  let lastScan: any = { at: 0 };

  async function ensure() {
    if (ready) return;
    try {
      await d.sql`CREATE TABLE IF NOT EXISTS hv_log (
        id bigserial PRIMARY KEY, ts timestamptz NOT NULL DEFAULT now(), pm_slug text NOT NULL, yes_is_long boolean NOT NULL, side text NOT NULL, game text, league text, player text, stat text,
        thr numeric, pm_price numeric NOT NULL, fee numeric NOT NULL, fair numeric NOT NULL, edge numeric NOT NULL, goated_over numeric, goated_under numeric, depth_usd numeric,
        start_ts timestamptz, won boolean, settled_at timestamptz)`;
      await d.sql`CREATE INDEX IF NOT EXISTS hv_log_open ON hv_log (pm_slug) WHERE settled_at IS NULL`;
      await d.sql`CREATE OR REPLACE VIEW hv_results AS
        SELECT DISTINCT ON (pm_slug, side) pm_slug, side, game, league, player, stat, thr, ts, pm_price, fee, fair, edge, depth_usd, won,
               CASE WHEN won IS NULL THEN NULL ELSE ((CASE WHEN won THEN 1 ELSE 0 END) - (pm_price + fee)) / (pm_price + fee) END AS roi
        FROM hv_log ORDER BY pm_slug, side, ts`;
      ready = true;
    } catch (e: any) { console.error("HV table setup failed (the scan still runs, the research log will not):", String(e?.message ?? e).slice(0, 160)); }
  }

  async function goatedProps(ge: any): Promise<GtProp[]> {
    const c = goatedCache.get(ge.slug);
    if (c && Date.now() - c.at < 300_000) return c.props;
    const mk = (await d.gt(`/event/${ge.slug}/formatted-markets?lang=en&category=all`, 0, 1, false)) ?? [];
    const props = parseGoatedProps(mk, sampleN < 6 ? (s) => { if (sampleN < 6) { sampleN++; console.log(`HV-SAMPLE Goated prop market: ${s}`); } } : undefined);
    goatedCache.set(ge.slug, { at: Date.now(), props });
    return props;
  }
  async function pmMarkets(gameSlug: string): Promise<any[]> {
    const c = pmCache.get(gameSlug);
    if (c && Date.now() - c.at < 600_000) return c.markets;
    const r: any = await d.pm.events.retrieveBySlug(gameSlug);
    const markets: any[] = (r?.event ?? r)?.markets ?? [];
    pmCache.set(gameSlug, { at: Date.now(), markets });
    return markets;
  }
  const hasThr = (text: string, thr: number) => new RegExp("(^|[^0-9.])" + String(thr).replace(".", "\\.") + "\\s*(\\+|or more)", "i").test(text);

  async function scan() {
    if (!HV_ON || running) return;
    running = true;
    const t0 = Date.now();
    let games = 0, lines = 0, matched = 0, quoted = 0, shown = 0, logged = 0, bboLeft = HV_BBO_PER_SCAN;
    try {
      await ensure();
      const seen = new Set<string>();
      const list: any[] = [];
      for (const g of d.getGames() ?? []) {
        const slug = String(g?.wm?.slug ?? "");
        if (!slug || seen.has(slug) || !HV_LEAGUES.test(slug)) continue;
        seen.add(slug);
        const start = Date.parse(g?.ev?.startTime ?? "");
        if (!Number.isFinite(start) || start < Date.now() + 5 * 60_000 || start > Date.now() + HV_WINDOW_H * 3600_000) continue;   // pre-game only
        list.push({ g, slug, start });
      }
      list.sort((a, b) => a.start - b.start);
      if (list.length) { const k = rot++ % list.length; list.push(...list.splice(0, k)); }   // start somewhere different each scan so every game gets its turn on the quote budget
      const fresh = new Map<string, HvRow>();
      for (const { g, slug, start } of list) {
        if (bboLeft <= 0) break;
        const mt = d.matchName(g);
        if (!mt?.ge || !mt.lid) continue;                         // only games whose two teams are matched with confidence
        games++;
        let props: GtProp[] = [];
        try { props = await goatedProps(mt.ge); } catch (e: any) { console.log(`HV: Goated markets failed for ${mt.ge?.slug}: ${String(e?.message ?? e).slice(0, 100)}`); continue; }
        lines += props.length;
        if (!props.length) continue;
        const gameSlug = slug.replace(/^aec-/, "");
        let markets: any[] = [];
        try { markets = await pmMarkets(gameSlug); } catch (e: any) { console.log(`HV: Polymarket game ${gameSlug} failed: ${String(e?.message ?? e).slice(0, 100)}`); continue; }
        const idx = markets.map((m) => { const text = lc(m?.question) + " " + lc(m?.description) + " " + lc(m?.slug); return { m, text, stat: statOf(lc(m?.question)) }; }).filter((x) => x.stat);   // the stat is read from the question only (the rules text mentions other words)
        const names = d.pmSideNames(g);
        const gameName = names ? `${names[0]} vs ${names[1]}` : gameSlug;
        const league = (/(^|-)(nba|nfl|cfb|cbb)-/i.exec(slug)?.[2] ?? "").toLowerCase();
        for (const p of props) {
          if (p.line % 1 !== 0.5) continue;                       // a whole-number line can push; Polymarket has no such market
          const thr = p.line + 0.5;
          const pt = d.nameToks(p.player);
          if (!pt.length) continue;
          const hits = idx.filter((x) => x.stat === p.stat && pt.every((w) => x.text.includes(w)) && hasThr(x.text, thr));
          if (hits.length !== 1) { if (noMatchN < 12 && hits.length > 1) { noMatchN++; console.log(`HV-NOMATCH ${p.player} ${thr}+ ${p.stat}: ${hits.length} Polymarket markets fit (${hits.slice(0, 3).map((h) => h.m.slug).join(" ")})`); } continue; }
          matched++;
          if (bboLeft <= 0) break;
          bboLeft--;
          const m = hits[0].m;
          let bb: any;
          try { bb = await d.pm.markets.bbo(String(m.slug)); } catch { continue; }
          const md = bb?.marketData;
          const yes = (m.marketSides ?? []).find((x: any) => /^yes$/i.test(String(x?.description ?? "")));
          const yesIsLong = yes ? yes.long !== false : true;
          const pOver = fairOver(p.over, p.under);
          for (const side of ["YES", "NO"] as const) {
            const q = sidePrice(md, yesIsLong, side);
            if (!q) continue;
            quoted++;
            if (q.price < HV_MIN_PX || q.price > HV_MAX_PX) continue;
            const fair = side === "YES" ? pOver : 1 - pOver;
            const fee = d.fee(q.price);
            const edge = fair / (q.price + fee) - 1;
            if (edge < HV_LOG_EDGE) continue;
            const key = `${m.slug}|${side}`;
            const bet = `${p.player} ${thr}+ ${STAT_LABEL[p.stat] ?? p.stat} (${side})`;
            if (edge >= HV_LOG_EDGE && q.depthUsd >= HV_MIN_LIQ && Date.now() - (loggedAt.get(key) ?? 0) > 30 * 60_000) {
              loggedAt.set(key, Date.now()); logged++;
              if (ready) void d.sql`INSERT INTO hv_log (pm_slug, yes_is_long, side, game, league, player, stat, thr, pm_price, fee, fair, edge, goated_over, goated_under, depth_usd, start_ts)
                VALUES (${String(m.slug)}, ${yesIsLong}, ${side}, ${gameName}, ${league}, ${p.player}, ${p.stat}, ${thr}, ${q.price}, ${fee}, ${fair}, ${edge}, ${p.over}, ${p.under}, ${q.depthUsd}, ${new Date(start).toISOString()})`.catch((e: any) => console.error("hv_log insert failed", String(e?.message ?? e).slice(0, 120)));
            }
            if (edge < HV_MIN_EDGE || q.depthUsd < HV_MIN_LIQ) continue;
            shown++;
            fresh.set(key, { key, slug: String(m.slug), side, yesIsLong, bet, player: p.player, stat: p.stat, thr, line: p.line, game: gameName, league, start, price: q.price, fair, edge, over: p.over, under: p.under,
              depthUsd: q.depthUsd, suspect: edge >= HV_SUSPECT_EDGE, seenAt: Date.now() });
          }
        }
      }
      for (const [k, r] of fresh) rows.set(k, r);
      for (const [k, r] of rows) if (Date.now() - r.seenAt > 12 * 60_000) rows.delete(k);
      alerts([...fresh.values()]);
    } catch (e: any) { console.error("HV scan failed", String(e?.message ?? e).slice(0, 200)); }
    finally {
      running = false;
      lastScan = { at: Date.now(), ms: Date.now() - t0, games, lines, matched, quoted, shown, logged };
      console.log(`HV-SCAN: ${games} games read, ${lines} Goated prop lines, ${matched} found on Polymarket, ${quoted} prices read, ${shown} at ${(HV_MIN_EDGE * 100).toFixed(0)}%+ value, ${logged} logged (${((Date.now() - t0) / 1000).toFixed(0)}s)`);
    }
  }

  function alerts(list: HvRow[]) {
    const day = new Date().toISOString().slice(0, 10);
    if (alertDay !== day) { alertDay = day; alertCount = 0; }
    for (const r of list.sort((a, b) => b.edge - a.edge)) {
      if (alertCount >= HV_ALERT_PER_DAY) break;
      if (Date.now() - (alertedAt.get(r.key) ?? 0) < 30 * 60_000) continue;
      alertedAt.set(r.key, Date.now()); alertCount++;
      const link = d.pageUrl.replace(/\/+$/, "") + "/hv";
      void d.ntfy(`High value ${(r.edge * 100).toFixed(0)}%${r.suspect ? " (CHECK)" : ""}: ${r.bet}`,
        `${r.game}. Polymarket ${(r.price * 100).toFixed(0)}c, the sportsbook says ${(r.fair * 100).toFixed(0)}% (Over ${r.over.toFixed(2)} / Under ${r.under.toFixed(2)} at ${r.line}). $${r.depthUsd.toFixed(0)} available.${r.suspect ? " Gap this big: check for an injury or a wrong player first." : ""}`,
        "default", link, `view, High value page, ${link}`);
    }
  }

  async function settle() {
    if (!ready) return;
    try {
      const open: any[] = await d.sql`SELECT DISTINCT pm_slug, yes_is_long FROM hv_log WHERE settled_at IS NULL AND start_ts < now() - interval '3 hours' AND ts > now() - interval '7 days' LIMIT 40`;
      for (const r of open) {
        const v = await d.pmSettlementValue(String(r.pm_slug));
        if (v === 0 || v === 1) {
          await d.sql`UPDATE hv_log SET won = (CASE WHEN side = 'YES' THEN ${r.yes_is_long ? v === 1 : v === 0} ELSE NOT ${r.yes_is_long ? v === 1 : v === 0} END), settled_at = now() WHERE pm_slug = ${r.pm_slug} AND settled_at IS NULL`;
        }
      }
    } catch (e: any) { console.error("hv_log settle failed", String(e?.message ?? e).slice(0, 160)); }
  }

  function list() {
    return { rows: [...rows.values()].sort((a, b) => b.edge - a.edge), minEdge: HV_MIN_EDGE, buy: { on: BUY_ON && d.tradeOn(), maxUsd: BUY_MAX_USD, minEdge: BUY_MIN_EDGE }, lastScan, now: Date.now() };
  }

  async function buy(body: any) {
    if (!BUY_ON) throw new Error("High value buying is switched off (set HV_BUY_ON=1 on the server).");
    if (!d.tradeOn()) throw new Error("One-tap buying is switched off.");
    const key = String(body?.key ?? "");
    const r = rows.get(key);
    if (!r) throw new Error("That prop is no longer on the list. Refresh the page.");
    const cash = Math.round(Number(body?.cash));
    if (!(cash >= 1 && cash <= BUY_MAX_USD)) throw new Error(`Enter between $1 and $${BUY_MAX_USD}.`);
    if (buyBusy.has(key)) throw new Error("A buy on this prop is already running.");
    buyBusy.add(key);
    let q: { price: number; depthUsd: number } | null;
    let fresh: number;
    try {
      const bb = await d.pm.markets.bbo(r.slug);
      q = sidePrice(bb?.marketData, r.yesIsLong, r.side);
      if (!q) throw new Error("No open Polymarket price for this prop right now.");
      fresh = valueOf(r.fair, q.price, d.fee);
      if (fresh < BUY_MIN_EDGE) throw new Error(`The price moved: value is now ${(fresh * 100).toFixed(1)}%, below the ${(BUY_MIN_EDGE * 100).toFixed(0)}% needed. Nothing was bought.`);
    } catch (e) { buyBusy.delete(key); throw e; }    // nothing was sent, so a retry is fine
    setTimeout(() => buyBusy.delete(key), 20_000);    // once an order is sent the prop stays locked for 20 s, whatever the outcome (a double tap must not buy twice)
    const long = r.side === "YES" ? r.yesIsLong : !r.yesIsLong;
    const res = await d.placeBuy(r.slug, long, cash, q.price, BUY_SLIP_BIPS);
    console.log(`HV-BUY ${r.bet} $${cash} at ${(q.price * 100).toFixed(1)}c (listed ${(r.price * 100).toFixed(1)}c, fair ${(r.fair * 100).toFixed(1)}%): shares ${res?.shares} status ${res?.status} order ${res?.orderId}`);
    void d.ntfy(`High value buy: ${r.bet}`, `$${cash} at about ${(q.price * 100).toFixed(0)}c. Shares ${res?.shares ?? "?"}, status ${res?.status ?? "?"}.`, "default", null);
    return { ok: true, bet: r.bet, price: q.price, fairPct: r.fair, valuePct: fresh, shares: res?.shares ?? null, status: res?.status ?? null, reason: res?.reason ?? null, orderId: res?.orderId ?? null };
  }

  function start() {
    if (!HV_ON) return;
    setTimeout(() => void scan(), 150_000);
    setInterval(() => void scan(), HV_EVERY_MS);
    setInterval(() => void settle(), 600_000);
    console.log(`High value props: ON (value ${(HV_MIN_EDGE * 100).toFixed(0)}%+, leagues ${HV_LEAGUES.source}, buying ${BUY_ON ? "ENABLED up to $" + BUY_MAX_USD : "off"})`);
  }

  return { scan, settle, list, buy, start, page: PAGE, _rows: rows };
}

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>High value props</title>
<style>
:root{--bg:#0f1115;--card:#181b22;--line:#2a2f3a;--tx:#e9ecf2;--mut:#98a0b0;--grn:#34c77b;--amb:#f2b24b;--red:#ef6a6a}
body{margin:0;background:var(--bg);color:var(--tx);font:15px/1.4 -apple-system,Segoe UI,Roboto,sans-serif;padding:14px;max-width:760px;margin:auto}
h1{font-size:20px;margin:4px 0}.sub{color:var(--mut);font-size:13px;margin-bottom:10px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:12px;margin:10px 0}
.top{display:flex;justify-content:space-between;gap:8px;align-items:baseline}.edge{font-weight:700;font-size:20px;color:var(--grn)}.edge.chk{color:var(--amb)}
.bet{font-weight:600}.mut{color:var(--mut);font-size:13px}.row{display:flex;gap:14px;flex-wrap:wrap;margin-top:6px;font-size:13px}
.row b{display:block;font-size:15px}.buy{display:flex;gap:8px;margin-top:10px}input{width:80px;background:#0f1115;color:var(--tx);border:1px solid var(--line);border-radius:8px;padding:8px;font-size:15px}
button{background:var(--grn);color:#06140c;border:0;border-radius:8px;padding:9px 14px;font-weight:700;font-size:15px}button[disabled]{opacity:.45}.msg{font-size:13px;margin-top:6px}.chk-tag{color:var(--amb);font-weight:700}
</style></head><body>
<h1>High value props</h1><div class="sub" id="sub">Loading...</div><div id="list"></div>
<script>
const $=s=>document.querySelector(s);const pt=t=>new Date(t).toLocaleString("en-US",{timeZone:"America/Los_Angeles",weekday:"short",hour:"numeric",minute:"2-digit"});
async function load(){try{const j=await (await fetch("/api/hv",{cache:"no-store"})).json();if(j.error){$("#sub").textContent=j.error;return}
const ls=j.lastScan||{};const ago=ls.at?Math.round((j.now-ls.at)/1000)+"s ago":"not yet";
$("#sub").textContent="Polymarket props priced at least "+Math.round(j.minEdge*100)+"% below what the sportsbook says they are worth. Last scan "+ago+(ls.games!==undefined?" ("+ls.games+" games, "+ls.matched+" props matched)":"")+". Buying "+(j.buy.on?"on, up to $"+j.buy.maxUsd:"off")+".";
$("#list").innerHTML=j.rows.length?j.rows.map(r=>'<div class="card" data-k="'+r.key+'"><div class="top"><div class="bet">'+r.bet+'</div><div class="edge'+(r.suspect?' chk':'')+'">+'+(r.edge*100).toFixed(0)+'%</div></div><div class="mut">'+r.game+' &middot; '+pt(r.start)+(r.suspect?' &middot; <span class="chk-tag">CHECK injury / wrong player first</span>':'')+'</div><div class="row"><span>Polymarket<b>'+(r.price*100).toFixed(0)+'c</b></span><span>Sportsbook fair<b>'+(r.fair*100).toFixed(0)+'%</b></span><span>Over / Under at '+r.line+'<b>'+r.over.toFixed(2)+' / '+r.under.toFixed(2)+'</b></span><span>Available<b>$'+r.depthUsd.toFixed(0)+'</b></span></div>'+(j.buy.on?'<div class="buy"><input type="number" min="1" max="'+j.buy.maxUsd+'" value="5" inputmode="numeric"><button>Buy</button></div><div class="msg"></div>':'')+'</div>').join(""):'<div class="card mut">Nothing at that value right now. The list refreshes every few minutes, and only pre-game props are checked.</div>'}catch(e){$("#sub").textContent="Could not load: "+e}}
document.addEventListener("click",async e=>{const b=e.target.closest("button");if(!b)return;const c=b.closest(".card");const cash=c.querySelector("input").value;const m=c.querySelector(".msg");b.disabled=true;m.textContent="Buying...";
try{const r=await fetch("/api/hv/buy",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({key:c.dataset.k,cash:Number(cash)})});const j=await r.json();m.textContent=j.error?j.error:"Done: "+(j.shares??"?")+" shares at about "+Math.round(j.price*100)+"c ("+(j.status||"sent")+")."}catch(x){m.textContent=String(x)}b.disabled=false});
load();setInterval(load,20000);
</script></body></html>`;
