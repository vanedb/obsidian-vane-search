import { LOCAL_ASSETS, LOCAL_ASSET_BYTES, LOCAL_CACHE_NAME, type LocalAsset, type LocalAssetKey } from './local-registry';

/** Paths are vault-relative, as required by Obsidian's DataAdapter. */
export interface LocalAssetAdapter {
  exists(path: string): Promise<boolean>;
  readBinary(path: string): Promise<ArrayBuffer>;
  writeBinary(path: string, data: ArrayBuffer): Promise<void>;
  mkdir(path: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  remove(path: string): Promise<void>;
}
export type LocalAssetFetcher = (url: string, signal?: AbortSignal) => Promise<ArrayBuffer>;
export type LocalAssetBytes = Record<LocalAssetKey, ArrayBuffer>;
export interface LocalAssetStatus { ready: boolean; bytes: number; missing: string[]; corrupt: string[] }
export interface LocalAssetService {
  readonly cacheDir: string;
  status(): Promise<LocalAssetStatus>;
  load(options?: { signal?: AbortSignal }): Promise<LocalAssetBytes>;
  download(options?: { signal?: AbortSignal; onProgress?: (doneBytes: number, totalBytes: number) => void }): Promise<void>;
}

/** Controlled repair guidance that is safe to display in the search UI. */
export class LocalModelAssetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LocalModelAssetError';
  }
}

export function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException('Operation cancelled', 'AbortError');
}

export async function verifyLocalAsset(asset: LocalAsset, bytes: ArrayBuffer): Promise<void> {
  if (bytes.byteLength !== asset.bytes) throw new LocalModelAssetError(`Local model asset ${asset.name} has the wrong size. Download the local model again in Vane Search settings.`);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const hash = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
  if (hash !== asset.sha256) throw new LocalModelAssetError(`Local model asset ${asset.name} failed verification. Download the local model again in Vane Search settings.`);
}

const fetchAsset: LocalAssetFetcher = async (url, signal) => {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(`Model download failed: HTTP ${response.status}`);
  return response.arrayBuffer();
};

export function createLocalAssetService(adapter: LocalAssetAdapter, pluginDir: string, fetcher: LocalAssetFetcher = fetchAsset): LocalAssetService {
  if (!pluginDir || pluginDir.startsWith('/') || pluginDir.includes('\\') || pluginDir.split('/').some(x => !x || x === '.' || x === '..')) {
    throw new Error('Local model cache requires a relative plugin directory');
  }
  const cacheDir = `${pluginDir}/local-models/${LOCAL_CACHE_NAME}`;
  let downloading: Promise<void> | undefined;
  const readChecked = async (asset: LocalAsset, signal?: AbortSignal): Promise<ArrayBuffer> => {
    checkAbort(signal);
    const path = `${cacheDir}/${asset.name}`;
    if (!await adapter.exists(path)) throw new LocalModelAssetError(`Local model asset ${asset.name} is missing. Download the local model in Vane Search settings.`);
    const bytes = await adapter.readBinary(path);
    await verifyLocalAsset(asset, bytes);
    checkAbort(signal);
    return bytes;
  };
  return {
    cacheDir,
    async status() {
      const result: LocalAssetStatus = { ready: false, bytes: 0, missing: [], corrupt: [] };
      for (const asset of LOCAL_ASSETS) {
        if (!await adapter.exists(`${cacheDir}/${asset.name}`)) result.missing.push(asset.name);
        else try { await readChecked(asset); result.bytes += asset.bytes; } catch { result.corrupt.push(asset.name); }
      }
      result.ready = !result.missing.length && !result.corrupt.length;
      return result;
    },
    async load(options = {}) {
      const result = {} as LocalAssetBytes;
      // Every artifact is checked on each worker load; stale status is never trusted.
      for (const asset of LOCAL_ASSETS) result[asset.key] = await readChecked(asset, options.signal);
      return result;
    },
    download(options = {}) {
      if (downloading) return downloading;
      downloading = (async () => {
        const { signal, onProgress } = options;
        const segments = cacheDir.split('/');
        for (let i = 1; i <= segments.length; i++) {
          checkAbort(signal);
          const dir = segments.slice(0, i).join('/');
          if (!await adapter.exists(dir)) await adapter.mkdir(dir);
        }
        let done = 0;
        for (const asset of LOCAL_ASSETS) {
          checkAbort(signal);
          const destination = `${cacheDir}/${asset.name}`;
          let valid = false;
          try { await readChecked(asset, signal); valid = true; } catch (error) { checkAbort(signal); }
          if (!valid) {
            const bytes = await fetcher(asset.url, signal);
            checkAbort(signal);
            await verifyLocalAsset(asset, bytes);
            const staged = `${destination}.${crypto.randomUUID()}.partial`;
            try {
              await adapter.writeBinary(staged, bytes);
              // Verify the bytes actually written, before replacing a corrupt file.
              await verifyLocalAsset(asset, await adapter.readBinary(staged));
              checkAbort(signal);
              if (await adapter.exists(destination)) await adapter.remove(destination);
              await adapter.rename(staged, destination);
            } finally {
              if (await adapter.exists(staged)) await adapter.remove(staged);
            }
          }
          done += asset.bytes;
          onProgress?.(done, LOCAL_ASSET_BYTES);
        }
      })().finally(() => { downloading = undefined; });
      return downloading;
    },
  };
}
