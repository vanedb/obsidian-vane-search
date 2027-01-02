import 'fake-indexeddb/auto';
import { beforeAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { TFile } from 'obsidian';
import VaneSearchPlugin from '../../src/main';
import { spawnIndexWorker } from '../../src/index/spawn-worker';
import { createIndexHost } from '../../src/index/index-host';
import { MemoryVaneIndex } from '../../src/index/memory-vane-index';
import { FakeEmbeddingProvider } from '../../src/providers/fake';
import { DEFAULT_SETTINGS } from '../../src/settings/settings';
import { INDEX_COMMAND, REBUILD_COMMAND } from '../../src/command-names';
import { ConsentModal } from '../../src/ui/consent-modal';
import { VaneSearchModal } from '../../src/ui/search-modal';
import { RelatedNotesView } from '../../src/ui/related-notes-view';
import * as generations from '../../src/storage/generation-store';
import { reqAsPromise } from '../../src/storage/vane-db';
import { MemoryFileSource } from '../helpers/memory-files';
import { initWasm } from '../helpers/wasm';

const notices = vi.hoisted((): string[] => []);
vi.mock('../../src/index/spawn-worker', () => ({ spawnIndexWorker: vi.fn() }));
vi.mock('obsidian', async (original) => ({
  ...await original<object>(),
  TFile: class {}, SuggestModal: class { constructor(public app: unknown) {} scope = { registered: [] as unknown[], register(...a: unknown[]) { this.registered.push(a); } }; setPlaceholder() {} onNoSuggestion() {} }, requestUrl: vi.fn(), setIcon: vi.fn(),
  Notice: class { constructor(message: string) { notices.push(message); } },
}));

let workerFailure: 'init' | 'insert' | null = null;
const workers: any[] = [];
beforeAll(async () => {
  await initWasm();
  vi.stubGlobal('navigator', {});
});
beforeEach(() => {
  notices.length = 0;
  vi.mocked(spawnIndexWorker).mockImplementation(() => {
    const host = createIndexHost((o) => new MemoryVaneIndex(o));
    const failure = workerFailure;
    workerFailure = null;
    const worker: any = {
      stopped: false, onmessage: null, onerror: null,
      terminate() { this.stopped = true; },
      postMessage(msg: any) {
        queueMicrotask(() => {
          if (this.stopped) return;
          this.onmessage({ data: msg.type === failure
            ? { id: msg.id, ok: false, error: `injected ${failure} failure` } : host(msg) });
        });
      },
    };
    workers.push(worker);
    return worker;
  });
});
afterEach(() => { vi.restoreAllMocks(); workerFailure = null; });

let seq = 0;
const configs = {
  a: { ...DEFAULT_SETTINGS, providerId: 'ollama', baseUrl: 'http://localhost:11434/v1', model: 'a', dimension: 64 },
  b: { ...DEFAULT_SETTINGS, providerId: 'ollama', baseUrl: 'http://localhost:11434/v1', model: 'b', dimension: 32 },
};
async function setup({ index = true, settings = configs.a } = {}) {
  const vault = `provider-atomic-${seq++}`;
  const secrets = new Map<string, string>([['vane-search-api-key', 'original-key']]);
  const source = new MemoryFileSource();
  source.set('coffee.md', 'coffee brewing original content');
  source.set('bread.md', 'bread baking original content');
  const requests: { model: string; input: string[]; auth: string | undefined }[] = [];
  let rejectModel: string | null = null;
  let pauseQuery: Promise<void> | null = null;
  let pauseDocs: Promise<void> | null = null;
  const post = async (_url: string, init: any) => {
    const body = JSON.parse(init.body);
    requests.push({ ...body, auth: init.headers.Authorization });
    if (body.model === rejectModel) throw new Error('injected network failure');
    if (body.input[0]?.includes('search_query:') && pauseQuery) await pauseQuery;
    if (body.input[0]?.includes('search_document:') && pauseDocs) await pauseDocs;
    const vectors = await new FakeEmbeddingProvider(body.model === 'a' ? 64 : 32).embed(body.input, 'doc');
    return { status: 200, headers: {}, json: { data: vectors.map((v, index) => ({ index, embedding: [...v] })) } };
  };
  const create = async (settings: typeof configs.a = configs.a) => {
    const plugin: any = new VaneSearchPlugin({} as any, {} as any);
    plugin.app = { appId: vault, secretStorage: {
      getSecret: (id: string) => secrets.get(id), setSecret: (id: string, value: string) => secrets.set(id, value),
    }, vault: { getMarkdownFiles: () => source.list(), on: () => ({}),
      getAbstractFileByPath: (path: string) => {
        const meta = source.list().find((f) => f.path === path);
        return meta ? Object.assign(new TFile(), { path, extension: 'md', stat: meta }) : null;
      }, cachedRead: (file: TFile) => source.read(file.path),
    }, metadataCache: { getCache: (path: string) => {
      const meta = source.list().find((f) => f.path === path);
      return meta ? { sections: meta.size ? [{ type: 'paragraph' }] : undefined } : null;
    } }, workspace: { getLeavesOfType: () => [] } };
    plugin.vaneSettings = { ...settings, queryPrefix: 'search_query: ', docPrefix: 'search_document: ' };
    plugin.post = post;
    plugin.provider = plugin.makeProvider();
    plugin.fileSource = () => source;
    plugin.registerEvent = () => {};
    plugin.saveData = async () => {};
    await plugin.initialize();
    return plugin;
  };
  const plugin = await create(settings);
  if (index) {
    await plugin.indexVault();
    expect(plugin.gen.generation).toBe(1);
  }
  return { plugin, create, source, secrets, requests,
    failNetwork: (model: string | null) => { rejectModel = model; },
    holdQuery: (p: Promise<void> | null) => { pauseQuery = p; },
    holdDocs: (p: Promise<void> | null) => { pauseDocs = p; },
  };
}
function chooseB(p: any) { Object.assign(p.vaneSettings, configs.b, { queryPrefix: 'search_query: ', docPrefix: 'search_document: ' }); }
async function oldStillWorks(p: any, original: any) {
  expect(p.gen).toBe(original.gen);
  expect(p.provider).toBe(original.provider);
  expect(p.client).toBe(original.client);
  expect(p.worker).toBe(original.worker);
  expect(original.worker.stopped).toBe(false);
  expect((await p.search.search('coffee brewing')).map((r: any) => r.path)).toContain('coffee.md');
  expect((await generations.loadActiveGeneration(p.db))?.generation).toBe(1);
}

describe('atomic provider replacement through the plugin controller', () => {
  it.each(['network', 'init', 'insert', 'save', 'activate', 'activate-abort'] as const)('keeps the original provider, graph and restart rows after %s failure', async (kind) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const s = await setup(); const p = s.plugin;
    const original = { gen: p.gen, provider: p.provider, client: p.client, worker: p.worker };
    const oldChunk = await reqAsPromise(p.db.transaction('chunks').objectStore('chunks').get([1, 'coffee.md#0']));
    s.source.set('coffee.md', 'edited while selecting another provider', 2);
    chooseB(p);
    if (kind === 'network') s.failNetwork('b');
    if (kind === 'init' || kind === 'insert') workerFailure = kind;
    if (kind === 'save') vi.spyOn(generations, 'saveGeneration').mockRejectedValueOnce(new Error('injected persistence failure'));
    if (kind === 'activate') vi.spyOn(generations, 'activateGeneration').mockRejectedValueOnce(new Error('injected activation failure'));
    if (kind === 'activate-abort') {
      const transaction = p.db.transaction.bind(p.db);
      vi.spyOn(p.db, 'transaction').mockImplementation((...args: any[]) => {
        const tx = transaction(...args);
        if (args[0] === 'generations' && args[1] === 'readwrite') {
          const objectStore = tx.objectStore.bind(tx);
          tx.objectStore = (name: string) => {
            const store = objectStore(name);
            const put = store.put.bind(store);
            store.put = (value: any) => {
              const req = put(value);
              if (value.generation === 2 && value.state === 'active') tx.abort();
              return req;
            };
            return store;
          };
        }
        return tx;
      });
    }

    await p.indexVault(true);
    await oldStillWorks(p, original);
    expect(await reqAsPromise(p.db.transaction('chunks').objectStore('chunks').get([1, 'coffee.md#0']))).toEqual(oldChunk);
    expect(await reqAsPromise(p.db.transaction('generations').objectStore('generations').get(2))).toBeUndefined();
    expect(workers.at(-1).stopped).toBe(true);
    p.onunload();
    const restarted = await s.create(configs.b);
    expect(restarted.gen.generation).toBe(1);
    expect(restarted.provider.model).toBe('a');
    expect((await restarted.client.stats()).size).toBe(2);
    expect((await restarted.search.search('coffee')).map((r: any) => r.path)).toContain('coffee.md');
    restarted.onunload();
  });

  it('keeps A searchable while B is paused after a full 128-file window, then rolls back a later network failure', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const s = await setup(); const p = s.plugin;
    for (let i = 0; i < 128; i++) s.source.set(`extra-${i}.md`, `original content ${i}`);
    await p.indexVault();
    const oldRows = await reqAsPromise(p.db.transaction('chunks').objectStore('chunks').getAll());
    const original = { gen: p.gen, provider: p.provider, client: p.client, worker: p.worker };
    const originalPost = p.post;
    let docs = 0; let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let paused = false;
    p.post = async (url: string, init: any) => {
      const input = JSON.parse(init.body);
      if (input.model === 'b' && ++docs === 2) {
        paused = true; await held; throw new Error('second window network failure');
      }
      return originalPost(url, init);
    };
    s.source.set('coffee.md', 'edited content must not overwrite generation A', 5);
    chooseB(p); p.vaneSettings.maxBatch = 512;
    const building = p.indexVault(true);
    await vi.waitFor(() => expect(paused).toBe(true));
    const candidate: any = await reqAsPromise(p.db.transaction('generations').objectStore('generations').get(2));
    expect(Object.keys(candidate.idMap)).toHaveLength(128);
    await oldStillWorks(p, original);
    release(); await building;
    await oldStillWorks(p, original);
    expect(await reqAsPromise(p.db.transaction('chunks').objectStore('chunks').getAll())).toEqual(oldRows);
    p.onunload();
    const restarted = await s.create(configs.b);
    expect((await restarted.client.stats()).size).toBe(130);
    restarted.onunload();
  });

  it('isolates a failed forced rebuild even when provider fingerprint stays the same', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const s = await setup(); const p = s.plugin;
    const original = { gen: p.gen, provider: p.provider, client: p.client, worker: p.worker };
    s.source.set('coffee.md', 'changed content for same-provider rebuild', 8);
    workerFailure = 'insert';
    await p.indexVault(true);
    await oldStillWorks(p, original);
    p.onunload();
    const restarted = await s.create();
    expect((await restarted.client.stats()).size).toBe(2);
    restarted.onunload();
  });

  it('publishes the complete replacement, lets old in-flight queries finish, and existing search UI uses B next', async () => {
    const s = await setup(); const p = s.plugin;
    const search = p.search; const oldWorker = p.worker; const oldKey = p.gen.secretId;
    let release!: () => void;
    s.holdQuery(new Promise<void>((r) => { release = r; }));
    const query = search.search('coffee');
    await Promise.resolve();
    chooseB(p);
    p.settingsHost().setApiKey('replacement-key');
    await p.indexVault(true);
    expect(p.gen.generation).toBe(2);
    expect(p.provider.model).toBe('b');
    expect(oldWorker.stopped).toBe(false);
    expect(s.secrets.get(oldKey)).toBe('original-key');
    release(); s.holdQuery(null);
    expect((await query).map((r: any) => r.path)).toContain('coffee.md');
    expect(oldWorker.stopped).toBe(true);
    expect(s.secrets.get(oldKey)).toBe('');
    expect((await search.search('coffee')).map((r: any) => r.path)).toContain('coffee.md');
    expect(s.requests.at(-1)?.model).toBe('b');
    expect(s.requests.at(-1)?.auth).toBe('Bearer replacement-key');
    p.onunload();
    const restarted = await s.create(configs.a);
    expect(restarted.gen.generation).toBe(2);
    expect(restarted.provider.model).toBe('b');
    expect((await restarted.client.stats()).size).toBe(2);
    restarted.onunload();
  });

  it('restores the previous provider without re-embedding retained unchanged content after a successful switch', async () => {
    const s = await setup(); const p = s.plugin;
    chooseB(p); await p.indexVault(true);
    const before = s.requests.length;
    Object.assign(p.vaneSettings, configs.a, { queryPrefix: 'search_query: ', docPrefix: 'search_document: ' });
    await p.indexVault(true);
    expect(p.gen.generation).toBe(3);
    expect(p.provider.model).toBe('a');
    expect(s.requests.slice(before)).toEqual([]);
    expect((await p.search.search('bread')).map((r: any) => r.path)).toContain('bread.md');
    p.onunload();
  });

  it('does not activate an interrupted replacement after unload, and restart serves the original', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const s = await setup(); const p = s.plugin;
    let release!: () => void;
    s.holdDocs(new Promise<void>((r) => { release = r; }));
    chooseB(p);
    const building = p.indexVault(true);
    await vi.waitFor(() => expect(s.requests.some((r) => r.model === 'b')).toBe(true));
    p.onunload(); release(); s.holdDocs(null);
    await building;
    const restarted = await s.create(configs.b);
    expect(restarted.gen.generation).toBe(1);
    expect(restarted.provider.model).toBe('a');
    expect((await restarted.client.stats()).size).toBe(2);
    await restarted.indexVault(true); // an interrupted candidate can be retried safely
    expect(restarted.gen.generation).toBe(2);
    restarted.onunload();
  });

  it('replays a live edit queued during rebuild against the newly active provider', async () => {
    const s = await setup(); const p = s.plugin;
    let release!: () => void;
    s.holdDocs(new Promise<void>((r) => { release = r; }));
    chooseB(p);
    const building = p.indexVault(true);
    await vi.waitFor(() => expect(s.requests.some((r) => r.model === 'b')).toBe(true));
    s.source.set('coffee.md', 'newest live edit after the replacement read this file', 3);
    const queued = p.enqueue(() => p.reindexFile('coffee.md'));
    release(); s.holdDocs(null); await building; await queued;
    expect(p.gen.generation).toBe(2);
    expect(p.gen.tombstones).toContain(0);
    const row: any = await reqAsPromise(p.db.transaction('files').objectStore('files').get([2, 'coffee.md']));
    expect(row.mtime).toBe(3);
    expect(s.requests.filter((r) => r.model === 'b')).toHaveLength(2);
    p.onunload();
    const restarted = await s.create(configs.a);
    expect((await restarted.client.stats()).size).toBe(2);
    restarted.onunload();
  });

  it.each(['clear', 'rotate'] as const)('does not publish a stale credential when %s occurs during the activation transaction', async (change) => {
    const s = await setup(); const p = s.plugin;
    chooseB(p);
    const transaction = p.db.transaction.bind(p.db);
    let changed = false;
    vi.spyOn(p.db, 'transaction').mockImplementation((...args: any[]) => {
      const tx = transaction(...args);
      if (args[0] === 'generations' && args[1] === 'readwrite') {
        const objectStore = tx.objectStore.bind(tx);
        tx.objectStore = (name: string) => {
          const store = objectStore(name);
          const put = store.put.bind(store);
          store.put = (value: any) => {
            const req = put(value);
            if (value.generation === 2 && value.state === 'active') {
              req.onsuccess = () => {
                changed = true; // request succeeded; the transaction has NOT completed
                if (change === 'clear') p.settingsHost().clearApiKey();
                else p.settingsHost().setApiKey('rotated-during-commit');
              };
            }
            return req;
          };
          return store;
        };
      }
      return tx;
    });
    await p.indexVault(true);
    expect(changed).toBe(true);
    expect(p.gen.generation).toBe(2); // complete graph committed; credential comes from its slot
    await p.search.search('coffee');
    const auth = change === 'clear' ? undefined : 'Bearer rotated-during-commit';
    expect(s.requests.at(-1)?.auth).toBe(auth);
    if (change === 'clear') expect([...s.secrets.values()].every((v) => !v)).toBe(true);
    p.onunload();
    const restarted = await s.create(configs.a);
    await restarted.search.search('coffee');
    expect(s.requests.at(-1)?.auth).toBe(auth);
    restarted.onunload();
  });

  it('rotates same-identity credentials immediately, without forcing a rebuild, and persists the active credential reference', async () => {
    const s = await setup(); const p = s.plugin;
    const client = p.client; const gen = p.gen;
    p.settingsHost().setApiKey('fresh-key');
    await p.search.search('coffee');
    expect(s.requests.at(-1)?.auth).toBe('Bearer fresh-key');
    const before = s.requests.length;
    await p.indexVault();
    expect(p.gen).toBe(gen); expect(p.client).toBe(client);
    expect(s.requests).toHaveLength(before); // unchanged documents were not re-embedded
    const stored = await generations.loadActiveGeneration(p.db);
    expect(JSON.stringify(stored)).not.toContain('fresh-key');
    p.onunload();
    const restarted = await s.create(configs.b);
    await restarted.search.search('coffee');
    expect(s.requests.at(-1)?.model).toBe('a');
    expect(s.requests.at(-1)?.auth).toBe('Bearer fresh-key');
    restarted.onunload();
  });

  it('uses a same-identity key rotated while a rebuild waits in the work queue, including document requests and restart', async () => {
    const s = await setup(); const p = s.plugin;
    s.source.set('coffee.md', 'changed text requires a document request', 10);
    let release!: () => void;
    void p.enqueue(() => new Promise<void>((r) => { release = r; }));
    const building = p.indexVault(true);
    await vi.waitFor(() => expect(p.indexing).toBe(true));
    p.settingsHost().setApiKey('queued-fresh-key');
    const before = s.requests.length;
    release(); await building;
    expect(p.gen.generation).toBe(2);
    expect(s.requests.slice(before)).toHaveLength(1);
    expect(s.requests.at(-1)?.auth).toBe('Bearer queued-fresh-key');
    await p.search.search('coffee');
    expect(s.requests.at(-1)?.auth).toBe('Bearer queued-fresh-key');
    p.onunload();
    const restarted = await s.create();
    await restarted.search.search('coffee');
    expect(s.requests.at(-1)?.auth).toBe('Bearer queued-fresh-key');
    restarted.onunload();
  });

  it('does not send a different provider credential through a queued endpoint even if selection returns to the old identity', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const s = await setup(); const p = s.plugin;
    s.source.set('coffee.md', 'changed text must not transmit with the wrong key', 10);
    let release!: () => void;
    void p.enqueue(() => new Promise<void>((r) => { release = r; }));
    const building = p.indexVault(true);
    await vi.waitFor(() => expect(p.indexing).toBe(true));
    chooseB(p); p.settingsHost().setApiKey('other-provider-key');
    Object.assign(p.vaneSettings, configs.a, { queryPrefix: 'search_query: ', docPrefix: 'search_document: ' });
    const before = s.requests.length;
    release(); await building;
    expect(p.gen.generation).toBe(1);
    expect(s.requests).toHaveLength(before);
    await p.search.search('coffee');
    expect(s.requests.at(-1)?.auth).toBe('Bearer original-key');
    p.onunload();
  });

  it.each(['clear', 'unload'] as const)('blocks subsequent HTTP batches after %s during a multi-batch candidate embedding', async (action) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const s = await setup(); const p = s.plugin;
    let release!: () => void;
    s.holdDocs(new Promise<void>((r) => { release = r; }));
    chooseB(p); p.vaneSettings.maxBatch = 1;
    const building = p.indexVault(true);
    await vi.waitFor(() => expect(s.requests.filter((r) => r.model === 'b')).toHaveLength(1));
    if (action === 'clear') p.settingsHost().clearApiKey();
    else p.onunload();
    release(); s.holdDocs(null); await building;
    expect(s.requests.filter((r) => r.model === 'b')).toHaveLength(1);
    expect(p.gen.generation).toBe(1);
    if (action === 'clear') {
      expect([...s.secrets.values()].every((v) => !v)).toBe(true);
      await p.search.search('coffee');
      expect(s.requests.at(-1)?.auth).toBeUndefined();
      p.onunload();
    }
    const restarted = await s.create(configs.b);
    expect(restarted.gen.generation).toBe(1);
    await restarted.search.search('coffee');
    expect(s.requests.at(-1)?.auth).toBe(action === 'clear' ? undefined : 'Bearer original-key');
    restarted.onunload();
  });

  it('honors explicit credential revocation during a candidate build', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const s = await setup(); const p = s.plugin;
    let release!: () => void;
    s.holdDocs(new Promise<void>((r) => { release = r; }));
    chooseB(p);
    const building = p.indexVault(true);
    await vi.waitFor(() => expect(s.requests.some((r) => r.model === 'b')).toBe(true));
    p.settingsHost().clearApiKey();
    release(); s.holdDocs(null); await building;
    expect(p.gen.generation).toBe(1);
    expect([...s.secrets.values()].every((v) => !v)).toBe(true);
    await p.search.search('coffee');
    expect(s.requests.at(-1)?.auth).toBeUndefined();
    p.onunload();
  });
});

describe('what the plugin tells the user', () => {
  const commands = [INDEX_COMMAND, REBUILD_COMMAND];
  const named = (text: string) => [...text.matchAll(/run "([^"]+)"/gi)].map((m) => m[1]);
  const openAI = { ...DEFAULT_SETTINGS };

  it('shows indexing progress from the start, not the previous status', async () => {
    const s = await setup({ index: false }); const p = s.plugin;
    p.setStatus('needs API key');
    let release!: () => void;
    s.holdDocs(new Promise<void>((r) => { release = r; }));
    const run = p.indexVault();
    await vi.waitFor(() => expect(s.requests).toHaveLength(1));
    expect(p.status).toBe('indexing 0/2');
    release(); await run;
    expect(p.status).toBe('ready (2 chunks)');
    p.onunload();
  });

  it('drops "needs API key" as soon as a local provider is selected, and brings it back', async () => {
    const s = await setup({ index: false, settings: openAI }); const p = s.plugin;
    s.secrets.clear();
    const host = p.settingsHost();
    await host.saveSettings();
    expect(p.status).toBe('needs API key');
    Object.assign(p.vaneSettings, configs.a);
    await host.saveSettings();
    expect(named(p.status)).toEqual([INDEX_COMMAND]);
    Object.assign(p.vaneSettings, openAI);
    await host.saveSettings();
    expect(p.status).toBe('needs API key');
    host.setApiKey('new-key');
    expect(named(p.status)).toEqual([INDEX_COMMAND]);
    host.clearApiKey();
    expect(p.status).toBe('needs API key');
    p.onunload();
  });

  it('keeps the ready status when settings change after indexing', async () => {
    const s = await setup(); const p = s.plugin;
    chooseB(p);
    await p.settingsHost().saveSettings();
    expect(p.status).toBe('ready (2 chunks)');
    p.onunload();
  });

  it('Test connection finds the real dimension when the setting is wrong', async () => {
    const s = await setup({ index: false }); const p = s.plugin;
    p.vaneSettings.dimension = 512;
    expect(await p.settingsHost().testConnection()).toEqual({
      ok: true, dimension: 64, message: 'Connected — embedding dimension set to 64 (was 512)' });
    p.vaneSettings.dimension = 64;
    expect(await p.settingsHost().testConnection()).toEqual({ ok: true, dimension: 64, message: 'Connected' });
    s.failNetwork('a');
    expect((await p.settingsHost().testConnection()).ok).toBe(false);
    p.onunload();
  });

  it('after an update asks once, by the real command name, and that command rebuilds', async () => {
    const s = await setup();
    s.plugin.gen.embeddingFingerprint = s.plugin.gen.embeddingFingerprint.replace(/:c\d+$/, ':c2'); // built by the previous chunker
    await generations.saveGeneration(s.plugin.db, s.plugin.gen);
    s.plugin.onunload(); notices.length = 0;
    const p = await s.create();
    expect(notices).toHaveLength(1);
    expect(named(notices[0])).toEqual([INDEX_COMMAND]);
    expect(notices[0]).not.toContain('provider'); // nobody changed it
    const error = await p.search.search('coffee').catch((e: Error) => e);
    expect(error.message).toBe(notices[0]);
    await p.indexVault();
    expect((await p.search.search('coffee brewing'))[0].path).toBe('coffee.md');
    p.onunload();
  });

  it('registers the palette commands under the names used in messages', async () => {
    const plugin: any = new VaneSearchPlugin({} as any, {} as any);
    const added: string[] = [];
    Object.assign(plugin, {
      app: { workspace: { onLayoutReady: () => {} }, secretStorage: {}, vault: {} }, loadData: async () => null,
      addCommand: (c: { name: string }) => added.push(c.name), registerView: () => {}, addSettingTab: () => {}, addRibbonIcon: () => {},
      addStatusBarItem: () => ({ addClass: () => {}, createSpan: () => ({ setText: () => {} }), onClickEvent: () => {} }),
    });
    await plugin.onload();
    expect(added).toEqual(expect.arrayContaining(commands));
  });
});

describe('keeping the index in step with the vault', () => {
  const top = async (p: any, query: string) => (await p.search.search(query))[0]?.path;
  const edit = (p: any, path: string) => p.enqueue(() => p.reindexFile(path));
  /** `work` grows while it runs: a recovered edit queues the catch-up behind itself. */
  const settled = async (p: any) => { let w; do { w = p.work; await w; } while (w !== p.work); };

  it('indexes notes added or edited while Obsidian was closed, and only those', async () => {
    const s = await setup();
    s.plugin.onunload();
    s.source.set('coffee.md', 'zebra crossing', 2);
    s.source.set('new.md', 'giraffe neck', 2);
    const before = s.requests.length;
    const p = await s.create(); await settled(p);
    expect(s.requests.slice(before).flatMap((r) => r.input)).toEqual([
      'search_document: coffee\n\nzebra crossing', 'search_document: new\n\ngiraffe neck']);
    expect(p.status).toBe('ready (3 chunks)');
    expect(await top(p, 'zebra crossing')).toBe('coffee.md');
    expect(await top(p, 'giraffe neck')).toBe('new.md');
    p.onunload();
    const sent = s.requests.length;
    const again = await s.create(); await settled(again);
    expect(s.requests).toHaveLength(sent); // nothing changed: nothing is sent at start
    again.onunload();
  });

  it('gives one notice per outage and indexes the missed notes once the provider answers', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const s = await setup(); const p = s.plugin;
    notices.length = 0;
    s.failNetwork('a');
    s.source.set('coffee.md', 'zebra crossing', 2); await edit(p, 'coffee.md');
    s.source.set('new.md', 'giraffe neck', 2); await edit(p, 'new.md');
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain('cannot reach http://localhost:11434/v1');
    expect(p.status).toContain('cannot reach http://localhost:11434/v1');
    s.failNetwork(null);
    s.source.set('bread.md', 'walrus tusk', 2); await edit(p, 'bread.md'); await settled(p);
    expect(p.status).toBe('ready (3 chunks)');
    expect(await top(p, 'zebra crossing')).toBe('coffee.md');
    expect(await top(p, 'giraffe neck')).toBe('new.md');
    s.failNetwork('a');
    s.source.set('bread.md', 'otter pond', 3); await edit(p, 'bread.md');
    expect(notices).toHaveLength(2); // a new outage is announced again
    p.onunload();
  });

  it('starting while the provider is down keeps the index, says so once, and only if a note is waiting', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const s = await setup(); s.plugin.onunload(); notices.length = 0;
    s.failNetwork('a');
    let p = await s.create(); await settled(p);
    expect([p.status, ...notices]).toEqual(['ready (2 chunks)']);
    p.onunload();
    s.source.set('new.md', 'giraffe neck', 2);
    p = await s.create(); await settled(p);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain('cannot reach');
    s.failNetwork(null);
    expect(await top(p, 'coffee brewing')).toBe('coffee.md');
    s.source.set('coffee.md', 'zebra crossing', 2); await edit(p, 'coffee.md'); await settled(p);
    expect(await top(p, 'giraffe neck')).toBe('new.md');
    p.onunload();
  });

  it('sends nothing to a remote provider after its key is cleared', async () => {
    const remote = { ...configs.a, providerId: 'custom', baseUrl: 'https://api.example.com/v1', consentedHosts: ['api.example.com'] };
    const s = await setup({ settings: remote }); const p = s.plugin;
    p.settingsHost().clearApiKey();
    const before = s.requests.length;
    s.source.set('coffee.md', 'private edit', 2); await edit(p, 'coffee.md');
    expect(s.requests).toHaveLength(before);
    p.settingsHost().setApiKey('new-key');
    s.source.set('bread.md', 'walrus tusk', 2); await edit(p, 'bread.md'); await settled(p);
    expect(await top(p, 'private edit')).toBe('coffee.md'); // the skipped edit follows
    p.onunload();
  });

  it('indexes against a server on the local network without an API key', async () => {
    const s = await setup({ index: false, settings: { ...configs.a, baseUrl: 'http://192.168.1.20:11434/v1', consentedHosts: ['192.168.1.20:11434'] } });
    s.secrets.clear();
    await s.plugin.indexVault();
    expect(s.plugin.status).toBe('ready (2 chunks)');
    s.plugin.onunload();
  });

  it('reports progress after every request, and an interrupted first index resumes', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const s = await setup({ index: false }); const p = s.plugin;
    for (let i = 0; i < 4; i++) s.source.set(`n${i}.md`, `note number ${i}`);
    p.vaneSettings.maxBatch = 2;
    const seen: string[] = [];
    const post = p.post; let calls = 0;
    p.post = async (url: string, init: any) => {
      seen.push(p.status);
      if (++calls === 3) p.onunload(); // quit while the last of three requests is running
      return post(url, init);
    };
    await p.indexVault();
    expect(seen).toEqual(['indexing 0/6', 'indexing 2/6', 'indexing 4/6']);
    const before = s.requests.length;
    const read = vi.spyOn(s.source, 'read');
    const restarted = await s.create(); // no command: it goes on by itself
    await vi.waitFor(() => expect(restarted.status).toMatch(/^ready/));
    expect(read).toHaveBeenCalledTimes(2);
    expect(s.requests.slice(before).flatMap((r) => r.input)).toHaveLength(2); // four of six were already stored
    expect(restarted.status).toBe('ready (6 chunks)');
    restarted.onunload();
  });

  function failEmbeddingRequest(p: any, request: number) {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    p.vaneSettings.maxBatch = 1;
    const post = p.post; let calls = 0;
    p.post = async (url: string, init: any) => ++calls === request
      ? { status: 401, headers: {}, json: {} } : post(url, init);
  }

  it('keeps completed files private and resumes after a provider error on the first index', async () => {
    const s = await setup({ index: false }); const p = s.plugin;
    s.source.set('last.md', 'zebra crossing');
    failEmbeddingRequest(p, 3);
    await p.indexVault();
    expect(p.status).toContain('indexing failed');
    expect(await generations.loadActiveGeneration(p.db)).toBeNull();
    expect(await reqAsPromise(p.db.transaction('files').objectStore('files').count())).toBe(2);
    p.onunload();

    s.source.delete('bread.md');
    const read = vi.spyOn(s.source, 'read');
    const restarted = await s.create();
    await vi.waitFor(() => expect(restarted.status).toMatch(/^ready/));
    expect(read.mock.calls).toEqual([['last.md']]);
    expect(restarted.status).toBe('ready (2 chunks)');
    expect(await top(restarted, 'coffee brewing')).toBe('coffee.md');
    expect(await top(restarted, 'zebra crossing')).toBe('last.md');
    restarted.onunload();
  });

  it.each(['force', 'provider change', 'missing vector'])('reindexes a saved file after %s', async (reason) => {
    const s = await setup({ index: false }); const p = s.plugin;
    failEmbeddingRequest(p, 2);
    await p.indexVault();
    expect(await reqAsPromise(p.db.transaction('files').objectStore('files').count())).toBe(1);

    if (reason === 'provider change') chooseB(p);
    if (reason === 'missing vector') {
      await reqAsPromise(p.db.transaction('vectors', 'readwrite').objectStore('vectors').clear());
    }
    const read = vi.spyOn(s.source, 'read');
    await p.indexVault(reason === 'force');
    expect(read).toHaveBeenCalledTimes(2);
    expect(p.status).toBe('ready (2 chunks)');
    expect(await top(p, 'coffee brewing')).toBe('coffee.md');
    p.onunload();
  });

  it('the index command goes on after a provider error without a restart', async () => {
    const s = await setup({ index: false }); const p = s.plugin;
    failEmbeddingRequest(p, 2);
    await p.indexVault();
    const read = vi.spyOn(s.source, 'read');
    await p.indexVault();
    expect(read).toHaveBeenCalledTimes(1);
    expect(p.status).toBe('ready (2 chunks)');
    p.onunload();
  });

  const remote = { ...configs.a, providerId: 'custom', baseUrl: 'https://api.example.com/v1', consentedHosts: ['api.example.com'] };
  it.each([
    ['the key is gone', remote, 'needs API key'],
    ['consent is missing', { ...remote, consentedHosts: [] }, 'no index'],
    ['another model is selected', { ...remote, model: 'b', dimension: 32 }, 'no index'],
  ])('a start leaves an unfinished first index alone when %s', async (name, settings, status) => {
    const s = await setup({ index: false, settings: remote }); const p = s.plugin;
    failEmbeddingRequest(p, 2);
    await p.indexVault();
    expect(await reqAsPromise(p.db.transaction('files').objectStore('files').count())).toBe(1);
    p.onunload(); notices.length = 0;
    if (name === 'the key is gone') s.secrets.clear();
    const dialog = vi.fn();
    Object.assign(ConsentModal.prototype, { open: dialog });
    const before = s.requests.length;
    const restarted = await s.create(settings as typeof configs.a);
    await new Promise((r) => setTimeout(r, 50));
    expect(s.requests).toHaveLength(before);
    expect(restarted.status).toContain(status);
    expect(notices).toEqual([]);
    expect(dialog).not.toHaveBeenCalled();
    restarted.onunload();
  });

  it('a start with the provider still down says so once and keeps the finished notes', async () => {
    const s = await setup({ index: false }); const p = s.plugin;
    failEmbeddingRequest(p, 2);
    await p.indexVault(); p.onunload(); notices.length = 0;
    s.failNetwork('a');
    const restarted = await s.create();
    await vi.waitFor(() => expect(restarted.status).toContain('indexing failed'));
    expect(notices).toHaveLength(1);
    s.failNetwork(null);
    const read = vi.spyOn(s.source, 'read');
    await restarted.indexVault();
    expect(read).toHaveBeenCalledTimes(1);
    expect(restarted.status).toBe('ready (2 chunks)');
    restarted.onunload();
  });

  it('notes indexed before a failure part-way are searchable', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const s = await setup(); const p = s.plugin;
    p.provider = p.providerFor({ ...p.vaneSettings, maxBatch: 1 }, null);
    s.source.set('n0.md', 'zebra crossing'); s.source.set('n1.md', 'giraffe neck');
    const post = p.post; let calls = 0;
    p.post = async (url: string, init: any) => { if (++calls === 2) throw new Error('down'); return post(url, init); };
    await p.indexVault();
    expect(p.status).toContain('indexing failed');
    expect(await top(p, 'zebra crossing')).toBe('n0.md');
    p.onunload();
  });

  it('lists a note without text last, until it gets text', async () => {
    const s = await setup({ index: false }); const p = s.plugin;
    s.source.set('travel.md', '');
    await p.indexVault();
    const modal = new VaneSearchModal(p.app, p.search, () => p.status);
    const shown = async () => (await modal.getSuggestions('travel agency tips')).map((r) => {
      const lines: string[] = [];
      modal.renderSuggestion(r, { createEl: (_: string, o: any) => { lines.push(o.text); return { createEl: () => {} }; } } as any);
      return lines[1];
    });
    const before = await shown();
    expect(before).toHaveLength(3);
    expect(before[2]).toMatch(/^travel\.md · \d+% · no text$/);
    const pct = before.map((line) => Number(/(\d+)%/.exec(line)![1]));
    expect(pct[2]).toBeGreaterThan(Math.max(pct[0], pct[1]));

    s.source.set('travel.md', 'travel agency tips and prices', 2); await edit(p, 'travel.md');
    expect((await shown())[0]).toMatch(/^travel\.md · \d+%$/);
    p.onunload();
  });

  it('refreshes an open Related notes panel after an edit and after a rebuild', async () => {
    const s = await setup(); const p = s.plugin;
    const view: any = new RelatedNotesView({} as any, p.relatedNotesHost());
    view.refresh = vi.fn();
    Object.assign(p.app.workspace, { getLeavesOfType: () => [{ view }] });
    s.source.set('coffee.md', 'zebra crossing', 2); await edit(p, 'coffee.md');
    expect(view.refresh).toHaveBeenCalledTimes(1);
    await p.indexVault(true);
    expect(view.refresh).toHaveBeenCalledTimes(2);
    p.onunload();
  });

  it('redraws the Related notes panel only when the list changed', () => {
    const view: any = new RelatedNotesView({} as any, {} as any);
    let drawn = 0;
    const el = (): any => ({ empty: () => { drawn++; }, addClass: () => {}, addEventListener: () => {}, createEl: () => el() });
    view.contentEl = el();
    const list = [{ path: 'a.md', breadcrumb: 'a', score: 0.5 }];
    view.render(list); view.render([...list]);
    expect(drawn).toBe(1);
    view.render([{ ...list[0], score: 0.6 }]);
    expect(drawn).toBe(2);
    view.renderMessage('Open a note'); view.render([{ ...list[0], score: 0.6 }]);
    expect(drawn).toBe(4); // coming back from a message draws the list again
  });

  it('the Related notes panel says what to do when there is no index', async () => {
    const s = await setup({ index: false }); const p = s.plugin;
    const view: any = new RelatedNotesView({} as any, p.relatedNotesHost());
    const texts: string[] = [];
    view.contentEl = { empty: () => {}, addClass: () => {}, createEl: (_t: string, o: { text: string }) => texts.push(o.text) };
    await view.recompute();
    expect(texts).toEqual([`There is no index yet — run "${INDEX_COMMAND}".`]);
    p.onunload();
  });
});

describe('search window', () => {
  const open = (search: (q: string) => Promise<any[]>, status = 'ready (2 chunks)') => {
    const modal: any = new VaneSearchModal({ vault: { getAbstractFileByPath: () => new TFile(), cachedRead: async () => '' } } as any, { search } as any, () => status);
    const shown: string[] = [];
    modal.onNoSuggestion = () => shown.push(modal.emptyStateText);
    return { modal, shown };
  };

  it('says it is searching instead of claiming there are no results', async () => {
    const { modal, shown } = open(async () => []);
    expect(modal.emptyStateText).toMatch(/type to search/i);
    await modal.getSuggestions('coffee');
    expect(shown).toEqual(['Searching…']);
    expect(modal.emptyStateText).toBe('No results');
    await modal.getSuggestions('');
    expect(modal.emptyStateText).toMatch(/type to search/i);
  });

  it('keeps the current results on screen while the next query runs', async () => {
    const { modal, shown } = open(async () => [{ path: 'a.md', breadcrumb: 'a', score: 1 }]);
    await modal.getSuggestions('coffee');
    await modal.getSuggestions('coffee b');
    expect(shown).toEqual(['Searching…']);
  });

  it('gives the reason when the provider fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const s = await setup(); const p = s.plugin;
    s.failNetwork('a');
    const { modal } = open((q) => p.search.search(q));
    await modal.getSuggestions('coffee');
    expect(modal.emptyStateText).toBe('Search failed: cannot reach http://localhost:11434/v1 — check the address and that the server is running');
    p.onunload();
  });

  it('Ctrl/Cmd+Enter opens the selected note in a new tab', () => {
    const { modal } = open(async () => []);
    const [[modifiers, key, handler]] = modal.scope.registered;
    expect([modifiers, key]).toEqual([['Mod'], 'Enter']);
    const chosen: unknown[] = [];
    modal.selectActiveSuggestion = (evt: unknown) => chosen.push(evt);
    const evt = { ctrlKey: true };
    expect(handler(evt)).toBe(false); // handled: Obsidian must not act on it as well
    expect(chosen).toEqual([evt]);
    const opened: unknown[] = [];
    modal.app = { vault: { getAbstractFileByPath: () => new TFile() }, workspace: { openLinkText: (...a: unknown[]) => opened.push(a) } };
    modal.onChooseSuggestion({ path: 'a.md', breadcrumb: 'a', score: 1 }, evt);
    expect(opened).toEqual([['a.md', '', true]]);
  });

  it('points to the index command when there is no index', async () => {
    const { modal } = open(async () => [], `no index — run "${INDEX_COMMAND}"`);
    await modal.getSuggestions('coffee');
    expect(modal.emptyStateText).toBe(`No results — no index — run "${INDEX_COMMAND}"`);
  });
});

describe('search results', () => {
  it('puts the preview on its own line', () => {
    const el: any = (tag: string, text?: string) => ({ tag, text, children: [] as any[],
      createEl(t: string, o: { text?: string } = {}) { const c = el(t, o.text); this.children.push(c); return c; } });
    const root = el('div');
    new VaneSearchModal({} as any, {} as any, () => '').renderSuggestion(
      { path: 'Weekend garden.md', breadcrumb: 'Weekend garden', score: 0.68, preview: 'The tomato seedlings' }, root);
    const [title, meta, preview] = root.children;
    expect([title.text, meta.text]).toEqual(['Weekend garden', 'Weekend garden.md · 68%']);
    expect(preview.tag).toBe('div'); // a block: inline text would run on from the percentage
    expect(preview.children[0].text).toBe('The tomato seedlings');
  });
});
