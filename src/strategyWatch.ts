import fs from 'fs';
import path from 'path';
import { kalvionRequest } from './tools/kalvion.js';
import { allUsers } from './users/registry.js';
import { memoryStore } from './memory/store.js';
import { deliver } from './delivery.js';

// Alpha and Beta (Kalvion's mock option strategies) on WhatsApp, for everyone with the "strategy" alert on:
//  - every entry, adjustment, roll, re-entry, redeploy, cover and exit as soon as Kalvion's rule engine makes it,
//    with the trades it made;
//  - an hourly snapshot (09:30 … 15:30 IST, trading days) of each strategy that is running right now. A strategy
//    that hasn't entered yet this week, or has already hit its target, gets none.
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(process.cwd(), 'data'));
const FILE = path.join(DATA_DIR, 'strategy_watch.json');
export const SLOTS = ['09:30', '10:30', '11:30', '12:30', '13:30', '14:30', '15:30'];
const SLOT_GRACE_MIN = 20;          // a snapshot more than this late (e.g. after a restart) is skipped, not sent stale
const FRESH_EVENT_MIN = 10;         // on first sight of a cycle, events this recent are still announced
const QUIET_KINDS = new Set(['select', 'wings']);

interface WatchState {
  seen: Record<string, string[]>;
  lastSlot: string | null;
}

let state: WatchState = { seen: {}, lastSlot: null };
try {
  if (fs.existsSync(FILE)) state = { ...state, ...JSON.parse(fs.readFileSync(FILE, 'utf-8')) };
} catch (err) {
  console.error('Failed to load strategy watch state:', err);
}
function save() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(FILE, JSON.stringify(state, null, 2), 'utf-8');
  } catch (err) {
    console.error('Failed to save strategy watch state:', err);
  }
}

export function istParts(now = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata', weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(now).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hm: `${p.hour}:${p.minute}`, minutes: Number(p.hour) * 60 + Number(p.minute), weekday: p.weekday as string };
}
const toMin = (hm: string) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5));
const inr = (n: number | null | undefined, sign = false) =>
  n == null ? '-' : `${sign && n > 0 ? '+' : n < 0 ? '−' : ''}₹${Math.abs(Math.round(n)).toLocaleString('en-IN')}`;
const px = (n: number) => (Math.round(n * 100) / 100).toFixed(2);
const legName = (l: any) => `${Math.round(l.k)} ${l.typ}`;

export function watchLine(w: any): string | null {
  if (!w) return null;
  if (w.kind === 'adjust') return `Next adjustment if a sold leg passes ${w.trigger} (1.15 × straddle ${w.Y}).`;
  if (w.kind === 'reentry') return `Waiting to re-sell ${Math.round(w.k)} ${w.typ} at ${w.level} or lower (now ${w.now}).`;
  if (w.kind === 'reversal') return `Redeploy needs a ${w.need}% reversal from ${w.extreme} (now ${w.back}%).`;
  if (w.kind2 === 'trigger') return `Roll when a breakeven is within ${w.lim}% (upper ${w.up ?? 'none'}, lower ${w.dn ?? 'none'}).`;
  return null;
}

const ICON: Record<string, string> = { entry: '🟢', adjust: '🔧', roll: '🔧', reenter: '🔁', redeploy: '🔁', cover_on: '🛡️', cover_off: '🛡️', exit: '🏁' };

export function formatEvent(strategy: string, e: any): string {
  const time = String(e.t).slice(11, 16);
  const trades = (e.orders || []).map((o: any) => `• ${o.side} ${Math.round(o.k)} ${o.typ} @ ${px(o.px)}${o.tag === 'cover' ? ' (cover)' : ''}`);
  return [
    `${ICON[e.kind] || '•'} *${strategy} · ${e.title}* at ${time}`,
    e.text,
    trades.length ? `*Trades*\n${trades.join('\n')}` : '',
    e.pnl != null ? `Cycle P&L at that moment: *${inr(e.pnl, true)}*` : ''
  ].filter(Boolean).join('\n');
}

export function formatSnapshot(strategy: string, pos: any, slot: string): string {
  const pending = (pos.pending_days || []).length > 0 && pos.provisional;
  const pnl = pending ? pos.provisional.pnl : pos.pnl;
  const marks = pending ? pos.provisional.legs : pos.open_legs || [];
  const legs = marks.map((l: any) => `• ${l.side < 0 ? 'Sell' : 'Buy'} ${legName(l)} @ ${px(l.entry)} → ${l.close_mark ?? l.mark ?? '-'}${l.tag === 'cover' ? ' (cover)' : ''}`);
  const toTarget = pos.target && typeof pnl === 'number' ? pos.target - pnl : null;
  return [
    `⏱ *${strategy} · ${slot} update* (expiry ${pos.expiry})`,
    `P&L *${inr(pnl, true)}* · target ${inr(pos.target)}${toTarget && toTarget > 0 ? ` (${inr(toTarget)} to go)` : ''} · credit ${inr(pos.credit)}`,
    legs.length ? `*Open legs*\n${legs.join('\n')}` : '',
    watchLine(pos.watch) || '',
    pending ? '_Marked at last traded prices (Upstox candles pending)._' : ''
  ].filter(Boolean).join('\n');
}

const eventKey = (e: any) => `${e.t}|${e.kind}|${e.title}`;

// One pass: returns the messages it sent (for tests and logs)
export async function runStrategyWatch(now = new Date()): Promise<string[]> {
  const t = istParts(now);
  if (['Sat', 'Sun'].includes(t.weekday) || t.minutes < 9 * 60 + 15 || t.minutes > 15 * 60 + 30 + SLOT_GRACE_MIN) return [];
  const people = allUsers().filter(u => memoryStore.alerts(u.phone).strategy);
  if (!people.length) return [];
  const r = await kalvionRequest('GET', '/api/portfolio/paper', { timeoutMs: 120000 });
  if (!r.ok) return [];
  const data = r.data;
  // a weekday the market is shut (exchange holiday): nothing runs
  if (!data.market_open && t.minutes > 9 * 60 + 16 && t.minutes < 15 * 60 + 29) return [];

  const messages: Array<{ text: string; hold: boolean }> = [];
  for (const s of data.strategies || []) {
    const pos = s.current;
    if (!pos) continue;
    const cycle = `${s.strategy}|${pos.expiry}`;
    const events = (pos.events || []).filter((e: any) => !QUIET_KINDS.has(e.kind));
    if (!state.seen[cycle]) {
      // first sight (start of a cycle, or after a restart): only the last few minutes are news
      const recent = (e: any) => Date.parse(`${e.t}:00+05:30`) > now.getTime() - FRESH_EVENT_MIN * 60000;
      state.seen[cycle] = events.filter((e: any) => !recent(e)).map(eventKey);
    }
    for (const e of events) {
      if (state.seen[cycle].includes(eventKey(e))) continue;
      state.seen[cycle].push(eventKey(e));
      messages.push({ text: formatEvent(s.strategy, e), hold: true });
    }
  }

  const slot = [...SLOTS].reverse().find(sl => toMin(sl) <= t.minutes);
  const slotKey = slot ? `${t.date} ${slot}` : null;
  if (slot && slotKey !== state.lastSlot) {
    state.lastSlot = slotKey;
    if (t.minutes - toMin(slot) <= SLOT_GRACE_MIN) {
      for (const s of data.strategies || []) {
        if (s.current?.status === 'open') messages.push({ text: formatSnapshot(s.strategy, s.current, slot), hold: false });
      }
      if (slot === '15:30' && messages.some(m => !m.hold)) {
        messages.push({ text: '_Reply anything (even 👍) to keep tomorrow\'s updates coming: WhatsApp lets me message you for 24 hours after your last message._', hold: false });
      }
    }
  }
  // forget finished cycles after a fortnight
  for (const k of Object.keys(state.seen)) if (k.split('|')[1] < new Date(now.getTime() - 14 * 86400000).toISOString().slice(0, 10)) delete state.seen[k];
  save();

  for (const p of people) {
    for (const m of messages) await deliver(p.phone, m.text, { holdIfClosed: m.hold });
  }
  return messages.map(m => m.text);
}

export function resetStrategyWatch() {
  state = { seen: {}, lastSlot: null };
}
