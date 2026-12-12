import { AgentTool } from './types.js';
import { allUsers, findUsers, addMember, removeMember, normalisePhone, userByPhone } from '../users/registry.js';
import { preparePending, CONFIRM_TTL_MS } from '../actions/pending.js';
import { deliver } from '../delivery.js';
import { windowManager } from '../whatsapp/windowManager.js';

const mask = (phone: string) => `+${phone.slice(0, 2)} •••• ${phone.slice(-4)}`;

// The owner's controls over who can use Meenace (members never see these), and passing messages: the owner to
// anyone, a member to the owner only.
export const userTools: AgentTool[] = [
  {
    ownerOnly: true,
    declaration: {
      name: 'users_list',
      description: 'Everyone who can message Meenace: the owner and the members they added, and whether WhatsApp currently lets Meenace message each of them (24-hour window).',
      parametersJsonSchema: { type: 'object', properties: {} }
    },
    run: async () => ({
      users: allUsers().map(u => ({ name: u.name, role: u.role, relation: u.relation, phone: mask(u.phone), can_message_now: windowManager.isFreeformAllowed(u.phone) }))
    })
  },
  {
    declaration: {
      name: 'message_user',
      description:
        'Pass a message to another Meenace user (e.g. "tell Ravi dinner is at 9", "send Yash: come down"). The owner can message anyone; a member can message the owner only. Write the message as the sender wants it said. If WhatsApp\'s 24-hour window with them is closed, it is delivered as soon as they next message Meenace.',
      parametersJsonSchema: {
        type: 'object',
        properties: { to: { type: 'string', description: 'Their name.' }, message: { type: 'string' } },
        required: ['to', 'message']
      }
    },
    run: async (args, ctx) => {
      const reachable = (u: { phone: string; role: string }) => u.phone !== ctx.phone && (ctx.role === 'owner' || u.role === 'owner');
      const hits = findUsers(String(args.to || '')).filter(reachable);
      if (!hits.length && ctx.role !== 'owner' && findUsers(String(args.to || '')).some(u => u.phone !== ctx.phone))
        return { error: 'Members can pass messages to the owner only.', owner: allUsers().find(u => u.role === 'owner')?.name };
      if (hits.length !== 1) return { error: hits.length ? 'Which one?' : 'No Meenace user by that name.', users: allUsers().filter(reachable).map(u => u.name) };
      const text = String(args.message || '').trim();
      if (!text) return { error: 'Empty message.' };
      const result = await deliver(hits[0].phone, `📨 *Message from ${ctx.name}*\n${text}`);
      return { to: hits[0].name, result: result === 'sent' ? 'delivered now' : result === 'queued' ? 'WhatsApp did not answer; retrying every minute' : 'held: they get it when they next message Meenace (WhatsApp 24-hour rule)' };
    }
  },
  {
    ownerOnly: true,
    declaration: {
      name: 'user_add_prepare',
      description:
        'Prepare adding a person who may message Meenace. Members get the same Kalvion access as the owner (IPOs, portfolio, banks, strategies, bids and stock orders, each with their own CONFIRM) but their own memory, reminders and settings. Needs the owner\'s "CONFIRM <code>".',
      parametersJsonSchema: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          phone: { type: 'string', description: 'WhatsApp number with country code; a 10-digit Indian number is fine.' },
          relation: { type: 'string', description: 'e.g. "younger brother".' }
        },
        required: ['name', 'phone']
      }
    },
    run: async (args, ctx) => {
      const phone = normalisePhone(String(args.phone || ''));
      if (phone.length < 11 || phone.length > 15) return { error: 'That does not look like a full WhatsApp number.' };
      if (userByPhone(phone)) return { error: `${userByPhone(phone)!.name} already has access.` };
      const name = String(args.name || '').trim();
      const summary = `Give *${name}* (${mask(phone)}) full Meenace access to Kalvion`;
      const action = preparePending(ctx.phone, summary, async () => {
        const u = addMember(phone, name, args.relation);
        return `✅ ${u.name} can now message Meenace from ${mask(u.phone)}. Their memory, reminders and alerts are their own.`;
      });
      return { needs_confirmation: true, code: action.code, expires_in_minutes: CONFIRM_TTL_MS / 60000, summary, tell_them: `Ask the owner to reply "CONFIRM ${action.code}".` };
    }
  },
  {
    ownerOnly: true,
    declaration: {
      name: 'user_remove_prepare',
      description: 'Prepare removing a member\'s access to Meenace. Needs the owner\'s "CONFIRM <code>".',
      parametersJsonSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] }
    },
    run: async (args, ctx) => {
      const hits = findUsers(String(args.name || '')).filter(u => u.role === 'member');
      if (hits.length !== 1) return { error: hits.length ? 'Which one?' : 'No member by that name.' };
      const u = hits[0];
      const action = preparePending(ctx.phone, `Remove ${u.name}'s access to Meenace`, async () =>
        removeMember(u.phone) ? `✅ ${u.name} can no longer message Meenace.` : 'They were already removed.');
      return { needs_confirmation: true, code: action.code, summary: `Remove ${u.name}'s access`, tell_them: `Ask the owner to reply "CONFIRM ${action.code}".` };
    }
  }
];
