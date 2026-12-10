import dns from 'dns';
import http from 'http';
import https from 'https';
import net from 'net';

import type { LinkPreview } from '../types/shared';

const TIMEOUT_MS = 6000;
const MAX_BYTES = 600 * 1024;
const MAX_REDIRECTS = 3;
const CACHE_MS = 24 * 60 * 60_000;
const FAILED_CACHE_MS = 10 * 60_000;
const CACHE_LIMIT = 1000;

/**
 * Addresses the server must never be made to fetch from: its own machine, the private network,
 * cloud metadata services and the like. Checked for every address a name resolves to, at the
 * moment of connecting, so a name cannot switch to a private address after the check.
 */
const blocked = new net.BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  blocked.addSubnet(address, prefix, 'ipv4');
}
for (const [address, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
  ['64:ff9b::', 96],
  ['2001:db8::', 32],
] as const) {
  blocked.addSubnet(address, prefix, 'ipv6');
}

export function isPublicAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 4) return !blocked.check(address, 'ipv4');
  if (family === 6) {
    // IPv4 written as IPv6 (::ffff:10.0.0.1) is judged as IPv4.
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
    if (mapped) return !blocked.check(mapped[1]!, 'ipv4');
    return !blocked.check(address, 'ipv6');
  }
  return false;
}

/** DNS lookup that refuses any non-public answer. */
const safeLookup: net.LookupFunction = (hostname, options, callback) => {
  dns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, '', 0);
    const list = addresses as dns.LookupAddress[];
    const bad = list.find((entry) => !isPublicAddress(entry.address));
    if (bad || list.length === 0) return callback(new Error('Blocked address'), '', 0);
    if ((options as dns.LookupOptions).all) return (callback as unknown as (e: null, a: dns.LookupAddress[]) => void)(null, list);
    return callback(null, list[0]!.address, list[0]!.family);
  });
};

interface Fetched {
  url: string;
  html: string;
}

function fetchOnce(target: URL): Promise<{ status: number; location: string | null; html: string; contentType: string }> {
  return new Promise((resolve, reject) => {
    if (net.isIP(target.hostname.replace(/^\[|\]$/g, '')) && !isPublicAddress(target.hostname.replace(/^\[|\]$/g, ''))) {
      reject(new Error('Blocked address'));
      return;
    }
    const client = target.protocol === 'https:' ? https : http;
    const request = client.get(
      target,
      {
        lookup: safeLookup,
        timeout: TIMEOUT_MS,
        headers: {
          'user-agent': 'Mozilla/5.0 (compatible; ChatWazobiaLinkPreview/1.0)',
          accept: 'text/html,application/xhtml+xml',
          'accept-encoding': 'identity',
          'accept-language': 'en',
        },
      },
      (response) => {
        const status = response.statusCode ?? 0;
        const contentType = String(response.headers['content-type'] ?? '');
        if (status >= 300 && status < 400) {
          response.resume();
          resolve({ status, location: response.headers.location ?? null, html: '', contentType });
          return;
        }
        if (status < 200 || status >= 300 || !/html/i.test(contentType)) {
          response.resume();
          resolve({ status, location: null, html: '', contentType });
          return;
        }
        let size = 0;
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => {
          size += chunk.length;
          chunks.push(chunk);
          // The tags we need are in <head>; stop once we have plenty.
          if (size >= MAX_BYTES || /<\/head>/i.test(chunk.toString('latin1'))) response.destroy();
        });
        const done = () => resolve({ status, location: null, html: Buffer.concat(chunks).toString('utf8'), contentType });
        response.on('end', done);
        response.on('close', done);
        response.on('error', done);
      },
    );
    request.on('timeout', () => request.destroy(new Error('Timed out')));
    request.on('error', reject);
  });
}

async function fetchHtml(raw: string): Promise<Fetched | null> {
  let current = new URL(raw);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    if (current.protocol !== 'http:' && current.protocol !== 'https:') return null;
    if (current.username || current.password) return null;
    if (current.port && !['80', '443', '8080', '8443'].includes(current.port)) return null;
    const result = await fetchOnce(current);
    if (result.location) {
      current = new URL(result.location, current);
      continue;
    }
    return result.html ? { url: current.toString(), html: result.html } : null;
  }
  return null;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };
function decode(text: string): string {
  return text
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+|#39);/gi, (whole, code: string) => {
      if (code.startsWith('#x') || code.startsWith('#X')) return String.fromCodePoint(parseInt(code.slice(2), 16));
      if (code.startsWith('#')) return String.fromCodePoint(parseInt(code.slice(1), 10));
      return ENTITIES[code.toLowerCase()] ?? whole;
    })
    .replace(/\s+/g, ' ')
    .trim();
}

function metaTags(html: string): Map<string, string> {
  const head = html.slice(0, MAX_BYTES);
  const tags = new Map<string, string>();
  for (const match of head.matchAll(/<meta\b[^>]*>/gi)) {
    const tag = match[0];
    const key = /(?:property|name)\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1]?.toLowerCase();
    const content = /content\s*=\s*("([^"]*)"|'([^']*)')/i.exec(tag);
    const value = content?.[2] ?? content?.[3];
    if (key && value && !tags.has(key)) tags.set(key, decode(value));
  }
  const title = /<title[^>]*>([^<]*)<\/title>/i.exec(head)?.[1];
  if (title) tags.set('<title>', decode(title));
  return tags;
}

export function parsePreview(html: string, pageUrl: string): LinkPreview {
  const tags = metaTags(html);
  const pick = (...keys: string[]) => keys.map((key) => tags.get(key)).find((value) => value && value.length > 0) ?? null;
  const page = new URL(pageUrl);
  let image = pick('og:image:secure_url', 'og:image', 'og:image:url', 'twitter:image', 'twitter:image:src');
  if (image) {
    try {
      const resolved = new URL(image, page);
      image = resolved.protocol === 'https:' || resolved.protocol === 'http:' ? resolved.toString() : null;
    } catch {
      image = null;
    }
  }
  const clip = (text: string | null, max: number) => (text && text.length > max ? `${text.slice(0, max - 1)}…` : text);
  return {
    url: pageUrl,
    domain: page.hostname.replace(/^www\./, ''),
    title: clip(pick('og:title', 'twitter:title', '<title>'), 200),
    description: clip(pick('og:description', 'twitter:description', 'description'), 300),
    image,
    siteName: clip(pick('og:site_name', 'application-name'), 80),
  };
}

const cache = new Map<string, { at: number; preview: LinkPreview | null }>();

/** OpenGraph details for a link, or a bare domain card when the page gives none. Never throws. */
export async function getLinkPreview(raw: string): Promise<LinkPreview> {
  const url = new URL(raw).toString();
  const hit = cache.get(url);
  const fallback: LinkPreview = { url, domain: new URL(url).hostname.replace(/^www\./, ''), title: null, description: null, image: null, siteName: null };
  if (hit && Date.now() - hit.at < (hit.preview ? CACHE_MS : FAILED_CACHE_MS)) return hit.preview ?? fallback;
  let preview: LinkPreview | null = null;
  try {
    const page = await fetchHtml(url);
    if (page) preview = { ...parsePreview(page.html, page.url), url };
  } catch {
    preview = null;
  }
  if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value as string);
  cache.set(url, { at: Date.now(), preview });
  return preview ?? fallback;
}
