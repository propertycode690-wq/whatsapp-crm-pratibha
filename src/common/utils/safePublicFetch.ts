import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

/**
 * SSRF-hardened fetch of a single public web page (GET only, no cookies, no auth).
 *
 * Protections:
 *  - only http/https, no URL credentials, only ports 80/443
 *  - blocks localhost / .local / .internal / single-label hosts and IP literals in private ranges
 *  - resolves DNS and rejects the request if ANY resolved address is non-public (IPv4 + IPv6)
 *  - connects to the validated address itself (pinned lookup) so DNS rebinding between
 *    validation and connection is not possible
 *  - redirects are followed manually (max 5) and every hop is fully re-validated
 *  - response size, time and content-type are bounded
 */

export class UnsafeUrlError extends Error {}
export class PageFetchError extends Error {}

export interface TransportRequest {
  url: URL;
  address: string;
  family: 4 | 6;
  headers: Record<string, string>;
  timeoutMs: number;
  maxBytes: number;
}
export interface TransportResponse {
  status: number;
  headers: Record<string, string | undefined>;
  body: Buffer;
  truncated: boolean;
}
export type PageTransport = (req: TransportRequest) => Promise<TransportResponse>;
export type HostLookup = (host: string) => Promise<Array<{ address: string; family: number }>>;

export interface FetchedPage {
  finalUrl: string;
  status: number;
  contentType: string;
  html: string;
  redirects: number;
  truncated: boolean;
}

export interface FetchPublicPageOptions {
  transport?: PageTransport;
  lookup?: HostLookup;
  maxRedirects?: number;
  timeoutMs?: number;
  maxBytes?: number;
}

export const DEFAULT_MAX_REDIRECTS = 5;
export const DEFAULT_TIMEOUT_MS = 10_000;
export const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;

const BLOCKED_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.localdomain', '.home.arpa', '.lan', '.intranet'];

export function isBlockedIPv4(ip: string): boolean {
  const p = ip.split('.').map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = p as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true; // multicast, reserved, broadcast
  return false;
}

function ipv6ToBytes(ip: string): number[] | null {
  let text = ip.toLowerCase();
  const zone = text.indexOf('%');
  if (zone >= 0) text = text.slice(0, zone);
  let tailV4: number[] | null = null;
  const lastColon = text.lastIndexOf(':');
  if (text.includes('.') && lastColon >= 0) {
    const v4 = text.slice(lastColon + 1);
    if (net.isIPv4(v4)) {
      const o = v4.split('.').map(Number);
      tailV4 = o;
      text = `${text.slice(0, lastColon + 1)}0:0`;
    } else {
      return null;
    }
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if ((halves.length === 1 && missing !== 0) || missing < 0) return null;
  const groups = halves.length === 2 ? [...head, ...Array(missing).fill('0'), ...tail] : head;
  if (groups.length !== 8) return null;
  const bytes: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    const v = parseInt(g, 16);
    bytes.push(v >> 8, v & 0xff);
  }
  if (tailV4) bytes.splice(12, 4, ...tailV4);
  return bytes;
}

export function isBlockedIPv6(ip: string): boolean {
  const b = ipv6ToBytes(ip);
  if (!b) return true;
  const embeddedV4 = (offset: number) => isBlockedIPv4(`${b[offset]}.${b[offset + 1]}.${b[offset + 2]}.${b[offset + 3]}`);
  const allZero = (from: number, to: number) => b.slice(from, to).every((x) => x === 0);

  if (allZero(0, 16)) return true; // ::
  if (allZero(0, 15) && b[15] === 1) return true; // ::1
  if (allZero(0, 10) && b[10] === 0xff && b[11] === 0xff) return embeddedV4(12); // ::ffff:a.b.c.d
  if (allZero(0, 12)) return true; // ::a.b.c.d (deprecated IPv4-compatible)
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && allZero(4, 12)) return embeddedV4(12); // 64:ff9b::/96
  if ((b[0]! & 0xfe) === 0xfc) return true; // fc00::/7 unique local
  if (b[0] === 0xfe && (b[1]! & 0xc0) === 0x80) return true; // fe80::/10 link-local
  if (b[0] === 0xff) return true; // multicast
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8) return true; // 2001:db8::/32
  if (b[0] === 0x20 && b[1] === 0x02) return embeddedV4(2); // 6to4
  if (b[0] === 0x01 && b[1] === 0x00 && allZero(2, 8)) return true; // 100::/64 discard
  return false;
}

export function isBlockedAddress(ip: string): boolean {
  if (net.isIPv4(ip)) return isBlockedIPv4(ip);
  if (net.isIPv6(ip)) return isBlockedIPv6(ip);
  return true;
}

/** Syntactic validation only (no DNS). Throws UnsafeUrlError. */
export function parsePublicUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new UnsafeUrlError('The website URL is not valid');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new UnsafeUrlError('Only http and https website URLs are allowed');
  }
  url.hash = ''; // fragments are never sent and must not distinguish sources
  if (url.username || url.password) {
    throw new UnsafeUrlError('URLs containing credentials are not allowed');
  }
  const port = url.port;
  if (port && port !== '80' && port !== '443') {
    throw new UnsafeUrlError('Only the standard web ports (80 and 443) are allowed');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  if (!host) throw new UnsafeUrlError('The website URL is not valid');
  if (net.isIP(host)) {
    if (isBlockedAddress(host)) throw new UnsafeUrlError('This address is not a public website');
    return url;
  }
  if (host === 'localhost' || BLOCKED_HOST_SUFFIXES.some((s) => host.endsWith(s)) || !host.includes('.')) {
    throw new UnsafeUrlError('Local or internal website addresses are not allowed');
  }
  return url;
}

const defaultLookup: HostLookup = async (host) => dns.lookup(host, { all: true, verbatim: true });

async function resolvePublicAddress(url: URL, lookup: HostLookup): Promise<{ address: string; family: 4 | 6 }> {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host)) {
    return { address: host, family: net.isIPv6(host) ? 6 : 4 };
  }
  let records: Array<{ address: string; family: number }>;
  try {
    records = await lookup(host);
  } catch {
    throw new PageFetchError('The website could not be reached (DNS lookup failed)');
  }
  if (!records || records.length === 0) {
    throw new PageFetchError('The website could not be reached (DNS lookup failed)');
  }
  // Every resolved address must be public, otherwise a mixed answer could be used to reach the inside.
  if (records.some((r) => isBlockedAddress(r.address))) {
    throw new UnsafeUrlError('This address is not a public website');
  }
  const first = records[0]!;
  return { address: first.address, family: net.isIPv6(first.address) ? 6 : 4 };
}

/** Real network transport: connects to the pre-validated address only. */
export const nodeTransport: PageTransport = (req) =>
  new Promise<TransportResponse>((resolve, reject) => {
    const lib = req.url.protocol === 'https:' ? https : http;
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      fn();
    };
    const request = lib.request(
      {
        protocol: req.url.protocol,
        hostname: req.url.hostname.replace(/^\[|\]$/g, ''),
        port: req.url.port || undefined,
        path: `${req.url.pathname}${req.url.search}`,
        method: 'GET',
        headers: req.headers,
        timeout: req.timeoutMs,
        // Pin the connection to the address that was validated.
        lookup: (_host: string, options: unknown, cb: (...args: unknown[]) => void) => {
          if (options && typeof options === 'object' && (options as { all?: boolean }).all) {
            cb(null, [{ address: req.address, family: req.family }]);
          } else {
            cb(null, req.address, req.family);
          }
        },
      } as https.RequestOptions,
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        let truncated = false;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > req.maxBytes) {
            const keep = chunk.length - (size - req.maxBytes);
            if (keep > 0) chunks.push(chunk.subarray(0, keep));
            truncated = true;
            res.destroy();
            return;
          }
          chunks.push(chunk);
        });
        const done = () =>
          finish(() =>
            resolve({
              status: res.statusCode ?? 0,
              headers: Object.fromEntries(
                Object.entries(res.headers).map(([k, v]) => [k.toLowerCase(), Array.isArray(v) ? v.join(', ') : v])
              ),
              body: Buffer.concat(chunks),
              truncated,
            })
          );
        res.on('end', done);
        res.on('close', done);
        res.on('error', () => (truncated ? done() : finish(() => reject(new PageFetchError('Connection interrupted')))));
      }
    );
    request.on('timeout', () => {
      request.destroy();
      finish(() => reject(new PageFetchError('The website took too long to respond')));
    });
    request.on('error', () => finish(() => reject(new PageFetchError('The website could not be reached'))));
    request.end();
  });

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function decodeBody(body: Buffer, contentType: string): string {
  const charset = /charset=([^;\s]+)/i.exec(contentType)?.[1]?.replace(/["']/g, '');
  try {
    return new TextDecoder(charset || 'utf-8').decode(body);
  } catch {
    return new TextDecoder('utf-8').decode(body);
  }
}

export async function fetchPublicPage(rawUrl: string, options: FetchPublicPageOptions = {}): Promise<FetchedPage> {
  const transport = options.transport ?? nodeTransport;
  const lookup = options.lookup ?? defaultLookup;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const deadline = Date.now() + timeoutMs * 2;

  let current = parsePublicUrl(rawUrl);
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    if (Date.now() > deadline) throw new PageFetchError('The website took too long to respond');
    const target = await resolvePublicAddress(current, lookup);

    const res = await transport({
      url: current,
      address: target.address,
      family: target.family,
      timeoutMs,
      maxBytes,
      headers: {
        Host: current.host,
        'User-Agent': 'WhatsAppCRM-KnowledgeBot/1.0',
        Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.1',
        'Accept-Encoding': 'identity',
      },
    });

    if (REDIRECT_STATUSES.has(res.status)) {
      const location = res.headers.location;
      if (!location) throw new PageFetchError('The website sent an invalid redirect');
      let next: URL;
      try {
        next = new URL(location, current);
      } catch {
        throw new PageFetchError('The website sent an invalid redirect');
      }
      // Every hop gets the full syntactic + DNS validation again.
      current = parsePublicUrl(next.toString());
      continue;
    }

    if (res.status === 401 || res.status === 403) {
      throw new PageFetchError('The page requires login or does not allow automated access');
    }
    if (res.status < 200 || res.status >= 300) {
      throw new PageFetchError(`The website responded with HTTP ${res.status}`);
    }
    const contentType = String(res.headers['content-type'] ?? '').toLowerCase();
    if (!/^(text\/html|application\/xhtml\+xml)\b/.test(contentType)) {
      throw new PageFetchError('The URL does not point to an HTML web page');
    }
    return {
      finalUrl: current.toString(),
      status: res.status,
      contentType,
      html: decodeBody(res.body, contentType),
      redirects: hop,
      truncated: res.truncated,
    };
  }
  throw new PageFetchError('The website redirected too many times');
}
