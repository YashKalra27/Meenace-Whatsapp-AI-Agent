import { AgentTool } from './types.js';
import { kalvionRequest } from './kalvion.js';
import { findIpo } from './desk.js';

// The Sauda ledger (Kalvion › IPOs › Sauda ledger): the owner's own grey-market deals. On 14 Dec 2026 "4300 shares sold
// @1.7, FIBE, add this to the Sauda tab" was sent three times and Meenace took it for the EQUITY sheet each time.
// Since 28 Dec 2026 Kalvion settles each deal against the listing price, per broker (backend/kalvion/ipo/sauda.py).
const KIND: Record<string, string> = { kostak: 'Fixed rate per application', subject_to_sauda: 'Subject to allotment', shares: 'Shares sold' };
const FIELDS = ['ipo_id', 'ipo_name', 'kind', 'unit', 'shares', 'counterparty', 'applications', 'allotted_apps', 'allotted_shares', 'rejected_apps', 'on_rejection', 'penalty_shares', 'listing_price', 'accounts',
  'category', 'rate', 'deal_date', 'status', 'received', 'notes'] as const;
const istToday = () => new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
const inr = (v: number) => `₹${Math.abs(v).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
/** Plus is to collect from the broker, minus is to give him. */
export const direction = (v: number | null | undefined, who = 'the broker') => (v === null || v === undefined ? undefined : v > 0 ? `collect ${inr(v)} from ${who}` : v < 0 ? `give ${inr(v)} to ${who}` : 'nothing either way');

export const view = (d: any) => {
  const v = d.value || {}, per = d.kind === 'shares' || d.unit === 'share' ? 'share' : d.unit === 'lot' ? 'lot' : 'application', who = d.counterparty || 'the broker';
  return {
    id: d.id, ipo: d.ipo_name, broker: d.counterparty || 'not named: ask him', type: KIND[d.kind] || d.kind, category: d.kind === 'shares' ? undefined : d.category || undefined,
    quantity: d.kind === 'shares' ? `${d.shares} shares` : `${d.applications} application${d.applications === 1 ? '' : 's'}${(v.allotted_apps ?? d.allotted_apps) != null ? `, ${v.allotted_apps ?? d.allotted_apps} allotted` : ''}${d.rejected_apps ? `, ${d.rejected_apps} rejected` : ''}`,
    allotment: v.allotted_from ? `${v.allotted_shares != null ? `${v.allotted_shares} shares, ` : ''}${v.allotted_from === 'IPO Premium' ? 'read from IPO Premium' : v.allotted_from}${v.allotted_names?.length ? ` (${v.allotted_names.join(', ')})` : ''}` : undefined,
    ask_him: v.choose_accounts ? 'which family accounts were sold in this deal; save them with accounts' : undefined,
    rate: `₹${d.rate} per ${per}`, date: d.deal_date, listing_day: d.listing_day || undefined, status: d.status,
    result: direction(v.net, who),
    estimate_if_it_lists_at_todays_gmp: v.estimate === null || v.estimate === undefined ? undefined : `${direction(v.estimate, who)} (GMP ₹${v.estimate_gmp})`,
    how_worked_out: v.net === null || v.net === undefined || d.status === 'cancelled' ? undefined
      : `rate ${v.premium < 0 ? '-' : ''}${inr(v.premium)}${v.shares ? `, minus ${v.shares} shares${v.penalty_shares ? ` (${v.penalty_shares} of them rejection penalty)` : ''} x ₹${v.gain_per_share} (listed at ₹${v.listing_price}, issue price ₹${v.issue_price})` : ', no shares to pass on'}`,
    settled_so_far: d.received ? direction(d.received, who)?.replace('collect', 'received').replace('give', 'paid') : undefined,
    still_to_settle: d.status === 'open' ? direction(v.pending, who) : undefined,
    waiting_for: v.needs?.length ? v.needs : undefined, on_rejection: d.kind === 'shares' ? undefined : d.on_rejection === 'none' ? 'a rejected application is cancelled, no penalty' : 'penalty shares', notes: d.notes || undefined
  };
};
const brokerView = (b: any) => ({ broker: b.broker, open_deals: b.open, to_settle_now: direction(b.to_settle, b.broker),
  estimate_for_deals_still_waiting: b.waiting ? `${direction(b.estimate, b.broker)} at today's GMP (${b.waiting} waiting${b.unpriced ? `, ${b.unpriced} of them not in this figure: no allotment or GMP yet` : ''})` : undefined });
const fail = (r: { ok: false; error: string; detail?: string }) => ({ error: r.error, detail: r.detail });

export const saudaTools: AgentTool[] = [
  {
    ownerOnly: true,
    declaration: {
      name: 'sauda_list',
      description: "The owner's Sauda ledger (Kalvion › IPOs › Sauda ledger): every grey-market deal (shares sold at a premium, fixed rates per application, subject-to deals), what each comes to at the listing price, and how much is to collect from or give to each broker (Sanjeev, Ajay). This is NOT a sheet of the Ledger spreadsheet.",
      parametersJsonSchema: { type: 'object', properties: { broker: { type: 'string', enum: ['Sanjeev', 'Ajay'], description: 'Only this broker.' }, ipo: { type: 'string', description: 'Only this IPO.' }, open_only: { type: 'boolean' } } }
    },
    run: async args => {
      const r = await kalvionRequest('GET', '/api/ipo/sauda');
      if (!r.ok) return fail(r);
      const words = String(args.ipo || '').toLowerCase().split(/\s+/).filter(Boolean);
      const deals = r.data.deals.filter((d: any) => (!args.broker || d.counterparty === args.broker) && (!args.open_only || d.status === 'open') && words.every(w => d.ipo_name.toLowerCase().includes(w)));
      return { totals: r.data.totals, brokers: (r.data.brokers || []).filter((b: any) => !args.broker || b.broker === args.broker).map(brokerView), brokers_cover: 'all open deals', deals: deals.map(view) };
    }
  },
  {
    ownerOnly: true,
    declaration: {
      name: 'sauda_save',
      description:
        'Add a grey-market deal to the Sauda ledger, or change one (pass id). "4300 shares of Fibe sold to Ajay @1.7" = kind shares, shares 4300, rate 1.7, broker Ajay. "3 mini of X at 300" or "fix 300" = kind kostak, applications 3, rate 300, category Retail. "2 BHNI X st 10" = kind subject_to_sauda, unit share, rate 10, category bHNI. A deal has no buy price: never ask for one. Needed: the IPO, the quantity, the rate and the broker (Sanjeev or Ajay); save as soon as those are known (today unless a date is given) and don\'t ask for the rest. Allotments are read from IPO Premium by themselves: give allotted_apps only when he states it, and rejected_apps only when he says an application was rejected. Money changed hands: id with settled_amount, and status settled when nothing is left.',
      parametersJsonSchema: {
        type: 'object',
        properties: {
          id: { type: 'number', description: 'Only to change an existing deal (from sauda_list).' },
          ipo: { type: 'string', description: 'IPO name, as said.' },
          kind: { type: 'string', enum: ['kostak', 'subject_to_sauda', 'shares'], description: 'shares: a number of shares sold at a premium. kostak: a fixed rate per application (fix, mini, BHNI rate), paid whatever the allotment. subject_to_sauda: paid only if allotted (S2, ST, sub to).' },
          broker: { type: 'string', enum: ['Sanjeev', 'Ajay'], description: 'Who bought it.' },
          shares: { type: 'number' }, applications: { type: 'number' },
          rate: { type: 'number', description: 'Rupees, per share, application or lot.' },
          unit: { type: 'string', enum: ['share', 'application', 'lot'], description: 'Only for subject_to_sauda: what the rate is per. A few rupees is per share; thousands per application, or per lot if he says so.' },
          category: { type: 'string', enum: ['Retail', 'sHNI', 'bHNI'], description: 'The size of application. Mini is Retail.' },
          accounts: { type: 'array', items: { type: 'string' }, description: 'Family account names sold in this deal, only when he names them (some of the applications, or split between brokers). As many as applications.' },
          allotted_apps: { type: 'number', description: 'Only if he states it: how many of the applications got an allotment. Otherwise Kalvion reads it from IPO Premium.' },
          allotted_shares: { type: 'number', description: 'Total shares allotted, only if he gives a number.' },
          rejected_apps: { type: 'number', description: 'How many were rejected (a technical rejection, not a missed allotment).' },
          on_rejection: { type: 'string', enum: ['average', 'none'], description: 'none only when the deal says no average share or "no maal no vyaj" on rejection.' },
          penalty_shares: { type: 'number', description: 'Only if the broker and he agreed a figure.' },
          listing_price: { type: 'number', description: 'Only if they settled at another price than the exchange listing price.' },
          deal_date: { type: 'string', description: 'YYYY-MM-DD' }, status: { type: 'string', enum: ['open', 'settled', 'cancelled'] },
          settled_amount: { type: 'number', description: 'Rupees settled so far in all: plus if he received it from the broker, minus if he paid it.' }, notes: { type: 'string' }
        }
      }
    },
    run: async args => {
      const all = await kalvionRequest('GET', '/api/ipo/sauda');
      if (!all.ok) return fail(all);
      const old = args.id ? all.data.deals.find((d: any) => d.id === Number(args.id)) : null;
      if (args.id && !old) return { error: `There is no deal ${args.id}.`, deals: all.data.deals.map(view) };
      const said: any = { ...args, counterparty: args.broker, received: args.settled_amount };
      const given = Object.fromEntries(FIELDS.filter(f => said[f] !== undefined && said[f] !== null).map(f => [f, said[f]]));
      const body: any = old
        ? { ...Object.fromEntries(FIELDS.map(f => [f, old[f] ?? null])), ...given }
        : { kind: args.shares ? 'shares' : 'kostak', applications: 1, category: 'Retail', deal_date: istToday(), status: 'open', ...given };
      if (args.accounts?.length) {
        const fam = await kalvionRequest('GET', '/api/ipo/accounts');
        if (!fam.ok) return fail(fam);
        const names = fam.data.map((a: any) => a.name), hits = args.accounts.map((w: any) => fam.data.filter((a: any) => a.name.toLowerCase().includes(String(w).toLowerCase().trim())));
        if (hits.some((h: any[]) => h.length !== 1)) return { error: 'Which accounts? Each name must match one family account.', accounts: names };
        body.accounts = [...new Set(hits.map((h: any[]) => h[0].ext_id))];
        if (body.accounts.length !== body.applications) return { error: `The deal has ${body.applications} applications, but ${body.accounts.length} accounts were named.`, accounts: names };
      }
      if (args.ipo) {
        // linked to the IPO on the desk when it is known there, so the deal can be settled at the listing price
        const list = await kalvionRequest('GET', '/api/ipo/list', { timeoutMs: 60000 });
        const { row, candidates } = list.ok ? findIpo(args.ipo, list.data.ipos) : { row: undefined, candidates: undefined };
        if (!row && candidates && candidates.length > 1) return { error: 'Which IPO?', candidates };
        body.ipo_id = row?.id ?? null;
        body.ipo_name = row?.name ?? String(args.ipo).trim();
      }
      if (!body.ipo_name) return { error: 'Which IPO is the deal in?' };
      if (body.kind === 'shares' && !body.shares) return { error: 'How many shares were sold?' };
      if (body.rate === undefined || body.rate === null) return { error: `What was the rate per ${body.kind === 'shares' ? 'share' : 'application'}?` };
      if (!body.counterparty) return { error: 'Which broker was it sold to, Sanjeev or Ajay?' };
      if (!old) {
        const same = all.data.deals.find((d: any) => d.status !== 'cancelled' && d.ipo_name === body.ipo_name && d.kind === body.kind && d.rate === body.rate && d.deal_date === body.deal_date &&
          (d.kind === 'shares' ? d.shares === body.shares : d.applications === body.applications && (d.category || 'Retail') === body.category) && (d.counterparty || null) === (body.counterparty || null));
        if (same) return { already_recorded: view(same), note: 'The same deal is already in the Sauda ledger, so it was not added again. Say so.' };
      }
      const r = await kalvionRequest(old ? 'PUT' : 'POST', old ? `/api/ipo/sauda/${old.id}` : '/api/ipo/sauda', { body });
      if (!r.ok) return fail(r);
      return { saved: view(r.data), before: old ? view(old) : undefined, on_the_ipo_desk: r.data.ipo_id ? true : 'No IPO of that name on the desk, so the name was kept as said, and it cannot be settled by itself: he has to give the listing price, or the right name.', where: 'Kalvion › IPOs › Sauda ledger' };
    }
  },
  {
    ownerOnly: true,
    declaration: {
      name: 'sauda_delete',
      description: 'Remove a deal from the Sauda ledger by its id (from sauda_list). Only when the owner asks to delete it; a deal that fell through is status cancelled instead. Say what was removed.',
      parametersJsonSchema: { type: 'object', properties: { id: { type: 'number' } }, required: ['id'] }
    },
    run: async args => {
      const all = await kalvionRequest('GET', '/api/ipo/sauda');
      if (!all.ok) return fail(all);
      const old = all.data.deals.find((d: any) => d.id === Number(args.id));
      if (!old) return { error: `There is no deal ${args.id}.`, deals: all.data.deals.map(view) };
      const r = await kalvionRequest('DELETE', `/api/ipo/sauda/${old.id}`);
      return r.ok ? { removed: view(old), note: 'It can be added again with sauda_save if this was a mistake.' } : fail(r);
    }
  }
];
