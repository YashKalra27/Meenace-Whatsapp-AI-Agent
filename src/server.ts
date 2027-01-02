import express, { Request, Response } from 'express';
import http from 'http';
import crypto from 'crypto';
import dotenv from 'dotenv';

import { MetaWebhookPayload, WhatsAppInboundMessage } from './types/index.js';
import { readGmp } from './agent/gmpReader.js';
import { kalvionRequest } from './tools/kalvion.js';
import { processWithAgent, geminiModel, geminiModels, transcribeAudio } from './agent/gemini.js';
import { whatsappClient } from './whatsapp/client.js';
import { windowManager } from './whatsapp/windowManager.js';
import { conversationStore } from './conversation/store.js';
import { chatContext } from './conversation/context.js';
import { webhookLogger } from './logger/webhookLogger.js';
import { agentTools } from './tools/index.js';
import { kalvionConfigured } from './tools/kalvion.js';
import { memoryStore, ALERT_KINDS, AlertKind } from './memory/store.js';
import { deliver, outboxSize } from './delivery.js';
import { isKeepAlive } from './keepalive.js';
import { usage } from './whatsapp/usage.js';
import { CONFIRM_PATTERN, CANCEL_PATTERN, confirmPending, cancelPending, executedActions } from './actions/pending.js';
import { extractMedia, isSupported, downloadMedia } from './whatsapp/media.js';
import { startScheduler } from './scheduler.js';
import { reminderStore, formatIst } from './reminders/store.js';
import { userByPhone, allUsers, User } from './users/registry.js';
import { ToolContext } from './tools/types.js';

dotenv.config();

export const app = express();
const server = http.createServer(app);

const PORT = process.env.PORT || 3000;
const VERIFY_TOKEN = process.env.WHATSAPP_VERIFY_TOKEN || '';
const APP_SECRET = process.env.WHATSAPP_APP_SECRET || '';
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';
// Meenace answers only this number (digits only, country code first, e.g. 919876543210)
const OWNER_PHONE = (process.env.OWNER_PHONE || '').replace(/[^0-9]/g, '');
const OWNER_NAME = process.env.OWNER_NAME || 'Yash';
const HELP_TEXT = `*Meenace commands*
• /new: fresh conversation (I still remember what you've told me about yourself)
• /memory: what I remember about you
• /reminders: your upcoming reminders
• /gmpkey: a new key for the iPhone shortcut that sends GMP messages (owner only)
• /help: this list
• CONFIRM <code> / CANCEL: approve or drop a pending IPO bid or stock order (typed or spoken)

Otherwise just talk to me: questions on anything, news, links, photos, voice notes and PDFs, plus Kalvion: IPOs and GMP, bids and allotments, your sauda deals, portfolio and stock orders, every paper strategy (Alpha, Beta, Gamma, Delta, Beastorm on Nifty and on stocks, Chase-X, Result-Hunter), banks, Upstox and the market. If an update seems missing, ask "where are my updates?" and I'll check what was sent. I can also set reminders and remember what you like.`;

// Meta sometimes delivers the same message twice; each is answered once
const seenMessageIds: string[] = [];
function alreadySeen(id: string): boolean {
  if (!id) return false;
  if (seenMessageIds.includes(id)) return true;
  seenMessageIds.push(id);
  if (seenMessageIds.length > 300) seenMessageIds.shift();
  return false;
}

app.use(express.json({
  verify: (req: any, _res, buf) => {
    req.rawBody = buf;
  }
}));

// Admin API requires "Authorization: Bearer <ADMIN_TOKEN>"; disabled when ADMIN_TOKEN is unset
function requireAdmin(req: Request, res: Response, next: express.NextFunction) {
  const header = req.headers.authorization || '';
  const supplied = Buffer.from(header.replace(/^Bearer /, ''));
  const expected = Buffer.from(ADMIN_TOKEN);
  if (!ADMIN_TOKEN || supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
}

// Meta signs every webhook with the app secret. Without the secret nothing can be trusted: anyone could write as the
// owner, so messages are refused. ALLOW_UNSIGNED_WEBHOOK=true is for trying things out on a private machine only.
const ALLOW_UNSIGNED = process.env.ALLOW_UNSIGNED_WEBHOOK === 'true' && process.env.NODE_ENV !== 'production';
function verifySignature(req: any): boolean {
  if (!APP_SECRET) return ALLOW_UNSIGNED;
  const signature = req.headers['x-hub-signature-256'];
  if (typeof signature !== 'string') return false;

  const hmac = crypto.createHmac('sha256', APP_SECRET);
  const digest = `sha256=${hmac.update(req.rawBody || '').digest('hex')}`;
  return signature.length === digest.length && crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(digest));
}

// -------------------------------------------------------------
// Official Meta WhatsApp Webhook Handlers
// -------------------------------------------------------------

// /webhook is open to the internet. What strangers send there is never kept, only counted, and noted at most once in
// 10 minutes: otherwise a flood of it would push the real entries out of the log (500 are kept) and rewrite the file each time.
export const refusals = { everyMs: 10 * 60 * 1000, lastAt: 0, since: 0 };
function noteRefused(type: 'verification' | 'error', httpStatus: number, error: string) {
  refusals.since++;
  if (Date.now() - refusals.lastAt < refusals.everyMs) return;
  webhookLogger.log({ direction: 'inbound', type, httpStatus, durationMs: 0, payload: { refused: refusals.since }, response: null, error });
  refusals.lastAt = Date.now();
  refusals.since = 0;
}

// 1. GET /webhook: Meta Hub Verification handshake
app.get('/webhook', (req: Request, res: Response) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  const startTime = Date.now();

  if (VERIFY_TOKEN && mode === 'subscribe' && token === VERIFY_TOKEN) {
    webhookLogger.log({
      direction: 'inbound',
      type: 'verification',
      httpStatus: 200,
      durationMs: Date.now() - startTime,
      payload: { mode },
      response: { challenge }
    });
    return res.status(200).send(challenge);
  }

  noteRefused('verification', 403, 'hub.verify_token did not match WHATSAPP_VERIFY_TOKEN');
  return res.sendStatus(403);
});

// 2. POST /webhook: Inbound messages & delivery status updates
app.post('/webhook', async (req: Request, res: Response) => {
  const startTime = Date.now();

  if (!verifySignature(req)) {
    noteRefused('error', 401, APP_SECRET ? 'Invalid X-Hub-Signature-256' : 'WHATSAPP_APP_SECRET is not set, so no message can be trusted');
    return res.sendStatus(401);
  }

  // Immediate 200 OK acknowledgment required by Meta
  res.status(200).send('EVENT_RECEIVED');

  const payload: MetaWebhookPayload = req.body;
  if (payload.object !== 'whatsapp_business_account') return;

  for (const entry of payload.entry || []) {
    for (const change of entry.changes || []) {
      const val = change.value;
      if (!val) continue;

      for (const statusUpdate of val.statuses || []) {
        // Meenace must never cost money: if Meta ever bills a message, stop sending for the rest of the month (usage.ts)
        if ((statusUpdate as any).pricing?.billable === true && usage.recordBillable()) {
          console.error('[USAGE] Meta reported a BILLABLE message; all sending is stopped until next month:', JSON.stringify((statusUpdate as any).pricing));
        }
        webhookLogger.log({
          direction: 'inbound',
          type: 'status',
          httpStatus: 200,
          durationMs: Date.now() - startTime,
          payload: statusUpdate,
          response: { processed: true }
        });
      }

      for (const msg of val.messages || []) {
        await handleInboundMessage(msg);
      }
    }
  }
});

function extractText(msg: WhatsAppInboundMessage): string {
  if (msg.type === 'text' && msg.text) return msg.text.body;
  if (msg.type === 'interactive' && msg.interactive) {
    return msg.interactive.button_reply?.title || msg.interactive.list_reply?.title || '';
  }
  if (msg.type === 'button' && msg.button) return msg.button.text;
  const media = extractMedia(msg);
  if (media?.caption) return media.caption;
  if ((msg as any).type === 'location' && (msg as any).location) {
    const l = (msg as any).location;
    return `[Shared a location: ${[l.name, l.address].filter(Boolean).join(', ') || `${l.latitude}, ${l.longitude}`}]`;
  }
  return '';
}

const MEDIA_LABEL: Record<string, string> = { image: 'a photo', audio: 'a voice note', document: 'a document', video: 'a video', sticker: 'a sticker' };

// Commands answered without the model. Returns the reply, or null when the text isn't a command.
async function runCommand(user: ToolContext, text: string): Promise<string | null> {
  const confirm = text.match(CONFIRM_PATTERN);
  if (confirm) return confirmPending(user.phone, confirm[1]);
  if (CANCEL_PATTERN.test(text)) return cancelPending(user.phone) ? '👍 Cancelled. Nothing was sent.' : 'There was nothing waiting to cancel.';
  const command = text.toLowerCase().trim();
  if (command === '/new') {
    conversationStore.clear(user.phone);
    return '🧹 Fresh start. (I still remember what you have told me about yourself; /memory shows it.)';
  }
  if (command === '/help') return HELP_TEXT;
  if (command === '/memory') {
    const all = memoryStore.list(user.phone);
    return all.length
      ? `*What I remember about you*\n${all.map(m => `• ${m.text} _(${m.kind}, id ${m.id})_`).join('\n')}\n\nSay "forget …" to remove anything.`
      : "I don't remember anything about you yet. Tell me what you like, and I'll keep it in mind.";
  }
  if (command === '/reminders') {
    const all = reminderStore.list(user.phone);
    return all.length
      ? `*Your reminders*\n${all.map(r => `• ${formatIst(r.due)}: ${r.text}${r.repeat !== 'none' ? ` _(${r.repeat})_` : ''}`).join('\n')}`
      : 'No reminders set.';
  }
  if (command === '/gmpkey' && user.role === 'owner') {
    const r = await kalvionRequest('POST', '/api/ipo/gmp/key', { body: {} });
    if (!r.ok) return `Kalvion didn't give a key (${r.error}). Try again in a minute.`;
    // on its own, so it can be copied with one long press
    await whatsappClient.sendText({ to: user.phone, body: `Bearer ${r.data.key}` });
    return '🔑 Above is the new key for your iPhone shortcut. Copy the whole message, including the word Bearer, into the shortcut\'s *Authorization* header.\n\nAny earlier key has stopped working. Don\'t share it: it lets someone send GMP figures to your Kalvion (nothing else).';
  }
  return null;
}

export async function handleInboundMessage(msg: WhatsAppInboundMessage) {
  const startTime = Date.now();
  const senderPhone = msg.from.replace(/[^0-9]/g, '');

  // Only the owner and the members they added: anyone else gets no reply at all, so the bot reveals nothing
  const known: User | null = userByPhone(senderPhone);
  if (!known) {
    webhookLogger.log({
      direction: 'inbound',
      type: 'ignored',
      httpStatus: 200,
      durationMs: Date.now() - startTime,
      payload: { from: senderPhone, type: msg.type },
      response: { reason: OWNER_PHONE ? 'Sender is not a Meenace user' : 'OWNER_PHONE is not set' }
    });
    return;
  }
  if (alreadySeen(msg.id)) return;

  // Opens/refreshes the 24-hour window in which free-form replies are allowed
  windowManager.recordCustomerInbound(senderPhone);
  whatsappClient.markAsRead(msg.id).catch(() => {});

  const user: ToolContext & { relation?: string } = { phone: known.phone, name: known.name, role: known.role, relation: known.relation };
  let text = extractText(msg).trim();
  const media = extractMedia(msg);

  try {
    // Reminders and alerts that came due while WhatsApp's 24-hour window was closed
    const missed = memoryStore.takeMissed(senderPhone);
    if (missed.length) {
      // Strategy alerts lead: behind a night's IPO digest they were easy to miss (Beta's target exit, 9 Dec 2026)
      const isStrategy = (t: string) => /^\S*\s*\*(Alpha|Beta|Gamma|Delta|Beastorm|Chase-X|Result-Hunter|Financer)\b/.test(t.split('\n')[0]);
      const ordered = [...missed.filter(m => isStrategy(m.text)), ...missed.filter(m => !isStrategy(m.text))];
      await whatsappClient.sendText({ to: senderPhone, body: `📬 *While you were away*\n\n${ordered.map(m => m.text).join('\n\n')}` });
    }

    // "Keep updates on" tapped (or a bare "keep", e.g. from a phone automation): the window is renewed above; no reply
    if (isKeepAlive(msg, text)) {
      webhookLogger.log({ direction: 'inbound', type: 'keepalive', httpStatus: 200, durationMs: Date.now() - startTime, payload: { from: senderPhone, user: user.name }, response: { renewed: true } });
      return;
    }

    let mediaParts: Array<{ mimeType: string; data: string }> = [];
    let spoken = false;
    if (media) {
      if (!isSupported(media.mimeType)) {
        await whatsappClient.sendText({ to: senderPhone, body: `I can't read that kind of file (${media.mimeType || media.kind}) yet. Photos, voice notes, PDFs and text files work.` });
        return;
      }
      try {
        mediaParts = [await downloadMedia(media.id)];
      } catch (err: any) {
        await whatsappClient.sendText({ to: senderPhone, body: `I couldn't open what you sent (${err.message}). Please try again.` });
        return;
      }
      // voice notes become text first: commands like CONFIRM work spoken, and the history keeps the words
      if (media.kind === 'audio') {
        const transcript = await transcribeAudio(mediaParts[0]);
        if (transcript) {
          text = transcript;
          mediaParts = [];
          spoken = true;
        }
      }
    }

    const commandReply = mediaParts.length ? null : await runCommand(user, text);
    if (commandReply !== null) {
      // confirmations stay in the chat, so Meenace knows what was placed; /new, /help and the like don't
      if (CONFIRM_PATTERN.test(text) || CANCEL_PATTERN.test(text)) {
        const said = CONFIRM_PATTERN.test(text) ? 'CONFIRM ****' : 'CANCEL';
        conversationStore.append(senderPhone, 'user', spoken ? `🎤 ${said}` : said);
        conversationStore.append(senderPhone, 'assistant', commandReply);
      }
      await whatsappClient.sendText({ to: senderPhone, body: commandReply });
      webhookLogger.log({
        direction: 'inbound',
        type: 'command',
        httpStatus: 200,
        durationMs: Date.now() - startTime,
        payload: { from: senderPhone, command: CONFIRM_PATTERN.test(text) ? 'CONFIRM ****' : text.slice(0, 40) },
        response: { handled: true }
      });
      return;
    }

    if (!text && !mediaParts.length) {
      await whatsappClient.sendText({ to: senderPhone, body: `I can't read that kind of message (${msg.type}) yet.` });
      return;
    }

    const historyText = spoken ? `🎤 ${text}` : media ? `[Sent ${MEDIA_LABEL[media.kind] || 'a file'}${media.filename ? ` "${media.filename}"` : ''}]${text ? ` ${text}` : ''}` : text;
    const past = chatContext(senderPhone, conversationStore.recent(senderPhone, 50), webhookLogger.getLogs(500));
    conversationStore.append(senderPhone, 'user', historyText);

    const { reply, toolsUsed, reasoningTrace, model } = await processWithAgent({
      incomingText: spoken ? `(voice note) ${text}` : text || (media?.kind === 'audio' ? '(voice note)' : ''),
      user,
      conversationHistory: past.history,
      earlier: past.earlier,
      pushed: past.pushed,
      media: mediaParts
    });

    conversationStore.append(senderPhone, 'assistant', reply);
    const sendResult = await whatsappClient.sendText({ to: senderPhone, body: reply });

    webhookLogger.log({
      direction: 'inbound',
      type: 'message',
      httpStatus: 200,
      durationMs: Date.now() - startTime,
      payload: { from: senderPhone, user: user.name, text: historyText },
      response: { reply, sendResult, model },
      agentReasoning: reasoningTrace,
      toolsUsed
    });
  } catch (err: any) {
    console.error('[AGENT PROCESS ERROR]:', err);
    webhookLogger.log({
      direction: 'inbound',
      type: 'error',
      httpStatus: 500,
      durationMs: Date.now() - startTime,
      payload: { from: senderPhone, text },
      response: null,
      error: err.message
    });
  }
}

// -------------------------------------------------------------
// Admin REST API Endpoints
// -------------------------------------------------------------

app.get('/', (_req: Request, res: Response) => {
  res.json({ status: 'online', service: 'Meenace' });
});

// The paper bots on this server (Kalvion's bots/) post their updates here. Local only: Tailscale Funnel exposes
// /webhook alone, and the token must match. Sent to everyone with that alert on (held or dropped per WhatsApp's window).
// 14 Dec 2026: Meta failed every send 10:30-11:44 IST (#131000). Each notify then took longer than the bots' 15 s
// timeout, so they re-posted every minute and 16 copies of one Beta message went out when Meta recovered. Now:
//   - the reply comes within NOTIFY_WAIT_MS; slower sends carry on in order in the background (the outbox retries them);
//   - the same topic + text again within NOTIFY_DEDUPE_MS is a re-post, and is not sent twice.
export const notifyTiming = { waitMs: 5000, dedupeMs: 30 * 60 * 1000 };
const recentNotifies = new Map<string, number>();
let notifyChain: Promise<unknown> = Promise.resolve();
function isRepost(topic: string, text: string, now = Date.now()): boolean {
  for (const [k, at] of recentNotifies) if (now - at > notifyTiming.dedupeMs) recentNotifies.delete(k);
  const k = crypto.createHash('sha256').update(`${topic}\n${text}`).digest('hex');
  if (recentNotifies.has(k)) return true;
  recentNotifies.set(k, now);
  return false;
}

/** Kalvion on this server, with the shared token: the only caller of /internal. */
function fromKalvion(req: Request): boolean {
  const NOTIFY_TOKEN = process.env.NOTIFY_TOKEN || '';
  const supplied = Buffer.from(String(req.headers['x-notify-token'] || ''));
  const expected = Buffer.from(NOTIFY_TOKEN);
  const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress || '');
  return Boolean(NOTIFY_TOKEN) && local && supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
}

// Kalvion hands over new messages from the owner's WhatsApp GMP groups; the model's reading goes back (agent/gmpReader.ts).
app.post('/internal/gmp-read', async (req: Request, res: Response) => {
  if (!fromKalvion(req)) return res.status(403).json({ error: 'forbidden' });
  const b = req.body || {};
  if (!Array.isArray(b.messages) || !b.messages.length || !Array.isArray(b.ipos)) return res.status(400).json({ error: 'messages and ipos required' });
  try {
    res.json(await readGmp(b));
  } catch (err: any) {
    res.status(503).json({ error: String(err?.message || err).slice(0, 200) });
  }
});

app.post('/internal/notify', async (req: Request, res: Response) => {
  if (!fromKalvion(req)) return res.status(403).json({ error: 'forbidden' });
  const topic = String(req.body?.topic || 'strategy') as AlertKind;
  const text = String(req.body?.text || '').trim();
  if (!text || !(ALERT_KINDS as readonly string[]).includes(topic)) return res.status(400).json({ error: 'topic and text required' });
  const hold = req.body?.hold !== false;
  const key = typeof req.body?.key === 'string' ? req.body.key.slice(0, 60) : undefined;
  if (isRepost(topic, text)) return res.json({ ok: true, duplicate: true, results: {} });
  const results: Record<string, string> = {};
  const work = notifyChain.then(async () => {
    for (const u of allUsers()) {
      if ((topic === 'ledger' || topic === 'cards' || topic === 'funds') && u.role !== 'owner') continue;   // the owner's books, bills and margin money: never anyone else's
      if (memoryStore.alerts(u.phone)[topic]) results[u.name] = 'sending';
    }
    for (const u of allUsers()) {
      if (results[u.name]) results[u.name] = await deliver(u.phone, text, { holdIfClosed: hold, key });
    }
  }).catch(err => console.error('[NOTIFY] delivery failed:', err));
  notifyChain = work;
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([work, new Promise(r => { timer = setTimeout(r, notifyTiming.waitMs); })]);
  clearTimeout(timer);
  res.json({ ok: true, results: { ...results } });   // 'sending' = still going in the background; the outbox retries failures
});

app.use('/api', requireAdmin);

app.get('/api/status', (_req: Request, res: Response) => {
  res.json({
    status: 'online',
    whatsapp: whatsappClient.getStatus(),
    ownerConfigured: Boolean(OWNER_PHONE),
    users: allUsers().map(u => ({ name: u.name, role: u.role, window: windowManager.getWindowStatus(u.phone).isOpen })),
    ownerWindow: OWNER_PHONE ? windowManager.getWindowStatus(OWNER_PHONE) : null,
    whatsappUsage: usage.status(),
    outbox: outboxSize(),
    geminiModel,
    geminiModels,
    hasGeminiKey: Boolean(process.env.GEMINI_API_KEY),
    kalvionConnected: kalvionConfigured(),
    tools: agentTools.map(t => t.declaration.name)
  });
});

app.get('/api/logs', (req: Request, res: Response) => {
  const limit = parseInt(req.query.limit as string) || 100;
  res.json(webhookLogger.getLogs(limit));
});

app.delete('/api/logs', (_req: Request, res: Response) => {
  webhookLogger.clearLogs();
  res.json({ success: true });
});

app.get('/api/conversations', (_req: Request, res: Response) => {
  res.json(conversationStore.all());
});

app.get('/api/memory', (_req: Request, res: Response) => {
  res.json({
    users: allUsers().map(u => ({ name: u.name, role: u.role, memories: memoryStore.list(u.phone), alerts: memoryStore.alerts(u.phone), reminders: reminderStore.list(u.phone), recent_reminders: reminderStore.recentlySent(u.phone) })),
    actions: executedActions()
  });
});

// Runs the agent on a text and returns the reply without sending anything to WhatsApp
app.post('/api/agent', async (req: Request, res: Response) => {
  const text = String(req.body?.text || '').trim();
  if (!text) return res.status(400).json({ error: 'text required' });
  const u = req.body?.phone ? userByPhone(String(req.body.phone)) : null;
  const result = await processWithAgent({ incomingText: text, user: u ? { phone: u.phone, name: u.name, role: u.role, relation: u.relation } : undefined });
  res.json(result);
});

app.use((_req: Request, res: Response) => {
  res.status(404).json({ error: 'Endpoint not found' });
});

if (process.env.NODE_ENV !== 'test') {
  server.listen(PORT, () => {
    console.log(`\n======================================================`);
    console.log(`🚀 Meenace listening on port ${PORT}`);
    console.log(`📡 Webhook URL: http://localhost:${PORT}/webhook`);
    console.log(`🤖 Gemini: ${geminiModels.join(' → ')}`);
    console.log(`📈 Kalvion: ${kalvionConfigured() ? 'connected' : 'not configured'}`);
    if (!OWNER_PHONE) console.log('⚠️  OWNER_PHONE is not set: every message will be ignored');
    if (!VERIFY_TOKEN) console.log('⚠️  WHATSAPP_VERIFY_TOKEN is not set: Meta webhook verification will fail');
    if (!APP_SECRET) console.log(ALLOW_UNSIGNED ? '⚠️  ALLOW_UNSIGNED_WEBHOOK: messages are not checked; never use this on a public address' : '⚠️  WHATSAPP_APP_SECRET is not set: every WhatsApp message will be refused');
    if (!ADMIN_TOKEN) console.log('🔒 Admin API disabled (set ADMIN_TOKEN to enable)');
    console.log(`======================================================\n`);
    startScheduler();
  });
}
