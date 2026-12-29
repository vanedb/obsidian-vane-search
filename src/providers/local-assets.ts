import { LOCAL_ASSETS, LOCAL_CACHE_NAME, type LocalAsset, type LocalAssetKey } from './local-registry';

/** Paths are vault-relative, as required by Obsidian's DataAdapter. */
export interface LocalAssetAdapter {
  exists(path: string): Promise<boolean>;
  readBinary(path: string): Promise<ArrayBuffer>;
}
export type LocalAssetBytes = Record<LocalAssetKey, ArrayBuffer>;
export interface LocalAssetStatus { ready: boolean; bytes: number; missing: string[]; corrupt: string[] }
export interface LocalAssetService {
  readonly cacheDir: string;
  status(): Promise<LocalAssetStatus>;
  load(options?: { signal?: AbortSignal }): Promise<LocalAssetBytes>;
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

export function createLocalAssetService(adapter: LocalAssetAdapter, pluginDir: string): LocalAssetService {
  if (!pluginDir || pluginDir.startsWith('/') || pluginDir.includes('\\') || pluginDir.split('/').some(x => !x || x === '.' || x === '..')) {
    throw new Error('Local model cache requires a relative plugin directory');
  }
  const cacheDir = `${pluginDir}/local-models/${LOCAL_CACHE_NAME}`;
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
  };
}
