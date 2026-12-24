// Snippets of the full-text search (ADR 028): `search.query` and the platform's search return a sentence of the
// file's text cut into parts, the matched words marked. The list of the launcher has one line for it: a matched
// word far in the sentence would be cut off at its end, so the line starts a little before the first match.

import type { SnippetPart } from '../service/contract';

/** Characters of context kept before the first matched word on a one-line snippet. */
export const LEAD_CHARS = 24;

/**
 * The snippet starting at most `lead` characters before its first matched word, at a word start, with « … » when
 * text was dropped. Unchanged when the first match is already near the start, or when nothing is matched.
 */
export function focusSnippet(parts: SnippetPart[], lead = LEAD_CHARS): SnippetPart[] {
  const first = parts.findIndex(p => p.hl);
  if (first < 0) return parts;
  const before = parts.slice(0, first).map(p => p.text).join('');
  if (before.length <= lead) return parts;
  let cut = before.length - lead;
  // Start at the next word: never in the middle of one.
  const space = before.slice(cut).search(/\s/);
  cut = space < 0 ? before.length : cut + space + 1;
  const kept = before.slice(cut).replace(/^\s+/, '');
  return [{ text: `…${kept ? ` ${kept}` : ' '}`, hl: false }, ...parts.slice(first)];
}
