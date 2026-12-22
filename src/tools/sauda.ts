import { AgentTool } from './types.js';
import { kalvionRequest } from './kalvion.js';
import { findIpo } from './desk.js';

// The Sauda ledger (Kalvion › IPOs › Sauda ledger): the owner's own grey-market deals. On 14 Dec 2026 "4300 shares sold
// @1.7, FIBE, add this to the Sauda tab" was sent three times and Meenace took it for the EQUITY sheet each time.
const KIND: Record<string, string> = { kostak: 'Kostak', subject_to_sauda: 'Subject to sauda', shares: 'Shares sold' };
const FIELDS = ['ipo_id', 'ipo_name', 'kind', 'shares', 'counterparty', 'applications', 'allotted_apps', 'category', 'rate', 'deal_date', 'status', 'received', 'notes'] as const;
const istToday = () => new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);

const view = (d: any) => ({
  id: d.id, ipo: d.ipo_name, type: KIND[d.kind] || d.kind,
  quantity: d.kind === 'shares' ? `${d.shares} shares` : `${d.applications} application${d.applications === 1 ? '' : 's'}${d.allotted_apps != null ? `, ${d.allotted_apps} allotted` : ''}`,
  rate: d.kind === 'shares' ? `₹${d.rate} per share` : `₹${d.rate} per application`,
  with: d.counterparty || undefined, date: d.deal_date, status: d.status, expected: d.value?.expected, received: d.received ?? 0, pending: d.value?.pending,
  compared_with_selling_at_listing: d.value?.vs_listing ?? undefined, notes: d.notes || undefined
});
const fail = (r: { ok: false; error: string; detail?: string }) => ({ error: r.error, detail: r.detail });

export const saudaTools: AgentTool[] = [
  {
    ownerOnly: true,
    declaration: {
      name: 'sauda_list',
      description: "The owner's Sauda ledger (Kalvion › IPOs › Sauda ledger): grey-market deals (kostak, subject to sauda, shares sold at a premium) with what is expected, received and still pending. This is NOT a sheet of the Ledger spreadsheet.",
      parametersJsonSchema: { type: 'object', properties: {} }
    },
    run: async () => {
      const r = await kalvionRequest('GET', '/api/ipo/sauda');
      return r.ok ? { totals: r.data.totals, deals: r.data.deals.map(view) } : fail(r);
    }
  },
  {
    ownerOnly: true,
    declaration: {
      name: 'sauda_save',
      description:
        'Add a grey-market deal to the Sauda ledger, or change one (pass id). "4300 shares sold @1.7 FIBE" = kind shares, shares 4300, rate 1.7. "3 kostak of X at 1500" = kind kostak, applications 3, rate 1500. A deal has no buy price: never ask for one. Needed: the IPO, the quantity and the rate; save as soon as those are known (today unless a date is given) and don\'t ask for the rest. To settle: id, status settled, received.',
      parametersJsonSchema: {
        type: 'object',
        properties: {
          id: { type: 'number', description: 'Only to change an existing deal (from sauda_list).' },
          ipo: { type: 'string', description: 'IPO name, as said.' },
          kind: { type: 'string', enum: ['kostak', 'subject_to_sauda', 'shares'], description: 'shares when a number of shares was sold; the other two are per application.' },
          shares: { type: 'number' }, applications: { type: 'number' },
          rate: { type: 'number', description: 'Rupees per share (shares) or per application (kostak, subject_to_sauda).' },
          counterparty: { type: 'string' }, category: { type: 'string', enum: ['Retail', 'sHNI', 'bHNI'] }, allotted_apps: { type: 'number' },
          deal_date: { type: 'string', description: 'YYYY-MM-DD' }, status: { type: 'string', enum: ['open', 'settled', 'cancelled'] },
          received: { type: 'number', description: 'Rupees received so far.' }, notes: { type: 'string' }
        }
      }
    },
    run: async args => {
      const all = await kalvionRequest('GET', '/api/ipo/sauda');
      if (!all.ok) return fail(all);
      const old = args.id ? all.data.deals.find((d: any) => d.id === Number(args.id)) : null;
      if (args.id && !old) return { error: `There is no deal ${args.id}.`, deals: all.data.deals.map(view) };
      const given = Object.fromEntries(FIELDS.filter(f => args[f] !== undefined && args[f] !== null).map(f => [f, args[f]]));
      const body: any = old
        ? { ...Object.fromEntries(FIELDS.map(f => [f, old[f] ?? null])), ...given }
        : { kind: args.shares ? 'shares' : 'kostak', applications: 1, deal_date: istToday(), status: 'open', ...given };
      if (args.ipo) {
        // linked to the IPO on the desk when it is known there, so the deal can be compared with the listing
        const list = await kalvionRequest('GET', '/api/ipo/list', { timeoutMs: 60000 });
        const { row, candidates } = list.ok ? findIpo(args.ipo, list.data.ipos) : { row: undefined, candidates: undefined };
        if (!row && candidates && candidates.length > 1) return { error: 'Which IPO?', candidates };
        body.ipo_id = row?.id ?? null;
        body.ipo_name = row?.name ?? String(args.ipo).trim();
      }
      if (!body.ipo_name) return { error: 'Which IPO is the deal in?' };
      if (body.kind === 'shares' && !body.shares) return { error: 'How many shares were sold?' };
      if (body.rate === undefined || body.rate === null) return { error: `What was the rate per ${body.kind === 'shares' ? 'share' : 'application'}?` };
      if (!old) {
        const same = all.data.deals.find((d: any) => d.status !== 'cancelled' && d.ipo_name === body.ipo_name && d.kind === body.kind && d.rate === body.rate && d.deal_date === body.deal_date &&
          (d.kind === 'shares' ? d.shares === body.shares : d.applications === body.applications) && (d.counterparty || null) === (body.counterparty || null));
        if (same) return { already_recorded: view(same), note: 'The same deal is already in the Sauda ledger, so it was not added again. Say so.' };
      }
      const r = await kalvionRequest(old ? 'PUT' : 'POST', old ? `/api/ipo/sauda/${old.id}` : '/api/ipo/sauda', { body });
      if (!r.ok) return fail(r);
      return { saved: view(r.data), before: old ? view(old) : undefined, on_the_ipo_desk: r.data.ipo_id ? true : 'No IPO of that name on the desk, so the name was kept as said.', where: 'Kalvion › IPOs › Sauda ledger' };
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
