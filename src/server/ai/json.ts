/**
 * Returns the first syntactically valid top-level JSON object found in `text`
 * (models often wrap JSON in prose or code fences), or `undefined` if none.
 */
export function extractFirstJsonObject(text: string): unknown {
  for (let start = text.indexOf('{'); start !== -1; start = text.indexOf('{', start + 1)) {
    const end = findObjectEnd(text, start);
    if (end === -1) continue;
    try {
      const value: unknown = JSON.parse(text.slice(start, end + 1));
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value;
    } catch {
      // not valid JSON from this brace; try the next one
    }
  }
  return undefined;
}

/** Index of the brace closing the object opened at `start`, string-aware; -1 if unbalanced. */
function findObjectEnd(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === '\\') i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return i;
  }
  return -1;
}
