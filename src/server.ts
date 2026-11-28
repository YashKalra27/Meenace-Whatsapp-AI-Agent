import express, { Request, Response } from 'express';
import cors from 'cors';
import http from 'http';
import crypto from 'crypto';
import dotenv from 'dotenv';

import { MetaWebhookPayload, WhatsAppInboundMessage } from './types/index.js';
import { processWithAgent, geminiModel, geminiModels } from './agent/gemini.js';
import { whatsappClient } from './whatsapp/client.js';
import { windowManager } from './whatsapp/windowManager.js';
import { conversationStore } from './conversation/store.js';
import { webhookLogger } from './logger/webhookLogger.js';
import { agentTools } from './tools/index.js';
import { kalvionConfigured } from './tools/kalvion.js';
import { memoryStore } from './memory/store.js';
import { CONFIRM_PATTERN, CANCEL_PATTERN, confirmPending, cancelPending, executedActions } from './actions/pending.js';
import { extractMedia, isSupported, downloadMedia } from './whatsapp/media.js';
import { startScheduler } from './scheduler.js';
import { reminderStore, formatIst } from './reminders/store.js';

dotenv.config();

const app = express();
const server = http.createServer(app);

const PORT = process.env.PORT || 3000;
const VERIFY_TOKEN = process.env.WHATSAPP_VERIFY_TOKEN || '';
const APP_SECRET = process.env.WHATSAPP_APP_SECRET || '';
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';
// Meenace answers only this number (digits only, country code first, e.g. 919876543210)
const OWNER_PHONE = (process.env.OWNER_PHONE || '').replace(/[^0-9]/g, '');
const OWNER_NAME = process.env.OWNER_NAME || 'Yash';
// Messages of history sent to Gemini with each new message
const HISTORY_MESSAGES = 20;

const HELP_TEXT = `*Meenace commands*
• /new: fresh conversation (I still remember what you've told me about yourself)
• /memory: what I remember about you
• /reminders: your upcoming reminders
• /help: this list
• CONFIRM <code> / CANCEL: approve or drop a pending IPO bid

Otherwise just talk to me: questions on anything, news, links, photos, voice notes and PDFs, plus Kalvion: IPOs and GMP, your bids and allotments, portfolio, Alpha and Beta, banks, Upstox and the market. I can also set reminders and remember what you like.`;

// Meta sometimes delivers the same message twice; each is answered once
const seenMessageIds: string[] = [];
function alreadySeen(id: string): boolean {
  if (!id) return false;
  if (seenMessageIds.includes(id)) return true;
  seenMessageIds.push(id);
  if (seenMessageIds.length > 300) seenMessageIds.shift();
  return false;
}

app.use(cors());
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

// Verify webhook signature if APP_SECRET is configured
function verifySignature(req: any): boolean {
  if (!APP_SECRET) return true;
  const signature = req.headers['x-hub-signature-256'];
  if (!signature) return false;

  const hmac = crypto.createHmac('sha256', APP_SECRET);
  const digest = `sha256=${hmac.update(req.rawBody || '').digest('hex')}`;
  return signature.length === digest.length && crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(digest));
}

// -------------------------------------------------------------
// Official Meta WhatsApp Webhook Handlers
// -------------------------------------------------------------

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

  webhookLogger.log({
    direction: 'inbound',
    type: 'verification',
    httpStatus: 403,
    durationMs: Date.now() - startTime,
    payload: { mode },
    response: 'Verification token mismatch',
    error: 'hub.verify_token did not match WHATSAPP_VERIFY_TOKEN'
  });
  return res.sendStatus(403);
});

// 2. POST /webhook: Inbound messages & delivery status updates
app.post('/webhook', async (req: Request, res: Response) => {
  const startTime = Date.now();

  // Immediate 200 OK acknowledgment required by Meta
  res.status(200).send('EVENT_RECEIVED');

  if (!verifySignature(req)) {
    webhookLogger.log({
      direction: 'inbound',
      type: 'error',
      httpStatus: 401,
      durationMs: Date.now() - startTime,
      payload: req.body,
      response: null,
      error: 'Invalid X-Hub-Signature-256'
    });
    return;
  }

  const payload: MetaWebhookPayload = req.body;
  if (payload.object !== 'whatsapp_business_account') return;

  for (const entry of payload.entry || []) {
    for (const change of entry.changes || []) {
      const val = change.value;
      if (!val) continue;

      for (const statusUpdate of val.statuses || []) {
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
async function runCommand(senderPhone: string, text: string): Promise<string | null> {
  const confirm = text.match(CONFIRM_PATTERN);
  if (confirm) return confirmPending(confirm[1]);
  if (CANCEL_PATTERN.test(text)) return cancelPending() ? '👍 Cancelled. Nothing was placed.' : 'There was nothing waiting to cancel.';
  const command = text.toLowerCase();
  if (command === '/new') {
    conversationStore.clear(senderPhone);
    return '🧹 Fresh start. (I still remember what you have told me about yourself; /memory shows it.)';
  }
  if (command === '/help') return HELP_TEXT;
  if (command === '/memory') {
    const all = memoryStore.list();
    return all.length
      ? `*What I remember about you*\n${all.map(m => `• ${m.text} _(${m.kind}, id ${m.id})_`).join('\n')}\n\nSay "forget …" to remove anything.`
      : "I don't remember anything about you yet. Tell me what you like, and I'll keep it in mind.";
  }
  if (command === '/reminders') {
    const all = reminderStore.list();
    return all.length
      ? `*Your reminders*\n${all.map(r => `• ${formatIst(r.due)}: ${r.text}${r.repeat !== 'none' ? ` _(${r.repeat})_` : ''}`).join('\n')}`
      : 'No reminders set.';
  }
  return null;
}

export async function handleInboundMessage(msg: WhatsAppInboundMessage) {
  const startTime = Date.now();
  const senderPhone = msg.from.replace(/[^0-9]/g, '');

  // Owner-only: anyone else gets no reply at all, so the bot reveals nothing
  if (!OWNER_PHONE || senderPhone !== OWNER_PHONE) {
    webhookLogger.log({
      direction: 'inbound',
      type: 'ignored',
      httpStatus: 200,
      durationMs: Date.now() - startTime,
      payload: { from: senderPhone, type: msg.type },
      response: { reason: OWNER_PHONE ? 'Sender is not the owner' : 'OWNER_PHONE is not set' }
    });
    return;
  }
  if (alreadySeen(msg.id)) return;

  // Opens/refreshes the 24-hour window in which free-form replies are allowed
  windowManager.recordCustomerInbound(senderPhone);
  whatsappClient.markAsRead(msg.id).catch(() => {});

  const text = extractText(msg).trim();
  const media = extractMedia(msg);

  try {
    // Reminders and alerts that came due while WhatsApp's 24-hour window was closed
    const missed = memoryStore.takeMissed();
    if (missed.length) {
      await whatsappClient.sendText({ to: senderPhone, body: `📬 *While you were away*\n\n${missed.map(m => m.text).join('\n\n')}` });
    }

    const commandReply = media ? null : await runCommand(senderPhone, text);
    if (commandReply !== null) {
      await whatsappClient.sendText({ to: senderPhone, body: commandReply });
      webhookLogger.log({
        direction: 'inbound',
        type: 'command',
        httpStatus: 200,
        durationMs: Date.now() - startTime,
        payload: { command: CONFIRM_PATTERN.test(text) ? 'CONFIRM ****' : text.slice(0, 40) },
        response: { handled: true }
      });
      return;
    }

    let mediaParts: Array<{ mimeType: string; data: string }> = [];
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
    }
    if (!text && !mediaParts.length) {
      await whatsappClient.sendText({ to: senderPhone, body: `I can't read that kind of message (${msg.type}) yet.` });
      return;
    }

    const historyText = media ? `[Sent ${MEDIA_LABEL[media.kind] || 'a file'}${media.filename ? ` "${media.filename}"` : ''}]${text ? ` ${text}` : ''}` : text;
    const history = conversationStore.recent(senderPhone, HISTORY_MESSAGES).map(m => ({
      role: m.role,
      content: m.text
    }));
    conversationStore.append(senderPhone, 'user', historyText);

    const { reply, toolsUsed, reasoningTrace, model } = await processWithAgent({
      incomingText: text || (media?.kind === 'audio' ? '(voice note)' : ''),
      ownerName: OWNER_NAME,
      conversationHistory: history,
      media: mediaParts
    });

    conversationStore.append(senderPhone, 'assistant', reply);
    const sendResult = await whatsappClient.sendText({ to: senderPhone, body: reply });

    webhookLogger.log({
      direction: 'inbound',
      type: 'message',
      httpStatus: 200,
      durationMs: Date.now() - startTime,
      payload: { from: senderPhone, text: historyText },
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

app.use('/api', requireAdmin);

app.get('/api/status', (_req: Request, res: Response) => {
  res.json({
    status: 'online',
    whatsapp: whatsappClient.getStatus(),
    ownerConfigured: Boolean(OWNER_PHONE),
    ownerWindow: OWNER_PHONE ? windowManager.getWindowStatus(OWNER_PHONE) : null,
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
  res.json({ memories: memoryStore.list(), alerts: memoryStore.alerts, reminders: reminderStore.list(), actions: executedActions() });
});

// Runs the agent on a text and returns the reply without sending anything to WhatsApp
app.post('/api/agent', async (req: Request, res: Response) => {
  const text = String(req.body?.text || '').trim();
  if (!text) return res.status(400).json({ error: 'text required' });
  const result = await processWithAgent({ incomingText: text, ownerName: OWNER_NAME });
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
    if (!ADMIN_TOKEN) console.log('🔒 Admin API disabled (set ADMIN_TOKEN to enable)');
    console.log(`======================================================\n`);
    startScheduler();
  });
}
