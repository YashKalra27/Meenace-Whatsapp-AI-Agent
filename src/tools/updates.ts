import { AgentTool } from './types.js';
import { webhookLogger } from '../logger/webhookLogger.js';
import { memoryStore } from '../memory/store.js';
import { windowManager } from '../whatsapp/windowManager.js';
import { usage } from '../whatsapp/usage.js';
import { outboxFor } from '../delivery.js';
import { istWhen } from '../conversation/context.js';
import { WebhookLog } from '../types/index.js';

// "Where are my updates?" (asked 9, 10 and 16 Dec 2026, and never answered properly: there was nothing to look it up in).
const HOUR = 3600 * 1000;
const firstLine = (s: string) => s.split('\n').map(x => x.trim()).filter(Boolean).slice(0, 2).join(' · ').replace(/\*/g, '').slice(0, 160);
const bodyOf = (l: WebhookLog) => String(l.payload?.text?.body || l.payload?.interactive?.body?.text || '');

/** Stretches with no message from them for 24 h: WhatsApp blocked every update in between. */
export function closedSpells(inbound: number[], now: number): Array<{ from: number; to: number | null }> {
  const at = [...inbound].sort((a, b) => a - b), out: Array<{ from: number; to: number | null }> = [];
  at.forEach((t, i) => {
    const next = at[i + 1];
    if ((next ?? now) - t > 24 * HOUR) out.push({ from: t + 24 * HOUR, to: next ?? null });
  });
  return out;
}

export const updateTools: AgentTool[] = [
  {
    declaration: {
      name: 'my_updates',
      description:
        'What Meenace sent this person by itself (strategy snapshots, entries and exits, IPO alerts, reminders), what failed, what was held back and why, and when WhatsApp\'s 24-hour window was closed. ALWAYS use it for "where are my updates / hourly updates / 2:30 update?", "why didn\'t I get…", "did you send…". Then give the real reason, with times.',
      parametersJsonSchema: { type: 'object', properties: { hours: { type: 'number', description: 'How far back to look, 1-168. Default 24.' } } }
    },
    run: async (args, ctx) => {
      const now = Date.now();
      const hours = Math.min(Math.max(Number(args.hours) || 24, 1), 168);
      const phone = ctx.phone.replace(/[^0-9]/g, '');
      const logs = webhookLogger.getLogs(500);
      const oldest = logs.length ? logs[logs.length - 1].timestamp : now;
      const replies = new Set(logs.filter(l => l.type === 'message' && l.direction === 'inbound').map(l => String(l.response?.reply || '')));
      const mine = logs.filter(l => l.direction === 'outbound' && l.payload?.to === phone && now - l.timestamp <= hours * HOUR && !replies.has(bodyOf(l)));
      const line = (l: WebhookLog) => `${istWhen(l.timestamp)}: ${firstLine(bodyOf(l))}`;
      const ok = mine.filter(l => l.httpStatus === 200), bad = mine.filter(l => l.httpStatus !== 200);
      const w = windowManager.getWindowStatus(phone, now);
      const inbound = logs.filter(l => l.direction === 'inbound' && ['message', 'command', 'keepalive'].includes(l.type) && l.payload?.from === phone).map(l => l.timestamp);
      const spells = closedSpells(inbound, now).filter(s => (s.to ?? now) > now - hours * HOUR);
      const alerts = memoryStore.alerts(ctx.phone);
      return {
        looked_back_hours: hours,
        log_starts: oldest > now - hours * HOUR ? `${istWhen(oldest)} (nothing older is kept)` : undefined,
        sent_by_itself: ok.slice(0, 25).reverse().map(line),
        failed_attempts: bad.length ? { count: bad.length, first: istWhen(bad[bad.length - 1].timestamp), last: istWhen(bad[0].timestamp), why: String(bad[0].error || '').slice(0, 200) } : undefined,
        waiting_to_be_retried: outboxFor(phone).map(p => firstLine(p.text)),
        held_until_they_write: memoryStore.peekMissed(ctx.phone).map(m => `${istWhen(m.at)}: ${firstLine(m.text)}`),
        whatsapp_window: w.isOpen ? `open until ${istWhen(w.windowExpiresAt)}` : 'closed: WhatsApp lets Meenace write only within 24 hours of their last message',
        window_was_closed: spells.map(s => `${istWhen(s.from)} to ${s.to ? istWhen(s.to) : 'now'}: every update in this time was held (the newest snapshot of each strategy) and came with "While you were away"`),
        alerts_switched_on: Object.entries(alerts).filter(([, on]) => on).map(([k]) => k),
        month_quota: `${usage.status().sent} of ${usage.status().hardCap} free messages used`,
        how_updates_work: 'On trading days the Alpha, Beta, Delta and both Beastorm bots send a snapshot every hour while they hold a trade, and every entry, adjustment and exit at once. With no open trade there is no hourly update: check kalvion_strategies_live before calling one missing. Beastorm, Gamma, Chase-X and Result-Hunter message on a trade and once at the end of the day; Beastorm (Index) only looks for a trade from 13:45, and Beastorm (Equity) decides once, at 15:25. The window stays open if they tap "Keep updates on" or send anything once a day.'
      };
    }
  }
];
