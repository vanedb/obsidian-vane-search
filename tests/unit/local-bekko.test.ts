import { describe, it, expect, vi } from 'vitest';
import { LocalBekkoProvider, type LocalWorker } from '../../src/providers/local-bekko';
import type { LocalAssetService } from '../../src/providers/local-assets';

function harness() {
  const messages: Record<string, unknown>[] = [];
  const worker: LocalWorker = { onmessage: null, onerror: null, onmessageerror: null, terminate: vi.fn(), postMessage(message) {
    const m = message as Record<string, unknown>; messages.push(m);
    if (m.op === 'load' || m.op === 'dispose') queueMicrotask(() => worker.onmessage?.({ data: { id: m.id, ok: true, result: { loadMs: 1 } } } as MessageEvent));
  } };
  const assets: LocalAssetService = { cacheDir: 'cache', status: vi.fn(), download: vi.fn(), load: vi.fn(async () => ({ model: new ArrayBuffer(1), wasm: new ArrayBuffer(1), tokenizer: new ArrayBuffer(1), tokenizerConfig: new ArrayBuffer(1) })) };
  const factory = vi.fn(() => worker);
  const provider = new LocalBekkoProvider(assets, factory);
  const finish = (message: Record<string, unknown>, result = new Float32Array(384)) => worker.onmessage?.({ data: { id: message.id, ok: true, result } } as MessageEvent);
  const until = async (op: string, count = 1) => { for (let i = 0; i < 30; i++) { const result = messages.filter(m => m.op === op); if (result.length >= count) return result[count - 1]; await Promise.resolve(); } throw new Error(`No ${op}`); };
  return { provider, worker, assets, factory, messages, finish, until };
}

describe('local provider ownership', () => {
  it('is lazy, shares initialization, and sends one document at a time', async () => {
    const h = harness();
    expect(h.factory).not.toHaveBeenCalled(); expect(h.assets.load).not.toHaveBeenCalled();
    const docs = h.provider.embed(['first', 'second'], 'doc');
    const first = await h.until('embed');
    expect(first.text).toBe('first'); expect(h.messages.filter(m => m.op === 'embed')).toHaveLength(1);
    const query = h.provider.embed(['query'], 'query');
    const queryMessage = await h.until('embed', 2); expect(queryMessage.kind).toBe('query');
    h.finish(first); const second = await h.until('embed', 3); expect(second.text).toBe('second');
    h.finish(queryMessage); h.finish(second);
    expect(await docs).toHaveLength(2); expect(await query).toHaveLength(1);
    expect(h.assets.load).toHaveBeenCalledTimes(1); expect(h.assets.download).not.toHaveBeenCalled();
    await h.provider.dispose(); expect(h.worker.terminate).toHaveBeenCalledTimes(1);
  });
  it('cancels queued work and ignores its eventual response', async () => {
    const h = harness(), abort = new AbortController();
    const query = h.provider.embed(['old query'], 'query', { signal: abort.signal });
    const rejected = expect(query).rejects.toMatchObject({ name: 'AbortError' });
    const message = await h.until('embed'); abort.abort(); await rejected;
    expect(h.messages).toContainEqual({ op: 'cancel', cancelId: message.id });
    h.finish(message); expect(h.provider.diagnostics().pending).toBe(0);
    await h.provider.dispose();
  });
  it('rejects every pending call on dispose and forbids restarting', async () => {
    const h = harness(); const query = h.provider.embed(['q'], 'query');
    const rejected = expect(query).rejects.toThrow('stopped'); await h.until('embed');
    await h.provider.dispose(); await rejected; await h.provider.dispose();
    expect(h.worker.terminate).toHaveBeenCalledTimes(1);
    await expect(h.provider.embed(['again'], 'query')).rejects.toThrow('stopped');
  });
  it('terminates after the cleanup deadline when the worker cannot reply', async () => {
    vi.useFakeTimers();
    try {
      const h = harness(); const query = h.provider.embed(['q'], 'query');
      const rejected = expect(query).rejects.toThrow('stopped');
      await h.until('embed'); h.worker.postMessage = vi.fn();
      const disposal = h.provider.dispose(); await rejected;
      expect(h.worker.terminate).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1500); await disposal;
      expect(h.worker.terminate).toHaveBeenCalledTimes(1); expect(h.provider.diagnostics().pending).toBe(0);
    } finally { vi.useRealTimers(); }
  });
  it('does not start a worker when verified cache loading fails, and allows retry', async () => {
    const h = harness(); vi.mocked(h.assets.load).mockRejectedValueOnce(new Error('corrupt model'));
    await expect(h.provider.embed(['q'], 'query')).rejects.toThrow('corrupt model');
    expect(h.factory).not.toHaveBeenCalled();
    const query = h.provider.embed(['q'], 'query'); h.finish(await h.until('embed')); await query;
    expect(h.factory).toHaveBeenCalledTimes(1); await h.provider.dispose();
  });
});
