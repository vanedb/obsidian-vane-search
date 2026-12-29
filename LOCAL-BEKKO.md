# Local Bekko a25m runtime

The experimental desktop runtime runs tokenization and embedding inference in a
separate worker. It uses the author ONNX graph for
`hotchpotch/bekko-embedding-v1-a25m`, pinned to revision
`44f0b8af0f487acd0ccf1a7cb7ae7a29a6dfc09c`. Vectors have 384 dimensions with
attention-mask mean pooling and L2 normalization. Documents use 192 total tokens
(including title, headings and special tokens), with up to 32 source tokens of
overlap, batch size 1 and one WASM thread. Queries have priority between document
calls and token-chunk yields. An executing WASM inference call is not interrupted
immediately by cancellation.

Select **Built-in Bekko a25m · desktop (experimental)** in Vane Search settings,
click **Download / repair**, then **Test local model** and **Rebuild index**.
Construction is lazy. Selecting the preset, launching Obsidian, testing and
searching never start a download. Only the explicit download/repair action
fetches the files below. Cached indexing and search work offline without an API
key or Ollama. Mobile devices must use another provider.

Search continues with the previous indexed provider until replacement activates
successfully. The **Active search provider** row identifies that generation's
provider independently of the settings form. Failed/cancelled rebuilds preserve
the prior generation; cancelled incremental work keeps already committed files
searchable. Switching providers or changing embedding identity requires a rebuild.
The default remains unchanged.

## Artifact origins and verification

Model and tokenizer data originate from Hugging Face at the immutable model
revision. The ONNX Runtime Web 1.31.1 WASM artifact originates from jsDelivr's
version-pinned npm package. Transformers.js 4.3.2 and ONNX Runtime JavaScript are
build dependencies bundled into `main.js`; the app does not download executable
JavaScript loaders or host a loopback asset server.

| Asset | Bytes | SHA-256 | Origin |
|---|---:|---|---|
| model.onnx | 199300251 | `d676a3d4f769e63de4bf6778068761eced1721f29b1b6909e94b3f9544e2edd3` | [Pinned source](https://huggingface.co/hotchpotch/bekko-embedding-v1-a25m/resolve/44f0b8af0f487acd0ccf1a7cb7ae7a29a6dfc09c/onnx/model.onnx) |
| tokenizer.json | 34363442 | `8bd47075711f75a143d1b78e01a41cc65c1c591b00d3cfeffc23db07adce1392` | [Pinned source](https://huggingface.co/hotchpotch/bekko-embedding-v1-a25m/resolve/44f0b8af0f487acd0ccf1a7cb7ae7a29a6dfc09c/tokenizer.json) |
| tokenizer_config.json | 46634 | `2ee40d1066ac855e1ea38ac422dbe1f3ddf84c9d415e79272adce569668f3de4` | [Pinned source](https://huggingface.co/hotchpotch/bekko-embedding-v1-a25m/resolve/44f0b8af0f487acd0ccf1a7cb7ae7a29a6dfc09c/tokenizer_config.json) |
| ort-wasm-simd-threaded.wasm | 14848852 | `4b884c203b0fa48d057be3332c65513ff85aa3c5bddd6946acc0fab7ecda001d` | [Pinned source](https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ort-wasm-simd-threaded.wasm) |

The registry in `src/providers/local-registry.ts` contains these exact URLs,
lengths and digests. The four cached assets total **248,559,179 bytes**. Every
worker load reads every artifact and verifies both its length and its SHA-256
using `crypto.subtle.digest`. A previous successful status check is never trusted
instead of checking the current bytes. Missing, truncated or digest-mismatched
files fail closed with repair guidance; loading never downloads or substitutes
another model. The pins establish integrity against the reviewed registry;
they are not an independent publisher signature.


Download/repair checks existing cached files and fetches only missing or invalid
ones. Each response is checked before writing a uniquely named `.partial` file;
that staged file is read back and checked again before replacing its destination.
A failed staging check leaves an existing destination intact. Replacement removes
an invalid destination before rename, so it is not a crash-atomic multi-file
transaction; any interruption is caught by verification on the next load and can
be repaired. Concurrent calls share the same download operation. Cancellation is
checked between asynchronous steps; Obsidian's `requestUrl` cannot interrupt an
already-started request. Plugin unload signals cancellation; the next abort
check stops further steps, while an already-started adapter operation may finish.

The cache is relative to the plugin directory:
`<plugin-dir>/local-models/bekko-a25m-44f0b8af0f487acd0ccf1a7cb7ae7a29a6dfc09c-ort1.31.1/`.
Model assets are separate from the JavaScript bundle and IndexedDB index.

## Lifecycle and validation

The provider reuses one lazily loaded worker. Pending operations reject when
cancelled or disposed. Graceful disposal releases session/tokenizer references.
The worker terminates after cleanup, with a 1,500 ms hard-termination fallback. Process RSS
need not return to its initial value after a worker terminates.

Run `npm run typecheck`, `npm test`, `npm run build` and
`node scripts/check-size.mjs`. Runtime tests cover lazy initialization,
query/document scheduling, cancellation, failed cache loads, cleanup and the
termination deadline. Plugin integration tests cover generation activation,
provider retirement/leases, unload, incremental commit ordering and search
cancellation. Cache/download tests check missing, wrong-length and wrong-digest
artifacts and reject cache directories that escape the plugin directory. Model
weights are not included in the repository or JavaScript bundle.
