import { describe, it, expect } from 'vitest';
import { tokenChunks, type ChunkTokenizer } from '../../src/chunker/token-aware';
const tokenizer: ChunkTokenizer = { encode: (text, options) => Array.from(text).concat(options.add_special_tokens ? ['bos', 'eos'] : []) };

describe('token-aware source coverage', () => {
  it.each([0, 8])('honors an explicit model budget with %i overlap', (overlap) => {
    const body = 'Русский text 😀. '.repeat(60);
    const chunks = [...tokenChunks('note.md', body, tokenizer, { maxTokens: 48, overlap })];
    let covered = 0;
    for (const chunk of chunks) {
      const [start, end] = chunk.row.offsets;
      expect(tokenizer.encode(chunk.embeddedText, { add_special_tokens: true }).length).toBeLessThanOrEqual(48);
      expect(start).toBeLessThanOrEqual(covered);
      expect(end).toBeGreaterThan(covered);
      expect(Array.from(body.slice(start, covered)).length).toBeLessThanOrEqual(overlap);
      covered = end;
    }
    expect(covered).toBe(body.length);
  });
  it('rejects invalid budgets before yielding a chunk', () => {
    for (const options of [{ maxTokens: 0 }, { maxTokens: 7 }, { maxTokens: 1.5 },
      { overlap: -1 }, { overlap: 192 }, { overlap: 0.5 }]) {
      expect(() => [...tokenChunks('note.md', 'body', tokenizer, options)]).toThrow('Invalid token budget');
    }
  });
  it('budgets metadata/special tokens, preserves Unicode spans and bounds overlap', () => {
    const text = '# Заголовок\r\n\r\n' + 'English Русский 😀 line.\r\n'.repeat(100);
    const chunks = [...tokenChunks('Заметка.md', text, tokenizer)];
    let end = 0;
    for (const chunk of chunks) {
      const [start, stop] = chunk.row.offsets;
      expect(start).toBeLessThanOrEqual(end); expect(stop).toBeGreaterThan(end);
      expect(chunk.embeddedText.endsWith(text.slice(start, stop))).toBe(true);
      expect(tokenizer.encode(chunk.embeddedText, { add_special_tokens: true }).length).toBeLessThanOrEqual(192);
      expect(Array.from(text.slice(start, end)).length).toBeLessThanOrEqual(32);
      expect(/[\uDC00-\uDFFF]/.test(text[start] ?? '')).toBe(false);
      expect(/[\uD800-\uDBFF]/.test(text[stop - 1] ?? '')).toBe(false);
      end = stop;
    }
    expect(end).toBe(text.length); expect(chunks.length).toBeGreaterThan(1);
  });
  it('excludes CRLF frontmatter and keeps offsets in the original note', () => {
    const frontmatter = '---\r\nsecret: metadata\r\n---\r\n';
    const body = '\r\nПривет 😀\r\n';
    const [chunk] = [...tokenChunks('note.md', frontmatter + body, tokenizer)];
    expect(chunk.row.offsets).toEqual([frontmatter.length, frontmatter.length + body.length]);
    expect(chunk.embeddedText).not.toContain('secret'); expect(chunk.embeddedText.endsWith(body)).toBe(true);
  });
  it.each(['\n', '\r\n'])('preserves body after empty YAML with %j newlines and later horizontal rules', (nl) => {
    for (const bom of ['', '\uFEFF']) {
      const frontmatter = `${bom}---${nl}---${nl}`;
      const body = `important body${nl}${nl}---${nl}remaining body`;
      const chunks = [...tokenChunks('note.md', frontmatter + body, tokenizer)];
      expect(chunks[0].row.offsets[0]).toBe(frontmatter.length);
      expect(chunks.map(c => c.embeddedText).join('')).toContain('important body');
      expect(chunks.at(-1)!.row.offsets[1]).toBe(frontmatter.length + body.length);
      const empty = [...tokenChunks('note.md', `${bom}---${nl}---`, tokenizer)];
      expect(empty[0].embeddedText).toBe('note');
    }
  });
  it('handles frontmatter-only notes and very long titles/headings without overflow', () => {
    const [empty] = [...tokenChunks('empty.md', '---\nkey: value\n---', tokenizer)];
    expect(empty.embeddedText).toBe('empty');
    const text = '# ' + 'Ж'.repeat(3000) + '\n' + 'body '.repeat(100);
    const chunks = [...tokenChunks('T'.repeat(1000) + '.md', text, tokenizer)];
    expect(chunks.at(-1)!.row.offsets[1]).toBe(text.length);
    for (const chunk of chunks) expect(tokenizer.encode(chunk.embeddedText, { add_special_tokens: true }).length).toBeLessThanOrEqual(192);
  });
  it('does not tokenize a whole large document for each chunk', () => {
    let maximum = 0;
    const bounded: ChunkTokenizer = { encode: (text, options) => { maximum = Math.max(maximum, text.length); return tokenizer.encode(text, options); } };
    const text = 'word '.repeat(10000);
    const chunks = [...tokenChunks('large.md', text, bounded)];
    expect(chunks.at(-1)!.row.offsets[1]).toBe(text.length); expect(maximum).toBeLessThan(1200);
  });
});
