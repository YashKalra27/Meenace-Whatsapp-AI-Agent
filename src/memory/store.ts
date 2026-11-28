import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

// Meenace's long-term memory of the owner (preferences, likes, dislikes, facts, goals), its alert
// settings and the notes it could not deliver. One owner, so one file. Survives restarts and /new.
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

// Which Kalvion IPO events are pushed to WhatsApp. Subscription ticks are noisy, so they start off.
export const ALERT_KINDS = ['gmp', 'allotment', 'new', 'tab', 'subscription'] as const;
export type AlertKind = (typeof ALERT_KINDS)[number];
export const DEFAULT_ALERTS: Record<AlertKind, boolean> = { gmp: true, allotment: true, new: true, tab: true, subscription: false };

interface MemoryState {
  memories: Memory[];
  alerts: Record<AlertKind, boolean>;
  lastEventId: number | null;
  missed: Array<{ at: number; text: string }>;
}

const normalise = (s: string) => s.toLowerCase().replace(/[^a-z0-9ऀ-ॿ]+/g, ' ').trim();

export class MemoryStore {
  private state: MemoryState = { memories: [], alerts: { ...DEFAULT_ALERTS }, lastEventId: null, missed: [] };

  constructor() {
    try {
      if (fs.existsSync(MEMORY_FILE)) {
        const saved = JSON.parse(fs.readFileSync(MEMORY_FILE, 'utf-8'));
        this.state = { ...this.state, ...saved, alerts: { ...DEFAULT_ALERTS, ...(saved.alerts || {}) } };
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

  // Adds a memory, or refreshes it if the same thing is already remembered
  public add(kind: MemoryKind, text: string): { memory: Memory; duplicate: boolean } {
    const clean = text.trim().slice(0, 500);
    const existing = this.state.memories.find(m => normalise(m.text) === normalise(clean));
    if (existing) {
      existing.kind = kind;
      this.save();
      return { memory: existing, duplicate: true };
    }
    const memory: Memory = { id: crypto.randomBytes(3).toString('hex'), kind, text: clean, created: Date.now() };
    this.state.memories.push(memory);
    this.state.memories = this.state.memories.slice(-MAX_MEMORIES);
    this.save();
    return { memory, duplicate: false };
  }

  // Forgets by id, or every memory whose text contains the words given
  public forget(idOrText: string): Memory[] {
    const needle = normalise(idOrText);
    const gone = this.state.memories.filter(m => m.id === idOrText.trim() || (needle.length >= 3 && normalise(m.text).includes(needle)));
    this.state.memories = this.state.memories.filter(m => !gone.includes(m));
    if (gone.length) this.save();
    return gone;
  }

  public clearAll(): number {
    const n = this.state.memories.length;
    this.state.memories = [];
    this.save();
    return n;
  }

  public list(): Memory[] {
    return [...this.state.memories];
  }

  public get alerts(): Record<AlertKind, boolean> {
    return { ...this.state.alerts };
  }

  public setAlert(kind: AlertKind, on: boolean) {
    this.state.alerts[kind] = on;
    this.save();
  }

  public get lastEventId(): number | null {
    return this.state.lastEventId;
  }

  public set lastEventId(id: number | null) {
    this.state.lastEventId = id;
    this.save();
  }

  // Notes that couldn't be sent (WhatsApp's 24-hour window was closed): delivered with the next reply
  public addMissed(text: string) {
    this.state.missed.push({ at: Date.now(), text });
    this.state.missed = this.state.missed.slice(-MAX_MISSED);
    this.save();
  }

  public takeMissed(): Array<{ at: number; text: string }> {
    const out = this.state.missed;
    if (out.length) {
      this.state.missed = [];
      this.save();
    }
    return out;
  }
}

export const memoryStore = new MemoryStore();
