import { afterEach, describe, expect, it, vi } from 'vitest';
import { VaneSearchModal } from '../../src/ui/search-modal';
import type { SearchService } from '../../src/search/search-service';
import { LocalModelAssetError } from '../../src/providers/local-assets';

vi.mock('obsidian', async (original) => ({
  ...await original<object>(), TFile: class {},
  SuggestModal: class {
    setPlaceholder() {}
    onClose() {}
  },
}));
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

function modalWithPendingSearch() {
  const signals: AbortSignal[] = [];
  const search = vi.fn((_query: string, _limit: number, options: { signal: AbortSignal }) => {
    signals.push(options.signal);
    return new Promise<never>((_resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(new DOMException('Cancelled', 'AbortError')), { once: true });
    });
  });
  return { signals, search, modal: new VaneSearchModal({} as any, { search } as unknown as SearchService, () => 'ready') };
}

describe('search modal cancellation', () => {
  it('shows controlled local cache repair guidance while keeping unknown errors generic', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const message = 'Local model asset model.onnx is missing. Download the local model in Vane Search settings.';
    const search = vi.fn().mockRejectedValueOnce(new LocalModelAssetError(message)).mockRejectedValueOnce(new Error('private remote failure'));
    const modal = new VaneSearchModal({} as any, { search } as unknown as SearchService, () => 'ready');
    const first = modal.getSuggestions('coffee');
    await vi.advanceTimersByTimeAsync(300);
    expect(await first).toEqual([]);
    expect(modal.emptyStateText).toBe(message);
    const second = modal.getSuggestions('tea');
    await vi.advanceTimersByTimeAsync(300);
    expect(await second).toEqual([]);
    expect(modal.emptyStateText).toBe('Search failed — see the developer console');
  });

  it('cancels the pending provider query when input is cleared, without reporting a failure', async () => {
    vi.useFakeTimers();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { modal, signals, search } = modalWithPendingSearch();
    const pending = modal.getSuggestions('coffee');
    await vi.advanceTimersByTimeAsync(300);
    expect(search).toHaveBeenCalledOnce();
    expect(signals[0].aborted).toBe(false);
    expect(await modal.getSuggestions('')).toEqual([]);
    expect(signals[0].aborted).toBe(true);
    expect(await pending).toEqual([]);
    expect(errors).not.toHaveBeenCalled();
  });

  it('closing the modal aborts its pending query and invalidates its results', async () => {
    vi.useFakeTimers();
    const { modal, signals } = modalWithPendingSearch();
    const pending = modal.getSuggestions('кофе');
    await vi.advanceTimersByTimeAsync(300);
    modal.onClose();
    expect(signals[0].aborted).toBe(true);
    expect(await pending).toEqual([]);
  });
});
