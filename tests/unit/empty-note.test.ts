import { describe, it, expect } from 'vitest';
import type { CachedMetadata } from 'obsidian';
import { emptyNoteName } from '../../src/search/empty-note';

/** What Obsidian 1.11.4 and 1.16.2 report for a note with these section types. */
const cache = (types?: string[], heading?: string) => ({
  ...(types && { sections: types.map((type) => ({ type })) }),
  ...(heading !== undefined && { headings: [{ heading }] }),
}) as unknown as CachedMetadata;

describe('emptyNoteName', () => {
  it('names notes that are blank or have only properties', () => {
    expect(emptyNoteName('travel', cache())).toBe('travel\n');
    expect(emptyNoteName('travel', cache(['yaml']))).toBe('travel\n');
  });

  it('includes the heading of a note with nothing else', () => {
    expect(emptyNoteName('Untitled', cache(['heading'], 'Love songs'))).toBe('Untitled\nLove songs');
    expect(emptyNoteName('Untitled', cache(['yaml', 'heading'], 'Love songs'))).toBe('Untitled\nLove songs');
  });

  it('treats everything else as text', () => {
    for (const types of [['paragraph'], ['heading', 'paragraph'], ['list'], ['code'], ['yaml', 'list']]) {
      expect(emptyNoteName('n', cache(types, 'h'))).toBeUndefined();
    }
    expect(emptyNoteName('outline', cache(['heading', 'heading'], 'Fly to Rome'))).toBeUndefined();
  });

  it('treats a note Obsidian has not read yet as one with text', () => {
    expect(emptyNoteName('new', null)).toBeUndefined();
  });
});
