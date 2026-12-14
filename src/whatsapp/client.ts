import dotenv from 'dotenv';
import { WhatsAppSendTextParams, WhatsAppSendTemplateParams } from '../types/index.js';
import { webhookLogger } from '../logger/webhookLogger.js';
import { usage, Priority, QuotaError } from './usage.js';

dotenv.config();

// WhatsApp rejects text bodies longer than 4096 characters
const MAX_TEXT_LENGTH = 4096;
const SEND_TIMEOUT_MS = 20000;
// A network blip lost the 12:30 Alpha update on 11 Dec 2026 ("fetch failed", no retry). Retry what can pass on a retry:
// network errors and timeouts, HTTP 5xx and 429, and Meta's temporary codes. Never the 24-hour window (131047) or bad requests.
// 131056 = too many messages to one person in a short time (14 Dec 2026, outbox flush): a later try passes.
const RETRY_DELAYS_MS = [3000, 10000];
const TEMPORARY_META_CODES = new Set([1, 2, 4, 80007, 130429, 131000, 131016, 131056, 133004]);

export function isTransient(status: number | null, data: any): boolean {
  if (status === null) return true;                                  // no HTTP answer: network error or timeout
  if (status >= 500 || status === 429) return true;
  return TEMPORARY_META_CODES.has(Number(data?.error?.code));
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
export const retryDelays = { ms: RETRY_DELAYS_MS };                  // tests shorten these

export function splitForWhatsApp(text: string, limit = MAX_TEXT_LENGTH): string[] {
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    // Prefer breaking at a paragraph, then a line, then a space
    let cut = rest.lastIndexOf('\n\n', limit);
    if (cut < limit / 2) cut = rest.lastIndexOf('\n', limit);
    if (cut < limit / 2) cut = rest.lastIndexOf(' ', limit);
    if (cut < limit / 2) cut = limit;
    chunks.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

export class WhatsAppClient {
  private token: string;
  private phoneNumberId: string;
  private apiVersion = 'v21.0';
  private isSimulation: boolean;

  constructor() {
    this.token = process.env.WHATSAPP_TOKEN || '';
    this.phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID || '';
    this.isSimulation = process.env.SIMULATION_MODE === 'true' || !this.token || !this.phoneNumberId;
  }

  public getStatus() {
    return {
      isSimulation: this.isSimulation,
      hasToken: Boolean(this.token && this.token.length > 10),
      phoneNumberId: this.phoneNumberId || 'simulated-phone-id',
      apiVersion: this.apiVersion
    };
  }

  private getApiUrl(): string {
    return `https://graph.facebook.com/${this.apiVersion}/${this.phoneNumberId}/messages`;
  }

  /** One message: refused when it would leave Meta's free tier (usage.ts), retried on temporary failures, counted when sent. */
  private async executeSend(payload: Record<string, any>, messageType: 'message' | 'template', priority: Priority = 'important'): Promise<any> {
    const why = usage.blocked(priority);
    if (why) throw new QuotaError(`Not sent: ${why}`);
    for (let attempt = 0; ; attempt++) {
      try {
        const data = await this.sendOnce(payload, messageType);
        usage.record();
        return data;
      } catch (err: any) {
        if (!err.transient || attempt >= retryDelays.ms.length) throw err;
        console.warn(`[WHATSAPP] temporary failure (${err.message.slice(0, 120)}), retry ${attempt + 1} in ${retryDelays.ms[attempt] / 1000} s`);
        await sleep(retryDelays.ms[attempt]);
      }
    }
  }

  private async sendOnce(payload: Record<string, any>, messageType: 'message' | 'template'): Promise<any> {
    const startTime = Date.now();

    if (this.isSimulation) {
      const simResponse = {
        messaging_product: 'whatsapp',
        contacts: [{ input: payload.to, wa_id: payload.to }],
        messages: [{ id: `wamid.sim${Date.now()}` }]
      };
      webhookLogger.log({
        direction: 'outbound',
        type: messageType,
        httpStatus: 200,
        durationMs: Date.now() - startTime,
        payload,
        response: simResponse
      });
      return simResponse;
    }

    let status: number | null = null;
    let data: any = null;
    try {
      const res = await fetch(this.getApiUrl(), {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${this.token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS)
      });
      status = res.status;
      data = await res.json().catch(() => null);
      webhookLogger.log({
        direction: 'outbound',
        type: messageType,
        httpStatus: res.status,
        durationMs: Date.now() - startTime,
        payload,
        response: data,
        error: !res.ok ? JSON.stringify(data) : undefined
      });

      if (!res.ok) {
        throw Object.assign(new Error(`Meta API error (${res.status}): ${JSON.stringify(data)}`), { transient: isTransient(status, data), logged: true });
      }
      return data;
    } catch (err: any) {
      if (err.logged) throw err;
      err.transient = isTransient(status, data);
      webhookLogger.log({
        direction: 'outbound',
        type: 'error',
        httpStatus: 500,
        durationMs: Date.now() - startTime,
        payload,
        response: null,
        error: err.message
      });
      throw err;
    }
  }

  // Free-form text: only delivered inside the 24-hour window after the recipient's last message
  public async sendText(params: WhatsAppSendTextParams & { priority?: Priority }): Promise<any[]> {
    const to = params.to.replace(/[^0-9]/g, '');
    const results = [];
    for (const body of splitForWhatsApp(params.body)) {
      results.push(await this.executeSend({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to,
        type: 'text',
        text: { preview_url: Boolean(params.previewUrl), body }
      }, 'message', params.priority));
    }
    return results;
  }

  // A message with reply buttons (up to 3, titles ≤ 20 characters). A free service message inside the 24-hour window;
  // a tap comes back as an inbound message and opens a fresh window.
  public async sendButtons(params: { to: string; body: string; buttons: Array<{ id: string; title: string }>; priority?: Priority }): Promise<any> {
    return this.executeSend({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: params.to.replace(/[^0-9]/g, ''),
      type: 'interactive',
      interactive: {
        type: 'button',
        body: { text: params.body.slice(0, 1024) },
        action: { buttons: params.buttons.slice(0, 3).map(b => ({ type: 'reply', reply: { id: b.id, title: b.title.slice(0, 20) } })) }
      }
    }, 'message', params.priority);
  }

  // Pre-approved template: the only way to message someone outside the 24-hour window. Templates are charged by Meta
  // (and fail with no payment method on file), so they are off unless ALLOW_PAID_TEMPLATES=true. Yash's rule: no charges.
  public async sendTemplate(params: WhatsAppSendTemplateParams): Promise<any> {
    if (process.env.ALLOW_PAID_TEMPLATES !== 'true') throw new QuotaError('Templates are paid messages and are switched off (ALLOW_PAID_TEMPLATES)');
    return this.executeSend({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: params.to.replace(/[^0-9]/g, ''),
      type: 'template',
      template: {
        name: params.templateName,
        language: { code: params.languageCode },
        components: params.components || []
      }
    }, 'template');
  }

  public async markAsRead(messageId: string): Promise<void> {
    if (this.isSimulation) return;
    try {
      await fetch(this.getApiUrl(), {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${this.token}`,
          'Content-Type': 'application/json'
        },
        // Blue ticks plus WhatsApp's "typing…" bubble, shown until the reply is sent (at most 25 s)
        body: JSON.stringify({ messaging_product: 'whatsapp', status: 'read', message_id: messageId, typing_indicator: { type: 'text' } })
      });
    } catch (e) {
      console.warn('Failed to mark message as read:', e);
    }
  }
}

export const whatsappClient = new WhatsAppClient();
