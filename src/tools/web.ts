import dns from 'dns/promises';
import net from 'net';
import { AgentTool } from './types.js';

// Free, key-less sources for current information: Google News RSS, Wikipedia's API, and reading a public page.
// (Gemini's built-in Google Search grounding isn't included in the free tier.)
const UA = 'Meenace/1.0 (personal WhatsApp assistant)';
const TIMEOUT_MS = 15000;
const MAX_PAGE_BYTES = 2_000_000;
const MAX_PAGE_CHARS = 8000;

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
export function decodeEntities(s: string): string {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&([a-z]+);/gi, (m, n) => ENTITIES[n.toLowerCase()] ?? m);
}

// Loopback, private, link-local, CGNAT (Tailscale), multicast and reserved ranges: never fetched, so a link can't
// reach Kalvion, n8n or anything else on this server or its private networks.
export function isPrivateAddress(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19));
  }
  const v6 = ip.toLowerCase();
  if (v6.startsWith('::ffff:')) return isPrivateAddress(v6.slice(7));
  return v6 === '::' || v6 === '::1' || v6.startsWith('fc') || v6.startsWith('fd') || v6.startsWith('fe8') || v6.startsWith('fe9') ||
    v6.startsWith('fea') || v6.startsWith('feb') || v6.startsWith('ff');
}

async function assertPublicUrl(raw: string): Promise<URL> {
  const url = new URL(raw);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('Only http and https links can be read.');
  if (url.username || url.password) throw new Error('Links with credentials are not read.');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const addresses = net.isIP(host) ? [host] : (await dns.lookup(host, { all: true })).map(a => a.address);
  if (!addresses.length || addresses.some(isPrivateAddress)) throw new Error('That address is private or internal, so it is not read.');
  return url;
}

// Follows up to 3 redirects, checking every hop, and stops reading past MAX_PAGE_BYTES
export async function fetchPublic(raw: string, accept = 'text/html,application/xhtml+xml,*/*;q=0.8'): Promise<{ url: string; type: string; body: string }> {
  let url = await assertPublicUrl(raw);
  for (let hop = 0; hop < 4; hop++) {
    const res = await fetch(url, { redirect: 'manual', headers: { 'User-Agent': UA, Accept: accept }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      url = await assertPublicUrl(new URL(res.headers.get('location')!, url).toString());
      continue;
    }
    if (!res.ok) throw new Error(`The site answered HTTP ${res.status}.`);
    const reader = res.body?.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (reader) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      chunks.push(value);
      size += value.length;
      if (size > MAX_PAGE_BYTES) {
        await reader.cancel();
        break;
      }
    }
    return { url: url.toString(), type: res.headers.get('content-type') || '', body: Buffer.concat(chunks).toString('utf-8') };
  }
  throw new Error('Too many redirects.');
}

export function htmlToText(html: string): { title: string; text: string } {
  const title = decodeEntities((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '').trim());
  const text = decodeEntities(
    html
      .replace(/<(script|style|noscript|svg|head|title|nav|footer|form)[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<\/(p|div|li|h[1-6]|tr|br|section|article)>/gi, '\n')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
  )
    .replace(/[ \t\f\r]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim();
  return { title, text };
}

export function parseRss(xml: string, limit: number) {
  const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].slice(0, limit);
  const tag = (s: string, t: string) => decodeEntities((s.match(new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`))?.[1] || '').trim());
  return items.map(([, it]) => ({
    title: tag(it, 'title'),
    source: tag(it, 'source'),
    published: tag(it, 'pubDate'),
    link: tag(it, 'link')
  }));
}

export const webTools: AgentTool[] = [
  {
    declaration: {
      name: 'news_headlines',
      description:
        'Latest news headlines from Google News (India edition), for anything current: events, companies, markets, sports, people. Give a search query, or none for top stories. Returns titles, sources and publish times; say they are headlines and cite the source.',
      parametersJsonSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'What to search news for. Leave empty for top stories.' },
          limit: { type: 'number', description: '1-15, default 8.' }
        }
      }
    },
    run: async args => {
      const q = String(args.query || '').trim();
      const limit = Math.min(Math.max(Number(args.limit) || 8, 1), 15);
      const url = q
        ? `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=en-IN&gl=IN&ceid=IN:en`
        : 'https://news.google.com/rss?hl=en-IN&gl=IN&ceid=IN:en';
      try {
        const { body } = await fetchPublic(url, 'application/rss+xml,application/xml');
        const items = parseRss(body, limit);
        return items.length ? { query: q || 'top stories', items } : { query: q, items: [], note: 'No news found.' };
      } catch (err: any) {
        return { error: `News unavailable: ${err.message}` };
      }
    }
  },
  {
    declaration: {
      name: 'wikipedia_lookup',
      description: 'Look up a person, place, company, concept or event on English Wikipedia: returns the best-matching article\'s summary and link. Good for facts that may have changed since your training.',
      parametersJsonSchema: {
        type: 'object',
        properties: { query: { type: 'string' } },
        required: ['query']
      }
    },
    run: async args => {
      const q = String(args.query || '').trim();
      if (!q) return { error: 'Nothing to look up.' };
      try {
        const search = JSON.parse((await fetchPublic(`https://en.wikipedia.org/w/rest.php/v1/search/page?q=${encodeURIComponent(q)}&limit=3`, 'application/json')).body);
        const pages = search.pages || [];
        if (!pages.length) return { query: q, found: false };
        const summary = JSON.parse((await fetchPublic(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(pages[0].key)}`, 'application/json')).body);
        return {
          title: summary.title,
          description: summary.description,
          summary: summary.extract,
          url: summary.content_urls?.desktop?.page,
          other_matches: pages.slice(1).map((p: any) => p.title)
        };
      } catch (err: any) {
        return { error: `Wikipedia unavailable: ${err.message}` };
      }
    }
  },
  {
    declaration: {
      name: 'read_web_page',
      description: 'Read the text of a public web page, e.g. a link the owner sends or a news link from news_headlines, so you can summarise or answer questions about it.',
      parametersJsonSchema: {
        type: 'object',
        properties: { url: { type: 'string' } },
        required: ['url']
      }
    },
    run: async args => {
      try {
        const page = await fetchPublic(String(args.url || ''));
        if (/json/.test(page.type)) return { url: page.url, text: page.body.slice(0, MAX_PAGE_CHARS) };
        if (!/html|text\/plain|xml/.test(page.type)) return { error: `It is not a web page (${page.type || 'unknown type'}).` };
        const { title, text } = htmlToText(page.body);
        return { url: page.url, title, text: text.slice(0, MAX_PAGE_CHARS), truncated: text.length > MAX_PAGE_CHARS };
      } catch (err: any) {
        return { error: `Could not read the page: ${err.message}` };
      }
    }
  }
];
