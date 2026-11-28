import crypto from 'crypto';

// Actions that commit money or grant access (IPO bids, stock orders, adding a member) never run from the model.
// A tool prepares one here; it runs only when the same person replies "CONFIRM <code>" within the time limit,
// matched in server.ts outside the model, once. Each person has their own pending action.
export const CONFIRM_TTL_MS = 5 * 60 * 1000;

export interface PendingAction {
  code: string;
  phone: string;
  summary: string;
  created: number;
  expires: number;
  execute: () => Promise<string>;
}

const pending = new Map<string, PendingAction>();
const executed: Array<{ at: number; phone: string; code: string; summary: string; result: string }> = [];
const digits = (s: string) => String(s || '').replace(/[^0-9]/g, '');

export function preparePending(phone: string, summary: string, execute: () => Promise<string>, now = Date.now()): PendingAction {
  // one action waits per person, so an older summary can't be confirmed by mistake
  const code = String(crypto.randomInt(1000, 10000));
  const action: PendingAction = { code, phone: digits(phone), summary, created: now, expires: now + CONFIRM_TTL_MS, execute };
  pending.set(digits(phone), action);
  return action;
}

// "CONFIRM 1234", "confirm 1234.", "Confirm: 1234"
export const CONFIRM_PATTERN = /^\s*confirm\s*:?\s*(\d{4})\s*[.!]?\s*$/i;
export const CANCEL_PATTERN = /^\s*cancel\s*[.!]?\s*$/i;

export async function confirmPending(phone: string, code: string, now = Date.now()): Promise<string> {
  const action = pending.get(digits(phone));
  if (!action) return '❌ There is nothing waiting for confirmation.';
  if (action.code !== code) return `❌ Code ${code} doesn't match the one I sent. Nothing was done.`;
  pending.delete(digits(phone));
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

export function pendingFor(phone: string): PendingAction | undefined {
  return pending.get(digits(phone));
}

export function executedActions() {
  return executed.slice(-50);
}
