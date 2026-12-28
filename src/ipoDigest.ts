import { kalvionRequest } from './tools/kalvion.js';
import { memoryStore, IpoSegment } from './memory/store.js';
import { allUsers } from './users/registry.js';
import { deliver } from './delivery.js';

// The once-a-day IPO message (alert `ipo_digest`), sent at 00:00 IST: each IPO not yet listed with its GMP 24 hours ago
// and now, the profit per lot at today's GMP, the retail odds for open ones (application-wise figures), and what opens,
// closes, allots and lists on the new day. Each person sees the IPOs of their segment (Yash: mainboard only).
// Data: Kalvion GET /api/ipo/digest?at=<epoch> (backend/kalvion/ipo/service.py, daily_digest).

interface AppRate { low: number; high: number; unit: string; day: string | null; at: number; grp: string | null }
export interface DigestIpo {
  id: number; name: string; segment: string; status: string; open?: string; close?: string; allotment_day?: string;
  listing?: string; price_high?: number; lot_size?: number; gmp_then: number | null; gmp_now: number | null; gmp_seen?: number | null; gmp_seen_day?: string | null; gmp_group?: string | null; gmp_side?: 'seller' | null; gmp_seller?: { value: number; at: number; grp: string | null } | null;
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

const inr = (v: number) => `₹${v.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
const short = (name: string) => name.replace(/\s*\((?:india|mainboard|sme)\)\s*/gi, ' ').replace(/\s+/g, ' ').trim().replace(/\s+(?:private\s+)?(?:limited|ltd\.?)$/i, '');
const dayLabel = (iso: string) => new Date(`${iso}T12:00:00+05:30`).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' });
const stamp = (t: number) => new Date(t * 1000).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' });
const seg = (s: string) => (s === 'sme' ? 'SME' : s === 'mainboard' ? 'Mainboard' : s);

/** The rates for applications he follows, each with its group and time: "Mini ₹300 fix (Ajay Uncle, 28 Dec, 9:28 am)". */
function appRates(i: DigestIpo): string[] {
  const out: string[] = [];
  for (const [k, name] of [['mini', 'Mini'], ['bhni', 'BHNI']] as const) {
    const v = i.app_rates?.[k];
    for (const [r, what] of [[v?.fix, 'fix'], [v?.s2, 'subject to']] as const) {
      if (!r) continue;
      const per = r.unit === 'share' ? ' a share' : r.unit === 'lot' ? ' a lot' : '';
      out.push(`${name} ${what} *${inr(r.low)}${r.high !== r.low ? `-${r.high}` : ''}*${per}${r.day ? `, ${r.day} day` : ''} (${r.grp || 'WhatsApp group'}, ${stamp(r.at)})`);
    }
  }
  return out;
}

function gmpLine(i: DigestIpo, showSegment: boolean, at: number): string {
  const tag = showSegment ? ` (${seg(i.segment)})` : '';
  const when = i.status === 'open' ? `open, closes ${dayLabel(i.close!)}` : i.status === 'upcoming' ? (i.open ? `opens ${dayLabel(i.open)}` : 'upcoming') : `closed, lists ${i.listing ? dayLabel(i.listing) : 'soon'}`;
  let move: string;
  if (i.gmp_now === null) move = 'GMP not quoted yet';
  else if (i.gmp_side === 'seller') move = `🔴 GMP *${inr(i.gmp_now)} [SELLER]*, no buyer`;
  else if (i.gmp_then === null) move = `GMP *${inr(i.gmp_now)}* (first quote)`;
  else if (i.change === 0) move = `GMP *${inr(i.gmp_now)}*, unchanged`;
  else move = `GMP ${inr(i.gmp_then)} → *${inr(i.gmp_now)}* (${i.change! > 0 ? '▲' : '▼'} ${inr(Math.abs(i.change!))})`;
  // GMP comes from WhatsApp groups now, so a figure can be days old: say so instead of calling it unchanged
  const heard = i.gmp_seen_day ? Date.parse(`${i.gmp_seen_day}T23:59:00+05:30`) / 1000 : i.gmp_seen;
  if (i.gmp_now !== null && heard && at - heard > 86_400) move = i.gmp_side === 'seller' ? `${move}, not heard in the last day` : `GMP *${inr(i.gmp_now)}*, not heard in the last day`;
  const parts = [move];
  if (i.gmp_now !== null && heard) parts.push(`${i.gmp_group || 'IPO Premium'}, ${i.gmp_seen_day ? dayLabel(i.gmp_seen_day) : stamp(heard)}`);      // which group, and when it was last heard
  if (i.profit_per_lot !== null && i.gmp_now !== null) parts.push(`${inr(i.profit_per_lot)} per lot${i.lot_size ? ` of ${i.lot_size}` : ''}${i.gmp_side === 'seller' ? ' [SELLER]' : ''}`);
  if (i.retail) parts.push(i.retail.chance_pct >= 100 ? `retail: every application gets a lot so far` : `retail chance *${i.retail.chance_pct}%* (1 in ${i.retail.one_in}, ${i.retail.applied.toLocaleString('en-IN')} applications for ${i.retail.allottable.toLocaleString('en-IN')} lots)`);
  const seller = i.gmp_side !== 'seller' ? i.gmp_seller : null;
  if (seller) {                                                          // the seller's side often comes from another message: then it carries its own group and time
    const together = seller.at === i.gmp_seen && seller.grp === i.gmp_group;
    parts.splice(together ? 1 : Math.min(2, parts.length), 0, `seller ${inr(seller.value)}${together ? '' : ` (${seller.grp || 'WhatsApp group'}, ${stamp(seller.at)})`}`);
  }
  return [`• *${short(i.name)}*${tag}, ${when}`, parts.join(' · '), ...appRates(i)].join('\n  ');
}

export function formatDigest(d: Digest, segment: IpoSegment = 'all'): string | null {
  const keep = (s: string) => segment === 'all' || s === segment;
  const ipos = d.ipos.filter(i => keep(i.segment));
  const showSeg = segment === 'all';
  const names = (list: Array<{ name: string; segment: string }>) => list.filter(x => keep(x.segment)).map(x => `${short(x.name)}${showSeg ? ` (${seg(x.segment)})` : ''}`);
  const today = [
    ['🔔 Opens', names(d.today.opening)], ['⏳ Closes', names(d.today.closing)],
    ['🎯 Allotment out', names(d.today.allotment)], ['🚀 Lists', names(d.today.listing)],
  ].filter(([, n]) => (n as string[]).length).map(([label, n]) => `${label}: ${(n as string[]).join(', ')}`);
  const has = (i: DigestIpo) => i.gmp_now !== null || appRates(i).length > 0;
  const quoted = ipos.filter(has);
  const unquoted = ipos.filter(i => !has(i));
  if (!today.length && !ipos.length) return null;
  const head = `📈 *IPO desk, ${dayLabel(d.day)}*${segment !== 'all' ? ` (${seg(segment)} only)` : ''}\n_GMP is the buyer's price. Change over the last 24 hours, as of 12:00 am_`;
  const blocks = [head];
  if (today.length) blocks.push(`*Today*\n${today.join('\n')}`);
  if (quoted.length) blocks.push(`*GMP and application rates*\n${quoted.map(i => gmpLine(i, showSeg, d.at)).join('\n')}`);
  if (unquoted.length) blocks.push(`_No GMP yet: ${unquoted.map(i => short(i.name)).join(', ')}_`);
  if (!quoted.length && !today.length) blocks.push('No IPOs on the desk right now.');
  return blocks.join('\n\n');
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
