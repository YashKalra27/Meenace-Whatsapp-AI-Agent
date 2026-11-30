import { reminderStore, formatIst } from './reminders/store.js';
import { memoryStore, AlertKind } from './memory/store.js';
import { kalvionRequest } from './tools/kalvion.js';
import { allUsers } from './users/registry.js';
import { deliver } from './delivery.js';
import { runIpoDigest } from './ipoDigest.js';

// Proactive messages: due reminders (to whoever set them), new IPO desk events (to each person who wants that
// kind) and the 00:00 IST IPO digest (ipoDigest.ts). Alpha/Beta updates come from Kalvion's paper bots through /internal/notify (server.ts). See delivery.ts.
const REMINDER_EVERY_MS = 30 * 1000;
const EVENTS_EVERY_MS = 3 * 60 * 1000;
const MAX_EVENTS_PER_MESSAGE = 8;
const ICON: Record<string, string> = { gmp: '📈', allotment: '🎯', new: '🆕', tab: '⚠️', subscription: '📊' };

export { deliver };

export async function runReminders(now = Date.now()) {
  for (const r of reminderStore.takeDue(now)) {
    const result = await deliver(r.phone, `⏰ *Reminder*: ${r.text}${r.repeat !== 'none' ? `\n_(repeats ${r.repeat})_` : ''}`);
    reminderStore.recordSent(r, r.due, result === 'sent' ? 'sent' : 'held');
  }
}

export function formatEvents(events: any[]): string {
  const lines = events.slice(0, MAX_EVENTS_PER_MESSAGE).map(e => `${ICON[e.kind] || '•'} *${e.title}*${e.body ? `\n${e.body}` : ''}`);
  const more = events.length - MAX_EVENTS_PER_MESSAGE;
  return `*IPO desk*\n\n${lines.join('\n\n')}${more > 0 ? `\n\n…and ${more} more (ask me for recent IPO events)` : ''}`;
}

export async function runIpoEvents() {
  const r = await kalvionRequest('GET', '/api/ipo/events');
  if (!r.ok || !Array.isArray(r.data) || !r.data.length) return;
  const maxId = Math.max(...r.data.map((e: any) => e.id));
  const last = memoryStore.lastEventId;
  if (last === null || maxId < last) {
    // first run (or Kalvion's events were reset): start from now rather than replaying history
    memoryStore.lastEventId = maxId;
    return;
  }
  const fresh = r.data.filter((e: any) => e.id > last).sort((a: any, b: any) => a.id - b.id);
  memoryStore.lastEventId = maxId;
  for (const u of allUsers()) {
    const alerts = memoryStore.alerts(u.phone);
    const mine = fresh.filter((e: any) => alerts[e.kind as AlertKind]);
    if (mine.length) await deliver(u.phone, formatEvents(mine));
  }
}

let started = false;
export function startScheduler() {
  if (started) return;
  started = true;
  const guard = (fn: () => Promise<unknown>, name: string) => () => fn().catch(err => console.warn(`[SCHEDULER] ${name}:`, err.message));
  setInterval(guard(() => runReminders(), 'reminders'), REMINDER_EVERY_MS);
  setInterval(guard(runIpoEvents, 'ipo events'), EVENTS_EVERY_MS);
  setTimeout(guard(runIpoEvents, 'ipo events'), 10000);
  setInterval(guard(() => runIpoDigest(), 'ipo digest'), 60 * 1000);
  const next = reminderStore.nextDue();
  console.log(`⏰ Scheduler: reminders every 30 s, IPO alerts every 3 min, IPO digest at 00:00; Alpha/Beta updates come from the paper bots (next reminder ${next ? formatIst(next.due) : 'none'})`);
}
