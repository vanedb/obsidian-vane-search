// src/main.ts
import { debounce, Editor, Notice, Platform, Plugin, TAbstractFile, TFile, requestUrl, setIcon, type Debouncer } from 'obsidian';
import { openVaneDb, reqAsPromise } from './storage/vane-db';
import {
  newGeneration, saveGeneration, activateGeneration, loadActiveGeneration, discardGeneration,
  type GenerationRecord,
} from './storage/generation-store';
import { IndexClient, workerTransport } from './index/index-client';
import { spawnIndexWorker } from './index/spawn-worker';
import { capacityFor } from './index/vane-index';
import { embeddingFingerprint, isAbortError, throwIfAborted, type EmbeddingProvider } from './providers/embedding-provider';
import { EmbeddingError } from './providers/openai-compat';
import { requestUrlPost } from './providers/http';
import { LocalBekkoProvider } from './providers/local-bekko';
import { createLocalAssetService, type LocalAssetService } from './providers/local-assets';
import { LOCAL_BEKKO_ID, LOCAL_BEKKO_MODEL, LOCAL_BEKKO_DIMENSION } from './providers/local-registry';
import { CHUNKER_VERSION, type ChunkRow } from './chunker/whole-file';
import { runFullIndex, type FileSource } from './indexer/full-index';
import { loadGenerationIntoIndex } from './indexer/load-generation';
import { reconcileDeletions, removePaths } from './indexer/reconcile';
import { SearchService, type ChunkMeta } from './search/search-service';
import { VaneSearchModal } from './ui/search-modal';
import { RelatedNotesView, RELATED_VIEW_TYPE, type RelatedNotesHost } from './ui/related-notes-view';
import { DEFAULT_SETTINGS, buildProvider, isLocalHost, isLocalProvider, providerConfig, type VaneSettings, type ProviderConfig } from './settings/settings';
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
  private initDone: Promise<void> = Promise.resolve();
  /** Single serialization point: every reconcile/reindex — manual command or live vault
   *  event — runs as one link in this chain, so none of them ever overlap. */
  private work: Promise<void> = Promise.resolve();
  private workers = new Map<Worker, IndexClient>();
  private leases = new Map<Worker, number>();
  private retired = new Map<Worker, () => void>();
  private ownedProviders = new Set<EmbeddingProvider>();
  private providerLeases = new Map<EmbeddingProvider, number>();
  private retiredProviders = new Set<EmbeddingProvider>();
  private disposedProviders = new WeakSet<EmbeddingProvider>();
  private assets: LocalAssetService | null = null;
  private lifetime = new AbortController();
  private indexAbort: AbortController | null = null;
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
    this.addCommand({ id: 'index-vault', name: 'Index new and changed notes', callback: () => void this.indexVault() });
    this.addCommand({ id: 'rebuild-index', name: 'Rebuild index from scratch', callback: () => void this.indexVault(true) });
    this.addCommand({ id: 'cancel-index', name: 'Cancel current indexing', callback: () => this.indexAbort?.abort() });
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
    this.lifetime.abort();
    this.indexAbort?.abort();
    for (const d of this.pathDebouncers.values()) d.cancel();
    this.pathDebouncers.clear();
    this.app.workspace.detachLeavesOfType(RELATED_VIEW_TYPE);
    for (const worker of this.workers.keys()) this.stopWorker(worker);
    for (const provider of this.ownedProviders) this.disposeProvider(provider);
    this.retired.clear();
    this.leases.clear();
    this.providerLeases.clear();
    this.retiredProviders.clear();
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

  private providerFor(config: ProviderConfig, key: string | null): EmbeddingProvider {
    const revision = this.credentialRevision;
    const provider = buildProvider(config, key, async (url, init) => {
      // Check every outgoing batch, not only the whole rebuild boundary. A
      // request already sent can finish, but Clear must prevent later requests
      // from a captured provider from transmitting its revoked credential.
      if (this.unloaded) throw new Error('plugin unloaded');
      if (revision !== this.credentialRevision) throw new Error('API key was cleared');
      return this.post(url, init);
    }, () => this.createLocalProvider());
    this.ownedProviders.add(provider);
    return provider;
  }

  private localAssetService(): LocalAssetService {
    if (!Platform.isDesktopApp) throw new Error('Built-in Bekko requires Obsidian desktop');
    return this.assets ??= createLocalAssetService(this.app.vault.adapter,
      this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`,
      async (url, signal) => {
        throwIfAborted(signal);
        const response = await requestUrl({ url, method: 'GET', throw: false });
        throwIfAborted(signal);
        if (response.status !== 200) throw new Error(`Model download failed (HTTP ${response.status})`);
        return response.arrayBuffer;
      });
  }

  private createLocalProvider(): EmbeddingProvider {
    if (Platform.isDesktopApp) return new LocalBekkoProvider(this.localAssetService());
    // Synced settings can select a desktop model on mobile. Keep its durable
    // identity readable without starting an unsupported runtime or a download.
    return {
      id: LOCAL_BEKKO_ID, model: LOCAL_BEKKO_MODEL,
      dimension: () => LOCAL_BEKKO_DIMENSION, maxBatch: () => 1,
      embed: async () => { throw new Error('Built-in Bekko requires Obsidian desktop'); },
    };
  }

  private fingerprintFor(config: ProviderConfig): string {
    const provider = this.providerFor(config, null);
    try { return embeddingFingerprint(provider, CHUNKER_VERSION); }
    finally { this.disposeProvider(provider); }
  }

  private disposeProvider(provider: EmbeddingProvider) {
    if (this.disposedProviders.has(provider)) return;
    this.disposedProviders.add(provider);
    this.ownedProviders.delete(provider);
    this.retiredProviders.delete(provider);
    try {
      void Promise.resolve(provider.dispose?.()).catch((error) => console.warn('vane-search: provider cleanup failed', error));
    } catch (error) { console.warn('vane-search: provider cleanup failed', error); }
  }

  private retireProvider(provider: EmbeddingProvider | undefined) {
    if (!provider || provider === this.provider) return;
    if (this.providerLeases.get(provider)) this.retiredProviders.add(provider);
    else this.disposeProvider(provider);
  }

  private replaceProvider(provider: EmbeddingProvider) {
    const previous = this.provider;
    this.provider = provider;
    this.retireProvider(previous);
  }

  private leaseProvider(provider: EmbeddingProvider): () => void {
    this.providerLeases.set(provider, (this.providerLeases.get(provider) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = (this.providerLeases.get(provider) ?? 1) - 1;
      if (remaining > 0) this.providerLeases.set(provider, remaining);
      else {
        this.providerLeases.delete(provider);
        if (this.retiredProviders.has(provider)) this.disposeProvider(provider);
      }
    };
  }

  private makeProvider(): EmbeddingProvider {
    return this.providerFor(this.vaneSettings, this.secret());
  }


  private secretSlot(generation: number): string {
    return `vane-search-${hash64(this.vaultId())}-key-${generation % 2}`;
  }

  private rememberProvider(gen: GenerationRecord, config = providerConfig(this.vaneSettings), key = this.secret()) {
    gen.providerConfig = config;
    if (isLocalProvider(config)) { delete gen.secretId; return; }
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
    const provider = this.provider;
    const releaseProvider = this.leaseProvider(provider);
    let released = false;
    if (worker) this.leases.set(worker, (this.leases.get(worker) ?? 0) + 1);
    return {
      provider, client: this.client!, gen: this.gen,
      fingerprint: embeddingFingerprint(provider, CHUNKER_VERSION),
      resolve: (occ: string) => meta.get(occ),
      release: () => {
        if (released) return;
        released = true;
        releaseProvider();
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
      activeProvider: () => this.gen ? (this.gen.providerConfig ?? null) : undefined,
      saveSettings: () => this.saveSettings(),
      setApiKey: (key: string) => {
        this.app.secretStorage.setSecret(this.apiKeyId, key);
        this.vaneSettings.hasApiKey = true;
        if (isLocalProvider(this.vaneSettings)) { void this.saveSettings(); return; }
        const provider = this.makeProvider();
        const fp = embeddingFingerprint(provider, CHUNKER_VERSION);
        this.keyRevision++;
        this.lastKeyFingerprint = fp;
        // Credential rotation alone does not change embedding identity. Apply it to
        // the matching active provider immediately, without rebuilding/rebilling.
        if (fp === this.gen?.embeddingFingerprint) {
          if (this.gen.secretId) this.app.secretStorage.setSecret(this.gen.secretId, key);
          this.replaceProvider(provider);
        } else this.disposeProvider(provider);
        if (fp === this.candidateFingerprint && this.candidateSecretId) {
          this.app.secretStorage.setSecret(this.candidateSecretId, key);
        }
        void this.saveSettings();
      },
      clearApiKey: () => {
        this.credentialRevision++;
        for (const id of [this.apiKeyId, this.secretSlot(0), this.secretSlot(1)]) {
          try { this.app.secretStorage.setSecret(id, ''); } catch { /* ignore */ }
        }
        this.vaneSettings.hasApiKey = false;
        void this.saveSettings();
        const activeConfig = this.gen?.providerConfig ?? this.vaneSettings;
        if (!isLocalProvider(activeConfig)) this.replaceProvider(this.providerFor(activeConfig, null));
      },
      hasApiKey: () => !!this.secret(),
      testConnection: async () => {
        let provider: EmbeddingProvider | undefined;
        try {
          throwIfAborted(this.lifetime.signal);
          provider = this.makeProvider();
          const vecs = await provider.embed(['vane search connection test'], 'query', { signal: this.lifetime.signal });
          return { ok: true, dimension: vecs[0]?.length ?? provider.dimension(), message: 'Connected' };
        } catch (e) {
          const message = e instanceof EmbeddingError ? e.failure.message : String(e);
          return { ok: false, message };
        } finally { if (provider) this.disposeProvider(provider); }
      },
      localAssetStatus: () => this.localAssetService().status(),
      downloadLocalAssets: (onProgress) => this.localAssetService().download({ signal: this.lifetime.signal, onProgress }),
      reindex: () => this.indexVault(true),
    };
  }

  private setStatus(s: string) {
    this.status = s;
    this.statusTextEl?.setText(`Vane: ${s}`);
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
   *  the failure mode for the whole live-sync path (manual "Index vault"/"Rebuild" keep
   *  their own try/catch for richer messaging), so this is the catch-all — log, surface a
   *  Notice + status, keep the chain alive for the next op. */
  private enqueue(op: () => Promise<void>): Promise<void> {
    this.work = this.work.then(op).catch((e) => {
      console.error('vane-search: background sync failed', e);
      if (!this.unloaded) {
        this.setStatus('sync failed — see console');
        new Notice('Vane Search: keeping the index in sync failed — see the developer console.');
      }
    });
    return this.work;
  }

  /** Re-embeds/tombstones exactly one file via the same `runFullIndex` used for the full
   *  vault index — no separate per-file indexer, just a FileSource that lists one path. */
  private async reindexFile(path: string) {
    if (this.unloaded || !this.indexReady || !this.db || !this.client || !this.gen) return;
    // Legacy indexes whose provider identity cannot be reconstructed remain read-only.
    // A normal provider switch keeps the old matching provider until activation.
    if (embeddingFingerprint(this.provider, CHUNKER_VERSION) !== this.gen.embeddingFingerprint) return;
    const af = this.app.vault.getAbstractFileByPath(path);
    if (!(af instanceof TFile)) return; // gone already — the delete/rename handler owns this path now
    const provider = this.provider;
    const release = this.leaseProvider(provider);
    try {
      await runFullIndex({
        db: this.db, source: this.singleFileSource(af), provider,
        client: this.client, gen: this.gen, signal: this.lifetime.signal,
      });
    } finally { release(); }
    await this.refreshChunkMeta();
    if (!this.unloaded) this.setStatus(`ready (${Object.keys(this.gen.idMap).length} chunks)`);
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
  }

  private async initialize() {
    this.db = await openVaneDb(this.vaultId());
    if (this.unloaded) { this.db.close(); this.db = null; return; }
    void navigator.storage?.persist?.(); // spec: request durable storage, degrade gracefully
    void navigator.storage?.estimate?.().then((e) => console.debug('vane-search: storage estimate', e));
    ({ worker: this.worker, client: this.client } = this.createWorkerClient());
    if (this.unloaded) { this.worker.terminate(); this.worker = null; this.db.close(); this.db = null; return; }

    this.gen = await loadActiveGeneration(this.db);
    if (this.unloaded) return;
    if (this.gen?.providerConfig) {
      this.replaceProvider(this.providerFor(this.gen.providerConfig, this.gen.secretId ? this.secret(this.gen.secretId) : null));
    } else if (this.gen && this.gen.embeddingFingerprint === embeddingFingerprint(this.provider, CHUNKER_VERSION)) {
      // Upgrade a legacy active generation before settings can change its identity.
      this.rememberProvider(this.gen);
      await saveGeneration(this.db, this.gen);
    }
    const fp = embeddingFingerprint(this.provider, CHUNKER_VERSION);
    if (this.gen && this.gen.embeddingFingerprint !== fp) {
      // Provider/identity changed since last index — surface a rebuild hint (the full rebuild/keep-read-only modal is deferred to a later phase).
      new Notice('Vane Search: index was built with a different provider — run "Index vault" to rebuild.');
    }

    this.search = new SearchService({
      getSnapshot: () => this.searchSnapshot(),
      getProvider: () => this.provider,
      client: this.client,
      resolve: (occ) => this.chunkMeta.get(occ),
      getGen: () => this.gen,
      getProviderFingerprint: () => embeddingFingerprint(this.provider, CHUNKER_VERSION),
      getFloor: () => this.vaneSettings.minScore,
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
    } else if (!isLocalProvider(this.vaneSettings) && !isLocalHost(this.vaneSettings.baseUrl) && !this.secret()) {
      this.setStatus('needs API key');
    } else {
      this.setStatus('no index — run "Index vault"');
    }

    if (this.gen?.providerConfig && this.gen.embeddingFingerprint !==
        this.fingerprintFor(this.vaneSettings)) {
      new Notice('Vane Search: search still uses the previous indexed provider. Rebuild to apply the provider selected in Settings.');
    }
    this.registerVaultSync();
  }

  private async indexVault(force = false) {
    await this.initDone;
    if (!this.db || !this.client) { new Notice('Vane Search is still starting'); return; }

    const config = providerConfig(this.vaneSettings);
    const requestedKey = this.secret();
    const requestedKeyRevision = this.keyRevision;
    const revision = this.credentialRevision;
    const baseUrl = config.baseUrl;
    const local = isLocalProvider(config);
    if (local && !Platform.isDesktopApp) {
      new Notice('Vane Search: built-in Bekko requires Obsidian desktop.');
      return;
    }
    if (!local && !isLocalHost(baseUrl) && !requestedKey) {
      new Notice('Vane Search: set your API key in Settings → Vane Search to start indexing.');
      this.setStatus('needs API key');
      return;
    }
    if (!local && needsConsent(baseUrl, this.vaneSettings.consentedHosts)) {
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
    const controller = this.indexAbort = new AbortController();
    // Serialized with any in-flight/queued live-event work (create/modify/rename/delete
    // reconcile) through the same `work` chain — a manual index never overlaps a background
    // reindex on the shared `gen`/`db`/`client` state.
    await this.enqueue(async () => {
      let provider: EmbeddingProvider | undefined;
      try {
        throwIfAborted(controller.signal);
        throwIfAborted(this.lifetime.signal);
        if (!local && revision !== this.credentialRevision) throw new Error('API key cleared before rebuild');
        const fp = this.fingerprintFor(config);
        if (this.fingerprintFor(this.vaneSettings) !== fp) {
          throw new Error('Provider settings changed before rebuild; retry with the selected provider');
        }
        // Key rotation may occur while this operation waits behind live vault work.
        // Use it only if it was entered for this exact embedding identity; never
        // redirect another provider's credential to a previously queued endpoint.
        if (!local && requestedKeyRevision !== this.keyRevision && this.lastKeyFingerprint !== fp) {
          throw new Error('API key changed for another provider before rebuild');
        }
        const key = local ? null : requestedKeyRevision === this.keyRevision ? requestedKey : this.secret();
        provider = this.providerFor(config, key);
        let res: { indexed: number; skipped: number };
        if (!this.gen || this.gen.embeddingFingerprint !== fp || force) {
          const gen = newGeneration((this.gen?.generation ?? 0) + 1,
            { embeddingFingerprint: fp, graphFingerprint: GRAPH_FINGERPRINT, dim: provider.dimension() });
          const candidate = this.createWorkerClient();
          let activated = false;
          try {
            this.rememberProvider(gen, config, key);
            this.candidateSecretId = gen.secretId;
            this.candidateFingerprint = fp;
            // An interrupted attempt at this generation number is disposable, never active.
            await discardGeneration(this.db!, gen.generation);
            await saveGeneration(this.db!, gen);
            await candidate.client.init(gen.dim, capacityFor(this.app.vault.getMarkdownFiles().length));
            res = await runFullIndex({
              db: this.db!, source: this.fileSource(), provider, client: candidate.client, gen,
              signal: controller.signal,
              onProgress: (done, total) => this.setStatus(`indexing ${done}/${total}`),
            });
            const meta = await this.readChunkMeta(gen);
            throwIfAborted(controller.signal);
            if (this.unloaded) throw new Error('plugin unloaded during rebuild');
            if (!local && revision !== this.credentialRevision) throw new Error('API key cleared during rebuild');
            await activateGeneration(this.db!, gen);
            activated = true;
            // Unload can occur while IndexedDB commits. The durable generation
            // is valid, but an unloaded plugin must not revive runtime workers.
            if (this.unloaded) throw new DOMException('Plugin unloaded', 'AbortError');
            // No awaits between durable activation and publishing the complete live tuple.
            const oldWorker = this.worker;
            const oldGen = this.gen;
            this.worker = candidate.worker;
            this.client = candidate.client;
            this.gen = gen;
            // Re-read the credential at publication: Clear/Rotate can run while
            // the activation transaction is committing. Never revive a captured key.
            this.replaceProvider(local ? provider : this.providerFor(config, this.secret(gen.secretId)));
            this.chunkMeta = meta;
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
            // Activation may have committed while unload was running. That
            // durable generation must keep its credential for the next startup.
            if (!activated) this.releaseSecret(gen.secretId);
            if (!activated && !this.unloaded) await discardGeneration(this.db!, gen.generation)
              .catch((cleanupError) => console.warn('vane-search: candidate cleanup failed', cleanupError));
            throw e;
          }
        } else {
          const activeProvider = this.provider;
          const release = this.leaseProvider(activeProvider);
          try {
            res = await runFullIndex({
              db: this.db!, source: this.fileSource(), provider: activeProvider,
              client: this.client!, gen: this.gen, signal: controller.signal,
              onProgress: (done, total) => this.setStatus(`indexing ${done}/${total}`),
            });
          } finally {
            release();
            // Incremental indexing commits one file at a time. Even cancellation
            // or a later error can leave new, valid occurrences in the live graph.
            if (!this.unloaded) await this.refreshChunkMeta();
          }
        }
        if (!this.unloaded) {
          this.setStatus(`ready (${Object.keys(this.gen!.idMap).length} chunks)`);
          new Notice(`Vane Search: indexed ${res.indexed}, unchanged ${res.skipped}`);
        }
      } catch (e) {
        if (isAbortError(e)) {
          if (!this.unloaded) this.setStatus('indexing cancelled');
          return;
        }
        console.error('vane-search: indexing failed', e);
        if (!this.unloaded) {
          if (e instanceof EmbeddingError) {
            const userMsg = (
              e.failure.kind === 'auth' ? 'authentication failed — check the API key' :
              e.failure.kind === 'rate-limit' ? 'rate limited, try again later' :
              e.failure.kind === 'network' ? `cannot reach ${baseUrl}` :
              e.failure.kind === 'bad-response' ? 'unexpected response from the provider' :
              e.failure.message
            );
            this.setStatus(`indexing failed — ${userMsg}`);
            new Notice(`Vane Search: ${userMsg}`);
          } else if (local && e instanceof Error) {
            this.setStatus(`indexing failed — ${e.message}`);
            new Notice(`Vane Search: ${e.message}`);
          } else {
            this.setStatus('indexing failed — see console');
            new Notice('Vane Search: indexing failed — see the developer console.');
          }
        }
      } finally {
        if (provider && provider !== this.provider) this.retireProvider(provider);
      }
    }).finally(() => {
      this.indexing = false;
      if (this.indexAbort === controller) this.indexAbort = null;
    });
  }
}
