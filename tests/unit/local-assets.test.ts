import { describe, it, expect, vi } from 'vitest';
import { createHash } from 'node:crypto';

vi.mock('../../src/providers/local-registry', () => {
  const bytes = new TextEncoder().encode('verified-data');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return { LOCAL_CACHE_NAME: 'test-pinned',
    LOCAL_ASSETS: ['model', 'tokenizer', 'tokenizerConfig', 'wasm'].map(key =>
      ({ key, name: `${key}.data`, bytes: bytes.length, sha256, url: `https://example.test/${key}` })) };
});
import { createLocalAssetService, LocalModelAssetError, type LocalAssetAdapter } from '../../src/providers/local-assets';

function harness() {
  const files = new Map<string, ArrayBuffer>();
  const adapter: LocalAssetAdapter = {
    exists: async path => files.has(path),
    readBinary: async path => files.get(path)!.slice(0),
    writeBinary: vi.fn(), mkdir: vi.fn(), rename: vi.fn(), remove: vi.fn(),
  };
  const assets = createLocalAssetService(adapter, '.obsidian/plugins/vane-search');
  const fill = () => {
    for (const key of ['model', 'tokenizer', 'tokenizerConfig', 'wasm']) {
      files.set(`${assets.cacheDir}/${key}.data`, new TextEncoder().encode('verified-data').buffer as ArrayBuffer);
    }
  };
  return { assets, adapter, files, fill };
}

describe('verified local model cache reads', () => {
  it('reports missing artifacts and fails closed without any fetch mechanism', async () => {
    const h = harness();
    expect((await h.assets.status()).missing).toHaveLength(4);
    await expect(h.assets.load()).rejects.toThrow(LocalModelAssetError);
  });
  it('checks cached bytes on each load instead of trusting earlier status', async () => {
    const h = harness(); h.fill();
    expect((await h.assets.status()).ready).toBe(true);
    expect(Object.keys(await h.assets.load())).toHaveLength(4);
    h.files.set(`${h.assets.cacheDir}/model.data`, new TextEncoder().encode('corrupteddata').buffer as ArrayBuffer);
    await expect(h.assets.load()).rejects.toThrow('verification');
    expect((await h.assets.status()).corrupt).toEqual(['model.data']);
  });
  it('rejects incorrect lengths and aborted loading', async () => {
    const h = harness(); h.fill(); h.files.set(`${h.assets.cacheDir}/model.data`, new ArrayBuffer(1));
    await expect(h.assets.load()).rejects.toThrow('wrong size');
    const abort = new AbortController(); abort.abort();
    await expect(h.assets.load({ signal: abort.signal })).rejects.toMatchObject({ name: 'AbortError' });
  });
  it('rejects paths that can escape the plugin directory', () => {
    const h = harness();
    for (const path of ['../notes', '/absolute', '.obsidian/../notes', 'a\\b']) {
      expect(() => createLocalAssetService(h.adapter, path)).toThrow('relative plugin');
    }
  });
});
