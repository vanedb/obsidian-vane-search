# Vane Search

Semantic search for Obsidian vaults. Vane Search 0.2.0 indexes your notes into
a vector index that runs inside the app, via VaneDB's WebAssembly HNSW index,
and finds notes by meaning. There is no server and no daemon. Note text goes
only to the embedding provider you configure.

## Install

You need Obsidian 1.11.4 or later. Vane Search is distributed from its GitHub
release. The community plugin directory does not list it (checked against
`obsidianmd/obsidian-releases` on 2026-11-13), so Browse will not find it.

The release assets Obsidian needs are `main.js`, `manifest.json`, and
`LICENSE`. This plugin has no stylesheet, so there is no `styles.css` to copy.
`versions.json` stays in the repository; it is not an install file.

### BRAT

1. Install [BRAT](https://github.com/TfTHacker/obsidian42-brat).
2. Run **BRAT: Plugins: Add a beta plugin for testing**, enter
   `vanedb/obsidian-vane-search`, and choose **Latest version**.
3. Enable **Vane Search** under Settings → Community plugins.

For BRAT, **Latest version** includes prereleases: it installs a release
candidate such as `0.2.0-rc1` until `0.2.0` is out, then updates to it. A
version you pick by number is never updated. `0.0.1-rc1` is an old build. Do
not pick it.

### Manual

1. Create the folder `<vault>/.obsidian/plugins/vane-search/`.
2. Download these three files from the
   [0.2.0 release](https://github.com/vanedb/obsidian-vane-search/releases/tag/0.2.0)
   into that folder: `main.js`, `manifest.json`, and `LICENSE`.
   Until it is published, use the newest `0.2.0` release candidate on the
   [releases page](https://github.com/vanedb/obsidian-vane-search/releases).
3. Reload Obsidian and enable **Vane Search** under Settings → Community plugins.
   If community plugins are restricted, turn Restricted mode off first.

After enabling, set an embedding provider (below) before your first index.

## Try it on a real vault

Use a separate test vault or a copy of your notes. On September 23, 2026, this
walkthrough passed in the Obsidian desktop app with six synthetic notes and
local Ollama, and on December 30 it passed again with the 0.2.0 candidate
build. The query **How should I care for young vegetables?** returned **Weekend
garden** first (displayed score 68%), and selecting it opened that note. The
same results survived quitting and relaunching Obsidian; edits and deletion
were reflected in search. The
[release checklist](docs/releases/0.2.0.md) links a record for each candidate
build, with the full results and what was not tested.

1. Install Vane Search with BRAT or the manual steps above. To build from
   this repository instead, run `npm ci && npm run build`, then
   `./scripts/install-dev.sh /path/to/test-vault` and enable the plugin.
2. Start Ollama on the same machine, then run `ollama pull nomic-embed-text`.
3. Under **Settings → Vane Search**, choose **Ollama · nomic-embed-text
   (English)** (`http://localhost:11434/v1`, 768 dimensions). Click **Test
   connection** and confirm it succeeds before indexing.
4. Copy the six [synthetic fixture notes](docs/releases/fixtures/0.2.0/) into
   the test vault. `Weekend garden.md` describes caring for tomato seedlings;
   the other notes cover unrelated subjects.
5. Open the command palette and run **Vane Search: Index new and changed
   notes**. Wait for indexing to finish, then run **Vane Search: Search vault
   semantically** and enter **How should I care for young vegetables?**
6. Select `Weekend garden.md` to verify the correct note opens. In the recorded
   six-note run it ranked first, followed by Cycling maintenance and Piano
   practice. Ranking and displayed scores can change with the model or vault
   contents; the observed result is not a guarantee for other vaults.

Notes without text, blank or with only properties or one heading, are listed
below the notes with text and marked **no text**, unless their title or heading
contains what you typed. Models rate a short title as close to any short query,
so such notes could otherwise come first.

After the first index, Vane Search keeps itself up to date: edits, new notes
and deletions are picked up within seconds, and changes made while Obsidian was
closed at the next start. A first index that was interrupted, or stopped because
the provider failed, continues at the next start; **Index new and changed notes**
continues it right away.

With the local Ollama preset, note text is sent only to the service on your
machine. A connection failure usually means Ollama is stopped, the model has
not been pulled, or the endpoint is wrong. The default provider is OpenAI, so
select Ollama before indexing if you want this local walkthrough.

## Releasing (maintainers)

Releases are cut by pushing a git tag that exactly matches `manifest.json`'s
`version` (no leading `v`). Update `manifest.json`, `versions.json`, and
`package.json`; run `npm install --package-lock-only --ignore-scripts` to update
both root versions in `package-lock.json`. Validate the release:

```bash
npm ci
npm run check:release
npm run typecheck
npm test
npm run build
node scripts/check-size.mjs
```

Merge the release PR only after CI and independent review pass. Complete the
[manual walkthrough checklist](docs/releases/0.2.0.md), then create an annotated
tag on that merged commit and push that tag explicitly. For this release the
tag is `0.2.0`, with no leading `v`:

```bash
git tag -a 0.2.0 -m "Vane Search 0.2.0" <reviewed-merged-commit>
git push origin refs/tags/0.2.0
```

For a release candidate, tag the merged commit `0.2.0-rc2` (then `-rc3`, and so
on) and leave the version files at `0.2.0`; the workflow publishes it as a
prerelease.

Pushing a tag publishes a release. A local build or staging artifact is
not the official demo release.

The [`release` workflow](.github/workflows/release.yml) builds and publishes a
GitHub Release with `main.js`, `manifest.json`, and `LICENSE` attached as
individual assets — the layout Obsidian's installer and BRAT expect.

## Choosing an embedding provider

Search quality comes from an embedding model. Vane Search talks to any
OpenAI-compatible `/v1/embeddings` endpoint, so you can use a cloud service or a
local model. Set this under **Settings → Vane Search**.

- **OpenAI (default).** Model `text-embedding-3-small` (1536 dimensions). Paste
  an API key from platform.openai.com into the settings. The key is stored in
  Obsidian's `SecretStorage` (the OS keychain), never in `data.json`, and never
  synced. The first time you index against a network provider, Vane Search shows
  a one-time notice: **your note text is sent to that service to compute
  embeddings, so it leaves your device.** Only proceed if you trust the service
  with your notes. Indexing has a small per-token cost.
- **Local Ollama (private, free, desktop).** Install [Ollama](https://ollama.com),
  run `ollama pull nomic-embed-text`, and switch the provider preset to Ollama
  (`http://localhost:11434/v1`, 768 dimensions). Nothing leaves your machine and
  no key is needed. Because it listens on `localhost`, this works on the machine
  running Ollama only. For notes in languages other than English, choose the
  `bge-m3` preset.
- **Custom.** Any other OpenAI-compatible host (Mistral, Voyage, a self-hosted
  gateway): set the base URL, model, and dimension yourself. Use **Test
  connection** to confirm the endpoint and auto-fill the dimension.

Switching provider, model, or dimension re-embeds the vault into a fresh index;
your previous vectors are kept until the new index is ready, so a switch never
loses your working index and a switch back is free.

Long notes are split into overlapping parts small enough for a model that reads
2,048 tokens, such as `nomic-embed-text`: roughly 3,500 characters of English or
1,800 of Russian. A custom model with a smaller limit may ignore the end of a
part.

## Known limits

- **When the provider is down,** for example because Ollama is not running,
  search does not work and changed notes wait. They are indexed after the next
  edit once the provider answers, at the next start, or when you run **Index new
  and changed notes**.
- **Start-up time.** Each start rebuilds the search index in memory from the
  stored vectors, without calling the provider. In a test on a 4-core Linux
  virtual machine, 5,000 short notes took 16 to 19 seconds. The status bar
  shows progress.
- **Updates that change how notes are split** need one run of **Index new and
  changed notes**, which embeds the vault again. Vane Search shows a notice.
  Updating from `0.0.1-rc1` is such a case.

## Mobile and multiple devices

The search index is **per-device**: it lives in each device's local storage and
is not carried by Obsidian Sync. Each device builds its own index by embedding
the vault through whichever provider it can reach.

- On a phone, use a **cloud provider** (the OpenAI default). A phone cannot reach
  a desktop's `localhost` Ollama.
- To sync the plugin itself to mobile, use **Obsidian Sync** with **Installed
  community plugins** turned on (Settings → Sync). Then enable Vane Search on the
  phone and paste your API key there once (keys don't sync).
- Advanced: you can point a phone at a desktop's Ollama over your LAN or a
  private VPN (Tailscale) by launching Ollama with `OLLAMA_HOST=0.0.0.0` and
  setting the base URL to the desktop's address. A private address needs no API
  key. Only do this on trusted networks.

Vane Search never writes to your notes and sends nothing anywhere except the
embedding endpoint you configure. There is no telemetry.

## Development

```bash
npm ci
npm run check:release
npm run typecheck
npm test              # vitest (unit + integration against real wasm)
npm run build         # produces main.js
./scripts/install-dev.sh /path/to/dev-vault
```

The [vanedb](https://github.com/vanedb/vanedb) WASM comes from the
[`@vanedb/wasm`](https://www.npmjs.com/package/@vanedb/wasm) npm package, an
exact-pinned `devDependency` (build-time only — no Rust toolchain needed).
esbuild imports its raw `.wasm` export directly and inlines the bytes into
`main.js` at build time, so the plugin runs offline with no runtime fetch. To
update, bump the pinned version in `package.json` and regenerate the lockfile.

Demo **0.2.0** embeds published **`@vanedb/wasm` 0.2.0**. The plugin uses the
engine's in-memory DOT index only; it does not use the engine's filtered
search or its own persistence. A later engine update requires a published
package, a regenerated lockfile, and the same tests/build/walkthrough checks
before release.
