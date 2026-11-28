import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

// Reminders the owner asks for ("remind me at 3 pm to…"). Times are stored as epoch milliseconds; the owner
// speaks IST. Repeating reminders move to their next time once sent.
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(process.cwd(), 'data'));
const FILE = path.join(DATA_DIR, 'reminders.json');

export type Repeat = 'none' | 'daily' | 'weekdays' | 'weekly';

export interface Reminder {
  id: string;
  text: string;
  due: number;
  repeat: Repeat;
  created: number;
}

// "2026-11-30 15:00" or "2026-11-30T15:00" in IST → epoch ms
export function parseIst(when: string): number | null {
  const m = String(when).trim().match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{1,2}):(\d{2})/);
  if (!m) return null;
  const [, y, mo, d, h, mi] = m.map(Number);
  const ms = Date.UTC(y, mo - 1, d, h, mi) - 330 * 60 * 1000;
  return isFinite(ms) ? ms : null;
}

export function formatIst(ms: number): string {
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).format(new Date(ms)) + ' IST';
}

export function nextOccurrence(due: number, repeat: Repeat): number | null {
  if (repeat === 'none') return null;
  const day = 24 * 60 * 60 * 1000;
  if (repeat === 'daily') return due + day;
  if (repeat === 'weekly') return due + 7 * day;
  let next = due + day;
  // weekday in IST
  while ([0, 6].includes(new Date(next + 330 * 60 * 1000).getUTCDay())) next += day;
  return next;
}

export class ReminderStore {
  private items: Reminder[] = [];

  constructor() {
    try {
      if (fs.existsSync(FILE)) this.items = JSON.parse(fs.readFileSync(FILE, 'utf-8'));
    } catch (err) {
      console.error('Failed to load reminders:', err);
    }
  }

  private save() {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(FILE, JSON.stringify(this.items, null, 2), 'utf-8');
    } catch (err) {
      console.error('Failed to save reminders:', err);
    }
  }

  public add(text: string, due: number, repeat: Repeat = 'none'): Reminder {
    const r: Reminder = { id: crypto.randomBytes(2).toString('hex'), text: text.trim().slice(0, 500), due, repeat, created: Date.now() };
    this.items.push(r);
    this.items.sort((a, b) => a.due - b.due);
    this.save();
    return r;
  }

  public list(): Reminder[] {
    return [...this.items];
  }

  public cancel(idOrText: string): Reminder[] {
    const q = idOrText.trim().toLowerCase();
    const gone = this.items.filter(r => r.id === q || (q.length >= 3 && r.text.toLowerCase().includes(q)));
    this.items = this.items.filter(r => !gone.includes(r));
    if (gone.length) this.save();
    return gone;
  }

  // Reminders due by `now`; repeating ones are moved to their next time, one-off ones removed
  public takeDue(now = Date.now()): Reminder[] {
    const due = this.items.filter(r => r.due <= now);
    if (!due.length) return [];
    for (const r of due) {
      let next = nextOccurrence(r.due, r.repeat);
      while (next !== null && next <= now) next = nextOccurrence(next, r.repeat);
      if (next === null) this.items = this.items.filter(x => x !== r);
      else r.due = next;
    }
    this.items.sort((a, b) => a.due - b.due);
    this.save();
    return due.map(r => ({ ...r }));
  }
}

export const reminderStore = new ReminderStore();
