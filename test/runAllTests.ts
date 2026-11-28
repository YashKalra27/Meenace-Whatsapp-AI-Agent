import http from 'http';
import { AddressInfo } from 'net';

// Configure before the modules load: they read the environment at import time
const OWNER = '919800000001';
process.env.NODE_ENV = 'test';
process.env.OWNER_PHONE = `+${OWNER}`;
process.env.SIMULATION_MODE = 'true';
process.env.GEMINI_API_KEY = '';
delete process.env.KALVION_URL;
delete process.env.KALVION_API_TOKEN;

const { windowManager } = await import('../src/whatsapp/windowManager.js');
const { splitForWhatsApp } = await import('../src/whatsapp/client.js');
const { conversationStore } = await import('../src/conversation/store.js');
const { agentTools, executeTool } = await import('../src/tools/index.js');
const { kalvionGet } = await import('../src/tools/kalvion.js');
const { istNow } = await import('../src/tools/core.js');
const { processWithAgent, NOT_CONFIGURED_REPLY, toWhatsApp } = await import('../src/agent/gemini.js');
const { handleInboundMessage } = await import('../src/server.js');
const { webhookLogger } = await import('../src/logger/webhookLogger.js');
const { memoryStore } = await import('../src/memory/store.js');
const { reminderStore, parseIst, nextOccurrence } = await import('../src/reminders/store.js');
const { preparePending, confirmPending } = await import('../src/actions/pending.js');
const { isPrivateAddress, parseRss, htmlToText } = await import('../src/tools/web.js');
const { findIpo, freshness } = await import('../src/tools/desk.js');
const { runIpoEvents, runReminders, formatEvents } = await import('../src/scheduler.js');
const { memoryBlock } = await import('../src/agent/prompt.js');

let passed = 0;
let failed = 0;

function assert(condition: boolean, testName: string, extra = '') {
  if (condition) {
    passed++;
    console.log(`  ✅ PASS: ${testName}`);
  } else {
    failed++;
    console.error(`  ❌ FAIL: ${testName} ${extra}`);
  }
}

// -------------------------------------------------------------------------
console.log('\n📋 Suite 1: 24-Hour Meta Service Window');
windowManager.recordCustomerInbound(OWNER);
const window = windowManager.getWindowStatus(OWNER);
assert(window.isOpen, 'Inbound message opens the 24h window');
assert(window.remainingMinutes > 1430, 'Window lasts about 24 hours');

// -------------------------------------------------------------------------
console.log('\n📋 Suite 2: Conversation Store');
conversationStore.append(OWNER, 'user', 'first');
conversationStore.append(OWNER, 'assistant', 'second');
assert(conversationStore.recent(`+${OWNER}`, 10).length === 2, 'History is keyed by digits, whatever the formatting');
assert(conversationStore.recent(OWNER, 1)[0].text === 'second', 'recent() returns the latest messages');
for (let i = 0; i < 60; i++) conversationStore.append(OWNER, 'user', `m${i}`);
assert(conversationStore.recent(OWNER, 100).length === 50, 'History is capped at 50 messages');
conversationStore.clear(OWNER);
assert(conversationStore.recent(OWNER, 10).length === 0, 'clear() forgets the conversation');

// -------------------------------------------------------------------------
console.log('\n📋 Suite 3: WhatsApp Message Splitting');
assert(splitForWhatsApp('short').length === 1, 'Short text stays one message');
const long = Array.from({ length: 300 }, (_, i) => `Line ${i} with some text to fill it out`).join('\n');
const chunks = splitForWhatsApp(long);
assert(chunks.length > 1 && chunks.every(c => c.length <= 4096), `Long text splits under 4096 chars (${chunks.length} parts)`);
assert(chunks.join('\n') === long, 'Splitting on line breaks loses nothing');

// -------------------------------------------------------------------------
console.log('\n📋 Suite 4: Tool Registry & IST Clock');
const names = agentTools.map(t => t.declaration.name || '');
assert(new Set(names).size === names.length, `Tool names are unique (${names.length} tools)`);
assert(names.every(n => /^[a-z0-9_]+$/.test(n)), 'Tool names are snake_case');
const unknown: any = await executeTool('no_such_tool', {});
assert(typeof unknown?.error === 'string', 'Unknown tool returns an error instead of throwing');
const wedMorning = istNow(new Date('2026-11-11T05:00:00Z'));
assert(wedMorning.time === '10:30' && wedMorning.weekday === 'Wednesday', 'UTC converts to IST');
assert(wedMorning.nseRegularSessionOpen, 'Session open at 10:30 IST on a weekday');
assert(!istNow(new Date('2026-11-14T05:00:00Z')).nseRegularSessionOpen, 'Session closed on Saturday');
assert(!istNow(new Date('2026-11-11T10:05:00Z')).nseRegularSessionOpen, 'Session closed after 15:30 IST');

// -------------------------------------------------------------------------
console.log('\n📋 Suite 5: Kalvion Client');
const notConnected: any = await kalvionGet('/api/market/indices');
assert(/not connected/.test(notConnected?.error || ''), 'Clear error when Kalvion is not configured');

const seen: Array<{ url: string; auth?: string; method?: string; body?: string }> = [];
const nowS = Date.now() / 1000;
let events = [{ id: 7, at: nowS, kind: 'gmp', title: 'Old move', body: '' }];
const IPOS = [
  { id: 11, name: 'Airpro Technology India Ltd', status: 'open', price_low: 99, price_high: 99, lot_size: 1200, gmp: 3, gmp_at: '2026-11-28', gmp_source: 'list', subscription: 0.8 },
  { id: 12, name: 'Mahanadi Coalfields', status: 'listed', price_low: 129, price_high: 136, lot_size: 110, listing: '2026-11-27', last_gmp: 0.7, listing_price: 133.15, listing_gain_pct: -2.1, quote: { symbol: 'MAHACOAL', ltp: 132.5 } }
];
const fakeKalvion = http.createServer((req, res) => {
  let body = '';
  req.on('data', c => (body += c));
  req.on('end', () => {
    seen.push({ url: req.url || '', auth: req.headers.authorization, method: req.method, body });
    const json = (code: number, data: unknown) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    const u = req.url || '';
    if (u.startsWith('/api/account/positions')) return json(503, { detail: 'Upstox token expired' });
    if (u.startsWith('/api/watchlist')) return json(200, { items: 'x'.repeat(20000) });
    if (u.startsWith('/api/ipo/list')) return json(200, { ipos: IPOS });
    if (u.startsWith('/api/ipo/status')) return json(200, { paired: true, last_capture: { at: nowS - 300 }, last_sync: nowS - 600 });
    if (u.startsWith('/api/ipo/sync')) return json(200, { paired: true, last_capture: { at: nowS - 5 } });
    if (u.startsWith('/api/ipo/events')) return json(200, events);
    if (u.startsWith('/api/ipo/apply') && req.method === 'GET')
      return json(200, { ipos: [{ ipo_id: 11, name: 'Airpro Technology India Ltd', bid_by: [], categories: [{ id: 301, label: 'Retail', price_min: 99, price_max: 99, lots: [1, 2], qty_per_lot: 1200 }] }],
        accounts: [{ ext_id: 1, name: 'Yash Kalra' }, { ext_id: 2, name: 'Asha Kalra' }] });
    if (u.startsWith('/api/ipo/apply') && req.method === 'POST') return json(200, { jobs: [1] });
    json(200, [{ name: 'NIFTY 50', ltp: 25000 }]);
  });
});
await new Promise<void>(resolve => fakeKalvion.listen(0, '127.0.0.1', resolve));
process.env.KALVION_URL = `http://127.0.0.1:${(fakeKalvion.address() as AddressInfo).port}/`;
process.env.KALVION_API_TOKEN = 'test-token';

const indices: any = await executeTool('kalvion_market_indices', {});
assert(indices?.[0]?.ltp === 25000, 'Tool returns Kalvion JSON');
assert(seen[0]?.auth === 'Bearer test-token', 'Sends KALVION_API_TOKEN as a bearer');
await executeTool('kalvion_search_instruments', { query: 'HDFC Bank' });
assert(seen[1]?.url === '/api/instruments/search?q=HDFC+Bank&limit=10', 'Builds query parameters', seen[1]?.url);
await executeTool('kalvion_bots', { host: 'ec2/mumbai' });
assert(seen[2]?.url === '/api/remote/ec2%2Fmumbai/bots', 'Encodes the host name in the path', seen[2]?.url);
const failedCall: any = await executeTool('kalvion_positions', {});
assert(/HTTP 503/.test(failedCall?.error || '') && /expired/.test(failedCall?.detail || ''), 'HTTP errors come back with Kalvion\'s detail');
const big: any = await executeTool('kalvion_watchlist', {});
assert(big?.truncated === true && big.data.length === 12000, 'Large replies are truncated for the model');

// -------------------------------------------------------------------------
console.log('\n📋 Suite 5b: IPO Desk Tools');
const overview: any = await executeTool('kalvion_ipo_overview', {});
assert(overview?.open_now?.[0]?.expected_profit_per_lot === 3600, 'Expected profit per lot = GMP × lot size');
assert(overview?.recently_listed?.[0]?.listing_gain_per_lot === Math.round((133.15 - 136) * 110), 'Listing gain per lot for listed IPOs');
assert(overview?.data_freshness?.minutes_ago === 5 && overview.data_freshness.stale === false, 'Every IPO answer says how fresh the data is');
assert(freshness({ last_capture: { at: Date.now() / 1000 - 3 * 3600 } }).stale === true, 'Data older than an hour is flagged stale');
assert(findIpo('airpro', IPOS).row?.id === 11 && findIpo('12', IPOS).row?.id === 12, 'IPOs are found by name or id');
assert(!findIpo('zzz', IPOS).row, 'An unknown IPO name finds nothing');
const synced: any = await executeTool('kalvion_ipo_sync_now', {});
assert(synced?.asked === true && seen.some(x => x.url === '/api/ipo/sync' && x.method === 'POST'), 'Sync now POSTs to Kalvion');

// -------------------------------------------------------------------------
console.log('\n📋 Suite 5c: IPO Bids Need CONFIRM');
const prep: any = await executeTool('kalvion_ipo_apply_prepare', { ipo: 'Airpro', accounts: ['all'], lots: 1 });
assert(prep?.needs_confirmation === true && /^\d{4}$/.test(prep.code), 'Preparing a bid returns a 4-digit code');
assert(/₹1,18,800/.test(prep.summary) && /Yash Kalra, Asha Kalra/.test(prep.summary), 'The summary shows amount and accounts', prep?.summary);
assert(!seen.some(x => x.url === '/api/ipo/apply' && x.method === 'POST'), 'Nothing is placed before CONFIRM');
windowManager.recordCustomerInbound(OWNER);
webhookLogger.clearLogs();
await handleInboundMessage({ from: OWNER, id: 'wamid.c1', timestamp: '1', type: 'text', text: { body: 'CONFIRM 0000' } } as any);
assert(!seen.some(x => x.url === '/api/ipo/apply' && x.method === 'POST'), 'A wrong code places nothing');
const prep2: any = await executeTool('kalvion_ipo_apply_prepare', { ipo: 'Airpro', accounts: ['asha'], lots: 2 });
await handleInboundMessage({ from: OWNER, id: 'wamid.c2', timestamp: '1', type: 'text', text: { body: `confirm ${prep2.code}` } } as any);
const posted = seen.filter(x => x.url === '/api/ipo/apply' && x.method === 'POST');
assert(posted.length === 1 && JSON.parse(posted[0].body || '{}').account_ids?.join() === '2' && JSON.parse(posted[0].body || '{}').lots === 2, 'CONFIRM <code> places exactly the prepared bid');
await handleInboundMessage({ from: OWNER, id: 'wamid.c3', timestamp: '1', type: 'text', text: { body: `CONFIRM ${prep2.code}` } } as any);
assert(seen.filter(x => x.url === '/api/ipo/apply' && x.method === 'POST').length === 1, 'A code works once');
const late = preparePending('test', async () => 'ran', Date.now() - 3 * 60 * 1000);
assert(/expired/.test(await confirmPending(late.code)), 'An expired code does nothing');

// -------------------------------------------------------------------------
console.log('\n📋 Suite 5d: IPO Alerts');
await runIpoEvents();
assert(memoryStore.lastEventId === 7, 'The first run starts from the latest event (no replay of history)');
events = [{ id: 9, at: nowS, kind: 'subscription', title: 'Sub tick', body: '' }, { id: 8, at: nowS, kind: 'gmp', title: 'Airpro GMP 3 → 5', body: 'Up 2' }, ...events];
webhookLogger.clearLogs();
await runIpoEvents();
const alert = webhookLogger.getLogs(10).find(l => l.direction === 'outbound')?.payload?.text?.body || '';
assert(/Airpro GMP 3 → 5/.test(alert) && !/Sub tick/.test(alert), 'New GMP moves are sent; subscription ticks are off by default', alert);
assert(memoryStore.lastEventId === 9, 'Sent events are not sent again');
assert(/and 2 more/.test(formatEvents(Array.from({ length: 10 }, (_, i) => ({ kind: 'gmp', title: `t${i}` })))), 'Long alert batches are cut short');
fakeKalvion.close();
delete process.env.KALVION_URL;
delete process.env.KALVION_API_TOKEN;

// -------------------------------------------------------------------------
console.log('\n📋 Suite 8: Long-Term Memory');
const saved: any = await executeTool('memory_save', { kind: 'like', text: 'Likes filter coffee' });
assert(saved?.saved === true, 'A like is remembered');
const again: any = await executeTool('memory_save', { kind: 'like', text: 'likes filter coffee!' });
assert(again?.already_known === true && memoryStore.list().length === 1, 'The same thing is not stored twice');
const secret: any = await executeTool('memory_save', { kind: 'fact', text: 'His PAN is ABCDE1234F' });
assert(/secret/.test(secret?.error || '') && memoryStore.list().length === 1, 'Secrets are never stored');
await executeTool('memory_save', { kind: 'dislike', text: 'Dislikes long replies' });
assert(/Likes filter coffee/.test(memoryBlock()) && /Dislikes:/.test(memoryBlock()), 'Memories reach the system prompt, grouped');
const forgotten: any = await executeTool('memory_forget', { what: 'coffee' });
assert(forgotten?.forgotten?.length === 1 && memoryStore.list().length === 1, 'Forgetting by words works');
webhookLogger.clearLogs();
await handleInboundMessage({ from: OWNER, id: 'wamid.m1', timestamp: '1', type: 'text', text: { body: '/memory' } } as any);
assert(/Dislikes long replies/.test(webhookLogger.getLogs(10).find(l => l.direction === 'outbound')?.payload?.text?.body || ''), '/memory lists what is remembered');
await executeTool('alerts_settings', { kind: 'subscription', on: true });
assert(memoryStore.alerts.subscription === true, 'Alert settings can be changed');

// -------------------------------------------------------------------------
console.log('\n📋 Suite 9: Reminders');
assert(new Date(parseIst('2026-11-30 15:00')!).toISOString() === '2026-11-30T09:30:00.000Z', 'IST times convert to UTC');
const fri = parseIst('2026-11-27 09:10')!;
assert(new Date(nextOccurrence(fri, 'weekdays')!).toISOString() === '2026-11-30T03:40:00.000Z', 'Weekday reminders skip the weekend');
const r1: any = await executeTool('reminder_set', { text: 'Check Airpro allotment', when_ist: '2030-01-01 10:00' });
assert(r1?.set === true && reminderStore.list().length === 1, 'A reminder is set');
const past: any = await executeTool('reminder_set', { text: 'x', when_ist: '2020-01-01 10:00' });
assert(/passed/.test(past?.error || ''), 'A time in the past is refused');
reminderStore.add('Drink water', Date.now() - 1000, 'daily');
windowManager.recordCustomerInbound(OWNER);
webhookLogger.clearLogs();
await runReminders();
assert(/Drink water/.test(webhookLogger.getLogs(10).find(l => l.direction === 'outbound')?.payload?.text?.body || ''), 'Due reminders are sent');
assert(reminderStore.list().find(r => r.text === 'Drink water')!.due > Date.now(), 'A daily reminder moves to tomorrow');
const cancelled: any = await executeTool('reminder_cancel', { what: 'airpro' });
assert(cancelled?.cancelled?.length === 1, 'Reminders can be cancelled by words');

// -------------------------------------------------------------------------
console.log('\n📋 Suite 10: Web Tools Stay Off Private Networks');
assert(isPrivateAddress('127.0.0.1') && isPrivateAddress('10.0.0.126') && isPrivateAddress('100.77.162.22') && isPrivateAddress('::1') && isPrivateAddress('::ffff:192.168.1.5'), 'Loopback, private and Tailscale addresses are private');
assert(!isPrivateAddress('142.250.183.14') && !isPrivateAddress('2606:4700::1111'), 'Public addresses are allowed');
const local: any = await executeTool('read_web_page', { url: 'http://127.0.0.1:8001/api/health' });
const localName: any = await executeTool('read_web_page', { url: 'http://localhost:5678/' });
assert(/private or internal/.test(local?.error || '') && /private or internal/.test(localName?.error || ''), 'Links to this server are never read');
assert(/http and https/.test((await executeTool('read_web_page', { url: 'file:///etc/passwd' }) as any)?.error || ''), 'Only http(s) links are read');
const rss = parseRss('<rss><item><title>Nifty &amp; Sensex rise</title><source url="x">Mint</source><pubDate>Sat</pubDate><link>https://a</link></item></rss>', 5);
assert(rss[0]?.title === 'Nifty & Sensex rise' && rss[0].source === 'Mint', 'News RSS is parsed');
const page = htmlToText('<html><title>T</title><script>x()</script><p>Hello</p><p>World</p></html>');
assert(page.title === 'T' && page.text === 'Hello\nWorld', 'Pages are reduced to text', JSON.stringify(page));

// -------------------------------------------------------------------------
console.log('\n📋 Suite 6: Agent Without a Gemini Key');
const noKey = await processWithAgent({ incomingText: 'hi', ownerName: 'Yash' });
assert(noKey.reply === NOT_CONFIGURED_REPLY, 'Says Gemini is not configured instead of guessing');
assert(toWhatsApp('## Beta\n**P&L:** ₹2,128\n* one\n- two') === '*Beta*\n*P&L:* ₹2,128\n• one\n• two', 'Markdown becomes WhatsApp formatting', JSON.stringify(toWhatsApp('## Beta\n**P&L:** ₹2,128\n* one\n- two')));

// -------------------------------------------------------------------------
console.log('\n📋 Suite 7: Owner-Only Webhook Handling');
const inbound = (from: string, body: string) => ({ from, id: `wamid.${Math.random()}`, timestamp: '1', type: 'text', text: { body } });

webhookLogger.clearLogs();
await handleInboundMessage(inbound('919811111111', 'show my positions'));
let logs = webhookLogger.getLogs(10);
assert(logs.length === 1 && logs[0].type === 'ignored', 'A stranger is ignored');
assert(!logs.some(l => l.direction === 'outbound'), 'Nothing is sent to a stranger');

webhookLogger.clearLogs();
await handleInboundMessage(inbound(OWNER, 'hello'));
logs = webhookLogger.getLogs(10);
const sent = logs.find(l => l.direction === 'outbound');
assert(sent?.payload?.to === OWNER, 'The owner gets a reply');
assert(conversationStore.recent(OWNER, 10).length === 2, 'The exchange is saved to history');

await handleInboundMessage(inbound(OWNER, '/new'));
assert(conversationStore.recent(OWNER, 10).length === 0, '/new clears the history');
memoryStore.addMissed('⏰ Missed one');
webhookLogger.clearLogs();
await handleInboundMessage(inbound(OWNER, 'hi again'));
assert(/While you were away[\s\S]*Missed one/.test(webhookLogger.getLogs(10).filter(l => l.direction === 'outbound').map(l => l.payload?.text?.body).join('\n')), 'Held messages are delivered with the next reply');
const dupe = inbound(OWNER, 'same message');
await handleInboundMessage(dupe);
const before = conversationStore.recent(OWNER, 50).length;
await handleInboundMessage(dupe);
assert(conversationStore.recent(OWNER, 50).length === before, 'A message Meta delivers twice is answered once');

webhookLogger.clearLogs();
await handleInboundMessage(inbound(OWNER, '/help'));
logs = webhookLogger.getLogs(10);
assert(/\/new/.test(logs.find(l => l.direction === 'outbound')?.payload?.text?.body || ''), '/help lists the commands');

// -------------------------------------------------------------------------
console.log('\n======================================================');
console.log(`🏁 TEST RESULTS: ${passed} PASSED | ${failed} FAILED`);
console.log('======================================================\n');

process.exit(failed > 0 ? 1 : 0);
