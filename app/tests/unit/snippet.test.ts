import { describe, expect, it } from 'vitest';
import { focusSnippet } from '../../src/shared/snippet';

const text = (parts: { text: string; hl: boolean }[]) => parts.map(p => (p.hl ? `[${p.text}]` : p.text)).join('');

describe('focusSnippet', () => {
  it('starts a long snippet shortly before its first match, at a word start', () => {
    const parts = [
      { text: 'Le comité de pilotage a validé hier le calendrier général et les objectifs : atteindre 500 ', hl: false },
      { text: 'bêta-testeurs', hl: true },
      { text: ' actifs.', hl: false },
    ];
    const out = text(focusSnippet(parts, 24));
    expect(out.startsWith('… ')).toBe(true);
    expect(out).toContain('[bêta-testeurs] actifs.');
    expect(out.indexOf('[')).toBeLessThanOrEqual(2 + 24);
    expect(out).not.toMatch(/… \S*[^ ]objectifs/); // no word cut in the middle
  });

  it('keeps a snippet whose match is near the start, or without a match', () => {
    const near = [{ text: 'Plan de ', hl: false }, { text: 'lancement', hl: true }, { text: ' — Twake 2027', hl: false }];
    expect(focusSnippet(near)).toBe(near);
    const none = [{ text: 'rien de surligné ici, pourtant une phrase assez longue pour être coupée', hl: false }];
    expect(focusSnippet(none)).toBe(none);
  });

  it('keeps every part from the first match on, later matches included', () => {
    const parts = [
      { text: 'x '.repeat(40), hl: false },
      { text: 'mot', hl: true },
      { text: ' puis ', hl: false },
      { text: 'autre', hl: true },
    ];
    const out = focusSnippet(parts, 10);
    expect(out.slice(1)).toEqual(parts.slice(1));
    expect(out[0].text.startsWith('…')).toBe(true);
  });
});
