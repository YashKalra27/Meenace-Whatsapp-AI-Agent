import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

// Meenace's long-term memory of each person it talks to (preferences, likes, dislikes, facts, goals), their alert
// settings and the messages it couldn't deliver. Kept per phone number, so nobody's memory leaks into
// another's. Survives restarts and /new.
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(process.cwd(), 'data'));
const MEMORY_FILE = path.join(DATA_DIR, 'memory.json');
const MAX_MEMORIES = 200;
const MAX_MISSED = 15;

export const MEMORY_KINDS = ['preference', 'like', 'dislike', 'fact', 'goal', 'person', 'routine'] as const;
export type MemoryKind = (typeof MEMORY_KINDS)[number];

export interface Memory {
  id: string;
  kind: MemoryKind;
  text: string;
  created: number;
}

// What is pushed to WhatsApp. IPO subscription ticks are noisy, so they start off; GMP moves come once a day in the
// 00:00 IST IPO digest (ipo_digest) rather than one by one (gmp); the strategy updates (hourly Alpha/Beta snapshots
// plus every adjustment) start on for the owner only.
export const ALERT_KINDS = ['ipo_digest', 'gmp', 'allotment', 'new', 'tab', 'subscription', 'strategy', 'ledger', 'cards', 'funds'] as const;
export type AlertKind = (typeof ALERT_KINDS)[number];
export const OWNER_ALERTS: Record<AlertKind, boolean> = { ipo_digest: true, gmp: false, allotment: true, new: true, tab: true, subscription: false, strategy: true, ledger: true, cards: true, funds: true };
export const MEMBER_ALERTS: Record<AlertKind, boolean> = { ipo_digest: false, gmp: false, allotment: false, new: false, tab: false, subscription: false, strategy: false, ledger: false, cards: false, funds: false };
/** Which IPOs a person's IPO messages cover. */
export const IPO_SEGMENTS = ['all', 'mainboard', 'sme'] as const;
export type IpoSegment = (typeof IPO_SEGMENTS)[number];

interface Profile {
  memories: Memory[];
  alerts: Record<AlertKind, boolean>;
  missed: Array<{ at: number; text: string; key?: string }>;
  ipoSegment?: IpoSegment;
  digestSent?: string;          // IST day (YYYY-MM-DD) of the last IPO digest sent
}

interface MemoryState {
  profiles: Record<string, Profile>;
  lastEventId: number | null;
}

const normalise = (s: string) => s.toLowerCase().replace(/[^a-z0-9ऀ-ॿ]+/g, ' ').trim();
const key = (phone: string) => String(phone || '').replace(/[^0-9]/g, '');
const ownerKey = () => key(process.env.OWNER_PHONE || '');

export class MemoryStore {
  private state: MemoryState = { profiles: {}, lastEventId: null };

  constructor() {
    try {
      if (fs.existsSync(MEMORY_FILE)) {
        const saved = JSON.parse(fs.readFileSync(MEMORY_FILE, 'utf-8'));
        if (saved.profiles) {
          this.state = { profiles: saved.profiles, lastEventId: saved.lastEventId ?? null };
        } else if (ownerKey()) {
          // the single-user file from before members existed: it was all the owner's
          this.state = {
            profiles: { [ownerKey()]: { memories: saved.memories || [], alerts: { ...OWNER_ALERTS, ...(saved.alerts || {}) }, missed: saved.missed || [] } },
            lastEventId: saved.lastEventId ?? null
          };
          this.save();
        }
      }
    } catch (err) {
      console.error('Failed to load memory:', err);
    }
  }

  private save() {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      const tmp = `${MEMORY_FILE}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf-8');
      fs.renameSync(tmp, MEMORY_FILE);
    } catch (err) {
      console.error('Failed to save memory:', err);
    }
  }

  private profile(phone: string): Profile {
    const k = key(phone);
    if (!this.state.profiles[k]) {
      this.state.profiles[k] = { memories: [], alerts: { ...(k === ownerKey() ? OWNER_ALERTS : MEMBER_ALERTS) }, missed: [] };
    }
    const p = this.state.profiles[k];
    p.alerts = { ...(k === ownerKey() ? OWNER_ALERTS : MEMBER_ALERTS), ...p.alerts };
    return p;
  }

  // Adds a memory, or refreshes it if the same thing is already remembered
  public add(phone: string, kind: MemoryKind, text: string): { memory: Memory; duplicate: boolean } {
    const p = this.profile(phone);
    const clean = text.trim().slice(0, 500);
    const existing = p.memories.find(m => normalise(m.text) === normalise(clean));
    if (existing) {
      existing.kind = kind;
      this.save();
      return { memory: existing, duplicate: true };
    }
    const memory: Memory = { id: crypto.randomBytes(3).toString('hex'), kind, text: clean, created: Date.now() };
    p.memories.push(memory);
    p.memories = p.memories.slice(-MAX_MEMORIES);
    this.save();
    return { memory, duplicate: false };
  }

  // Forgets by id, or every memory whose text contains the words given
  public forget(phone: string, idOrText: string): Memory[] {
    const p = this.profile(phone);
    const needle = normalise(idOrText);
    const gone = p.memories.filter(m => m.id === idOrText.trim() || (needle.length >= 3 && normalise(m.text).includes(needle)));
    p.memories = p.memories.filter(m => !gone.includes(m));
    if (gone.length) this.save();
    return gone;
  }

  public list(phone: string): Memory[] {
    return [...this.profile(phone).memories];
  }

  public alerts(phone: string): Record<AlertKind, boolean> {
    return { ...this.profile(phone).alerts };
  }

  public setAlert(phone: string, kind: AlertKind, on: boolean) {
    this.profile(phone).alerts[kind] = on;
    this.save();
  }

  public ipoSegment(phone: string): IpoSegment {
    return this.profile(phone).ipoSegment ?? 'all';
  }

  public setIpoSegment(phone: string, segment: IpoSegment) {
    this.profile(phone).ipoSegment = segment;
    this.save();
  }

  public digestSent(phone: string): string | undefined {
    return this.profile(phone).digestSent;
  }

  public markDigestSent(phone: string, day: string) {
    this.profile(phone).digestSent = day;
    this.save();
  }

  public get lastEventId(): number | null {
    return this.state.lastEventId;
  }

  public set lastEventId(id: number | null) {
    this.state.lastEventId = id;
    this.save();
  }

  // Messages that couldn't be sent (WhatsApp's 24-hour window was closed): delivered with the next reply
  /** Hold a message until the person writes again. A held message with the same key is replaced (daily reminders). */
  public addMissed(phone: string, text: string, key?: string) {
    const p = this.profile(phone);
    if (key) p.missed = p.missed.filter(m => m.key !== key);
    p.missed.push({ at: Date.now(), text, ...(key ? { key } : {}) });
    p.missed = p.missed.slice(-MAX_MISSED);
    this.save();
  }

  /** A newer snapshot with this key reached them: the held older one is out of date (14 Dec 2026: Alpha 10:30 after 11:30). */
  public dropMissed(phone: string, key: string) {
    const p = this.profile(phone);
    const left = p.missed.filter(m => m.key !== key);
    if (left.length !== p.missed.length) { p.missed = left; this.save(); }
  }

  /** What is being held for them, without taking it. */
  public peekMissed(phone: string): Array<{ at: number; text: string }> {
    return this.profile(phone).missed.map(m => ({ at: m.at, text: m.text }));
  }

  public takeMissed(phone: string): Array<{ at: number; text: string }> {
    const p = this.profile(phone);
    const out = p.missed;
    if (out.length) {
      p.missed = [];
      this.save();
    }
    return out;
  }
}

export const memoryStore = new MemoryStore();
