import type { CachedMetadata } from 'obsidian';

/**
 * The title and heading of a note that has no other text; undefined for a note with text.
 *
 * `cache` is Obsidian's own outline of the note, so nothing is read from disk. It is null until
 * Obsidian has read a new note; such a note counts as one with text.
 */
export function emptyNoteName(title: string, cache: CachedMetadata | null): string | undefined {
  if (!cache) return undefined;
  const sections = (cache.sections ?? []).filter((s) => s.type !== 'yaml');
  // Two or more headings are an outline, which says more than a title does.
  if (sections.length > 1 || (sections.length === 1 && sections[0].type !== 'heading')) return undefined;
  return `${title}\n${cache.headings?.[0]?.heading ?? ''}`;
}
