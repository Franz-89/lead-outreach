import type { Adf } from './types.js';

export const ACTIVITY_MARKER = 'lead-outreach:';

const paragraph = (text: string) => ({
  type: 'paragraph',
  content: text === '' ? [] : [{ type: 'text', text }],
});

/** Builds an ADF doc with one paragraph per line of text. */
export function textToAdf(text: string): Adf {
  return { type: 'doc', version: 1, content: text.split('\n').map(paragraph) };
}

/** ADF doc from ready-made block nodes. */
export function adfDoc(content: unknown[]): Adf {
  return { type: 'doc', version: 1, content };
}

export function adfHeading(text: string, level = 3) {
  return { type: 'heading', attrs: { level }, content: [{ type: 'text', text }] };
}

export function adfParagraph(text: string) {
  return paragraph(text);
}

export function adfInfoPanel(text: string) {
  return { type: 'panel', attrs: { panelType: 'info' }, content: [paragraph(text)] };
}

type Node = { type?: unknown; text?: unknown; content?: unknown; attrs?: unknown };

const isNode = (v: unknown): v is Node => typeof v === 'object' && v !== null;
const BLOCKS = new Set(['paragraph', 'heading', 'panel', 'blockquote', 'listItem', 'codeBlock']);

function collect(node: unknown, out: string[]): void {
  if (!isNode(node)) return;
  if (typeof node.text === 'string') out.push(node.text);
  if (Array.isArray(node.content)) {
    for (const child of node.content) {
      collect(child, out);
      if (isNode(child) && typeof child.type === 'string' && BLOCKS.has(child.type)) out.push('\n');
    }
  }
}

/** Plain text of an ADF document, blocks separated by newlines. Non-ADF input yields ''. */
export function adfToText(doc: unknown): string {
  const parts: string[] = [];
  collect(doc, parts);
  return parts.join('').replace(/\n+$/, '');
}

/**
 * Finds the machine-readable marker inside an `info` panel and returns its parsed JSON.
 * Returns null when the document has no marker or the JSON is malformed. Never throws.
 */
export function findPanelMarker(doc: unknown): unknown {
  if (!isNode(doc) || !Array.isArray(doc.content)) return null;
  for (const node of doc.content) {
    if (!isNode(node) || node.type !== 'panel') continue;
    const text = adfToText(node);
    if (!text.startsWith(ACTIVITY_MARKER)) continue;
    try {
      return JSON.parse(text.slice(ACTIVITY_MARKER.length));
    } catch {
      return null;
    }
  }
  return null;
}
