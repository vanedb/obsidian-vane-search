import { describe, it, expect } from 'vitest';
import { chunkWholeFile, estimateTokens, CHUNKER_VERSION, MAX_EMBED_CHARS, MAX_EMBED_TOKENS } from '../../src/chunker/whole-file';

describe('chunkWholeFile', () => {
  it('produces one chunk with title-prefixed embedded text', () => {
    const [c] = chunkWholeFile('notes/Coffee Brewing.md', 'Grind fine.\nUse 95C water.');
    expect(c.row.occurrenceId).toBe('notes/Coffee Brewing.md#0');
    expect(c.row.path).toBe('notes/Coffee Brewing.md');
    expect(c.row.breadcrumb).toBe('Coffee Brewing');
    expect(c.embeddedText).toBe('Coffee Brewing\n\nGrind fine.\nUse 95C water.');
    expect(c.row.inputHash).toMatch(/^[0-9a-f]{16}$/);
  });

  it('hash is stable and changes with content OR title', () => {
    const a = chunkWholeFile('a.md', 'same')[0].row.inputHash;
    expect(chunkWholeFile('a.md', 'same')[0].row.inputHash).toBe(a);
    expect(chunkWholeFile('a.md', 'different')[0].row.inputHash).not.toBe(a);
    // title is part of the embedded text ⇒ basename rename re-embeds (spec)
    expect(chunkWholeFile('b.md', 'same')[0].row.inputHash).not.toBe(a);
    // folder move keeps title ⇒ same hash ⇒ re-embed is free (spec)
    expect(chunkWholeFile('other/folder/a.md', 'same')[0].row.inputHash).toBe(a);
  });

  it('skips YAML frontmatter', () => {
    const plain = chunkWholeFile('n.md', 'body text')[0];
    const fm = chunkWholeFile('n.md', '---\ntags: [x]\n---\nbody text')[0];
    expect(fm.embeddedText).toBe(plain.embeddedText);
    expect(fm.row.inputHash).toBe(plain.row.inputHash);
  });

  it('skips YAML frontmatter written with Windows line endings', () => {
    const plain = chunkWholeFile('n.md', 'body text')[0];
    const content = '---\r\ntags: [x]\r\n---\r\nbody text';
    const fm = chunkWholeFile('n.md', content)[0];
    expect(fm.embeddedText).toBe(plain.embeddedText);
    expect(fm.row.inputHash).toBe(plain.row.inputHash);
    expect(content.slice(fm.row.offsets[0], fm.row.offsets[1])).toBe('body text');
  });

  it('does not treat a leading horizontal rule as frontmatter', () => {
    const content = '---\nA paragraph after a horizontal rule.';
    const [c] = chunkWholeFile('n.md', content);
    expect(c.embeddedText).toBe('n\n\n---\nA paragraph after a horizontal rule.');
    expect(content.slice(c.row.offsets[0], c.row.offsets[1])).toBe(content);
  });

  it('skips empty YAML frontmatter', () => {
    const plain = chunkWholeFile('n.md', 'body')[0];
    const content = '---\n---\nbody';
    const fm = chunkWholeFile('n.md', content)[0];
    expect(fm.embeddedText).toBe(plain.embeddedText);
    expect(fm.row.inputHash).toBe(plain.row.inputHash);
    expect(content.slice(fm.row.offsets[0], fm.row.offsets[1])).toBe('body');
  });

  it('skips empty YAML frontmatter written with Windows line endings', () => {
    const plain = chunkWholeFile('n.md', 'body')[0];
    const content = '---\r\n---\r\nbody';
    const fm = chunkWholeFile('n.md', content)[0];
    expect(fm.embeddedText).toBe(plain.embeddedText);
    expect(fm.row.inputHash).toBe(plain.row.inputHash);
    expect(content.slice(fm.row.offsets[0], fm.row.offsets[1])).toBe('body');
  });

  it.each([
    ['LF', '---\n---\nfirst part\n\n---\nsecond part', 'first part\n\n---\nsecond part'],
    ['CRLF', '---\r\n---\r\nfirst part\r\n\r\n---\r\nsecond part', 'first part\r\n\r\n---\r\nsecond part'],
  ])('keeps the text between empty frontmatter and a later horizontal rule (%s)', (_eol, content, body) => {
    const [c] = chunkWholeFile('n.md', content);
    expect(c.embeddedText).toBe(`n\n\n${body}`);
    expect(content.slice(c.row.offsets[0], c.row.offsets[1])).toBe(body);
  });

  it('treats empty frontmatter with no body as an empty note', () => {
    const [c] = chunkWholeFile('Ideas.md', '---\n---');
    expect(c.embeddedText).toBe('Ideas');
    expect(c.row.offsets).toEqual([0, 0]);
  });

  it('empty note still yields a title-only chunk', () => {
    const [c] = chunkWholeFile('Ideas.md', '');
    expect(c.embeddedText).toBe('Ideas');
    expect(c.row.offsets).toEqual([0, 0]);
  });

  it('offsets cover the body within the original content', () => {
    const content = '---\nk: v\n---\nBody here';
    const [c] = chunkWholeFile('n.md', content);
    expect(content.slice(c.row.offsets[0], c.row.offsets[1])).toBe('Body here');
  });

  it('exports CHUNKER_VERSION 3', () => {
    expect(CHUNKER_VERSION).toBe(3);
  });

  describe('bounded chunking of oversized notes', () => {
    const path = 'notes/Huge.md';
    const title = 'Huge';
    // Non-periodic filler (each word is unique) so that windows never
    // coincide textually — a naive periodic filler like 'x '.repeat(n) can
    // produce byte-identical windows when the step aligns with the period,
    // which would make the hash-uniqueness assertion below meaningless.
    const bigBody = Array.from({ length: 20000 }, (_, i) => `word${i}`).join(' '); // far exceeds MAX_EMBED_CHARS

    it('splits an oversized note into multiple contiguous chunks, all within budget', () => {
      const chunks = chunkWholeFile(path, bigBody);
      expect(chunks.length).toBeGreaterThan(1);

      chunks.forEach((c, i) => {
        expect(c.row.occurrenceId).toBe(`${path}#${i}`);
        expect(c.embeddedText.length).toBeLessThanOrEqual(MAX_EMBED_CHARS);
        expect(estimateTokens(c.embeddedText)).toBeLessThanOrEqual(MAX_EMBED_TOKENS);
        expect(c.embeddedText.startsWith(`${title}\n\n`)).toBe(true);
      });

      // hashes differ across windows and are stable across calls
      const hashes = chunks.map((c) => c.row.inputHash);
      expect(new Set(hashes).size).toBe(hashes.length);
      const chunks2 = chunkWholeFile(path, bigBody);
      expect(chunks2.map((c) => c.row.inputHash)).toEqual(hashes);

      // union of windows covers the whole body
      const bodyOffset = chunks[0].row.offsets[0];
      expect(chunks[0].row.offsets[0]).toBe(bodyOffset);
      const last = chunks[chunks.length - 1];
      expect(last.row.offsets[1]).toBe(bodyOffset + bigBody.trim().length);
    });

    it('offsets of a middle chunk slice the original content back to that window text', () => {
      const content = bigBody;
      const chunks = chunkWholeFile(path, content);
      expect(chunks.length).toBeGreaterThan(2);
      const mid = chunks[1];
      const [start, end] = mid.row.offsets;
      const windowText = content.slice(start, end);
      expect(mid.embeddedText).toBe(`${title}\n\n${windowText}`);
    });
  });

  describe('fits a 2048-token model (nomic-embed-text drops the rest silently)', () => {
    // Token counts come from nomic-embed-text-v1.5's own tokenizer.
    const samples: [string, string, number][] = [
      ['English', 'The committee postponed the budget decision until spring.', 9],
      ['Russian', 'Комитет отложил решение по бюджету до весны.', 38],
      ['Ukrainian', 'Комітет відклав рішення щодо бюджету до весни.', 40],
      ['Polish', 'Komisja przełożyła decyzję budżetową na wiosnę.', 22],
      ['German', 'Der Ausschuss verschob die Haushaltsentscheidung auf das Frühjahr.', 24],
      ['Turkish', 'Komite bütçe kararını ilkbahara kadar erteledi.', 20],
      ['Arabic', 'أجلت اللجنة قرار الميزانية حتى الربيع.', 32],
      ['Hebrew', 'הוועדה דחתה את ההחלטה על התקציב עד האביב.', 34],
      ['Chinese', '委员会将预算决定推迟到春天。', 14],
      ['Japanese', '委員会は予算の決定を春まで延期した。', 18],
      ['Korean', '위원회는 예산 결정을 봄까지 연기했다.', 14],
      ['Hindi', 'समिति ने बजट का निर्णय वसंत तक टाल दिया।', 29],
      ['code', 'const total = rows.reduce((sum, r) => sum + r.price * r.qty, 0);', 29],
      ['table', '| 2026-01-05 | 12.50 | paid | 4811 |', 17],
      ['hash', '12e92eeffca6fa85aca3a4bdd7f4239da42e1aa901e95291ab06d56b295fdd21', 43],
      ['uuid', '3f2b8c1e-9d47-4a60-b5e2-7c81d09fa634', 31],
    ];
    it.each(samples)('estimates %s high enough', (name, text, tokens) => {
      const slack = name === 'hash' || name === 'uuid' ? 1.3 : 1; // random strings: covered by the 1500 budget
      expect(estimateTokens(text) * slack).toBeGreaterThanOrEqual(tokens);
      expect(MAX_EMBED_TOKENS * slack).toBeLessThan(2000);
    });

    it.each(samples)('keeps every part of a long %s note in some chunk', (_name, text) => {
      const content = Array.from({ length: 400 }, (_, i) => `${i} ${text}`).join('\n');
      const chunks = chunkWholeFile('Long.md', content);
      expect(chunks.length).toBeGreaterThan(1);
      expect(chunks[0].row.offsets[0]).toBe(0);
      expect(chunks.at(-1)!.row.offsets[1]).toBe(content.length);
      for (const [i, c] of chunks.entries()) {
        expect(estimateTokens(c.embeddedText)).toBeLessThanOrEqual(MAX_EMBED_TOKENS);
        if (i) expect(c.row.offsets[0]).toBeLessThan(chunks[i - 1].row.offsets[1]); // overlap, never a gap
      }
    });

    it('leaves a short note as one unchanged chunk', () => {
      const chunks = chunkWholeFile('Short.md', 'A short note.');
      expect(chunks.map((c) => c.embeddedText)).toEqual(['Short\n\nA short note.']);
    });

    it('never splits an emoji and still ends on one', () => {
      const content = `a${'😀'.repeat(5000)}`;
      const chunks = chunkWholeFile('Emoji.md', content);
      expect(chunks.length).toBeGreaterThan(1);
      for (const c of chunks) expect(c.embeddedText).not.toMatch(/\p{Cs}/u); // no lone surrogate
      expect(chunks.at(-1)!.row.offsets[1]).toBe(content.length);
    });

    it('bounds text the estimate counts as free', () => {
      const chunks = chunkWholeFile('Gap.md', `start${' '.repeat(50000)}end`);
      for (const c of chunks) expect(c.embeddedText.length).toBeLessThanOrEqual(MAX_EMBED_CHARS);
      expect(chunks.at(-1)!.embeddedText.endsWith('end')).toBe(true);
    });
  });
});
