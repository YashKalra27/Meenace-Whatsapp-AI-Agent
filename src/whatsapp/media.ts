// Photos, voice notes and documents the owner sends: fetched from Meta's media API and handed to Gemini inline.
const API_VERSION = 'v21.0';
const MAX_BYTES = 15 * 1024 * 1024;
// What Gemini reads directly. Office files and others get a polite "can't read that".
const SUPPORTED = /^(image\/(jpeg|png|webp|heic|heif)|audio\/(ogg|mpeg|mp4|aac|amr|wav|webm|x-m4a)|application\/pdf|text\/(plain|csv|html))/;

export interface InboundMedia {
  id: string;
  mimeType: string;
  kind: 'image' | 'audio' | 'document' | 'video' | 'sticker';
  caption?: string;
  filename?: string;
}

export function extractMedia(msg: any): InboundMedia | null {
  for (const kind of ['image', 'audio', 'document', 'video', 'sticker'] as const) {
    const m = msg?.[kind];
    if (msg?.type === kind && m?.id) {
      return { id: m.id, mimeType: String(m.mime_type || '').split(';')[0].trim(), kind, caption: m.caption, filename: m.filename };
    }
  }
  return null;
}

export function isSupported(mimeType: string): boolean {
  return SUPPORTED.test(mimeType);
}

export async function downloadMedia(mediaId: string): Promise<{ mimeType: string; data: string }> {
  const token = process.env.WHATSAPP_TOKEN || '';
  if (!token) throw new Error('WhatsApp is not configured');
  const metaRes = await fetch(`https://graph.facebook.com/${API_VERSION}/${encodeURIComponent(mediaId)}`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(20000)
  });
  const meta: any = await metaRes.json();
  if (!metaRes.ok || !meta.url) throw new Error(`media lookup failed (${metaRes.status})`);
  if (meta.file_size && meta.file_size > MAX_BYTES) throw new Error('the file is larger than 15 MB');
  const fileRes = await fetch(meta.url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(60000) });
  if (!fileRes.ok) throw new Error(`media download failed (${fileRes.status})`);
  const buf = Buffer.from(await fileRes.arrayBuffer());
  if (buf.length > MAX_BYTES) throw new Error('the file is larger than 15 MB');
  return { mimeType: String(meta.mime_type || '').split(';')[0].trim(), data: buf.toString('base64') };
}
