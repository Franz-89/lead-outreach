import sanitizeHtml from 'sanitize-html';
import type { SpaceConfig } from '../../shared/schemas.js';

const SAFE_STYLE = [
  /^color$/i,
  /^background-color$/i,
  /^font(-[a-z]+)?$/i,
  /^text-[a-z-]+$/i,
  /^line-height$/i,
  /^margin(-[a-z]+)?$/i,
  /^padding(-[a-z]+)?$/i,
  /^width$/i,
  /^height$/i,
  /^max-width$/i,
  /^border(-[a-z-]+)?$/i,
  /^vertical-align$/i,
  /^display$/i,
  /^letter-spacing$/i,
];

/** A declaration value that could load something or run code. */
const UNSAFE_VALUE = /url\s*\(|expression\s*\(|javascript:|@import|<|>|[\\]/i;

function filterStyle(style: string): string {
  return style
    .split(';')
    .map((decl) => decl.trim())
    .filter((decl) => {
      const colon = decl.indexOf(':');
      if (colon < 1) return false;
      const prop = decl.slice(0, colon).trim();
      const value = decl.slice(colon + 1).trim();
      return value !== '' && SAFE_STYLE.some((re) => re.test(prop)) && !UNSAFE_VALUE.test(value);
    })
    .join('; ');
}

const cellAttrs = ['width', 'height', 'align', 'valign', 'colspan', 'rowspan', 'style', 'bgcolor'];

/** Allowlist sanitizer for an email signature: formatting, links, images, tables; no scripts, forms or embedded images. */
export function sanitizeSignatureHtml(html: string): string {
  const clean = sanitizeHtml(html, {
    allowedTags: [
      'a', 'b', 'strong', 'i', 'em', 'u', 's', 'br', 'p', 'div', 'span', 'img', 'table', 'thead', 'tbody', 'tr', 'td',
      'th', 'hr', 'small', 'font', 'h1', 'h2', 'h3', 'h4', 'ul', 'ol', 'li',
    ],
    allowedAttributes: {
      a: ['href', 'title', 'target', 'rel'],
      img: ['src', 'alt', 'width', 'height', 'style'],
      table: cellAttrs,
      thead: cellAttrs,
      tbody: cellAttrs,
      tr: cellAttrs,
      td: cellAttrs,
      th: cellAttrs,
      font: ['color', 'size', 'face'],
      '*': ['style'],
    },
    allowedSchemes: ['https', 'http', 'mailto', 'tel'],
    allowedSchemesByTag: { img: ['https', 'http'] },
    allowProtocolRelative: false,
    disallowedTagsMode: 'discard',
    transformTags: {
      a: (tagName, attribs) => {
        const next: Record<string, string> = { ...attribs, rel: 'noopener' };
        if (next.target !== '_blank') delete next.target;
        return { tagName, attribs: next };
      },
    },
    exclusiveFilter: (frame) => frame.tag === 'img' && !frame.attribs.src,
  });
  // sanitize-html keeps `style` verbatim: filter the declarations in a second pass over the cleaned markup.
  return clean
    .replace(/\sstyle="([^"]*)"/gi, (_m, value: string) => {
      const decoded = value.replace(/&quot;/g, '"').replace(/&amp;/g, '&');
      const filtered = filterStyle(decoded).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
      return filtered ? ` style="${filtered}"` : '';
    })
    .trim();
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1]!.toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

/** Plain-text version of a signature: blocks and `<br>` become newlines, links `text (url)`, images their alt text. */
export function signatureToText(html: string): string {
  let s = html;
  s = s.replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, '');
  s = s.replace(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi, (_m, attrs: string, inner: string) => {
    const href = /\shref\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(` ${attrs}`);
    const url = decodeEntities(href?.[1] ?? href?.[2] ?? '').trim();
    const text = decodeEntities(inner.replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();
    if (!url) return inner;
    if (/^(mailto|tel):/i.test(url)) return text || url.replace(/^(mailto|tel):/i, '');
    const bare = (u: string): string => u.replace(/^https?:\/\//i, '').replace(/\/$/, '');
    if (!text || bare(text) === bare(url)) return url;
    return `${text} (${url})`;
  });
  s = s.replace(/<img\b[^>]*>/gi, (tag) => {
    const alt = /\salt\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
    return alt ? decodeEntities(alt[1] ?? alt[2] ?? '').trim() : '';
  });
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<\/(p|div|tr|li|h[1-6]|table|ul|ol)\s*>/gi, '\n');
  s = s.replace(/<\/(td|th)\s*>/gi, ' ');
  s = s.replace(/<hr\b[^>]*>/gi, '\n');
  s = s.replace(/<[^>]*>/g, '');
  s = decodeEntities(s);
  return s
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export interface ResolvedSignature {
  text: string;
  /** Sanitized HTML; only present when the space has an HTML signature. */
  html?: string;
}

/** The signature of a space: its HTML one when set, otherwise the simple sender name + company. */
export function resolveSignature(cfg: Pick<SpaceConfig, 'company' | 'signatureHtml'>, displayName: string): ResolvedSignature {
  const html = sanitizeSignatureHtml(cfg.signatureHtml ?? '');
  if (html !== '') {
    const text = signatureToText(html);
    if (text !== '') return { html, text };
  }
  return { text: displayName ? `${displayName}\n${cfg.company}` : cfg.company };
}
