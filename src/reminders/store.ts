import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

// Reminders each person asks for ("remind me at 3 pm to…"). Times are epoch milliseconds; people speak IST.
// Repeating reminders move to their next time once sent. The last sends are kept, so Meenace can say exactly
// what happened to a reminder instead of guessing.
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(process.cwd(), 'data'));
const FILE = path.join(DATA_DIR, 'reminders.json');
const MAX_SENT = 40;

export type Repeat = 'none' | 'daily' | 'weekdays' | 'weekly';

export interface Reminder {
  id: string;
  phone: string;
  text: string;
  due: number;
  repeat: Repeat;
  created: number;
}

export interface SentReminder {
  id: string;
  phone: string;
  text: string;
  due: number;
  sent: number;
  result: 'sent' | 'held';
}

const digits = (s: string) => String(s || '').replace(/[^0-9]/g, '');
const IST_OFFSET = 330 * 60 * 1000;

// "2026-11-30 15:00" or "2026-11-30T15:00" in IST → epoch ms
export function parseIst(when: string): number | null {
  const m = String(when).trim().match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{1,2}):(\d{2})/);
  if (!m) return null;
  const [, y, mo, d, h, mi] = m.map(Number);
  const ms = Date.UTC(y, mo - 1, d, h, mi) - IST_OFFSET;
  return isFinite(ms) ? ms : null;
}

export function formatIst(ms: number): string {
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).format(new Date(ms)) + ' IST';
}

// "today 01:25", "tomorrow 09:10" or the date: said back to the person so a wrong day is caught at once
export function describeWhen(ms: number, now = Date.now()): string {
  const day = (t: number) => Math.floor((t + IST_OFFSET) / 86400000);
  const time = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(ms));
  const diff = day(ms) - day(now);
  const mins = Math.round((ms - now) / 60000);
  const away = mins < 60 ? `${mins} min` : mins < 48 * 60 ? `${Math.floor(mins / 60)} h ${mins % 60} min` : `${Math.round(mins / 1440)} days`;
  const label = diff === 0 ? `today at ${time}` : diff === 1 ? `tomorrow at ${time}` : formatIst(ms);
  return `${label} (in ${away})`;
}

export function nextOccurrence(due: number, repeat: Repeat): number | null {
  if (repeat === 'none') return null;
  const day = 24 * 60 * 60 * 1000;
  if (repeat === 'daily') return due + day;
  if (repeat === 'weekly') return due + 7 * day;
  let next = due + day;
  while ([0, 6].includes(new Date(next + IST_OFFSET).getUTCDay())) next += day;
  return next;
}

export class ReminderStore {
  private items: Reminder[] = [];
  private sent: SentReminder[] = [];

  constructor() {
    try {
      if (fs.existsSync(FILE)) {
        const saved = JSON.parse(fs.readFileSync(FILE, 'utf-8'));
        // the first version kept a bare list of the owner's reminders
        const items: Reminder[] = Array.isArray(saved) ? saved : saved.items || [];
        this.items = items.map(r => ({ ...r, phone: r.phone || digits(process.env.OWNER_PHONE || '') }));
        this.sent = Array.isArray(saved) ? [] : saved.sent || [];
      }
    } catch (err) {
      console.error('Failed to load reminders:', err);
    }
  }

  private save() {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(FILE, JSON.stringify({ items: this.items, sent: this.sent }, null, 2), 'utf-8');
    } catch (err) {
      console.error('Failed to save reminders:', err);
    }
  }

  public add(phone: string, text: string, due: number, repeat: Repeat = 'none'): Reminder {
    const r: Reminder = { id: crypto.randomBytes(2).toString('hex'), phone: digits(phone), text: text.trim().slice(0, 500), due, repeat, created: Date.now() };
    this.items.push(r);
    this.items.sort((a, b) => a.due - b.due);
    this.save();
    return r;
  }

  public list(phone: string): Reminder[] {
    return this.items.filter(r => r.phone === digits(phone));
  }

  public recentlySent(phone: string, limit = 5): SentReminder[] {
    return this.sent.filter(s => s.phone === digits(phone)).slice(-limit).reverse();
  }

  public cancel(phone: string, idOrText: string): Reminder[] {
    const q = idOrText.trim().toLowerCase();
    const gone = this.list(phone).filter(r => r.id === q || (q.length >= 3 && r.text.toLowerCase().includes(q)));
    this.items = this.items.filter(r => !gone.includes(r));
    if (gone.length) this.save();
    return gone;
  }

  // Reminders due by `now` (everyone's); repeating ones move to their next time, one-off ones are removed
  public takeDue(now = Date.now()): Reminder[] {
    const due = this.items.filter(r => r.due <= now);
    if (!due.length) return [];
    const fired = due.map(r => ({ ...r }));                  // as they were due, before repeats move on
    for (const r of due) {
      let next = nextOccurrence(r.due, r.repeat);
      while (next !== null && next <= now) next = nextOccurrence(next, r.repeat);
      if (next === null) this.items = this.items.filter(x => x !== r);
      else r.due = next;
    }
    this.items.sort((a, b) => a.due - b.due);
    this.save();
    return fired;
  }

  public recordSent(r: Reminder, due: number, result: 'sent' | 'held') {
    this.sent.push({ id: r.id, phone: r.phone, text: r.text, due, sent: Date.now(), result });
    this.sent = this.sent.slice(-MAX_SENT);
    this.save();
  }

  public nextDue(): Reminder | undefined {
    return this.items[0];
  }
}

export const reminderStore = new ReminderStore();
