import { clipQuery } from '../chunker/whole-file';
import { INDEX_COMMAND } from '../command-names';
import { sameProvider, type EmbeddingProvider } from '../providers/embedding-provider';
import type { IndexClient } from '../index/index-client';
import type { GenerationRecord } from '../storage/generation-store';

export interface ChunkMeta { path: string; breadcrumb: string }
export interface NoteResult {
  path: string;
  breadcrumb: string;
  score: number;
  /** A note without text, listed below the notes with text even if its score is higher. */
  ranksLast?: true;
}

/** One lease pins provider, graph, mapping and metadata through all async query work. */
export interface SearchSnapshot {
  provider: EmbeddingProvider;
  client: IndexClient;
  gen: GenerationRecord | null;
  resolve: (occurrenceId: string) => ChunkMeta | undefined;
  fingerprint?: string | null;
  release?: () => void;
}

/** Why an index cannot be searched, and what to do about it. */
export function staleIndexMessage(indexed: string, current: string): string {
  return sameProvider(indexed, current)
    ? `Vane Search was updated and has to index your notes again. Run "${INDEX_COMMAND}".`
    : `This index was built with a different provider or an older version of Vane Search. Run "${INDEX_COMMAND}" to rebuild it.`;
}

const FIRST_K = 64;
const WIDEN_FACTOR = 4;

/** For comparing what was typed with a title. macOS can store accents in file names as separate characters. */
const plain = (text: string) => text.normalize('NFC').toLowerCase().replace(/\s+/g, ' ').trim();

/** Thrown when the live provider doesn't match the generation being searched — the query must not be embedded remotely. */
export class ProviderMismatchError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = 'ProviderMismatchError';
  }
}

export class SearchService {
  constructor(private deps: {
    getSnapshot?: () => SearchSnapshot;
    getProvider: () => EmbeddingProvider;
    client: IndexClient;
    resolve: (occurrenceId: string) => ChunkMeta | undefined;
    getGen: () => GenerationRecord | null;
    getProviderFingerprint?: () => string | null;
    /** Static floor (legacy / tests). Prefer getFloor for a value that can change at runtime. */
    floor?: number;
    /** Live accessor for the similarity floor — read on every search, so a settings change takes effect immediately. Takes precedence over `floor` when set. */
    getFloor?: () => number;
    /** Title and heading of a note that has no other text; undefined for a note with text. */
    emptyNoteName?: (note: ChunkMeta) => string | undefined;
  }) {}

  private snapshot(): SearchSnapshot {
    return this.deps.getSnapshot?.() ?? {
      provider: this.deps.getProvider(), client: this.deps.client,
      gen: this.deps.getGen(), resolve: this.deps.resolve,
      fingerprint: this.deps.getProviderFingerprint?.(),
    };
  }

  async search(query: string, limit = 20): Promise<NoteResult[]> {
    const snapshot = this.snapshot();
    try {
      const { gen, provider, fingerprint } = snapshot;
      if (!gen) return [];
      if (fingerprint != null && fingerprint !== gen.embeddingFingerprint) {
        throw new ProviderMismatchError(staleIndexMessage(gen.embeddingFingerprint, fingerprint));
      }
      const [qv] = await provider.embed([clipQuery(query)], 'query');
      return await this.groupHits(qv, limit, gen, snapshot, { query });
    } finally { snapshot.release?.(); }
  }

  /**
   * Same grouping/floor/tombstone/widening logic as `search`, but takes a raw query vector
   * directly — no embedding call, no provider-fingerprint check. Used by callers that already
   * have a vector (e.g. a note-similarity centroid for the related-notes panel). Reads its own
   * gen snapshot since there's no earlier check it needs to stay consistent with.
   */
  async searchVector(
    queryVector: Float32Array,
    limit = 20,
    opts?: { excludePath?: string; expectedGeneration?: GenerationRecord },
  ): Promise<NoteResult[]> {
    const snapshot = this.snapshot();
    try {
      const gen = snapshot.gen;
      // A related-notes centroid may have been loaded while a replacement activated.
      // Never interpret an old-provider vector with a new-provider graph.
      if (!gen || (opts?.expectedGeneration && opts.expectedGeneration !== gen)) return [];
      return await this.groupHits(queryVector, limit, gen, snapshot, opts);
    } finally { snapshot.release?.(); }
  }

  /** The widening/group/floor/tombstone loop, against a caller-supplied gen snapshot. */
  private async groupHits(
    queryVector: Float32Array,
    limit: number,
    gen: GenerationRecord,
    snapshot: SearchSnapshot,
    opts?: { excludePath?: string; query?: string },
  ): Promise<NoteResult[]> {
    const tombstones = new Set(gen.tombstones);
    const floor = this.deps.getFloor ? this.deps.getFloor() : (this.deps.floor ?? -Infinity);

    // A note without text is indexed by its title alone. Models rate a short title as close to any
    // short query ("travel" got 45% for "love"), so such notes would hide the ones with text.
    // They keep their place only when they are named like the query.
    const query = opts?.query === undefined ? undefined : plain(opts.query);
    const ranksLast = (note: ChunkMeta) => {
      if (query === undefined) return false;
      const name = this.deps.emptyNoteName?.(note);
      return name !== undefined && !plain(name).includes(query);
    };

    // Tombstones are filtered post-search, so a starved result set widens k (spec "Data flow").
    // Widening has no fixed attempt cap: a session that deleted many notes can bury a live match
    // under any number of tombstoned hits. It stops when the index is exhausted, or when a page
    // already reaches below the floor — hits arrive best-first, so nothing further can qualify.
    let k = FIRST_K;
    for (;;) {
      const hits = await snapshot.client.search(queryVector, k);
      const byNote = new Map<string, NoteResult>();
      for (const h of hits) {
        if (tombstones.has(h.vaneId) || h.score < floor) continue;
        const occ = gen.idMap[h.vaneId];
        if (!occ) continue;
        const meta = snapshot.resolve(occ);
        if (!meta) continue;
        if (opts?.excludePath && meta.path === opts.excludePath) continue;
        const cur = byNote.get(meta.path);
        if (!cur || h.score > cur.score) {
          byNote.set(meta.path, {
            path: meta.path, breadcrumb: meta.breadcrumb, score: h.score,
            ...(ranksLast(meta) && { ranksLast: true as const }),
          });
        }
      }
      const best = [...byNote.values()].sort((a, b) => b.score - a.score);
      const withText = best.filter((n) => !n.ranksLast);
      const { size } = await snapshot.client.stats();
      const exhausted = k >= size || hits.length < k;
      const belowFloor = hits.length > 0 && hits[hits.length - 1].score < floor;
      if (withText.length >= limit || exhausted || belowFloor) {
        return [...withText, ...best.filter((n) => n.ranksLast)].slice(0, limit);
      }
      k = Math.min(k * WIDEN_FACTOR, Math.max(size, 1));
    }
  }
}
