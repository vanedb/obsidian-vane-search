import { hash64 } from '../hash';

/** Bumping this is an embedding-identity change: every note re-embeds. */
export const CHUNKER_VERSION = 3;

// Local models read far less than the cloud ones, and Ollama drops the rest of
// an over-long input without an error: nomic-embed-text stops at 2048 tokens.
// Text past the limit is then silently unsearchable, so every chunk has to fit.
//
// There is no tokenizer here, so the size is estimated per character. The
// weights were set against nomic's own tokenizer on 19 languages, markdown,
// source code and lock files: none used more tokens than the estimate. Random
// strings (hashes, UUIDs, base64) use up to 1.3x the estimate. 1500 keeps those
// under 2048 too, with room for the document prefix and special tokens.
export const MAX_EMBED_TOKENS = 1500;
/** Backstop for text the estimate counts as free, such as long runs of spaces. */
export const MAX_EMBED_CHARS = 12000;
// Overlap (in body chars) between consecutive windows of an oversized note,
// so a fact split across a window boundary still has surrounding context in
// at least one chunk.
const OVERLAP = 200;

export interface ChunkRow {
  occurrenceId: string;
  inputHash: string;
  path: string;
  breadcrumb: string;
  offsets: [number, number];
}

/** Estimated tokens for one UTF-16 code unit, in tenths. */
function tokenTenths(code: number): number {
  if (code <= 0x20 || code === 0xa0 || code === 0x3000) return 0; // whitespace
  if (code >= 0x30 && code <= 0x39) return 7; // digit
  if ((code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a)) return 5; // ASCII letter
  if (code >= 0xac00 && code <= 0xd7a3) return 22; // Hangul syllable: tokenized as 2-3 jamo
  return 10;
}

export function estimateTokens(text: string): number {
  let tenths = 0;
  for (let i = 0; i < text.length; i++) tenths += tokenTenths(text.charCodeAt(i));
  return tenths / 10;
}

const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/** Furthest end such that body[start, end) fits both budgets. Always advances, never splits a surrogate pair. */
function chunkEnd(body: string, start: number, maxTokens: number, maxChars: number): number {
  const limit = Math.min(body.length, start + maxChars);
  let tenths = 0;
  let end = start;
  while (end < limit) {
    tenths += tokenTenths(body.charCodeAt(end));
    if (tenths > maxTokens * 10) break;
    end++;
  }
  if (end < body.length && isLowSurrogate(body.charCodeAt(end))) end--;
  return end;
}

/** Cuts a search query, such as a long selection, to what an embedding model reads. */
export function clipQuery(text: string): string {
  return text.slice(0, chunkEnd(text, 0, MAX_EMBED_TOKENS, MAX_EMBED_CHARS));
}

const FRONTMATTER = /^---\r?\n(?:[\s\S]*?\r?\n)??---\r?\n?/;

function makeChunk(path: string, title: string, body: string, bodyOffset: number, index: number, start: number, end: number): { row: ChunkRow; embeddedText: string } {
  const slice = body.slice(start, end);
  const embeddedText = `${title}\n\n${slice}`;
  return {
    row: {
      occurrenceId: `${path}#${index}`, // '#' cannot appear in Obsidian file names
      inputHash: hash64(embeddedText),
      path,
      breadcrumb: title,
      offsets: [bodyOffset + start, bodyOffset + end],
    },
    embeddedText,
  };
}

export function chunkWholeFile(path: string, content: string): { row: ChunkRow; embeddedText: string }[] {
  const title = (path.split('/').pop() ?? path).replace(/\.md$/i, '');
  const fmMatch = content.match(FRONTMATTER);
  const bodyStart = fmMatch ? fmMatch[0].length : 0;
  const body = content.slice(bodyStart).trim();
  const bodyOffset = bodyStart + content.slice(bodyStart).indexOf(body);

  if (!body) {
    const embeddedText = title;
    return [{
      row: {
        occurrenceId: `${path}#0`,
        inputHash: hash64(embeddedText),
        path,
        breadcrumb: title,
        offsets: [0, 0],
      },
      embeddedText,
    }];
  }

  // Guard against pathologically long titles eating the whole budget.
  const maxChars = Math.max(500, MAX_EMBED_CHARS - title.length - 2);
  const maxTokens = Math.max(500, MAX_EMBED_TOKENS - estimateTokens(title));

  const chunks: { row: ChunkRow; embeddedText: string }[] = [];
  let start = 0;
  for (;;) {
    const end = chunkEnd(body, start, maxTokens, maxChars);
    chunks.push(makeChunk(path, title, body, bodyOffset, chunks.length, start, end));
    if (end >= body.length) return chunks;
    start = end - OVERLAP;
    if (isLowSurrogate(body.charCodeAt(start))) start--;
  }
}
