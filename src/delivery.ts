import { memoryStore } from './memory/store.js';
import { whatsappClient } from './whatsapp/client.js';
import { windowManager } from './whatsapp/windowManager.js';

// WhatsApp allows free-form messages only within 24 h of the person's last message. Inside it, send; outside it,
// hold the message for their next one ("While you were away"), or drop it when it would be stale by then.
export async function deliver(phone: string, text: string, opts: { holdIfClosed?: boolean; key?: string } = {}): Promise<'sent' | 'held' | 'dropped'> {
  const to = String(phone || '').replace(/[^0-9]/g, '');
  if (to && windowManager.isFreeformAllowed(to)) {
    try {
      await whatsappClient.sendText({ to, body: text });
      return 'sent';
    } catch (err: any) {
      console.warn('[DELIVERY] send failed:', err.message);
    }
  }
  if (opts.holdIfClosed === false) return 'dropped';
  memoryStore.addMissed(to, text, opts.key);
  return 'held';
}
