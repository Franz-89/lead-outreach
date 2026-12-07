import { detect } from 'tinyld';

/** Below this many characters of text the detector is not reliable and the fallback is used. */
export const MIN_DETECT_CHARS = 25;

/**
 * Language (ISO 639-1) of the reply text itself, detected offline. `text` must already have the quoted
 * history removed. Short or undetermined text yields `fallback` (the lead's language).
 */
export function detectReplyLanguage(text: string, fallback: string): string {
  const clean = text.replace(/https?:\/\/\S+|\S+@\S+/g, ' ').replace(/\s+/g, ' ').trim();
  if (clean.length < MIN_DETECT_CHARS) return fallback;
  const lang = detect(clean);
  return /^[a-z]{2}$/.test(lang) ? lang : fallback;
}
