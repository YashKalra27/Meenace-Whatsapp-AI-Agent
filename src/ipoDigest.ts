import { kalvionRequest } from './tools/kalvion.js';
import { memoryStore, IpoSegment } from './memory/store.js';
import { allUsers } from './users/registry.js';
import { deliver } from './delivery.js';

// The once-a-day IPO message (alert `ipo_digest`), sent at 00:00 IST: each IPO not yet listed with its GMP 24 hours ago
// and now, the profit per lot at today's GMP, the retail odds for open ones (application-wise figures), and what opens,
// closes, allots and lists on the new day. GMP and application rates come from the owner's WhatsApp groups only, and each names its group and time. Each person sees the IPOs of their segment (Yash: mainboard only).
// Data: Kalvion GET /api/ipo/digest?at=<epoch> (backend/kalvion/ipo/service.py, daily_digest).

interface AppRate { low: number; high: number; unit: string; day: string | null; at: number; grp: string | null }
export interface DigestIpo {
  id: number; name: string; segment: string; status: string; open?: string; close?: string; allotment_day?: string;
  listing?: string; price_high?: number; lot_size?: number; gmp_then: number | null; gmp_now: number | null; gmp_seen?: number | null; gmp_group?: string | null; gmp_side?: 'seller' | null; gmp_seller?: { value: number; at: number; grp: string | null } | null;
  app_rates?: Record<'mini' | 'bhni', { fix: AppRate | null; s2: AppRate | null }> | null;
  change: number | null; profit_per_lot: number | null; gmp_pct?: number | null; subscription?: number | null;
  retail?: { category: string; allottable: number; applied: number; times?: number; chance_pct: number; one_in: number } | null;
}
export interface Digest {
  day: string; at: number; ipos: DigestIpo[];
  today: Record<'opening' | 'closing' | 'allotment' | 'listing', Array<{ name: string; segment: string; status: string }>>;
}

const IST_MS = 19_800_000;
/** Catch-up window: a digest missed at 00:00 (Meenace restarting) still goes out until 09:00 IST, never later. */
const LAST_SEND_HOUR = 9;

const inr = (v: number) => `₹${v.toLocaleString('en-IN', { minimumFractionDigits: Number.isInteger(v) ? 0 : 2, maximumFractionDigits: 2 })}`;
const short = (name: string) => name.replace(/\s*\((?:india|mainboard|sme)\)\s*/gi, ' ').replace(/\s+/g, ' ').trim().replace(/\s+(?:private\s+)?(?:limited|ltd\.?)$/i, '');
const dayLabel = (iso: string) => new Date(`${iso}T12:00:00+05:30`).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' });
const seg = (s: string) => (s === 'sme' ? 'SME' : s === 'mainboard' ? 'Mainboard' : s);

/** An application rate his groups have not repeated in this long is left out: it no longer says what a deal is worth. */
const RATE_KEEP_S = 2 * 86_400;
const RATES = [['mini', 'Mini'], ['bhni', 'BHNI']] as const;
const clock = (t: number) => new Date(t * 1000).toLocaleString('en-IN', { hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' });
const dateOf = (t: number) => new Date(t * 1000).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' });

/** "Mini: *₹300* fixed · *₹9* a share subject to (first day)": one line for each sort of application. */
function appRates(i: DigestIpo): string[] {
  return RATES.flatMap(([k, name]) => {
    const v = i.app_rates?.[k];
    const say = (r: AppRate | null | undefined, what: string) => r ? [`*${inr(r.low)}${r.high !== r.low ? ` to ${inr(r.high)}` : ''}*${r.unit === 'share' ? ' a share' : r.unit === 'lot' ? ' a lot' : ''} ${what}${r.day ? ` (${r.day} day)` : ''}`] : [];
    const all = [...say(v?.fix, 'fixed'), ...say(v?.s2, 'subject to')];
    return all.length ? [`${name}: ${all.join(' · ')}`] : [];
  });
}

/** Where each figure came from and when it was last received, said once for the figures that share it:
 *  "_Group One, 28 Dec: GMP 8:31 pm, Mini 11:35 am_". */
function sources(i: DigestIpo): string[] {
  const heard: Array<{ what: string; grp: string; at: number }> = [];
  if (i.gmp_now !== null && i.gmp_seen) heard.push({ what: 'GMP', grp: i.gmp_group || 'WhatsApp group', at: i.gmp_seen });
  for (const [k, name] of RATES) {
    const { fix, s2 } = i.app_rates?.[k] ?? { fix: null, s2: null };
    const both = fix && s2 && (fix.grp !== s2.grp || clock(fix.at) + dateOf(fix.at) !== clock(s2.at) + dateOf(s2.at));
    if (fix) heard.push({ what: both ? `${name} fixed` : name, grp: fix.grp || 'WhatsApp group', at: fix.at });
    if (s2 && (both || !fix)) heard.push({ what: both ? `${name} subject to` : name, grp: s2.grp || 'WhatsApp group', at: s2.at });
  }
  const days = new Map<string, Map<string, string[]>>();
  for (const h of heard) {
    const where = `${h.grp}, ${dateOf(h.at)}`, times = days.get(where) ?? days.set(where, new Map()).get(where)!;
    times.set(clock(h.at), [...(times.get(clock(h.at)) ?? []), h.what]);
  }
  const one = days.size === 1 && [...days.values()][0].size === 1;
  return [...days].map(([where, times]) => `_${where}${one ? `, ${[...times.keys()][0]}` : `: ${[...times].map(([t, w]) => `${w.join(' and ')} ${t}`).join(', ')}`}_`);
}

function fresh(i: DigestIpo, at: number): DigestIpo {
  if (!i.app_rates) return i;
  const ok = (r: AppRate | null) => (r && at - r.at <= RATE_KEEP_S ? r : null);
  const { mini, bhni } = i.app_rates;
  return { ...i, app_rates: { mini: { fix: ok(mini.fix), s2: ok(mini.s2) }, bhni: { fix: ok(bhni.fix), s2: ok(bhni.s2) } } };
}

function gmpText(i: DigestIpo, at: number): string | null {
  if (i.gmp_now === null) return null;
  if (i.gmp_side === 'seller') return `🔴 GMP *${inr(i.gmp_now)} [SELLER]* · no buyer yet`;
  // GMP comes from WhatsApp groups, so a figure can be days old: say so instead of calling it unchanged
  const stale = i.gmp_seen && at - i.gmp_seen > 86_400;
  const move = stale ? ' · no new quote in 24 hours' : i.gmp_then === null ? ' · first quote' : !i.change ? ' · no change' : ` ${i.change > 0 ? '▲' : '▼'} from ${inr(i.gmp_then)}`;
  return `GMP *${inr(i.gmp_now)}*${move}${i.profit_per_lot ? ` · ${inr(i.profit_per_lot)} a lot` : ''}`;
}

function entry(i: DigestIpo, showSegment: boolean, at: number, when: string | null): string {
  const r = i.retail;
  return [
    `*${short(i.name)}*${showSegment ? ` (${seg(i.segment)})` : ''}${when ? ` · ${when}` : ''}`,
    gmpText(i, at),
    r ? (r.chance_pct >= 100 ? 'Retail: everyone gets a lot so far' : `Retail odds: *1 in ${r.one_in}*`) : null,
    ...appRates(i),
    ...sources(i),
  ].filter(Boolean).join('\n');
}

/** Open, opening soon and listing soon, each IPO a short block of its own. A date they all share goes in the section's title. */
export function formatDigest(d: Digest, segment: IpoSegment = 'all'): string | null {
  const keep = (s: string) => segment === 'all' || s === segment;
  const showSeg = segment === 'all';
  const names = (list: Array<{ name: string; segment: string }>) => list.filter(x => keep(x.segment)).map(x => `${short(x.name)}${showSeg ? ` (${seg(x.segment)})` : ''}`);
  const today = ([['Opens', d.today.opening], ['Closes', d.today.closing], ['Allotment', d.today.allotment], ['Lists', d.today.listing]] as const)
    .map(([label, list]) => [label, names(list)] as const).filter(([, n]) => n.length).map(([label, n]) => `${label}: ${n.join(', ')}`);
  const ipos = d.ipos.filter(i => keep(i.segment)).map(i => fresh(i, d.at));
  const has = (i: DigestIpo) => i.gmp_now !== null || appRates(i).length > 0;
  if (!today.length && !ipos.length) return null;
  const day = (iso?: string) => (!iso ? null : iso === d.day ? 'today' : dayLabel(iso));
  const section = (title: string, verb: string, status: string, date: (i: DigestIpo) => string | undefined) => {
    const rows = ipos.filter(i => i.status === status && has(i))
      .sort((a, b) => (date(a) || '9').localeCompare(date(b) || '9') || (b.profit_per_lot ?? 0) - (a.profit_per_lot ?? 0));
    if (!rows.length) return [];
    const shared = rows.every(i => date(i) === date(rows[0])) ? day(date(rows[0])) : null;
    return [`${title}${shared ? ` · ${verb} ${shared}` : ''}`, ...rows.map(i => entry(i, showSeg, d.at, shared || !date(i) ? null : `${verb} ${day(date(i))}`))];
  };
  const unquoted = ipos.filter(i => !has(i)).map(i => short(i.name));
  return [
    `📈 *IPO desk, ${dayLabel(d.day)}*`,
    ...(today.length ? [`🔔 *TODAY*\n${today.join('\n')}`] : []),
    ...section('🟢 *OPEN NOW*', 'closes', 'open', i => i.close),
    ...section('🗓️ *OPENING SOON*', 'opens', 'upcoming', i => i.open),
    ...section('🚀 *LISTING SOON*', 'lists', 'closed', i => i.listing),
    ...(unquoted.length ? [`_No GMP from your groups yet: ${unquoted.join(', ')}_`] : []),
  ].join('\n\n');
}

/** 00:00 IST of the IST day holding `now`, as epoch seconds, and that day as YYYY-MM-DD. */
export function istMidnight(now = Date.now()): { at: number; day: string; hour: number } {
  const ist = now + IST_MS;
  const dayStart = Math.floor(ist / 86_400_000) * 86_400_000;
  return { at: (dayStart - IST_MS) / 1000, day: new Date(dayStart).toISOString().slice(0, 10), hour: Math.floor((ist - dayStart) / 3_600_000) };
}

export async function fetchDigest(at: number): Promise<Digest | null> {
  const r = await kalvionRequest('GET', '/api/ipo/digest', { query: { at }, timeoutMs: 60000 });
  return r.ok ? (r.data as Digest) : null;
}

/** Called every minute: sends each person with `ipo_digest` on today's digest once, from 00:00 until 09:00 IST. */
export async function runIpoDigest(now = Date.now()) {
  const { at, day, hour } = istMidnight(now);
  if (hour >= LAST_SEND_HOUR) return;
  const due = allUsers().filter(u => memoryStore.alerts(u.phone).ipo_digest && memoryStore.digestSent(u.phone) !== day);
  if (!due.length) return;
  const d = await fetchDigest(at);
  if (!d) return;                                         // Kalvion unreachable: the next minute tries again
  for (const u of due) {
    const text = formatDigest(d, memoryStore.ipoSegment(u.phone));
    memoryStore.markDigestSent(u.phone, day);
    if (text) await deliver(u.phone, text, { holdIfClosed: true, priority: 'routine' });
  }
}
