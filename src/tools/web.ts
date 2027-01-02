import dns from 'dns';
import http from 'http';
import https from 'https';
import net from 'net';
import zlib from 'zlib';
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
const PRIVATE = new net.BlockList();
for (const [range, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]] as const) PRIVATE.addSubnet(range, bits, 'ipv4');
const PUBLIC_V6 = new net.BlockList();
PUBLIC_V6.addSubnet('2000::', 3, 'ipv6');                       // the only range given to public IPv6 addresses
const TUNNEL_V6 = new net.BlockList();                          // these carry an IPv4 address inside (6to4, Teredo)
TUNNEL_V6.addSubnet('2002::', 16, 'ipv6');
TUNNEL_V6.addSubnet('2001::', 32, 'ipv6');

export function isPrivateAddress(ip: string): boolean {
  if (net.isIPv4(ip)) return PRIVATE.check(ip, 'ipv4');
  if (!net.isIPv6(ip)) return true;                             // not an address at all: refuse
  // An IPv4 address written as IPv6 is judged as IPv4, in both spellings: ::ffff:127.0.0.1 and ::ffff:7f00:1
  const mapped = new URL(`http://[${ip.split('%')[0]}]/`).hostname.match(/^\[::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})\]$/);
  if (mapped) {
    const [hi, lo] = [parseInt(mapped[1], 16), parseInt(mapped[2], 16)];
    return isPrivateAddress([hi >> 8, hi & 255, lo >> 8, lo & 255].join('.'));
  }
  return !PUBLIC_V6.check(ip, 'ipv6') || TUNNEL_V6.check(ip, 'ipv6');
}

const PRIVATE_LINK = 'That address is private or internal, so it is not read.';

function assertPublicUrl(raw: string): URL {
  const url = new URL(raw);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('Only http and https links can be read.');
  if (url.username || url.password) throw new Error('Links with credentials are not read.');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host) && isPrivateAddress(host)) throw new Error(PRIVATE_LINK);
  return url;
}

/** Looks a name up and refuses private addresses. The connection uses this very answer, so a name can't point to a
 *  public address when it is checked and to this server when it is opened. */
export const publicLookup: net.LookupFunction = (hostname, options, done) => {
  dns.lookup(hostname, { ...options, all: true }, (err, found) => {
    const addresses = (found || []) as dns.LookupAddress[];
    if (err) return done(err, '', 0);
    if (!addresses.length || addresses.some(a => isPrivateAddress(a.address))) return done(new Error(PRIVATE_LINK), '', 0);
    if (options.all) return (done as any)(null, addresses);
    done(null, addresses[0].address, addresses[0].family);
  });
};

interface Page { status: number; location: string; type: string; body: string }

/** One GET, no redirects followed, never keeping more than MAX_PAGE_BYTES (counted after unzipping). */
export function getOnce(url: URL, accept: string, lookup: net.LookupFunction = publicLookup): Promise<Page> {
  return new Promise((resolve, reject) => {
    const req = (url.protocol === 'https:' ? https : http).get(url, {
      lookup, agent: false, signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { 'User-Agent': UA, Accept: accept, 'Accept-Encoding': 'gzip, deflate, br' }
    }, res => {
      const page = { status: res.statusCode || 0, location: res.headers.location || '', type: res.headers['content-type'] || '' };
      const unzip = { gzip: zlib.createGunzip, deflate: zlib.createInflate, br: zlib.createBrotliDecompress }[String(res.headers['content-encoding'] || '').toLowerCase()];
      const stream: NodeJS.ReadableStream = unzip ? res.pipe(unzip()) : res;
      const chunks: Buffer[] = [];
      let size = 0;
      const finish = () => resolve({ ...page, body: Buffer.concat(chunks).toString('utf-8') });
      res.on('error', reject);
      stream.on('error', reject);
      stream.on('data', (c: Buffer) => {
        chunks.push(c);
        size += c.length;
        if (size > MAX_PAGE_BYTES) {
          finish();
          req.destroy();
        }
      });
      stream.on('end', finish);
    });
    req.on('error', reject);
  });
}

// Follows up to 3 redirects, checking every hop
export async function fetchPublic(raw: string, accept = 'text/html,application/xhtml+xml,*/*;q=0.8'): Promise<{ url: string; type: string; body: string }> {
  let url = assertPublicUrl(raw);
  for (let hop = 0; hop < 4; hop++) {
    const page = await getOnce(url, accept);
    if (page.status >= 300 && page.status < 400 && page.location) {
      url = assertPublicUrl(new URL(page.location, url).toString());
      continue;
    }
    if (page.status < 200 || page.status > 299) throw new Error(`The site answered HTTP ${page.status}.`);
    return { url: url.toString(), type: page.type, body: page.body };
  }
  throw new Error('Too many redirects.');
}

const bare = (s: string) => s.toLowerCase().replace(/https?:\/\/(www\.)?/g, '').replace(/\/+(?=$|[\s"'<>)\]])/g, '');
/** Opening a link also sends whatever is written in it. Text from a page, a photo or a forwarded message could ask the
 *  model to put private figures into a link, so once it has read anything (`reads`), it opens only links that are
 *  already in the conversation, word for word. */
export function linkAllowed(url: string, conversation: string, reads: boolean): boolean {
  return !reads || (Boolean(bare(url)) && bare(conversation).includes(bare(url)));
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
