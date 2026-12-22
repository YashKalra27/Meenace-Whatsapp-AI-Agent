import { AgentTool } from './types.js';
import { memoryStore, MEMORY_KINDS, MemoryKind, ALERT_KINDS, AlertKind, IPO_SEGMENTS, IpoSegment } from '../memory/store.js';

// What Meenace keeps about the person you are talking to between conversations. Never for secrets (passwords, OTPs, PAN, card numbers).
const SECRET = /\b(otp|password|passcode|pin|cvv|pan\b|aadhaar|card number)\b|\b[A-Z]{5}[0-9]{4}[A-Z]\b|\b\d{12,19}\b/i;

export const memoryTools: AgentTool[] = [
  {
    declaration: {
      name: 'memory_save',
      description:
        'Remember something lasting about the person you are talking to for future conversations: a preference (how they like answers, units, tone), a like or dislike, a fact about their life or work, a goal, a person in their life, or a routine. Call it whenever they tell you such a thing, or explicitly ask you to remember something. Write it as a short third-person sentence, e.g. "Prefers replies in Hinglish". Not for one-off requests or secrets.',
      parametersJsonSchema: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: [...MEMORY_KINDS] },
          text: { type: 'string', description: 'The thing to remember, one short sentence.' }
        },
        required: ['kind', 'text']
      }
    },
    run: async (args, ctx) => {
      const text = String(args.text || '').trim();
      if (!text) return { error: 'Nothing to remember.' };
      if (SECRET.test(text)) return { error: 'Not saved: it looks like a secret (password, OTP, PAN, card or account number). Those are never stored.' };
      const kind = (MEMORY_KINDS as readonly string[]).includes(args.kind) ? (args.kind as MemoryKind) : 'fact';
      const { memory, duplicate } = memoryStore.add(ctx.phone, kind, text);
      return { saved: true, id: memory.id, already_known: duplicate };
    }
  },
  {
    declaration: {
      name: 'memory_forget',
      description: 'Forget something remembered about the person you are talking to, by its id (from memory_list) or by words it contains. Use when they say something is no longer true or asks you to forget it.',
      parametersJsonSchema: {
        type: 'object',
        properties: { what: { type: 'string', description: 'Memory id, or words from the memory.' } },
        required: ['what']
      }
    },
    run: async (args, ctx) => {
      const gone = memoryStore.forget(ctx.phone, String(args.what || ''));
      return gone.length ? { forgotten: gone.map(m => m.text) } : { forgotten: [], note: 'Nothing matched.' };
    }
  },
  {
    declaration: {
      name: 'memory_list',
      description: 'Everything remembered about the person you are talking to, with ids. Use when asked what you know or remember about them.',
      parametersJsonSchema: { type: 'object', properties: {} }
    },
    run: async (_args, ctx) => ({ memories: memoryStore.list(ctx.phone).map(m => ({ id: m.id, kind: m.kind, text: m.text })) })
  },
  {
    declaration: {
      name: 'alerts_settings',
      description:
        'Show or change what Meenace pushes to this person on WhatsApp: ipo_digest (one IPO message at 00:00 IST: each IPO\'s GMP 24 hours ago vs now, profit per lot, retail allotment odds for open ones, and what opens, closes, allots and lists that day), strategy (hourly Alpha/Beta updates 09:30-15:30 on trading days while a strategy runs, plus every entry, adjustment and exit as it happens), gmp (every single GMP move as it happens; noisy, the digest replaces it), allotment (allotment results), new (new IPOs), tab (the IPO Premium browser stopped feeding Kalvion), subscription (subscription updates, noisy), ledger (owner only: the monthly ledger update, its questions and approval), funds (owner only: the Financer margin messages: add funds now, early warnings, the 15:35 summary). ipo_segment chooses which IPOs their IPO messages cover: all, mainboard or sme. Call with no arguments to show the current settings.',
      parametersJsonSchema: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: [...ALERT_KINDS] },
          on: { type: 'boolean' },
          ipo_segment: { type: 'string', enum: [...IPO_SEGMENTS] }
        }
      }
    },
    run: async (args, ctx) => {
      if (args.kind && typeof args.on === 'boolean' && (ALERT_KINDS as readonly string[]).includes(args.kind)) {
        memoryStore.setAlert(ctx.phone, args.kind as AlertKind, args.on);
      }
      if (args.ipo_segment && (IPO_SEGMENTS as readonly string[]).includes(args.ipo_segment)) {
        memoryStore.setIpoSegment(ctx.phone, args.ipo_segment as IpoSegment);
      }
      return { alerts: memoryStore.alerts(ctx.phone), ipo_segment: memoryStore.ipoSegment(ctx.phone), note: 'Alerts are sent only while WhatsApp allows it (within 24 h of this person\'s last message); otherwise they wait for the next message.' };
    }
  }
];
