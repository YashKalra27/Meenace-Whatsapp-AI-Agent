import fs from 'fs';
import path from 'path';

// Meta's pricing (developers.facebook.com/docs/whatsapp/pricing, effective 1 Oct 2026): every business phone number gets
// 1,000 free delivered service (free-form) messages a month; from the 1,001st Meta charges, or stops delivering when no
// payment method is on file. Templates are always charged outside the 24-hour window (₹0.115 + GST in India).
// Meenace must cost nothing, so it counts every message it sends in the month and stops well before the free tier ends:
//   routine   (hourly snapshots, IPO alerts, the IPO digest)              until SOFT_CAP
//   important (replies, entries/exits, reminders, the keep-alive button)  until HARD_CAP
// and it stops everything for the rest of the month if Meta ever reports a message as billable.
// The month is counted in IST; HARD_CAP leaves room for a different account timezone at the month boundary.

const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(process.cwd(), 'data'));
const FILE = path.join(DATA_DIR, 'usage.json');

export const FREE_TIER = 1000;
export const SOFT_CAP = Number(process.env.WA_SOFT_CAP || 850);
export const HARD_CAP = Number(process.env.WA_HARD_CAP || 950);

export type Priority = 'routine' | 'important';

interface Month { month: string; sent: number; billable: number; softNoted?: boolean; billableNoted?: boolean }

export const istMonth = (t = Date.now()) => new Date(t + 5.5 * 3600 * 1000).toISOString().slice(0, 7);

export class QuotaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QuotaError';
  }
}

class Usage {
  private u: Month = { month: istMonth(), sent: 0, billable: 0 };

  constructor() {
    try {
      if (fs.existsSync(FILE)) this.u = { ...this.u, ...JSON.parse(fs.readFileSync(FILE, 'utf-8')) };
    } catch (err) {
      console.error('Failed to load usage:', err);
    }
  }

  private save() {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(FILE, JSON.stringify(this.u, null, 2), 'utf-8');
    } catch (err) {
      console.error('Error saving usage:', err);
    }
  }

  private current(now = Date.now()): Month {
    const m = istMonth(now);
    if (this.u.month !== m) {
      this.u = { month: m, sent: 0, billable: 0 };
      this.save();
    }
    return this.u;
  }

  /** Why a message of this priority may not be sent now, or null when it may. */
  public blocked(priority: Priority, now = Date.now()): string | null {
    const u = this.current(now);
    if (u.billable > 0) return `Meta reported a billable message this month (${u.billable}); Meenace sends nothing more until next month`;
    if (u.sent >= HARD_CAP) return `monthly cap reached (${u.sent} of ${HARD_CAP} sent; Meta's free tier is ${FREE_TIER})`;
    if (priority === 'routine' && u.sent >= SOFT_CAP) return `routine messages paused for the month (${u.sent} of ${SOFT_CAP} sent)`;
    return null;
  }

  public record(n = 1, now = Date.now()) {
    this.current(now).sent += n;
    this.save();
  }

  /** A status webhook said billable: true. Returns true the first time this month (so the owner is told once). */
  public recordBillable(now = Date.now()): boolean {
    const u = this.current(now);
    u.billable += 1;
    const first = !u.billableNoted;
    u.billableNoted = true;
    this.save();
    return first;
  }

  /** True once a month, when routine messages first stop at SOFT_CAP. */
  public takeSoftNote(now = Date.now()): boolean {
    const u = this.current(now);
    if (u.sent < SOFT_CAP || u.softNoted) return false;
    u.softNoted = true;
    this.save();
    return true;
  }

  public status(now = Date.now()) {
    const u = this.current(now);
    return { month: u.month, sent: u.sent, billable: u.billable, softCap: SOFT_CAP, hardCap: HARD_CAP, freeTier: FREE_TIER };
  }

  /** Tests only. */
  public reset(sent = 0, billable = 0) {
    this.u = { month: istMonth(), sent, billable };
    this.save();
  }
}

export const usage = new Usage();
