import crypto from 'crypto';

// Actions that commit money (IPO bids) never run from the model. A tool prepares one here; it runs only when
// the owner replies "CONFIRM <code>" within the time limit, matched in server.ts outside the model, once.
export const CONFIRM_TTL_MS = 2 * 60 * 1000;

export interface PendingAction {
  code: string;
  summary: string;
  created: number;
  expires: number;
  execute: () => Promise<string>;
}

const pending = new Map<string, PendingAction>();
const executed: Array<{ at: number; code: string; summary: string; result: string }> = [];

export function preparePending(summary: string, execute: () => Promise<string>, now = Date.now()): PendingAction {
  // one action waits at a time, so an older summary can't be confirmed by mistake
  pending.clear();
  let code = '';
  do code = String(crypto.randomInt(1000, 10000));
  while (pending.has(code));
  const action: PendingAction = { code, summary, created: now, expires: now + CONFIRM_TTL_MS, execute };
  pending.set(code, action);
  return action;
}

export const CONFIRM_PATTERN = /^\s*confirm\s+(\d{4})\s*$/i;
export const CANCEL_PATTERN = /^\s*cancel\s*$/i;

export async function confirmPending(code: string, now = Date.now()): Promise<string> {
  const action = pending.get(code);
  if (!action) return pending.size ? `❌ Code ${code} doesn't match. Nothing was done.` : '❌ There is nothing waiting for confirmation.';
  pending.delete(code);
  if (now > action.expires) return `⌛ Code ${code} expired (2 minutes). Nothing was done; ask again if you still want it.`;
  let result: string;
  try {
    result = await action.execute();
  } catch (err: any) {
    result = `❌ Failed: ${err.message}`;
  }
  executed.push({ at: now, code, summary: action.summary, result });
  console.log(`[ACTION] ${action.summary} -> ${result}`);
  return result;
}

export function cancelPending(): boolean {
  const had = pending.size > 0;
  pending.clear();
  return had;
}

export function executedActions() {
  return executed.slice(-50);
}
