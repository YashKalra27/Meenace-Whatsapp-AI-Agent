import fs from 'fs';
import path from 'path';
import { memoryStore } from './memory/store.js';
import { whatsappClient } from './whatsapp/client.js';
import { windowManager } from './whatsapp/windowManager.js';
import { Priority, QuotaError } from './whatsapp/usage.js';

// WhatsApp allows free-form messages only within 24 h of the person's last message (templates would be charged: never used).
//   window open   → send (the client retries temporary failures for ~15 s). Still failing → the outbox below retries
//                   every minute, so a network blip never loses an update (12:30 on 11 Dec 2026 was lost that way).
//   window closed → hold for their next message ("While you were away"). A message with a `key` replaces the held one with
//                   the same key, so hourly snapshots wait as "latest only" instead of being dropped. Without hold or key
//                   it is dropped.
// keepalive.ts sends a one-tap button before the window closes, so it rarely closes at all.

export type DeliverResult = 'sent' | 'queued' | 'held' | 'dropped';
type Opts = { holdIfClosed?: boolean; key?: string; priority?: Priority };

const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(process.cwd(), 'data'));
const OUTBOX_FILE = path.join(DATA_DIR, 'outbox.json');
const OUTBOX_MAX_AGE_MS = { routine: 20 * 60 * 1000, important: 6 * 60 * 60 * 1000 };
const OUTBOX_MAX = 50;

interface Pending { to: string; text: string; at: number; tries: number; holdIfClosed: boolean; key?: string; priority: Priority }

function loadOutbox(): Pending[] {
  try {
    return fs.existsSync(OUTBOX_FILE) ? JSON.parse(fs.readFileSync(OUTBOX_FILE, 'utf-8')) : [];
  } catch {
    return [];
  }
}
let outbox: Pending[] = loadOutbox();
function saveOutbox() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(OUTBOX_FILE, JSON.stringify(outbox, null, 2), 'utf-8');
  } catch (err) {
    console.error('Error saving outbox:', err);
  }
}

function holdOrDrop(to: string, text: string, opts: { holdIfClosed: boolean; key?: string }): 'held' | 'dropped' {
  if (!opts.holdIfClosed && !opts.key) return 'dropped';
  memoryStore.addMissed(to, text, opts.key);
  return 'held';
}

export async function deliver(phone: string, text: string, opts: Opts = {}): Promise<DeliverResult> {
  const to = String(phone || '').replace(/[^0-9]/g, '');
  const holdIfClosed = opts.holdIfClosed !== false;
  const priority: Priority = opts.priority || (holdIfClosed ? 'important' : 'routine');
  if (to && windowManager.isFreeformAllowed(to)) {
    try {
      await whatsappClient.sendText({ to, body: text, priority });
      return 'sent';
    } catch (err: any) {
      console.warn('[DELIVERY] send failed:', err.message);
      if (!(err instanceof QuotaError)) {
        if (opts.key) outbox = outbox.filter(p => !(p.to === to && p.key === opts.key));
        outbox.push({ to, text, at: Date.now(), tries: 1, holdIfClosed, key: opts.key, priority });
        outbox = outbox.slice(-OUTBOX_MAX);
        saveOutbox();
        return 'queued';
      }
    }
  }
  return holdOrDrop(to, text, { holdIfClosed, key: opts.key });
}

/** Every minute: retry sends that failed. Too old, or the window closed meanwhile → held (or dropped, per the message). */
export async function runOutbox(now = Date.now()) {
  if (!outbox.length) return;
  const batch = outbox;
  outbox = [];                                           // sends that fail while this runs are added to the fresh list
  const keep: Pending[] = [];
  for (const p of batch) {
    if (now - p.at > OUTBOX_MAX_AGE_MS[p.priority] || !windowManager.isFreeformAllowed(p.to)) {
      holdOrDrop(p.to, p.text, p);
      continue;
    }
    try {
      await whatsappClient.sendText({ to: p.to, body: p.text, priority: p.priority });
      console.log(`[DELIVERY] outbox: sent after ${p.tries + 1} tries`);
    } catch (err: any) {
      if (err instanceof QuotaError) holdOrDrop(p.to, p.text, p);
      else keep.push({ ...p, tries: p.tries + 1 });
    }
  }
  outbox = [...keep, ...outbox].slice(-OUTBOX_MAX);
  saveOutbox();
}

export const outboxSize = () => outbox.length;
