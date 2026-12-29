import { describe, it, expect, vi } from 'vitest';
import { createHash } from 'node:crypto';

vi.mock('../../src/providers/local-registry', () => {
  const bytes = new TextEncoder().encode('verified-data');
  const hash = createHash('sha256').update(bytes).digest('hex');
  return { LOCAL_CACHE_NAME: 'test-pinned', LOCAL_ASSET_BYTES: bytes.length * 4,
    LOCAL_ASSETS: ['model', 'tokenizer', 'tokenizerConfig', 'wasm'].map(key => ({ key, name: `${key}.data`, bytes: bytes.length, sha256: hash, url: `https://example.test/${key}` })) };
});
import { createLocalAssetService, LocalModelAssetError, type LocalAssetAdapter } from '../../src/providers/local-assets';

function harness() {
  const files = new Map<string, ArrayBuffer>(), directories = new Set<string>(), events: string[] = [];
  const adapter: LocalAssetAdapter = {
    exists: async path => files.has(path) || directories.has(path),
    readBinary: async path => { const bytes = files.get(path); if (!bytes) throw new Error('missing'); return bytes.slice(0); },
    writeBinary: async (path, bytes) => { events.push(`write:${path}`); files.set(path, bytes.slice(0)); },
    mkdir: async path => { directories.add(path); },
    rename: async (from, to) => { events.push(`rename:${to}`); files.set(to, files.get(from)!); files.delete(from); },
    remove: async path => { files.delete(path); },
  };
  const fetcher = vi.fn(async () => new TextEncoder().encode('verified-data').buffer as ArrayBuffer);
  const assets = createLocalAssetService(adapter, '.obsidian/plugins/vane-search', fetcher);
  return { assets, adapter, fetcher, files, events };
}

describe('verified local model data cache', () => {
  it('never downloads during status or load, and reports missing artifacts', async () => {
    const h = harness();
    expect((await h.assets.status()).missing).toHaveLength(4);
    await expect(h.assets.load()).rejects.toThrow(LocalModelAssetError);
    await expect(h.assets.load()).rejects.toThrow('Vane Search settings'); expect(h.fetcher).not.toHaveBeenCalled();
  });
  it('stages and verifies explicit downloads; rechecks cached data on every load', async () => {
    const h = harness(); await h.assets.download();
    expect(h.fetcher).toHaveBeenCalledTimes(4); expect((await h.assets.status()).ready).toBe(true);
    expect(h.events.filter(e => e.startsWith('write:')).every(e => e.endsWith('.partial'))).toBe(true);
    expect([...h.files.keys()].some(path => path.endsWith('.partial'))).toBe(false);
    await h.assets.load();
    const model = `${h.assets.cacheDir}/model.data`;
    h.files.set(model, new TextEncoder().encode('corrupteddata').buffer as ArrayBuffer);
    await expect(h.assets.load()).rejects.toThrow('verification');
    await expect(h.assets.load()).rejects.toThrow(LocalModelAssetError);
    expect((await h.assets.status()).corrupt).toEqual(['model.data']);
    await h.assets.download(); expect(h.fetcher).toHaveBeenCalledTimes(5); await h.assets.load();
  });
  it('rejects bad downloaded bytes before publishing an artifact', async () => {
    const h = harness(); h.fetcher.mockResolvedValue(new ArrayBuffer(1));
    await expect(h.assets.download()).rejects.toThrow('wrong size');
    await expect(h.assets.download()).rejects.toThrow(LocalModelAssetError);
    expect(h.files.size).toBe(0); expect(h.events).toEqual([]);
  });
  it('checks written staging bytes, cleans up on failure, and does not replace data', async () => {
    const h = harness(); h.adapter.writeBinary = async (path) => { h.files.set(path, new ArrayBuffer(1)); };
    await expect(h.assets.download()).rejects.toThrow('wrong size');
    expect(h.files.size).toBe(0);
  });
  it('rejects cache paths that can escape the plugin directory', () => {
    const h = harness();
    for (const path of ['../notes', '/absolute', '.obsidian/../notes', 'a\\b']) expect(() => createLocalAssetService(h.adapter, path)).toThrow('relative plugin');
  });
});
