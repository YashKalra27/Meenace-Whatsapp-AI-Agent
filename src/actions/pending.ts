import crypto from 'crypto';

// Actions that commit money or grant access (IPO bids, stock orders, adding a member) never run from the model.
// A tool prepares one here; it runs only when the same person replies "CONFIRM <code>" within the time limit,
// matched in server.ts outside the model, once. Each person has their own pending action.
export const CONFIRM_TTL_MS = 5 * 60 * 1000;

export interface PendingAction {
  code: string;
  phone: string;
  slot: string;
  summary: string;
  created: number;
  expires: number;
  execute: () => Promise<string>;
}

const pending = new Map<string, PendingAction[]>();
const executed: Array<{ at: number; phone: string; code: string; summary: string; result: string }> = [];
const digits = (s: string) => String(s || '').replace(/[^0-9]/g, '');

export function preparePending(phone: string, summary: string, execute: () => Promise<string>, now = Date.now(), slot = ''): PendingAction {
  // One action waits per slot, so an older version of the same thing can't be confirmed by mistake. Bids in different
  // IPOs have their own slots: two prepared in one reply can both be confirmed (23 Dec 2026).
  const waiting = (pending.get(digits(phone)) || []).filter(a => a.slot !== slot && now <= a.expires);
  let code: string;
  do code = String(crypto.randomInt(1000, 10000)); while (waiting.some(a => a.code === code));
  const action: PendingAction = { code, phone: digits(phone), slot, summary, created: now, expires: now + CONFIRM_TTL_MS, execute };
  pending.set(digits(phone), [...waiting, action]);
  return action;
}

// "CONFIRM 1234", "confirm 1234.", "Confirm: 1234"
export const CONFIRM_PATTERN = /^\s*confirm\s*:?\s*(\d{4})\s*[.!]?\s*$/i;
export const CANCEL_PATTERN = /^\s*cancel\s*[.!]?\s*$/i;

export async function confirmPending(phone: string, code: string, now = Date.now()): Promise<string> {
  const waiting = pending.get(digits(phone)) || [];
  if (!waiting.length) return '❌ There is nothing waiting for confirmation.';
  const action = waiting.find(a => a.code === code);
  if (!action) return `❌ Code ${code} doesn't match the one I sent. Nothing was done.`;
  const left = waiting.filter(a => a !== action);
  if (left.length) pending.set(digits(phone), left);
  else pending.delete(digits(phone));
  if (now > action.expires) return `⌛ Code ${code} expired (${CONFIRM_TTL_MS / 60000} minutes). Nothing was done; ask again if you still want it.`;
  let result: string;
  try {
    result = await action.execute();
  } catch (err: any) {
    result = `❌ Failed: ${err.message}`;
  }
  executed.push({ at: now, phone: action.phone, code, summary: action.summary, result });
  console.log(`[ACTION] ${action.phone}: ${action.summary} -> ${result}`);
  return result;
}

export function cancelPending(phone: string): boolean {
  return pending.delete(digits(phone));
}

export function pendingFor(phone: string): PendingAction[] {
  return pending.get(digits(phone)) || [];
}

export function executedActions() {
  return executed.slice(-50);
}
