import { AgentTool } from './types.js';
import { kalvionRequest } from './kalvion.js';
import { preparePending, CONFIRM_TTL_MS } from '../actions/pending.js';

// Stock orders on the family's linked broker accounts (NSE cash: delivery or intraday), through Kalvion.
// Upstox and Groww accounts only. Nothing is sent until the person replies "CONFIRM <code>".

const words = (s: string) => s.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter(w => w.length > 1 && !['account', 'demat', 'the', 'in', 'my', 's'].includes(w));

// "my Groww" means the account in the speaker's own name
export function pickAccount(query: string, accounts: any[], speaker?: string): { account?: any; candidates?: string[] } {
  if (speaker && /\b(my|mine|mera|meri|mere)\b/i.test(query)) {
    const own = accounts.filter(a => words(speaker).every(w => String(a.holder || '').toLowerCase().includes(w)));
    const rest = words(query.replace(/\b(my|mine|mera|meri|mere)\b/gi, ''));
    const hit = own.filter(a => rest.every(w => `${a.label} ${a.broker}`.toLowerCase().includes(w)));
    if (hit.length === 1) return { account: hit[0] };
  }
  const want = words(query.replace(/'s\b/gi, ''));
  if (!want.length) return { candidates: accounts.map(a => a.label) };
  const scored = accounts
    .map(a => ({ a, hits: want.filter(w => `${a.label} ${a.holder} ${a.broker} ${a.id}`.toLowerCase().includes(w)).length }))
    .filter(x => x.hits === want.length);
  if (scored.length === 1) return { account: scored[0].a };
  // several match and no person was named ("Groww"): the speaker's own account, if they have exactly one there
  const namesPerson = want.some(w => accounts.some(a => String(a.holder || '').toLowerCase().split(/\s+/).includes(w)));
  if (scored.length > 1 && speaker && !namesPerson) {
    const own = scored.filter(x => words(speaker).every(w => String(x.a.holder || '').toLowerCase().includes(w)));
    if (own.length === 1) return { account: own[0].a };
  }
  return { candidates: (scored.length ? scored.map(x => x.a) : accounts).map(a => `${a.label}${a.can_order ? '' : ' (no orders yet)'}`) };
}

const inr = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`;

export const brokerTools: AgentTool[] = [
  {
    declaration: {
      name: 'stock_order_accounts',
      description: 'The linked broker accounts (whose they are, which broker) and which of them can take stock orders through Meenace.',
      parametersJsonSchema: { type: 'object', properties: {} }
    },
    run: async () => {
      const r = await kalvionRequest('GET', '/api/brokers/orders/accounts');
      return r.ok ? r.data : { error: r.error, detail: r.detail };
    }
  },
  {
    declaration: {
      name: 'stock_order_prepare',
      description:
        'Prepare a stock order (NSE, equity) on one linked broker account. It does NOT place it: Kalvion checks it (stock, price, holdings for a sell) and it returns an exact summary and a 4-digit code; the order is sent only if the person replies "CONFIRM <code>" within 5 minutes. Market orders are sent as limits 0.5% through the last price. Only Upstox and Groww accounts can take orders.',
      parametersJsonSchema: {
        type: 'object',
        properties: {
          account: { type: 'string', description: 'Whose account and broker as they said it, e.g. "my Groww", "Ravi Groww" or "Upstox".' },
          symbol: { type: 'string', description: 'NSE symbol or company name, e.g. "RELIANCE".' },
          side: { type: 'string', enum: ['BUY', 'SELL'] },
          quantity: { type: 'number', description: 'Number of shares.' },
          order_type: { type: 'string', enum: ['MARKET', 'LIMIT', 'SL'], description: 'Default MARKET.' },
          price: { type: 'number', description: 'Limit price (LIMIT and SL).' },
          trigger_price: { type: 'number', description: 'Trigger (SL only).' },
          product: { type: 'string', enum: ['DELIVERY', 'INTRADAY'], description: 'Default DELIVERY.' }
        },
        required: ['account', 'symbol', 'side', 'quantity']
      }
    },
    run: async (args, ctx) => {
      const list = await kalvionRequest('GET', '/api/brokers/orders/accounts');
      if (!list.ok) return { error: list.error, detail: list.detail };
      const { account, candidates } = pickAccount(String(args.account || ''), list.data.accounts, ctx.name);
      if (!account) return { error: 'Which account?', accounts: candidates };
      if (!account.can_order) return { error: `${account.label} can't take orders through Meenace yet (only Upstox and Groww accounts).` };
      const body = {
        account_id: account.id, symbol: String(args.symbol || ''), side: String(args.side || '').toUpperCase(), quantity: Number(args.quantity),
        order_type: String(args.order_type || 'MARKET').toUpperCase(), price: args.price ?? undefined, trigger_price: args.trigger_price ?? undefined,
        product: String(args.product || 'DELIVERY').toUpperCase()
      };
      const p = await kalvionRequest('POST', '/api/brokers/orders/preview', { body });
      if (!p.ok) return { error: p.detail || p.error };
      const o = p.data;
      const summary =
        `*${o.side} ${o.quantity} ${o.symbol}* (${o.product.toLowerCase()}) in *${o.account}*: ` +
        (o.order_type === 'SL' ? `stop-loss, trigger ₹${o.trigger_price}, limit ₹${o.price}` : `${o.asked_type === 'MARKET' ? 'market (capped limit' : 'limit'} ₹${o.price}${o.asked_type === 'MARKET' ? ')' : ''}`) +
        ` ≈ *${inr(o.value)}*` + (o.ltp ? ` · last price ₹${o.ltp}` : '');
      const action = preparePending(ctx.phone, summary, async () => {
        const r = await kalvionRequest('POST', '/api/brokers/orders', { body, timeoutMs: 45000 });
        if (!r.ok) return `❌ Not placed. ${r.detail || r.error}`;
        return `✅ Order sent: ${summary}. Order id ${(r.data.order_ids || []).join(', ') || 'not returned'}${r.data.status ? ` (${r.data.status})` : ''}. Ask me for the order status any time.`;
      });
      return {
        needs_confirmation: true, code: action.code, expires_in_minutes: CONFIRM_TTL_MS / 60000, summary, notes: o.notes,
        orders_switched_on: o.orders_enabled,
        tell_them: `Show the summary and notes, and ask them to reply "CONFIRM ${action.code}" within 5 minutes (typed or spoken), or CANCEL. Nothing is sent until then.${o.orders_enabled ? '' : ' Warn them that stock orders are currently switched off on Kalvion, so the confirmation will be refused.'}`
      };
    }
  },
  {
    declaration: {
      name: 'stock_order_cancel_prepare',
      description: 'Prepare cancelling an open stock order on an Upstox or Groww account (needs the order id, e.g. from kalvion_orders for the main Upstox account). Needs "CONFIRM <code>".',
      parametersJsonSchema: {
        type: 'object',
        properties: { account: { type: 'string' }, order_id: { type: 'string' } },
        required: ['account', 'order_id']
      }
    },
    run: async (args, ctx) => {
      const list = await kalvionRequest('GET', '/api/brokers/orders/accounts');
      if (!list.ok) return { error: list.error };
      const { account, candidates } = pickAccount(String(args.account || ''), list.data.accounts);
      if (!account) return { error: 'Which account?', accounts: candidates };
      const orderId = String(args.order_id || '').trim();
      const summary = `Cancel order ${orderId} in ${account.label}`;
      const action = preparePending(ctx.phone, summary, async () => {
        const r = await kalvionRequest('POST', '/api/brokers/orders/cancel', { body: { account_id: account.id, order_id: orderId } });
        return r.ok ? `✅ Cancel sent for order ${orderId} in ${account.label}.` : `❌ Not cancelled. ${r.detail || r.error}`;
      });
      return { needs_confirmation: true, code: action.code, summary, tell_them: `Ask them to reply "CONFIRM ${action.code}".` };
    }
  }
];
