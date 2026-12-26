import crypto from 'node:crypto';

/**
 * Dependency-free readable-text extraction for simple server-rendered HTML pages.
 * Not a browser: JavaScript-rendered pages yield little text and are rejected by the caller.
 */

const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr',
]);
const NOISE_TAGS = new Set([
  'script', 'style', 'noscript', 'template', 'svg', 'canvas', 'iframe', 'object', 'embed', 'head', 'nav', 'footer',
  'aside', 'form', 'button', 'select', 'option', 'dialog', 'audio', 'video', 'map', 'picture',
]);
const NOISE_ATTR =
  /(cookie|consent|gdpr|ccpa|onetrust|cc-window|banner|popup|pop-up|modal|newsletter|subscribe|breadcrumb|sidebar|share|social|advert|\bads?\b|skip-link|screen-reader|sr-only|menu|navbar|offcanvas)/i;
const BLOCK_TAGS = new Set([
  'p', 'div', 'section', 'article', 'main', 'header', 'li', 'ul', 'ol', 'br', 'tr', 'table', 'h1', 'h2', 'h3', 'h4',
  'h5', 'h6', 'blockquote', 'pre', 'dl', 'dt', 'dd', 'figure', 'figcaption', 'address', 'hr', 'details', 'summary',
]);

const ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', rsquo: '\u2019', lsquo: '\u2018', ldquo: '\u201c',
  rdquo: '\u201d', ndash: '\u2013', mdash: '\u2014', hellip: '\u2026', copy: '\u00a9', reg: '\u00ae', trade: '\u2122',
  euro: '\u20ac', pound: '\u00a3', yen: '\u00a5', cent: '\u00a2', bull: '\u2022', middot: '\u00b7', laquo: '\u00ab',
  raquo: '\u00bb', times: '\u00d7', deg: '\u00b0',
};

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (m, body: string) => {
    if (body[0] === '#') {
      const code = body[1]?.toLowerCase() === 'x' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return ' ';
      try {
        return String.fromCodePoint(code);
      } catch {
        return ' ';
      }
    }
    return ENTITIES[body.toLowerCase()] ?? m;
  });
}

function attr(attrs: string, name: string): string {
  const m = new RegExp(`(?:^|\\s)${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i').exec(attrs);
  return m ? (m[2] ?? m[3] ?? m[4] ?? '') : '';
}

function isNoiseElement(tag: string, attrs: string): boolean {
  if (NOISE_TAGS.has(tag)) return true;
  if (/(?:^|\s)hidden(?:\s|=|$)/i.test(attrs)) return true;
  if (attr(attrs, 'aria-hidden').toLowerCase() === 'true') return true;
  if (/display\s*:\s*none|visibility\s*:\s*hidden/i.test(attr(attrs, 'style'))) return true;
  const role = attr(attrs, 'role').toLowerCase();
  if (['navigation', 'banner', 'contentinfo', 'complementary', 'dialog', 'alertdialog', 'search'].includes(role)) {
    return true;
  }
  const idClass = `${attr(attrs, 'id')} ${attr(attrs, 'class')}`;
  return idClass.trim().length > 0 && NOISE_ATTR.test(idClass);
}

export interface ExtractedPage {
  title: string;
  text: string;
}

export function extractReadableText(html: string): ExtractedPage {
  const source = html.replace(/<!--[\s\S]*?-->/g, ' ').replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, ' ');

  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(source);
  const ogTitle = /<meta[^>]+property\s*=\s*["']og:title["'][^>]*>/i.exec(source);
  let title = titleMatch?.[1] ?? '';
  if (!title.trim() && ogTitle) title = attr(ogTitle[0], 'content');
  title = decodeEntities(title).replace(/\s+/g, ' ').trim();

  const tagRe = /<(\/)?([a-zA-Z][a-zA-Z0-9:-]*)([^>]*)>/g;
  const stack: Array<{ name: string; noise: boolean; main: boolean }> = [];
  let noiseDepth = 0;
  let mainDepth = 0;
  let all = '';
  let mainOnly = '';
  let last = 0;

  const emit = (chunk: string) => {
    if (noiseDepth > 0 || !chunk) return;
    all += chunk;
    if (mainDepth > 0) mainOnly += chunk;
  };
  const emitText = (raw: string) => {
    if (!raw) return;
    // Source line breaks are plain whitespace in HTML; only block-level tags create line breaks.
    emit(decodeEntities(raw.replace(/\s+/g, ' ')));
  };

  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(source)) !== null) {
    emitText(source.slice(last, m.index));
    last = tagRe.lastIndex;
    const closing = Boolean(m[1]);
    const name = (m[2] ?? '').toLowerCase();
    const attrs = m[3] ?? '';

    // Raw-text elements: skip their whole body without tokenising it.
    if (!closing && (name === 'script' || name === 'style')) {
      const end = new RegExp(`</${name}\\s*>`, 'ig');
      end.lastIndex = last;
      const found = end.exec(source);
      tagRe.lastIndex = found ? end.lastIndex : source.length;
      last = tagRe.lastIndex;
      continue;
    }

    if (closing) {
      const idx = stack.map((s) => s.name).lastIndexOf(name);
      if (idx >= 0) {
        while (stack.length > idx) {
          const popped = stack.pop()!;
          if (popped.noise) noiseDepth -= 1;
          if (popped.main) mainDepth -= 1;
        }
      }
      if (BLOCK_TAGS.has(name)) emit('\n');
      continue;
    }

    if (BLOCK_TAGS.has(name)) emit('\n');
    if (VOID_TAGS.has(name) || /\/\s*$/.test(attrs)) continue;
    const noise = isNoiseElement(name, attrs);
    const main = (name === 'main' || name === 'article') && !noise;
    stack.push({ name, noise, main });
    if (noise) noiseDepth += 1;
    if (main) mainDepth += 1;
  }
  emitText(source.slice(last));

  const normalized = normalizeText(all);
  const mainNormalized = normalizeText(mainOnly);
  // Prefer the <main>/<article> region when it holds the substantive content.
  const text = mainNormalized.length >= 200 ? mainNormalized : normalized;
  return { title, text };
}

export function normalizeText(raw: string): string {
  const seenShort = new Map<string, number>();
  const lines: string[] = [];
  for (const rawLine of raw.replace(/\r/g, '\n').split('\n')) {
    const line = rawLine
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u200b-\u200d\ufeff]/g, '')
      .replace(/[ \t\u00a0]+/g, ' ')
      .trim();
    if (!line) continue;
    if (lines.length > 0 && lines[lines.length - 1] === line) continue;
    if (line.length <= 40) {
      // Repeated short lines are almost always menu / widget residue.
      const n = (seenShort.get(line) ?? 0) + 1;
      seenShort.set(line, n);
      if (n > 2) continue;
    }
    lines.push(line);
  }
  return lines.join('\n');
}

export const WEBSITE_CHUNK_MAX_CHARS = 3500;
export const WEBSITE_MAX_CHUNKS = 8;
export const WEBSITE_MIN_TEXT_CHARS = 80;

export function chunkText(
  text: string,
  maxChars = WEBSITE_CHUNK_MAX_CHARS,
  maxChunks = WEBSITE_MAX_CHUNKS
): { chunks: string[]; truncated: boolean } {
  const pieces: string[] = [];
  for (const para of text.split('\n')) {
    if (para.length <= maxChars) {
      pieces.push(para);
      continue;
    }
    let rest = para;
    while (rest.length > maxChars) {
      let cut = rest.lastIndexOf('. ', maxChars);
      if (cut < maxChars * 0.5) cut = rest.lastIndexOf(' ', maxChars);
      if (cut < maxChars * 0.5) cut = maxChars;
      pieces.push(rest.slice(0, cut + 1).trim());
      rest = rest.slice(cut + 1).trim();
    }
    if (rest) pieces.push(rest);
  }

  const chunks: string[] = [];
  let buf = '';
  for (const piece of pieces) {
    if (buf && buf.length + 1 + piece.length > maxChars) {
      chunks.push(buf);
      buf = piece;
    } else {
      buf = buf ? `${buf}\n${piece}` : piece;
    }
  }
  if (buf) chunks.push(buf);
  return { chunks: chunks.slice(0, maxChunks), truncated: chunks.length > maxChunks };
}

/** Stable key for "same source": lowercase host, no fragment, no default port, no trailing slash on root. */
export function normalizeSourceUrl(rawUrl: string): string {
  const u = new URL(rawUrl);
  u.hash = '';
  u.hostname = u.hostname.toLowerCase();
  if ((u.protocol === 'http:' && u.port === '80') || (u.protocol === 'https:' && u.port === '443')) u.port = '';
  let out = u.toString();
  if (u.pathname === '/' && !u.search) out = out.replace(/\/$/, '');
  return out;
}

export function hashContent(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex');
}
