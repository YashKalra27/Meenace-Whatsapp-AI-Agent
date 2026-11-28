import { AgentTool } from './types.js';
import { reminderStore, parseIst, formatIst, describeWhen, Repeat } from '../reminders/store.js';
import { windowManager } from '../whatsapp/windowManager.js';

export const reminderTools: AgentTool[] = [
  {
    declaration: {
      name: 'reminder_set',
      description:
        'Set a reminder. For "in 20 minutes" style requests give in_minutes; otherwise give when_ist, the exact IST date and time worked out from the current date and time in your instructions ("1:25 am" said at 1:20 am means today). Always repeat back the "when" this returns, e.g. "today at 01:25", so a wrong day is caught.',
      parametersJsonSchema: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'What to remind them about.' },
          in_minutes: { type: 'number', description: 'Minutes from now, for relative requests.' },
          when_ist: { type: 'string', description: 'Date and time in IST, "YYYY-MM-DD HH:MM" (24-hour).' },
          repeat: { type: 'string', enum: ['none', 'daily', 'weekdays', 'weekly'], description: 'Default none.' }
        },
        required: ['text']
      }
    },
    run: async (args, ctx) => {
      const minutes = Number(args.in_minutes);
      const due = minutes > 0 ? Date.now() + Math.round(minutes * 60000) : parseIst(String(args.when_ist || ''));
      if (due === null || !isFinite(due)) return { error: 'Give in_minutes, or when_ist as "YYYY-MM-DD HH:MM" in IST.' };
      if (due < Date.now() - 60000) return { error: `That time (${formatIst(due)}) has already passed.` };
      const repeat: Repeat = ['daily', 'weekdays', 'weekly'].includes(args.repeat) ? args.repeat : 'none';
      const r = reminderStore.add(ctx.phone, String(args.text || 'Reminder'), due, repeat);
      const w = windowManager.getWindowStatus(ctx.phone);
      const windowEnds = w.isOpen ? Date.now() + w.remainingMinutes * 60000 : 0;
      return {
        set: true, id: r.id, when: describeWhen(r.due), repeat,
        delivery_note: due > windowEnds
          ? 'WhatsApp only lets Meenace message someone within 24 hours of their last message. If they have not written by then, the reminder arrives with their next message instead. Mention this briefly.'
          : undefined
      };
    }
  },
  {
    declaration: {
      name: 'reminder_list',
      description: 'Upcoming reminders, and the last ones that came due with what happened to each (sent, or held because WhatsApp\'s 24-hour window was closed). Check this before explaining why a reminder did or did not arrive; never guess.',
      parametersJsonSchema: { type: 'object', properties: {} }
    },
    run: async (_args, ctx) => ({
      upcoming: reminderStore.list(ctx.phone).map(r => ({ id: r.id, text: r.text, when: describeWhen(r.due), repeat: r.repeat })),
      recently_due: reminderStore.recentlySent(ctx.phone).map(s => ({ text: s.text, was_due: formatIst(s.due), handled_at: formatIst(s.sent), result: s.result === 'sent' ? 'sent on time' : 'held: WhatsApp window closed, delivered with the next message' }))
    })
  },
  {
    declaration: {
      name: 'reminder_cancel',
      description: 'Cancel a reminder by its id or by words in it.',
      parametersJsonSchema: { type: 'object', properties: { what: { type: 'string' } }, required: ['what'] }
    },
    run: async (args, ctx) => {
      const gone = reminderStore.cancel(ctx.phone, String(args.what || ''));
      return gone.length ? { cancelled: gone.map(r => r.text) } : { cancelled: [], note: 'No reminder matched.' };
    }
  }
];
