import 'fake-indexeddb/auto';
import { beforeAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { TFile } from 'obsidian';
import VaneSearchPlugin from '../../src/main';
import { spawnIndexWorker } from '../../src/index/spawn-worker';
import { createIndexHost } from '../../src/index/index-host';
import { MemoryVaneIndex } from '../../src/index/memory-vane-index';
import { FakeEmbeddingProvider } from '../../src/providers/fake';
import { DEFAULT_SETTINGS, PRESETS, isLocalProvider, type VaneSettings } from '../../src/settings/settings';
import type { EmbeddingProvider } from '../../src/providers/embedding-provider';
import { LOCAL_BEKKO_ID, LOCAL_BEKKO_MODEL } from '../../src/providers/local-registry';
import { chunkWholeFile } from '../../src/chunker/whole-file';
import * as generations from '../../src/storage/generation-store';
import { reqAsPromise } from '../../src/storage/vane-db';
import { MemoryFileSource } from '../helpers/memory-files';
import { initWasm } from '../helpers/wasm';

vi.mock('../../src/index/spawn-worker', () => ({ spawnIndexWorker: vi.fn() }));
vi.mock('obsidian', async (original) => ({
  ...await original<object>(),
  TFile: class {}, SuggestModal: class {}, requestUrl: vi.fn(), setIcon: vi.fn(),
}));

let workerFailure: 'init' | 'insert' | null = null;
const workers: any[] = [];
beforeAll(async () => {
  await initWasm();
  vi.stubGlobal('navigator', {});
});
beforeEach(() => {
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
async function setup() {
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
  const create = async (settings: VaneSettings = configs.a, localFactory?: () => EmbeddingProvider) => {
    const plugin: any = new VaneSearchPlugin({} as any, {} as any);
    plugin.app = { appId: vault, secretStorage: {
      getSecret: (id: string) => secrets.get(id), setSecret: (id: string, value: string) => secrets.set(id, value),
    }, vault: { getMarkdownFiles: () => source.list(), on: () => ({}),
      getAbstractFileByPath: (path: string) => {
        const meta = source.list().find((f) => f.path === path);
        return meta ? Object.assign(new TFile(), { path, extension: 'md', stat: meta }) : null;
      }, cachedRead: (file: TFile) => source.read(file.path),
    }, workspace: { detachLeavesOfType: () => {} } };
    plugin.vaneSettings = { ...settings, ...(isLocalProvider(settings) ? {} : { queryPrefix: 'search_query: ', docPrefix: 'search_document: ' }) };
    if (localFactory) plugin.createLocalProvider = localFactory;
    plugin.post = post;
    plugin.provider = plugin.makeProvider();
    plugin.fileSource = () => source;
    plugin.registerEvent = () => {};
    plugin.saveData = async () => {};
    await plugin.initialize();
    return plugin;
  };
  const plugin = await create();
  await plugin.indexVault();
  expect(plugin.gen.generation).toBe(1);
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

function fakeLocalProvider() {
  const fake = new FakeEmbeddingProvider(384);
  const embed = fake.embed.bind(fake);
  return Object.assign(fake, {
    id: LOCAL_BEKKO_ID, model: LOCAL_BEKKO_MODEL, maxBatch: () => 1,
    embed: vi.fn(embed), chunkFile: vi.fn(async (path: string, content: string) => chunkWholeFile(path, content)),
    dispose: vi.fn(),
  });
}

function localHarness(plugin: any) {
  const instances: ReturnType<typeof fakeLocalProvider>[] = [];
  function factory() {
    const p = fakeLocalProvider();
    instances.push(p);
    return p;
  }
  plugin.createLocalProvider = factory;
  Object.assign(plugin.vaneSettings, PRESETS['bekko-a25m'], { providerId: 'bekko-a25m', maxBatch: 1 });
  return { instances, factory };
}

describe('local provider ownership through the plugin controller', () => {
  it('keeps committed incremental additions searchable when indexing is cancelled during graph insertion', async () => {
    const s = await setup(); const p = s.plugin;
    s.source.set('tea.md', 'matcha green tea whisking ceremony');
    const insert = p.client.insert.bind(p.client);
    vi.spyOn(p.client, 'insert').mockImplementation(async (entries: any) => {
      await insert(entries);
      p.indexAbort.abort();
    });
    await p.indexVault();
    expect(p.status).toBe('indexing cancelled');
    expect((await p.search.search('matcha green tea')).map((r: any) => r.path)).toContain('tea.md');
    p.onunload();
  });

  it('preserves a remote credential if activation commits while the plugin unloads', async () => {
    const s = await setup(); const p = s.plugin;
    const activate = generations.activateGeneration;
    const spy = vi.spyOn(generations, 'activateGeneration').mockImplementation(async (db, gen) => {
      await activate(db, gen);
      p.onunload();
    });
    chooseB(p);
    await p.indexVault(true);
    spy.mockRestore();
    expect(p.workers.size).toBe(0);
    expect(p.ownedProviders.size).toBe(0);
    const restarted = await s.create();
    expect(restarted.gen.generation).toBe(2);
    expect(restarted.provider.model).toBe('b');
    await restarted.search.search('coffee');
    expect(s.requests.at(-1)?.auth).toBe('Bearer original-key');
    restarted.onunload();
  });

  it('uses the loaded candidate without a key or HTTP, persists its pin, and restores it without re-embedding', async () => {
    const s = await setup(); const p = s.plugin;
    const local = localHarness(p);
    s.secrets.clear();
    const requests = s.requests.length;
    await p.indexVault(true);
    const candidate = local.instances.find((provider) => provider.embed.mock.calls.some(([, kind]) => kind === 'doc'))!;
    expect(candidate).toBeDefined();
    expect(p.provider).toBe(candidate);
    expect(candidate.dispose).not.toHaveBeenCalled();
    expect(s.requests).toHaveLength(requests);
    expect(p.gen.providerConfig.model).toBe(LOCAL_BEKKO_MODEL);
    expect(p.gen.secretId).toBeUndefined();
    expect([...p.ownedProviders]).toEqual([candidate]);
    p.settingsHost().clearApiKey();
    expect(p.provider).toBe(candidate);
    expect(candidate.dispose).not.toHaveBeenCalled();
    p.onunload();
    expect(candidate.dispose).toHaveBeenCalledOnce();

    const restarted = await s.create(configs.b, local.factory);
    expect(restarted.provider.model).toBe(LOCAL_BEKKO_MODEL);
    expect(restarted.provider.embed).not.toHaveBeenCalled();
    expect((await restarted.search.search('coffee')).map((r: any) => r.path)).toContain('coffee.md');
    expect(restarted.provider.embed.mock.calls.map(([, kind]: any[]) => kind)).toEqual(['query']);
    expect(s.requests).toHaveLength(requests);
    restarted.onunload();
  });

  it('retains an old local provider until its in-flight search releases the old graph', async () => {
    const s = await setup(); const p = s.plugin;
    localHarness(p);
    await p.indexVault(true);
    const old = p.provider;
    const oldWorker = p.worker;
    const embed = old.embed.getMockImplementation();
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    old.embed.mockImplementation(async (texts: string[], kind: 'query' | 'doc') => {
      if (kind === 'query') await held;
      return embed(texts, kind);
    });
    const query = p.search.search('coffee');
    await vi.waitFor(() => expect(p.providerLeases.get(old)).toBe(1));
    chooseB(p);
    await p.indexVault(true);
    expect(p.provider.model).toBe('b');
    expect(old.dispose).not.toHaveBeenCalled();
    expect(oldWorker.stopped).toBe(false);
    release();
    expect((await query).map((r: any) => r.path)).toContain('coffee.md');
    expect(old.dispose).toHaveBeenCalledOnce();
    expect(oldWorker.stopped).toBe(true);
    p.onunload();
    expect(old.dispose).toHaveBeenCalledOnce();
  });

  it('disposes a failed local candidate and exposes missing-cache errors without replacing the active index', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const s = await setup(); const p = s.plugin;
    const original = { gen: p.gen, provider: p.provider, client: p.client, worker: p.worker };
    const local = localHarness(p);
    p.createLocalProvider = () => {
      const candidate = local.factory();
      candidate.chunkFile.mockRejectedValue(new Error('Local model files missing. Download them in Settings.'));
      return candidate;
    };
    await p.indexVault(true);
    expect(p.status).toContain('Local model files missing');
    expect(local.instances.length).toBeGreaterThan(0);
    for (const provider of local.instances) expect(provider.dispose).toHaveBeenCalledOnce();
    await oldStillWorks(p, original);
    expect([...p.ownedProviders]).toEqual([original.provider]);
    p.onunload();
  });

  it('cancels a candidate during tokenization without changing the active generation', async () => {
    const s = await setup(); const p = s.plugin;
    const original = { gen: p.gen, provider: p.provider, client: p.client, worker: p.worker };
    const local = localHarness(p);
    p.createLocalProvider = () => {
      const candidate = local.factory();
      candidate.chunkFile.mockImplementation(async (path, content) => {
        p.indexAbort.abort();
        return chunkWholeFile(path, content);
      });
      return candidate;
    };
    await p.indexVault(true);
    expect(p.status).toBe('indexing cancelled');
    await oldStillWorks(p, original);
    for (const provider of local.instances) expect(provider.dispose).toHaveBeenCalledOnce();
    p.onunload();
  });

  it.each([false, true])('disposes a temporary local probe provider after failure=%s', async (failure) => {
    const s = await setup(); const p = s.plugin;
    const active = p.provider;
    const local = localHarness(p);
    p.createLocalProvider = () => {
      const candidate = local.factory();
      if (failure) candidate.embed.mockRejectedValue(new Error('probe failed'));
      return candidate;
    };
    const result = await p.settingsHost().testConnection();
    expect(result.ok).toBe(!failure);
    expect(local.instances).toHaveLength(1);
    expect(local.instances[0].dispose).toHaveBeenCalledOnce();
    expect(p.provider).toBe(active);
    expect([...p.ownedProviders]).toEqual([active]);
    p.onunload();
  });

  it('leases providers independently from the graph during same-model credential rotation', async () => {
    const s = await setup(); const p = s.plugin;
    const old = p.provider;
    old.dispose = vi.fn();
    const graph = p.worker;
    let release!: () => void;
    s.holdQuery(new Promise<void>((resolve) => { release = resolve; }));
    const query = p.search.search('coffee');
    await vi.waitFor(() => expect(p.providerLeases.get(old)).toBe(1));
    p.settingsHost().setApiKey('rotated');
    expect(p.provider).not.toBe(old);
    expect(p.worker).toBe(graph);
    expect(old.dispose).not.toHaveBeenCalled();
    release(); await query;
    expect(old.dispose).toHaveBeenCalledOnce();
    expect(graph.stopped).toBe(false);
    p.onunload();
  });

  it('unload rejects candidate work, disposes all providers once and keeps the previous durable generation', async () => {
    const s = await setup(); const p = s.plugin;
    const original = p.provider;
    original.dispose = vi.fn();
    const local = localHarness(p);
    let rejectChunk: ((error: Error) => void) | undefined;
    p.createLocalProvider = () => {
      const candidate = local.factory();
      candidate.chunkFile.mockImplementation(() => new Promise((_resolve, reject) => { rejectChunk = reject; }));
      candidate.dispose.mockImplementation(() => rejectChunk?.(new DOMException('Stopped', 'AbortError')));
      return candidate;
    };
    const indexing = p.indexVault(true);
    await vi.waitFor(() => expect(rejectChunk).toBeDefined());
    p.onunload();
    await indexing;
    expect(original.dispose).toHaveBeenCalledOnce();
    for (const provider of local.instances) expect(provider.dispose).toHaveBeenCalledOnce();
    expect(p.ownedProviders.size).toBe(0);
    expect(p.workers.size).toBe(0);
    const restarted = await s.create();
    expect(restarted.gen.generation).toBe(1);
    expect((await restarted.search.search('coffee')).map((r: any) => r.path)).toContain('coffee.md');
    restarted.onunload();
  });
});
