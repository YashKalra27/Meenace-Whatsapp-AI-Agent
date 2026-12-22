import fs from 'fs';
import path from 'path';
import { allUsers } from './users/registry.js';
import { memoryStore } from './memory/store.js';
import { windowManager } from './whatsapp/windowManager.js';
import { whatsappClient } from './whatsapp/client.js';
import { WhatsAppInboundMessage } from './types/index.js';

// WhatsApp's 24-hour rule, for free: Meenace may message someone only within 24 h of their last message, and reaching
// them after that needs a paid template. So before the window closes Meenace sends one message with a "Keep updates on"
// button (a free service message). One tap is an inbound message: it opens a fresh 24 h window and gets no reply.
// Sent once per window, 08:00-22:00 IST, only to people with the strategy alert on:
//   - when 3 hours or less are left, or
//   - from 21:00 when the window would close overnight (before 08:00), so it is never asked for at night.
// A phone automation that sends "keep" to Meenace every morning does the same with no tap at all (also silent).

export const KEEPALIVE_ID = 'keepalive';
const KEEP_WORDS = /^\s*(keep|keep on|keep updates on)\s*[.!]?\s*$/i;
const HOUR = 3600 * 1000;
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(process.cwd(), 'data'));
const FILE = path.join(DATA_DIR, 'keepalive.json');

const istHour = (t: number) => new Date(t + 5.5 * HOUR).getUTCHours();
const istClock = (t: number) => new Date(t + 5.5 * HOUR).toISOString().slice(11, 16);

/** Is it time to ask, for a window closing at `closesAt`? */
export function nudgeDue(now: number, closesAt: number): boolean {
  const left = closesAt - now;
  if (left <= 0) return false;
  const h = istHour(now);
  if (h < 8 || h >= 22) return false;
  if (left <= 3 * HOUR) return true;
  // closes before 08:00 tomorrow: ask from 21:00 tonight
  const ist = now + 5.5 * HOUR;
  const tomorrow8 = ist - (ist % (24 * HOUR)) + 32 * HOUR - 5.5 * HOUR;
  return h >= 21 && closesAt <= tomorrow8;
}

/** A tap on the button, or a bare "keep": renews the window, needs no reply. */
export function isKeepAlive(msg: WhatsAppInboundMessage, text: string): boolean {
  if (msg.type === 'interactive' && msg.interactive?.button_reply?.id === KEEPALIVE_ID) return true;
  return msg.type === 'text' && KEEP_WORDS.test(text);
}

function load(): Record<string, number> {
  try {
    return fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE, 'utf-8')) : {};
  } catch {
    return {};
  }
}
const asked: Record<string, number> = load();            // phone -> the window (its last inbound time) already asked about

export async function runKeepAlive(now = Date.now()) {
  for (const u of allUsers()) {
    if (!memoryStore.alerts(u.phone).strategy) continue;
    const phone = u.phone.replace(/[^0-9]/g, '');
    const w = windowManager.getWindowStatus(phone, now);
    if (!w.isOpen || asked[phone] === w.lastCustomerMessageAt || !nudgeDue(now, w.windowExpiresAt)) continue;
    try {
      await whatsappClient.sendButtons({
        to: phone,
        body: `🔔 WhatsApp lets me message you only for 24 hours after your last message. This chat window closes at *${istClock(w.windowExpiresAt)}*.\n\nTap the button to keep the strategy, IPO and other updates coming for another 24 hours. No reply needed.`,
        buttons: [{ id: KEEPALIVE_ID, title: 'Keep updates on' }]
      });
      asked[phone] = w.lastCustomerMessageAt;              // only once it went: a failed send is tried again next minute
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(FILE, JSON.stringify(asked, null, 2), 'utf-8');
      console.log(`[KEEPALIVE] asked ${u.name} (window closes ${istClock(w.windowExpiresAt)} IST)`);
    } catch (err: any) {
      console.warn('[KEEPALIVE] send failed:', err.message);
    }
  }
}
