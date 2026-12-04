// VeSTAX ARBS. Books: Polymarket.us, Goated, Bet105, Bovada, Gemini. See prior version's header comments for full history (trimmed here for size).
// BET105 HEADLESS TEST (Oct 14 2026): one-shot probe via Browserless to see if Cloudflare still blocks a real headless browser.
import { SQL } from "bun";
import { PolymarketUS } from "polymarket-us";
import { makeArbBuy } from "./arbbuy";
import { makeHighValue } from "./highvalue";
const arbGoatedLegs = new Map<string, any>();
const arbBovadaLegs = new Map<string, any>();

const sql = new SQL({ url: Bun.env.DATABASE_URL!, max: 3, idleTimeout: 30 });
const KEY = Bun.env.ARB_KEY ?? "";
// ARB_WATCH: a pattern of game names (default below) whose every comparison is written to the log as a WATCH line, so you can see exactly
// why the scanner does or doesn't list them. Set ARB_WATCH=off to silence it.
const WATCH: RegExp | null = Bun.env.ARB_WATCH === "off" ? null : new RegExp(Bun.env.ARB_WATCH ?? "brute|ex-6666|baks|sokerorg", "i");
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0 Safari/537.36";
const pm: any = new PolymarketUS({});
const GT = "https://apis.goated.com/sportsbook";
const FEE = 0.0695;
const PRE_WINDOW_MS = 72 * 3600e3;
const PRE_RECHECK_MS = 60000;
const PM_CATALOGUE_MS = 120000;
const NAME_TIME_TOL_MS = 3 * 3600e3;
const MAX_JOBS = 40;
const LIVE_CYCLE_MS = 3000;
const IDLE_CYCLE_MS = 8000;
const CRICKET_MAX_PM_COST = Number(Bun.env.CRICKET_MAX_PM_COST ?? 0.5);
const TENNIS_ON = Bun.env.ARB_TENNIS === "1";
// esports defaults ON (unlike tennis, which is opt-in) since it was explicitly requested; set
// ARB_ESPORTS_OFF=1 to disable if it turns out to misfire once real traffic is seen.
const ESPORTS_ON = Bun.env.ARB_ESPORTS_OFF !== "1";
const FEED_MAX_PCT = Number(Bun.env.ARB_FEED_MAX_PCT ?? 8);
// Live Bovada games are ON (BVD_LIVE=0 turns them off). Bovada's public price list is itself at least ~48 s old for live games, so a live Bovada
// arb is only a CANDIDATE: before any money moves the buy re-reads Bovada's exact current price and Polymarket's, and refuses if the edge is gone.
const BVD_LIVE = Bun.env.BVD_LIVE !== "0";
const BVD_LIVE_MAX_AGE = Number(Bun.env.BVD_LIVE_MAX_AGE_MS ?? 150000);   // ignore live events whose price hasn't changed for longer than this
const BVD_LIVE_TTL = Number(Bun.env.BVD_LIVE_TTL_MS ?? 90000);            // keep a live Bovada game this long between feed refreshes
let bvdLiveDiagN = 0;
const GEM_OFF = Bun.env.GEMINI_OFF === "1";
const GEM_FEE = 0.07;
const START_TOL_MS = Number(Bun.env.ARB_START_TOL_MIN ?? 120) * 60000;
let logoCache: Uint8Array | null = null;

const BLOCKED = (Bun.env.ARB_BLOCKED_LEAGUES ?? "czechligapro,wtt").toLowerCase().split(",").map((s) => s.trim()).filter(Boolean);
// table tennis is explicitly exempt from league blocking, regardless of what BLOCKED currently
// contains -- user-requested: no table tennis game should ever be filtered out by this mechanism.
// Table tennis only ever reaches pmGames (the id-matched array; its market type never satisfies
// NAME_TYPE, so it never appears in pmNameGames), so this only needs checking at those two call
// sites, both of which already have g.t ("table_tennis_match_winner" etc.) on hand.
const isBlocked = (evSlug: any, mkSlug: any, league: any, pmType?: any) => {
  if (/^table_tennis/i.test(String(pmType ?? ""))) return false;
  const es = String(evSlug ?? "").toLowerCase(), ms = String(mkSlug ?? "").toLowerCase();
  const lg = String(league ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
  return BLOCKED.some((b) => es.includes(b) || ms.includes("-" + b + "-") || lg.includes(b));
};
console.log(`Blocked leagues: ${JSON.stringify(BLOCKED)} | tennis ${TENNIS_ON ? "ON" : "off"} | scan reader ${Bun.env.ANTHROPIC_API_KEY ? "ON" : "needs ANTHROPIC_API_KEY"} | bet105 feed ${Bun.env.B105_TOKEN ? "ON" : "needs B105_TOKEN"} | bovada ${Bun.env.BOVADA_OFF === "1" ? "off" : BVD_LIVE ? "live + pre-match" : "pre-match only"} (alt lines off) | gemini ${GEM_OFF ? "off" : "pre-match"} | feed arb cap ${FEED_MAX_PCT}% | start tol ${START_TOL_MS / 60000}m`);

const TRADE_ON = Bun.env.ARB_TRADE === "1";
const TRADE_MAX_USD = Number(Bun.env.ARB_TRADE_MAX_USD ?? 150);
const FORCE_MULT = 1 + Number(Bun.env.ARB_TRADE_FORCE_PCT ?? 3) / 100;
// how far past the quoted price a single order is allowed to slip, as basis points. Previously this
// stretched all the way to the breakeven ceiling, which on at least one fast-moving live market let a
// fill land AT or slightly BEYOND the ceiling it was meant to never cross. A small fixed band is tighter:
// it'll occasionally leave a chunk unfilled on a fast market, which is far better than overpaying.
const MAX_SLIPPAGE_BIPS = Number(Bun.env.ARB_MAX_SLIPPAGE_BIPS ?? 60);
const trader: any =
  Bun.env.POLYMARKET_KEY_ID && Bun.env.POLYMARKET_SECRET_KEY
    ? new PolymarketUS({ keyId: Bun.env.POLYMARKET_KEY_ID, secretKey: Bun.env.POLYMARKET_SECRET_KEY })
    : null;
const tradeBusy = new Set<number>();
console.log(`One-tap buy: ${TRADE_ON ? "ON" : "off"}, keys loaded=${!!trader}, cap=$${TRADE_MAX_USD}, force=+${Math.round((FORCE_MULT - 1) * 100)}%, max slippage ${MAX_SLIPPAGE_BIPS}bips`);
console.log(`DEXSPORT_DEBUG_ROUTE_MARKER_V3: ${Bun.env.DEXSPORT_DEBUG_TOKEN ? "token set" : "NO TOKEN"}`);

let zeroFillRawDiagN = 0;
const costPerShare = (p: number) => p + FEE * p * (1 - p);
function wholePair(bank: number, oA: number, oB: number): [number, number] | null {
  if (!(bank >= 2) || !(oA > 1) || !(oB > 1)) return null;
  const ia = 1 / oA, ib = 1 / oB, sum = ia + ib;
  const a0 = (bank * ia) / sum, b0 = (bank * ib) / sum;
  let best: [number, number] | null = null, bestProfit = 0.01 - 1e-9;
  for (let a = Math.max(1, Math.floor(a0) - 3); a <= Math.ceil(a0) + 3; a++) {
    for (let b = Math.max(1, Math.floor(b0) - 3); b <= Math.ceil(b0) + 3; b++) {
      if (a + b > bank + 1e-9) continue;
      const profit = Math.min(a * oA, b * oB) - a - b;
      if (profit > bestProfit) { bestProfit = profit; best = [a, b]; }
    }
  }
  return best;
}
function breakEvenPrice(goatedOdds: number) {
  const c = 1 - 1 / goatedOdds;
  if (!(c > 0 && c < 1)) return 0;
  const disc = (1 + FEE) ** 2 - 4 * FEE * c;
  if (disc < 0) return 0;
  return ((1 + FEE) - Math.sqrt(disc)) / (2 * FEE);
}
function readFill(res: any): { shares: number; longPx: number | null; orderId: string | null; status: string | null; reason: string | null } {
  let shares = 0, notional = 0, orderId: string | null = null, status: string | null = null, reason: string | null = null;
  const num = (v: any) => { const x = Number(typeof v === "object" && v ? v.value : v); return Number.isFinite(x) ? x : null; };
  const walk = (n: any) => {
    if (Array.isArray(n)) return n.forEach(walk);
    if (!n || typeof n !== "object") return;
    orderId ??= n.id ?? n.orderId ?? null;
    // "nothing more was available at or below the limit" (zero shares, px already inside our own
    // ceiling) has been happening on 41/46 attempts this week, every one of them live basketball --
    // readFill previously discarded everything except fills themselves, so there was no way to tell
    // a genuine zero-liquidity IOC cancel apart from a rejection, a status flag, or anything else the
    // response actually says about why. Keep whatever status/reason-shaped field shows up, once.
    status ??= n.status ?? n.orderStatus ?? n.state ?? null;
    reason ??= n.rejectReason ?? n.reject_reason ?? n.cancelReason ?? n.cancel_reason ?? n.reason ?? n.message ?? null;
    for (const k of ["executions", "fills"]) {
      if (Array.isArray(n[k])) for (const f of n[k]) {
        const q = num(f?.lastShares ?? f?.last_shares);
        const p = num(f?.lastPx ?? f?.last_px);
        if (q && p) { shares += q; notional += q * p; }
      }
    }
    for (const v of Object.values(n)) if (v && typeof v === "object") walk(v);
  };
  walk(res);
  return { shares, longPx: shares > 0 ? notional / shares : null, orderId, status, reason };
}
async function tradeQuote(slug: string, long: boolean): Promise<number | null> {
  const d = (await pm.markets.bbo(slug))?.marketData;
  if (d?.state !== "MARKET_STATE_OPEN") return null;
  const ask = Number(d?.bestAsk?.value), bid = Number(d?.bestBid?.value);
  const p = long ? ask : 1 - bid;
  return p > 0.02 && p < 0.98 ? p : null;
}
async function placeBuy(slug: string, long: boolean, cash: number, p0: number, bips: number) {
  const make = (indicator: string) => ({
    marketSlug: slug,
    intent: long ? "ORDER_INTENT_BUY_LONG" : "ORDER_INTENT_BUY_SHORT",
    type: "ORDER_TYPE_MARKET",
    cashOrderQty: { value: cash.toFixed(2), currency: "USD" },
    tif: "TIME_IN_FORCE_IMMEDIATE_OR_CANCEL",
    synchronousExecution: true,
    manualOrderIndicator: indicator,
    slippageTolerance: { currentPrice: { value: p0.toFixed(4), currency: "USD" }, bips },
  });
  let res: any;
  try {
    res = await trader.orders.create(make("MANUAL_ORDER_INDICATOR_MANUAL"));
  } catch (e: any) {
    if (/manual_?order_?indicator/i.test(String(e?.message ?? e))) res = await trader.orders.create(make("MANUAL_ORDER_INDICATOR_AUTOMATIC"));
    else throw e;
  }
  return { ...readFill(res), raw: res };
}
async function trade(body: any) {
  if (!TRADE_ON || !trader) throw new Error("One-tap buying is switched off.");
  if (await checkCircuitBreaker()) throw new Error(`Trading is automatically paused -- too many recent hedge attempts failed to fill. Check your notifications, then POST /api/breaker/reset to resume.`);
  // the client sends this explicitly: "auto" from the background autoTryGoatedPair loop, "manual"
  // from a person actually clicking the link themselves. Both paths otherwise call the exact same
  // tmOpen(id, true) and send an otherwise-identical request, so without this the two were
  // indistinguishable after the fact -- this is purely a label for review, nothing here changes
  // behavior based on it.
  const triggeredBy = body?.triggeredBy === "auto" || body?.triggeredBy === "manual" ? body.triggeredBy : null;
  const id = Number(body?.id);
  if (!Number.isInteger(id)) throw new Error("bad id");
  const mode: "quote" | "buy" | "force" = body?.mode === "buy" || body?.mode === "force" ? body.mode : "quote";
  const gStake = Number(body?.stake), gPay = Number(body?.payout);
  const cashIn = Number(body?.cash);
  const cashMode = Number.isFinite(cashIn) && cashIn >= 1;
  const C = cashMode ? Math.round(cashIn) : 0;
  if (!(gStake > 0) || !(gPay > gStake * 1.01) || gPay > 5000 || gPay / gStake > 200) throw new Error("Enter your sportsbook stake and payout (from your bet slip).");
  if (cashMode && (C > 5000 || gPay < gStake + C + 0.01)) throw new Error(`With these numbers you can spend at most $${Math.max(0, Math.floor(gPay - gStake - 0.01))} on Polymarket and still win either way.`);
  // timing instrumentation for this call's network round-trips (DB + Polymarket), logged alongside
  // the existing TRADE line below -- added to get real numbers on where execution latency actually
  // goes (this server runs in Railway's sfo region; whether a region move would help is a question
  // for this data, not a guess) before considering any infra change.
  const tLookup0 = performance.now();
  const [row]: any = await sql`SELECT opp_key FROM arb_opps WHERE id = ${id}`;
  const lookupMs = Math.round(performance.now() - tLookup0);
  if (!row) throw new Error("Couldn't find that arb.");
  const key = String(row.opp_key);
  const m = /^[TS]\|(.+)\|([ouls])(?:~\w+)?$/.exec(key) ?? /^(.+)\|([ab])(?:~\w+)?$/.exec(key);
  if (!m) throw new Error("This arb can't be bought with one tap.");
  const slug = m[1], long = m[2] === "a" || m[2] === "o" || m[2] === "l";
  const odds = cashMode ? (gStake + C) / gStake : gPay / gStake;
  const pMax = Math.floor(breakEvenPrice(odds) * 10000) / 10000;
  const pForce = Math.min(0.99, Math.floor(pMax * FORCE_MULT * 10000) / 10000);
  if (!(pMax > 0.02)) throw new Error("Those numbers leave no room to hedge on Polymarket.");
  // normally a second hedge attempt on the same opp within 10 minutes is assumed to be a retry of the
  // SAME sportsbook stake (double-tap, page refresh, etc.) and gets its target reduced by what's already
  // filled. "additional" means the person is telling us this is a genuinely SEPARATE second stake on the
  // sportsbook (e.g. it double-submitted there) -- so skip that lookback and hedge this one fresh.
  const additional = body?.additional === true;
  // the previous-fills lookback (DB) and the live Polymarket quote are independent of each other --
  // neither needs the other's result, only `key`/`slug`/`long` which are already known at this point --
  // so run them concurrently instead of back-to-back. Saves one full round-trip's worth of latency on
  // every trade() call (previously: DB query, then wait for it to finish, then start the PM quote).
  const tQuote0 = performance.now();
  const [prevRows, p0]: [any[], number | null] = await Promise.all([
    additional
      ? Promise.resolve([{ shares: 0, cost: 0 }])
      : sql`SELECT COALESCE(SUM(filled_shares), 0)::float AS shares, COALESCE(SUM(cost_est), 0)::float AS cost
                FROM arb_trades WHERE opp_key = ${key} AND created_at > now() - interval '10 minutes' AND filled_shares > 0`,
    tradeQuote(slug, long),
  ]);
  const quoteMs = Math.round(performance.now() - tQuote0);
  const prev: any = prevRows[0];
  const have = Number(prev?.shares ?? 0), prevCost = Number(prev?.cost ?? 0);
  if (p0 == null) throw new Error("Polymarket has no open price for this market right now.");
  const leftCash0 = cashMode ? Math.max(0, C - prevCost) : 0;
  const remaining = cashMode ? leftCash0 / costPerShare(p0) : Math.max(0, gPay - have);
  const q = {
    p0, pMax, pForce, wanted: cashMode ? have + remaining : gPay, have, remaining, cash: C,
    costNow: cashMode ? leftCash0 : remaining * costPerShare(p0),
    costMax: cashMode ? leftCash0 : remaining * costPerShare(pMax),
    costForce: cashMode ? leftCash0 : remaining * costPerShare(pForce),
    profitNow: cashMode ? Math.min(have + remaining, gPay) - gStake - prevCost - leftCash0 : gPay - gStake - prevCost - remaining * costPerShare(p0),
    ok: p0 <= pMax, canForce: p0 <= pForce, maxUsd: TRADE_MAX_USD,
  };
  if (mode === "quote") return { mode, ...q };
  if (cashMode ? leftCash0 < 0.5 : remaining < 0.01 * gPay) throw new Error("This one is already fully hedged.");
  const ceiling = mode === "force" ? pForce : pMax;
  if (p0 > ceiling) throw new Error(`The price is ${(p0 * 100).toFixed(1)}¢, above the ${(ceiling * 100).toFixed(1)}¢ limit. Nothing was bought.`);
  const worst = cashMode ? leftCash0 : remaining * costPerShare(ceiling);
  // the per-tap cap stays fully enforced for anything not explicitly tagged "manual" -- that
  // includes "auto" and also a missing/untagged triggeredBy, so an older client or a future bug in
  // the tagging itself fails safe into the capped behavior rather than silently bypassing it.
  if (triggeredBy !== "manual" && worst > TRADE_MAX_USD) throw new Error(`That could spend up to $${worst.toFixed(2)}, over the $${TRADE_MAX_USD} cap per tap. Nothing was bought.`);
  if (tradeBusy.has(id)) throw new Error("An order for this arb is already being sent. Wait a moment.");
  tradeBusy.add(id);
  let filled = 0, notional = 0, spent = 0, stop = "";
  let left = remaining, leftC = leftCash0;
  const more = () => (cashMode ? leftC > 0.5 : left > 0.005 * gPay);
  const ids: string[] = [];
  const fillQuoteMs: number[] = [], fillBuyMs: number[] = [];
  try {
    for (let i = 0; i < 3 && more(); i++) {
      let px: number | null;
      if (i === 0) px = p0;
      else {
        const t0 = performance.now();
        px = await tradeQuote(slug, long);
        fillQuoteMs.push(Math.round(performance.now() - t0));
      }
      if (px == null) { stop = "the market closed or has no price"; break; }
      if (px > ceiling) { stop = `the price rose to ${(px * 100).toFixed(1)}¢ (limit ${(ceiling * 100).toFixed(1)}¢)`; break; }
      const cash = cashMode ? leftC : left * costPerShare(px);
      if (cash < 0.5) break;
      // cap the order's own slippage tolerance to a small fixed band (never more than the room to the
      // ceiling, but never more than MAX_SLIPPAGE_BIPS either) -- see MAX_SLIPPAGE_BIPS comment above
      const roomToCeiling = Math.floor((ceiling / px - 1) * 10000);
      // "force" mode exists specifically to tolerate more slippage than plain "buy" -- capping its
      // order-level tolerance at the same flat MAX_SLIPPAGE_BIPS as buy defeats that on fast live
      // markets: the price moves more than 0.6% between quote and fill, the IOC order cancels with
      // zero shares, and the hedge never lands even though the user explicitly asked to pay more for it.
      const bips = Math.max(1, mode === "force" ? roomToCeiling : Math.min(MAX_SLIPPAGE_BIPS, roomToCeiling));
      const tBuy0 = performance.now();
      const f = await placeBuy(slug, long, cash, px, bips);
      fillBuyMs.push(Math.round(performance.now() - tBuy0));
      if (f.orderId) ids.push(String(f.orderId));
      if (f.shares > 0 && f.longPx != null) {
        const paid = long ? f.longPx : 1 - f.longPx;
        const cost = f.shares * costPerShare(paid);
        filled += f.shares; notional += f.shares * paid; left -= f.shares; leftC -= cost; spent += cost;
        // the exchange is expected to honor the slippage band above, but if a fill still lands beyond
        // the ceiling, stop immediately rather than risking it again on a further chunk
        if (paid > ceiling + 0.0005) { stop = `a fill landed at ${(paid * 100).toFixed(2)}c, past the ${(ceiling * 100).toFixed(2)}c limit -- stopped`; break; }
      } else {
        stop = "nothing more was available at or below the limit";
        console.log(`ZERO-FILL-DIAG slug=${slug} px=${px} ceiling=${ceiling} bips=${bips} cash=${cash.toFixed(2)} status=${JSON.stringify(f.status)} reason=${JSON.stringify(f.reason)} orderId=${f.orderId}`);
        // readFill only pulls out shares/price/orderId/status/reason -- confirmed real data just
        // showed status "ORDER_STATE_NEW" (a pending state, not a rejection or empty-book cancel) on
        // two zero-fill orders despite synchronousExecution:true, which is supposed to mean the call
        // doesn't return until the IOC order has actually resolved. Either that flag isn't doing what
        // it says, or the real terminal status/fill data lives somewhere in the response that the
        // generic recursive walk in readFill isn't finding correctly. Need the complete raw object,
        // not just the fields we've guessed matter, to tell those two apart.
        if (f.status === "ORDER_STATE_NEW" && zeroFillRawDiagN < 5) {
          zeroFillRawDiagN++;
          console.log(`ZERO-FILL-RAW-DIAG #${zeroFillRawDiagN} orderId=${f.orderId} raw=${JSON.stringify(f.raw)}`);
        }
        break;
      }
      if (more()) await Bun.sleep(150);
    }
  } catch (e: any) {
    stop = "error: " + String(e?.message ?? e).slice(0, 160) + " (check your Polymarket positions before trying again)";
  } finally {
    tradeBusy.delete(id);
  }
  const avg = filled > 0 ? notional / filled : null;
  const tInsert0 = performance.now();
  try {
    await sql`INSERT INTO arb_trades (opp_id, opp_key, mode, goated_stake, goated_payout, wanted_shares, filled_shares, avg_paid, cost_est, ceiling, order_ids, note, triggered_by)
              VALUES (${id}, ${key}, ${mode}, ${gStake}, ${gPay}, ${remaining}, ${filled}, ${avg}, ${spent}, ${ceiling}, ${ids.join(",") || null}, ${stop || (additional ? "additional stake" : null)}, ${triggeredBy})`;
  } catch (e: any) { console.error("trade log failed:", e?.message ?? e); }
  const insertMs = Math.round(performance.now() - tInsert0);
  console.log(`TRADE ${mode}${cashMode ? " cash $" + C : ""} ${slug} ${long ? "long" : "short"}: filled ${filled.toFixed(2)} shares for ~$${spent.toFixed(2)}, avg ${avg == null ? "-" : avg.toFixed(4)}, ceiling ${ceiling}${stop ? ", stopped: " + stop : ""}`);
  console.log(`TRADE-TIMING lookup=${lookupMs}ms prevQuery+quote(parallel)=${quoteMs}ms fillQuotes=[${fillQuoteMs.join(",")}]ms fillBuys=[${fillBuyMs.join(",")}]ms insert=${insertMs}ms`);
  const done = cashMode ? leftC <= 0.5 : Math.max(0, remaining - filled) < 0.01 * gPay;
  const remainingNow = cashMode ? (done ? 0 : Math.max(0, leftC) / costPerShare(p0)) : Math.max(0, remaining - filled);
  // this leg of the hedge didn't fully go through -- notify immediately so it doesn't sit unhedged unnoticed
  if (!done) {
    try {
      const [arbRow]: any = await sql`SELECT sport, league, player_a, player_b FROM arb_opps WHERE id = ${id}`;
      const label = arbRow ? `${arbRow.player_a} vs ${arbRow.player_b}` : key;
      void ntfy(
        `Not fully hedged: ${label}`,
        `Sportsbook stake $${gStake.toFixed(2)} (pays $${gPay.toFixed(2)}) but only ${filled.toFixed(2)} of ${remaining.toFixed(2)} Polymarket shares filled.` +
          (stop ? ` Stopped because ${stop}.` : "") +
          ` Still exposed on ${remainingNow.toFixed(2)} shares -- check Polymarket and finish by hand if needed.`,
        "urgent",
      );
    } catch (e: any) { console.error("partial-fill alert failed:", e?.message ?? e); }
  }
  return { mode, filled, haveNow: have + filled, remainingNow, wanted: cashMode ? have + remaining : gPay, avgPaid: avg, costEst: spent, done, stop, ceiling, p0 };
}

const NTFY_TOPIC = Bun.env.NTFY_TOPIC ?? "";
const ALERT_MIN_PCT = Number(Bun.env.ALERT_MIN_PCT ?? 5);
const ALERT_MIN_PCT_LIVE = Number(Bun.env.ALERT_MIN_PCT_LIVE ?? 3);
const ALERT_ANY_PCT = Math.min(ALERT_MIN_PCT, ALERT_MIN_PCT_LIVE);
const ALERT_BANKROLL = Number(Bun.env.ALERT_BANKROLL ?? 100);
const ALERT_COOLDOWN_MS = 10 * 60000;
const PAGE_URL = Bun.env.ARB_PAGE_URL ?? "https://vestax-arb-production.up.railway.app/";
const MIN_LIQ_USD = Number(Bun.env.ARB_MIN_LIQ_USD ?? 10);
const LIQ_CUSHION = Number(Bun.env.ARB_LIQ_CUSHION ?? 1.25);
const SLIP_KEEP = Number(Bun.env.ARB_SLIP_KEEP ?? 0.5);
function bookLevel(x: any): { p: number; q: number } | null {
  const num = (v: any) => { const n = Number(typeof v === "object" && v ? v.value : v); return Number.isFinite(n) ? n : NaN; };
  const p = num(x?.px ?? x?.price), q = num(x?.qty ?? x?.quantity ?? x?.size ?? x?.shares);
  return p > 0 && p < 1 && q > 0 ? { p, q } : null;
}
function walkBuy(levels: { p: number; q: number }[], maxRaw: number, cash: number) {
  let left = cash, shares = 0, spent = 0;
  for (const l of levels) {
    if (l.p > maxRaw || left <= 0.005) break;
    const cps = costPerShare(l.p), take = Math.min(left, l.q * cps);
    shares += take / cps; spent += take; left -= take;
  }
  return { shares, spent, left };
}
// ---- FRESH LIVE BOVADA PRICE (start) ----
// Bovada's public price list is at least ~50 s old for live games, so a live Bovada arb found from it is usually a phantom (the real line has moved).
// Before such an arb is listed, alerted or auto-bought, ask the VPS for Bovada's exact price right now and recompute the edge on that.
const FRESH_URL = (Bun.env.BETTOR_URL ?? "").replace(/\/+$/, "");
const FRESH_KEY = Bun.env.BETTOR_KEY ?? "";
const freshCache = new Map<string, { at: number; v: number | null | undefined }>();
const LIVE_BVD_MIN_PCT = Number(Bun.env.ARB_LIVE_BVD_MIN_PCT ?? 0.3);   // a live Bovada arb must still be at least this good on the fresh price to be LISTED (auto-fire has its own, higher floor of 1%)
// number = the exact decimal price now; null = Bovada says that line isn't open; undefined = couldn't ask (VPS down, or the Bovada login is dead)
async function bvdFreshOdds(outcomeId: string): Promise<number | null | undefined> {
  const hit = freshCache.get(outcomeId);
  if (hit && Date.now() - hit.at < 4000) return hit.v;
  let v: number | null | undefined = undefined;
  try {
    if (FRESH_URL && FRESH_KEY) {
      const r = await fetch(`${FRESH_URL}/bvd-price?outcomeId=${encodeURIComponent(outcomeId)}`, { headers: { "x-bettor-key": FRESH_KEY }, signal: AbortSignal.timeout(6000) });
      const j: any = await r.json().catch(() => ({}));
      if (r.ok && !j?.error) v = j.http === 200 && j.status === "AVAILABLE" && Number(j.price) > 1 ? Number(j.price) : null;
    }
  } catch {}
  freshCache.set(outcomeId, { at: Date.now(), v });
  if (freshCache.size > 300) for (const [k, x] of freshCache) if (Date.now() - x.at > 60000) freshCache.delete(k);
  return v;
}
const staleNoted = new Map<string, number>();
function staleNote(label: string, text: string) {
  if (Date.now() - (staleNoted.get(label) ?? 0) < 120000) return;
  staleNoted.set(label, Date.now());
  console.log(`LIVE-BVD ${label}: ${text}`);
}
// ---- FRESH LIVE BOVADA PRICE (end) ----

// ---- DEPTH-AWARE SIZING (start) ----
// The scanner lists an arb whenever SOME safe size fits Polymarket's order book (>= ARB_LIST_MIN_TOTAL dollars across both legs); it no longer hides an
// arb just because the full bankroll doesn't fit. The buy then sizes to the same book: it shrinks the Polymarket cash to what the book can fill at an
// acceptable price, and sizes the sportsbook leg to match so both outcomes stay positive. Never above the bankroll.
const SIZE_BANKROLL = Number(Bun.env.ARB_AUTO_BANKROLL ?? Bun.env.ALERT_BANKROLL ?? 100);
const LIST_MIN_TOTAL = Number(Bun.env.ARB_LIST_MIN_TOTAL ?? 6);
async function loadBookLevels(slug: string, long: boolean): Promise<{ levels: { p: number; q: number }[]; failed: boolean }> {
  let levels: { p: number; q: number }[] = [];
  try {
    const d = (await pm.markets.book(slug))?.marketData;
    const raw = long ? (d?.offers ?? d?.asks ?? []) : (d?.bids ?? []);
    levels = (Array.isArray(raw) ? raw : []).map(bookLevel).filter(Boolean) as { p: number; q: number }[];
    if (!long) levels = levels.map((l) => ({ p: 1 - l.p, q: l.q }));
    levels.sort((x, y) => x.p - y.p);
    return { levels, failed: false };
  } catch (e: any) { console.error("book failed", slug, e?.message ?? e); return { levels, failed: true }; }
}
function depthCash(levels: { p: number; q: number }[], maxRaw: number) {
  let depth = 0;
  for (const l of levels) { if (l.p > maxRaw) break; depth += l.q * costPerShare(l.p); }
  return depth;
}
// biggest whole-dollar pair (sportsbook stake, Polymarket cash) up to `bankroll` whose Polymarket leg the book can actually fill, or null
function sizeFromLevels(levels: { p: number; q: number }[], bankroll: number, dGt: number, dPm: number): { sg: number; sp: number } | null {
  let bank = Math.floor(bankroll);
  const ia = 1 / dPm, ib = 1 / dGt;
  for (let i = 0; i < 16 && bank >= 4; i++) {
    const w = wholePair(bank, dGt, dPm);
    if (!w) return null;
    const [sg, sp] = w;
    const maxRaw = breakEvenPrice((sg + sp) / sg);
    const fill = walkBuy(levels, maxRaw, sp);
    const profitQ = Math.min(sg * dGt, sp * dPm) - sg - sp;
    const profitA = Math.min(sg * dGt, fill.shares) - sg - fill.spent;
    if (fill.left < 0.5 && profitA >= Math.max(0.01, profitQ * SLIP_KEEP)) return { sg, sp };
    // the book can't fill that much: aim at what it can (with a cushion), then re-split the sportsbook leg to match
    const can = depthCash(levels, maxRaw);
    const targetSp = Math.min(sp * 0.85, can * 0.9);
    if (!(targetSp >= 2)) return null;
    bank = Math.floor((targetSp * (ia + ib)) / ia);
  }
  return null;
}
async function sizeStakes(slug: string, long: boolean, dGt: number, dPm: number, bankroll: number): Promise<{ sg: number; sp: number } | null | undefined> {
  const { levels, failed } = await loadBookLevels(slug, long);
  if (failed) return undefined;               // couldn't read the book: caller falls back to the plain bankroll split
  if (!levels.length) return null;            // a real, empty book: nothing to buy
  return sizeFromLevels(levels, bankroll, dGt, dPm);
}
// Right before a buy: how much Polymarket cash is on offer at or under the break-even price for THESE stakes, read fresh. { failed: true } = the book could not be read.
async function depthGuard(slug: string, long: boolean, dGt: number, dPm: number, sg: number, sp: number): Promise<{ depth: number; failed: boolean }> {
  const { levels, failed } = await loadBookLevels(slug, long);
  if (failed) return { depth: 0, failed: true };
  if (!levels.length) return { depth: 0, failed: false };
  return { depth: depthCash(levels, breakEvenPrice((sg + sp) / sg)), failed: false };
}
async function pmDepth(slug: string, long: boolean, dPm: number, dGt: number, topLiq: number): Promise<{ ok: boolean; depth: number; need: number; size?: number }> {
  const need = LIST_MIN_TOTAL;
  const { levels, failed } = await loadBookLevels(slug, long);
  // an empty book that loaded fine means there is nothing there right now (real thin-market risk); a failed fetch is a transient error and may fall
  // back on the scan-time estimate. Treating the two the same let unhedged bets through on thin basketball markets before.
  if (!levels.length) return failed ? { ok: topLiq >= need * 2, depth: topLiq, need } : { ok: false, depth: 0, need };
  const sized = sizeFromLevels(levels, SIZE_BANKROLL, dGt, dPm);
  const depth = sized ? depthCash(levels, breakEvenPrice((sized.sg + sized.sp) / sized.sg)) : 0;
  return { ok: !!sized && sized.sg + sized.sp >= LIST_MIN_TOTAL, depth, need, size: sized ? sized.sg + sized.sp : 0 };
}
// logs why a 2%+ arb was dropped for thin depth (at most once per 2 minutes per game), so a vanished arb always leaves a reason in the log
const dropAt = new Map<string, number>();
function dropNote(label: string, pct: number, dp: { depth?: number; size?: number }) {
  if (pct < 2) return;
  const now = Date.now();
  if (now - (dropAt.get(label) ?? 0) < 120000) return;
  dropAt.set(label, now);
  console.log(`DROP ${label}: ${pct.toFixed(1)}% edge, but Polymarket's book is too thin for a safe size (room about $${Math.round(dp.depth ?? 0)}, biggest safe total $${Math.round(dp.size ?? 0)})`);
}
// ---- DEPTH-AWARE SIZING (end) ----
const alerted = new Map<string, number>();
// Bovada shows American odds, so phone alerts give Bovada's price in American (+150 / -147). Every other book stays in decimal.
const americanOdds = (dec: number) => !(dec > 1) ? String(dec) : dec >= 2 ? "+" + Math.round((dec - 1) * 100) : String(Math.round(-100 / (dec - 1)));
const oddsText = (book: string, dec: number) => (String(book).toLowerCase() === "bovada" ? americanOdds(dec) : dec.toFixed(2));
async function ntfy(title: string, body: string, priority = "high", click?: string | null, actions?: string): Promise<boolean> {
  if (!NTFY_TOPIC) return false;
  try {
    const headers: Record<string, string> = { Title: title, Priority: priority, Tags: "moneybag" };
    if (actions) headers.Actions = actions;
    const r = await fetch(`https://ntfy.sh/${NTFY_TOPIC}`, { method: "POST", headers, body });
    console.log(`ALERT "${title}" -> ${r.status}`);
    return r.ok;
  } catch (e: any) { console.error("alert failed:", e?.message ?? e); return false; }
}
function alertArb(a: { key: string; pct: number; sport: string; league: string; live: boolean; start: number; pmName: string; pmCents: number; pmLiq: number; gtName: string; gtLabel?: string; gtOdds: number; stakePm: number; stakeGt: number; pmUrl?: string | null; gtUrl?: string | null }) {
  if (!NTFY_TOPIC || a.pct < (a.live ? ALERT_MIN_PCT_LIVE : ALERT_MIN_PCT)) return;
  if (Date.now() - (alerted.get(a.key) ?? 0) < ALERT_COOLDOWN_MS) return;
  alerted.set(a.key, Date.now());
  const lab = a.gtLabel ?? "Goated";
  const when = a.live ? "LIVE now" : Number.isFinite(a.start)
    ? "starts " + new Date(a.start).toLocaleTimeString("en-US", { timeZone: "America/Los_Angeles", hour: "numeric", minute: "2-digit" }) + " PT" : "pre-match";
  const dPm = (a.stakeGt * a.gtOdds) / a.stakePm;
  const w = wholePair(ALERT_BANKROLL, a.gtOdds, dPm);
  const sg = w ? w[0] : a.stakeGt, sp = w ? w[1] : a.stakePm;
  const fmt = (x: number) => (w ? String(x) : x.toFixed(2));
  const locked = Math.min(sg * a.gtOdds, sp * dPm) - sg - sp;
  const body = [
    `${a.sport} · ${a.league} · ${when}`,
    `1) ${lab}: ${a.gtName} @ ${oddsText(lab, a.gtOdds)} -> bet $${fmt(sg)}`,
    `2) Polymarket: ${a.pmName} @ ${a.pmCents}c -> bet $${fmt(sp)}` + (a.pmLiq ? ` (depth ~$${Math.round(a.pmLiq)})` : ""),
    `Locks about +$${locked.toFixed(2)} (${((100 * locked) / (sg + sp)).toFixed(2)}%) on $${fmt(sg + sp)}.`,
    a.live ? "LIVE: prices move fast and big live gaps are often stale - check both sides." : "Confirm both prices before betting.",
  ].join("\n");
  const acts: string[] = [];
  if (a.gtUrl) acts.push(`view, Open ${lab}, ${a.gtUrl}`);
  if (a.pmUrl) acts.push(`view, Open Polymarket, ${a.pmUrl}`);
  acts.push(`view, Arbs page, ${PAGE_URL}`);
  void ntfy(`ARB ${a.pct.toFixed(1)}% ${a.sport}${a.live ? " LIVE" : ""}`, body, "high", a.gtUrl || a.pmUrl, acts.join("; "));
}
// ---------- circuit breaker ----------
// What we can actually see in real time is whether a hedge attempt filled, not whether a bet later
// settles correctly -- that settlement visibility gap (tennis retirements, boxing no-shows, Goated
// voiding a leg) isn't something a check like this can close; it has to stay a decision about which
// sports to auto-trade unattended, not an engineering problem. What repeated fill failures DO
// reliably signal is a systemic matching/pricing problem in progress (exactly what happened with the
// live-basketball zero-fills tonight: 41 of 46 attempts filled nothing). So this breaker watches for
// that pattern specifically -- several hedge attempts in a row failing to get meaningfully filled --
// and pauses trading automatically rather than let a bad pattern repeat all night unattended.
const BREAKER_CONSEC_FAILS = Number(Bun.env.ARB_BREAKER_FAILS ?? 5);
const BREAKER_WINDOW_MIN = Number(Bun.env.ARB_BREAKER_WINDOW_MIN ?? 30);
const BREAKER_FILL_OK = 0.5; // a leg filled at least half of what was wanted counts as "worked"
let breakerTripped = false, breakerCheckedAt = 0, breakerCheckedCache = false;
async function checkCircuitBreaker(): Promise<boolean> {
  if (breakerTripped) return true;
  if (Date.now() - breakerCheckedAt < 5000) return breakerCheckedCache; // avoid a DB hit on every single trade() call
  breakerCheckedAt = Date.now();
  const rows = await sql`SELECT filled_shares, wanted_shares FROM arb_trades
    WHERE created_at > now() - interval '1 minute' * ${BREAKER_WINDOW_MIN}
    ORDER BY created_at DESC LIMIT 20`;
  let consec = 0;
  for (const r of rows as any[]) {
    const wanted = Number(r.wanted_shares ?? 0), filled = Number(r.filled_shares ?? 0);
    const ok = wanted > 0 && filled / wanted >= BREAKER_FILL_OK;
    if (ok) break;
    consec++;
  }
  breakerCheckedCache = consec >= BREAKER_CONSEC_FAILS;
  if (breakerCheckedCache && !breakerTripped) {
    breakerTripped = true;
    await ntfy(
      "🛑 Trading paused automatically",
      `${consec} hedge attempts in a row filled under ${Math.round(BREAKER_FILL_OK * 100)}% within the last ${BREAKER_WINDOW_MIN} minutes. One-tap buying is disabled until you re-enable it (POST /api/breaker/reset, or redeploy).`,
      "max"
    );
    console.log(`BREAKER-TRIPPED consec=${consec} window=${BREAKER_WINDOW_MIN}m`);
  }
  return breakerCheckedCache;
}

const SUSPICIOUS_PCT = Number(Bun.env.ARB_SUSPICIOUS_PCT ?? 8);
// Safety-net audit for the two bug classes found and fixed on 2026-10-17 (a stale-liquidity fallback
// that let a near-empty Polymarket order book through, and a percentage sanity cap that only applied
// to the cross-book feed path, never the direct Polymarket-vs-Goated path -- see the comments on
// pmDepth and the FEED_MAX_PCT checks in the main scan loop). Both are fixed going forward, but this
// stays on as a backstop: any EXECUTED trade (filled_shares > 0) whose recorded profit_pct is still
// unusually high gets flagged here, once, instead of requiring someone to notice only by manually
// cross-referencing Goated screenshots against Polymarket activity after the fact, the way we found
// the Josef Zabransky / Radim Urbaniec case (a 59% "edge" that turned out to be two different
// real-world matches mistakenly paired as one -- both legs lost, which a real hedge cannot do).
// IMPORTANT LIMITATION: this can only check the numbers already on our own side (the recorded pct,
// the Polymarket fill). There is no automated visibility into Goated's own settlement outcome -- so
// this is a "go double-check this one" prompt, not a definitive verdict that anything was wrong.
async function auditSuspiciousTrades() {
  let rows: any[] = [];
  try {
    rows = await sql`
      SELECT t.id, t.opp_key, t.goated_stake, t.goated_payout, t.filled_shares, t.cost_est,
             o.sport, o.league, o.player_a, o.player_b, o.profit_pct
      FROM arb_trades t
      JOIN arb_opps o ON o.opp_key = t.opp_key
      WHERE t.filled_shares > 0 AND t.pct_reviewed = false AND o.profit_pct > ${SUSPICIOUS_PCT}
      ORDER BY t.id ASC
      LIMIT 50`;
  } catch (e: any) { console.error("suspicious-trade audit query failed:", e?.message ?? e); return; }
  for (const r of rows) {
    const matchup = `${r.player_a} vs ${r.player_b}`;
    const pct = Number(r.profit_pct), cost = Number(r.cost_est ?? 0);
    console.log(`SUSPICIOUS-PCT trade #${r.id} ${matchup} (${r.sport}, ${r.league}) profit_pct=${pct.toFixed(1)}% goated_stake=$${r.goated_stake} pm_cost=$${cost.toFixed(2)}`);
    void ntfy(
      `Double-check this one: ${matchup}`,
      `This hedge showed a ${pct.toFixed(1)}% edge (${r.league}) -- unusually high, worth confirming the Goated side actually settled as a win. Goated stake $${r.goated_stake}, Polymarket cost ~$${cost.toFixed(2)}. If Goated also lost or was voided, this pairing was likely bad.`,
      "default",
    );
    try { await sql`UPDATE arb_trades SET pct_reviewed = true WHERE id = ${r.id}`; }
    catch (e: any) { console.error("suspicious-trade audit mark-reviewed failed for", r.id, e?.message ?? e); }
  }
}
(async () => { while (true) { try { await auditSuspiciousTrades(); } catch (e: any) { console.error("suspicious-trade audit failed", e?.message ?? e); } await Bun.sleep(10 * 60000); } })();
function alertCross(key: string, pct: number, sport: string, matchup: string, live: boolean, start: number,
  legA: { book: string; name: string; odds: number; url?: string | null }, legB: { book: string; name: string; odds: number; url?: string | null }) {
  if (!NTFY_TOPIC || pct < (live ? ALERT_MIN_PCT_LIVE : ALERT_MIN_PCT)) return;
  if (Date.now() - (alerted.get(key) ?? 0) < ALERT_COOLDOWN_MS) return;
  alerted.set(key, Date.now());
  const when = live ? "LIVE now" : Number.isFinite(start)
    ? "starts " + new Date(start).toLocaleTimeString("en-US", { timeZone: "America/Los_Angeles", hour: "numeric", minute: "2-digit" }) + " PT" : "pre-match";
  const w = wholePair(ALERT_BANKROLL, legA.odds, legB.odds);
  const ia = 1 / legA.odds, ib = 1 / legB.odds;
  const sa = w ? w[0] : Math.round((ALERT_BANKROLL * ia) / (ia + ib)), sb = w ? w[1] : ALERT_BANKROLL - sa;
  const locked = Math.min(sa * legA.odds, sb * legB.odds) - sa - sb;
  const body = [
    `${sport} · ${matchup} · ${when}`,
    `1) ${FEED_LABEL[legA.book] ?? legA.book}: ${legA.name} @ ${oddsText(legA.book, legA.odds)} -> bet $${sa}`,
    `2) ${FEED_LABEL[legB.book] ?? legB.book}: ${legB.name} @ ${oddsText(legB.book, legB.odds)} -> bet $${sb}`,
    `Locks about +$${locked.toFixed(2)} (${((100 * locked) / (sa + sb)).toFixed(2)}%) on $${sa + sb}. No Polymarket leg -- place both bets by hand and confirm both prices first.`,
  ].join("\n");
  const acts: string[] = [];
  if (legA.url) acts.push(`view, Open ${FEED_LABEL[legA.book] ?? legA.book}, ${legA.url}`);
  if (legB.url) acts.push(`view, Open ${FEED_LABEL[legB.book] ?? legB.book}, ${legB.url}`);
  acts.push(`view, Arbs page, ${PAGE_URL}`);
  void ntfy(`ARB ${pct.toFixed(1)}% ${sport}${live ? " LIVE" : ""}`, body, "high", legA.url || legB.url, acts.join("; "));
}

const pairKey = (a: string, b: string) => [a, b].sort().join("-");
// confirmed live: Goated is rate-limiting us with 429s on a large fraction of tournament fetches
// every single refresh cycle (every ~240s, refreshGoated blasts all ~112 tournaments at once with
// only 4-way concurrency and no backoff) -- the old behavior just logged the 429 and permanently
// dropped that tournament's events for the whole cycle, which is why the catalogue was flickering
// between a tiny, inconsistent subset of sports refresh to refresh instead of holding steady.
// Retrying a 429 after a short wait, honoring Retry-After if Goated sends one, is the direct fix.
// Every Goated request goes through one shared gate: at most GT_CONC at a time, and after any 429 everyone pauses GT_PAUSE_MS. The catalogue refresh and the per-game
// market lookups used to fire together (10+ at once) and trigger a storm of 429s; that, not the sweep size, is what made scans run past the 45-second stale line.
const GT_CONC = Number(Bun.env.ARB_GT_CONC ?? 3), GT_PAUSE_MS = Number(Bun.env.ARB_GT_PAUSE_MS ?? 2000);
// ...and requests are also PACED: a new one may start only every GT_GAP_MS (default 250 ms, about 4 a second). Limiting how many run at once was not enough: the log showed
// Goated refusing even the first request after every pause, which means it limits the rate over time, not just bursts. Two lanes: the per-game market lookups that live
// arbs depend on go first (hi), the big catalogue refresh waits its turn (lo).
// The gap is ADAPTIVE because Goated does not publish its limit: it starts at ARB_GT_GAP_MS, grows 30% after every 429 (up to 1 s), and eases back down
// 5% per good answer once 15 s have passed without a 429, so it settles just under whatever Goated will accept.
const GT_GAP_MS = Number(Bun.env.ARB_GT_GAP_MS ?? 300), GT_GAP_MIN = 150, GT_GAP_MAX = 1000;
let gtGap = GT_GAP_MS, gtLast429 = 0;
let gtActive = 0, gtActiveLo = 0, gtPauseUntil = 0, gtNext = 0, gtPumping = false;
let gtWake: (() => void) | null = null;
const gtQ: { hi: (() => void)[]; lo: (() => void)[] } = { hi: [], lo: [] };
function gtPump() {
  if (gtPumping) return;
  gtPumping = true;
  (async () => {
    try {
      while (gtQ.hi.length || gtQ.lo.length) {
        if (gtActive >= GT_CONC) { await new Promise<void>((r) => { gtWake = r; }); continue; }
        // the big catalogue refresh (lo) may use at most GT_CONC-1 slots, so a game-market lookup for a live game (hi) always finds one free
        if (!gtQ.hi.length && gtActiveLo >= Math.max(1, GT_CONC - 1)) { await new Promise<void>((r) => { gtWake = r; }); continue; }
        const wait = Math.max(gtNext, gtPauseUntil) - Date.now();
        if (wait > 0) { await Bun.sleep(wait); continue; }
        const isHi = gtQ.hi.length > 0;
        const grant = gtQ.hi.shift() ?? gtQ.lo.shift();
        if (!grant) continue;
        gtNext = Date.now() + gtGap;
        gtActive++;
        if (!isHi) gtActiveLo++;
        (grant as any).lo = !isHi;
        grant();
      }
    } finally { gtPumping = false; }
  })();
}
async function gtGate<T>(fn: () => Promise<T>, hi = false): Promise<T> {
  await new Promise<void>((r) => { (hi ? gtQ.hi : gtQ.lo).push(r); if (hi) { const w = gtWake; gtWake = null; w?.(); } gtPump(); });   // a live-game lookup wakes the queue at once
  try { return await fn(); }
  finally { gtActive--; if (!hi) gtActiveLo--; const w = gtWake; gtWake = null; w?.(); gtPump(); }
}
// tries = how many 429 retries; the wait is capped at 3 s so one throttled call can no longer hold a whole scan for half a minute.
async function gt(path: string, attempt = 0, tries = 3, hi = false): Promise<any> {
  const r = await gtGate(() => fetch(GT + path, { headers: { "user-agent": UA, accept: "application/json" }, signal: AbortSignal.timeout(12000) }), hi);
  if (r.status === 429) { gtPauseUntil = Math.max(gtPauseUntil, Date.now() + GT_PAUSE_MS); gtGap = Math.min(GT_GAP_MAX, Math.round(gtGap * 1.3)); gtLast429 = Date.now(); }
  else if (r.ok && Date.now() - gtLast429 > 15000) gtGap = Math.max(GT_GAP_MIN, gtGap * 0.95);
  if (r.status === 429 && attempt < tries) {
    const ra = Number(r.headers.get("retry-after"));
    await Bun.sleep(Math.min(3000, Number.isFinite(ra) && ra > 0 ? ra * 1000 : 800 * (attempt + 1)));
    return gt(path, attempt + 1, tries, hi);
  }
  if (!r.ok) throw new Error(`goated ${r.status} ${path}`);
  return (await r.json())?.data;
}
async function pool<T>(items: T[], n: number, fn: (x: T) => Promise<void>) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) await fn(items[i++]); }));
}
const pmDecimal = (p: number) => 1 / (p + FEE * p * (1 - p));
const pid = (s: any) => String((s?.team?.providerIds ?? []).find((p: any) => p.provider === "PROVIDER_ODDSPAPI")?.providerId ?? "");
const srId = (s: any) => {
  const v = String((s?.team?.providerIds ?? []).find((p: any) => p.provider === "PROVIDER_SPORTRADAR" && String(p.providerId).startsWith("sr:competitor:"))?.providerId ?? "");
  return v.replace("sr:competitor:", "");
};
const pmEventUrl = (slug: any) => (slug ? `https://polymarket.us/event/${slug}` : null);
const BAD_TYPE = new RegExp(
  Bun.env.ARB_BAD_TYPE ||
    "spread|total|handicap|draw|1x2|three|half|quarter|period|inning|set_|map_|round|prop|over|under|exact|score|first_|second_|third_|fourth_|touchdown|player|futures|election",
  "i",
);
// soccer's total-market type name is inferred from the pattern its own winner market uses
// ("soccer_team_full_time_winner", confirmed in the Goated/Polymarket catalogue logs) -- not
// independently confirmed, but the naming convention is consistent across every other sport here.
const TOT_TYPE = /^(football|basketball|baseball)_team_full_game_total$|^soccer_team_full_time_total$/;
const SPREAD_TYPE = /^(football|basketball|baseball)_team_full_game_spread$/;
const OT_OK = /(overtime|extra innings?) (is |are )?included|includes? (overtime|extra innings?)|including (overtime|extra innings?)|incl\.? (overtime|extra innings?)/i;
const TEAM_SPORTS = /football|basketball|baseball|esports/i;
// NOTE: esports here is inferred from Polymarket's apparent sportsMarketType naming convention
// (an "esports_" prefix, matching how "tennis_" and "football_..." are already used elsewhere in
// this file) -- not confirmed against real esports market payloads. Check logs after deploy.
const NAME_TYPE = /(football|basketball|baseball|hockey|nhl|nba|ncaab|nfl|ncaaf|cbb|mlb|esports).*(winner|moneyline)|^moneyline$/i;
const NAME_BAD = /spread|total|handicap|half|quarter|period|inning|first_|second_|third_|fourth_|touchdown|player|prop|over|under|exact|score|futures|champion|season|conference|division|efootball|esoccer|soccer|full_time|tie|draw/i;
// soccer's winner market is 3-way (home/draw/away) -- it must NEVER be treated as an arbable
// two-way moneyline (that's exactly the tie risk soccer totals-only support exists to avoid).
// This exact-string exception exists only to pull team names off that market for matching
// purposes; SOCCER_WINNER_TYPE itself is never read anywhere a moneyline odds pair gets built.
const SOCCER_WINNER_TYPE = "soccer_team_full_time_winner";
// confirmed directly against Polymarket's public /sports/market-types endpoint: esports' full-match
// winner type is "esports_match_result", not the "esports_team_full_game_winner" pattern guessed
// earlier -- that guess happened to still work for ID-matching (the isEsports startsWith("esports_")
// check doesn't care about the suffix) but NAME_TYPE requires "winner" or "moneyline" in the string,
// which "_result" never satisfies. This is likely why esports has never once appeared in any log --
// any esports market without a usable provider ID had nothing to fall back to.
const ESPORTS_RESULT_TYPE = "esports_match_result";
// confirmed in real production logs this session: "esports_map_winner_2" etc. -- a specific map's
// own winner, distinct from the full-match "esports_match_winner". Map-level moneylines carry the
// map number right in the type string, which is what lets this get threaded through as its own
// matching dimension (g.mapNum) without touching how every other sport/market here works.
const ESPORTS_MAP_WINNER_TYPE = /^esports_map_winner_(\d+)$/;
const STOPW = new Set(["the", "of", "university", "univ", "college", "fc", "men", "mens", "women", "womens"]);
const DIR: Record<string, string[]> = { se: ["south", "east"], sw: ["south", "west"], ne: ["north", "east"], nw: ["north", "west"] };
const isFem = (s: any) => /\b(lady|ladies|women'?s?|female)\b|\(w\)/i.test(String(s ?? ""));
function toks(s: any): string[] {
  let x = String(s ?? "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  x = x.replace(/&/g, " and ").replace(/\(([^)]*)\)/g, " $1 ").replace(/[^a-z0-9 ]+/g, " ");
  const raw = x.split(/\s+/).filter(Boolean);
  const out: string[] = [];
  raw.forEach((w, i) => {
    const w2 = w === "st" ? (i === raw.length - 1 ? "state" : "saint") : w;
    if (DIR[w2]) out.push(...DIR[w2]); else out.push(w2);
  });
  return out.filter((w) => !STOPW.has(w));
}
// common US college-sports shorthand: "K-State" for "Kansas State", "N.C. State"-style forms, etc. --
// a single-letter token immediately followed by "state" is a well-known abbreviation convention, not
// two unrelated words. Confirmed needed from a live FEED-NOMATCH: Polymarket's "K-State" vs Bovada's
// "Kansas State" scored only 0.50 (below the 0.75 threshold) with no other overlap mechanism, even
// though they're the same team -- toks() turns "K-State" into ["k","state"], which only shares
// "state" with ["kansas","state"], and nothing already in sim() bridges a single-letter initial to
// the full word it stands for.
const abbrState = (xs: string[], ys: string[]) =>
  xs.length === 2 && xs[1] === "state" && xs[0].length === 1 && ys.includes("state") && ys[0]?.[0] === xs[0];
function sim(a: string, b: string): number {
  const A = toks(a), B = toks(b);
  if (!A.length || !B.length) return 0;
  if (abbrState(A, B) || abbrState(B, A)) return 1;
  const sa = new Set(A), sb = new Set(B);
  let inter = 0;
  for (const w of sa) if (sb.has(w)) inter++;
  if (!inter) return 0;
  const dice = (2 * inter) / (sa.size + sb.size);
  const sh = A.length <= B.length ? A : B, lg = A.length <= B.length ? B : A;
  if (sh.every((w) => lg.includes(w))) {
    if (sh.length === lg.length) return 1;
    const prefix = sh.every((w, i) => lg[i] === w);
    const nick = sh.length === 1 && lg[lg.length - 1] === sh[0];
    if (prefix || nick) return Math.max(dice, 0.85);
  }
  return dice;
}
const bestSim = (xs: string[], ys: string[]) => { let m = 0; for (const x of xs) for (const y of ys) m = Math.max(m, sim(x, y)); return m; };
const variants = (side: any) =>
  [...new Set([side?.team?.name, side?.team?.safeName, side?.team?.alias, side?.description].filter(Boolean).map(String))];
const teamNames = (side: any) => [...new Set([side?.team?.name, side?.team?.safeName, side?.team?.alias].filter(Boolean).map(String))];
const fullName = (side: any) => {
  const n = String(side?.team?.name ?? "").trim(), d = String(side?.description ?? "").trim();
  if (n && d) {
    const tn = toks(n), td = toks(d);
    return td.every((w) => tn.includes(w)) ? n : `${n} ${d}`;
  }
  return n || d;
};

let gtSports: { slug: string; name: string; winnerId: string }[] = [];
let gtEvents = new Map<string, any>();
let gtTeamList: any[] = [];
let gtCatAt = 0;
// full pool of competitor ids seen across every Goated table tennis event (not just paired ones --
// pairKey requires an exact pair match, which is stricter than "does this id exist anywhere in
// Goated's table tennis competitor pool at all"). Used by the overlap diagnostic below to answer,
// with real evidence rather than eyeballing a handful of samples, whether PM's and Goated's id
// schemes for table tennis can ever line up.
let gtTtAllIds = new Set<string>();
const GT_CAT_TTL_MS = Number(Bun.env.ARB_GT_CAT_TTL_MS ?? 420000);   // tournament event lists change slowly; refreshing ~200 of them every 4 minutes was a big share of the Goated traffic
async function refreshGoated() {
  if (Date.now() - gtCatAt < GT_CAT_TTL_MS && gtEvents.size) return;
  const sports = (await gt("/listing/sports?lang=en")) ?? [];
  if (!gtCatAt) console.log(`RAW GOATED SPORTS: ${JSON.stringify(sports.map((s: any) => ({ name: s.name, slug: s.slug, markets: (s.defaultMarkets ?? []).map((m: any) => m.name) })))}`);
  gtSports = sports
    .map((s: any) => {
      const w = (s.defaultMarkets ?? []).find((m: any) => /^winner/i.test(m.name ?? ""));
      return w ? { slug: s.slug, name: s.name, winnerId: w.id } : null;
    })
    .filter(Boolean);
  const tourns: { sport: any; slug: string; name: string; cslug: string }[] = [];
  await pool(gtSports, 3, async (sp) => {
    try {
      const cats = (await gt(`/listing/sport/${sp.slug}/all-categories?lang=en`)) ?? [];
      for (const c of cats) for (const t of c.tournaments ?? []) tourns.push({ sport: sp, slug: t.slug, name: t.name, cslug: String(c.slug ?? c.category_slug ?? "") });
    } catch (e: any) { console.error("goated sport failed", sp.slug, e?.message ?? e); }
  });
  const m = new Map<string, any>();
  const ttIds = new Set<string>();
  // After a restart the catalogue is empty, and the paced refresh takes minutes: publish what has been loaded so far every 15 tournaments, so Goated games start
  // appearing within seconds instead of only when the whole refresh finishes. Later refreshes still swap in at the end, so a half-loaded list never replaces a good one.
  const firstLoad = gtEvents.size === 0;
  let doneT = 0;
  const publishPartial = () => { gtEvents = new Map(m); gtTtAllIds = new Set(ttIds); gtTeamList = [...gtEvents.values()].filter((e: any) => TEAM_SPORTS.test(e.sport.name)); };
  await pool(tourns, 4, async (t) => {
    try {
      for (const e of (await gt(`/listing/tournament/${t.slug}/all-events?lang=en`)) ?? []) {
        const comps = (e.competitors ?? []).map((c: any) => ({ id: String(c.external_id ?? "").replace(/^sr:competitor:/, ""), q: c.qualifier, name: c.name }));
        if (t.sport.name === "Table Tennis") for (const c of comps) if (c.id) ttIds.add(c.id);
        if (comps.length !== 2 || comps.some((c: any) => !c.id)) continue;
        const url = t.cslug ? `https://www.goated.com/sports/${t.sport.slug}/${t.cslug}/${t.slug}/${e.slug}` : `https://www.goated.com/sports/${t.sport.slug}`;
        m.set(pairKey(comps[0].id, comps[1].id), { slug: e.slug, status: e.status, scheduled: e.scheduled, league: t.name, sport: t.sport, comps, url });
      }
    } catch (e: any) { console.error("goated tournament failed", t.slug, e?.message ?? e); }
    if (firstLoad && ++doneT % 15 === 0) publishPartial();
  });
  gtEvents = m;
  gtTtAllIds = ttIds;
  gtTeamList = [...m.values()].filter((e) => TEAM_SPORTS.test(e.sport.name));
  gtCatAt = Date.now();
  const per: Record<string, number> = {};
  for (const e of m.values()) per[e.sport.name] = (per[e.sport.name] ?? 0) + 1;
  console.log(`Goated catalogue: ${gtSports.length} two-way sports, ${tourns.length} tournaments, ${m.size} events ${JSON.stringify(per)}`);
}
(async () => { while (true) { try { await refreshGoated(); } catch (e: any) { console.error("goated catalogue refresh failed", e?.message ?? e); } await Bun.sleep(5000); } })();

let gtWinnerFallbackDiagN = 0;
function gtWinnerFrom(mk: any[], ev: any): Record<string, number> | null {
  // confirmed live bug: when the primary winnerId lookup misses for a sport/league, the fallback
  // below used to grab ANY market titled "Winner..." with no check at all for whether it was
  // actually the full-game market -- a "Winner - 2nd Quarter" title matches /^winner/i just as well
  // as the real one, and silently paired a full-game Polymarket moneyline against a Goated bet that
  // only cares who wins one quarter. Excluding period-qualified titles here closes that specific gap.
  const PERIOD_TITLE = /half|quarter|period|1st|2nd|3rd|4th|set|map|inning|overtime|\bot\b|extra/i;
  const byId = mk.find((x: any) => x.id === ev.sport.winnerId);
  const w = byId ?? mk.find((x: any) => /^winner/i.test(x.title ?? "") && !PERIOD_TITLE.test(String(x.title ?? "")));
  if (!byId && w && gtWinnerFallbackDiagN < 20) {
    gtWinnerFallbackDiagN++;
    console.log(`GT-WINNER-FALLBACK #${gtWinnerFallbackDiagN} sport=${ev.sport.name} league=${ev.league ?? "?"} winnerId=${ev.sport.winnerId} matched title=${JSON.stringify(w.title)} id=${w.id}`);
  }
  if (!w) return null;
  const sels = (w.selectionGroups ?? []).flatMap((g: any) => g.selections ?? []);
  if (sels.length !== 2) return null;
  const out: Record<string, number> = {};
  const home = ev.comps.find((c: any) => c.q === "home"), away = ev.comps.find((c: any) => c.q === "away");
  for (const s of sels) {
    if (!s.active || String(s.market_status) !== "1") return null;
    const odds = Number(s.odds);
    if (!(odds > 1)) return null;
    const who = s.external_id === "4" ? home : s.external_id === "5" ? away : ev.comps.find((c: any) => c.name === s.name);
    if (who) out[who.id] = odds;
  }
  return Object.keys(out).length === 2 ? out : null;
}
type GtTot = Map<number, { over?: number; under?: number }>;
function gtTotalsFrom(mk: any[]): GtTot {
  const out: GtTot = new Map();
  const w = mk.find((x: any) => /^total \(incl\. (overtime|extra innings)\)$/i.test(String(x.title ?? "").trim()));
  if (!w) return out;
  for (const g of w.selectionGroups ?? []) {
    const side = String(g.name ?? "").toLowerCase();
    if (side !== "over" && side !== "under") continue;
    for (const s of g.selections ?? []) {
      if (!s.active || String(s.market_status) !== "1") continue;
      const odds = Number(s.odds);
      const mm = /total=([0-9.]+)/.exec(String(s.market_key ?? ""));
      const line = mm ? Number(mm[1]) : Number(s.name);
      if (!(odds > 1) || !Number.isFinite(line)) continue;
      const e = out.get(line) ?? {};
      e[side as "over" | "under"] = odds;
      out.set(line, e);
    }
  }
  return out;
}
type GtHand = { team: string; h: number; odds: number }[];
function gtHandicapFrom(mk: any[]): GtHand {
  const out: GtHand = [];
  const w = mk.find((x: any) => /^handicap \(incl\. (overtime|extra innings)\)$/i.test(String(x.title ?? "").trim()));
  if (!w) return out;
  for (const g of w.selectionGroups ?? []) {
    for (const s of g.selections ?? []) {
      if (!s.active || String(s.market_status) !== "1") continue;
      const odds = Number(s.odds), h = Number(String(s.name ?? "").replace("+", ""));
      if (odds > 1 && Number.isFinite(h)) out.push({ team: String(g.name ?? ""), h, odds });
    }
  }
  return out;
}
async function gtMarkets(ev: any): Promise<{ winner: Record<string, number> | null; totals: GtTot; hand: GtHand }> {
  const mk = (await gt(`/event/${ev.slug}/formatted-markets?lang=en&category=all`, 0, 1, true)) ?? [];
  const team = TEAM_SPORTS.test(ev.sport.name);
  return { winner: gtWinnerFrom(mk, ev), totals: team ? gtTotalsFrom(mk) : (new Map() as GtTot), hand: team ? gtHandicapFrom(mk) : [] };
}

// Goated's per-game markets, cached ACROSS scans (it used to be refetched for every game in every scan, which got us rate-limited with 429s and made scans
// run past the page's 45-second "stale" line). Live games stay fresh for 6 s, pre-match games for 45 s, and a failed fetch is remembered for 20 s instead of
// being retried by every job in every scan. The buy itself always re-reads the real Goated price.
const GM_TTL_LIVE_MS = Number(Bun.env.ARB_GM_TTL_LIVE_MS ?? 6000), GM_TTL_PRE_MS = Number(Bun.env.ARB_GM_TTL_PRE_MS ?? 90000);
const GM_STALE_OK_LIVE_MS = 15000, GM_STALE_OK_PRE_MS = 240000;   // how old a last-good answer may be and still be used when a refresh fails
type GmVal = { winner: Record<string, number> | null; totals: GtTot; hand: GtHand };
const gmStore = new Map<string, { at: number; ttl: number; ok?: boolean; p: Promise<GmVal>; good?: { v: GmVal; at: number } }>();
// maxAge (optional) lets a caller that does not need fresh prices accept an older good answer: the cross-book pairs ask for up to 5 minutes on pre-match games, which
// cuts the number of Goated requests a lot. A remembered failure is never stretched by it.
const gmCached = (ge: any, maxAge?: number) => {
  const now = Date.now(), e = gmStore.get(ge.slug), live = ge?.status === "live";
  if (e && now - e.at < (e.ok && maxAge ? Math.max(e.ttl, maxAge) : e.ttl)) return e.p;
  const prevGood = e?.good;
  const ent: { at: number; ttl: number; ok?: boolean; p: Promise<GmVal>; good?: { v: GmVal; at: number } } = { at: now, ttl: live ? GM_TTL_LIVE_MS : GM_TTL_PRE_MS, p: null as any, good: prevGood };
  ent.p = gtMarkets(ge).then(
    (v) => { ent.good = { v, at: Date.now() }; ent.ok = true; return v; },
    (err) => {
      ent.ok = false; ent.at = Date.now(); ent.ttl = 20000;   // remember the failure for 20 s instead of retrying it in every job of every scan
      // a throttled refresh is not a reason to lose the game: keep using the last good answer while it is recent enough
      if (prevGood && Date.now() - prevGood.at < (live ? GM_STALE_OK_LIVE_MS : GM_STALE_OK_PRE_MS)) return prevGood.v;
      throw err;
    });
  gmStore.set(ge.slug, ent);
  return ent.p;
};
// true when gmCached would answer from its cache right now WITHOUT a new Goated request. (gmStore.has() was used for this before, but an entry that is merely present can be
// expired, and asking gmCached for an expired one starts a fresh request that waits in Goated's throttled queue: with ~700 Goated games that made the scan take 2 minutes.)
const gmServable = (ge: any, maxAge?: number) => {
  const e = gmStore.get(ge.slug);
  return !!e && Date.now() - e.at < (e.ok && maxAge ? Math.max(e.ttl, maxAge) : e.ttl);
};
type FeedEv = { teams: [string, string]; spreads: { team: string; line: number; odds: number }[]; totals: { line: number; over?: number; under?: number }[]; ml: Record<string, number>; live: boolean; start?: number; url?: string; link?: string; league?: string; sport?: string; mapMl?: Record<number, Record<string, number>>; mlIds?: Record<string, string>; bid?: string; home?: string };
const feeds: Record<string, Map<string, { at: number; ev: FeedEv }>> = { bet105: new Map(), bovada: new Map(), gemini: new Map() };
const FEED_BOOKS = ["bet105", "bovada", "gemini"];
// bovada's non-live TTL was 30000 -- a third of bet105's and well under gemini's, despite all three
// serving the same purpose (pre-match data with no need for second-by-second freshness). esports
// specifically is the most exposed to this: when the primary "esports" fetch misses, it falls
// through up to 4 sequential sub-paths (CS2/LoL/Dota2/Valorant), each its own round trip, easily
// enough combined with everything else ahead of it in pullBovada()'s loop to exceed 30s before the
// next refresh lands -- confirmed in logs: this exact matchup (Copenhagen Wolves vs Sokerorg)
// matched and produced real arbs at 23:35/23:43, then repeatedly showed EVERY candidate in the pool
// failing the sport check (not a matching bug, just the esports entries having already expired) at
// several other points across the same evening. Raised to be consistent with the other two books.
const FEED_TTL: Record<string, number> = { bet105: 100000, bovada: 90000, gemini: 45000 };
const FEED_LABEL: Record<string, string> = { bet105: "Bet105", bovada: "Bovada", gemini: "Gemini", goated: "Goated" };
const FEED_SFX: Record<string, string> = { bet105: "~b105", bovada: "~bvd", gemini: "~gem" };
const B105_TOKEN = Bun.env.B105_TOKEN ?? "";
// temporary: Dexsport is a client-rendered Web3 dapp with no documented odds API and Cloudflare
// protection, so there's nothing to see from a server-side fetch. This records what a Tampermonkey
// recorder script captures on the real page (its own network responses) so the real integration can be
// designed from actual data instead of guessed. Remove this + the table once that's done.
const DEXSPORT_DEBUG_TOKEN = Bun.env.DEXSPORT_DEBUG_TOKEN ?? "";
// ---- score race log: the VPS posts Bovada's live table tennis score changes here (the strategy bot writes Polymarket's straight to the database) ----
let scoreLogCleanedAt = 0;
async function scoreLogStore(body: any) {
  const evs: any[] = Array.isArray(body?.events) ? body.events.slice(0, 300) : [];
  let n = 0;
  for (const e of evs) {
    const src = String(e?.src ?? "").slice(0, 12), key = String(e?.key ?? "").slice(0, 120);
    const names = String(e?.names ?? "").slice(0, 160), score = String(e?.score ?? "").slice(0, 240), ts = Number(e?.ts);
    if (!src || !key || !Number.isFinite(ts) || Math.abs(ts - Date.now()) > 6 * 3600e3) continue;
    await sql`INSERT INTO score_log (src, key, names, score, ts) VALUES (${src}, ${key}, ${names}, ${score}, to_timestamp(${ts} / 1000.0))`;
    n++;
  }
  if (Date.now() - scoreLogCleanedAt > 3600e3) {
    scoreLogCleanedAt = Date.now();
    try { await sql`DELETE FROM score_log WHERE ts < now() - interval '3 days'`; } catch {}
  }
  return { ok: true, stored: n };
}

async function dexsportDebugStore(body: any) {
  const url = tStr(body?.url, 500);
  const status = Number.isInteger(Number(body?.status)) ? Number(body.status) : null;
  const rawBody = String(body?.body ?? "").slice(0, 400_000);
  if (!url) throw new Error("missing url");
  await sql`INSERT INTO dexsport_debug (url, status, body) VALUES (${url}, ${status}, ${rawBody})`;
  return { ok: true };
}
const B105_URL = "https://app.bet105.ag/sports/home";
const BVD_HOST = "https://www.bovada.lv";
const BVD_HEAD = { "user-agent": UA, accept: "application/json, text/plain, */*", "accept-language": "en-US,en;q=0.9", referer: BVD_HOST + "/" };
function feedLive(book: string): FeedEv[] {
  const m = feeds[book], out: FeedEv[] = [], now = Date.now();
  for (const [k, v] of m) { if (now - v.at > (v.ev.live ? (book === "bovada" && BVD_LIVE ? BVD_LIVE_TTL : 20000) : FEED_TTL[book])) m.delete(k); else out.push(v.ev); }
  return out;
}
function b105Store(body: any) {
  const num = (x: any) => Number(x);
  const dec = (x: any) => { const n = num(x); return n > 1 && n < 1000 ? n : NaN; };
  const evs: any[] = Array.isArray(body?.events) ? body.events.slice(0, 600) : [];
  let n = 0;
  for (const e of evs) {
    const teams = (Array.isArray(e?.teams) ? e.teams : []).map((t: any) => String(t ?? "").trim().slice(0, 60));
    if (teams.length !== 2 || !teams[0] || !teams[1] || teams[0] === teams[1]) continue;
    if (teams.some((t: string) => /^(over|under|draw|yes|no)$/i.test(t))) continue;
    const ev: FeedEv = { teams: [teams[0], teams[1]], spreads: [], totals: [], ml: {}, live: !!e.live };
    const st = num(e.start);
    if (Number.isFinite(st) && st > 1e12 && st < 4e12) ev.start = st;
    const sp = String(e.sport ?? "").toLowerCase();
    if (/^(football|basketball|baseball|hockey|tennis|soccer)$/.test(sp)) ev.sport = sp;
    const lg = String(e.league ?? "").trim().slice(0, 30);
    if (lg) ev.league = lg.toUpperCase();
    const u = String(e.url ?? "");
    if (/^\/event\/\d{6,12}$/.test(u)) ev.url = "https://app.bet105.ag" + u;
    for (const s of (Array.isArray(e.spreads) ? e.spreads : []).slice(0, 60)) {
      const o = dec(s?.odds);
      if (teams.includes(String(s?.team)) && Number.isFinite(num(s?.line)) && o > 1) ev.spreads.push({ team: String(s.team), line: num(s.line), odds: o });
    }
    for (const t of (Array.isArray(e.totals) ? e.totals : []).slice(0, 60)) {
      const o = dec(t?.over), u2 = dec(t?.under);
      if (Number.isFinite(num(t?.line)) && (o > 1 || u2 > 1)) ev.totals.push({ line: num(t.line), over: o > 1 ? o : undefined, under: u2 > 1 ? u2 : undefined });
    }
    for (const tm of teams) { const o = dec(e.ml?.[tm]); if (o > 1) ev.ml[tm] = o; }
    // soccer totals-only -- see the matching note in bvdParse for why this strip happens regardless
    // of what the feed itself reports.
    if (ev.sport === "soccer") { ev.ml = {}; ev.spreads = []; }
    feeds.bet105.set(teams.map((t: string) => t.toLowerCase()).sort().join("|") + (ev.live ? "|L" : "") + (ev.start ? "|" + Math.round(ev.start / 1800000) : ""), { at: Date.now(), ev });
    n++;
  }
  return { ok: true, stored: n };
}
let b105HeadlessLog = "";
async function b105HeadlessTest() {
  const base = Bun.env.BROWSERLESS_URL, tok = Bun.env.BROWSERLESS_TOKEN;
  if (!base || !tok) { console.log("BET105 HEADLESS TEST: skipped, env not set"); return; }
  try {
    const r = await fetch(`${base}/content?token=${encodeURIComponent(tok)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: B105_URL, gotoOptions: { waitUntil: "networkidle2", timeout: 30000 }, waitForTimeout: 4000 }),
      signal: AbortSignal.timeout(45000),
    });
    const body = await r.text();
    const looksBlocked = /cloudflare|captcha|access denied|attention required|cf-browser-verification|just a moment/i.test(body);
    const hasOdds = /moneyline|spread|total|odds|vs\.?\s|@/i.test(body) && body.length > 20000;
    b105HeadlessLog = `BET105 HEADLESS TEST: status ${r.status}, bytes ${body.length}, looksBlocked=${looksBlocked}, hasOdds=${hasOdds}, snippet: ${body.replace(/\s+/g, " ").slice(0, 400)}`;
  } catch (e: any) {
    b105HeadlessLog = `BET105 HEADLESS TEST: error ${String(e?.message ?? e).slice(0, 300)}`;
  }
  console.log(b105HeadlessLog);
}
void b105HeadlessTest();
const BVD_SPORTS: { sport: string; fb: [string, string][] }[] = [
  { sport: "football", fb: [["NFL", "football/nfl"], ["NCAAF", "football/college-football"]] },
  { sport: "basketball", fb: [["NBA", "basketball/nba"], ["NCAAB", "basketball/college-basketball"]] },
  { sport: "baseball", fb: [["MLB", "baseball/mlb"]] },
  { sport: "hockey", fb: [["NHL", "hockey/nhl"]] },
  // paths guessed from Bovada's usual /sport/game URL convention, not confirmed against a real
  // response the way football/basketball/etc. were -- "esports" (the primary attempt) failing
  // over to these per-title paths is expected and logged the same way other sports already are.
  ...(ESPORTS_ON ? [{ sport: "esports", fb: [["CS2", "esports/counter-strike"], ["LoL", "esports/league-of-legends"], ["Dota 2", "esports/dota-2"], ["Valorant", "esports/valorant"]] as [string, string][] }] : []),
  // soccer totals-only (see bvdParse: ml/spreads get stripped for soccer right after bvdCollect runs,
  // keeping only totals -- deliberately, since soccer's 3-way moneyline is exactly the tie risk this is
  // meant to avoid). Fallback paths guessed, same caveat as esports above.
  { sport: "soccer", fb: [["EPL", "soccer/england-premier-league"], ["UCL", "soccer/uefa-champions-league"], ["La Liga", "soccer/spain-laliga"]] },
  { sport: "tennis", fb: [] },
  // boxing and MMA (paths confirmed from the VPS: /boxing -> market "To Win the Bout", /ufc-mma -> market "Fight Winner"; both two-way, no Draw outcome shown)
  { sport: "boxing", fb: [] },
  { sport: "ufc-mma", fb: [] },
];
// ESPT/ESPO/ESPORTS/ESPORT and SOCC are guesses at Bovada's short codes (unconfirmed, unlike the
// others which came from real captured responses); if events come through with ev.sport unset,
// check BOVADA feed logs for the actual code and add it here.
const BVD_CODE: Record<string, string> = { FOOT: "football", BASK: "basketball", BASE: "baseball", HCKY: "hockey", TENN: "tennis", ESPT: "esports", ESPO: "esports", ESPORTS: "esports", ESPORT: "esports", SOCC: "soccer", SOCCER: "soccer", BOXI: "boxing", MMA: "mma" };
const bvdCoupon = (p: string) => `/services/sports/event/coupon/events/A/description/${p}?marketFilterId=def&lang=en`;
const bvdState: Record<string, string> = {};
const bvdNum = (x: any) => { const n = parseFloat(String(x ?? "").replace(/[^0-9.+-]/g, "")); return Number.isFinite(n) ? n : NaN; };
const bvdOpen = (x: any) => !x?.status || String(x.status).toUpperCase() === "O";
function bvdCollect(ev: any, live: boolean, teams: string[], alt: boolean, out: FeedEv) {
  const tot: Record<string, { line: number; over?: number; under?: number }> = {};
  for (const g of ev.displayGroups ?? []) {
    for (const m of g.markets ?? []) {
      if (!bvdOpen(m)) continue;
      const per = m.period ?? {}, pd = String(per.description ?? "");
      // esports best-of-N series: each map is its own period (e.g. period.description "Map 2"),
      // the same mechanism Bovada uses for halves/quarters elsewhere. Confirmed via captured WS
      // traffic -- but note the batch coupon endpoint this function is fed from (marketFilterId=def)
      // never actually returns these periods; map moneylines are populated separately by
      // bvdFetchMapMl/pullBovadaMapMl below, which hits the per-event endpoint with no filter.
      const mapM = /^map\s*(\d+)/i.exec(pd);
      if (!(per.main === true || /^(game|match|full|fight|bout)/i.test(pd) || mapM)) continue;
      if (typeof per.live === "boolean" && per.live !== live) continue;
      const d = String(m.description ?? "").toLowerCase(), kd = String(m.key ?? "") + " " + d;
      if (!mapM && /team total|1st|2nd|half|quarter|period|set |games/.test(d)) continue;
      if (!alt && /alt/.test(d)) continue;
      // only a map's moneyline is built out below -- a map-level spread/total would otherwise fall
      // into the same buckets as the full-match ones further down and silently corrupt them
      if (mapM && !(/2W-12|moneyline/i.test(kd) && !/total|spread|handicap|alt/.test(d))) continue;
      const outs: any[] = (m.outcomes ?? []).filter(bvdOpen);
      if (/2W-12|moneyline|to win the bout|fight winner/i.test(kd) && !/total|spread|handicap|alt/.test(d)) {
        if (mapM) {
          // a map's own moneyline -- kept separate from the full-match ml so it never gets
          // compared against the wrong map (or the series winner) by mistake
          const mapNum = Number(mapM[1]);
          if (!out.mapMl) out.mapMl = {};
          if (!out.mapMl[mapNum]) out.mapMl[mapNum] = {};
          const bucket = out.mapMl[mapNum];
          for (const o of outs) { const dc = bvdNum(o?.price?.decimal); if (dc > 1 && teams.includes(String(o.description))) bucket[String(o.description)] = dc; }
          continue;
        }
        for (const o of outs) { const dc = bvdNum(o?.price?.decimal); if (dc > 1 && teams.includes(String(o.description))) { out.ml[String(o.description)] = dc; (out.mlIds ??= {})[String(o.description)] = String(o.id ?? ""); } }
      } else if (/2W-HCAP|spread|handicap|run line|puck line/i.test(kd)) {
        for (const o of outs) {
          const dc = bvdNum(o?.price?.decimal), h = bvdNum(o?.price?.handicap);
          if (dc > 1 && Number.isFinite(h) && teams.includes(String(o.description))) out.spreads.push({ team: String(o.description), line: h, odds: dc });
        }
      } else if (/2W-OU|total/i.test(kd)) {
        for (const o of outs) {
          const dc = bvdNum(o?.price?.decimal), h = bvdNum(o?.price?.handicap), side = String(o.description ?? "").toLowerCase();
          if (dc > 1 && Number.isFinite(h) && (side === "over" || side === "under")) { const t = tot[String(h)] ?? (tot[String(h)] = { line: h }); t[side as "over" | "under"] = Math.max(dc, t[side as "over" | "under"] ?? 0); }
        }
      }
    }
  }
  out.totals = Object.values(tot);
}
const diagNoted = new Map<string, number>();   // rate limit for the empty-sport note
function bvdParse(ev: any, league: string): FeedEv | null {
  if (ev?.type && ev.type !== "GAMEEVENT") return null;
  const live = !!ev?.live;
  // BVD_LIVE was turned on, but every live candidate is STILL being rejected (confirmed via
  // FEED-NOMATCH-ZERO: liveMiss = pool size, every single time, even after the toggle and a fresh
  // restart) -- this distinguishes which of the two gates below is actually doing it, instead of
  // assuming the toggle alone was sufficient.
  if (live) {
    const ageMs = Date.now() - Number(ev.lastModified);
    if (!BVD_LIVE) {
      if (bvdLiveDiagN < 15) { bvdLiveDiagN++; console.log(`BVD-LIVE-DIAG #${bvdLiveDiagN} rejected: BVD_LIVE is off (lastModified age ${ageMs}ms, raw=${ev.lastModified})`); }
      return null;
    }
    if (!(ageMs <= BVD_LIVE_MAX_AGE)) {
      if (bvdLiveDiagN < 15) { bvdLiveDiagN++; console.log(`BVD-LIVE-DIAG #${bvdLiveDiagN} rejected: stale -- lastModified age ${ageMs}ms (limit ${BVD_LIVE_MAX_AGE}), raw lastModified=${ev.lastModified}, Date.now()=${Date.now()}`); }
      return null;
    }
  }
  const st = Number(ev.startTime);
  if (!live && Number.isFinite(st) && st > 1e11 && st < Date.now() - 60000) return null;
  let teams: string[] = (ev?.competitors ?? []).map((c: any) => String(c?.name ?? "").trim()).filter(Boolean);
  if (teams.length !== 2) { const p = String(ev?.description ?? "").split(/\s+(?:@|vs\.?|v)\s+/i); teams = p.length === 2 ? [p[0].trim(), p[1].trim()] : []; }
  if (teams.length !== 2 || teams[0] === teams[1]) return null;
  const out: FeedEv = { teams: [teams[0], teams[1]], spreads: [], totals: [], ml: {}, live, league: league || undefined, sport: BVD_CODE[String(ev.sport)] };
  if (Number.isFinite(st) && st > 1e11) out.start = st;
  if (ev.link) { out.link = String(ev.link); out.url = BVD_HOST + "/sports" + out.link; }
  bvdCollect(ev, live, teams, false, out);
  // soccer totals-only: a 3-way moneyline (or an Asian handicap that can push) is exactly the tie
  // risk this feature exists to avoid, so these never reach arb logic for soccer regardless of
  // what Bovada itself reports.
  if (out.sport === "soccer") { out.ml = {}; out.spreads = []; }
  return out;
}
async function bvdLoad(path: string): Promise<{ ok: boolean; state: string }> {
  try {
    const r = await fetch(BVD_HOST + bvdCoupon(path), { headers: BVD_HEAD, signal: AbortSignal.timeout(12000) });
    if (!r.ok) return { ok: false, state: r.status + " " + String(await r.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 90) };
    const j: any = await r.json();
    let n = 0, skipped = 0;
    for (const g of Array.isArray(j) ? j : [j]) {
      const pth: any[] = Array.isArray(g?.path) ? g.path : [];
      const lg = String((pth.find((x) => x?.type === "LEAGUE") ?? pth[pth.length - 1])?.description ?? "");
      for (const ev of g?.events ?? []) {
        const p = bvdParse(ev, lg);
        if (!p) { skipped++; continue; }
        feeds.bovada.set(String(ev.id ?? p.teams.join("|")), { at: Date.now(), ev: p });
        n++;
      }
    }
    if (n + skipped === 0) {   // a sport that answers HTTP 200 but lists nothing (tennis did this): say what the answer looked like, at most every 10 minutes
      const key = "empty:" + path;
      if (Date.now() - (diagNoted.get(key) ?? 0) > 600000) {
        diagNoted.set(key, Date.now());
        console.log(`BOVADA-DIAG ${path}: HTTP ${r.status} but no games in it | ${Array.isArray(j) ? j.length + " top-level groups" : "not a list"} | starts: ${JSON.stringify(j).slice(0, 260)}`);
      }
    }
    return { ok: true, state: "ok " + n + (skipped ? " (skipped " + skipped + " live/started/unreadable)" : "") };
  } catch (e: any) { return { ok: false, state: "error " + String(e?.message ?? e).slice(0, 80) }; }
}
async function pullBovada() {
  for (const s of BVD_SPORTS) {
    const note = (name: string, state: string) => { if (bvdState[name] !== state) { bvdState[name] = state; console.log(`BOVADA feed ${name}: ${state}`); } };
    const res = await bvdLoad(s.sport);
    note(s.sport, res.state);
    if (!res.ok) for (const [name, p] of s.fb) { const r2 = await bvdLoad(p); note(name, r2.state); await Bun.sleep(300); }
    await Bun.sleep(400);
  }
}
if (Bun.env.BOVADA_OFF !== "1") (async () => { while (true) { try { await pullBovada(); } catch (e: any) { console.error("bovada pull failed", e?.message ?? e); } await Bun.sleep(12000); } })();
async function bvdEnrich(fe: FeedEv): Promise<FeedEv> {
  return fe;
}
// Per-event map-level moneylines for Bovada esports. Confirmed via captured WS (STOMP) traffic:
// Bovada's own event page subscribes to /eventByLink/... and gets back a "fullEvent" payload with
// displayGroups[].markets[] where each map has its own period (id 12148/12149/12150, description
// "Map 1"/"Map 2"/"Map 3"). The batch coupon endpoint used by bvdLoad (marketFilterId=def) strips
// these out -- confirmed by direct comparison -- but the per-event REST endpoint below, hit with no
// marketFilterId at all, returns the full market tree including the map periods. No WS client needed.
const bvdEventCoupon = (link: string) => `/services/sports/event/coupon/events/A/description${link}?preMatchOnly=true&lang=en`;
async function bvdFetchMapMl(link: string): Promise<Record<number, Record<string, number>> | null> {
  try {
    const r = await fetch(BVD_HOST + bvdEventCoupon(link), { headers: BVD_HEAD, signal: AbortSignal.timeout(12000) });
    if (!r.ok) return null;
    const j: any = await r.json();
    const out: Record<number, Record<string, number>> = {};
    for (const g of Array.isArray(j) ? j : [j]) {
      for (const ev of g?.events ?? []) {
        for (const dg of ev?.displayGroups ?? []) {
          for (const m of dg?.markets ?? []) {
            if (!bvdOpen(m)) continue;
            const pd = String(m.period?.description ?? "");
            const mapM = /^map\s*(\d+)/i.exec(pd);
            if (!mapM) continue;
            const desc = String(m.description ?? "").toLowerCase(), kd = String(m.key ?? "") + " " + desc;
            if (!(/2W-12|moneyline/i.test(kd)) || /total|spread|handicap|alt/.test(desc)) continue;
            const mapNum = Number(mapM[1]);
            const bucket = out[mapNum] ?? (out[mapNum] = {});
            for (const o of (m.outcomes ?? []).filter(bvdOpen)) {
              const dc = bvdNum(o?.price?.decimal);
              // outcome names here are suffixed e.g. "Eternal Fire - Map 2" -- strip that back to
              // the plain team name so it matches the team strings already used in e.teams/e.ml.
              const nm = String(o.description ?? "").replace(/\s*-\s*map\s*\d+\s*$/i, "").trim();
              if (dc > 1 && nm) bucket[nm] = dc;
            }
          }
        }
      }
    }
    return Object.keys(out).length ? out : null;
  } catch (e: any) { return null; }
}
async function pullBovadaMapMl() {
  let n = 0, errN = 0;
  for (const [, rec] of feeds.bovada) {
    if (rec.ev.sport !== "esports" || !rec.ev.link) continue;
    const mapMl = await bvdFetchMapMl(rec.ev.link);
    if (mapMl) { rec.ev.mapMl = mapMl; n++; } else errN++;
    await Bun.sleep(300);
  }
  if (n || errN) console.log(`BOVADA map-ml: updated ${n} esports event(s)${errN ? `, ${errN} failed/empty` : ""}`);
}
if (Bun.env.BOVADA_OFF !== "1" && ESPORTS_ON) (async () => { while (true) { try { await pullBovadaMapMl(); } catch (e: any) { console.error("bovada map-ml pull failed", e?.message ?? e); } await Bun.sleep(25000); } })();

let gemLast = "";
const gemNote = (s: string) => { if (s !== gemLast) { gemLast = s; console.log("GEMINI feed: " + s); } };
const gemOdds = (x: any) => { const p = Number(x); return p > 0 && p < 1 ? Math.round(1000 / (p + GEM_FEE * p * (1 - p))) / 1000 : NaN; };
const gemFull = (e: any) => ["full_contest", "regulation"].includes(e?.sportsMarket?.scope?.type);
const gemOpen = (e: any): any[] => (e?.contracts ?? []).filter((c: any) => c?.marketState === "open" && c?.status === "active");
function gemParse(data: any[]): Map<string, FeedEv> {
  const games = new Map<string, any[]>();
  const walk = (e: any) => {
    if (e?.gameId && e.sportsMarket) games.set(String(e.gameId), [...(games.get(String(e.gameId)) ?? []), e]);
    for (const c of e?.events ?? []) walk(c);
  };
  for (const top of data) walk(top);
  const out = new Map<string, FeedEv>();
  for (const [gid, evs] of games) {
    const ml = evs.find((e) => e.sportsMarket.type === "moneyline" && e.sportsMarket.subject === "contest" && gemFull(e));
    if (!ml) continue;
    const away = (ml.participants ?? []).find((p: any) => p.side === "away"), home = (ml.participants ?? []).find((p: any) => p.side === "home");
    const start = Date.parse(ml.startTime ?? "");
    if (!away || !home || !(start > Date.now())) continue;
    const T: any = { [away.abbreviation]: away, [home.abbreviation]: home };
    const team = (c: any) => T[(/^[A-Z]+/.exec(String(c.ticker ?? "")) ?? [""])[0]];
    const sp = String(ml.sportsMarket.sport ?? "").replace("american_", "");
    const ev: FeedEv = { teams: [String(away.name), String(home.name)], spreads: [], totals: [], ml: {}, live: false, start, url: "https://www.gemini.com/predictions", league: String(ml.ticker ?? "").split("-")[0].toUpperCase() };
    if (/^(football|basketball|baseball|hockey|tennis)$/.test(sp)) ev.sport = sp;
    let tie = false;
    for (const c of gemOpen(ml)) {
      const t = team(c), o = gemOdds(c.prices?.buy?.yes);
      if (c.sportsSide === "tie") tie = true;
      else if (t && o > 1) ev.ml[String(t.name)] = o;
    }
    if (tie || Object.keys(ev.ml).length !== 2) continue;
    const best = new Map<string, any>(), tot = new Map<number, any>();
    for (const e of evs) {
      const sm = e.sportsMarket;
      if (!gemFull(e) || (sm.type !== "spread" && sm.type !== "total")) continue;
      for (const c of gemOpen(e)) {
        const m = /more than\s+(\d+(?:\.\d+)?)/i.exec(String(c.label ?? ""));
        if (!m) continue;
        const L = Number(m[1]), t = team(c), by = gemOdds(c.prices?.buy?.yes), bn = gemOdds(c.prices?.buy?.no);
        if (sm.type === "spread" && sm.subject === "team" && t) {
          for (const [tm, line, o] of [[t, -L, by], [t === away ? home : away, L, bn]] as any[]) {
            const k = tm.name + "|" + line, cur = best.get(k);
            if (o > 1 && (!cur || o > cur.odds)) best.set(k, { team: String(tm.name), line, odds: o });
          }
        } else if (sm.type === "total" && sm.subject === "contest") {
          const r = tot.get(L) ?? { line: L };
          if (by > 1) r.over = by;
          if (bn > 1) r.under = bn;
          tot.set(L, r);
        }
      }
    }
    ev.spreads = [...best.values()];
    ev.totals = [...tot.values()].filter((t) => t.over || t.under);
    out.set(gid, ev);
  }
  return out;
}
async function pullGemini() {
  const data: any[] = [], seen = new Set<string>();
  for (let page = 0, off = 0; page < 8; page++) {
    const qs = new URLSearchParams({ status: "active", sports_market_type: "moneyline", sports_market_scope: "full_contest", limit: "100", offset: String(off) });
    const r = await fetch("https://api.gemini.com/v1/prediction-markets/events?" + qs, { signal: AbortSignal.timeout(25000) });
    if (!r.ok) return gemNote("HTTP " + r.status);
    const rows: any[] = (await r.json())?.data ?? [], fresh = rows.filter((x) => !seen.has(String(x?.id)));
    if (!fresh.length) break;
    for (const x of fresh) seen.add(String(x?.id));
    data.push(...fresh);
    off += rows.length;
  }
  const evs = gemParse(data);
  for (const [gid, ev] of evs) feeds.gemini.set(gid, { at: Date.now(), ev });
  gemNote(`ok ${evs.size} pre-match games from ${data.length} events`);
}
if (!GEM_OFF) (async () => { while (true) { try { await pullGemini(); } catch (e: any) { gemNote("error " + String(e?.message ?? e).slice(0, 80)); } await Bun.sleep(15000); } })();

// matchFeed (unlike matchName) has never logged anything on a rejection -- it just silently returns
// null, which looks identical whether the candidate pool was empty, too dissimilar, or (the case this
// is actually for) correctly caught by the ambiguity guard: two candidates scoring too close together,
// exactly what happens when one team's name is a literal prefix of another's ("Kansas" vs "Kansas
// State") and bestSim can't confidently tell the pairing's orientation apart from its mirror image.
// Logs each unique failing pairing once, with the actual reason, instead of asserting the ambiguity
// theory without evidence.
const FEED_NOMATCH_LOGGED = new Set<string>();
function matchFeed(g: any, evs: FeedEv[], startP: number, kind: string): { ev: FeedEv; n0: string; n1: string } | null {
  const isLive = !!g.ev.live;
  const Ln: string[] = g.Ln ?? [g.L?.description], Sn: string[] = g.Sn ?? [g.S?.description];
  let b1: any = null, b2 = 0;
  // the live/sport/time checks below each silently `continue` -- if EVERY candidate in evs gets
  // filtered out by one of these before ever reaching the scoring section, b1 stays null and the
  // existing FEED-NOMATCH log (gated on `if (b1)`) never fires at all: a real match attempt that
  // produces zero visible trace, indistinguishable from this function never having been called.
  // Tallying which gate ate each candidate turns that silence into an actual diagnosis.
  let liveMiss = 0, sportMiss = 0, timeMiss = 0, femMiss = 0;
  for (const e of evs) {
    if (e.live !== isLive) { liveMiss++; continue; }
    if (e.sport && kind && e.sport !== kind) { sportMiss++; continue; }
    if (isLive ? e.start && Math.abs(e.start - startP) > START_TOL_MS : !(e.start && Math.abs(e.start - startP) <= START_TOL_MS)) { timeMiss++; continue; }
    const [c1, c2] = e.teams;
    if (g.fem !== undefined && g.fem !== (isFem(c1) || isFem(c2))) { femMiss++; continue; }
    const l1 = bestSim(Ln, [c1]), s2 = bestSim(Sn, [c2]), l2 = bestSim(Ln, [c2]), s1 = bestSim(Sn, [c1]);
    const straight = l1 + s2, flipped = l2 + s1, flip = flipped > straight, sc = Math.max(straight, flipped);
    const lo = flip ? Math.min(l2, s1) : Math.min(l1, s2);
    const amb = Math.abs(straight - flipped) < 0.2;
    if (!b1 || sc > b1.sc) { b2 = Math.max(b2, b1?.sc ?? 0); b1 = { e, sc, lo, flip, amb }; } else b2 = Math.max(b2, sc);
  }
  if (!b1 || b1.lo < 0.75 || b1.sc - b2 < 0.12 || b1.amb) {
    if (!b1 && evs.length) {
      const gKey2 = "ZERO|" + (Ln[0] ?? "") + "|" + (Sn[0] ?? "") + "|" + kind + "|" + isLive;
      if (!FEED_NOMATCH_LOGGED.has(gKey2)) {
        FEED_NOMATCH_LOGGED.add(gKey2);
        console.log(`FEED-NOMATCH-ZERO ${Ln[0]} vs ${Sn[0]} (${kind}, PM live=${isLive}) | pool=${evs.length} | liveMiss=${liveMiss} sportMiss=${sportMiss} timeMiss=${timeMiss} femMiss=${femMiss}`);
      }
    }
    if (b1) {
      const gKey = (Ln[0] ?? "") + "|" + (Sn[0] ?? "") + "|" + (b1.e.teams[0] ?? "") + "|" + (b1.e.teams[1] ?? "");
      if (!FEED_NOMATCH_LOGGED.has(gKey)) {
        FEED_NOMATCH_LOGGED.add(gKey);
        // check low-similarity FIRST: amb (|straight - flipped| < 0.2) is trivially true whenever
        // both orientations score zero, i.e. there was no real candidate at all -- that must not be
        // mislabeled as an ambiguity between two genuine candidates (confirmed: every early firing
        // of this log was sum=0.00/min=0.00 European-league games with no Bovada coverage at all,
        // correctly rejected, just mislabeled).
        const why = b1.lo < 0.75 ? "low similarity" : b1.amb ? "ORIENTATION-AMBIGUOUS" : "runner-up too close";
        console.log(`FEED-NOMATCH ${Ln[0]} vs ${Sn[0]} | best "${b1.e.teams[0]}" vs "${b1.e.teams[1]}" sum=${b1.sc.toFixed(2)} min=${b1.lo.toFixed(2)} runnerUp=${b2.toFixed(2)} reason=${why}`);
      }
    }
    return null;
  }
  const [c1, c2] = b1.e.teams;
  return { ev: b1.e, n0: b1.flip ? c2 : c1, n1: b1.flip ? c1 : c2 };
}
function feedMarkets(j: any): { winner: Record<string, number> | null; totals: GtTot; hand: GtHand } {
  const e: FeedEv = j.feed, [c0, c1] = j.ge.comps;
  const o0 = e.ml[c0.name], o1 = e.ml[c1.name];
  const totals: GtTot = new Map();
  for (const t of e.totals) totals.set(t.line, { over: t.over, under: t.under });
  return { winner: o0 > 1 && o1 > 1 ? { "0": o0, "1": o1 } : null, totals, hand: e.spreads.map((s) => ({ team: s.team, h: s.line, odds: s.odds })) };
}

let pmGames: any[] = [];
let pmNameGames: any[] = [];
// esports map-level winner markets ("esports_map_winner_2" etc.) -- kept in their own array rather
// than folded into pmNameGames, since a single esports event can carry a full-match winner AND
// several per-map winners together, and the shared nameMk/nameGames machinery only keeps one
// market's worth of team-name data per event (fine for every other sport, which never has more
// than one qualifying winner-type market per event, but wrong here).
let pmMapGames: { slug: string; mapNum: number; Ld: string; Sd: string; Lv: string[]; Sv: string[]; evTitle: string; evSlug: string; startTime: string | null; live: boolean; fem: boolean }[] = [];
const MAP_NOMATCH_LOGGED = new Set<string>();
let pmCatAt = 0;
let pmRefreshing = false;
const slimEv = (ev: any) => ({ id: String(ev.id), startTime: ev.startTime ?? null, live: !!ev.live, title: String(ev.title ?? ""), slug: String(ev.slug ?? "") });

async function refreshPolymarket() {
  if (Date.now() - pmCatAt < PM_CATALOGUE_MS && (pmGames.length || pmNameGames.length)) return;
  if (pmRefreshing) return;
  pmRefreshing = true;
  try {
    const seen = new Set<string>();
    const games: any[] = [], nameGames: any[] = [], mapGames: typeof pmMapGames = [];
    const kept: Record<string, number> = {}, nameTypes: Record<string, number> = {};
    const totKept: Record<string, number> = {};
    const totSkip = { noOT: 0, other: 0 };
    const spSkip = { noOT: 0, other: 0 };
    const spKept: Record<string, number> = {};
    // SPREAD-TYPE-DIAG found zero types containing "spread" at all, across every cycle -- not a
    // missing-league-prefix problem (TOT_TYPE has the identical symptom: "totals kept {}" always
    // empty too), which means the real naming convention for both probably doesn't contain those
    // words at all. Rather than guess another keyword, log the FULL type vocabulary once (every
    // distinct sportsMarketType string seen, with counts) so spread/total/team-total support can be
    // built against real data. Remove once confirmed.
    const allTypesSeen: Record<string, number> = {};
    // breakthrough from SPREAD-SLUG-DIAG: every market it dumped carried a SEPARATE field,
    // sportsMarketTypeV2 ("SPORTS_MARKET_TYPE_SPREAD" etc.), distinct from sportsMarketType (the only
    // field checked anywhere in this file so far). That field is probably the sport-agnostic category
    // (spread/total/moneyline) while sportsMarketType is the granular sport+market string -- which
    // would mean ALL-TYPES-DIAG was exhaustive over the wrong field the whole time. Tally both,
    // together, to see the real shape before changing any matching logic.
    const allTypesV2Seen: Record<string, number> = {};
    // ALL-TYPES-V2-DIAG confirmed sportsMarketTypeV2 "SPORTS_MARKET_TYPE_SPREAD"/"_TOTAL" exist (10
    // each right now) and are the real category signal. But every raw sample seen so far (via the
    // slug-pattern diagnostic) was a stale, RESOLVED esports handicap -- its price field was the
    // settled value ("0"/"1"), not necessarily the same shape a live, OPEN, non-esports spread/total
    // market uses for its tradeable price. The existing TOT_TYPE/SPREAD_TYPE body code reads
    // L?.quote?.value for that price; confirm that's really the live field before wiring v2 in.
    let liveSpreadDiagN = 0;
    // ALL-TYPES-DIAG (logging every m.sportsMarketType seen) came back with zero spread/total types,
    // but arb_opps proves our OWN evalSpreads pipeline found real spread arbs as recently as Oct 12
    // (opp_keys like "S|asc-nfl-bal-atl-2026-10-11-pos-4pt5|l" -- a market slug with the point-spread
    // line embedded directly in it, "asc-" prefixed, distinct from the moneyline's "aec-" prefix) --
    // and the person's own screenshot shows a live Polymarket spread market right now. So the type
    // string assumption itself may be wrong for this market, not just its exact value: dump the RAW
    // market object (every field) the first few times a market's slug matches that distinct spread
    // naming pattern, bypassing m.sportsMarketType entirely, to see what actually distinguishes it.
    let pages = 0, total = 0, nameSkipped = 0;
    for (let off = 0; off < 8000; off += 200) {
      const r = await pm.events.list({ active: true, closed: false, limit: 200, offset: off });
      const evs = r.events ?? [];
      pages++;
      let fresh = 0;
      for (const ev of evs) {
        const eid = String(ev.id);
        if (seen.has(eid)) continue;
        seen.add(eid); fresh++; total++;
        // confirmed real, live, open event (polymarket.us/sports/cfb/cfb-nill-wyom-2026-10-17): its
        // moneyline already reaches matching fine, but whether its SPREAD market exists in this same
        // pm.events.list() response at all is still unconfirmed -- the aggregate SPORTS_MARKET_TYPE_
        // SPREAD/TOTAL count has sat flat at exactly 10 across many cycles even as this live game came
        // and went, which looks like a fixed/stale set, not these. Dump every market on this exact
        // event verbatim to settle it with real data instead of another inference from aggregate counts.
        if (/nill.*wyom|wyom.*nill/i.test(String(ev.slug ?? "") + String(ev.title ?? ""))) {
          console.log(`NIU-WYO-EVENT-DIAG slug=${JSON.stringify(ev.slug)} title=${JSON.stringify(ev.title)} markets=${JSON.stringify(ev.markets ?? [])}`);
        }
        // live bug report: the bot bought a Bovada moneyline for a SPECIFIC game against what looks
        // like a Polymarket SERIES-winner market (opp_key dated 2026-10-16, league showed as "MLB
        // ALCS & NLCS Series Prices", but the matched Bovada game's own start_time was 2026-10-18) --
        // trading is killed while this is confirmed, but the bad catalogue match itself is still
        // sitting in pmNameGames/pmGames right now and needs the exact type/title fields to fix for
        // real rather than guess from the NAME_BAD regex list.
        if (/tb.*cle|cle.*tb|tampa.*cleveland|rays.*guardians/i.test(String(ev.slug ?? "") + String(ev.title ?? ""))) {
          console.log(`TBCLE-EVENT-DIAG slug=${JSON.stringify(ev.slug)} title=${JSON.stringify(ev.title)} markets=${JSON.stringify(ev.markets ?? [])}`);
        }
        let picked = false;
        const teamMk: any[] = [];
        const nameMk: any[] = [];
        const tots: any[] = [];
        const sps: any[] = [];
        for (const m of ev.markets ?? []) {
          const t2 = String(m.sportsMarketTypeV2 ?? "");
          if (t2) allTypesV2Seen[t2] = (allTypesV2Seen[t2] ?? 0) + 1;
          const t = String(m.sportsMarketType ?? "");
          if (!t) continue;
          allTypesSeen[t] = (allTypesSeen[t] ?? 0) + 1;
          if (
            liveSpreadDiagN < 10 &&
            !t.startsWith("esports_") &&
            (t2 === "SPORTS_MARKET_TYPE_SPREAD" || t2 === "SPORTS_MARKET_TYPE_TOTAL") &&
            m.active !== false && !m.closed && m.status !== "MARKET_STATUS_RESOLVED"
          ) {
            liveSpreadDiagN++;
            console.log(`LIVE-SPREAD-DIAG #${liveSpreadDiagN} v2=${t2} v1=${t} raw market: ${JSON.stringify(m)}`);
          }
          const sides = m.marketSides ?? [];
          const L = sides.find((s: any) => s.long), S = sides.find((s: any) => !s.long);
          const mapM = ESPORTS_MAP_WINNER_TYPE.exec(t);
          if (mapM && L && S) {
            mapGames.push({
              slug: m.slug, mapNum: Number(mapM[1]), Ld: L.description, Sd: S.description,
              Lv: variants(L), Sv: variants(S), evTitle: String(ev.title ?? ""), evSlug: String(ev.slug ?? ""),
              startTime: ev.startTime ?? null, live: !!ev.live,
              fem: [L.description, S.description, String(ev.title ?? "")].some(isFem),
            });
            continue;
          }
          if (TOT_TYPE.test(t)) {
            const line = Number(m.line);
            const open = m.active !== false && !m.closed && m.status !== "MARKET_STATUS_RESOLVED";
            const over = Number(L?.quote?.value), under = Number(S?.quote?.value);
            // soccer's full-time total has no overtime to account for (its own books' totals are
            // never asked to say so), unlike football/basketball/baseball where OT_OK is the guard
            // against a PM/book settlement mismatch -- so skip that requirement for soccer specifically.
            const isSoccerTot = /^soccer_/.test(t);
            if (!open || !(line % 1 === 0.5) || !L || !S || L.description !== "Over" || !(over > 0) || !(under > 0)) totSkip.other++;
            else if (!isSoccerTot && !OT_OK.test(String(m.description ?? ""))) totSkip.noOT++;
            else { tots.push({ slug: m.slug, line, over, under }); totKept[t] = (totKept[t] ?? 0) + 1; }
            continue;
          }
          if (SPREAD_TYPE.test(t)) {
            const hL = Number(String(L?.description ?? "").replace("+", ""));
            const open = m.active !== false && !m.closed && m.status !== "MARKET_STATUS_RESOLVED";
            const qL = Number(L?.quote?.value), qS = Number(S?.quote?.value);
            if (!open || !L || !S || !Number.isFinite(hL) || Math.abs(hL) % 1 !== 0.5 || !(qL > 0) || !(qS > 0)) spSkip.other++;
            else if (!OT_OK.test(String(m.description ?? ""))) spSkip.noOT++;
            else { sps.push({ slug: m.slug, hL, lt: teamNames(L), st: teamNames(S), qL, qS }); spKept[t] = (spKept[t] ?? 0) + 1; }
            continue;
          }
          if (((NAME_TYPE.test(t) && !NAME_BAD.test(t)) || t === SOCCER_WINNER_TYPE || t === ESPORTS_RESULT_TYPE) && L) {
            nameMk.push({ slug: m.slug, t, nSides: sides.length, Lv: variants(L), Ld: L.description, Lf: fullName(L), Lk: String(L?.team?.id ?? L?.description), Sv: S ? variants(S) : [], Sd: S?.description, Sf: S ? fullName(S) : "" });
            continue;
          }
          const isTennis = t.startsWith("tennis_");
          const isEsports = t.startsWith("esports_");
          if (isTennis && !TENNIS_ON) continue;
          if (isEsports && !ESPORTS_ON) continue;
          if (BAD_TYPE.test(t)) continue;
          // table tennis doesn't need (and never benefited from) a Sportradar-ID fallback the way
          // tennis/esports do. PM's table tennis sides carry no Sportradar id at all (pid()'s
          // "PROVIDER_ODDSPAPI" value is the only usable id here), but that id turns out to be the
          // literal same number as Goated's Sportradar competitor id (minus the "sr:competitor:"
          // prefix) -- confirmed by direct set overlap (see TT-ID-OVERLAP below). pid() alone was
          // always sufficient; the real issue was the league-block, fixed separately in isBlocked.
          const idOf = (s: any) => pid(s) || (isTennis || isEsports ? srId(s) : "");
          if (!L || !idOf(L)) continue;
          if (sides.length === 2 && S && idOf(S) && idOf(L) !== idOf(S)) {
            kept[t] = (kept[t] ?? 0) + 1;
            games.push({ ev: slimEv(ev), wm: { slug: m.slug }, L: { description: L.description }, S: { description: S.description }, lid: idOf(L), sid: idOf(S), t });
            picked = true;
            break;
          }
          if (/team_.*winner/i.test(t)) teamMk.push({ slug: m.slug, t, Ld: L.description, id: idOf(L) });
        }
        if (picked) continue;
        if (nameMk.length) {
          const two = nameMk.find((x) => x.nSides === 2 && x.Sd && /full_game|^moneyline$/.test(x.t)) ?? nameMk.find((x) => x.nSides === 2 && x.Sd);
          let g: any = null;
          if (two) {
            g = { ev: slimEv(ev), wm: { slug: two.slug }, Ln: two.Lv, Sn: two.Sv, Ld: two.Ld, Sd: two.Sd, Lf: two.Lf, Sf: two.Sf, t: two.t };
          } else {
            const byTeam = new Map<string, any>();
            for (const x of nameMk) if (!byTeam.has(x.Lk)) byTeam.set(x.Lk, x);
            if (byTeam.size === 2) {
              const [a, b] = [...byTeam.values()];
              g = { ev: slimEv(ev), wm: { slug: a.slug }, Ln: a.Lv, Sn: b.Lv, Ld: a.Ld, Sd: b.Ld, Lf: a.Lf, Sf: b.Lf, t: a.t };
            }
          }
          if (g) {
            // Goated's actual sport names are "ESport Counter-Strike" / "ESport Dota" (confirmed in
            // the RAW GOATED SPORTS catalogue dump) -- singular "esport", no trailing s. The filter
            // regex below is tested against those names in matchName(), so matching on /esports/i
            // (plural, from PM's own "esports_..." market-type naming) silently excluded every
            // single Goated esports event from ever being considered a candidate match. /esport/i
            // (no trailing s) is a substring of both namings and matches either correctly.
            g.sport = /basketball|nba|ncaab|cbb/i.test(g.t) ? /basketball/i : /baseball|mlb/i.test(g.t) ? /baseball/i : /football|nfl|ncaaf/i.test(g.t) ? /football/i : /hockey|nhl/i.test(g.t) ? /hockey/i : /esports/i.test(g.t) ? /esport/i : /soccer/i.test(g.t) ? /soccer/i : null;
            g.fem = [...g.Ln, ...g.Sn, g.Lf, g.Sf, g.ev.title].some(isFem);
            g.tots = tots;
            g.sps = sps;
            nameGames.push(g);
            nameTypes[g.t] = (nameTypes[g.t] ?? 0) + 1;
          } else nameSkipped++;
          continue;
        }
        const teams = [...new Map(teamMk.map((x) => [x.id, x])).values()];
        if (teams.length === 2) {
          const [a, b] = teams;
          kept[a.t + " (per-team)"] = (kept[a.t + " (per-team)"] ?? 0) + 1;
          games.push({ ev: slimEv(ev), wm: { slug: a.slug }, L: { description: a.Ld }, S: { description: b.Ld }, lid: a.id, sid: b.id, t: a.t });
        }
      }
      if (evs.length < 200 || fresh === 0) break;
      await Bun.sleep(250);
    }
    pmGames = games;
    pmNameGames = nameGames;
    pmMapGames = mapGames;
    pmCatAt = Date.now();
    console.log(`Polymarket esports map games: ${mapGames.length}${mapGames.length ? " " + JSON.stringify(mapGames.map((g) => ({ Ld: g.Ld, Sd: g.Sd, mapNum: g.mapNum, live: g.live, start: g.startTime }))) : ""}`);
    console.log(`Polymarket catalogue: ${total} events over ${pages} page(s), ${games.length} id-matched winner markets ${JSON.stringify(kept)}`);
    console.log(`Polymarket team-name games: ${nameGames.length} ${JSON.stringify(nameTypes)} (skipped ${nameSkipped} with !=2 teams) | mem ${Math.round(process.memoryUsage().rss / 1048576)}MB`);
    console.log(`Polymarket totals kept ${JSON.stringify(totKept)}, skipped no-overtime-text ${totSkip.noOT}, other ${totSkip.other}; ${nameGames.filter((g) => g.tots.length).length} games have totals`);
    console.log(`Polymarket spreads kept ${JSON.stringify(spKept)}, skipped no-overtime-text ${spSkip.noOT}, other ${spSkip.other}; ${nameGames.filter((g) => g.sps.length).length} games have spreads`);
    const sortedTypes = Object.entries(allTypesSeen).sort((a, b) => b[1] - a[1]);
    console.log(`ALL-TYPES-DIAG ${sortedTypes.length} distinct sportsMarketType values: ${JSON.stringify(Object.fromEntries(sortedTypes))}`);
    const sortedTypesV2 = Object.entries(allTypesV2Seen).sort((a, b) => b[1] - a[1]);
    console.log(`ALL-TYPES-V2-DIAG ${sortedTypesV2.length} distinct sportsMarketTypeV2 values: ${JSON.stringify(Object.fromEntries(sortedTypesV2))}`);
  } finally {
    pmRefreshing = false;
  }
}
(async () => { while (true) { try { await refreshPolymarket(); } catch (e: any) { console.error("polymarket catalogue refresh failed", e?.message ?? e); } await Bun.sleep(5000); } })();

function matchName(g: any): { ge: any; lid: string; sid: string; why?: string } | null {
  const gs = Date.parse(g.ev.startTime ?? "");
  let b1: any = null, b2 = 0;
  for (const ge of gtTeamList) {
    if (g.sport && !g.sport.test(ge.sport.name)) continue;
    const [c1, c2] = ge.comps;
    if (g.fem !== (isFem(c1.name) || isFem(c2.name))) continue;
    const gStart = Date.parse(ge.scheduled ?? "");
    if (Number.isFinite(gs) && Number.isFinite(gStart) && Math.abs(gs - gStart) > NAME_TIME_TOL_MS) continue;
    const l1 = bestSim(g.Ln, [c1.name]), s2 = bestSim(g.Sn, [c2.name]);
    const l2 = bestSim(g.Ln, [c2.name]), s1 = bestSim(g.Sn, [c1.name]);
    const straight = l1 + s2, flipped = l2 + s1;
    const flip = flipped > straight;
    const sc = Math.max(straight, flipped);
    const lo = flip ? Math.min(l2, s1) : Math.min(l1, s2);
    const amb = Math.abs(straight - flipped) < 0.2;
    if (!b1 || sc > b1.sc) { b2 = Math.max(b2, b1?.sc ?? 0); b1 = { ge, sc, lo, flip, amb }; } else b2 = Math.max(b2, sc);
  }
  if (!b1) return null;
  const [c1, c2] = b1.ge.comps;
  if (b1.lo >= 0.75 && b1.sc - b2 >= 0.12 && !b1.amb) {
    return { ge: b1.ge, lid: (b1.flip ? c2 : c1).id, sid: (b1.flip ? c1 : c2).id };
  }
  return { ge: b1.ge, lid: "", sid: "", why: `best "${c1.name}" vs "${c2.name}" sum=${b1.sc.toFixed(2)} min=${b1.lo.toFixed(2)} runnerUp=${b2.toFixed(2)}${b1.amb ? " ORIENTATION-AMBIGUOUS" : ""}` };
}
const matchCache = new Map<string, { at: number; mt: any }>();
function matchNameCached(g: any) {
  const k = g.wm.slug + "|" + gtCatAt;
  const c = matchCache.get(k);
  if (c && Date.now() - c.at < 90000) return c.mt;
  if (matchCache.size > 3000) matchCache.clear();
  const mt = matchName(g);
  matchCache.set(k, { at: Date.now(), mt });
  return mt;
}

type CrossEntry = { book: string; oddsA: number; oddsB: number; url?: string | null; league?: string; totals?: Map<number, { over?: number; under?: number }>; handA?: Map<number, number>; handB?: Map<number, number> };
async function crossBookArb(pmSlug: string, sport: string, teamA: string, teamB: string, start: number, live: boolean, entries: CrossEntry[]) {
  const keys = new Set<string>();
  const put = async (key: string, bookA: string, oddsA: number, bookB: string, oddsB: number, pct: number, market: string, pa: string, pb: string, uA: string | null, uB: string | null) => {
    keys.add(key);
    try {
      await upsertArb({ key, sport, league: `${teamA} vs ${teamB}`, market, pa, pb, start, live, A: { book: bookA, odds: oddsA, liq: null }, B: { book: bookB, odds: oddsB, liq: null }, pct, uA, uB });
      console.log(`ARB ${pct.toFixed(2)}% ${pa} / ${pb} ${teamA} vs ${teamB} (${sport}) CROSS ${bookA}/${bookB} ${market}`);
      alertCross(key, pct, sport, `${teamA} vs ${teamB}`, live, start, { book: bookA, name: pa, odds: oddsA, url: uA }, { book: bookB, name: pb, odds: oddsB, url: uB });
    } catch (e: any) { console.error("cross upsert failed", pmSlug, e?.message ?? e); }
  };
  for (const X of entries) for (const Y of entries) {
    if (X === Y) continue;
    if (X.oddsA > 1 && Y.oddsB > 1) {
      const pct = (1 / (1 / X.oddsA + 1 / Y.oddsB) - 1) * 100;
      if (pct > 0 && pct <= FEED_MAX_PCT) await put(`X|${pmSlug}|${X.book}|${Y.book}`, X.book, X.oddsA, Y.book, Y.oddsB, pct, "Moneyline", teamA, teamB, X.url ?? null, Y.url ?? null);
    }
    if (X.totals && Y.totals) {
      for (const [line, xt] of X.totals) {
        const yt = Y.totals.get(line);
        if (!xt.over || xt.over <= 1 || !yt?.under || yt.under <= 1) continue;
        const pct = (1 / (1 / xt.over + 1 / yt.under) - 1) * 100;
        if (pct > 0 && pct <= FEED_MAX_PCT) await put(`X|${pmSlug}|${X.book}|${Y.book}|T${line}`, X.book, xt.over, Y.book, yt.under, pct, "Total " + line, "Over " + line, "Under " + line, X.url ?? null, Y.url ?? null);
      }
    }
    if (X.handA && Y.handB) {
      for (const [h, oa] of X.handA) {
        const ob = Y.handB.get(-h);
        if (!(oa > 1) || !ob || ob <= 1) continue;
        const pct = (1 / (1 / oa + 1 / ob) - 1) * 100;
        if (pct > 0 && pct <= FEED_MAX_PCT) await put(`X|${pmSlug}|${X.book}|${Y.book}|S${h}`, X.book, oa, Y.book, ob, pct, "Spread " + fmtH(h), `${teamA} ${fmtH(h)}`, `${teamB} ${fmtH(-h)}`, X.url ?? null, Y.url ?? null);
      }
    }
  }
  try {
    const act: any = await sql`SELECT opp_key FROM arb_opps WHERE active AND opp_key LIKE ${"X|" + pmSlug + "|%"}`;
    for (const r of act ?? []) { const k = String(r.opp_key); if (!keys.has(k)) await sql`UPDATE arb_opps SET active = false WHERE opp_key = ${k} AND active`; }
  } catch (e: any) { console.error("cross retire failed", e?.message ?? e); }
}

const lastChecked = new Map<string, number>();
let cycle = 0;
const fmtH = (h: number) => (h > 0 ? "+" : "") + h;
const nz = (s: any) => String(s ?? "").trim().toLowerCase();
const jk = (j: any) => j.wm.slug + (j.sfx ?? "");
const glabel = (j: any) => FEED_LABEL[j.book ?? "goated"] ?? "Goated";
const sfxOf = (k: string) => (/~[a-z0-9]+$/.exec(k) ?? [""])[0];
const SPORT_NAME: Record<string, string> = { football: "American Football", basketball: "Basketball", baseball: "Baseball", tennis: "Tennis", hockey: "Hockey", esports: "Esports", soccer: "Soccer" };
// NOTE: the esports branch below tests the STRINGIFIED regex stored in g.sport (an odd design --
// g.sport is itself a regex object here, not a plain sport name), not a Goated sport name. That
// field was changed from /esports/i to /esport/i (singular) elsewhere to fix Goated-name matching
// (see the comment where g.sport is assigned), which silently broke this unrelated check: it used
// to test /esports/ against the stringified regex and match ("/esports/i" contains "esports"), but
// "/esport/i" (singular) does not contain "esports" (plural), so this always returned "" for esports
// after that fix -- which zeroes out addFeedJobs (its first line is `if (!kind) return out`) for
// every esports market, silently disabling Bovada/Bet105/Gemini matching for esports entirely. Fixed
// by matching the same singular convention here too.
// Boxing / MMA: Polymarket games had no sport kind, so they were never compared against the Bovada / Bet105 / Gemini feeds. Recognised from any of the
// fields we have (sport, market type, event / market slug). If a fight is still not matching, the FIGHT-KIND-DIAG line in the log shows what Polymarket calls it.
const fightKind = (g: any) => {
  const s = [g.sport, g.t, g.wm?.slug, g.ev?.slug, g.ev?.title].map((x) => String(x ?? "")).join(" ");
  return /(^|[^a-z])(ufc|mma|pfl|bellator|cage)([^a-z]|$)/i.test(s) ? "mma" : /(^|[^a-z])(boxing|bout)([^a-z]|$)|aec-box/i.test(s) ? "boxing" : "";
};
let fightDiagN = 0;
// logs (at most 12 times per start) any Polymarket game that LOOKS like a fight but got no sport kind, with the fields it was judged on
function fightDiag(g: any, kind: string) {
  if (kind || fightDiagN >= 12) return;
  const txt = [g.sport, g.t, g.wm?.slug, g.ev?.slug, g.ev?.title].map((x) => String(x ?? "")).join(" | ");
  if (/ufc|mma|box|fight|bellator|pfl|bout/i.test(txt)) { fightDiagN++; console.log(`FIGHT-KIND-DIAG #${fightDiagN}: ${txt.slice(0, 220)}`); }
}
const kindOf = (g: any) =>
  g.sport ? (/football/.test(String(g.sport)) ? "football" : /basketball/.test(String(g.sport)) ? "basketball" : /baseball/.test(String(g.sport)) ? "baseball" : /esport/.test(String(g.sport)) ? "esports" : /soccer/.test(String(g.sport)) ? "soccer" : fightKind(g))
    : /tennis/i.test(g.t ?? "") ? "tennis" : /hockey|nhl/i.test(g.t ?? "") ? "hockey" : /esports/i.test(g.t ?? "") ? "esports" : /soccer/i.test(g.t ?? "") ? "soccer" : fightKind(g);
async function upsertArb(r: { key: string; sport: string; league: string; market: string; pa: string; pb: string; start: number; live: boolean; A: any; B: any; pct: number; uA: string | null; uB: string | null }) {
  const up: any = await sql`
    INSERT INTO arb_opps (opp_key, sport, league, market, player_a, player_b, start_time, is_live,
                          book_a, odds_a, liq_a, book_b, odds_b, liq_b, profit_pct, first_seen, last_seen, active, url_a, url_b)
    VALUES (${r.key}, ${r.sport}, ${r.league}, ${r.market}, ${r.pa}, ${r.pb}, ${Number.isFinite(r.start) ? new Date(r.start) : null}, ${r.live},
            ${r.A.book}, ${r.A.odds}, ${r.A.liq}, ${r.B.book}, ${r.B.odds}, ${r.B.liq}, ${r.pct}, now(), now(), true, ${r.uA}, ${r.uB})
    ON CONFLICT (opp_key) DO UPDATE SET
      sport = EXCLUDED.sport, league = EXCLUDED.league, market = EXCLUDED.market, player_a = EXCLUDED.player_a, player_b = EXCLUDED.player_b,
      is_live = EXCLUDED.is_live, start_time = EXCLUDED.start_time,
      book_a = EXCLUDED.book_a, odds_a = EXCLUDED.odds_a, liq_a = EXCLUDED.liq_a,
      book_b = EXCLUDED.book_b, odds_b = EXCLUDED.odds_b, liq_b = EXCLUDED.liq_b,
      url_a = EXCLUDED.url_a, url_b = EXCLUDED.url_b,
      profit_pct = EXCLUDED.profit_pct, last_seen = now(),
      first_seen = CASE WHEN arb_opps.active THEN arb_opps.first_seen ELSE now() END, active = true
    RETURNING first_seen`;
  return up?.[0]?.first_seen;
}
// Time budgets so the paced Goated lookups can never hold the live pass hostage: the pre-match sweep stops after PRE_BUDGET_MS (whatever is left stays due and goes first
// next time), and the Goated side of a cross-book pair for a pre-match game is only fetched in the first CROSS_BUDGET_MS of a scan (later scans fill the cache).
let scanPhases = "";
const PRE_BUDGET_MS = Number(Bun.env.ARB_PRE_BUDGET_MS ?? 20000), CROSS_BUDGET_MS = Number(Bun.env.ARB_CROSS_BUDGET_MS ?? 15000);
// ---- GAP LOG (research only, never trades): every so often, the price Polymarket asks for each side of a matched game next to what the sportsbook's odds say (margin removed), plus the result later, so
// "does buying when Polymarket is cheaper than the book pays?" can be answered from real settled games. Rows with a gap of 3 points or more are written at most every 2 minutes per game and book, the rest every 10 minutes.
const gapLast = new Map<string, number>();
const GAP_BIG = 0.03, GAP_EVERY_BIG_MS = 120_000, GAP_EVERY_MS = 600_000;
function logGap(j: any, bk: string, ask: number, bid: number, d: any, gOdds: Record<string, number>): void {
  try {
    if (!(ask > 0.01 && ask < 0.99 && bid > 0.01 && bid < 0.99 && ask >= bid)) return;
    const oL = gOdds[j.lid], oS = gOdds[j.sid];
    if (!(oL > 1) || !(oS > 1)) return;
    const a = 1 / oL, b2 = 1 / oS, fairL = a / (a + b2), fairS = b2 / (a + b2);
    const buyL = ask, buyS = 1 - bid;
    const gapL = fairL - buyL, gapS = fairS - buyS;
    const k = j.wm.slug + "|" + bk, now = Date.now();
    const every = Math.max(gapL, gapS) >= GAP_BIG ? GAP_EVERY_BIG_MS : GAP_EVERY_MS;
    if (now - (gapLast.get(k) ?? 0) < every) return;
    gapLast.set(k, now);
    const start = Number.isFinite(j.start) ? new Date(j.start).toISOString() : null;
    const depL = Number(d?.askShares ?? 0) * ask, depS = Number(d?.bidShares ?? 0) * (1 - bid);
    void sql`INSERT INTO gap_log (pm_slug, sport, league, teams, book, live, start_ts, pm_buy_long, pm_buy_short, fair_long, fair_short, odds_long, odds_short, gap_long, gap_short, depth_long, depth_short)
             VALUES (${j.wm.slug}, ${String(j.ge?.sport?.name ?? "")}, ${String(j.ge?.league ?? "")}, ${`${j.L.description} vs ${j.S.description}`}, ${bk}, ${!!j.live}, ${start}, ${buyL}, ${buyS}, ${fairL}, ${fairS}, ${oL}, ${oS}, ${gapL}, ${gapS}, ${depL}, ${depS})`
      .catch((e: any) => console.error("gap_log insert failed", e?.message ?? e));
  } catch (e: any) { console.error("logGap failed", e?.message ?? e); }
}
async function settleGapLog() {
  try {
    const rows: any[] = await sql`SELECT DISTINCT pm_slug FROM gap_log WHERE settle_long IS NULL AND ts < now() - interval '3 hours' AND ts > now() - interval '5 days' LIMIT 40`;
    for (const r of rows) {
      const v = await pmSettlementValue(String(r.pm_slug));
      if (v === 0 || v === 1) await sql`UPDATE gap_log SET settle_long = ${v}, settled_at = now() WHERE pm_slug = ${r.pm_slug} AND settle_long IS NULL`;
    }
  } catch (e: any) { console.error("gap_log settle failed", e?.message ?? e); }
}
setInterval(() => void settleGapLog(), 600_000);

async function scan(): Promise<number> {
  const scanT0 = Date.now();
  const myCycle = cycle++;
  const diag = myCycle % 10 === 0;
  const fullSweep = myCycle % 3 === 0;
  const live: any[] = [], pre: any[] = [];
  const matchedPer: Record<string, number> = {};
  const feedEvs: Record<string, FeedEv[]> = { bet105: feedLive("bet105"), bovada: feedLive("bovada"), gemini: feedLive("gemini") };
  const feedN: Record<string, number> = { bet105: 0, bovada: 0, gemini: 0 };
  let blockedN = 0, crossN = 0;
  for (const [k, e] of gmStore) if (Date.now() - e.at > 600000) gmStore.delete(k);
  const closeList: { pct: number; label: string }[] = [];
  const noteClose = (pct: number, label: string) => { closeList.push({ pct, label }); };
  const queue = (job: any, isLive: boolean) => {
    const mk = job.ge.sport.name + (job.book ? " (" + FEED_LABEL[job.book] + ")" : "");
    matchedPer[mk] = (matchedPer[mk] ?? 0) + 1;
    if (isLive) live.push(job);
    else if (Date.now() - (lastChecked.get(jk(job)) ?? 0) > PRE_RECHECK_MS) pre.push(job);
  };
  const addFeedJobs = async (g: any, startP: number, isLiveP: boolean) => {
    const kind = kindOf(g); fightDiag(g, kind);
    const out: Record<string, { n0: string; n1: string; ml: Record<string, number>; url?: string; league?: string; totals: Map<number, { over?: number; under?: number }>; handA: Map<number, number>; handB: Map<number, number> } | null> = { bet105: null, bovada: null, gemini: null };
    if (!kind) return out;
    for (const bk of FEED_BOOKS) {
      if (!feedEvs[bk].length) continue;
      const mb = matchFeed(g, feedEvs[bk], startP, kind);
      if (!mb) continue;
      feedN[bk]++;
      const fev = bk === "bovada" ? await bvdEnrich(mb.ev) : mb.ev;
      const handA = new Map<number, number>(), handB = new Map<number, number>();
      for (const s of fev.spreads) { if (s.team === mb.n0) handA.set(s.line, s.odds); else if (s.team === mb.n1) handB.set(s.line, s.odds); }
      const totals = new Map<number, { over?: number; under?: number }>();
      for (const t of fev.totals) totals.set(t.line, { over: t.over, under: t.under });
      out[bk] = { n0: mb.n0, n1: mb.n1, ml: mb.ev.ml, url: fev.url, league: fev.league, totals, handA, handB };
      queue({
        ev: g.ev, wm: g.wm, L: { description: g.Lf || g.Ld || g.L?.description }, S: { description: g.Sf || g.Sd || g.S?.description }, lid: "0", sid: "1",
        ge: { slug: bk, status: isLiveP ? "live" : "", scheduled: g.ev.startTime, league: fev.league ?? FEED_LABEL[bk], sport: { name: SPORT_NAME[kind] }, comps: [{ id: "0", q: "home", name: mb.n0 }, { id: "1", q: "away", name: mb.n1 }], url: fev.url ?? (bk === "bet105" ? B105_URL : BVD_HOST + "/sports") },
        live: isLiveP, start: startP, byName: true, ptype: g.t, tots: g.tots, sps: g.sps, book: bk, sfx: FEED_SFX[bk], feed: fev,
      }, isLiveP);
    }
    return out;
  };
  await pool(pmGames, 6, async (g) => {
    const ge = gtEvents.get(pairKey(g.lid, g.sid));
    if (ge && !isBlocked(g.ev.slug, g.wm.slug, ge.league, g.t)) {
      const isLive = !!g.ev.live || ge.status === "live";
      const start = Date.parse(g.ev.startTime ?? ge.scheduled ?? "");
      if (isLive || (start > Date.now() - 600000 && start - Date.now() < PRE_WINDOW_MS)) queue({ ...g, ge, live: isLive, start }, isLive);
    } else if (ge) blockedN++;
    const sP = Date.parse(g.ev.startTime ?? ""), lP = !!g.ev.live;
    const kind = kindOf(g); fightDiag(g, kind);
    if (kind && !isBlocked(g.ev.slug, g.wm.slug, ge?.league, g.t) && (lP || (sP > Date.now() - 600000 && sP - Date.now() < PRE_WINDOW_MS))) {
      const fb = await addFeedJobs(g, sP, lP);
      const cross: CrossEntry[] = [];
      if (ge && FEED_BOOKS.some((bk) => (fb as any)[bk]) && (lP || gmServable(ge, 300000) || Date.now() - scanT0 < CROSS_BUDGET_MS)) {
        try {
          const gm = await gmCached(ge, lP ? 20000 : 300000);
          const oA = gm.winner?.[g.lid], oB = gm.winner?.[g.sid];
          if (oA && oA > 1 && oB && oB > 1) cross.push({ book: "goated", oddsA: oA, oddsB: oB, url: ge.url, league: ge.league });
        } catch (e: any) { console.error("goated cross fetch failed", e?.message ?? e); }
      }
      for (const bk of FEED_BOOKS) {
        const m = (fb as any)[bk];
        if (m && m.ml[m.n0] > 1 && m.ml[m.n1] > 1) cross.push({ book: bk, oddsA: m.ml[m.n0], oddsB: m.ml[m.n1], url: m.url, league: m.league });
      }
      if (cross.length >= 2) {
        crossN++;
        try { await crossBookArb(g.wm.slug, ge?.sport?.name ?? SPORT_NAME[kind] ?? kind, g.L.description, g.S.description, sP, lP, cross); }
        catch (e: any) { console.error("cross arb failed (id)", g.wm?.slug, e?.message ?? e); }
      }
    }
  });
  const tPhaseA = Date.now();
  if (diag) {
    const tt = pmGames.filter((g) => /^table_tennis/i.test(String(g.t)));
    const anySide = tt.filter((g) => gtTtAllIds.has(g.lid) || gtTtAllIds.has(g.sid)).length;
    const bothSides = tt.filter((g) => gtTtAllIds.has(g.lid) && gtTtAllIds.has(g.sid)).length;
    console.log(`TT-ID-OVERLAP: ${tt.length} PM table tennis games | ${anySide} with >=1 side's id present in Goated's table tennis pool (${gtTtAllIds.size} ids) | ${bothSides} with both sides present | ${gtEvents.size ? "" : "(gtEvents empty)"}`);
  }
  let nmMatched = 0, nmUnmatched = 0, nmLogs = 0;
  await pool([...pmNameGames].sort((x: any, y: any) => (y.ev?.live ? 1 : 0) - (x.ev?.live ? 1 : 0)), 6, async (g) => {   // live games first
    const isLiveP = !!g.ev.live;
    const startP = Date.parse(g.ev.startTime ?? "");
    if (!isLiveP && !(startP > Date.now() - 600000 && startP - Date.now() < PRE_WINDOW_MS)) return;
    const fb = await addFeedJobs(g, startP, isLiveP);
    const mt = matchNameCached(g);
    const cross: CrossEntry[] = [];
    // a pre-match game whose Goated markets are not cached yet is only fetched in the first CROSS_BUDGET_MS of a scan (later scans fill the cache); live games always are
    if (mt && mt.lid && !isBlocked(g.ev.slug, g.wm.slug, mt.ge?.league) && (isLiveP || gmServable(mt.ge, 300000) || Date.now() - scanT0 < CROSS_BUDGET_MS)) {
      try {
        const gm = await gmCached(mt.ge, isLiveP ? 20000 : 300000);
        const oA = gm.winner?.[mt.lid], oB = gm.winner?.[mt.sid];
        if (oA && oA > 1 && oB && oB > 1) {
          const isA = (name: string) => bestSim([name], g.Ln) > bestSim([name], g.Sn);
          const handA = new Map<number, number>(), handB = new Map<number, number>();
          for (const h of gm.hand) { (isA(h.team) ? handA : handB).set(h.h, h.odds); }
          cross.push({ book: "goated", oddsA: oA, oddsB: oB, url: mt.ge.url, league: mt.ge.league, totals: gm.totals, handA, handB });
        }
      } catch (e: any) { console.error("goated cross fetch failed", e?.message ?? e); }
    }
    for (const bk of FEED_BOOKS) {
      const m = (fb as any)[bk];
      if (!m) continue;
      const hasMl = m.ml[m.n0] > 1 && m.ml[m.n1] > 1;
      const hasTot = m.totals && m.totals.size > 0;
      // soccer books report hasMl=false here on purpose (stripped at ingestion -- see bvdParse etc.)
      // so this only ever forwards totals for soccer, never a moneyline pair.
      if (hasMl || hasTot) cross.push({ book: bk, oddsA: hasMl ? m.ml[m.n0] : NaN, oddsB: hasMl ? m.ml[m.n1] : NaN, url: m.url, league: m.league, totals: m.totals, handA: m.handA, handB: m.handB });
    }
    if (cross.length >= 2) {
      crossN++;
      try { await crossBookArb(g.wm.slug, SPORT_NAME[kindOf(g)] ?? g.t, g.Lf || g.Ld, g.Sf || g.Sd, startP, isLiveP, cross); }
      catch (e: any) { console.error("cross arb failed (name)", g.wm?.slug, e?.message ?? e); }
    }
    if (!mt || !mt.lid) {
      nmUnmatched++;
      if (diag && mt?.why && nmLogs++ < 5) console.log(`NAME-NOMATCH ${g.Lf} vs ${g.Sf} (${g.t}) | ${mt?.why}`);
      return;
    }
    if (isBlocked(g.ev.slug, g.wm.slug, mt.ge?.league)) { blockedN++; return; }
    nmMatched++;
    const isLive = isLiveP || mt.ge.status === "live";
    queue({ ev: g.ev, wm: g.wm, L: { description: g.Lf || g.Ld }, S: { description: g.Sf || g.Sd }, lid: mt.lid, sid: mt.sid, ge: mt.ge, live: isLive, start: startP, byName: true, ptype: g.t, tots: g.tots, sps: g.sps }, isLive);
  });
  const tNamesDone = Date.now();
  // esports map-level moneylines vs Bovada, entirely separate from the shared jobs pipeline above --
  // deliberately isolated (own matching, own math, own opp_key prefix "ME|") so a mistake here can't
  // touch any other sport. Bovada-only: no other feed book has confirmed per-map esports data, and
  // Goated doesn't carry esports map lines at all.
  let mapMatchedN = 0;
  const bovadaEsports = feedLive("bovada").filter((e) => e.sport === "esports" && e.mapMl);
  await pool(pmMapGames, 6, async (pg) => {
    const isLiveP = pg.live;
    const startP = Date.parse(pg.startTime ?? "");
    if (!isLiveP && !(startP > Date.now() - 600000 && startP - Date.now() < PRE_WINDOW_MS)) return;
    let best: any = null, bestSc = 0, flip = false, bestAny: any = null, bestAnySc = 0;
    for (const e of bovadaEsports) {
      if (e.live !== isLiveP) continue;
      const [c1, c2] = e.teams;
      const l1 = bestSim(pg.Lv, [c1]), s2 = bestSim(pg.Sv, [c2]), l2 = bestSim(pg.Lv, [c2]), s1 = bestSim(pg.Sv, [c1]);
      const straight = l1 + s2, flipped = l2 + s1, sc = Math.max(straight, flipped);
      if (sc > bestAnySc) { bestAnySc = sc; bestAny = e; }
      if (!e.mapMl?.[pg.mapNum]) continue;
      const lo = (flipped > straight ? Math.min(l2, s1) : Math.min(l1, s2));
      if (lo < 0.75) continue;
      if (sc > bestSc) { bestSc = sc; best = e; flip = flipped > straight; }
    }
    if (!best) {
      if (!MAP_NOMATCH_LOGGED.has(pg.slug)) {
        MAP_NOMATCH_LOGGED.add(pg.slug);
        console.log(`MAP-NOMATCH ${pg.Ld} vs ${pg.Sd} · Map ${pg.mapNum} | live=${isLiveP} | bovadaEsports=${bovadaEsports.length} | best any-team-match="${bestAny?.teams?.join(" vs ") ?? "-"}" sc=${bestAnySc.toFixed(2)} hasMapMl(${pg.mapNum})=${!!bestAny?.mapMl?.[pg.mapNum]} mapMlKeys=${bestAny?.mapMl ? JSON.stringify(Object.keys(bestAny.mapMl)) : "-"}`);
      }
      return;
    }
    const [n0, n1] = flip ? [best.teams[1], best.teams[0]] : best.teams;
    const mapOdds = best.mapMl![pg.mapNum];
    const dGtL = mapOdds[n0], dGtS = mapOdds[n1];
    if (!(dGtL > 1) || !(dGtS > 1)) return;
    mapMatchedN++;
    const label = `${pg.Ld} vs ${pg.Sd} · Map ${pg.mapNum}`;
    try {
      const bbo = await pm.markets.bbo(pg.slug);
      const d = bbo?.marketData;
      if (d?.state !== "MARKET_STATE_OPEN") return;
      const ask = Number(d?.bestAsk?.value), bid = Number(d?.bestBid?.value);
      const pmUrl = pmEventUrl(pg.evSlug), gtUrl = best.url ?? null;
      const hits: string[] = [];
      const legs: { side: "a" | "b"; p: number; liq: number; dGt: number; pa: string; pb: string }[] = [];
      if (ask > 0.01 && ask < 0.99) legs.push({ side: "a", p: ask, liq: Number(d?.askShares ?? 0) * ask, dGt: dGtS, pa: pg.Ld, pb: pg.Sd });
      if (bid > 0.01 && bid < 0.99) legs.push({ side: "b", p: 1 - bid, liq: Number(d?.bidShares ?? 0) * (1 - bid), dGt: dGtL, pa: pg.Sd, pb: pg.Ld });
      for (const leg of legs) {
        const dPm = pmDecimal(leg.p);
        const pct = (1 / (1 / dPm + 1 / leg.dGt) - 1) * 100;
        noteClose(pct, label);
        if (pct <= 0 || pct > FEED_MAX_PCT) continue;
        const dp = await pmDepth(pg.slug, leg.side === "a", dPm, leg.dGt, leg.liq);
        if (!dp.ok) { dropNote(label, pct, dp); continue; }
        const key = "ME|" + pg.slug + "|" + leg.side;
        hits.push(key);
        const pmLong = leg.side === "a";
        const rowPm = { book: "polymarket", odds: dPm, liq: dp.depth || null };
        const rowGt = { book: "bovada", odds: leg.dGt, liq: null };
        const A = pmLong ? rowPm : rowGt, B = pmLong ? rowGt : rowPm;
        const uA = pmLong ? pmUrl : gtUrl, uB = pmLong ? gtUrl : pmUrl;
        const fs = await upsertArb({ key, sport: "Esports", league: `Map ${pg.mapNum}`, market: "Map " + pg.mapNum + " Moneyline", pa: leg.pa, pb: leg.pb, start: startP, live: isLiveP, A, B, pct, uA, uB });
        console.log(`ARB ${pct.toFixed(2)}% ${label} (${leg.pa} on PM, other side on bovada) depth $${Math.round(dp.depth)}`);
        if (pct >= ALERT_ANY_PCT && fs && Date.now() - new Date(fs).getTime() < 20000) {
          const ia = 1 / dPm, ib = 1 / leg.dGt;
          alertArb({
            key, pct, sport: "Esports", league: `Map ${pg.mapNum} · ${pg.evTitle}`, live: isLiveP, start: startP,
            pmName: leg.pa, pmCents: Math.round(leg.p * 100), pmLiq: dp.depth,
            gtName: leg.pb, gtLabel: "Bovada", gtOdds: leg.dGt,
            stakePm: (ALERT_BANKROLL * ia) / (ia + ib), stakeGt: (ALERT_BANKROLL * ib) / (ia + ib), pmUrl, gtUrl,
          });
        }
      }
      for (const side of ["a", "b"]) {
        const key = "ME|" + pg.slug + "|" + side;
        if (!hits.includes(key)) await sql`UPDATE arb_opps SET active = false WHERE opp_key = ${key} AND active`;
      }
    } catch (e: any) { console.error("esports map-level arb failed", pg.slug, e?.message ?? e); }
  });
  pre.sort((a, b) => (lastChecked.get(jk(a)) ?? 0) - (lastChecked.get(jk(b)) ?? 0));
  const jobs = (fullSweep || !live.length ? [...live, ...pre] : live).slice(0, MAX_JOBS);
  if (diag) {
    const fe = (e: FeedEv) => `${e.teams.join(" v ")}|${e.sport ?? "-"}|${e.live ? "L" : "P"}|${e.start ? new Date(e.start).toISOString().slice(5, 16) : "-"}`;
    if (feedEvs.bet105.length) console.log(`FEED bet105 (${feedEvs.bet105.length}): ` + feedEvs.bet105.slice(0, 40).map(fe).join(" ; "));
  }

  let lqSkip = 0, capSkip = 0;
  const tstat = { games: 0, lines: 0, overlap: 0, cand: 0, live: 0, arbs: 0 };
  const sstat = { games: 0, lines: 0, overlap: 0, cand: 0, live: 0, arbs: 0, noOrient: 0 };

  const evalTotals = async (j: any, gT: GtTot) => {
    const keys = new Set<string>();
    let liveChecks = 0;
    const sfx: string = j.sfx ?? "", bk: string = j.book ?? "goated";
    const pmUrl = pmEventUrl(j.ev?.slug), gtUrl = j.ge?.url ?? null;
    tstat.games++;
    for (const t of j.tots as any[]) {
      tstat.lines++;
      // middles: a gap between Polymarket's line and the other book's line where, if the final
      // total lands inside that gap, BOTH sides win. The combined-probability guarantee that makes
      // a normal same-line arb safe doesn't care whether the two lines match -- the gap only adds
      // upside on top of the same worst-case floor, it never weakens it. So every line the other
      // book currently offers is a candidate here, not just the one that happens to equal t.line
      // (which is just the gap=0 case of the same thing, handled identically below).
      const combos: { side: "o" | "u"; p: number; gtOdds: number; otherLine: number; gap: number }[] = [];
      for (const [otherLine, g] of gT) {
        if (!g) continue;
        if (otherLine >= t.line && (g.under ?? 0) > 1) combos.push({ side: "o", p: t.over, gtOdds: g.under as number, otherLine, gap: otherLine - t.line });
        if (otherLine <= t.line && (g.over ?? 0) > 1) combos.push({ side: "u", p: t.under, gtOdds: g.over as number, otherLine, gap: t.line - otherLine });
      }
      if (!combos.length) continue;
      tstat.overlap++;
      for (const c of combos) {
        // the fair-price sanity check only makes sense for an exact-line match (it compares PM's
        // price against the SAME line's fair probability) -- a middle is two different lines on
        // purpose, so there's no single "fair price" to compare it against the same way. Every
        // combo, middle or not, still goes through the pct/cap/depth checks below regardless,
        // which is the real guardrail and doesn't care about the gap either.
        if (c.gap === 0) {
          const gExact = gT.get(t.line)!;
          const fa = 1 / (gExact.over as number), fb = 1 / (gExact.under as number), fairOver = fa / (fa + fb);
          const pmMid = (t.over + (1 - t.under)) / 2;
          if (Math.abs(pmMid - fairOver) > 0.15) {
            if (diag) console.log(`TOT-INSANE ${j.L.description} vs ${j.S.description} ${t.line}: PM over ${pmMid.toFixed(2)} vs ${bk} ${fairOver.toFixed(2)} (skipped)`);
            continue;
          }
        }
        if (!(c.p > 0.01 && c.p < 0.99) || !(c.gtOdds > 1)) continue;
        if ((1 / (1 / pmDecimal(c.p) + 1 / c.gtOdds) - 1) * 100 < -3) continue;
        tstat.cand++;
        if (liveChecks++ >= 6) continue;
        tstat.live++;
        const bb = await pm.markets.bbo(t.slug);
        const d2 = bb?.marketData;
        if (d2?.state !== "MARKET_STATE_OPEN") continue;
        const ask = Number(d2?.bestAsk?.value), bid = Number(d2?.bestBid?.value);
        const p = c.side === "o" ? ask : 1 - bid;
        if (!(p > 0.01 && p < 0.99)) continue;
        const liq = c.side === "o" ? Number(d2?.askShares ?? 0) * ask : Number(d2?.bidShares ?? 0) * (1 - bid);
        const dPm = pmDecimal(p);
        const pct = (1 / (1 / dPm + 1 / c.gtOdds) - 1) * 100;
        const matchup = `${j.L.description} vs ${j.S.description}`;
        const label = c.gap > 0 ? `Total ${t.line}/${c.otherLine} middle` : `Total ${t.line}`;
        noteClose(pct, `${label}: ${matchup} (${j.ge.sport.name})`);
        if (pct <= 0) continue;
        // this cap applies regardless of source (feed-matched or the direct Polymarket-vs-Goated
        // id/name-matched path) -- see the comment on the moneyline check below for why the old
        // `j.feed &&` gate here was a real gap, not a deliberate scope limit.
        if (pct > FEED_MAX_PCT) { capSkip++; continue; }
        const dp = await pmDepth(t.slug, c.side === "o", dPm, c.gtOdds, liq);
        if (!dp.ok) { lqSkip++; dropNote(String(t.slug), pct, dp); continue; }
        const key = "T|" + t.slug + "|" + c.side + (c.gap > 0 ? "-mid" + c.otherLine : "") + sfx;
        keys.add(key);
        tstat.arbs++;
        const pmOver = c.side === "o";
        const paName = pmOver ? "Over " + t.line : "Under " + t.line;
        const pbName = pmOver ? "Under " + c.otherLine : "Over " + c.otherLine;
        const rowPm = { book: "polymarket", odds: dPm, liq: dp.depth || null };
        const rowGt = { book: bk, odds: c.gtOdds, liq: null };
        const A = pmOver ? rowPm : rowGt, B = pmOver ? rowGt : rowPm;
        const uA = pmOver ? pmUrl : gtUrl, uB = pmOver ? gtUrl : pmUrl;
        const fs = await upsertArb({ key, sport: j.ge.sport.name, league: matchup, market: c.gap > 0 ? `Middle ${t.line}/${c.otherLine}` : "Total " + t.line, pa: paName, pb: pbName, start: j.start, live: !!j.live, A, B, pct, uA, uB });
        console.log(`ARB ${pct.toFixed(2)}% ${c.gap > 0 ? "MIDDLE" : "TOTAL"} ${paName} / ${pbName} ${matchup} (${pmOver ? "Over" : "Under"} on PM, ${pmOver ? "Under" : "Over"} on ${bk}) depth $${Math.round(dp.depth)} (${j.ge.sport.name})`);
        if (pct >= ALERT_ANY_PCT && fs && Date.now() - new Date(fs).getTime() < 20000) {
          const ia = 1 / dPm, ib = 1 / c.gtOdds;
          alertArb({
            key, pct, sport: j.ge.sport.name, league: `${label} · ${j.ge.league}`, live: !!j.live, start: j.start,
            pmName: `${paName} (${matchup})`, pmCents: Math.round(p * 100), pmLiq: dp.depth,
            gtName: pbName, gtLabel: glabel(j), gtOdds: c.gtOdds,
            stakePm: (ALERT_BANKROLL * ia) / (ia + ib), stakeGt: (ALERT_BANKROLL * ib) / (ia + ib), pmUrl, gtUrl,
          });
        }
      }
    }
    try {
      const act: any = await sql`SELECT opp_key FROM arb_opps WHERE active AND opp_key LIKE ${"T|%" + j.ev.slug + "%"}`;
      for (const r of act ?? []) { const k = String(r.opp_key); if (sfxOf(k) === sfx && !keys.has(k)) await sql`UPDATE arb_opps SET active = false WHERE opp_key = ${k} AND active`; }
    } catch (e: any) { console.error("totals retire failed", e?.message ?? e); }
  };

  const evalSpreads = async (j: any, hand: GtHand) => {
    const keys = new Set<string>();
    let liveChecks = 0;
    const sfx: string = j.sfx ?? "", bk: string = j.book ?? "goated";
    const pmUrl = pmEventUrl(j.ev?.slug), gtUrl = j.ge?.url ?? null;
    const [c0, c1] = j.ge.comps;
    const matchup = `${j.L.description} vs ${j.S.description}`;
    sstat.games++;
    for (const t of j.sps as any[]) {
      sstat.lines++;
      const s0 = bestSim(t.lt, [c0.name]), s1 = bestSim(t.lt, [c1.name]), u0 = bestSim(t.st, [c0.name]), u1 = bestSim(t.st, [c1.name]);
      const straight = s0 + u1, flipped = s1 + u0;
      if (Math.abs(straight - flipped) < 0.2 || (straight > flipped ? Math.min(s0, u1) : Math.min(s1, u0)) < 0.75) { sstat.noOrient++; continue; }
      const T = straight > flipped ? c0 : c1, O = straight > flipped ? c1 : c0;
      const gT = hand.find((x) => nz(x.team) === nz(T.name) && x.h === t.hL);
      const gO = hand.find((x) => nz(x.team) === nz(O.name) && x.h === -t.hL);
      if (!gT || !gO) continue;
      sstat.overlap++;
      const fa = 1 / gT.odds, fb = 1 / gO.odds, fairT = fa / (fa + fb);
      const pmMid = (t.qL + (1 - t.qS)) / 2;
      if (Math.abs(pmMid - fairT) > 0.15) {
        if (diag) console.log(`SPR-INSANE ${matchup} ${T.name} ${fmtH(t.hL)}: PM ${pmMid.toFixed(2)} vs ${bk} ${fairT.toFixed(2)} (skipped)`);
        continue;
      }
      const combos: { side: "l" | "s"; p: number; gtOdds: number }[] = [
        { side: "l", p: t.qL, gtOdds: gO.odds },
        { side: "s", p: t.qS, gtOdds: gT.odds },
      ];
      for (const c of combos) {
        if (!(c.p > 0.01 && c.p < 0.99) || !(c.gtOdds > 1)) continue;
        if ((1 / (1 / pmDecimal(c.p) + 1 / c.gtOdds) - 1) * 100 < -3) continue;
        sstat.cand++;
        if (liveChecks++ >= 6) continue;
        sstat.live++;
        const bb = await pm.markets.bbo(t.slug);
        const d2 = bb?.marketData;
        if (d2?.state !== "MARKET_STATE_OPEN") continue;
        const ask = Number(d2?.bestAsk?.value), bid = Number(d2?.bestBid?.value);
        const pmLong = c.side === "l";
        const p = pmLong ? ask : 1 - bid;
        if (!(p > 0.01 && p < 0.99)) continue;
        const liq = pmLong ? Number(d2?.askShares ?? 0) * ask : Number(d2?.bidShares ?? 0) * (1 - bid);
        const dPm = pmDecimal(p);
        const pct = (1 / (1 / dPm + 1 / c.gtOdds) - 1) * 100;
        noteClose(pct, `Spread ${T.name} ${fmtH(t.hL)}: ${matchup} (${j.ge.sport.name})`);
        if (pct <= 0) continue;
        // see the comment on the moneyline check below -- this cap must apply regardless of source
        if (pct > FEED_MAX_PCT) { capSkip++; continue; }
        const dp = await pmDepth(t.slug, pmLong, dPm, c.gtOdds, liq);
        if (!dp.ok) { lqSkip++; dropNote(String(t.slug), pct, dp); continue; }
        const key = "S|" + t.slug + "|" + c.side + sfx;
        keys.add(key);
        sstat.arbs++;
        const rowPm = { book: "polymarket", odds: dPm, liq: dp.depth || null };
        const rowGt = { book: bk, odds: c.gtOdds, liq: null };
        const A = pmLong ? rowPm : rowGt, B = pmLong ? rowGt : rowPm;
        const uA = pmLong ? pmUrl : gtUrl, uB = pmLong ? gtUrl : pmUrl;
        const nameA = `${T.name} ${fmtH(t.hL)}`, nameB = `${O.name} ${fmtH(-t.hL)}`;
        const fs = await upsertArb({ key, sport: j.ge.sport.name, league: matchup, market: "Spread " + fmtH(t.hL), pa: nameA, pb: nameB, start: j.start, live: !!j.live, A, B, pct, uA, uB });
        console.log(`ARB ${pct.toFixed(2)}% SPREAD ${nameA} / ${nameB} ${matchup} (${pmLong ? nameA : nameB} on PM, other side on ${bk}) depth $${Math.round(dp.depth)} (${j.ge.sport.name})`);
        if (pct >= ALERT_ANY_PCT && fs && Date.now() - new Date(fs).getTime() < 20000) {
          const ia = 1 / dPm, ib = 1 / c.gtOdds;
          alertArb({
            key, pct, sport: j.ge.sport.name, league: `Spread · ${j.ge.league}`, live: !!j.live, start: j.start,
            pmName: `${pmLong ? nameA : nameB} (${matchup})`, pmCents: Math.round(p * 100), pmLiq: dp.depth,
            gtName: pmLong ? nameB : nameA, gtLabel: glabel(j), gtOdds: c.gtOdds,
            stakePm: (ALERT_BANKROLL * ia) / (ia + ib), stakeGt: (ALERT_BANKROLL * ib) / (ia + ib), pmUrl, gtUrl,
          });
        }
      }
    }
    try {
      const act: any = await sql`SELECT opp_key FROM arb_opps WHERE active AND opp_key LIKE ${"S|%" + j.ev.slug + "%"}`;
      for (const r of act ?? []) { const k = String(r.opp_key); if (sfxOf(k) === sfx && !keys.has(k)) await sql`UPDATE arb_opps SET active = false WHERE opp_key = ${k} AND active`; }
    } catch (e: any) { console.error("spreads retire failed", e?.message ?? e); }
  };

  const runJob = async (j: any) => {
    const jobT0 = Date.now();
    let tBbo = 0, tGm = 0, tTots = 0, tSpr = 0;
    try {
      lastChecked.set(jk(j), Date.now());
      const sfx: string = j.sfx ?? "", bk: string = j.book ?? "goated";
      const bboP = pm.markets.bbo(j.wm.slug).finally(() => { tBbo = Date.now() - jobT0; });
      const gmP = (j.feed ? Promise.resolve(feedMarkets(j)) : gmCached(j.ge)).finally(() => { tGm = Date.now() - jobT0; });
      const [bbo, gm] = await Promise.all([bboP, gmP]);
      const gOdds = gm.winner;
      const d = bbo?.marketData;
      const hits: string[] = [];
      if (d?.state === "MARKET_STATE_OPEN") {
        const ask = Number(d?.bestAsk?.value), bid = Number(d?.bestBid?.value);
        let sane = true;
        // soccer jobs reach here with gOdds === null on purpose (moneyline is stripped at ingestion),
        // so this sanity check -- and the moneyline leg/arb block further below -- simply never run for
        // them, while totals/spreads evaluation (which needs no moneyline odds at all) still does.
        if (gOdds && (j.byName || /^tennis$/i.test(j.ge.sport.name)) && gOdds[j.lid] && gOdds[j.sid]) {
          const pL = ask > 0 && bid > 0 ? (ask + bid) / 2 : ask > 0 ? ask : bid;
          const a = 1 / gOdds[j.lid], b = 1 / gOdds[j.sid];
          if (!(pL > 0) || Math.abs(pL - a / (a + b)) > 0.2) {
            sane = false;
            if (diag) console.log(`NAME-INSANE ${j.L.description} vs ${j.S.description} (${j.ge.sport.name}, ${bk}): PM ${pL?.toFixed?.(2)} vs fair ${(a / (a + b)).toFixed(2)} (skipped)`);
          }
        }
        if (sane && gOdds && ask > 0 && bid > 0) logGap(j, bk, ask, bid, d, gOdds as Record<string, number>);
        if (sane && j.byName && j.tots?.length && gm.totals.size) {
          const tt0 = Date.now();
          try { await evalTotals(j, gm.totals); } catch (e: any) { console.error("totals failed", j.wm?.slug, e?.message ?? e); }
          tTots = Date.now() - tt0;
        }
        if (sane && j.byName && j.sps?.length && gm.hand.length) {
          const ts0 = Date.now();
          try { await evalSpreads(j, gm.hand); } catch (e: any) { console.error("spreads failed", j.wm?.slug, e?.message ?? e); }
          tSpr = Date.now() - ts0;
        }
        if (gOdds) {
          const legs: { side: "a" | "b"; p: number; liq: number; other: string }[] = [];
          if (sane && ask > 0.01 && ask < 0.99) legs.push({ side: "a", p: ask, liq: Number(d?.askShares ?? 0) * ask, other: j.sid });
          if (sane && bid > 0.01 && bid < 0.99) legs.push({ side: "b", p: 1 - bid, liq: Number(d?.bidShares ?? 0) * (1 - bid), other: j.lid });
          const tieRisk = /cricket/i.test(j.ge.sport.name) || /^tennis$/i.test(j.ge.sport.name) || (/baseball/i.test(j.ge.sport.name) && !/mlb/i.test(String(j.ge.league)));
          const pmUrl = pmEventUrl(j.ev?.slug), gtUrl = j.ge?.url ?? null;
          for (const leg of legs) {
            const dPm = pmDecimal(leg.p); let dGt = gOdds[leg.other];
            if (!dGt) continue;
            if (tieRisk && 1 / dPm >= CRICKET_MAX_PM_COST) continue;
            let pct = (1 / (1 / dPm + 1 / dGt) - 1) * 100;
            const label = `${j.L.description} vs ${j.S.description} (${j.ge.sport.name})`;
            noteClose(pct, label);
            if (WATCH && WATCH.test(label)) console.log(`WATCH ${label} [${bk}]: Polymarket ${leg.side === "a" ? "best ask" : "other side (1 - best bid)"} ${(leg.p * 100).toFixed(1)}c = ${dPm.toFixed(3)} after fee | ${bk} ${dGt.toFixed(3)} | edge ${pct.toFixed(2)}% | Polymarket liquidity $${Math.round(leg.liq)} | bid ${bid} ask ${ask}`);
            if (pct <= 0) continue;
            // a LIVE Bovada arb comes from a price list that is ~50 s old: confirm it on Bovada's exact current price before anything else happens to it
            if (bk === "bovada" && j.live && pct >= LIVE_BVD_MIN_PCT) {
              const bcl = j.ge.comps.find((c: any) => c.id === leg.other);
              const oidl = bcl && j.feed?.mlIds?.[bcl.name];
              const fresh = oidl ? await bvdFreshOdds(String(oidl)) : undefined;
              if (fresh === undefined) { staleNote(label, `${pct.toFixed(1)}% on the scan, but Bovada's exact price couldn't be read (VPS down or Bovada login dead), so it isn't listed`); continue; }
              if (fresh === null) { staleNote(label, `${pct.toFixed(1)}% on the scan, but Bovada has that line closed right now, so it isn't listed`); continue; }
              dGt = fresh;
              pct = (1 / (1 / dPm + 1 / dGt) - 1) * 100;
              if (pct < LIVE_BVD_MIN_PCT) { staleNote(label, `scan said ${((1 / (1 / dPm + 1 / (gOdds[leg.other] as number)) - 1) * 100).toFixed(1)}% but Bovada's price right now (${fresh.toFixed(2)}) gives ${pct.toFixed(1)}%: a stale-price phantom, not listed`); continue; }
            }
            // this cap used to only fire `if (j.feed)` -- i.e. only for cross-book feed matches
            // (Bovada/Bet105/Gemini), leaving the direct Polymarket-vs-Goated id/name-matched path
            // completely uncapped. Confirmed via the DB: every "Czech Liga Pro" table tennis arb
            // found through that direct path (profit_pct values of 14%, 17%, 24%, 30%, 37%, 59%,
            // 62% -- going back to Oct 10, well before table tennis was touched this session) sailed
            // through with no sanity check at all, because a real arbitrage edge basically never
            // exceeds FEED_MAX_PCT and a number that large almost always means two different
            // players' odds got paired together, not real free money. The separate NAME-INSANE check
            // above (comparing PM's price against Goated's own implied-fair price) has the same gap
            // for table tennis specifically: it only runs `if (j.byName || sport === "tennis")`,
            // and "Table Tennis" satisfies neither. This cap is the one of the two safe to widen
            // unconditionally; removing j.feed here closes the gap for every path at once.
            if (pct > FEED_MAX_PCT) { capSkip++; if (WATCH && WATCH.test(label)) console.log(`WATCH ${label}: skipped, edge ${pct.toFixed(2)}% is over the ${FEED_MAX_PCT}% sanity cap`); continue; }
            const dp = await pmDepth(j.wm.slug, leg.side === "a", dPm, dGt, leg.liq);
            if (!dp.ok) { lqSkip++; dropNote(label, pct, dp); if (WATCH && WATCH.test(label)) console.log(`WATCH ${label}: skipped, Polymarket depth too thin for the bankroll test (depth $${Math.round(dp.depth || 0)})`); continue; }
            const key = j.wm.slug + "|" + leg.side + sfx;
            hits.push(key);
            const pmLong = leg.side === "a";
            const rowPm = { book: "polymarket", odds: dPm, liq: dp.depth || null };
            const rowGt = { book: bk, odds: dGt, liq: null };
            if (bk === "goated") { const gc = j.ge.comps.find((c: any) => c.id === leg.other); if (gc) arbGoatedLegs.set(key, { slug: j.ge.slug, q: gc.q, name: gc.name, at: Date.now() }); }
            let autoReady = bk === "goated"; // auto-fire is called only AFTER the arb is saved (below), so it can always find its database row
            if (bk === "bovada") { const bc = j.ge.comps.find((c: any) => c.id === leg.other); const oid = bc && j.feed?.mlIds?.[bc.name]; if (bc && oid) { arbBovadaLegs.set(key, { outcomeId: String(oid), name: bc.name, at: Date.now() }); autoReady = true; } }
            const A = pmLong ? rowPm : rowGt, B = pmLong ? rowGt : rowPm;
            const uA = pmLong ? pmUrl : gtUrl, uB = pmLong ? gtUrl : pmUrl;
            const fs = await upsertArb({ key, sport: j.ge.sport.name, league: j.ge.league, market: "Moneyline", pa: j.L.description, pb: j.S.description, start: j.start, live: !!j.live, A, B, pct, uA, uB });
            if (autoReady) void (arbBuy as any).autoTry?.(key, pct, !!j.live, String(j.ge.sport?.name ?? ""));
            console.log(`ARB ${pct.toFixed(2)}% ${label} (${pmLong ? j.L.description : j.S.description} on PM${bk === "goated" ? "" : ", other side on " + bk}) depth $${Math.round(dp.depth)}` +
              (j.byName ? ` || PM[${j.ev.title} | ${j.ptype} | ${j.ev.slug} | ${j.ev.startTime}] OTHER[${j.ge.comps[0].name} vs ${j.ge.comps[1].name} | ${j.ge.league} | ${j.ge.slug} | ${j.ge.scheduled}]` : ""));
            if (pct >= ALERT_ANY_PCT && fs && Date.now() - new Date(fs).getTime() < 20000) {
              const ia = 1 / dPm, ib = 1 / dGt;
              alertArb({
                key, pct, sport: j.ge.sport.name, league: j.ge.league, live: !!j.live, start: j.start,
                pmName: pmLong ? j.L.description : j.S.description, pmCents: Math.round(leg.p * 100), pmLiq: dp.depth,
                gtName: pmLong ? j.S.description : j.L.description, gtLabel: glabel(j), gtOdds: dGt,
                stakePm: (ALERT_BANKROLL * ia) / (ia + ib), stakeGt: (ALERT_BANKROLL * ib) / (ia + ib), pmUrl, gtUrl,
              });
            }
          }
        }
      }
      for (const side of ["a", "b"]) {
        const key = j.wm.slug + "|" + side + sfx;
        if (!hits.includes(key)) await sql`UPDATE arb_opps SET active = false WHERE opp_key = ${key} AND active`;
      }
    } catch (e: any) { console.error("compare failed", j.wm?.slug, e?.message ?? e); }
    finally {
      const took = Date.now() - jobT0;
      if (took > 15000) console.log(`LIVE-JOB-SLOW ${j.live ? "live" : "pre"} ${j.wm?.slug}: ${(took / 1000).toFixed(0)}s [polymarket price ${(tBbo / 1000).toFixed(0)}s, ${j.feed ? "feed" : "goated markets"} ${(tGm / 1000).toFixed(0)}s, totals ${(tTots / 1000).toFixed(0)}s, spreads ${(tSpr / 1000).toFixed(0)}s, goated gap ${Math.round(gtGap)}ms, goated active ${gtActive}, queued ${gtQ.hi.length}+${gtQ.lo.length}]`);
    }
  };
  // Live games first. "scanned Xs ago" on the page is written as soon as the live pass is done, so a slow pre-match sweep can no longer make it look stale
  // (what matters for staleness is how fresh the LIVE arbs are).
  await pool(jobs.filter((j: any) => j.live), 4, runJob);
  try { await sql`UPDATE arb_status SET last_scan = now() WHERE id = 1`; } catch {}
  const tPhaseB = Date.now();
  const preStart = Date.now();
  const preJobs = jobs.filter((j: any) => !j.live).sort((x: any, y: any) => (lastChecked.get(jk(x)) ?? 0) - (lastChecked.get(jk(y)) ?? 0));   // most overdue first
  await pool(preJobs, 4, async (j: any) => { if (Date.now() - preStart > PRE_BUDGET_MS) return; await runJob(j); });
  const tPhaseC = Date.now();
  try { await sql`UPDATE arb_status SET last_scan = now() WHERE id = 1`; } catch {}   // a second heartbeat when the scan ends, so the gap between heartbeats stays well under the page's 45 s limit
  scanPhases = `matching+cross ${((tPhaseA - scanT0) / 1000).toFixed(0)}s, name-matched games (tennis/esports/TT) ${((tNamesDone - tPhaseA) / 1000).toFixed(0)}s, live jobs ${((tPhaseB - tPhaseA) / 1000).toFixed(0)}s, pre-match jobs ${((tPhaseC - tPhaseB) / 1000).toFixed(0)}s (live ${live.length}, pre ${preJobs.length}), goated gap ${Math.round(gtGap)}ms`;
  if (diag) console.log(`Matched games by sport: ${JSON.stringify(matchedPer)} (live ${live.length}, pre due ${pre.length}, ${fullSweep ? "full sweep" : "live-only"}) | by name: ${nmMatched} matched, ${nmUnmatched} unmatched | bet105 ${feedEvs.bet105.length} games/${feedN.bet105} matched, bovada ${feedEvs.bovada.length} games/${feedN.bovada} matched, gemini ${feedEvs.gemini.length} games/${feedN.gemini} matched | esports maps: ${pmMapGames.length} PM/${mapMatchedN} matched vs bovada | cross-book games: ${crossN} | blocked: ${blockedN} | fill-check drops: ${lqSkip} | over-cap drops (>${FEED_MAX_PCT}%): ${capSkip} | mem ${Math.round(process.memoryUsage().rss / 1048576)}MB`);
  await sql`UPDATE arb_opps SET active = false WHERE active AND last_seen < now() - interval '3 minutes'`;
  closeList.sort((a, b) => b.pct - a.pct);
  const seenLabel = new Set<string>();
  const topClose: { pct: number; label: string }[] = [];
  for (const c of closeList) { if (seenLabel.has(c.label)) continue; seenLabel.add(c.label); topClose.push(c); if (topClose.length >= 8) break; }
  const totalMatched = Object.values(matchedPer).reduce((a, n) => a + n, 0);
  await sql`UPDATE arb_status SET last_scan = now(), compared = ${totalMatched}, pm_events = ${pmGames.length + pmNameGames.length}, gt_events = ${gtEvents.size},
            best_pct = COALESCE(${topClose[0] ? topClose[0].pct : null}, best_pct), best_label = COALESCE(${topClose[0] ? topClose[0].label : null}, best_label),
            closest_json = COALESCE(${topClose.length ? JSON.stringify(topClose) : null}::jsonb, closest_json), note = null WHERE id = 1`;
  return live.length;
}

(async () => {
  console.log("VeSTAX ARBS scanner running (Polymarket.us x Goated + Bet105 + Bovada + Gemini, plus cross-book winner/total/spread pairs)");
  while (true) {
    const t = Date.now();
    let liveCount = 0;
    try { liveCount = await scan(); const took = Date.now() - t; if (took > 30000) console.log(`SLOW scan: ${(took / 1000).toFixed(0)}s [${scanPhases}] (the page calls the scanner stale after 45s)`); } catch (e: any) {
      console.error("scan failed:", e?.message ?? e);
      try { await sql`UPDATE arb_status SET note = ${String(e?.message ?? e).slice(0, 200)} WHERE id = 1`; } catch {}
    }
    await Bun.sleep(Math.max(800, (liveCount > 0 ? LIVE_CYCLE_MS : IDLE_CYCLE_MS) - (Date.now() - t)));
  }
})();

async function logo(): Promise<Uint8Array | null> {
  if (logoCache) return logoCache;
  const rows = await sql`SELECT encode(data, 'base64') AS b64 FROM assets WHERE name = 'logo'`;
  if (rows.length) return (logoCache = Uint8Array.from(Buffer.from(rows[0].b64, "base64")));
  return null;
}
let pageCache: { at: number; html: string } | null = null;
async function getPage(): Promise<string | null> {
  try { const f = Bun.file(import.meta.dir + "/arbs-page.html"); if (await f.exists()) return await f.text(); } catch (e: any) { console.error("arbs-page.html read failed:", e?.message ?? e); }
  if (pageCache && Date.now() - pageCache.at < 30000) return pageCache.html;
  try {
    const rows: any = await sql`SELECT convert_from(data, 'UTF8') AS html FROM assets WHERE name = 'arbs_page'`;
    const html = rows?.[0]?.html;
    if (html) { pageCache = { at: Date.now(), html: String(html) }; return pageCache.html; }
  } catch (e: any) { console.error("page load failed:", e?.message ?? e); }
  return pageCache?.html ?? null;
}
async function arbs() {
  const rows = await sql`
    SELECT id, sport, league, market, player_a, player_b, start_time, is_live,
           book_a, odds_a, liq_a, book_b, odds_b, liq_b, profit_pct, first_seen, last_seen, url_a, url_b
    FROM arb_opps WHERE active AND last_seen > now() - interval '3 minutes'
    ORDER BY profit_pct DESC LIMIT 100`;
  const [s] = await sql`SELECT last_scan, compared, best_pct, best_label, closest_json FROM arb_status WHERE id = 1`;
  return { rows, status: s ?? null, now: new Date().toISOString(), feeds: { bet105: feedLive("bet105").length, bovada: feedLive("bovada").length, gemini: feedLive("gemini").length }, trade: { enabled: TRADE_ON && !!trader, maxUsd: TRADE_MAX_USD, forcePct: Math.round((FORCE_MULT - 1) * 100), breakerTripped } };
}
const authed = (req: Request) => {
  if (!KEY) return false;
  const c = req.headers.get("cookie") ?? "";
  return c.split(/;\s*/).some((p) => p === "vxk=" + encodeURIComponent(KEY));
};

const TRACK_BOOKS = new Set(["polymarket", "goated", "bet105", "bovada", "gemini", "novig", "dexsport", "other"]);
const tStr = (x: any, max: number) => String(x ?? "").trim().slice(0, max);
const tNum = (x: any) => { const n = Number(x); return Number.isFinite(n) && n > 0 && n < 1e7 ? n : NaN; };
const tDate = (x: any) => { const n = Number(x); const t = Number.isFinite(n) && n > 1e11 ? n : Date.parse(String(x ?? "")); return Number.isFinite(t) ? new Date(t) : null; };
async function trackerRows() {
  return await sql`
    SELECT id, placed_at, sport, league, event, event_start, a_book, a_pick, a_odds, a_stake, a_payout,
           b_book, b_pick, b_odds, b_stake, b_payout, status, winner, returned, settled_at, note
    FROM arb_tracker ORDER BY (status = 'open') DESC, placed_at DESC LIMIT 200`;
}
async function trackerAdd(b: any) {
  const event = tStr(b?.event, 120);
  const legs = ["a", "b"].map((k) => {
    const l = b?.[k] ?? {};
    return { book: TRACK_BOOKS.has(l.book) ? String(l.book) : "other", pick: tStr(l.pick, 80), stake: tNum(l.stake), payout: tNum(l.payout) };
  });
  if (!event || legs.some((l) => !l.pick || !(l.stake > 0) || !(l.payout > l.stake))) throw new Error("Fill in the match, both picks, both stakes and what each pays if it wins.");
  const [x, y] = legs;
  const rows: any = await sql`
    INSERT INTO arb_tracker (sport, league, event, event_start, a_book, a_pick, a_odds, a_stake, a_payout, b_book, b_pick, b_odds, b_stake, b_payout, note)
    VALUES (${tStr(b?.sport, 40) || null}, ${tStr(b?.league, 80) || null}, ${event}, ${tDate(b?.event_start)},
            ${x.book}, ${x.pick}, ${x.payout / x.stake}, ${x.stake}, ${x.payout},
            ${y.book}, ${y.pick}, ${y.payout / y.stake}, ${y.stake}, ${y.payout}, ${tStr(b?.note, 300) || null})
    RETURNING id`;
  try {   // remember which Polymarket market this is, so it can be auto-settled even if the scanner never listed it as an arb
    const pmLeg = x.book === "polymarket" ? x : y.book === "polymarket" ? y : null;
    const hit = pmLeg ? findPmMarket(event, pmLeg.pick) : null;
    if (hit && rows?.[0]?.id) await sql`UPDATE arb_tracker SET pm_slug = ${hit.slug}, pm_long = ${hit.long} WHERE id = ${rows[0].id}`;
  } catch (e: any) { console.error("tracker pm market lookup failed:", e?.message ?? e); }
  // both legs just got recorded as filled -- let the phone know this one is now locked in and tracked
  const total = x.stake + y.stake;
  const locked = Math.min(x.payout, y.payout) - total;
  void ntfy(
    `Tracking: ${event}`,
    `Both sides filled -- ${x.book}: ${x.pick} ($${x.stake.toFixed(2)}) + ${y.book}: ${y.pick} ($${y.stake.toFixed(2)}). Locked about $${locked.toFixed(2)} on $${total.toFixed(2)}.`,
    "default",
  );
  return { id: rows?.[0]?.id };
}
async function trackerSettle(b: any) {
  const id = Number(b?.id);
  if (!Number.isInteger(id)) throw new Error("bad id");
  const [t]: any = await sql`SELECT a_payout, b_payout FROM arb_tracker WHERE id = ${id} AND status = 'open'`;
  if (!t) throw new Error("That arb is not open.");
  let status = "won", winner: string | null = null, returned = 0;
  if (b.outcome === "a") { winner = "a"; returned = t.a_payout; }
  else if (b.outcome === "b") { winner = "b"; returned = t.b_payout; }
  else if (b.outcome === "other") {
    status = "other"; returned = Number(b.returned);
    if (!(returned >= 0 && returned < 1e7)) throw new Error("Enter how much came back in total.");
  } else throw new Error("bad outcome");
  await sql`UPDATE arb_tracker SET status = ${status}, winner = ${winner}, returned = ${returned}, settled_at = now() WHERE id = ${id}`;
  return { ok: true };
}
async function trackerDelete(b: any) {
  const id = Number(b?.id);
  if (!Number.isInteger(id)) throw new Error("bad id");
  await sql`DELETE FROM arb_tracker WHERE id = ${id}`;
  return { ok: true };
}

// ---- AUTO-SETTLE (start) ----
// Every 15 minutes: look at the tracker arbs still marked open whose game has started, ask Polymarket whether that game's market has
// resolved, and settle the card by itself (winner, money returned, settled time). It assumes the other book settled the same way as
// Polymarket did, so anything unusual is left for you to settle by hand (and you get a phone alert saying so).
const AUTO_SETTLE_MIN = Number(Bun.env.ARB_AUTO_SETTLE_MIN ?? 15);
const AUTO_SETTLE_MAX_EDGE = Number(Bun.env.ARB_AUTO_SETTLE_MAX_EDGE ?? 8);
const settleNoted = new Set<string>();
const unsettledAt = new Map<number, number>();
const waitingAt = new Map<number, number>();
// PLAYER PROPS: the Polymarket list this scanner reads (events.list) has no prop markets at all, but a single game fetched with events.retrieveBySlug carries all of its
// markets (744 for one NFL game), props included. So a card added from a prop fill ("Woody Marks 3+ receptions (YES)") is matched by fetching its game and looking for the
// one market that mentions the player, the stat and the number. The market is saved with the card, and settles from Polymarket's own result like a game card.
const propTried = new Map<string, number>();
const looksLikeProp = (ev: string) => /receptions|rushing|passing|receiving|touchdown|yards|rebounds|assists|strikeouts|points|goals scored|\(middle|\bprop\b/i.test(ev);
function parseProp(pick: string) {
  const m = /^(.+?)\s+(\d+(?:\.\d+)?)\+\s+(.+?)\s*\((YES|NO)\)\s*$/i.exec(pick.trim());   // "Woody Marks 3+ receptions (YES)"
  if (!m) return null;
  return { player: m[1].trim(), thr: m[2], statWords: nameToks(m[3]).map((w) => w.replace(/s$/, "")), long: m[4].toUpperCase() === "YES" };
}
async function findPmProp(t: any, thrOverride?: string): Promise<{ slug: string; long: boolean; yesIsLong: boolean } | null> {
  const tkey = t.id + ":" + (thrOverride ?? "");
  if (Date.now() - (propTried.get(tkey) ?? 0) < 600000) return null;   // at most one lookup per card (and threshold) every 10 minutes
  propTried.set(tkey, Date.now());
  const pmIsA = t.a_book === "polymarket";
  const pick = String(pmIsA ? t.a_pick : t.b_pick);
  const pp = parseProp(pick);
  if (pp && thrOverride) pp.thr = thrOverride;
  if (!pp) { console.log(`PROP-MATCH #${t.id}: can't read "${pick}" as "<player> <number>+ <stat> (YES/NO)"`); return null; }
  const hay = new Set(nameToks(String(t.event)));
  let gameSlug = "";
  for (const arr of [pmGames, pmNameGames]) for (const g of arr ?? []) {
    const n = pmSideNames(g), slug = g?.wm?.slug;
    if (!n || !slug) continue;
    const ok = (nm: string) => { const tk = nameToks(nm); return tk.length > 0 && tk.every((w) => hay.has(w)); };
    if (ok(n[0]) && ok(n[1])) gameSlug = String(slug).replace(/^aec-/, "");
  }
  if (!gameSlug) { console.log(`PROP-MATCH #${t.id}: no Polymarket game found for "${t.event}"`); return null; }
  const r: any = await (pm as any).events.retrieveBySlug(gameSlug);
  const markets: any[] = (r?.event ?? r)?.markets ?? [];
  const lc = (x: any) => String(x ?? "").toLowerCase();
  const hasNum = (text: string, n: string) => new RegExp("(^|[^0-9.])" + n.replace(".", "\\.") + "([^0-9]|$)").test(text);
  const nameT = nameToks(pp.player);
  const mentions: any[] = [], best: any[] = [];
  for (const m of markets) {
    const text = lc(m.question) + " " + lc(m.description) + " " + lc(m.slug);
    if (!nameT.every((w) => text.includes(w))) continue;
    mentions.push(m);
    if (pp.statWords.every((w) => text.includes(w)) && hasNum(text, pp.thr)) best.push(m);
  }
  if (best.length === 1) {
    // settlement is read for the market's LONG side; make sure that side is "Yes" (if the market lists Yes as the short side, the card's side flips)
    const sides: any[] = best[0].marketSides ?? [];
    const yes = sides.find((x: any) => /^yes$/i.test(String(x?.description ?? "")));
    const yesIsLong = yes ? yes.long !== false : true;
    return { slug: String(best[0].slug), long: yesIsLong ? pp.long : !pp.long, yesIsLong };
  }
  console.log(`PROP-MATCH #${t.id} ${pick}${thrOverride ? " at threshold " + thrOverride : ""}: ${best.length ? "several markets fit" : "no market fits"} (game ${gameSlug}, ${markets.length} markets, ${mentions.length} mention "${pp.player}"). Candidates: ` +
    (best.length ? best : mentions).slice(0, 12).map((m: any) => `[${m.slug} | ${String(m.question ?? "").slice(0, 90)} | sides ${(m.marketSides ?? []).map((x: any) => x.description + ":" + x.long).join("/")}]`).join(" "));
  return null;
}
// A MIDDLE card: the Polymarket leg won (stat >= its threshold). Whether the OTHER leg ("Under 23.5" / "Over 23.5") won too depends on the stat versus that line, and
// Polymarket lists a market for the next whole number ("24+"), so its result answers it. true = the other leg won as well, false = it lost, null = can't tell.
async function middleBookResult(t: any, pmIsA: boolean): Promise<boolean | null | "wait"> {
  const bookPick = String(pmIsA ? t.b_pick : t.a_pick);
  const bm = /(under|over)\s+(\d+(?:\.\d+)?)/i.exec(bookPick);
  if (!bm) return null;
  const need = String(Math.floor(Number(bm[2])) + 1);
  const br = await findPmProp(t, need).catch(() => null);
  if (!br) return null;
  const bv = await pmSettlementValue(br.slug);
  if (bv === null) return "wait";    // that market has not resolved yet: check again next time, no alert
  if (!(Math.abs(bv - 1) < 0.01 || Math.abs(bv) < 0.01)) return null;
  const statAtLeast = br.yesIsLong ? bv >= 0.5 : bv < 0.5;     // did the stat reach the next whole number?
  return /over/i.test(bm[1]) ? statAtLeast : !statAtLeast;
}
async function probeBovadaTennis() {
  const B = BVD_HOST + "/services/sports/event/coupon/events/A/description/";
  const variants: [string, string][] = [
    ["current", B + "tennis?marketFilterId=def&lang=en"],
    ["limit50", B + "tennis?marketFilterId=def&preMatchOnly=false&eventsLimit=50&lang=en"],
    ["no filter", B + "tennis?lang=en"],
    ["atp", B + "tennis/atp?marketFilterId=def&lang=en"],
    ["wta", B + "tennis/wta?marketFilterId=def&lang=en"],
    ["v2", BVD_HOST + "/services/sports/event/v2/events/A/description/tennis?marketFilterId=def&lang=en"],
    ["control basketball", B + "basketball?marketFilterId=def&lang=en"],
  ];
  for (const [label, url] of variants) {
    try {
      const r = await fetch(url, { headers: BVD_HEAD, signal: AbortSignal.timeout(15000) });
      const txt = await r.text(); let j: any = null; try { j = JSON.parse(txt); } catch {}
      const groups = Array.isArray(j) ? j : [];
      const evs = groups.flatMap((g: any) => g?.events ?? []);
      console.log(`BOVADA-TENNIS-PROBE ${label}: HTTP ${r.status}, ${txt.length} bytes, ${Array.isArray(j) ? groups.length + " groups, " + evs.length + " events, live " + evs.filter((e: any) => e.live).length : "not a list: " + txt.slice(0, 120).replace(/\s+/g, " ")}${groups.length ? " | first groups: " + groups.slice(0, 4).map((g: any) => (g.path ?? []).map((p: any) => p.link).join(">")).join(" ; ") : ""}`);
    } catch (e: any) { console.log(`BOVADA-TENNIS-PROBE ${label} FAILED: ${String(e?.message ?? e).slice(0, 100)}`); }
  }
}
setTimeout(() => void probeBovadaTennis(), 100_000);
// is theScore reachable from here? (it has no official API; the old unofficial one is checked once and the answer written to the log)
async function probeTheScore() {
  const day = new Date().toISOString().slice(0, 10);
  for (const [label, url] of [["events", `https://api.thescore.com/nfl/events?game_date.in=${day}`], ["current", "https://api.thescore.com/nfl/events/current"], ["site", "https://www.thescore.com/nfl/events"]] as [string, string][]) {
    try {
      const r = await fetch(url, { headers: { "user-agent": UA, accept: "application/json" }, signal: AbortSignal.timeout(10000) });
      const txt = await r.text();
      console.log(`THESCORE-PROBE ${label}: HTTP ${r.status}, ${txt.length} bytes, starts: ${txt.slice(0, 260).replace(/\s+/g, " ")}`);
    } catch (e: any) { console.log(`THESCORE-PROBE ${label} FAILED: ${String(e?.message ?? e).slice(0, 120)}`); }
  }
}
setTimeout(() => void probeTheScore(), 90_000);
const nudged = new Set<number>();
// a card whose Polymarket market hasn't settled yet used to say nothing at all. Log what Polymarket reports for it (once an hour) so "waiting" and "can't read it"
// look different, and after 10 hours tell the phone once, so a card that is finished on Polymarket but not here gets noticed.
async function waiting(t: any, slug: string) {
  const now = Date.now();
  if (now - (waitingAt.get(t.id) ?? 0) < 3600e3) return;
  waitingAt.set(t.id, now);
  let info = "";
  try { const md: any = (await pm.markets.bbo(slug))?.marketData ?? {}; info = `state=${md.state ?? md.status ?? "?"} settlementPx=${JSON.stringify(md.settlementPx ?? null)} fields=${Object.keys(md).slice(0, 12).join(",")}`; }
  catch (e: any) { info = `bbo error: ${String(e?.message ?? e).slice(0, 120)}`; }
  const startMs = t.event_start ? new Date(t.event_start).getTime() : new Date(t.placed_at).getTime();
  const hrs = (now - startMs) / 3600e3;
  console.log(`ARB-SETTLE #${t.id} ${t.event}: waiting, Polymarket hasn't settled ${slug} (started ${hrs.toFixed(1)} h ago) | ${info}`);
  if (hrs > 10 && !nudged.has(t.id)) { nudged.add(t.id); void ntfy(`Still open: ${t.event}`, `Polymarket still shows ${slug} as unsettled ${hrs.toFixed(0)} hours after the start. If it has paid out on Polymarket and the books, settle the card by hand.`, "default"); }
}
// a card the auto-settle can't handle used to stay open in silence; log it (once per 3 hours) and, once the game is 4+ hours old, tell the phone
function unsettled(t: any, why: string) {
  const now = Date.now();
  if (now - (unsettledAt.get(t.id) ?? 0) < 3 * 3600e3) return;
  unsettledAt.set(t.id, now);
  console.log(`ARB-SETTLE #${t.id} ${t.event}: ${why}`);
  const startMs = t.event_start ? new Date(t.event_start).getTime() : new Date(t.placed_at).getTime();
  if (now - startMs > 4 * 3600e3) void ntfy(`Settle by hand: ${t.event}`, `I can't settle this one by myself: ${why}. Settle the card yourself once both books have paid out.`, "default");
}
// find the Polymarket market (and which side you hold) for a game by its two team names, from the games the scanner currently has listed
// The scanner keeps two kinds of Polymarket games: per-team ones ({ L: { description }, S: { description } }) and name-matched ones (tennis, table tennis, esports:
// { Ld, Sd }). The finder used to read only the first kind, so it never saw most tennis games. This returns the two side names whichever kind it is.
const pmSideNames = (g: any): [string, string] | null => {
  const L = g?.L?.description ?? g?.Ld, S = g?.S?.description ?? g?.Sd;
  return L && S ? [String(L), String(S)] : null;
};
function findPmMarket(event: string, pmPick: string): { slug: string; long: boolean } | null {
  const hit = (team: string) => { const t = nameToks(team); if (!t.length) return false; const hay = new Set(nameToks(event)); return t.every((w) => hay.has(w)); };
  const found: { slug: string; L: string; S: string }[] = [];
  for (const arr of [pmGames, pmNameGames]) for (const g of arr ?? []) {
    const n = pmSideNames(g), slug = g?.wm?.slug;
    if (n && slug && hit(n[0]) && hit(n[1])) found.push({ slug: String(slug), L: n[0], S: n[1] });
  }
  if (!found.length || new Set(found.map((g) => g.slug)).size !== 1) return null;
  const g = found[0];
  const pk = pmPick.trim().toLowerCase(), na = g.L.trim().toLowerCase(), nb = g.S.trim().toLowerCase();
  const long = pk === na ? true : pk === nb ? false : (pk.includes(na) || na.includes(pk)) && !(pk.includes(nb) || nb.includes(pk)) ? true : (pk.includes(nb) || nb.includes(pk)) && !(pk.includes(na) || na.includes(pk)) ? false : null;
  return long === null ? null : { slug: g.slug, long };
}
// the Polymarket games whose names look most like a card (for the log when nothing matches)
function nearestPm(event: string): string {
  const hay = new Set(nameToks(event));
  const scored: { n: number; txt: string }[] = [];
  for (const arr of [pmGames, pmNameGames]) for (const g of arr ?? []) {
    const n = pmSideNames(g); if (!n) continue;
    const c = [...nameToks(n[0]), ...nameToks(n[1])].filter((w) => hay.has(w)).length;
    if (c > 0) scored.push({ n: c, txt: `${n[0]} vs ${n[1]} (${g?.wm?.slug})` });
  }
  scored.sort((x, y) => y.n - x.n);
  return scored.length ? "closest Polymarket games: " + scored.slice(0, 3).map((x) => x.txt).join("; ") : "no Polymarket game has any of these names (the scanner lists " + ((pmGames?.length ?? 0) + (pmNameGames?.length ?? 0)) + " games)";
}
let settleRunning = false;
async function pmSettlementValue(slug: string): Promise<number | null> {
  const read = (raw: any) => (raw !== undefined && raw !== null && raw !== "" && Number.isFinite(Number(raw)) ? Number(raw) : null);
  try {
    const v = read((await pm.markets.bbo(slug))?.marketData?.settlementPx?.value);
    if (v !== null) return v;
  } catch {}
  try {
    const s: any = await pm.markets.settlement?.(slug);
    const v = read(s?.settlement?.value ?? s?.settlement);
    if (v !== null) return v;
  } catch {}
  return null;
}
async function settleOpenArbs() {
  if (settleRunning) return;
  settleRunning = true;
  let checked = 0, settled = 0;
  try {
    const open: any[] = await sql`SELECT id, placed_at, event, event_start, a_book, a_pick, a_stake, a_payout, b_book, b_pick, b_stake, b_payout, pm_slug, pm_long FROM arb_tracker WHERE status = 'open' ORDER BY placed_at`;
    for (const t of open) {
      const refMs = t.event_start ? new Date(t.event_start).getTime() : new Date(t.placed_at).getTime();
      if (t.event_start ? refMs > Date.now() : refMs + 20 * 60e3 > Date.now()) continue; // game hasn't started yet
      const pmIsA = t.a_book === "polymarket", pmIsB = t.b_book === "polymarket";
      if (!pmIsA && !pmIsB) continue; // no Polymarket leg to read a result from
      checked++;
      const refIso = new Date(refMs).toISOString(), placedIso = new Date(t.placed_at).toISOString();
      // find the same game among the scanner's records to get its Polymarket market: same two names, and either the arb was on the scanner
      // when you placed it, or its start time is within 2 days of this card's
      let slug = "", pmLong: boolean | null = null;
      if (t.pm_slug && t.pm_long !== null && t.pm_long !== undefined) {
        // the Polymarket market was saved with the card when it was added, so this works even for arbs the scanner never listed
        slug = String(t.pm_slug); pmLong = !!t.pm_long;
      } else {
        const [o]: any = await sql`SELECT opp_key, player_a, player_b FROM arb_opps
        WHERE length(player_a) > 2 AND length(player_b) > 2
          AND position(lower(player_a) in lower(${String(t.event)})) > 0 AND position(lower(player_b) in lower(${String(t.event)})) > 0
          AND ( (${placedIso}::timestamptz BETWEEN first_seen - interval '1 hour' AND last_seen + interval '1 hour')
                OR abs(extract(epoch from (coalesce(start_time, first_seen) - ${refIso}::timestamptz))) < 172800 )
        ORDER BY abs(extract(epoch from (last_seen - ${placedIso}::timestamptz))) LIMIT 1`;
        if (o) {
        slug = String(o.opp_key).split("|")[0];
        const pk = String(pmIsA ? t.a_pick : t.b_pick).trim().toLowerCase(), na = String(o.player_a).trim().toLowerCase(), nb = String(o.player_b).trim().toLowerCase();
        pmLong = pk === na ? true : pk === nb ? false : (pk.includes(na) || na.includes(pk)) && !(pk.includes(nb) || nb.includes(pk)) ? true : (pk.includes(nb) || nb.includes(pk)) && !(pk.includes(na) || na.includes(pk)) ? false : null;
        }
      }
      if ((!slug || pmLong === null) && (pmIsA || pmIsB)) {   // no market saved with the card: look again among the games the scanner has listed right now, and save it if found
        const found = findPmMarket(String(t.event), String(pmIsA ? t.a_pick : t.b_pick));
        if (found) {
          slug = found.slug; pmLong = found.long;
          try { await sql`UPDATE arb_tracker SET pm_slug = ${found.slug}, pm_long = ${found.long} WHERE id = ${t.id}`; } catch {}
          console.log(`ARB-SETTLE #${t.id} ${t.event}: found its Polymarket market now (${found.slug}) and saved it`);
        }
      }
      if ((!slug || pmLong === null) && (pmIsA || pmIsB) && looksLikeProp(String(t.event))) {
        const fp = await findPmProp(t).catch((e: any) => { console.log(`PROP-MATCH #${t.id} failed: ${String(e?.message ?? e).slice(0, 160)}`); return null; });
        if (fp) {
          slug = fp.slug; pmLong = fp.long;
          try { await sql`UPDATE arb_tracker SET pm_slug = ${fp.slug}, pm_long = ${fp.long} WHERE id = ${t.id}`; } catch {}
          console.log(`ARB-SETTLE #${t.id} ${t.event}: found its Polymarket prop market (${fp.slug}) and saved it`);
        }
      }
      if (!slug || pmLong === null) { unsettled(t, "I can't find this game's Polymarket market (it was never listed on the scanner and wasn't recognised when you added it) | " + nearestPm(String(t.event))); continue; }
      const v = await pmSettlementValue(slug);
      if (v === null) { void waiting(t, slug); continue; } // not resolved yet
      const total = Number(t.a_stake) + Number(t.b_stake);
      const edge = (Math.min(Number(t.a_payout), Number(t.b_payout)) / total - 1) * 100;
      const noteOnce = (kind: string, title: string, body: string) => {
        const k = kind + ":" + t.id;
        if (!settleNoted.has(k)) { settleNoted.add(k); void ntfy(title, body, "high"); }
      };
      if (!(Math.abs(v - 1) < 0.01 || Math.abs(v) < 0.01)) {
        noteOnce("void", `Settle by hand: ${t.event}`, `Polymarket resolved this at ${v} (not a clean win or loss, maybe a void). Check both books and settle the card yourself.`);
        continue;
      }
      if (edge > AUTO_SETTLE_MAX_EDGE) {
        noteOnce("edge", `Settle by hand: ${t.event}`, `Polymarket has resolved it, but this arb showed an unusually high ${edge.toFixed(1)}% edge, so I won't assume the other book agreed. Check it and settle the card yourself.`);
        continue;
      }
      const pmWon = pmLong ? v >= 0.5 : v < 0.5;
      // a MIDDLE (two lines on the same player) can have both legs win. If the Polymarket leg lost, the other leg is certain to have won; if it won, only the real final
      // stat says whether the other one did too, and this has no stat feed yet, so it asks you.
      const pmLetter = pmIsA ? "a" : "b", otherLetter = pmIsA ? "b" : "a";
      const winner = pmWon ? pmLetter : otherLetter;
      let returned = Number(winner === "a" ? t.a_payout : t.b_payout);
      let bothWon = false;
      if (/\(middle/i.test(String(t.event)) && pmWon) {
        const other = await middleBookResult(t, pmIsA);
        if (other === "wait") continue;
        if (other === null) {
          noteOnce("middle", `Settle by hand: ${t.event}`, `Polymarket's leg won. This card is a middle, so the other book may have won too, and I couldn't read the stat from Polymarket: check the final stat and settle it yourself.`);
          continue;
        }
        if (other) { bothWon = true; returned = Number(t.a_payout) + Number(t.b_payout); }   // the middle hit: both legs paid
      }
      const winPick = String(winner === "a" ? t.a_pick : t.b_pick), winBook = String(winner === "a" ? t.a_book : t.b_book);
      const res: any = await sql`UPDATE arb_tracker SET status = 'won', winner = ${winner}, returned = ${returned}, settled_at = now(),
          note = coalesce(note || ' | ', '') || ${"auto-settled: Polymarket resolved " + (v >= 0.5 ? "side A" : "side B") + (bothWon ? " | middle hit: both legs won" : "")}
        WHERE id = ${t.id} AND status = 'open' RETURNING id`;
      if (!res?.length) continue;
      settled++;
      const profit = returned - total;
      void ntfy(`Settled: ${t.event}`, `${bothWon ? "BOTH legs won, the middle hit." : `${winPick} (${winBook}) won.`} Returned $${returned.toFixed(2)} on $${total.toFixed(2)}: ${profit >= 0 ? "profit +" : "loss -"}$${Math.abs(profit).toFixed(2)}. Settled automatically from Polymarket.`, "default");
    }
  } catch (e: any) {
    console.error("ARB-SETTLE failed:", e?.message ?? e);
  } finally {
    settleRunning = false;
  }
  if (checked) console.log(`ARB-SETTLE checked ${checked} open arb(s), settled ${settled}`);
}
setTimeout(() => void settleOpenArbs(), 60_000);
setInterval(() => void settleOpenArbs(), AUTO_SETTLE_MIN * 60_000);
// ---- AUTO-SETTLE (end) ----

// small name helper (used when a card is added, to find its Polymarket market)
const nameToks = (x: string) => String(x ?? "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").split(/[^a-z0-9]+/).filter((w) => w.length > 2);

// ---- ARB P&L (start) ----
// Realized profit for the P&L calendar on the arbs page: every settled tracker arb, on the day (Pacific) it settled. profit = money returned - both stakes.
async function pnlData() {
  const rows: any[] = await sql`SELECT id, event, sport, a_book, b_book, status, a_stake, b_stake, returned,
      (settled_at AT TIME ZONE 'America/Los_Angeles')::date::text AS day
    FROM arb_tracker WHERE status IN ('won','lost','other') AND settled_at IS NOT NULL AND returned IS NOT NULL
    ORDER BY settled_at DESC LIMIT 1500`;
  const [o]: any = await sql`SELECT count(*)::int AS n, coalesce(sum(a_stake + b_stake), 0)::float AS staked,
      coalesce(sum(least(a_payout, b_payout) - a_stake - b_stake), 0)::float AS locked FROM arb_tracker WHERE status = 'open'`;
  const [t]: any = await sql`SELECT (now() AT TIME ZONE 'America/Los_Angeles')::date::text AS today`;
  return {
    today: t?.today ?? "",
    open: { n: Number(o?.n ?? 0), staked: Number(o?.staked ?? 0), locked: Number(o?.locked ?? 0) },
    rows: rows.map((r) => {
      const staked = Number(r.a_stake) + Number(r.b_stake);
      return { id: r.id, event: String(r.event ?? ""), sport: r.sport ?? "", books: [r.a_book, r.b_book], day: String(r.day), staked, returned: Number(r.returned), profit: Number(r.returned) - staked, status: r.status };
    }),
  };
}
// ---- ARB P&L (end) ----

const SCAN_KEY = Bun.env.ANTHROPIC_API_KEY ?? "";
const SCAN_MODEL = Bun.env.ARB_SCAN_MODEL ?? "claude-sonnet-5-5";
const scanTimes: number[] = [];
const SCAN_PROMPT = [
  "You read screenshots of sports bets and pair them into arbitrage pairs (one Polymarket bet + one sportsbook bet on the same match covering opposite outcomes). Screenshots may be tilted photos of a monitor.",
  "- Polymarket: 'Cost' is the stake and 'To win' the total payout. 'X . Yes' means the bet is X; 'X . No' means the OPPOSITE of X (e.g. 'Over 38.5 . No' is Under 38.5; 'Team wins by over 21.5 . No' is the other team +21.5).",
  "- Goated: 'Your Stake' and 'Est. Payout' (total payout), the odds, the pick and the market name; read every bet shown.",
  "- Bet105 and Bovada: the slip shows the pick, American odds, 'Risk' (stake) and 'To Win' (profit; payout = Risk + To Win).",
  "Reply with ONLY JSON: " + '{"arbs":[{"event":"Team A vs Team B","sport":"Cricket","a":{"book":"polymarket","pick":"...","stake":0,"payout":0},"b":{"book":"goated","pick":"...","stake":0,"payout":0},"warn":""}],"unpaired":[{"book":"goated","event":"...","pick":"...","stake":0,"payout":0}],"notes":""}',
  "Stake and payout are plain dollar numbers (payout includes the stake). Polymarket bet goes in 'a', the sportsbook bet in 'b' (book is goated, bet105 or bovada). Name picks clearly ('Detroit Lions -21.5', 'Under 38.5', a team or player). sport is one of: American Football, Basketball, Baseball, Cricket, Tennis, Table Tennis, Soccer, Hockey, MMA, Other. Put doubtful numbers in 'warn'; bets with no partner go under 'unpaired'.",
].join("\n");
const scanBook = (s: any) => (/polymarket/i.test(String(s)) ? "polymarket" : /goated/i.test(String(s)) ? "goated" : /bet\s?105/i.test(String(s)) ? "bet105" : /bovada/i.test(String(s)) ? "bovada" : TRACK_BOOKS.has(String(s)) ? String(s) : "other");
const scanNum = (x: any) => { const n = Number(String(x ?? "").replace(/[$,]/g, "")); return Number.isFinite(n) && n > 0 && n < 1e6 ? Math.round(n * 100) / 100 : null; };
async function scanShots(body: any) {
  if (!SCAN_KEY) throw new Error("Screenshot reading needs an Anthropic API key. Add it as ANTHROPIC_API_KEY on the vestax-arb service in Railway, then try again.");
  const imgs: string[] = (Array.isArray(body?.images) ? body.images : []).filter((x: any) => typeof x === "string" && x.length > 1000).slice(0, 8);
  if (!imgs.length) throw new Error("Choose at least one screenshot first.");
  if (imgs.reduce((n, s) => n + s.length, 0) > 14_000_000) throw new Error("Those images are too large. Try fewer screenshots at a time.");
  const now = Date.now();
  while (scanTimes.length && now - scanTimes[0] > 3600e3) scanTimes.shift();
  if (scanTimes.length >= 30) throw new Error("Too many scans this hour. Try again later.");
  scanTimes.push(now);
  const content: any[] = imgs.map((data) => ({ type: "image", source: { type: "base64", media_type: "image/jpeg", data } }));
  content.push({ type: "text", text: SCAN_PROMPT });
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": SCAN_KEY, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model: SCAN_MODEL, max_tokens: 2500, messages: [{ role: "user", content }] }),
  });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error("The screenshot reader returned an error: " + String(j?.error?.message ?? r.status).slice(0, 160));
  const text = (j.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n");
  const m = /\{[\s\S]*\}/.exec(text);
  let out: any = null;
  try { out = m ? JSON.parse(m[0]) : null; } catch { out = null; }
  if (!out) throw new Error("Couldn't understand the reader's answer. Try again.");
  const leg = (l: any) => ({ book: scanBook(l?.book), pick: tStr(l?.pick, 80), stake: scanNum(l?.stake), payout: scanNum(l?.payout) });
  const arbs = (Array.isArray(out.arbs) ? out.arbs : []).slice(0, 12).map((a: any) => ({ event: tStr(a?.event, 120), sport: tStr(a?.sport, 40), a: leg(a?.a), b: leg(a?.b), warn: tStr(a?.warn, 200) }));
  const unpaired = (Array.isArray(out.unpaired) ? out.unpaired : []).slice(0, 12).map((u: any) => ({ ...leg(u), event: tStr(u?.event, 120) }));
  console.log(`SCAN ${imgs.length} image(s) -> ${arbs.length} arb(s), ${unpaired.length} unpaired`);
  return { arbs, unpaired, notes: tStr(out.notes, 300) };
}

const LOCK = `<!doctype html><html lang="en"><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"/><title>VeSTAX ARBS</title>
<link rel="icon" href="/logo.png"/><meta name="robots" content="noindex,nofollow"/>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b0d12;color:#e8e8ea;font-family:system-ui,sans-serif}
form{background:#11141b;border:1px solid #23262f;border-radius:16px;padding:28px;width:min(340px,90vw);text-align:center}
img{width:56px;height:56px;border-radius:12px;object-fit:cover}h1{font-size:1.3rem;margin:12px 0 18px}
input{width:100%;box-sizing:border-box;background:#0b0d12;color:#e8e8ea;border:1px solid #23262f;border-radius:10px;padding:12px;font-size:1rem}
button{margin-top:12px;width:100%;padding:12px;border:0;border-radius:999px;background:#2e5cff;color:#fff;font-weight:700;font-size:1rem}</style></head>
<body><form method="GET" action="/"><img src="/logo.png" alt=""/><h1>VeSTAX ARBS</h1>
<input name="key" type="password" placeholder="Passcode" autocomplete="current-password"/><button>Enter</button></form></body></html>`;

const arbBuy = makeArbBuy({ sql, trade, tradeQuote, pmDecimal, wholePair, sizeStakes, depthGuard, ntfy, trackerAdd, legs: arbGoatedLegs, bvdLegs: arbBovadaLegs });
// HIGH VALUE props: Polymarket props priced 10%+ below the sportsbook's fair price (see highvalue.ts). Page: /hv. Buying stays off unless HV_BUY_ON=1.
const hv = makeHighValue({ sql, pm, gt, getGames: () => [...(pmGames ?? []), ...(pmNameGames ?? [])], pmSideNames, matchName: matchNameCached, nameToks, ntfy, pageUrl: PAGE_URL,
  fee: (p: number) => FEE * p * (1 - p), tradeOn: () => TRADE_ON && !!trader, placeBuy, pmSettlementValue });
hv.start();
// ===================================================================================================================================================================
// NBA STATS SCREEN (research only: it flags and logs, it never trades). Reads nba.com's team and player stats, works out how many three-pointers each player should make tonight
// against tonight's opponent, and compares that with Polymarket's price for "<player> N+ three-pointers made". Every flag is saved to nba_opps and settled from Polymarket's own
// result, so the screen can be judged on real outcomes before any money follows it. nba.com's stats service is unofficial and often refuses cloud servers: every request is
// written to nba_probe_log (status code, time), so a refusal shows up there instead of silently doing nothing.
// ===================================================================================================================================================================
const NBA_ON = (Bun.env.NBA_SCREEN ?? "1") === "1";
const NBA_EVERY_MS = 20 * 60_000;
const NBA_LOG_EDGE = Number(Bun.env.NBA_LOG_EDGE ?? 0.03);      // flags at or above this gap (model minus price minus fee) are saved
const NBA_ALERT_EDGE = Number(Bun.env.NBA_ALERT_EDGE ?? 0.10);  // flags at or above this also go to the phone (at most NBA_ALERTS_PER_DAY a day)
const NBA_ALERTS_PER_DAY = Number(Bun.env.NBA_ALERTS_PER_DAY ?? 6);
const NBA_BBO_PER_SCAN = Number(Bun.env.NBA_BBO_PER_SCAN ?? 80);
const NBA_FEE = 0.05;           // Polymarket US sports taker fee: 5% x price x (1 - price)
const LG_3P = 0.365;            // league-average three-point percentage the shooting estimate is pulled toward
const nbaHeaders: Record<string, string> = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
  Accept: "application/json, text/plain, */*", "Accept-Language": "en-US,en;q=0.9", Referer: "https://www.nba.com/", Origin: "https://www.nba.com",
  "x-nba-stats-origin": "stats", "x-nba-stats-token": "true", Connection: "keep-alive",
};
function nbaSeason(d = new Date()): string { const y = d.getUTCMonth() >= 9 ? d.getUTCFullYear() : d.getUTCFullYear() - 1; return `${y}-${String((y + 1) % 100).padStart(2, "0")}`; }
function nbaStatsUrl(endpoint: string, extra: Record<string, string>): string {
  const q: Record<string, string> = { LeagueID: "00", Season: nbaSeason(), SeasonType: "Regular Season", PerMode: "PerGame", PlusMinus: "N", PaceAdjust: "N", Rank: "N", Month: "0", OpponentTeamID: "0", Period: "0", PORound: "0",
    TeamID: "0", TwoWay: "0", LastNGames: "0", DateFrom: "", DateTo: "", Conference: "", Division: "", GameScope: "", GameSegment: "", Location: "", Outcome: "", PlayerExperience: "", PlayerPosition: "",
    SeasonSegment: "", ShotClockRange: "", StarterBench: "", VsConference: "", VsDivision: "", ...extra };
  return `https://stats.nba.com/stats/${endpoint}?` + Object.entries(q).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&");
}
async function nbaLogProbe(endpoint: string, ok: boolean, status: number, ms: number, detail: string) {
  console.log(`NBA-PROBE ${endpoint}: ${ok ? "ok" : "FAILED"} status ${status} in ${ms} ms (${detail})`);
  try { await sql`INSERT INTO nba_probe_log (endpoint, ok, status, ms, detail) VALUES (${endpoint}, ${ok}, ${status}, ${ms}, ${detail.slice(0, 300)})`; } catch (e: any) { console.error("nba_probe_log insert failed", e?.message ?? e); }
}
async function nbaGet(url: string, label: string): Promise<any | null> {
  const t0 = Date.now();
  try {
    const r = await fetch(url, { headers: nbaHeaders, signal: AbortSignal.timeout(20000) });
    const text = await r.text();
    if (!r.ok) { await nbaLogProbe(label, false, r.status, Date.now() - t0, text.slice(0, 160).replace(/\s+/g, " ")); return null; }
    const j = JSON.parse(text);
    await nbaLogProbe(label, true, r.status, Date.now() - t0, `${text.length} bytes`);
    return j;
  } catch (e: any) { await nbaLogProbe(label, false, 0, Date.now() - t0, String(e?.message ?? e)); return null; }
}
// rows of a stats.nba.com result set as objects
function nbaRows(j: any): Record<string, any>[] {
  const rs = j?.resultSets?.[0] ?? j?.resultSet;
  if (!rs?.headers) return [];
  const h: string[] = rs.headers;
  return (rs.rowSet ?? []).map((r: any[]) => Object.fromEntries(h.map((k, i) => [k, r[i]])));
}
// P(X >= k) for a Poisson count with mean lam (the made threes: attempts thinned by the shooting percentage are Poisson too)
function poissonAtLeast(k: number, lam: number): number {
  if (k <= 0) return 1;
  if (!(lam > 0)) return 0;
  let term = Math.exp(-lam), cdf = term;
  for (let i = 1; i < k; i++) { term *= lam / i; cdf += term; }
  return Math.max(0, Math.min(1, 1 - cdf));
}
type NbaShooter = { szA: number; szM: number; szGP: number; l5A: number; l5M: number; l5GP: number; min: number };
// Expected made threes tonight. Attempts: two parts season, one part last five. Shooting: season and (half-weighted) last five pooled and pulled toward the league average with 20 attempts of prior, so a hot week
// counts but does not take over. Opponent: how many threes it allows against the league average, taken at half strength (that number is noisy over 10-20 games).
function nbaModel(p: NbaShooter, oppAllowed: number, lgAllowed: number) {
  const useL5 = p.l5GP >= 3;
  const lamA = useL5 ? (2 * p.szA + p.l5A) / 3 : p.szA;
  const made = p.szM * p.szGP + (useL5 ? 0.5 * p.l5M * p.l5GP : 0);
  const att = p.szA * p.szGP + (useL5 ? 0.5 * p.l5A * p.l5GP : 0);
  const p3 = (made + 20 * LG_3P) / (att + 20);
  const f = lgAllowed > 0 && oppAllowed > 0 ? oppAllowed / lgAllowed : 1;
  const fAdj = 1 + 0.5 * (f - 1);
  return { lamA, p3, f, fAdj, lamM: lamA * p3 * fAdj };
}
// which listed player a market's text is about: the longest name whose words all appear in the text
function nbaMatchPlayer(text: string, roster: { name: string }[]): { name: string } | null {
  const hay = new Set(nameToks(text));
  let best: { name: string } | null = null, bestLen = 0;
  for (const r of roster) {
    const tk = nameToks(r.name);
    if (tk.length >= 2 && tk.every((w) => hay.has(w)) && tk.length > bestLen) { best = r; bestLen = tk.length; }
  }
  return best;
}
const nbaThreesMarket = (text: string) => /three/.test(text) && /pointer/.test(text) && /made/.test(text);
function nbaThr(text: string): number | null { const m = /(?:^|[^0-9.])(\d+)\+/.exec(text); return m ? Number(m[1]) : null; }
// the flag for one player and threshold, or null when it is not worth logging
function nbaFlag(modelP: number, yesPrice: number): { fee: number; edge: number } | null {
  const fee = NBA_FEE * yesPrice * (1 - yesPrice);
  const edge = modelP - (yesPrice + fee);
  return edge >= NBA_LOG_EDGE ? { fee, edge } : null;
}
let nbaStats: { at: number; players: any[]; oppAllowed: Map<number, { v: number; rank: number }>; lgAllowed: number } | null = null;
async function nbaLoadStats(): Promise<typeof nbaStats> {
  if (nbaStats && Date.now() - nbaStats.at < 3 * 3600_000) return nbaStats;
  const [t10, tSeason, p5, pSeason] = [
    await nbaGet(nbaStatsUrl("leaguedashteamstats", { MeasureType: "Opponent", LastNGames: "10" }), "team opponent stats, last 10"),
    await nbaGet(nbaStatsUrl("leaguedashteamstats", { MeasureType: "Opponent" }), "team opponent stats, season"),
    await nbaGet(nbaStatsUrl("leaguedashplayerstats", { MeasureType: "Base", LastNGames: "5" }), "player stats, last 5"),
    await nbaGet(nbaStatsUrl("leaguedashplayerstats", { MeasureType: "Base" }), "player stats, season"),
  ];
  if (!tSeason || !pSeason) return nbaStats;      // keep the previous numbers if the refresh failed
  const rt10 = new Map(nbaRows(t10).map((r) => [Number(r.TEAM_ID), r]));
  const allowed = new Map<number, { v: number; rank: number }>();
  const raw = nbaRows(tSeason).map((r) => {
    const a = rt10.get(Number(r.TEAM_ID));
    return { id: Number(r.TEAM_ID), v: a ? 0.5 * Number(r.OPP_FG3M) + 0.5 * Number(a.OPP_FG3M) : Number(r.OPP_FG3M) };
  }).filter((r) => Number.isFinite(r.v));
  const sorted = [...raw].sort((a, b) => b.v - a.v);
  sorted.forEach((r, i) => allowed.set(r.id, { v: r.v, rank: i + 1 }));
  const lg = raw.length ? raw.reduce((s, r) => s + r.v, 0) / raw.length : 0;
  const l5 = new Map(nbaRows(p5).map((r) => [Number(r.PLAYER_ID), r]));
  const players = nbaRows(pSeason).map((r) => {
    const a = l5.get(Number(r.PLAYER_ID));
    return { id: Number(r.PLAYER_ID), name: String(r.PLAYER_NAME), teamId: Number(r.TEAM_ID), team: String(r.TEAM_ABBREVIATION ?? ""),
             shooter: { szA: Number(r.FG3A), szM: Number(r.FG3M), szGP: Number(r.GP), l5A: Number(a?.FG3A ?? 0), l5M: Number(a?.FG3M ?? 0), l5GP: Number(a?.GP ?? 0), min: Number(r.MIN) } as NbaShooter };
  }).filter((p) => p.shooter.szGP >= 5 && p.shooter.szA >= 2.5 && p.shooter.min >= 18);
  nbaStats = { at: Date.now(), players, oppAllowed: allowed, lgAllowed: lg };
  console.log(`NBA-STATS loaded: ${players.length} shooters, ${allowed.size} teams, league average ${lg.toFixed(1)} threes allowed a game`);
  return nbaStats;
}
const nbaAlerted = new Map<string, number>();
const nbaLoggedAt = new Map<string, number>();
let nbaAlertDay = "", nbaAlertCount = 0;
async function nbaScan() {
  try {
    const sb = await nbaGet("https://cdn.nba.com/static/json/liveData/scoreboard/todaysScoreboard_00.json", "scoreboard");
    const games: any[] = sb?.scoreboard?.games ?? [];
    if (!games.length) return;
    const st = await nbaLoadStats();
    if (!st) return;
    let bboLeft = NBA_BBO_PER_SCAN, flagged = 0, looked = 0;
    for (const gm of games) {
      const tip = Date.parse(gm.gameTimeUTC);
      if (gm.gameStatus !== 1 || !Number.isFinite(tip) || tip - Date.now() > 9 * 3600_000 || tip < Date.now()) continue;   // not started, tipping off within 9 hours
      const home = gm.homeTeam, away = gm.awayTeam;
      const names = (t: any) => [String(t.teamName ?? "").toLowerCase(), String(t.teamCity ?? "").toLowerCase()].filter(Boolean);
      const sideHas = (pmName: string, t: any) => names(t).some((n) => String(pmName).toLowerCase().includes(n));
      let pmGame: any = null;
      for (const arr of [pmGames, pmNameGames]) for (const g of arr ?? []) {
        const slug = String(g?.wm?.slug ?? ""), n = pmSideNames(g);
        if (!n || !/(^|-)nba-/.test(slug)) continue;
        if ((sideHas(n[0], home) && sideHas(n[1], away)) || (sideHas(n[0], away) && sideHas(n[1], home))) pmGame = g;
      }
      if (!pmGame) continue;
      const gameSlug = String(pmGame.wm.slug).replace(/^aec-/, "");
      const r: any = await (pm as any).events.retrieveBySlug(gameSlug);
      const markets: any[] = (r?.event ?? r)?.markets ?? [];
      const roster = st.players.filter((p) => p.teamId === Number(home.teamId) || p.teamId === Number(away.teamId));
      const cand: any[] = [];
      for (const m of markets) {
        const text = (String(m.question ?? "") + " " + String(m.description ?? "") + " " + String(m.slug ?? "")).toLowerCase();
        if (!nbaThreesMarket(text)) continue;
        const thr = nbaThr(text);
        const pl = nbaMatchPlayer(text, roster) as any;
        if (!thr || !pl) continue;
        const opp = pl.teamId === Number(home.teamId) ? away : home;
        const oa = st.oppAllowed.get(Number(opp.teamId));
        const mod = nbaModel(pl.shooter, oa?.v ?? st.lgAllowed, st.lgAllowed);
        const p = poissonAtLeast(thr, mod.lamM);
        if (p < 0.15 || p > 0.985) continue;
        cand.push({ m, thr, pl, opp, oa, mod, p });
      }
      cand.sort((a, b) => b.p - a.p);
      for (const c of cand) {
        looked++;
        if (bboLeft <= 0) break;
        bboLeft--;
        let bb: any;
        try { bb = await (pm as any).markets.bbo(String(c.m.slug)); } catch { continue; }
        const d = bb?.marketData;
        const ask = Number(d?.bestAsk?.value), bid = Number(d?.bestBid?.value);
        if (!(ask > 0 && ask < 1 && bid > 0 && bid <= ask)) continue;
        const sides: any[] = c.m.marketSides ?? [];
        const yes = sides.find((x: any) => /^yes$/i.test(String(x?.description ?? "")));
        const yesIsLong = yes ? yes.long !== false : true;
        const yesPrice = yesIsLong ? ask : 1 - bid;
        const depth = (yesIsLong ? Number(d?.askShares ?? 0) : Number(d?.bidShares ?? 0)) * yesPrice;
        const fl = nbaFlag(c.p, yesPrice);
        if (!fl) continue;
        const key = `${c.m.slug}`;
        if (Date.now() - (nbaLoggedAt.get(key) ?? 0) < 30 * 60_000) continue;
        nbaLoggedAt.set(key, Date.now());
        flagged++;
        const inputs = { lamM: +c.mod.lamM.toFixed(3), p3: +c.mod.p3.toFixed(3), lamA: +c.mod.lamA.toFixed(2), oppF: +c.mod.f.toFixed(3), oppAllowed: c.oa ? +c.oa.v.toFixed(2) : null, oppRank: c.oa?.rank ?? null,
          lgAllowed: +st.lgAllowed.toFixed(2), last5: { a: c.pl.shooter.l5A, m: c.pl.shooter.l5M, gp: c.pl.shooter.l5GP }, season: { a: c.pl.shooter.szA, m: c.pl.shooter.szM, gp: c.pl.shooter.szGP }, min: c.pl.shooter.min };
        const teamTri = c.pl.team, oppName = String(c.opp.teamName);
        await sql`INSERT INTO nba_opps (game_slug, pm_slug, yes_is_long, tip_ts, away, home, team, opp, player, stat, thr, model_p, yes_price, fee, edge, depth_usd, inputs)
                  VALUES (${gameSlug}, ${String(c.m.slug)}, ${yesIsLong}, ${new Date(Date.parse(gm.gameTimeUTC)).toISOString()}, ${String(away.teamName)}, ${String(home.teamName)}, ${teamTri}, ${oppName}, ${c.pl.name}, '3PM', ${c.thr},
                          ${c.p}, ${yesPrice}, ${fl.fee}, ${fl.edge}, ${depth}, ${JSON.stringify(inputs)}::jsonb)`;
        const day = new Date().toISOString().slice(0, 10);
        if (nbaAlertDay !== day) { nbaAlertDay = day; nbaAlertCount = 0; }
        if (fl.edge >= NBA_ALERT_EDGE && nbaAlertCount < NBA_ALERTS_PER_DAY && !nbaAlerted.has(key)) {
          nbaAlerted.set(key, Date.now()); nbaAlertCount++;
          const rankTxt = c.oa ? `${oppName} allow ${c.oa.v.toFixed(1)} threes a game (rank ${c.oa.rank} of 30, most allowed = 1)` : `${oppName}`;
          void ntfy(`NBA 3PT: ${c.pl.name} ${c.thr}+ threes`,
            `${c.pl.name} (${teamTri}) vs ${oppName}: model ${(c.p * 100).toFixed(0)}% vs Polymarket ${(yesPrice * 100).toFixed(0)}c, gap ${(fl.edge * 100).toFixed(0)} points. Last 5: ${c.pl.shooter.l5M.toFixed(1)} made on ${c.pl.shooter.l5A.toFixed(1)} tries. ${rankTxt}. $${depth.toFixed(0)} available. Research flag, not a bet.`, "default", null);
        }
      }
    }
    if (flagged || looked) console.log(`NBA-SCAN: looked at ${looked} three-pointer props, flagged ${flagged}`);
  } catch (e: any) { console.error("nbaScan failed", e?.message ?? e); }
}
async function settleNbaOpps() {
  try {
    const rows: any[] = await sql`SELECT DISTINCT pm_slug, yes_is_long FROM nba_opps WHERE settled_at IS NULL AND ts < now() - interval '4 hours' AND ts > now() - interval '5 days' LIMIT 40`;
    for (const r of rows) {
      const v = await pmSettlementValue(String(r.pm_slug));
      if (v === 0 || v === 1) await sql`UPDATE nba_opps SET won = ${r.yes_is_long ? v === 1 : v === 0}, settled_at = now() WHERE pm_slug = ${r.pm_slug} AND settled_at IS NULL`;
    }
  } catch (e: any) { console.error("nba_opps settle failed", e?.message ?? e); }
}
if (NBA_ON) {
  setTimeout(() => void nbaScan(), 90_000);
  setInterval(() => void nbaScan(), NBA_EVERY_MS);
  setInterval(() => void settleNbaOpps(), 600_000);
}

Bun.serve({
  port: Number(Bun.env.PORT ?? 3000),
  async fetch(req) {
    const url = new URL(req.url);
    const isPost = req.method === "POST";
    if (req.method !== "GET" && req.method !== "HEAD" && !isPost) return new Response("Method not allowed", { status: 405 });
    if (isPost && !url.pathname.startsWith("/api/tracker") && url.pathname !== "/api/trade" && url.pathname !== "/api/scan" && url.pathname !== "/api/b105" && url.pathname !== "/api/dexsport-debug" && url.pathname !== "/api/breaker/reset" && url.pathname !== "/api/score-log" && url.pathname !== "/api/hv/buy") return new Response("Method not allowed", { status: 405 });
    const sec = { "x-content-type-options": "nosniff", "x-frame-options": "DENY", "referrer-policy": "no-referrer", "x-robots-tag": "noindex, nofollow" };
    if (isPost && url.pathname === "/api/b105") {
      if (!B105_TOKEN || req.headers.get("x-b105-token") !== B105_TOKEN) return Response.json({ error: "locked" }, { status: 401, headers: sec });
      try { return Response.json(b105Store(await req.json()), { headers: { "cache-control": "no-store", ...sec } }); }
      catch { return Response.json({ error: "bad request" }, { status: 400, headers: sec }); }
    }
    if (isPost && url.pathname === "/api/score-log") {
      const bk = Bun.env.BETTOR_KEY ?? "";
      if (!bk || req.headers.get("x-bettor-key") !== bk) return Response.json({ error: "locked" }, { status: 401, headers: sec });
      try { return Response.json(await scoreLogStore(await req.json()), { headers: { "cache-control": "no-store", ...sec } }); }
      catch (e: any) { return Response.json({ error: String(e?.message ?? "bad request").slice(0, 200) }, { status: 400, headers: sec }); }
    }
    if (isPost && url.pathname === "/api/dexsport-debug") {
      if (!DEXSPORT_DEBUG_TOKEN || req.headers.get("x-dexsport-token") !== DEXSPORT_DEBUG_TOKEN) return Response.json({ error: "locked" }, { status: 401, headers: sec });
      try { return Response.json(await dexsportDebugStore(await req.json()), { headers: { "cache-control": "no-store", ...sec } }); }
      catch (e: any) { return Response.json({ error: String(e?.message ?? "bad request").slice(0, 200) }, { status: 400, headers: sec }); }
    }
    if (url.pathname === "/logo.png" || url.pathname === "/favicon.ico") {
      const img = await logo();
      return img ? new Response(img, { headers: { "content-type": "image/png", "cache-control": "public, max-age=86400", ...sec } })
                 : new Response("", { status: 404, headers: sec });
    }
    const k = url.searchParams.get("key");
    if (url.pathname === "/" && KEY && k === KEY) {
      const dest = url.searchParams.has("demo") ? "/?demo=1" : "/";
      return new Response(null, { status: 303, headers: { location: dest, "set-cookie": "vxk=" + encodeURIComponent(KEY) + "; Path=/; Max-Age=31536000; HttpOnly; Secure; SameSite=Lax", ...sec } });
    }
    if (!authed(req)) {
      if (url.pathname.startsWith("/api/")) return Response.json({ error: "locked" }, { status: 401, headers: sec });
      return new Response(LOCK, { headers: { "content-type": "text/html; charset=utf-8", ...sec } });
    }
    if (isPost) {
      if (!(req.headers.get("content-type") ?? "").includes("application/json")) return Response.json({ error: "JSON only" }, { status: 415, headers: sec });
      try {
        const body = await req.json();
        let out: any;
        if (url.pathname === "/api/breaker/reset") { breakerTripped = false; breakerCheckedAt = 0; out = { ok: true, breakerTripped }; }
        else if (url.pathname === "/api/tracker") out = await trackerAdd(body);
        else if (url.pathname === "/api/tracker/settle") out = await trackerSettle(body);
        else if (url.pathname === "/api/tracker/delete") out = await trackerDelete(body);
        else if (url.pathname === "/api/trade") out = await trade(body);
        else if (url.pathname === "/api/tracker/arb-buy") out = await arbBuy(body);
        else if (url.pathname === "/api/tracker/auto") out = await (arbBuy as any).autoSet(body);
        else if (url.pathname === "/api/scan") out = await scanShots(body);
        else if (url.pathname === "/api/hv/buy") out = await hv.buy(body);
        else return Response.json({ error: "not found" }, { status: 404, headers: sec });
        return Response.json(out, { headers: { "cache-control": "no-store", ...sec } });
      } catch (e: any) {
        return Response.json({ error: String(e?.message ?? "bad request").slice(0, 240) }, { status: 400, headers: sec });
      }
    }
    if (url.pathname === "/api/arbs") {
      try { return Response.json(await arbs(), { headers: { "cache-control": "no-store", ...sec } }); }
      catch { return Response.json({ error: "unavailable" }, { status: 500, headers: sec }); }
    }
    if (url.pathname === "/api/tracker") {
      try { return Response.json({ rows: await trackerRows() }, { headers: { "cache-control": "no-store", ...sec } }); }
      catch (e: any) { console.error("tracker load failed:", e?.message ?? e); return Response.json({ error: "unavailable" }, { status: 500, headers: sec }); }
    }
    if (url.pathname === "/api/pnl") {
      try { return Response.json(await pnlData(), { headers: { "cache-control": "no-store", ...sec } }); }
      catch (e: any) { console.error("pnl failed:", e?.message ?? e); return Response.json({ rows: [], open: { n: 0, staked: 0, locked: 0 }, today: "" }, { headers: { "cache-control": "no-store", ...sec } }); }
    }
    if (url.pathname === "/api/test-alert") {
      const ok = await ntfy("VeSTAX ARBS test alert", "Test alert: if you can read this, phone alerts are working.", "default", PAGE_URL, `view, Arbs page, ${PAGE_URL}`);
      return Response.json({ sent: ok, topicSet: !!NTFY_TOPIC }, { headers: { "cache-control": "no-store", ...sec } });
    }
    if (url.pathname === "/auto") return new Response((arbBuy as any).autoPage, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...sec } });
    if (url.pathname === "/api/auto") return Response.json(await (arbBuy as any).autoStatus(), { headers: { "cache-control": "no-store", ...sec } });
    if (url.pathname === "/hv") return new Response(hv.page, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...sec } });
    if (url.pathname === "/api/hv") return Response.json(hv.list(), { headers: { "cache-control": "no-store", ...sec } });
    if (url.pathname !== "/") return new Response("Not found", { status: 404, headers: sec });
    const html = await getPage();
    if (!html) return new Response("The page is not available right now. Refresh in a moment.", { status: 503, headers: { "content-type": "text/plain; charset=utf-8", ...sec } });
    return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...sec } });
  },
});
