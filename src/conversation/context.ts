import { ConversationMessage, WebhookLog } from '../types/index.js';

// What the model sees of the past. Raw history went wrong on 16 Dec 2026: "Where are my updates?" was answered with a
// two-day-old Alpha P&L and an IPO that had closed the day before, both copied from old replies, and with a question
// left over from the 14th. So only the chat of the last few hours is replayed as a chat. Anything older goes into the
// prompt as dated notes, without its figures; and the updates Meenace pushed by itself are listed, so "what does that
// mean?" has something to refer to.
const HOUR = 3600 * 1000;
export const LIVE_CHAT_MS = 3 * HOUR;
const PUSHES_MS = 12 * HOUR;
const MAX_LIVE = 20, MAX_OLDER = 12, MAX_PUSHES = 6;

export const istWhen = (t: number) => new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
}).format(new Date(t));

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n).trimEnd()}…` : s);

/** Money, percentages and prices out of an old reply: they were true then, and must be looked up again now. */
export function withoutFigures(text: string): string {
  return text
    .replace(/(?:[+\-−–]\s?)?(?:₹|Rs\.?\s?)\s?[+\-−–]?[\d,]+(?:\.\d+)?(?:\s?(?:lakh|crore|cr|k)\b)?/gi, '(old figure)')
    .replace(/[+\-−–]?\d[\d,]*(?:\.\d+)?\s?(?:%|x\b|×)/g, '(old figure)')
    .replace(/\b\d{1,3}(?:,\d{2,3})+(?:\.\d+)?\b/g, '(old figure)');
}

export interface ChatContext {
  history: Array<{ role: 'user' | 'assistant'; content: string }>;
  earlier: string;
  pushed: string;
}

export function chatContext(phone: string, messages: ConversationMessage[], logs: WebhookLog[], now = Date.now()): ChatContext {
  const live = messages.filter(m => now - m.timestamp <= LIVE_CHAT_MS).slice(-MAX_LIVE);
  const older = messages.filter(m => now - m.timestamp > LIVE_CHAT_MS).slice(-MAX_OLDER);
  const said = messages.filter(m => m.role === 'assistant').map(m => m.text);
  const to = phone.replace(/[^0-9]/g, '');
  const pushed = logs
    .filter(l => l.direction === 'outbound' && l.type === 'message' && l.httpStatus === 200 && l.payload?.to === to && now - l.timestamp <= PUSHES_MS)
    .map(l => ({ at: l.timestamp, text: String(l.payload?.text?.body || '') }))
    .filter(p => p.text && !said.some(s => s.includes(p.text)))
    .slice(0, MAX_PUSHES)
    .reverse();
  return {
    history: live.map(m => ({ role: m.role, content: m.text })),
    earlier: older.map(m => `[${istWhen(m.timestamp)}] ${m.role === 'user' ? 'They' : 'You'}: ${clip(m.role === 'user' ? m.text : withoutFigures(m.text), 350).replace(/\n+/g, ' / ')}`).join('\n'),
    pushed: pushed.map(p => `[${istWhen(p.at)}] ${clip(p.text, 500).replace(/\n+/g, ' / ')}`).join('\n')
  };
}
