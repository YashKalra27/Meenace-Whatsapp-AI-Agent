import { AgentTool } from './types.js';
import { reminderStore, parseIst, formatIst, Repeat } from '../reminders/store.js';
import { windowManager } from '../whatsapp/windowManager.js';

const OWNER = () => (process.env.OWNER_PHONE || '').replace(/[^0-9]/g, '');

export const reminderTools: AgentTool[] = [
  {
    declaration: {
      name: 'reminder_set',
      description:
        'Set a reminder for the owner. Work out the exact IST date and time from what they said and the current time (e.g. "in 20 minutes", "tomorrow 9am", "every weekday at 9:10"). Meenace messages them at that time.',
      parametersJsonSchema: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'What to remind them about.' },
          when_ist: { type: 'string', description: 'Date and time in IST, "YYYY-MM-DD HH:MM" (24-hour).' },
          repeat: { type: 'string', enum: ['none', 'daily', 'weekdays', 'weekly'], description: 'Default none.' }
        },
        required: ['text', 'when_ist']
      }
    },
    run: async args => {
      const due = parseIst(String(args.when_ist || ''));
      if (due === null) return { error: 'Give the time as "YYYY-MM-DD HH:MM" in IST.' };
      if (due < Date.now() - 60000) return { error: `That time (${formatIst(due)}) has already passed.` };
      const repeat: Repeat = ['daily', 'weekdays', 'weekly'].includes(args.repeat) ? args.repeat : 'none';
      const r = reminderStore.add(String(args.text || 'Reminder'), due, repeat);
      const w = windowManager.getWindowStatus(OWNER());
      const windowEnds = w.isOpen ? Date.now() + w.remainingMinutes * 60000 : 0;
      return {
        set: true, id: r.id, when: formatIst(r.due), repeat,
        delivery_note: due > windowEnds
          ? 'WhatsApp only lets Meenace message the owner within 24 hours of their last message. If they have not written by then, the reminder is delivered with the next reply instead. Mention this briefly.'
          : undefined
      };
    }
  },
  {
    declaration: {
      name: 'reminder_list',
      description: "The owner's upcoming reminders.",
      parametersJsonSchema: { type: 'object', properties: {} }
    },
    run: async () => ({ reminders: reminderStore.list().map(r => ({ id: r.id, text: r.text, when: formatIst(r.due), repeat: r.repeat })) })
  },
  {
    declaration: {
      name: 'reminder_cancel',
      description: 'Cancel a reminder by its id or by words in it.',
      parametersJsonSchema: { type: 'object', properties: { what: { type: 'string' } }, required: ['what'] }
    },
    run: async args => {
      const gone = reminderStore.cancel(String(args.what || ''));
      return gone.length ? { cancelled: gone.map(r => r.text) } : { cancelled: [], note: 'No reminder matched.' };
    }
  }
];
