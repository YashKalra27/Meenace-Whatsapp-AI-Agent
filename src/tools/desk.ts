import { AgentTool } from './types.js';
import { kalvionRequest } from './kalvion.js';
import { preparePending, CONFIRM_TTL_MS } from '../actions/pending.js';
import { fetchDigest, formatDigest } from '../ipoDigest.js';
import { memoryStore } from '../memory/store.js';
import { conversationStore } from '../conversation/store.js';
import { deliver } from '../delivery.js';

// Kalvion's IPO desk, portfolio, strategies, banks and health, summarised for WhatsApp (Kalvion's raw replies
// are tens of kilobytes). Every IPO answer carries how fresh the data is, because it only moves while the
// signed-in IPO Premium browser is feeding Kalvion.

const IST = 'Asia/Kolkata';
// One plain sentence per strategy, so no model has to work out from the raw cycles when the next entry is (a
// waiting cycle carries only its entry day; its time is the strategy's usual one, which the following cycle shows).
const DAY = (d: string) => new Date(`${d}T12:00:00+05:30`).toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'Asia/Kolkata' });
export function nextStep(s: any): string {
  const c = s.current, n = s.next;
  const time = (t?: string) => (t || '').slice(11, 16);
  if (c?.status === 'waiting') {
    const at = c.entry_t ? time(c.entry_t) : time(n?.entry_t);
    return `Waiting: enters on ${DAY(c.entry_day)}${at ? ` at ${at}` : ''} (IST) for the ${c.expiry} expiry.`;
  }
  if (c?.status === 'open') return `In a trade since ${c.entry_t} for the ${c.expiry} expiry; it exits on its target or rules.`;
  const after = n?.entry_t ? ` Next entry: ${DAY(n.entry_t.slice(0, 10))} at ${time(n.entry_t)} (IST) for the ${n.expiry} expiry.` : '';
  return c ? `This week's cycle (${c.expiry} expiry) is ${c.status}.${after}` : `No cycle this week.${after}`;
}

export function istStamp(epochSeconds: number | null | undefined): string | null {
  if (!epochSeconds) return null;
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: IST, weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).format(new Date(epochSeconds * 1000)) + ' IST';
}
const minutesAgo = (epochSeconds: number | null | undefined, now = Date.now()) =>
  epochSeconds ? Math.max(0, Math.round((now / 1000 - epochSeconds) / 60)) : null;
const round = (n: unknown, d = 2) => (typeof n === 'number' && isFinite(n) ? Math.round(n * 10 ** d) / 10 ** d : null);

/** This cycle's closed legs, first closed first: "Sold 26100 CE: 144 → 69, P&L +4875 (30 Nov 11:30 → 2 Dec 09:30)". */
export function closedLegs(p: any): string[] | undefined {
  const at = (t: string) => `${Number(t.slice(8, 10))} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(t.slice(5, 7)) - 1]} ${t.slice(11, 16)}`;
  const legs = (p?.legs || []).filter((l: any) => l.t_out).sort((a: any, b: any) => a.t_out.localeCompare(b.t_out) || a.id - b.id);
  if (!legs.length) return undefined;
  return legs.map((l: any) => `${l.side < 0 ? 'Sold' : 'Bought'} ${l.k} ${l.typ}${l.tag === 'cover' ? ' (cover)' : ''}: ${round(l.entry)} → ${round(l.exit)}, P&L ${l.pnl > 0 ? '+' : ''}${round(l.pnl)} (${at(l.t_in)} → ${at(l.t_out)})`);
}

/** Financer's status in the words the model should use. */
export function financerView(d: any) {
  const n = d.next_session;
  return {
    paper: true, as_of: d.t, margin_blocked: d.margin, by_strategy: d.by, pool_covers: d.usable, spare: d.spare, cover: d.cover === null ? 'no margin blocked' : `${d.cover}x`,
    add_now_to_stop_a_margin_call: d.add_minimum || 0, add_for_15_percent_cushion: d.add_for_cushion || 0,
    holds: { cash: d.cash, liquid_etf: d.liquid, niftybees: d.bees, shares_result_hunter_bought: d.bought_shares || undefined, family_shares_after_haircut: d.shares_after_haircut },
    chase_x_open_trades_pnl: d.day_trades || undefined, money_put_in: d.funds, worth_now: d.total, gain: d.gain, today: d.day,
    niftybees_accumulator: d.accumulator ? {
      rule: 'buys near the close when Nifty is more than 2 SD under its 21-day average, sells a lot only at a profit (4% up, then 1.8% off its best), never under cost',
      lots_held: d.accumulator.lots?.length ? d.accumulator.lots.map((l: any) => `${l.units} bought ${l.bought} at ${l.cost}, now ${l.now}: ${l.gain > 0 ? '+' : ''}${l.gain} (${l.gain_pct}%)${l.sells_under ? `, sells under ${l.sells_under}` : ''}`) : 'none yet',
      profit_booked: d.accumulator.booked, lots_sold: d.accumulator.sales, sold_at_a_loss: d.accumulator.sales_at_a_loss, last_sales: d.accumulator.last_sales?.length ? d.accumulator.last_sales : undefined,
      buys_when_nifty_closes_below: d.accumulator.buys_below_nifty, why_not_today: d.accumulator.why_not ?? undefined
    } : undefined,
    next_session: n ? { day: n.day, entering: n.bots, margin_then: n.margin, cover_then: n.cover, add_before_then: n.add, if_these_trade_too: n.may?.bots?.length ? { bots: n.may.bots, cash_if_result_hunter_buys_a_stock: n.may.buys || undefined, margin: n.may.margin, cover: n.may.cover, add_to_be_safe: n.may.add } : undefined } : undefined
  };
}

const inr = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`;

/** Beastorm (Index and Equity), Gamma, Chase-X and Result-Hunter: bots that keep a trade book. Their trades in words, and for a quiet day the reasons. */
export function tradeBot(b: any) {
  const at = (t: string | null, day: string) => (t ? (t.slice(0, 10) === day ? t.slice(11, 16) : t) : '');
  const trade = (t: any) => {
    const qty = `${t.side === 'sell' ? 'Sold' : 'Bought'} ${t.qty} ${t.symbol}${t.strategy ? ` (${t.strategy})` : ''}`;
    return t.status === 'open'
      ? `OPEN since ${t.entry_t}: ${qty} @ ${t.entry}, now ${t.mark ?? 'unpriced'}, P&L ${t.open_pnl ?? 'unknown'} before charges${t.stop_level != null ? `, stop if ${String(t.symbol).split(' ')[0]} reaches ${t.stop_level}` : t.stop != null ? `, stop ${t.stop}` : ''}${t.target ? `, target ${t.target}` : ''}${t.nifty_target ? `, waiting for ${String(t.symbol).startsWith('NIFTY ') ? 'Nifty' : 'the share price to reach'} ${t.nifty_target}, out by ${t.last_exit} at the latest` : ''}${t.nifty_stop ? `, bought back if a half-hour candle closes with Nifty under ${t.nifty_stop}, out by ${t.last_exit} at the latest` : ''}`
      : `${t.day}: ${qty} @ ${t.entry} (${at(t.entry_t, t.day)}) → ${t.exit} (${at(t.exit_t, t.day)}), ${t.why}, net ${t.net > 0 ? '+' : ''}${t.net}`;
  };
  const checked = b.name === 'Chase-X' ? (b.days || []).slice(0, 7).map((d: any) =>
    `${d.day}: ${d.stocks} stocks; market gap ${d.market_gap}% (needs 1%); ` +
    `${d.gapped_down ? `gapped down: ${d.breakdown_note || d.gapped_down}` : 'no stock gapped down 4%'}; ` +
    `${d.drops_turned_down?.length ? `sudden falls turned down: ${d.drops_turned_down.map((c: any) => `${c.sym} ${c.drop_pct}% at ${String(c.at).slice(0, 5)} (${c.verdict})`).join(', ')}` : `biggest sudden fall ${d.biggest_drop ?? 'none'} (needs 4.5% after 10:00 on 3x-25x volume)`}; trades ${d.trades}`)
    : b.name === 'Beastorm (Equity)' ? (b.days || []).slice(0, 7).map((d: any) => `${d.day}, at 15:25: ${d.stocks.map((s: any) => `${s.stock}: ${s.verdict}`).join('; ')}`)
    : b.name === 'Beastorm (Index)' ? (b.days || []).slice(0, 7).map((d: any) => `${d.day}: ${d.candles.map((c: any) => `${c.from === c.to ? c.from : `${c.from} to ${c.to}`} candle: ${c.verdict}`).join('; ')}`)
    : b.name === 'Result-Hunter' ? (b.days || []).slice(0, 7).map((d: any) => `${d.day}: ${d.results ?? 0} stocks with results in the news, ${d.gapped ?? 0} gapped up 7%, bought ${d.bought || 'none'}`) : undefined;
  return {
    strategy: b.name, how_it_trades: b.about, bot_last_wrote: b.last_check,
    today: b.today, this_month: b.month, open_now: b.open,
    trades: b.trades.length ? b.trades.slice(0, 15).map(trade) : 'No trade this month.',
    what_it_checked: checked?.length ? checked : undefined
  };
}

/** ₹ crore of an IPO category: what was offered and what was bid for, at the top of the price band. */
export function categoryCrores(rows: any, price: number | null | undefined) {
  if (!Array.isArray(rows)) return rows;
  const cr = (shares: any) => (price && Number(shares) ? Math.round((Number(shares) * price) / 1e5) / 100 : undefined);
  return rows.map((c: any) => ({ ...c, offered_crore: cr(c.offered), bid_for_crore: cr(c.applied) }));
}

// After a confirmed bid the result is sent by itself (21 Dec 2026: "ask me for your bids in a minute").
export const bidWatch = { everyMs: 10_000, forMs: 5 * 60_000 };
const BID_DONE = new Set(['placed', 'failed']);
export function bidResult(ipo: string, jobs: any[]): string {
  const line = (j: any) => j.state === 'placed' ? `✅ ${j.account_name}: placed` : j.state === 'failed' ? `❌ ${j.account_name}: ${j.message || 'failed'}` : `⏳ ${j.account_name}: no answer from IPO Premium yet`;
  const placed = jobs.filter(j => j.state === 'placed').length;
  return `📝 *${ipo}*: ${placed} of ${jobs.length} bid${jobs.length === 1 ? '' : 's'} placed\n${jobs.map(line).join('\n')}${placed ? '\n\nApprove the UPI mandates to complete them.' : ''}`;
}
async function watchBids(phone: string, ipo: string, ids: Set<number>, until: number) {
  let last: any[] = [];
  while (Date.now() < until) {
    await new Promise(r => { setTimeout(r, bidWatch.everyMs).unref?.(); });
    const r = await kalvionRequest('GET', '/api/ipo/apply');
    if (!r.ok) continue;
    last = (r.data.jobs || []).filter((j: any) => ids.has(j.id));
    if (last.length === ids.size && last.every(j => BID_DONE.has(j.state))) break;
  }
  const text = last.length ? bidResult(ipo, last) : `⏳ *${ipo}*: IPO Premium hasn't answered yet. Ask me for your bids in a few minutes.`;
  conversationStore.append(phone, 'assistant', text);
  await deliver(phone, text);
}

const GMP_STATE: Record<string, string> = {
  saved: 'saved', same: 'saved (unchanged)', held: 'held: he must say if it is right', refused: 'not saved', unknown: 'not saved: no such IPO waiting to list on the desk',
  other: 'application rates saved (Mini, BHNI, subject to); no GMP in it', rejected: 'thrown away', replaced: 'confirmed by a later message'
};
const RATE: Record<string, string> = { subject: 'Subject to allotment (S2)', bhni: 'BHNI application', shni: 'SHNI application', retail: 'Retail (mini) application' };
const WHO: Record<string, string> = { bhni: 'BHNI', shni: 'SHNI', retail: 'retail', any: 'any application' };
const rupee = (v: number) => `₹${v.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
/** One application rate in words: "Subject to allotment (S2), BHNI, first-day bidding: ₹10 a share". */
export const rateText = (x: any) => [RATE[x.kind] || x.kind, x.who && WHO[x.who], x.day && `${x.day}-day bidding`].filter(Boolean).join(', ')
  + `: ${x.low === x.high ? rupee(x.low) : `${rupee(x.low)} to ${rupee(x.high)}`}${x.unit === 'share' ? ' a share' : x.unit === 'lot' ? ' a lot' : ''}`;
const gmpRead = (g: any) => ({ id: g.state === 'held' ? g.id : undefined, ipo: g.name, gmp: g.gmp, range: g.low !== g.high && g.low !== null ? `${g.low} to ${g.high}` : undefined, side: g.side ? `${g.side} only` : undefined, other_rates: g.rates?.length ? g.rates.map((x: any) => rateText(x)) : undefined, result: GMP_STATE[g.state] || g.state, why: g.note || undefined });

export function freshness(status: any, now = Date.now()) {
  const page = status?.last_capture?.at ?? null;
  const sync = status?.last_sync ?? null;
  const pageAgo = minutesAgo(page, now);
  const stale = pageAgo === null || pageAgo > 60;
  return {
    last_page_from_ipo_premium: istStamp(page),
    minutes_ago: pageAgo,
    last_full_sync: istStamp(sync),
    full_sync_minutes_ago: minutesAgo(sync, now),
    stale,
    note: stale
      ? 'IPO data may be stale: no page from IPO Premium in the last hour. Say so, with the time above. kalvion_ipo_sync_now asks for a fresh sync.'
      : 'Fresh. Quote figures as of the time above; GMP and application rates come from WhatsApp groups: with each one, give its group (gmp_from, from) and when it was last received.'
  };
}

const norm = (s: string) => s.toLowerCase().replace(/\b(ltd|limited|india|the|mainboard|sme)\b/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim();

export function findIpo(query: unknown, rows: any[]): { row?: any; candidates?: string[] } {
  const q = String(query ?? '').trim();
  if (/^\d+$/.test(q)) {
    const row = rows.find(r => String(r.id ?? r.ipo_id) === q);
    if (row) return { row };
  }
  const n = norm(q);
  if (!n) return { candidates: [] };
  const hits = rows.filter(r => norm(r.name).includes(n) || n.split(' ').every(w => norm(r.name).includes(w)));
  // an IPO still in play beats one that listed long ago with a similar name
  const rank = (r: any) => ({ open: 0, closed: 1, upcoming: 2, listed: 3 } as Record<string, number>)[r.status] ?? 4;
  hits.sort((a, b) => rank(a) - rank(b));
  if (hits.length === 1 || (hits.length > 1 && rank(hits[0]) < rank(hits[1]))) return { row: hits[0] };
  return { candidates: hits.slice(0, 6).map(r => `${r.name} (id ${r.id ?? r.ipo_id}, ${r.status})`) };
}

const band = (r: any) => (r.price_low && r.price_high && r.price_low !== r.price_high ? `₹${r.price_low}-${r.price_high}` : r.price_high ? `₹${r.price_high}` : null);

export function briefIpo(r: any) {
  const perLot = typeof r.gmp === 'number' && r.lot_size ? Math.round(r.gmp * r.lot_size) : null;
  return {
    id: r.id,
    name: r.name,
    board: r.board,
    status: r.status,
    open: r.open,
    close: r.close,
    price_band: band(r),
    lot_size: r.lot_size,
    issue_size: r.issue_size,
    gmp: r.gmp,
    gmp_pct: r.gmp_pct,
    gmp_as_of_day: r.gmp_at,
    gmp_is: r.gmp_side === 'seller' ? `SELLER ONLY, nobody is buying: write it as "🔴 ${rupee(r.gmp)} [SELLER]"` : r.gmp_source === 'whatsapp' ? "the buyer's price, which is what he can sell at" : undefined,
    gmp_seller_side: r.gmp_side !== 'seller' && r.gmp_seller ? `${rupee(r.gmp_seller.value)}, ${r.gmp_seller.grp || 'group not named'}, last received ${istStamp(r.gmp_seller.at)}` : undefined,
    gmp_last_received: r.gmp_seen ? istStamp(r.gmp_seen) : undefined,
    gmp_from: r.gmp_source === 'whatsapp' ? `WhatsApp group: ${r.gmp_group || 'name not given'}` : r.gmp_source === 'list' ? 'IPO Premium, latest reading' : r.gmp_source ? 'IPO Premium, earlier reading' : undefined,
    application_rates: r.rates?.length ? r.rates.map((x: any) => ({ rate: rateText(x), from: `WhatsApp group: ${x.grp || 'name not given'}`, last_received: istStamp(x.at) })) : undefined,
    expected_profit_per_lot: perLot === null ? null : r.gmp_side === 'seller' ? `🔴 ${rupee(perLot)} [SELLER], at the seller's price: no buyer yet` : perLot,
    subscription_times: r.subscription,
    retail_subscription_times: r.sub_individual,
    allotment_day: r.allotment_day,
    listing_day: r.listing
  };
}

export function briefListed(r: any) {
  const q = r.quote || {};
  return {
    id: r.id,
    name: r.name,
    listed_on: r.listing,
    issue_price: r.price_high,
    last_gmp: r.last_gmp ?? r.gmp,
    listing_price: r.listing_price,
    listing_gain_pct: r.listing_gain_pct,
    listing_gain_per_lot: r.listing_price && r.price_high && r.lot_size ? Math.round((r.listing_price - r.price_high) * r.lot_size) : null,
    symbol: q.symbol,
    now: q.ltp,
    now_vs_issue_pct: q.vs_issue_pct,
    now_vs_listing_pct: q.vs_listing_pct
  };
}

async function ipoListAndStatus() {
  const [list, status] = await Promise.all([kalvionRequest('GET', '/api/ipo/list', { timeoutMs: 60000 }), kalvionRequest('GET', '/api/ipo/status')]);
  if (!list.ok) return { error: list.error, detail: list.detail };
  return { rows: list.data.ipos as any[], status: status.ok ? status.data : null };
}

const fail = (r: { ok: false; error: string; detail?: string }) => ({ error: r.error, detail: r.detail });
const noParams = { type: 'object', properties: {} };
const ipoParam = { ipo: { type: 'string', description: 'IPO name (or part of it) or its Kalvion id.' } };

export const deskTools: AgentTool[] = [
  // ------------------------------------------------------------------ IPO desk
  {
    declaration: {
      name: 'kalvion_ipo_overview',
      description:
        'The IPO desk at a glance: IPOs open now, closed and awaiting listing, and upcoming, each with price band, lot, GMP, expected profit per lot and subscription; plus the five most recent listings, and how fresh the data is. Use for any "IPOs / GMP / what to apply" question.',
      parametersJsonSchema: noParams
    },
    run: async () => {
      const got = await ipoListAndStatus();
      if ('error' in got) return got;
      const by = (s: string) => got.rows.filter(r => r.status === s).map(briefIpo);
      const listed = got.rows.filter(r => r.status === 'listed').sort((a, b) => String(b.listing).localeCompare(String(a.listing)));
      return {
        data_freshness: freshness(got.status),
        open_now: by('open'),
        closed_awaiting_listing: by('closed'),
        upcoming: by('upcoming'),
        recently_listed: listed.slice(0, 5).map(briefListed)
      };
    }
  },
  {
    declaration: {
      name: 'kalvion_ipo_detail',
      description: 'Everything about one IPO: dates, price, lot, GMP history, subscription by category and its history, listing.',
      parametersJsonSchema: { type: 'object', properties: ipoParam, required: ['ipo'] }
    },
    run: async args => {
      const got = await ipoListAndStatus();
      if ('error' in got) return got;
      const { row, candidates } = findIpo(args.ipo, got.rows);
      if (!row) return { error: 'Which IPO?', candidates };
      const d = await kalvionRequest('GET', `/api/ipo/ipos/${row.id}`);
      if (!d.ok) return fail(d);
      const det = d.data.detail || {};
      return {
        data_freshness: freshness(got.status),
        ipo: row.status === 'listed' ? { ...briefIpo(row), ...briefListed(row) } : briefIpo(row),
        lead_managers: row.lead_managers,
        subscription_by_category: categoryCrores(det.subscription, row.price_high),
        crore_note: 'offered_crore and bid_for_crore are ₹ crore at the top of the price band: use them for "how many crores did QIBs apply for".',
        gmp_history: (d.data.gmp_history || []).slice(-15),
        subscription_history: (d.data.sub_history || []).slice(-8).map((s: any) => ({ at: istStamp(s.at), times: s.times })),
        about: typeof det.about === 'string' ? det.about.slice(0, 1500) : undefined,
        url: row.url
      };
    }
  },
  {
    declaration: {
      name: 'kalvion_ipo_listed',
      description: 'Recently listed IPOs: issue price, last GMP before listing, listing price and gain, and where the stock trades now.',
      parametersJsonSchema: { type: 'object', properties: { limit: { type: 'number', description: '1-40, default 12.' } } }
    },
    run: async args => {
      const got = await ipoListAndStatus();
      if ('error' in got) return got;
      const limit = Math.min(Math.max(Number(args.limit) || 12, 1), 40);
      const listed = got.rows.filter(r => r.status === 'listed').sort((a, b) => String(b.listing).localeCompare(String(a.listing)));
      return { listed: listed.slice(0, limit).map(briefListed), prices_note: '"now" is the last traded price from Upstox.' };
    }
  },
  {
    declaration: {
      name: 'kalvion_ipo_my_bids',
      description: "The owner's IPO bids placed through IPO Premium, per IPO and per family account: status, quantity, price, allotment and gain.",
      parametersJsonSchema: noParams
    },
    run: async () => {
      const r = await kalvionRequest('GET', '/api/ipo/bids');
      if (!r.ok) return fail(r);
      return {
        ipos: r.data.map((g: any) => ({
          ipo: g.name,
          listing: g.listing,
          listing_price: g.listing_price,
          summary: g.summary,
          bids: g.bids.map((b: any) => ({ account: b.name, status: b.status, reason: b.reason || undefined, category: b.category, qty: b.qty, price: b.price, amount: b.total, allotted: b.allotted, gain: b.gain, placed_at: b.placed_at }))
        }))
      };
    }
  },
  {
    declaration: {
      name: 'kalvion_ipo_allotments',
      description: 'Allotment results per IPO and family account (allotted or not), from IPO Premium\'s checker.',
      parametersJsonSchema: noParams
    },
    run: async () => {
      const r = await kalvionRequest('GET', '/api/ipo/allotments');
      if (!r.ok) return fail(r);
      return {
        ipos: r.data.slice(0, 20).map((g: any) => ({
          ipo: g.company,
          checked: istStamp(g.checked),
          allotted_applications: g.allotted_apps,
          allotted_shares: g.allotted_shares,
          results: g.rows.map((x: any) => ({ account: x.name, result: x.result, allotted: x.allotted }))
        }))
      };
    }
  },
  {
    declaration: {
      name: 'kalvion_ipo_recent_events',
      description: 'The IPO desk\'s latest events: GMP moves, subscription updates, allotment results, new IPOs, feed problems.',
      parametersJsonSchema: { type: 'object', properties: { limit: { type: 'number', description: '1-40, default 15.' } } }
    },
    run: async args => {
      const r = await kalvionRequest('GET', '/api/ipo/events');
      if (!r.ok) return fail(r);
      const limit = Math.min(Math.max(Number(args.limit) || 15, 1), 40);
      return { events: r.data.slice(0, limit).map((e: any) => ({ at: istStamp(e.at), kind: e.kind, title: e.title, text: e.body })) };
    }
  },
  // ---------------------------------------------------------------- GMP from the owner's WhatsApp groups (owner only)
  {
    ownerOnly: true,
    declaration: {
      name: 'gmp_message',
      description: "Record a GMP message the owner forwards, pastes, photographs or types (\"Oswal GMP 42\"). GMP comes only from his WhatsApp groups now; the iPhone link sends most of it by itself, and he forwards photos and long lists. text: the message word for word, unchanged. For a photo or PDF: every IPO line you can read in it, with its figures and column headings, one per line. Not for questions about GMP. Kalvion reads it and returns what it saved; tell him each IPO and figure, and anything held or not matched.",
      parametersJsonSchema: { type: 'object', properties: { text: { type: 'string' }, group: { type: 'string', description: 'The WhatsApp group it came from, if he says.' } }, required: ['text'] }
    },
    run: async args => {
      const r = await kalvionRequest('POST', '/api/ipo/gmp/message', { body: { text: String(args.text || ''), group: args.group || '' }, timeoutMs: 110000 });
      if (!r.ok) return fail(r);
      if (r.data.state === 'new') return { kept: true, note: "Kept, but not read yet: the reader is busy. Kalvion retries by itself." };
      return { understood: r.data.summary, figures: (r.data.readings || []).map(gmpRead) };
    }
  },
  {
    ownerOnly: true,
    declaration: {
      name: 'gmp_feed',
      description: "The link that brings GMP from the owner's WhatsApp groups through his iPhone: whether it is alive and when it last sent something, the latest messages and what was understood from each, and figures held for his decision. Use for \"is the GMP link working?\", \"where did this GMP come from?\", \"which GMPs need checking?\".",
      parametersJsonSchema: { type: 'object', properties: { limit: { type: 'number', description: '1-30 messages, default 10.' } } }
    },
    run: async args => {
      const r = await kalvionRequest('GET', '/api/ipo/gmp/feed', { query: { limit: Math.min(Math.max(Number(args.limit) || 10, 1), 30) } });
      if (!r.ok) return fail(r);
      const d = r.data;
      return {
        phone_linked: d.phone_linked, phone_last_sent: istStamp(d.phone_last_seen), messages_last_24h: d.last_24h, not_read_yet: d.waiting,
        held_for_him: d.held.map((h: any) => ({ id: h.id, ipo: h.name, gmp: h.gmp, quote: h.quote, why: h.note, at: istStamp(h.at) })),
        messages: d.messages.map((m: any) => ({ at: istStamp(m.at), group: m.grp || undefined, via: m.source === 'phone' ? 'iPhone' : 'forwarded', state: m.state === 'media' ? 'photo or file: nothing to read, he can forward it' : m.state, text: String(m.text).slice(0, 300), understood: m.summary || undefined, figures: m.readings.map(gmpRead) }))
      };
    }
  },
  {
    ownerOnly: true,
    declaration: {
      name: 'gmp_review',
      description: "The owner's decision on a held GMP figure (gmp_feed lists them with their ids): accept=true saves it, false throws it away. Only when he clearly says it is right or wrong. If he gives the correct figure instead, reject it and record his with gmp_message.",
      parametersJsonSchema: { type: 'object', properties: { id: { type: 'number' }, accept: { type: 'boolean' } }, required: ['id', 'accept'] }
    },
    run: async args => {
      const r = await kalvionRequest('POST', `/api/ipo/gmp/reads/${Math.round(Number(args.id))}`, { body: { accept: args.accept === true } });
      return r.ok ? gmpRead(r.data) : fail(r);
    }
  },
  {
    declaration: {
      name: 'kalvion_ipo_sync_now',
      description: 'Ask the IPO Premium browser (on the server) to read IPO Premium again right away: fresh subscription, dates, bids and accounts in about a minute (not GMP: that comes from WhatsApp groups now). Use when the data is stale or the owner asks for the latest.',
      parametersJsonSchema: noParams
    },
    run: async () => {
      const r = await kalvionRequest('POST', '/api/ipo/sync');
      if (!r.ok) return fail(r);
      return {
        asked: true,
        extension_paired: r.data.paired,
        data_freshness: freshness(r.data),
        note: r.data.paired ? 'The browser picks this up within about 30 s; a full sync takes about a minute.' : 'No browser extension is paired with Kalvion, so nothing will sync until it is.'
      };
    }
  },
  {
    declaration: {
      name: 'kalvion_ipo_check_allotment',
      description: "Ask IPO Premium's allotment checker for one IPO's results for every family account (runs in the IPO Premium browser; results arrive in a minute or two, see kalvion_ipo_allotments).",
      parametersJsonSchema: { type: 'object', properties: ipoParam, required: ['ipo'] }
    },
    run: async args => {
      const got = await ipoListAndStatus();
      if ('error' in got) return got;
      const { row, candidates } = findIpo(args.ipo, got.rows);
      if (!row) return { error: 'Which IPO?', candidates };
      const r = await kalvionRequest('POST', `/api/ipo/allotments/check/${row.id}`);
      if (!r.ok) return fail(r);
      return { asked: true, ipo: row.name, note: 'Checks run in the IPO Premium browser; ask again in a couple of minutes for the results.' };
    }
  },
  {
    declaration: {
      name: 'kalvion_ipo_apply_prepare',
      description:
        'Prepare an IPO bid through IPO Premium for one or more family accounts. It does NOT place it: it returns a summary and a 4-digit code, and the bid is placed only if the person replies "CONFIRM <code>" within 5 minutes. Use kalvion_ipo_apply_options first if the category, accounts or lots are unclear.',
      parametersJsonSchema: {
        type: 'object',
        properties: {
          ...ipoParam,
          accounts: { type: 'array', items: { type: 'string' }, description: 'Family account names as in IPO Premium, or ["all"].' },
          lots: { type: 'number', description: 'Lots per account.' },
          category: { type: 'string', description: 'Category label, e.g. "Retail". Defaults to the first (usually retail).' },
          price: { type: 'number', description: 'Bid price. Defaults to the top of the band (cut-off).' }
        },
        required: ['ipo', 'accounts', 'lots']
      }
    },
    run: async (args, ctx) => {
      const v = await kalvionRequest('GET', '/api/ipo/apply');
      if (!v.ok) return fail(v);
      const { row, candidates } = findIpo(args.ipo, v.data.ipos.map((i: any) => ({ ...i, id: i.ipo_id })));
      if (!row) return { error: 'That IPO is not open for bids on IPO Premium right now.', open_for_bids: v.data.ipos.map((i: any) => i.name), candidates };
      const cats: any[] = row.categories || [];
      const cat = args.category ? cats.find(c => c.label.toLowerCase().includes(String(args.category).toLowerCase())) : cats[0];
      if (!cat) return { error: 'Unknown category.', categories: cats.map(c => c.label) };
      const wanted: string[] = (args.accounts || []).map((a: any) => String(a).toLowerCase().trim());
      const asked = wanted.includes('all') ? v.data.accounts : v.data.accounts.filter((a: any) => wanted.some(w => a.name.toLowerCase().includes(w)));
      if (!asked.length) return { error: 'No matching family accounts.', accounts: v.data.accounts.map((a: any) => a.name) };
      // Kalvion refuses the whole request when one account has already bid (Carlsberg, 21 Dec 2026): leave those out and say so
      const bidBy = new Set((row.bid_by || []).map((n: any) => String(n).toLowerCase()));
      const busy = new Set((v.data.jobs || []).filter((j: any) => j.ipo_id === row.ipo_id && ['queued', 'sent', 'placed'].includes(j.state)).map((j: any) => j.account_id));
      const done = asked.filter((a: any) => bidBy.has(a.name.toLowerCase()) || busy.has(a.ext_id));
      const accounts = asked.filter((a: any) => !done.includes(a));
      if (!accounts.length) return { error: `Nothing to place: ${done.map((a: any) => a.name).join(', ')} already bid in ${row.name}.` };
      const lots = Math.round(Number(args.lots));
      const price = Number(args.price) || cat.price_max;
      const qty = lots * (cat.qty_per_lot || 0);
      const summary =
        `Bid in *${row.name}* (${cat.label}): *${lots} lot${lots > 1 ? 's' : ''}* (${qty} shares) at ₹${price} = *₹${Math.round(qty * price).toLocaleString('en-IN')}* per account, ` +
        `for ${accounts.map((a: any) => a.name).join(', ')}` +
        `${accounts.length > 1 ? ` (${accounts.length} accounts, *${inr(qty * price * accounts.length)}* in all)` : ''}` +
        (done.length ? `. Left out, already bid: ${done.map((a: any) => a.name).join(', ')}` : '');
      const body = { ipo_id: row.ipo_id, category_id: cat.id, account_ids: accounts.map((a: any) => a.ext_id), lots, price };
      const action = preparePending(ctx.phone, summary, async () => {
        const r = await kalvionRequest('POST', '/api/ipo/apply', { body });
        if (!r.ok) return `❌ Not placed. ${r.detail || r.error}`;
        const mine = (r.data?.jobs || []).filter((j: any) => j.ipo_id === row.ipo_id && body.account_ids.includes(j.account_id) && !BID_DONE.has(j.state));
        if (mine.length) watchBids(ctx.phone, row.name, new Set(mine.map((j: any) => j.id)), Date.now() + bidWatch.forMs).catch(err => console.warn('[BIDS] watch failed:', err.message));
        return `✅ Sent to IPO Premium: ${summary}. ${mine.length ? "It is being submitted now; I'll message you each account's result." : 'Ask me for your bids in a minute to see the result.'}`;
      }, Date.now(), `ipo:${row.ipo_id}`);
      return {
        needs_confirmation: true,
        code: action.code,
        expires_in_minutes: CONFIRM_TTL_MS / 60000,
        summary,
        tell_them: `Show the summary and ask them to reply "CONFIRM ${action.code}" within 5 minutes (typed or spoken), or CANCEL. Nothing is placed until then. If they ask again, do not prepare a new one; the code stays valid.`
      };
    }
  },
  {
    declaration: {
      name: 'kalvion_ipo_apply_options',
      description: 'IPOs that IPO Premium is taking bids for now, with categories, price band, lots allowed and shares per lot, the family accounts, and who has already bid.',
      parametersJsonSchema: noParams
    },
    run: async () => {
      const r = await kalvionRequest('GET', '/api/ipo/apply');
      if (!r.ok) return fail(r);
      return {
        ipos: r.data.ipos.map((i: any) => ({
          name: i.name, close: i.close, gmp: i.gmp, already_bid_by: i.bid_by,
          categories: (i.categories || []).map((c: any) => ({ label: c.label, price: `₹${c.price_min}-${c.price_max}`, lots: c.lots?.length ? `${c.lots[0]}-${c.lots[c.lots.length - 1]}` : null, shares_per_lot: c.qty_per_lot }))
        })),
        accounts: r.data.accounts.map((a: any) => a.name)
      };
    }
  },
  // ------------------------------------------------------------------ money and strategies
  {
    declaration: {
      name: 'kalvion_portfolio',
      description: "The family's combined portfolio across every linked broker account: totals, day P&L, each holding (kind says stock, ETF or mutual fund; held_in says which accounts) and each account.",
      parametersJsonSchema: noParams
    },
    run: async () => {
      const r = await kalvionRequest('GET', '/api/portfolio', { timeoutMs: 60000 });
      if (!r.ok) return fail(r);
      const p = r.data;
      return {
        as_of: istStamp(p.as_of),
        totals: p.totals,
        holdings: (p.holdings || []).map((h: any) => ({ symbol: h.symbol, name: h.name, kind: h.kind, held_in: h.accounts, qty: h.quantity, avg: round(h.average_price), ltp: h.ltp, invested: round(h.invested, 0), current: round(h.current, 0), pnl: round(h.pnl, 0), pnl_pct: round(h.pnl_pct), day_pnl: round(h.day_pnl, 0) })),
        accounts: (p.accounts || []).map((a: any) => ({ broker: a.broker_name, label: a.label, holder: a.holder, state: a.state, message: a.message || undefined, holdings: a.holdings, current: round(a.current, 0) }))
      };
    }
  },
  {
    declaration: {
      name: 'kalvion_strategies_live',
      description: "Every paper (mock) strategy, live: Alpha, Beta and Delta (option cycles: status, P&L, credit, target, open legs, closed legs with what each booked, latest events, next entry) and Beastorm (the owner's own gap strategy, holds overnight: Index sells NIFTY puts and calls, one trade at a time; Equity sells puts on Sun Pharma and ICICI Bank), Gamma (NIFTY only since 28 Dec 2026: the owner stopped its RELIANCE trades), Chase-X and Result-Hunter (trade by trade: entry, exit, reason, net; what is open; and for a day with no trade, what was checked and why nothing was bought), plus each bot's total this week and this month. Use for \"how are my trades\", \"trade updates\", \"status of Gamma\", \"why no Chase-X trade\", \"how much did we make this month\". Pass strategy when one is asked about. When showing a position, list its closed legs as well as its open ones.",
      parametersJsonSchema: { type: 'object', properties: { strategy: { type: 'string', enum: ['alpha', 'beta', 'delta', 'beastorm', 'gamma', 'chase-x', 'result-hunter'], description: 'Only this one (beastorm gives both Index and Equity). Leave out for all of them.' } } }
    },
    run: async args => {
      const only = String(args.strategy || '').toLowerCase();
      const wanted = (name: string) => !only || name.toLowerCase().replace(/ \(.*\)$/, '') === only;
      const cycles = !only || ['alpha', 'beta', 'delta'].includes(only), books = !only || !cycles;
      const [r, t, b] = await Promise.all([
        cycles ? kalvionRequest('GET', '/api/portfolio/paper', { timeoutMs: 90000 }) : null,
        books ? kalvionRequest('GET', '/api/portfolio/paper/trades', { timeoutMs: 30000 }) : null,
        kalvionRequest('GET', '/api/portfolio/paper/books', { timeoutMs: 30000 })
      ]);
      if (r && !r.ok && (!t || !t.ok)) return fail(r);
      const pos = (p: any) => p && ({
        expiry: p.expiry, status: p.status, entered: p.entry_t, pnl: p.status === 'closed' ? p.result?.pnl : p.pnl,
        net_after_charges: p.result?.net, credit: round(p.credit, 0), target: p.target, exit_rule: p.exit_rule,
        rolls: p.rolls, redeploys: p.redeploys, adjustments: p.adjustments,
        open_legs: (p.open_legs || p.legs || []).filter((l: any) => !l.t_out).slice(0, 8).map((l: any) => `${l.side < 0 ? 'Sell' : 'Buy'} ${l.k} ${l.typ}${l.tag === 'cover' ? ' (cover)' : ''} @ ${round(l.entry)}${l.mark != null ? `, now ${l.mark}` : ''}`),
        closed_legs: closedLegs(p),
        booked_pnl_of_closed_legs: p.booked,
        pnl_of_open_legs: p.status === 'open' && p.booked != null && p.pnl != null ? round(p.pnl - p.booked) : undefined,
        latest_events: (p.events || []).slice(-3).map((e: any) => `${e.t}: ${e.title}`),
        data_pending_for: p.pending_days?.length ? p.pending_days : undefined
      });
      return {
        prices_through: r?.ok ? r.data.data_through : undefined,
        market_open: r?.ok ? r.data.market_open : undefined,
        totals_after_charges: b.ok ? b.data.bots.filter((x: any) => wanted(x.name)).map((x: any) => `${x.name}: this week ${x.week.net} (${x.week.n} closed), this month ${x.month.net} (${x.month.n} closed)`) : `The bots' books could not be read: ${b.error}`,
        strategies_error: r && !r.ok ? fail(r) : undefined,
        trade_bots: t ? (t.ok ? t.data.bots.filter((x: any) => wanted(x.name)).map(tradeBot) : fail(t)) : undefined,
        strategies: r?.ok && r.data.strategies.filter((s: any) => wanted(s.strategy)).map((s: any) => ({ strategy: s.strategy, what_happens_next: nextStep(s), this_week: pos(s.current), last_cycle: s.current ? undefined : pos(s.previous), following_cycle: s.next && { entry: s.next.entry_t, expiry: s.next.expiry } })),
        note: 'Mock trades, not real orders.'
      };
    }
  },
  {
    declaration: {
      name: 'kalvion_strategy_stats',
      description: 'Backtest record of the Alpha or Beta strategy over every week in the database: win rate, total and net P&L, worst week, plus the most recent weeks.',
      parametersJsonSchema: {
        type: 'object',
        properties: { strategy: { type: 'string', enum: ['alpha', 'beta'] }, recent: { type: 'number', description: 'Recent weeks to include, default 8.' } },
        required: ['strategy']
      }
    },
    run: async args => {
      const r = await kalvionRequest('GET', '/api/protos/weeks', { query: { strategy: String(args.strategy || 'beta').toLowerCase() }, timeoutMs: 120000 });
      if (!r.ok) return fail(r);
      const weeks = [...(r.data.weeks || [])].sort((a: any, b: any) => String(b.expiry).localeCompare(String(a.expiry)));
      return { strategy: r.data.strategy, rules: r.data.rules, summary: r.data.summary, data_through: r.data.through, recent_weeks: weeks.slice(0, Math.min(Number(args.recent) || 8, 30)) };
    }
  },
  {
    declaration: {
      name: 'kalvion_bank_overview',
      description: "The owner's bank accounts from their e-statements: balances (and the date of each), money in and out by month, spending by category.",
      parametersJsonSchema: noParams
    },
    run: async () => {
      const r = await kalvionRequest('GET', '/api/banks/overview');
      return r.ok ? r.data : fail(r);
    }
  },
  // ---------------------------------------------------------------- the monthly ledger update (owner only)
  {
    ownerOnly: true,
    declaration: {
      name: 'ledger_month',
      description: "The owner's monthly ledger update (Kalvion › Banks): the questions waiting for him (numbered), what each label means, the month's figure for the Ledger, the Balance Check at the start (opening_balance_check) and after it, his own entries with their reasons, the rows he labelled, the month's notes, and how_it_works (how the Dashboard, Expenses and Balance Check fit together). Use when he asks about the ledger update or replies to its message, AND whenever he asks why something was counted, or says a month's figure or an entry is wrong: read it before answering. month is YYYY-MM (the update he was asked about; November 2026 is 2026-11).",
      parametersJsonSchema: { type: 'object', properties: { month: { type: 'string' }, show_auto: { type: 'boolean', description: 'Also list the rows labelled automatically.' } }, required: ['month'] }
    },
    run: async args => {
      const r = await kalvionRequest('GET', '/api/banks/ledger/month', { query: { month: String(args.month) }, timeoutMs: 60000 });
      if (!r.ok) return fail(r);
      const d = r.data;
      const out: any = {
        month: d.month, period: `${d.start} to ${d.until}`, state: d.state, ledger_figure: d.figure,
        questions: (d.questions || []).map((q: any) => ({ n: q.extra.n, amount: q.amount, day: q.day, account: q.where, description: q.description, question: q.ask, suggested_label: q.suggest || undefined })),
        labels: d.labels,
        segments: d.segments.map((s: any) => `${s.name}: ${s.count} rows, ₹${s.total}`),
        balance_check: d.balance.rows.map((x: any) => `${x.name}: ${x.value ?? 'missing'} (${x.from})`), balance_check_total: d.balance.total,
        balance_check_difference: d.difference, note: d.note || undefined,
        opening_balance_check: d.opening_balance_check || undefined,
        written: d.state === 'written' ? 'Approved and written to the Ledger: figure and Balance Check above are the approved record.' : undefined,
        your_entries: d.items.filter((i: any) => i.source === 'manual' || i.source === 'extra' || i.source === 'derived')
          .map((i: any) => `${i.day} ${i.where}: ${i.amount} "${i.description}" → ${i.label}${i.reason ? ` (${i.reason})` : ''}`),
        labelled_by_him: d.items.filter((i: any) => i.by === 'owner' && i.source !== 'manual')
          .map((i: any) => `${i.day} ${i.where} ${i.amount} ${i.description.slice(0, 40)} → ${i.label}${i.reason ? ` (${i.reason})` : ''}`).slice(0, 80),
        how_it_works: d.how_it_works
      };
      if (args.show_auto) out.auto = d.items.filter((i: any) => i.by === 'rule' && i.label).map((i: any) => `${i.day} ${i.where} ${i.amount} ${i.description.slice(0, 40)} → ${i.label}`);
      return out;
    }
  },
  {
    ownerOnly: true,
    declaration: {
      name: 'ledger_answer',
      description: "Record the owner's answers to the ledger questions, e.g. he replies \"1 mine, 2 ipo, 3 settle\". Each answer: n (the question number from ledger_month) and label (one of the keys ledger_month lists under labels; only mine counts in the Ledger), with an optional short note in his words. Only record what he actually said; ask him if a reply is unclear.",
      parametersJsonSchema: { type: 'object', properties: { month: { type: 'string' }, answers: { type: 'array', items: { type: 'object', properties: { n: { type: 'number' }, label: { type: 'string' }, note: { type: 'string' } }, required: ['n', 'label'] } } }, required: ['month', 'answers'] }
    },
    run: async args => {
      const r = await kalvionRequest('POST', '/api/banks/ledger/month/answers', { body: { month: args.month, answers: args.answers }, timeoutMs: 60000 });
      if (!r.ok) return fail(r);
      const d = r.data.month;
      return { saved: r.data.saved, still_waiting: (d.questions || []).map((q: any) => ({ n: q.extra.n, amount: q.amount, description: q.description, question: q.ask })),
               ledger_figure: d.figure, balance_check_difference: d.difference, next: (d.questions || []).length ? 'Ask him about the ones still waiting.' : 'Show him the figure and the Balance Check, and ask him to approve.' };
    }
  },
  {
    ownerOnly: true,
    declaration: {
      name: 'ledger_approve',
      description: "Write the approved month into the owner's Ledger: the figure into that month's Expenses row and the new Balance Check. Only after he clearly says approve. If the Balance Check is off, he must choose leftover: 'log' (the Adjustment Factor log, with his reason) or 'fold' (into the month's figure); never choose for him.",
      parametersJsonSchema: { type: 'object', properties: { month: { type: 'string' }, leftover: { type: 'string', enum: ['none', 'log', 'fold'] }, reason: { type: 'string' } }, required: ['month'] }
    },
    run: async args => {
      const r = await kalvionRequest('POST', '/api/banks/ledger/month/approve', { body: { month: args.month, leftover: args.leftover || 'none', reason: args.reason || '' }, timeoutMs: 60000 });
      if (r.ok) return { written: true, figure: r.data.figure, balance_check_difference: Math.round((r.data.difference ?? 0) * 100) / 100, ledger_revision: r.data.rev };
      return { written: false, ...fail(r),
               tell_him: 'Nothing was written to the Ledger. Give him the reason in detail, in plain words. Only suggest trying again if Kalvion could not be reached; otherwise say what has to change first.' };
    }
  },
  {
    declaration: {
      name: 'ipo_daily_digest',
      description: "The IPO digest that is also sent at 00:00 IST: each IPO not yet listed with its GMP 24 hours ago vs now, profit per lot, retail allotment odds for open IPOs, and what opens, closes, allots and lists today, filtered to this person's IPO segment. Use when they ask for the IPO digest, today's IPO summary or GMP changes since yesterday; send the text back as it is.",
      parametersJsonSchema: noParams
    },
    run: async (_args, ctx) => {
      const d = await fetchDigest(Math.floor(Date.now() / 1000));
      if (!d) return { error: 'Kalvion did not answer.' };
      return { text: formatDigest(d, memoryStore.ipoSegment(ctx.phone)) ?? 'No IPOs on the desk right now.', note: 'GMP change is over the 24 hours up to now.' };
    }
  },
  // ---------------------------------------------------------------- Financer: the one account under every paper strategy (owner only)
  {
    ownerOnly: true,
    declaration: {
      name: 'financer',
      description: "Financer, the one paper account under every strategy (Alpha, Beta, Delta, Gamma, Beastorm Index and Equity, Chase-X, Result-Hunter; Result-Hunter blocks no margin, its shares are paid from the account's cash): margin blocked now and by strategy (each alone; together they can need less), how much the pool covers (cover 1.00 = exactly enough, under 1.15 = add funds soon), money to add if any, what the pool holds, its gain, and the next session's expected margin; also its NiftyBees accumulator: lots held, profit booked, the Nifty level where it buys next. Use for margin used or left, \"do I need to add funds?\", \"any NiftyBees bought?\", or how Financer is doing.",
      parametersJsonSchema: noParams
    },
    run: async () => {
      const r = await kalvionRequest('GET', '/api/financer');
      return r.ok ? financerView(r.data) : fail(r);
    }
  },
  {
    ownerOnly: true,
    declaration: {
      name: 'financer_funds',
      description: "Record money the owner has put into Financer's pool (positive amount) or taken out of it (negative), in rupees: \"added 50000 to Financer\", \"put 1.5 lakh in\" (150000), \"took out 20k\" (-20000). Only when he says it is done, once per message. Confirm back the amount, the new total he has put in and the new cover.",
      parametersJsonSchema: { type: 'object', properties: { amount: { type: 'number' }, note: { type: 'string' } }, required: ['amount'] }
    },
    run: async args => {
      const r = await kalvionRequest('POST', '/api/financer/funds', { body: { amount: Number(args.amount), note: args.note || 'told Meenace' } });
      return r.ok ? { recorded: Number(args.amount), ...financerView(r.data) } : fail(r);
    }
  },
  {
    ownerOnly: true,
    declaration: {
      name: 'card_mark_paid',
      description: "Mark a credit card bill as paid (or, with undo=true, as not paid) in Kalvion, which stops (or restarts) the daily reminder for it. Use when the owner says he has paid a card (\"paid SBI\", \"cleared the Scapia bill\"). card: sbi, scapia or slice (the latest unpaid bill of that card), or statement_id for a specific one. paid_on (YYYY-MM-DD) only if he says a date; otherwise today. Confirm back which bill, the amount and the date.",
      parametersJsonSchema: { type: 'object', properties: { card: { type: 'string', enum: ['sbi', 'scapia', 'slice'] }, statement_id: { type: 'number' }, paid_on: { type: 'string' }, amount: { type: 'number' }, note: { type: 'string' }, undo: { type: 'boolean' } } }
    },
    run: async args => {
      if (args.undo) {
        if (!args.statement_id) return { error: 'Say which bill to mark unpaid (statement_id from kalvion_credit_cards).' };
        const u = await kalvionRequest('DELETE', `/api/banks/cards/statements/${Math.round(args.statement_id)}/paid`);
        return u.ok ? { marked_unpaid: u.data } : fail(u);
      }
      const body = { day: args.paid_on || undefined, amount: typeof args.amount === 'number' ? args.amount : undefined, note: args.note || 'told Meenace' };
      const path = args.statement_id ? `/api/banks/cards/statements/${Math.round(args.statement_id)}/paid` : args.card ? `/api/banks/cards/${args.card}/paid` : '';
      if (!path) return { error: 'Which card: sbi, scapia or slice?' };
      const r = await kalvionRequest('POST', path, { body });
      return r.ok ? { marked_paid: r.data, reminders: 'stopped for this bill' } : fail(r);
    }
  },
  {
    declaration: {
      name: 'kalvion_credit_cards',
      description: "The owner's credit cards (SBI Cashback, Scapia Axis Bank, slice) from their e-statements: each card's latest total due, minimum due, due date and days left, limit used, and whether a statement is waiting for its PDF password. Pass card and/or search (merchant words) or month (YYYY-MM) to also get that card's transactions.",
      parametersJsonSchema: {
        type: 'object',
        properties: {
          card: { type: 'string', enum: ['sbi', 'scapia', 'slice'] },
          search: { type: 'string' },
          month: { type: 'string', description: 'YYYY-MM' }
        }
      }
    },
    run: async args => {
      const r = await kalvionRequest('GET', '/api/banks/cards');
      if (!r.ok) return fail(r);
      const out: any = {
        today: new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10),
        total_due_across_cards: r.data.total_due,
        unpaid_bills: (r.data.unpaid || []).map((u: any) => ({ statement_id: u.id, card: u.card_name, total_due: u.total_due, min_due: u.min_due, due_date: u.due_date })),
        note: 'A bill is paid once Yash marked it paid (card_mark_paid, or Mark paid in Kalvion); total_due_across_cards counts only unpaid bills. Use days_left for "today"/"tomorrow", never guess from the date.',
        cards: (r.data.cards || []).map((c: any) => ({
          card: c.card, name: c.name, statements_waiting_for_password: c.locked || undefined,
          latest: c.latest ? { ending: c.latest.last4, period: `${c.latest.period_from} to ${c.latest.period_to}`, total_due: c.latest.total_due,
            min_due: c.latest.min_due, due_date: c.latest.due_date, days_left: c.days_to_due === null ? undefined : c.days_to_due < 0 ? `${-c.days_to_due} days ago` : c.days_to_due === 0 ? 'due today' : c.days_to_due === 1 ? 'due tomorrow' : `in ${c.days_to_due} days`, spent: c.latest.spends,
            repaid_or_refunded: c.latest.credits, credit_limit: c.latest.credit_limit, available: c.latest.available_limit,
            totals_check: c.latest.verified ? 'rows add up' : 'rows do not add up, treat with care',
            paid: c.latest.paid_at ? `paid on ${c.latest.paid_at}${c.latest.paid_note ? ` (${c.latest.paid_note})` : ''}` : 'not marked paid', statement_id: c.latest.id } : null
        }))
      };
      if (args.card || args.search || args.month) {
        const t = await kalvionRequest('GET', '/api/banks/cards/transactions', { query: { card: args.card, q: args.search, month: args.month, limit: 60 } });
        if (t.ok) out.transactions = (t.data || []).map((x: any) => ({ day: x.day, card: x.card, description: x.description, amount: x.amount, kind: x.category }));
      }
      return out;
    }
  },
  {
    declaration: {
      name: 'kalvion_bank_transactions',
      description: 'Bank transactions from the e-statements, newest first. Filter by month (YYYY-MM), words in the description (a person, merchant, UPI), or bank id.',
      parametersJsonSchema: {
        type: 'object',
        properties: {
          month: { type: 'string', description: 'YYYY-MM' },
          search: { type: 'string' },
          bank: { type: 'string', description: 'Bank id, e.g. dcb, dbs, kotak, au.' },
          limit: { type: 'number', description: '1-60, default 25.' }
        }
      }
    },
    run: async args => {
      const limit = Math.min(Math.max(Number(args.limit) || 25, 1), 60);
      const r = await kalvionRequest('GET', '/api/banks/transactions', { query: { month: args.month, q: args.search, bank: args.bank, limit } });
      if (!r.ok) return fail(r);
      return { transactions: r.data.map((t: any) => ({ day: t.day, bank: t.bank, account: t.account, description: t.description, amount: t.amount, balance: t.balance, category: t.category })) };
    }
  },
  // ------------------------------------------------------------------ health
  {
    declaration: {
      name: 'kalvion_system_status',
      description: 'Is everything healthy: Upstox login, options database freshness and daily update, IPO Premium feed, bank statements feed.',
      parametersJsonSchema: noParams
    },
    run: async () => {
      const [up, db, ipo, banks] = await Promise.all(
        ['/api/upstox/status', '/api/db/status', '/api/ipo/status', '/api/banks/status'].map(p => kalvionRequest('GET', p))
      );
      const v = (r: any) => (r.ok ? r.data : { error: r.error });
      const u = v(up), d = v(db), i = v(ipo), b = v(banks);
      return {
        upstox: u.error ? u : { token_valid: u.valid, account: u.user, auto_login: u.auto_login, token_age_hours: u.token_age_s ? round(u.token_age_s / 3600, 1) : null, error: u.error || undefined },
        options_database: d.error ? d : { last_expiry: d.last_expiry, index_through: d.index_last, updated: d.updated, daily_update: d.update },
        ipo_feed: i.error ? i : { paired: i.paired, ...freshness(i) },
        bank_statements: b.error ? b : { last_ingest: istStamp(b.last_ingest), statements: b.statements, locked: b.locked, unreadable: b.unreadable }
      };
    }
  },
  {
    declaration: {
      name: 'kalvion_upstox_relogin',
      description: 'Log Kalvion in to Upstox again (automatic TOTP login) when the token is invalid. Checks first and does nothing if the token still works, unless force is true.',
      parametersJsonSchema: { type: 'object', properties: { force: { type: 'boolean' } } }
    },
    run: async args => {
      const s = await kalvionRequest('GET', '/api/upstox/status');
      if (s.ok && s.data.valid && !args.force) return { done: false, note: 'The Upstox token is valid; nothing to do.', account: s.data.user };
      const r = await kalvionRequest('POST', '/api/upstox/token/refresh', { timeoutMs: 120000 });
      return r.ok ? { done: true, token_valid: r.data.valid, account: r.data.user } : fail(r);
    }
  }
];
