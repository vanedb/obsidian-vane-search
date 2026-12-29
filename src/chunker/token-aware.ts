import { hash64 } from '../hash';
import type { EmbeddingChunk } from '../providers/embedding-provider';
export const DEFAULT_TOKEN_BUDGET = 192;
export const DEFAULT_TOKEN_OVERLAP = 32;
export interface TokenChunkOptions { maxTokens?: number; overlap?: number }

export interface ChunkTokenizer { encode(text: string, options: { add_special_tokens: boolean }): { length: number } }
// Stop at the first closing delimiter, including immediately after the opening
// line (empty YAML). A later body horizontal rule must never consume note text.
const FRONTMATTER = /^(?:\uFEFF)?---\r?\n(?:(?!---(?:\r?\n|$))[^\n]*\n)*---(?:\r?\n|$)/;
const count = (t: ChunkTokenizer, text: string, special = true) => t.encode(text, { add_special_tokens: special }).length;
const wrap = (title: string, heading: string, body: string) => `${title}\n\n${heading ? `${heading}\n\n` : ''}${body}`;

/** Each yield is a scheduling boundary in the embedding worker. Source offsets are UTF-16. */
export function* tokenChunks(path: string, content: string, tokenizer: ChunkTokenizer, options: TokenChunkOptions = {}): Generator<EmbeddingChunk> {
  const budget = options.maxTokens ?? DEFAULT_TOKEN_BUDGET;
  const overlap = options.overlap ?? DEFAULT_TOKEN_OVERLAP;
  if (!Number.isInteger(budget) || budget < 8 || !Number.isInteger(overlap) || overlap < 0 || overlap >= budget) {
    throw new Error('Invalid token budget or overlap');
  }
  const bodyOffset = content.match(FRONTMATTER)?.[0].length ?? 0;
  const body = content.slice(bodyOffset);
  const originalTitle = (path.split('/').pop() ?? path).replace(/\.md$/i, '');
  const metadataBudget = Math.floor(budget / 3);
  const points = Array.from(body);
  const offsets = [0];
  for (const point of points) offsets.push(offsets[offsets.length - 1] + point.length);
  const offsetIndices = new Map(offsets.map((offset, index) => [offset, index]));
  const headings: { at: number; context: string }[] = [];
  const hierarchy: string[] = [];
  for (const match of body.matchAll(/^ {0,3}(#{1,6})[ \t]+([^\n]+)$/gm)) {
    hierarchy.length = match[1].length;
    hierarchy[match[1].length - 1] = match[2].replace(/[ \t]+#+[ \t]*$/, '').trim();
    headings.push({ at: match.index!, context: hierarchy.filter(Boolean).join(' > ') });
  }
  const truncate = (text: string, fits: (candidate: string) => boolean): string => {
    if (fits(text)) return text;
    const chars = Array.from(text);
    let low = 0, high = chars.length, best = '';
    while (low <= high) {
      const mid = Math.floor((low + high) / 2), candidate = chars.slice(0, mid).join('');
      if (fits(candidate)) { best = candidate; low = mid + 1; } else high = mid - 1;
    }
    return best;
  };
  if (!body.trim()) {
    const title = truncate(originalTitle, t => count(tokenizer, t) <= budget);
    yield { row: { occurrenceId: `${path}#0`, inputHash: hash64(title), path, breadcrumb: originalTitle, offsets: [bodyOffset, bodyOffset] }, embeddedText: title };
    return;
  }
  let start = 0, covered = 0, headingIndex = -1, index = 0;
  const metadata = new Map<number, { title: string; heading: string }>();
  while (start < points.length) {
    while (headingIndex + 1 < headings.length && headings[headingIndex + 1].at <= offsets[start]) headingIndex++;
    if (!metadata.has(headingIndex)) {
      let heading = headingIndex < 0 ? '' : headings[headingIndex].context;
      let title = originalTitle;
      if (count(tokenizer, wrap(title, heading, '')) > metadataBudget) {
        heading = truncate(heading, h => count(tokenizer, wrap(title, h, '')) <= metadataBudget);
        if (count(tokenizer, wrap(title, heading, '')) > metadataBudget) {
          heading = '';
          title = truncate(title, t => count(tokenizer, wrap(t, '', '')) <= metadataBudget);
        }
      }
      metadata.set(headingIndex, { title, heading });
    }
    const { title, heading } = metadata.get(headingIndex)!;
    const input = (end: number) => wrap(title, heading, body.slice(offsets[start], offsets[end]));
    // Bound tokenizer work on very long notes. A full-note prefix must never be
    // re-tokenized for every 192-token chunk.
    let high = Math.min(points.length, start + 1024);
    while (high < points.length && count(tokenizer, input(high)) <= budget) high = Math.min(points.length, start + (high - start) * 2);
    let low = start + 1, end = start;
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      if (count(tokenizer, input(mid)) <= budget) { end = mid; low = mid + 1; } else high = mid - 1;
    }
    if (end <= start) throw new Error(`Local chunker cannot fit a Unicode character in ${path}`);
    if (end < points.length) {
      const minimum = start + Math.floor((end - start) * 0.55);
      const span = body.slice(offsets[minimum], offsets[end]);
      for (const expression of [/\n[ \t]*\n/g, /[.!?。！？][ \t\n]+/g, /\s+/g]) {
        let last: RegExpMatchArray | undefined;
        for (const match of span.matchAll(expression)) last = match;
        if (last) {
          const candidate = offsetIndices.get(offsets[minimum] + last.index! + last[0].length);
          if (candidate !== undefined && candidate > start && count(tokenizer, input(candidate)) <= budget) { end = candidate; break; }
        }
      }
    }
    if (offsets[end] <= covered) {
      end = start + 1;
      while (end < points.length && count(tokenizer, input(end + 1)) <= budget) end++;
    }
    const embeddedText = input(end);
    if (count(tokenizer, embeddedText) > budget || offsets[start] > covered || offsets[end] <= covered) throw new Error(`Local chunk coverage/budget failure in ${path}`);
    yield { row: { occurrenceId: `${path}#${index++}`, inputHash: hash64(embeddedText), path,
      breadcrumb: heading ? `${originalTitle} > ${heading}` : originalTitle,
      offsets: [bodyOffset + offsets[start], bodyOffset + offsets[end]] }, embeddedText };
    covered = offsets[end];
    if (end === points.length) break;
    low = start + 1; high = end;
    let next = end;
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      if (count(tokenizer, body.slice(offsets[mid], offsets[end]), false) <= overlap) { next = mid; high = mid - 1; }
      else low = mid + 1;
    }
    while (next < end && next > 0 && !/\s/.test(points[next - 1])) next++;
    start = Math.max(start + 1, next);
  }
  if (covered !== body.length) throw new Error(`Local chunker left uncovered body in ${path}`);
}
