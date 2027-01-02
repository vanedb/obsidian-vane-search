// src/main.ts
import { debounce, Editor, Notice, Plugin, TAbstractFile, TFile, requestUrl, setIcon, type Debouncer } from 'obsidian';
import { openVaneDb, reqAsPromise } from './storage/vane-db';
import {
  newGeneration, saveGeneration, activateGeneration, loadActiveGeneration, discardGeneration,
  type GenerationRecord,
} from './storage/generation-store';
import { IndexClient, workerTransport } from './index/index-client';
import { spawnIndexWorker } from './index/spawn-worker';
import { capacityFor } from './index/vane-index';
import { embeddingFingerprint, type EmbeddingProvider } from './providers/embedding-provider';
import { EmbeddingError } from './providers/openai-compat';
import { requestUrlPost } from './providers/http';
import { CHUNKER_VERSION, type ChunkRow } from './chunker/whole-file';
import { runFullIndex, type FileSource } from './indexer/full-index';
import { loadGenerationIntoIndex } from './indexer/load-generation';
import { reconcileDeletions, removePaths } from './indexer/reconcile';
import { emptyNoteName } from './search/empty-note';
import { SearchService, staleIndexMessage, type ChunkMeta } from './search/search-service';
import { VaneSearchModal } from './ui/search-modal';
import { RelatedNotesView, RELATED_VIEW_TYPE, type RelatedNotesHost } from './ui/related-notes-view';
import { INDEX_COMMAND, REBUILD_COMMAND } from './command-names';
import { DEFAULT_SETTINGS, buildProvider, needsApiKey, providerConfig, type VaneSettings, type ProviderConfig } from './settings/settings';
import { VaneSettingsTab, type SettingsHost } from './settings/settings-tab';
import { hash64 } from './hash';
import { ConsentModal, needsConsent } from './ui/consent-modal';

const GRAPH_FINGERPRINT = 'dot:m16:ef200'; // bump on metric/params/vanedb format change
const LIVE_DEBOUNCE_MS = 1500; // coalesce rapid edits/create bursts per path

export default class VaneSearchPlugin extends Plugin {
  private db: IDBDatabase | null = null;
  private worker: Worker | null = null;
  private client: IndexClient | null = null;
  private gen: GenerationRecord | null = null;
  private chunkMeta = new Map<string, ChunkMeta>();
  private vaneSettings: VaneSettings = { ...DEFAULT_SETTINGS };
  private apiKeyId = 'vane-search-api-key';
  private post = requestUrlPost(requestUrl as unknown as Parameters<typeof requestUrlPost>[0]);
  private provider!: EmbeddingProvider; // built from settings in onload(), after loadSettings()
  private search: SearchService | null = null;
  private status = 'starting';
  private statusEl: HTMLElement | null = null;
  private statusTextEl: HTMLElement | null = null;
  private indexing = false;
  private unloaded = false;
  private indexReady = false;
  /** Some changed notes could not be embedded; the next one that can is followed by a catch-up. */
  private behind = false;
  private initDone: Promise<void> = Promise.resolve();
  /** Single serialization point: every reconcile/reindex — manual command or live vault
   *  event — runs as one link in this chain, so none of them ever overlap. */
  private work: Promise<void> = Promise.resolve();
  private workers = new Map<Worker, IndexClient>();
  private leases = new Map<Worker, number>();
  private retired = new Map<Worker, () => void>();
  private credentialRevision = 0;
  private keyRevision = 0;
  private lastKeyFingerprint: string | undefined;
  private candidateSecretId: string | undefined;
  private candidateFingerprint: string | undefined;
  private pathDebouncers = new Map<string, Debouncer<[], void>>();

  async onload() {
    await this.loadSettings();
    this.provider = this.makeProvider();

    // Light onload (spec): commands only; real init after layout is ready.
    this.addCommand({ id: 'open-search', name: 'Search vault semantically', callback: () => this.openSearch() });
    this.addCommand({ id: 'index-vault', name: INDEX_COMMAND, callback: () => void this.indexVault() });
    this.addCommand({ id: 'rebuild-index', name: REBUILD_COMMAND, callback: () => void this.indexVault(true) });
    this.addCommand({
      id: 'search-selection',
      name: 'Find notes similar to selection',
      editorCallback: (editor: Editor) => this.searchSelection(editor),
    });
    this.addCommand({
      id: 'open-related',
      name: 'Open related notes panel',
      callback: () => void this.openRelatedPanel(),
    });
    this.registerView(RELATED_VIEW_TYPE, (leaf) => new RelatedNotesView(leaf, this.relatedNotesHost()));
    this.addSettingTab(new VaneSettingsTab(this.app, this, this.settingsHost()));
    this.addRibbonIcon('search', 'Vane Search: search vault', () => this.openSearch());
    this.statusEl = this.addStatusBarItem();
    this.statusEl.addClass('mod-clickable');
    setIcon(this.statusEl.createSpan({ cls: 'vane-status-icon' }), 'search');
    this.statusTextEl = this.statusEl.createSpan({ cls: 'vane-status-text' });
    this.statusEl.onClickEvent(() => this.openSearch());
    this.setStatus('starting');
    this.app.workspace.onLayoutReady(() => {
      this.initDone = this.initialize().catch((e) => {
        console.error('vane-search init failed', e);
        this.setStatus('error — see console');
      });
    });
  }

  onunload() {
    this.unloaded = true;
    for (const d of this.pathDebouncers.values()) d.cancel();
    this.pathDebouncers.clear();
    for (const worker of this.workers.keys()) this.stopWorker(worker);
    this.db?.close();
  }

  private async loadSettings() {
    this.vaneSettings = Object.assign({}, DEFAULT_SETTINGS, (await this.loadData()) ?? {});
    // Object.assign shallow-copies: on first run (no saved data) consentedHosts would
    // otherwise alias the module-level DEFAULT_SETTINGS.consentedHosts singleton, and the
    // consent handler's .push would mutate it across plugin instances/vaults. Clone it.
    this.vaneSettings.consentedHosts = [...this.vaneSettings.consentedHosts];
  }

  async saveSettings() { await this.saveData(this.vaneSettings); }

  /** Reads the stored API key. An empty string (left by clearApiKey) counts as "no key". */
  private secret(id = this.apiKeyId): string | null {
    try {
      const s = this.app.secretStorage?.getSecret?.(id) ?? null;
      return s ? s : null;
    } catch { return null; }
  }

  private providerFor(config: ProviderConfig, key: string | null) {
    const revision = this.credentialRevision;
    return buildProvider(config, key, async (url, init) => {
      // Check every outgoing batch, not only the whole rebuild boundary. A
      // request already sent can finish, but Clear must prevent later requests
      // from a captured provider from transmitting its revoked credential.
      if (this.unloaded) throw new Error('plugin unloaded');
      if (revision !== this.credentialRevision) throw new Error('API key was cleared');
      return this.post(url, init);
    });
  }

  private makeProvider() {
    return this.providerFor(this.vaneSettings, this.secret());
  }


  private secretSlot(generation: number): string {
    return `vane-search-${hash64(this.vaultId())}-key-${generation % 2}`;
  }

  private rememberProvider(gen: GenerationRecord, config = providerConfig(this.vaneSettings), key = this.secret()) {
    gen.providerConfig = config;
    gen.secretId = this.secretSlot(gen.generation);
    this.app.secretStorage?.setSecret?.(gen.secretId, key ?? '');
  }

  private createWorkerClient() {
    const worker = spawnIndexWorker();
    const client = new IndexClient(workerTransport(worker));
    this.workers.set(worker, client);
    return { worker, client };
  }

  private stopWorker(worker: Worker) {
    this.workers.get(worker)?.dispose();
    worker.terminate();
    this.workers.delete(worker);
  }

  private retireWorker(worker: Worker | null, cleanup: () => void) {
    if (!worker) { cleanup(); return; }
    const finish = () => { this.stopWorker(worker); this.retired.delete(worker); cleanup(); };
    if (this.leases.get(worker)) this.retired.set(worker, finish);
    else finish();
  }

  private releaseSecret(id: string | undefined) {
    if (id && id !== this.gen?.secretId && id !== this.candidateSecretId) {
      try { this.app.secretStorage.setSecret(id, ''); } catch { /* next slot reuse replaces it */ }
    }
  }

  private searchSnapshot() {
    const worker = this.worker;
    const meta = this.chunkMeta;
    if (worker) this.leases.set(worker, (this.leases.get(worker) ?? 0) + 1);
    return {
      provider: this.provider, client: this.client!, gen: this.gen,
      fingerprint: embeddingFingerprint(this.provider, CHUNKER_VERSION),
      resolve: (occ: string) => meta.get(occ),
      release: () => {
        if (!worker) return;
        const remaining = (this.leases.get(worker) ?? 1) - 1;
        if (remaining) this.leases.set(worker, remaining);
        else { this.leases.delete(worker); this.retired.get(worker)?.(); }
      },
    };
  }

  private settingsHost(): SettingsHost {
    return {
      settings: this.vaneSettings,
      saveSettings: async () => { await this.saveSettings(); this.refreshIdleStatus(); },
      setApiKey: (key: string) => {
        this.app.secretStorage.setSecret(this.apiKeyId, key);
        this.vaneSettings.hasApiKey = true;
        const provider = this.makeProvider();
        const fp = embeddingFingerprint(provider, CHUNKER_VERSION);
        this.keyRevision++;
        this.lastKeyFingerprint = fp;
        // Credential rotation alone does not change embedding identity. Apply it to
        // the matching active provider immediately, without rebuilding/rebilling.
        if (fp === this.gen?.embeddingFingerprint) {
          if (this.gen.secretId) this.app.secretStorage.setSecret(this.gen.secretId, key);
          this.provider = provider;
        }
        if (fp === this.candidateFingerprint && this.candidateSecretId) {
          this.app.secretStorage.setSecret(this.candidateSecretId, key);
        }
        void this.saveSettings();
        this.refreshIdleStatus();
      },
      clearApiKey: () => {
        this.credentialRevision++;
        for (const id of [this.apiKeyId, this.secretSlot(0), this.secretSlot(1)]) {
          try { this.app.secretStorage.setSecret(id, ''); } catch { /* ignore */ }
        }
        this.vaneSettings.hasApiKey = false;
        void this.saveSettings();
        this.provider = this.providerFor(this.gen?.providerConfig ?? this.vaneSettings, null);
        this.refreshIdleStatus();
      },
      hasApiKey: () => !!this.secret(),
      testConnection: async () => {
        try {
          const configured = this.vaneSettings.dimension;
          const dimension = await this.makeProvider().probeDimension();
          return {
            ok: true, dimension,
            message: dimension === configured ? 'Connected' : `Connected — embedding dimension set to ${dimension} (was ${configured})`,
          };
        } catch (e) {
          const message = e instanceof EmbeddingError ? e.failure.message : String(e);
          return { ok: false, message };
        }
      },
      reindex: () => this.indexVault(true),
    };
  }

  private setStatus(s: string) {
    this.status = s;
    this.statusTextEl?.setText(`Vane: ${s}`);
  }

  /** What the status bar says while there is no index: the one thing the user still has to do. */
  private idleStatus(): string {
    return needsApiKey(this.vaneSettings.baseUrl) && !this.secret() ? 'needs API key' : `no index — run "${INDEX_COMMAND}"`;
  }

  /** Settings decide the idle status, so a change must not leave the previous provider's message up. */
  private refreshIdleStatus() {
    if (this.search && !this.gen && !this.indexing) this.setStatus(this.idleStatus());
  }

  private openSearch() {
    if (!this.search) { new Notice('Vane Search is still starting'); return; }
    new VaneSearchModal(this.app, this.search, () => this.status).open();
  }

  private searchSelection(editor: Editor) {
    const selection = editor.getSelection();
    if (!selection.trim()) { new Notice('Vane Search: select some text first'); return; }
    if (!this.search) { new Notice('Vane Search is still starting'); return; }
    new VaneSearchModal(this.app, this.search, () => this.status, selection).open();
  }

  private relatedNotesHost(): RelatedNotesHost {
    return {
      getDb: () => this.db,
      getGen: () => this.gen,
      getClient: () => this.client,
      getSearch: () => this.search,
    };
  }

  private async openRelatedPanel() {
    const existing = this.app.workspace.getLeavesOfType(RELATED_VIEW_TYPE);
    if (existing.length) { this.app.workspace.revealLeaf(existing[0]); return; }
    const leaf = this.app.workspace.getRightLeaf(false);
    if (!leaf) { new Notice('Vane Search: could not open the related-notes panel'); return; }
    await leaf.setViewState({ type: RELATED_VIEW_TYPE, active: true });
    this.app.workspace.revealLeaf(leaf);
  }

  private vaultId(): string {
    return (this.app as unknown as { appId?: string }).appId ?? this.app.vault.getName();
  }

  private fileSource(): FileSource {
    return {
      list: () => this.app.vault.getMarkdownFiles()
        .map((f) => ({ path: f.path, mtime: f.stat.mtime, size: f.stat.size })),
      read: async (path) => {
        const af = this.app.vault.getAbstractFileByPath(path);
        if (!(af instanceof TFile)) throw new Error(`not a file: ${path}`);
        return this.app.vault.cachedRead(af);
      },
    };
  }

  private singleFileSource(file: TFile): FileSource {
    return {
      list: () => [{ path: file.path, mtime: file.stat.mtime, size: file.stat.size }],
      read: async () => this.app.vault.cachedRead(file),
    };
  }

  /** Serializes `op` after every previously-enqueued op. Never rejects: an error here is
   *  the failure mode for the whole live-sync path (the manual index commands keep
   *  their own try/catch for richer messaging), so this is the catch-all — log, surface a
   *  Notice + status, keep the chain alive for the next op. */
  private enqueue(op: () => Promise<void>): Promise<void> {
    this.work = this.work.then(op).catch((e) => {
      if (this.unloaded) return;
      console.error('vane-search: background sync failed', e);
      const why = e instanceof EmbeddingError ? e.failure.message : 'see the developer console';
      this.setStatus(`sync failed — ${why}`);
      // One notice per outage, not one per edit.
      if (!this.behind) new Notice(`Vane Search: could not index changed notes: ${why}. They will be indexed after your next edit once this is fixed.`);
      this.behind = true;
    });
    return this.work;
  }

  /** Embeds the new and changed notes of `source` into the live index, through the same
   *  `runFullIndex` as the index command. Returns how many it embedded. */
  private async syncFrom(source: FileSource, onProgress?: (done: number, total: number) => void): Promise<number> {
    if (this.unloaded || !this.indexReady || !this.db || !this.client || !this.gen) return 0;
    // Legacy indexes whose provider identity cannot be reconstructed remain read-only.
    // A normal provider switch keeps the old matching provider until activation.
    if (embeddingFingerprint(this.provider, CHUNKER_VERSION) !== this.gen.embeddingFingerprint) return 0;
    // After "Clear key", edits must not go to the provider unauthenticated.
    if (needsApiKey((this.gen.providerConfig ?? this.vaneSettings).baseUrl) && !this.secret(this.gen.secretId)) {
      this.behind = true;
      return 0;
    }
    try {
      const { indexed } = await runFullIndex({
        db: this.db, source, provider: this.provider, client: this.client, gen: this.gen, onProgress,
      });
      if (!this.unloaded) this.setStatus(`ready (${Object.keys(this.gen.idMap).length} chunks)`);
      return indexed;
    } finally {
      if (!this.unloaded) await this.refreshChunkMeta(); // a failure part-way still indexed the notes before it
    }
  }

  /** Indexes what changed while Obsidian was closed or the provider could not be reached. */
  private async catchUp() {
    this.behind = false; // set again if this fails
    await this.syncFrom(this.fileSource(), (done, total) => this.setStatus(`updating ${done}/${total}`));
  }

  private async reindexFile(path: string) {
    const af = this.app.vault.getAbstractFileByPath(path);
    if (!(af instanceof TFile)) return; // gone already — the delete/rename handler owns this path now
    const indexed = await this.syncFrom(this.singleFileSource(af));
    if (indexed && this.behind) void this.enqueue(() => this.catchUp());
  }

  /** Tombstones every occurrence still mapped under `path` — a targeted single-path
   *  removal (no whole-vault present-set scan; that's `reconcileDeletions`' job at startup). */
  private async removePath(path: string) {
    if (this.unloaded || !this.indexReady || !this.db || !this.gen) return;
    const { removed } = await removePaths({ db: this.db, gen: this.gen, paths: new Set([path]) });
    if (removed > 0) {
      await this.refreshChunkMeta();
      if (!this.unloaded) this.setStatus(`ready (${Object.keys(this.gen.idMap).length} chunks)`);
    }
  }

  private scheduleReindex(path: string) {
    if (this.unloaded) return;
    let d = this.pathDebouncers.get(path);
    if (!d) {
      d = debounce(() => {
        this.pathDebouncers.delete(path); // debounce fired — don't keep this entry around forever
        void this.enqueue(() => this.reindexFile(path));
      }, LIVE_DEBOUNCE_MS, true);
      this.pathDebouncers.set(path, d);
    }
    d();
  }

  private scheduleRemove(path: string) {
    if (this.unloaded) return;
    this.pathDebouncers.get(path)?.cancel();
    this.pathDebouncers.delete(path);
    void this.enqueue(() => this.removePath(path));
  }

  private isMdFile(f: TAbstractFile): f is TFile {
    return f instanceof TFile && f.extension === 'md';
  }

  /** Live vault-event wiring (spec section D). Registered once init is ready; each handler
   *  is a thin adapter onto the two reused primitives — reconcileDeletions and runFullIndex
   *  (via reindexFile/removePath) — debounced and serialized through `enqueue`. */
  private registerVaultSync() {
    const onCreateOrModify = (f: TAbstractFile) => {
      if (this.isMdFile(f)) this.scheduleReindex(f.path);
    };
    this.registerEvent(this.app.vault.on('create', onCreateOrModify));
    this.registerEvent(this.app.vault.on('modify', onCreateOrModify));
    this.registerEvent(this.app.vault.on('delete', (f) => {
      if (this.isMdFile(f)) this.scheduleRemove(f.path);
    }));
    this.registerEvent(this.app.vault.on('rename', (f, oldPath) => {
      if (oldPath.toLowerCase().endsWith('.md')) this.scheduleRemove(oldPath);
      if (this.isMdFile(f)) this.scheduleReindex(f.path);
    }));
  }

  private async readChunkMeta(gen: GenerationRecord) {
    const rows = await reqAsPromise<(ChunkRow & { generation: number })[]>(
      this.db!.transaction('chunks').objectStore('chunks').getAll());
    return new Map(rows.filter((r) => r.generation === gen.generation)
      .map((r) => [r.occurrenceId, { path: r.path, breadcrumb: r.breadcrumb }]));
  }

  private async refreshChunkMeta() {
    if (this.db && this.gen) this.chunkMeta = await this.readChunkMeta(this.gen);
    this.refreshRelated();
  }

  private refreshRelated() {
    for (const { view } of this.app.workspace.getLeavesOfType(RELATED_VIEW_TYPE)) {
      if (view instanceof RelatedNotesView) view.refresh();
    }
  }

  private async initialize() {
    this.db = await openVaneDb(this.vaultId());
    if (this.unloaded) { this.db.close(); this.db = null; return; }
    void navigator.storage?.persist?.(); // spec: request durable storage, degrade gracefully
    void navigator.storage?.estimate?.().then((e) => console.debug('vane-search: storage estimate', e));
    ({ worker: this.worker, client: this.client } = this.createWorkerClient());
    if (this.unloaded) { this.worker.terminate(); this.worker = null; this.db.close(); this.db = null; return; }

    this.gen = await loadActiveGeneration(this.db);
    if (this.gen?.providerConfig) {
      this.provider = this.providerFor(this.gen.providerConfig, this.gen.secretId ? this.secret(this.gen.secretId) : null);
    } else if (this.gen && this.gen.embeddingFingerprint === embeddingFingerprint(this.provider, CHUNKER_VERSION)) {
      // Upgrade a legacy active generation before settings can change its identity.
      this.rememberProvider(this.gen);
      await saveGeneration(this.db, this.gen);
    }
    const fp = embeddingFingerprint(this.provider, CHUNKER_VERSION);
    const stale = !!this.gen && this.gen.embeddingFingerprint !== fp;
    if (stale) {
      new Notice(staleIndexMessage(this.gen!.embeddingFingerprint, fp));
    }

    this.search = new SearchService({
      getSnapshot: () => this.searchSnapshot(),
      getProvider: () => this.provider,
      client: this.client,
      resolve: (occ) => this.chunkMeta.get(occ),
      getGen: () => this.gen,
      getProviderFingerprint: () => embeddingFingerprint(this.provider, CHUNKER_VERSION),
      getFloor: () => this.vaneSettings.minScore,
      emptyNoteName: (note) => emptyNoteName(note.breadcrumb, this.app.metadataCache.getCache(note.path)),
    });

    if (this.gen) {
      // Reconcile BEFORE loadGenerationIntoIndex: notes deleted while the plugin was off,
      // or a deletion synced in from another device, must not get rebuilt into the worker
      // just to be searchable-but-dead. Cheap — one pass over the live idMap.
      const presentPaths = new Set(this.app.vault.getMarkdownFiles().map((f) => f.path));
      await reconcileDeletions({ db: this.db, gen: this.gen, presentPaths });

      const total = Object.keys(this.gen.idMap).length;
      await this.client.init(this.gen.dim, capacityFor(total + this.gen.tombstones.length));
      this.indexReady = true;
      await this.refreshChunkMeta();
      const { missing } = await loadGenerationIntoIndex({
        db: this.db, client: this.client, gen: this.gen,
        onProgress: (done, t) => this.setStatus(`index building ${done}/${t}`),
      });
      if (missing.length) console.warn('vane-search: drift, missing rows for', missing);
      this.setStatus(`ready (${total - missing.length} chunks)`);
    } else {
      this.setStatus(this.idleStatus());
    }

    // A stale index already got its own notice above; both at once would contradict each other.
    if (!stale && this.gen?.providerConfig && this.gen.embeddingFingerprint !==
        embeddingFingerprint(this.makeProvider(), CHUNKER_VERSION)) {
      new Notice('Vane Search: search still uses the previous indexed provider. Rebuild to apply the provider selected in Settings.');
    }
    this.registerVaultSync();
    this.refreshRelated();
    void this.enqueue(() => this.catchUp());
    await this.resumeFirstIndex();
  }

  /** The first index as a quit or a provider failure left it, if the current settings can go on with it. */
  private async unfinishedFirstIndex(fp: string): Promise<GenerationRecord | undefined> {
    if (this.gen) return undefined;
    const gen = await reqAsPromise<GenerationRecord | undefined>(
      this.db!.transaction('generations').objectStore('generations').get(1));
    return gen?.state === 'building' && gen.embeddingFingerprint === fp && gen.graphFingerprint === GRAPH_FINGERPRINT
      ? gen : undefined;
  }

  /** Goes on with an unfinished first index at startup, unless that would have to ask the user something. */
  private async resumeFirstIndex() {
    const { baseUrl, consentedHosts } = this.vaneSettings;
    if ((needsApiKey(baseUrl) && !this.secret()) || needsConsent(baseUrl, consentedHosts)) return;
    const unfinished = await this.unfinishedFirstIndex(embeddingFingerprint(this.makeProvider(), CHUNKER_VERSION));
    if (unfinished && !this.unloaded) void this.indexVault();
  }

  private async indexVault(force = false) {
    await this.initDone;
    if (!this.db || !this.client) { new Notice('Vane Search is still starting'); return; }

    const config = providerConfig(this.vaneSettings);
    const requestedKey = this.secret();
    const requestedKeyRevision = this.keyRevision;
    const revision = this.credentialRevision;
    const baseUrl = config.baseUrl;
    if (needsApiKey(baseUrl) && !requestedKey) {
      new Notice('Vane Search: set your API key in Settings → Vane Search to start indexing.');
      this.setStatus('needs API key');
      return;
    }
    if (needsConsent(baseUrl, this.vaneSettings.consentedHosts)) {
      let host: string;
      try { host = new URL(baseUrl).host; } catch { host = baseUrl; }
      new ConsentModal(this.app, host, () => {
        this.vaneSettings.consentedHosts.push(host);
        void this.saveSettings().then(() => void this.indexVault(force));
      }).open();
      return;
    }

    if (this.indexing) { new Notice('Vane Search: indexing is already running'); return; }
    this.indexing = true;
    // Serialized with any in-flight/queued live-event work (create/modify/rename/delete
    // reconcile) through the same `work` chain — a manual index never overlaps a background
    // reindex on the shared `gen`/`db`/`client` state.
    await this.enqueue(async () => {
      try {
        // The first progress report waits for a whole batch of notes, which takes minutes on a slow model.
        this.setStatus(`indexing 0/${this.app.vault.getMarkdownFiles().length}`);
        const fp = embeddingFingerprint(this.providerFor(config, null), CHUNKER_VERSION);
        const unfinished = force ? undefined : await this.unfinishedFirstIndex(fp);
        if (this.unloaded) return;
        if (revision !== this.credentialRevision) throw new Error('API key cleared before rebuild');
        if (embeddingFingerprint(this.makeProvider(), CHUNKER_VERSION) !== fp) {
          throw new Error('Provider settings changed before rebuild; retry with the selected provider');
        }
        // Key rotation may occur while this operation waits behind live vault work.
        // Use it only if it was entered for this exact embedding identity; never
        // redirect another provider's credential to a previously queued endpoint.
        if (requestedKeyRevision !== this.keyRevision && this.lastKeyFingerprint !== fp) {
          throw new Error('API key changed for another provider before rebuild');
        }
        const key = requestedKeyRevision === this.keyRevision ? requestedKey : this.secret();
        const provider = this.providerFor(config, key);
        let res: { indexed: number; skipped: number };
        if (!this.gen || this.gen.embeddingFingerprint !== fp || force) {
          const gen = unfinished ?? newGeneration((this.gen?.generation ?? 0) + 1,
            { embeddingFingerprint: fp, graphFingerprint: GRAPH_FINGERPRINT, dim: provider.dimension() });
          const candidate = this.createWorkerClient();
          try {
            this.rememberProvider(gen, config, key);
            this.candidateSecretId = gen.secretId;
            this.candidateFingerprint = fp;
            if (!unfinished) await discardGeneration(this.db!, gen.generation);
            await saveGeneration(this.db!, gen);
            const files = this.app.vault.getMarkdownFiles();
            await candidate.client.init(gen.dim, capacityFor(files.length));
            if (unfinished) {
              // runFullIndex skips unchanged files, so this worker needs their vectors first.
              const db = this.db!;
              await reconcileDeletions({ db, gen, presentPaths: new Set(files.map((f) => f.path)) });
              const { missing } = await loadGenerationIntoIndex({ db, gen, client: candidate.client });
              if (missing.length) {
                const paths = new Set(missing.map((occ) => occ.slice(0, occ.lastIndexOf('#'))));
                await removePaths({ db, gen, paths });
              }
            }
            res = await runFullIndex({
              db: this.db!, source: this.fileSource(), provider, client: candidate.client, gen,
              onProgress: (done, total) => this.setStatus(`indexing ${done}/${total}`),
            });
            const meta = await this.readChunkMeta(gen);
            if (this.unloaded) throw new Error('plugin unloaded during rebuild');
            if (revision !== this.credentialRevision) throw new Error('API key cleared during rebuild');
            await activateGeneration(this.db!, gen);
            // No awaits between durable activation and publishing the complete live tuple.
            const oldWorker = this.worker;
            const oldGen = this.gen;
            this.worker = candidate.worker;
            this.client = candidate.client;
            this.gen = gen;
            // Re-read the credential at publication: Clear/Rotate can run while
            // the activation transaction is committing. Never revive a captured key.
            this.provider = this.providerFor(config, this.secret(gen.secretId));
            this.chunkMeta = meta;
            this.refreshRelated();
            this.indexReady = true;
            this.candidateSecretId = undefined;
            this.candidateFingerprint = undefined;
            this.retireWorker(oldWorker, () => {
              this.releaseSecret(oldGen?.secretId);
              if (oldGen && !this.unloaded) void discardGeneration(this.db!, oldGen.generation)
                .catch((e) => console.warn('vane-search: old generation cleanup failed', e));
            });
          } catch (e) {
            this.stopWorker(candidate.worker);
            this.candidateSecretId = undefined;
            this.candidateFingerprint = undefined;
            this.releaseSecret(gen.secretId);
            // A first index goes on from here next time. A failed replacement is dropped: the old index stays in use.
            const keepProgress = !this.gen && e instanceof EmbeddingError;
            if (!this.unloaded && !keepProgress) {
              await discardGeneration(this.db!, gen.generation)
                .catch((cleanupError) => console.warn('vane-search: candidate cleanup failed', cleanupError));
            }
            throw e;
          }
        } else {
          try {
            res = await runFullIndex({
              db: this.db!, source: this.fileSource(), provider: this.provider,
              client: this.client!, gen: this.gen,
              onProgress: (done, total) => this.setStatus(`indexing ${done}/${total}`),
            });
          } finally {
            if (!this.unloaded) await this.refreshChunkMeta(); // a failure part-way still indexed the notes before it
          }
        }
        this.behind = false;
        if (!this.unloaded) {
          this.setStatus(`ready (${Object.keys(this.gen!.idMap).length} chunks)`);
          new Notice(`Vane Search: indexed ${res.indexed}, unchanged ${res.skipped}`);
        }
      } catch (e) {
        console.error('vane-search: indexing failed', e);
        if (!this.unloaded) {
          if (e instanceof EmbeddingError) {
            this.setStatus(`indexing failed — ${e.failure.message}`);
            new Notice(`Vane Search: ${e.failure.message}`);
          } else {
            this.setStatus('indexing failed — see console');
            new Notice('Vane Search: indexing failed — see the developer console.');
          }
        }
      }
    }).finally(() => { this.indexing = false; });
  }
}
