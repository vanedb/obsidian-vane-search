import type { EmbeddingProvider, EmbeddingChunk, EmbeddingRequestOptions } from './embedding-provider';
import { checkAbort, type LocalAssetService } from './local-assets';
import { LOCAL_BEKKO_ID, LOCAL_BEKKO_MODEL, LOCAL_BEKKO_DIMENSION } from './local-registry';

export interface LocalWorker {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  terminate(): void;
  onmessage: ((event: MessageEvent) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  onmessageerror: ((event: MessageEvent) => void) | null;
}
export function spawnLocalWorker(): LocalWorker {
  const url = URL.createObjectURL(new Blob([__LOCAL_EMBEDDING_WORKER_SOURCE__], { type: 'text/javascript' }));
  try {
    const worker = new Worker(url);
    const terminate = worker.terminate.bind(worker);
    worker.terminate = () => { terminate(); URL.revokeObjectURL(url); };
    return worker;
  } catch (error) { URL.revokeObjectURL(url); throw error; }
}
const cancelled = () => new DOMException('Operation cancelled', 'AbortError');

/** Construction is side-effect free. The first chunk/embed verifies cached data and starts one worker. */
export class LocalBekkoProvider implements EmbeddingProvider {
  readonly id = LOCAL_BEKKO_ID;
  readonly model = LOCAL_BEKKO_MODEL;
  private worker?: LocalWorker;
  private loading?: Promise<void>;
  private disposal?: Promise<void>;
  private stopped = false;
  private sequence = 0;
  private loadAbort = new AbortController();
  private pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: unknown) => void; removeAbort?: () => void }>();
  private stats = { state: 'cold', workerStarts: 0, workerStops: 0, queries: 0, documents: 0, chunkFiles: 0, cancellations: 0, loadMs: 0, runtimeLoadMs: 0 };
  constructor(private assets: LocalAssetService, private workerFactory: () => LocalWorker = spawnLocalWorker) {}
  dimension() { return LOCAL_BEKKO_DIMENSION; }
  maxBatch() { return 1; }
  diagnostics() { return { ...this.stats, pending: this.pending.size, model: this.model, identity: this.id }; }

  private assertAlive() { if (this.stopped) throw new Error('Local embedding provider stopped'); }
  private stopWorker() {
    if (this.worker) { this.worker.terminate(); this.worker = undefined; this.stats.workerStops++; }
  }
  private rejectPending(error: unknown) {
    for (const entry of this.pending.values()) { entry.removeAbort?.(); entry.reject(error); }
    this.pending.clear();
  }
  private rpc<T>(op: string, args: Record<string, unknown>, signal?: AbortSignal, transfer: Transferable[] = []): Promise<T> {
    checkAbort(signal);
    const worker = this.worker;
    if (!worker) return Promise.reject(new Error('Local embedding worker unavailable'));
    const id = ++this.sequence;
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        if (!this.pending.delete(id)) return;
        this.stats.cancellations++;
        signal?.removeEventListener('abort', onAbort);
        worker.postMessage({ op: 'cancel', cancelId: id });
        reject(cancelled());
      };
      const entry = { resolve: resolve as (value: unknown) => void, reject, removeAbort: () => signal?.removeEventListener('abort', onAbort) };
      this.pending.set(id, entry);
      signal?.addEventListener('abort', onAbort, { once: true });
      try { worker.postMessage({ id, op, ...args }, transfer); }
      catch (error) { this.pending.delete(id); entry.removeAbort(); reject(error); }
    });
  }
  private ensureLoaded(): Promise<void> {
    this.assertAlive();
    if (this.loading) return this.loading;
    this.stats.state = 'loading';
    const began = performance.now();
    this.loading = (async () => {
      const assets = await this.assets.load({ signal: this.loadAbort.signal });
      this.assertAlive();
      this.worker = this.workerFactory();
      this.stats.workerStarts++;
      this.worker.onmessage = ({ data }) => {
        const pending = this.pending.get(data.id);
        if (!pending) return;
        this.pending.delete(data.id); pending.removeAbort?.();
        if (data.ok) pending.resolve(data.result); else pending.reject(new Error(data.error));
      };
      const crash = () => {
        this.rejectPending(new Error('Local embedding worker failed; retry the operation'));
        this.stopWorker(); this.loading = undefined;
        if (!this.stopped) this.stats.state = 'error';
      };
      this.worker.onerror = crash;
      this.worker.onmessageerror = crash;
      const result = await this.rpc<{ loadMs: number }>('load', { assets }, this.loadAbort.signal, Object.values(assets));
      this.assertAlive();
      this.stats.loadMs = performance.now() - began;
      this.stats.runtimeLoadMs = result.loadMs;
      this.stats.state = 'ready';
    })().catch(error => {
      this.stopWorker(); this.loading = undefined;
      if (!this.stopped) this.stats.state = 'error';
      throw error;
    });
    return this.loading;
  }
  private async ready(signal?: AbortSignal) {
    checkAbort(signal);
    const load = this.ensureLoaded();
    if (!signal) { await load; return; }
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => reject(cancelled());
      signal.addEventListener('abort', onAbort, { once: true });
      load.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
    });
    checkAbort(signal); this.assertAlive();
  }
  async embed(texts: string[], kind: 'query' | 'doc', options: EmbeddingRequestOptions = {}): Promise<Float32Array[]> {
    this.assertAlive(); checkAbort(options.signal);
    if (!texts.length) return [];
    await this.ready(options.signal);
    const result: Float32Array[] = [];
    for (const text of texts) {
      this.assertAlive(); checkAbort(options.signal);
      const vector = await this.rpc<Float32Array>('embed', { text, kind }, options.signal);
      result.push(vector);
      if (kind === 'query') this.stats.queries++; else this.stats.documents++;
    }
    return result;
  }
  async chunkFile(path: string, content: string, options: EmbeddingRequestOptions = {}): Promise<EmbeddingChunk[]> {
    await this.ready(options.signal);
    const result = await this.rpc<EmbeddingChunk[]>('chunk', { path, content }, options.signal);
    this.stats.chunkFiles++;
    return result;
  }
  dispose(): Promise<void> {
    if (this.disposal) return this.disposal;
    this.stopped = true; this.stats.state = 'stopped';
    this.loadAbort.abort();
    this.rejectPending(new Error('Local embedding provider stopped'));
    this.disposal = (async () => {
      if (!this.worker) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          this.rpc('dispose', {}).catch(() => undefined),
          new Promise<void>(resolve => { timer = setTimeout(resolve, 1500); }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
        this.stopWorker(); this.rejectPending(new Error('Local embedding provider stopped'));
      }
    })();
    return this.disposal;
  }
}
