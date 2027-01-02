import { describe, it, expect } from 'vitest';
import { SearchService, ProviderMismatchError } from '../../src/search/search-service';
import { IndexClient, type Transport, type IndexRequest, type IndexResponse } from '../../src/index/index-client';
import { newGeneration, type GenerationRecord } from '../../src/storage/generation-store';
import { FakeEmbeddingProvider } from '../../src/providers/fake';
import type { EmbeddingProvider } from '../../src/providers/embedding-provider';
import { estimateTokens, MAX_EMBED_TOKENS } from '../../src/chunker/whole-file';
import type { IndexHit } from '../../src/index/vane-index';

/** Scripted transport: returns canned hits, records requested k values. */
function cannedClient(hits: IndexHit[], size: number) {
  const ks: number[] = [];
  let cb: (r: IndexResponse) => void = () => {};
  const t: Transport = {
    post: (msg: IndexRequest) => queueMicrotask(() => {
      if (msg.type === 'search') { ks.push(msg.k); cb({ id: msg.id, ok: true, result: hits.slice(0, msg.k) }); }
      else if (msg.type === 'stats') cb({ id: msg.id, ok: true, result: { size, ready: true } });
      else cb({ id: msg.id, ok: true });
    }),
    onResponse: (c) => { cb = c; },
  };
  return { client: new IndexClient(t), ks };
}

function genWith(idMap: Record<number, string>, tombstones: number[] = []): GenerationRecord {
  const g = newGeneration(1, { embeddingFingerprint: 'f', graphFingerprint: 'g', dim: 64 });
  g.idMap = idMap; g.tombstones = tombstones;
  return g;
}

const provider = new FakeEmbeddingProvider(64);
const meta = (path: string) => ({ path, breadcrumb: path.replace('.md', '') });

describe('SearchService', () => {
  it('cuts a query longer than the model reads, such as a large selection', async () => {
    const { client } = cannedClient([], 0);
    const sent: string[] = [];
    const recording = new Proxy(provider, { get: (t, k) => k === 'embed'
      ? (texts: string[], kind: 'query' | 'doc') => { sent.push(...texts); return t.embed(texts, kind); } : Reflect.get(t, k) });
    const svc = new SearchService({ getProvider: () => recording, client, resolve: () => undefined, getGen: () => genWith({}) });
    await svc.search('short query');
    await svc.search('word '.repeat(60_000));
    expect(sent[0]).toBe('short query');
    expect(estimateTokens(sent[1])).toBeGreaterThan(MAX_EMBED_TOKENS * 0.99);
    expect(estimateTokens(sent[1])).toBeLessThanOrEqual(MAX_EMBED_TOKENS);
  });

  it('groups chunk hits by note, score = max chunk, sorted descending', async () => {
    const { client } = cannedClient([
      { vaneId: 0, score: 0.9 }, { vaneId: 1, score: 0.8 }, { vaneId: 2, score: 0.7 },
    ], 3);
    const gen = genWith({ 0: 'a.md#0', 1: 'a.md#1', 2: 'b.md#0' });
    const svc = new SearchService({ getProvider: () => provider, client, resolve: (o) => meta(o.split('#')[0]), getGen: () => gen });
    const results = await svc.search('anything');
    expect(results).toEqual([
      { path: 'a.md', breadcrumb: 'a', score: 0.9 },
      { path: 'b.md', breadcrumb: 'b', score: 0.7 },
    ]);
  });

  it('filters tombstoned and unmapped ids, widening k when starved', async () => {
    // 60 of the first 64 hits are tombstoned → first pass yields 4 notes, widening kicks in
    const hits = Array.from({ length: 100 }, (_, i) => ({ vaneId: i, score: 1 - i / 100 }));
    const idMap: Record<number, string> = {};
    for (let i = 0; i < 100; i++) idMap[i] = `n${i}.md#0`;
    const tomb = Array.from({ length: 60 }, (_, i) => i);
    const { client, ks } = cannedClient(hits, 100);
    const svc = new SearchService({ getProvider: () => provider, client, resolve: (o) => meta(o.split('#')[0]), getGen: () => genWith(idMap, tomb) });
    const results = await svc.search('anything', 20);
    expect(results).toHaveLength(20);
    expect(results[0].path).toBe('n60.md');
    expect(ks.length).toBeGreaterThan(1); // widened at least once
  });

  it('keeps widening past 1024 hits when deletes bury the only live match', async () => {
    // 1100 better-scoring notes were deleted in this session; the survivor is raw rank 1100.
    const hits = Array.from({ length: 1101 }, (_, i) => ({ vaneId: i, score: i < 1100 ? 0.99 - i / 10000 : 0.707 }));
    const idMap: Record<number, string> = {};
    for (let i = 0; i < 1101; i++) idMap[i] = `n${i}.md#0`;
    const tomb = Array.from({ length: 1100 }, (_, i) => i);
    const { client, ks } = cannedClient(hits, 1101);
    const svc = new SearchService({ getProvider: () => provider, client, resolve: (o) => meta(o.split('#')[0]), getGen: () => genWith(idMap, tomb) });
    const results = await svc.search('anything', 20);
    expect(results).toEqual([{ path: 'n1100.md', breadcrumb: 'n1100', score: 0.707 }]);
    expect(ks[ks.length - 1]).toBe(1101); // ended on the whole index, never beyond it
  });

  it('does not widen once a page already reaches below the similarity floor', async () => {
    // Hits arrive best-first, so everything past the first sub-floor hit is also below the floor.
    const hits = Array.from({ length: 2000 }, (_, i) => ({ vaneId: i, score: i < 3 ? 0.9 : 0.1 }));
    const idMap: Record<number, string> = {};
    for (let i = 0; i < 2000; i++) idMap[i] = `n${i}.md#0`;
    const { client, ks } = cannedClient(hits, 2000);
    const svc = new SearchService({ getProvider: () => provider, client, resolve: (o) => meta(o.split('#')[0]), getGen: () => genWith(idMap), floor: 0.5 });
    const results = await svc.search('anything', 20);
    expect(results).toHaveLength(3);
    expect(ks).toEqual([64]);
  });

  it('applies the similarity floor', async () => {
    const { client } = cannedClient([{ vaneId: 0, score: 0.9 }, { vaneId: 1, score: 0.1 }], 2);
    const gen = genWith({ 0: 'a.md#0', 1: 'b.md#0' });
    const svc = new SearchService({ getProvider: () => provider, client, resolve: (o) => meta(o.split('#')[0]), getGen: () => gen, floor: 0.5 });
    expect((await svc.search('x')).map((r) => r.path)).toEqual(['a.md']);
  });

  it('applies a live floor via getFloor, re-read on every search', async () => {
    const { client } = cannedClient([{ vaneId: 0, score: 0.9 }, { vaneId: 1, score: 0.1 }], 2);
    const gen = genWith({ 0: 'a.md#0', 1: 'b.md#0' });
    let floor = 0.5;
    const svc = new SearchService({
      getProvider: () => provider, client, resolve: (o) => meta(o.split('#')[0]), getGen: () => gen,
      getFloor: () => floor,
    });
    expect((await svc.search('x')).map((r) => r.path)).toEqual(['a.md']);
    floor = 0; // simulate a settings change taking effect on the next search
    expect((await svc.search('x')).map((r) => r.path)).toEqual(['a.md', 'b.md']);
  });

  it('returns [] when no generation is loaded', async () => {
    const { client } = cannedClient([], 0);
    const svc = new SearchService({ getProvider: () => provider, client, resolve: () => undefined, getGen: () => null });
    expect(await svc.search('x')).toEqual([]);
  });

  it('searchVector: groups/floors/excludes on a raw vector, no embedding call', async () => {
    const { client } = cannedClient([
      { vaneId: 0, score: 0.9 }, { vaneId: 1, score: 0.8 }, { vaneId: 2, score: 0.4 },
    ], 3);
    const gen = genWith({ 0: 'a.md#0', 1: 'b.md#0', 2: 'c.md#0' });
    const throwingProvider: EmbeddingProvider = {
      id: 'fake', model: 'feature-hash-v1', dimension: () => 64, maxBatch: () => 512,
      embed: () => { throw new Error('searchVector must not embed'); },
    };
    const svc = new SearchService({ getProvider: () => throwingProvider, client, resolve: (o) => meta(o.split('#')[0]), getGen: () => gen, floor: 0.5 });
    const results = await svc.searchVector(new Float32Array(64), 20, { excludePath: 'b.md' });
    // b.md (0.8) is excluded despite clearing the floor; c.md (0.4) is dropped by the floor.
    expect(results).toEqual([{ path: 'a.md', breadcrumb: 'a', score: 0.9 }]);
  });

  it('search(): groups against the SAME gen snapshot used for the fingerprint check, even if getGen() would return a different generation after the embed await (simulates a rebuild racing the query)', async () => {
    const { client } = cannedClient([{ vaneId: 0, score: 0.9 }], 1);
    const genAtCallTime = genWith({ 0: 'a.md#0' }); // the snapshot search() must stick with
    const genAfterRebuild = genWith({ 0: 'b.md#0' }); // a different generation object — must NOT be used for grouping
    let calls = 0;
    const svc = new SearchService({
      getProvider: () => provider,
      client,
      resolve: (o) => meta(o.split('#')[0]),
      // First call (inside search(), before the embed await) returns the original snapshot;
      // any later call (e.g. a buggy re-read inside grouping) would return the swapped generation.
      getGen: () => (calls++ === 0 ? genAtCallTime : genAfterRebuild),
    });
    const results = await svc.search('anything');
    expect(results).toEqual([{ path: 'a.md', breadcrumb: 'a', score: 0.9 }]);
  });

  it('rejects with ProviderMismatchError and never embeds when the live provider fingerprint differs from the generation', async () => {
    const { client } = cannedClient([{ vaneId: 0, score: 0.9 }], 1);
    const gen = genWith({ 0: 'a.md#0' }); // genWith → embeddingFingerprint: 'f'
    const throwingProvider: EmbeddingProvider = {
      id: 'fake', model: 'feature-hash-v1',
      dimension: () => 64,
      maxBatch: () => 512,
      embed: () => { throw new Error('must not be called — provider mismatch should short-circuit before embedding'); },
    };
    const svc = new SearchService({
      getProvider: () => throwingProvider,
      client,
      resolve: (o) => meta(o.split('#')[0]),
      getGen: () => gen,
      getProviderFingerprint: () => 'DIFFERENT',
    });
    const search = svc.search('anything');
    await expect(search).rejects.toBeInstanceOf(ProviderMismatchError);
    await expect(search).rejects.toThrow('different provider');
  });

  describe('notes without text', () => {
    /** `empty` maps a path to the heading of a note that has nothing else. */
    const service = (hits: IndexHit[], paths: string[], empty: Record<string, string>) => {
      const { client, ks } = cannedClient(hits, hits.length);
      const gen = genWith(Object.fromEntries(paths.map((p, i) => [i, `${p}#0`])));
      const svc = new SearchService({
        getProvider: () => provider, client, resolve: (o) => meta(o.split('#')[0]), getGen: () => gen,
        emptyNoteName: (n) => n.path in empty ? `${n.breadcrumb}\n${empty[n.path]}` : undefined,
      });
      return { svc, ks };
    };
    const order = async (svc: SearchService, query: string, limit?: number) => (await svc.search(query, limit)).map((r) => r.path);

    it('ranks them below notes with text, whatever their score', async () => {
      const { svc } = service([{ vaneId: 0, score: 0.45 }, { vaneId: 1, score: 0.36 }, { vaneId: 2, score: 0.35 }, { vaneId: 3, score: 0.1 }],
        ['travel.md', 'Family letter.md', 'Shopping.md', 'Garden.md'], { 'travel.md': '', 'Shopping.md': 'Shopping' });
      const results = await svc.search('love');
      expect(results.map((r) => [r.path, r.score, !!r.ranksLast])).toEqual([
        ['Family letter.md', 0.36, false], ['Garden.md', 0.1, false], ['travel.md', 0.45, true], ['Shopping.md', 0.35, true],
      ]);
    });

    it('ranks them by score when the title or the heading contains the query', async () => {
      const { svc } = service([{ vaneId: 0, score: 0.9 }, { vaneId: 1, score: 0.6 }, { vaneId: 2, score: 0.4 }],
        ['Anna Smith.md', 'Untitled.md', 'Letter.md'], { 'Anna Smith.md': '', 'Untitled.md': 'Love  songs' });
      expect(await order(svc, ' anna ')).toEqual(['Anna Smith.md', 'Letter.md', 'Untitled.md']);
      expect(await order(svc, 'love songs')).toEqual(['Untitled.md', 'Letter.md', 'Anna Smith.md']);
      expect(await order(svc, 'Anna at the sea')).toEqual(['Letter.md', 'Anna Smith.md', 'Untitled.md']);
    });

    it('matches a title stored with split accents, as macOS can do', async () => {
      const path = 'Cafe\u0301.md';
      const { svc } = service([{ vaneId: 0, score: 0.9 }, { vaneId: 1, score: 0.4 }], [path, 'Letter.md'], { [path]: '' });
      expect(await order(svc, 'caf\u00e9')).toEqual([path, 'Letter.md']);
    });

    it('still finds the notes with text when empty notes fill the first page of hits', async () => {
      const hits = Array.from({ length: 200 }, (_, i) => ({ vaneId: i, score: 0.9 - i * 0.001 }));
      const paths = hits.map((_, i) => i < 150 ? `e${i}.md` : `t${i}.md`);
      const { svc, ks } = service(hits, paths, Object.fromEntries(paths.slice(0, 150).map((p) => [p, ''])));
      expect(await order(svc, 'love', 3)).toEqual(['t150.md', 't151.md', 't152.md']);
      expect(ks).toEqual([64, 200]);
    });

    it('leaves related notes as they are', async () => {
      const { svc } = service([{ vaneId: 0, score: 0.45 }, { vaneId: 1, score: 0.36 }], ['travel.md', 'Letter.md'], { 'travel.md': '' });
      const results = await svc.searchVector(new Float32Array(64));
      expect(results.map((r) => r.path)).toEqual(['travel.md', 'Letter.md']);
    });
  });
});
