import { reminderStore, formatIst } from './reminders/store.js';
import { memoryStore, AlertKind } from './memory/store.js';
import { kalvionRequest } from './tools/kalvion.js';
import { whatsappClient } from './whatsapp/client.js';
import { windowManager } from './whatsapp/windowManager.js';

// Proactive messages: due reminders, and new events from Kalvion's IPO desk the owner wants to hear about.
// WhatsApp allows free-form messages only within 24 h of the owner's last message; anything that can't be sent
// is kept and delivered with the next reply (see server.ts).
const REMINDER_EVERY_MS = 30 * 1000;
const EVENTS_EVERY_MS = 3 * 60 * 1000;
const MAX_EVENTS_PER_MESSAGE = 8;
const ICON: Record<string, string> = { gmp: '📈', allotment: '🎯', new: '🆕', tab: '⚠️', subscription: '📊' };

const owner = () => (process.env.OWNER_PHONE || '').replace(/[^0-9]/g, '');

export async function deliver(text: string): Promise<'sent' | 'held'> {
  const to = owner();
  if (to && windowManager.isFreeformAllowed(to)) {
    try {
      await whatsappClient.sendText({ to, body: text });
      return 'sent';
    } catch (err: any) {
      console.warn('[SCHEDULER] send failed, holding the message:', err.message);
    }
  }
  memoryStore.addMissed(text);
  return 'held';
}

export async function runReminders(now = Date.now()) {
  for (const r of reminderStore.takeDue(now)) {
    await deliver(`⏰ *Reminder*: ${r.text}${r.repeat !== 'none' ? `\n_(repeats ${r.repeat})_` : ''}`);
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
  const alerts = memoryStore.alerts;
  const fresh = r.data
    .filter((e: any) => e.id > last && alerts[e.kind as AlertKind])
    .sort((a: any, b: any) => a.id - b.id);
  memoryStore.lastEventId = maxId;
  if (fresh.length) await deliver(formatEvents(fresh));
}

let started = false;
export function startScheduler() {
  if (started) return;
  started = true;
  const guard = (fn: () => Promise<void>, name: string) => () => fn().catch(err => console.warn(`[SCHEDULER] ${name}:`, err.message));
  setInterval(guard(() => runReminders(), 'reminders'), REMINDER_EVERY_MS);
  setInterval(guard(runIpoEvents, 'ipo events'), EVENTS_EVERY_MS);
  setTimeout(guard(runIpoEvents, 'ipo events'), 10000);
  console.log(`⏰ Scheduler: reminders every ${REMINDER_EVERY_MS / 1000}s, IPO alerts every ${EVENTS_EVERY_MS / 60000} min (next reminder ${reminderStore.list()[0] ? formatIst(reminderStore.list()[0].due) : 'none'})`);
}
