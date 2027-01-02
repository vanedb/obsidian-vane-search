import { App, SuggestModal, TFile } from 'obsidian';
import { EmbeddingError } from '../providers/openai-compat';
import { ProviderMismatchError, type SearchService, type NoteResult } from '../search/search-service';
import { openNoteOrNotice } from './open-note';
import { RequestGate } from './request-gate';
import { extractPreview } from './preview';

const DEBOUNCE_MS = 300;
const HINT = 'Type to search your notes by meaning.';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A NoteResult plus an optional text snippet for display — local to the modal, not part of the search-service contract. */
type SearchResult = NoteResult & { preview?: string };

export class VaneSearchModal extends SuggestModal<SearchResult> {
  private gate = new RequestGate();
  private last: SearchResult[] = [];

  constructor(app: App, private svc: SearchService, private indexStatus: () => string, private initialQuery?: string) {
    super(app);
    this.setPlaceholder('Semantic search…');
    this.emptyStateText = HINT;
    // Obsidian binds only plain Enter; with Ctrl/Cmd it opens the note in a new tab, as a click does.
    this.scope.register(['Mod'], 'Enter', (evt) => { this.selectActiveSuggestion(evt); return false; });
  }

  onOpen(): void {
    super.onOpen();
    // Pre-seed and run a query (e.g. from "Find notes similar to selection") — SuggestModal wires
    // its 'input' listener during super.onOpen(), so dispatching after it fires the search.
    if (this.initialQuery) {
      this.inputEl.value = this.initialQuery;
      this.inputEl.dispatchEvent(new Event('input'));
    }
  }

  async getSuggestions(query: string): Promise<SearchResult[]> {
    const token = this.gate.issue(); // issued even for empty input — invalidates in-flight searches
    if (!query.trim()) { this.last = []; this.emptyStateText = HINT; return []; }
    await sleep(DEBOUNCE_MS); // debounce: newest keystroke wins
    if (!this.gate.isCurrent(token)) return this.last;
    if (!this.last.length) {
      // A local model can take seconds to load; until then the window would claim there are no results.
      this.emptyStateText = 'Searching…';
      this.onNoSuggestion();
    }
    let results: NoteResult[];
    try {
      results = await this.svc.search(query);
    } catch (e) {
      console.error('vane-search: search failed', e);
      if (!this.gate.isCurrent(token)) return this.last;
      this.last = [];
      this.emptyStateText = e instanceof ProviderMismatchError ? e.message
        : e instanceof EmbeddingError ? `Search failed: ${e.failure.message}`
        : 'Search failed — see the developer console';
      return [];
    }
    if (!this.gate.isCurrent(token)) return this.last;
    // Attach a short preview per result (capped to the results shown, i.e. the search limit), and
    // drop results whose file no longer exists — the index can still hold deleted-but-not-yet-
    // reconciled notes (deferred to a later phase), and those must never surface in the UI.
    const withPreviews = (await Promise.all(
      results.map(async (r): Promise<SearchResult | undefined> => {
        const af = this.app.vault.getAbstractFileByPath(r.path);
        if (!(af instanceof TFile)) return undefined;
        return { ...r, preview: await this.loadPreview(af) };
      })
    )).filter((r): r is SearchResult => r !== undefined);
    if (!this.gate.isCurrent(token)) return this.last;
    this.last = withPreviews;
    const status = this.indexStatus();
    this.emptyStateText = status.startsWith('ready') ? 'No results' : `No results — ${status}`;
    return withPreviews;
  }

  /** Best-effort snippet read — a missing/paused/unreadable file must never break search. */
  private async loadPreview(file: TFile): Promise<string | undefined> {
    try {
      const text = await this.app.vault.cachedRead(file);
      return extractPreview(text) || undefined;
    } catch (e) {
      console.debug('vane-search: preview read failed', file.path, e);
      return undefined;
    }
  }

  renderSuggestion(r: SearchResult, el: HTMLElement): void {
    el.createEl('div', { text: r.breadcrumb });
    const pct = Math.round(Math.max(0, r.score) * 100);
    el.createEl('small', { text: `${r.path} · ${pct}%${r.ranksLast ? ' · no text' : ''}` });
    // The plugin ships no stylesheet, so the preview needs its own block to start on a new line.
    if (r.preview) el.createEl('div', { cls: 'vane-search-preview' }).createEl('small', { text: r.preview });
  }

  onChooseSuggestion(r: SearchResult, evt: MouseEvent | KeyboardEvent): void {
    openNoteOrNotice(this.app, r.path, !!(evt && (evt.metaKey || evt.ctrlKey)));
  }
}
