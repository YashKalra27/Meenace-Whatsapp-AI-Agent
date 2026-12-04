import { AgentTool } from './types.js';
import { kalvionRequest } from './kalvion.js';
import { deliver } from '../delivery.js';
import { splitForWhatsApp } from '../whatsapp/client.js';

// The owner's Ledger (Kalvion › Banks › Ledger): his own spreadsheet of money, expenses, IPO/equity/options earnings,
// the Balance Check and the PAN Directory. Owner only: full read and edit access, every edit saved as a new revision
// with the one before it kept, so `ledger_undo` can put it back.

const fail = (r: { ok: false; error: string; detail?: string }) => ({ error: r.error, detail: r.detail });
const sheetParam = { type: 'string', description: 'Sheet name as listed by ledger_sheets, e.g. "PAN Directory", "Expenses".' };

// One cell as a person reads it: Indian digit grouping, at most 2 decimals.
export function show(v: unknown): string {
  if (typeof v === 'number') return v.toLocaleString('en-IN', { maximumFractionDigits: 2 });
  return String(v ?? '').trim();
}

// A sheet as WhatsApp text: one line per row, each value with its column name when the sheet has a header row.
export function sheetText(d: any): string {
  const head = `📄 *${d.sheet}*${d.range ? ` (${d.range})` : ''}`;
  const cols: Record<string, string> = d.columns || {};
  const lines = (d.rows || [])
    .filter((r: any) => r.row !== d.header_row)
    .map((r: any) => {
      const named = d.header_row && r.row > d.header_row;            // titles above the header row stay plain
      const parts = Object.entries(r.cells).map(([c, v]) => (named && cols[c] ? `${cols[c]}: ${show(v)}` : show(v))).filter(Boolean);
      return `${r.row}. ${parts.join(' · ')}`;
    });
  return [head, ...(lines.length ? lines : ['(empty)'])].join('\n');
}

export const ledgerTools: AgentTool[] = [
  {
    ownerOnly: true,
    declaration: {
      name: 'ledger_sheets',
      description: "The owner's Ledger: every sheet, what it holds, its column names (by letter) and how many rows are used. Call it first whenever you aren't sure which sheet or column has the answer.",
      parametersJsonSchema: { type: 'object', properties: {} }
    },
    run: async () => {
      const r = await kalvionRequest('GET', '/api/banks/ledger/sheets');
      return r.ok ? r.data : fail(r);
    }
  },
  {
    ownerOnly: true,
    declaration: {
      name: 'ledger_read',
      description: "Read the owner's Ledger: a whole sheet, or a range like \"B5:J20\", \"5:20\" (rows) or \"C:D\" (columns). Returns each filled row with its cells by column letter (values as calculated) and the sheet's column names. formulas=true also returns how each calculated cell is built. One read of a whole sheet can answer several questions at once.",
      parametersJsonSchema: { type: 'object', properties: { sheet: sheetParam, range: { type: 'string' }, formulas: { type: 'boolean' } }, required: ['sheet'] }
    },
    run: async args => {
      const r = await kalvionRequest('GET', '/api/banks/ledger/read', { query: { sheet: args.sheet, range: args.range, formulas: args.formulas ? 'true' : undefined } });
      return r.ok ? r.data : fail(r);
    }
  },
  {
    ownerOnly: true,
    declaration: {
      name: 'ledger_search',
      description: "Search every sheet of the owner's Ledger (or one sheet) for a name, words or a number, e.g. a person's PAN (\"vatsal mittal\"), an IPO, a stock, an amount. Returns each matching row whole, with its sheet, row number and column names. Matching ignores case and word order. If no row has every word, the closest rows come back with partial=true: say which entry you found (e.g. the Directory lists only a first name) rather than claiming an exact match.",
      parametersJsonSchema: { type: 'object', properties: { query: { type: 'string' }, sheet: sheetParam }, required: ['query'] }
    },
    run: async args => {
      const r = await kalvionRequest('GET', '/api/banks/ledger/search', { query: { q: args.query, sheet: args.sheet } });
      return r.ok ? r.data : fail(r);
    }
  },
  {
    ownerOnly: true,
    declaration: {
      name: 'ledger_query',
      description: "Exact counts, totals, averages, highest/lowest and filtered lists over a sheet's entries in the owner's Ledger, worked out by Kalvion. Always use it for 'how many', 'total of', 'average', 'biggest/smallest', 'which ones had…' over many rows; never count or add up rows yourself. Entries are the numbered rows (S.No.), so titles and Total rows are left out (all_rows=true takes every row). column and where use column letters or header names (from ledger_sheets). op: count, sum, average, min, max, list. where: conditions that must all hold, op one of < > <= >= = != contains empty, value as text (numbers as digits).",
      parametersJsonSchema: {
        type: 'object',
        properties: {
          sheet: sheetParam, column: { type: 'string' }, op: { type: 'string', enum: ['count', 'sum', 'average', 'min', 'max', 'list'] },
          where: { type: 'array', items: { type: 'object', properties: { column: { type: 'string' }, op: { type: 'string' }, value: { type: 'string' } }, required: ['column', 'op'] } },
          all_rows: { type: 'boolean' }
        },
        required: ['sheet', 'op']
      }
    },
    run: async args => {
      const r = await kalvionRequest('POST', '/api/banks/ledger/query', { body: { sheet: args.sheet, column: args.column, op: args.op, where: args.where || [], all_rows: !!args.all_rows } });
      return r.ok ? r.data : fail(r);
    }
  },
  {
    ownerOnly: true,
    declaration: {
      name: 'ledger_print',
      description: "Send the owner a sheet of his Ledger (or a range of it) on WhatsApp exactly as it is: every row in order, one line per row, values with their column names, split into as many messages as needed. Use whenever he asks to print, show, list or send a sheet or its contents. The rows are sent by the tool itself: afterwards reply with one short line only, without repeating them.",
      parametersJsonSchema: { type: 'object', properties: { sheet: sheetParam, range: { type: 'string' } }, required: ['sheet'] }
    },
    run: async (args, ctx) => {
      const r = await kalvionRequest('GET', '/api/banks/ledger/read', { query: { sheet: args.sheet, range: args.range } });
      if (!r.ok) return fail(r);
      const text = sheetText({ ...r.data, range: args.range });
      await deliver(ctx.phone, text);                       // split between rows into as many messages as needed
      return { sent_messages: splitForWhatsApp(text).length, rows: (r.data.rows || []).length, sheet: r.data.sheet, note: 'Already sent to him. Reply with one short line; do not repeat the rows.' };
    }
  },
  {
    ownerOnly: true,
    declaration: {
      name: 'ledger_edit',
      description: "Change cells in the owner's Ledger. Each edit: sheet, cell (like \"J19\"), and one of number (a numeric value), text (plain text, or a formula starting with \"=\" such as \"=SUM(J5:J19)\") or clear=true (empty the cell). Each cell keeps its look; every total that depends on it is recalculated. Returns each cell's value before and after, and undo_with_rev for ledger_undo.",
      parametersJsonSchema: {
        type: 'object',
        properties: {
          edits: { type: 'array', items: { type: 'object', properties: { sheet: sheetParam, cell: { type: 'string' }, number: { type: 'number' }, text: { type: 'string' }, clear: { type: 'boolean' } }, required: ['sheet', 'cell'] } },
          note: { type: 'string', description: 'A few words on what this change is, for the Ledger history.' }
        },
        required: ['edits']
      }
    },
    run: async args => {
      const edits = (args.edits || []).map((e: any) => {
        const value = e.clear ? null : typeof e.number === 'number' ? e.number : e.text !== undefined ? String(e.text) : undefined;
        return { sheet: e.sheet, cell: e.cell, value };
      });
      const empty = edits.filter((e: any) => e.value === undefined);
      if (empty.length) return { error: `Give number, text or clear for ${empty.map((e: any) => e.cell).join(', ')}.` };
      const r = await kalvionRequest('POST', '/api/banks/ledger/cells', { body: { edits, note: args.note || '' }, timeoutMs: 60000 });
      return r.ok ? r.data : fail(r);
    }
  },
  {
    ownerOnly: true,
    declaration: {
      name: 'ledger_rows',
      description: "Insert empty rows into, or delete rows from, a sheet of the owner's Ledger, like Excel: every formula on every sheet that points below moves with them (ranges grow or shrink), and new rows take the look of the row above. op insert: the new rows go before row `row`. op delete: removes `count` rows starting at `row`. Returns undo_with_rev.",
      parametersJsonSchema: { type: 'object', properties: { sheet: sheetParam, op: { type: 'string', enum: ['insert', 'delete'] }, row: { type: 'number' }, count: { type: 'number' }, note: { type: 'string' } }, required: ['sheet', 'op', 'row'] }
    },
    run: async args => {
      const r = await kalvionRequest('POST', '/api/banks/ledger/rows', { body: { sheet: args.sheet, op: args.op, row: Math.round(args.row), count: Math.round(args.count || 1), note: args.note || '' }, timeoutMs: 60000 });
      return r.ok ? r.data : fail(r);
    }
  },
  {
    ownerOnly: true,
    declaration: {
      name: 'ledger_undo',
      description: "Undo one change to the owner's Ledger: puts it back exactly as it was before revision `rev` (the undo_with_rev an edit returned). Refuses if the Ledger changed again since, unless force=true (which also drops those later changes; only with his clear OK).",
      parametersJsonSchema: { type: 'object', properties: { rev: { type: 'number' }, force: { type: 'boolean' } }, required: ['rev'] }
    },
    run: async args => {
      const r = await kalvionRequest('POST', '/api/banks/ledger/undo', { body: { rev: Math.round(args.rev), force: !!args.force } });
      return r.ok ? { undone: true, ...r.data } : fail(r);
    }
  },
  {
    ownerOnly: true,
    declaration: {
      name: 'ledger_set_balances',
      description: "For the monthly ledger update: set the Balance Check rows only the owner can tell (like a family member's or a minor's bank balance), for that month. balances maps the row name (as ledger_month lists it) to the amount; null goes back to the value already in the Ledger. Returns the new Balance Check and difference.",
      parametersJsonSchema: { type: 'object', properties: { month: { type: 'string', description: 'YYYY-MM' }, balances: { type: 'object', description: 'e.g. {"Nana DBS Balance": 15000}' } }, required: ['month', 'balances'] }
    },
    run: async args => {
      const r = await kalvionRequest('PUT', '/api/banks/ledger/month/balances', { body: { month: args.month, balances: args.balances }, timeoutMs: 60000 });
      return r.ok ? r.data : fail(r);
    }
  }
];
