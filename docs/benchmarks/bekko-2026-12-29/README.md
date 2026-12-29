# Bekko a8m, a25m and keyword search in Obsidian

Completed 2026-12-29. On these exploratory probes, a25m recovered the source
note first for 23/40 queries, versus 15/40 for a8m and 1/40 for the OR keyword
baseline. a8m indexed faster and had lower warm search latency and sampled peak
renderer memory. These are workload-specific observations, not a general model
ranking or independent relevance evaluation.

This comparison uses the same 40 frozen, source-derived English/Russian queries
against identical copied note contents. It measures source-note recovery, full
search latency, fresh indexing time and sampled process memory. The probes are
exploratory: they are not independently judged relevance labels, and another
retrieved note may also answer a query. No private notes, queries, result hits or
note identifiers are published.

## Corpus, queries and lexical baseline

The corpus contains 2,027 source Markdown notes plus one canonical synthetic
fixture, indexed in isolated Obsidian profiles. Forty queries were generated
from 20 source notes before this comparison and were not rewritten after seeing
these results. There are ten queries in each direction: English → English,
English → Russian, Russian → English and Russian → Russian. Each query is scored
against its known source note. R@1, R@5 and R@10 count whether that source appears
within the first 1, 5 or 10 results; MRR@10 is the mean reciprocal source rank,
with zero for a source absent from the top 10. Repeated searches measure timing;
they do not turn this into 120 independently labeled queries.

The frozen query-file SHA-256 is
`1815abe8e3f496a0b4ecf0038c933ec0aeb3460069429a16952c5b57a8dffb37`.
The file remains private. Its hash identifies the unchanged input and does not
make the query set publicly reproducible.

The plain keyword baseline normalizes Unicode to NFC, lowercases text and uses
whole-word sets of letters/numbers from the title/path and body. **OR term-count**
ranks notes by the number of distinct matching query terms; ties use ascending
Unicode path order. **Strict AND** returns only notes containing every query
term, with the same tie-break. Neither variant uses stemming, translation,
stopword removal, embeddings, document-length normalization or BM25. This is a
small explicitly defined lexical baseline, **not Obsidian's built-in search**.
Natural-language paraphrases and cross-language queries favor semantic retrieval
relative to exact lexical matching. These results do not establish how keyword
search performs on owner-written short keywords, exact names or identifiers.

## Models and execution

The measured integration is based on commit
`78e1151475b4bdf97e4590a9147cd7a3504d7374` of the draft
`vanedb/obsidian-vane-search` stack, rebased on main `1c03f67`. The benchmark adds
scalar progress events; the a8m variant changes the pinned model registry while
retaining the shared tokenizer, runtime and chunking implementation. a8m is a
benchmark variant, not an additional selectable provider in the a25m PR.

| Model | Pinned revision | ONNX graph SHA-256 |
|---|---|---|
| [hotchpotch/bekko-embedding-v1-a8m](https://huggingface.co/hotchpotch/bekko-embedding-v1-a8m/resolve/c721113d59a1d91b447450324f51c4b3332c924a/onnx/model.onnx) | `c721113d59a1d91b447450324f51c4b3332c924a` | `96d8cc6199e96357b21b2fb12f6d7ffd2d4abc7b182fe94b5468fbd6dc819af7` |
| [hotchpotch/bekko-embedding-v1-a25m](https://huggingface.co/hotchpotch/bekko-embedding-v1-a25m/resolve/44f0b8af0f487acd0ccf1a7cb7ae7a29a6dfc09c/onnx/model.onnx) | `44f0b8af0f487acd0ccf1a7cb7ae7a29a6dfc09c` | `d676a3d4f769e63de4bf6778068761eced1721f29b1b6909e94b3f9544e2edd3` |

Both produce 384-dimensional normalized vectors and run in a dedicated worker
with **one CPU WASM thread, document batch 1, 192 total input tokens and up to
32 source-body tokens of overlap**. Title, heading context and special tokens
count toward the 192-token budget. Runtime versions are ONNX Runtime Web
**1.31.1** and Transformers.js **4.3.2**. This is one-thread inference, not a claim
that all Obsidian processes use only one CPU core.

Model/tokenizer files originate from the revision-pinned Hugging Face repository.
The WASM runtime originates from [jsDelivr's version-pinned ONNX Runtime Web
package](https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ort-wasm-simd-threaded.wasm).
JavaScript runtime code is bundled at build time. Every cached artifact is
checked against its pinned byte length and SHA-256 before a worker loads it.
These trials seed the verified local cache and block external app connections;
they do not measure downloading, cold-disk performance or the live repair flow.
The [aggregate](./comparison.json) records instrumented bundle hashes, asset
hashes and sizes, app/runtime versions and network-denial evidence.

Each model starts with a fresh app profile and a fresh index of the same bytes.
Fresh-index runs were serial on AC power on an **Apple M4 Pro (14 logical CPUs,
48 GiB RAM), macOS 27.3.1 (26C91)**, using Obsidian **1.15.1**,
Electron **43.8.9** and Chromium **150.0.7871.250**. The input-byte and chunk-input
sets were verified identical, while natural Obsidian file enumeration and chunk
insertion order **differed between models**. Therefore the per-1,000 progress
segments are not guaranteed to represent the same documents or graph insertion
order. This also limits attribution of differences in approximate retrieval.
No forced garbage collection or intentional inference pause is added.

After indexing, final query measurements use a separate fresh app restart for
each model. The persisted index restores first; provider diagnostics establish
that the embedding worker is cold before the first frozen query. That first
full search loads the provider and warms it. All 40 queries are then executed
three times, for 120 warm full-search calls per model. The cold result is one
observation; warm p95 summarizes repeated calls in one app session. Neither is
a set of independent app replications. Earlier provisional query timings are
excluded from the final comparison.

## Results

### Source-note recovery

| Method | R@1 | R@5 | R@10 | MRR@10 |
|---|---:|---:|---:|---:|
| Bekko a8m | 15/40 (37.5%) | 29/40 (72.5%) | 31/40 (77.5%) | 0.5154 |
| Bekko a25m | 23/40 (57.5%) | 33/40 (82.5%) | 34/40 (85.0%) | 0.6644 |
| Keyword OR term-count | 1/40 (2.5%) | 2/40 (5.0%) | 7/40 (17.5%) | 0.0555 |
| Keyword strict AND | 0/40 (0.0%) | 0/40 (0.0%) | 0/40 (0.0%) | 0.0000 |

Each direction below contains ten queries. Cells show counts at **rank 1 / top 5 /
top 10**; per-direction MRR values are available in the aggregate.

| Query → source language | a8m | a25m | Keyword OR | Keyword AND |
|---|---:|---:|---:|---:|
| English → English | 5 / 7 / 7 | 8 / 9 / 9 | 0 / 0 / 4 | 0 / 0 / 0 |
| English → Russian | 3 / 7 / 8 | 5 / 8 / 9 | 0 / 0 / 0 | 0 / 0 / 0 |
| Russian → English | 2 / 6 / 7 | 5 / 7 / 7 | 0 / 0 / 0 | 0 / 0 / 0 |
| Russian → Russian | 5 / 9 / 9 | 5 / 9 / 9 | 1 / 2 / 3 | 0 / 0 / 0 |

At rank 1, 14 queries succeeded for both models, nine only for a25m, one only
for a8m, and 16 for neither. The net eight-query difference is descriptive;
queries share source notes and are not independent relevance judgments. The
weak lexical results apply to these paraphrase/cross-language probes and this
strict lexical implementation, not to all keyword-search workloads.

### Indexing, loading and full search

| Measurement | a8m | a25m |
|---|---:|---:|
| Fresh index, minutes | 18.42 | 52.43 |
| Fresh index, seconds | 1,105.471 | 3,145.923 |
| Cached assets + worker load during index, ms | 634.6 | 824.4 |
| Worker runtime initialization, ms | 477.7 | 625.3 |
| Restart launch + persisted-index restoration, seconds | 11.213 | 10.755 |
| First cold full search after restart, ms | 676.3 | 896.6 |
| Warm full-search median, ms | 9.200 | 27.950 |
| Warm full-search p95, ms | 11.415 | 34.930 |
| Warm full-search maximum, ms | 13.5 | 42.0 |

Both warm model distributions contain 120 calls. These time the search-service
operation, including embedding and vector retrieval, not UI rendering. The
single first cold search includes lazy model loading; it is reported separately
from application startup and index restoration. Cached worker-load measurements
are not cold-download or guaranteed cold-disk measurements.

The keyword word-set build took **404 ms** for 2,028 documents and 440,706 summed
per-document distinct terms. OR search had **0.70 ms median / 1.00 ms p95**; strict
AND had **0.60 ms median / 0.70 ms p95**, each over 120 calls. These lexical timings
exclude the one-time word-set build and do not measure a persisted Obsidian
built-in search index.

### Memory and storage

| Sampled process memory, MiB | a8m | a25m |
|---|---:|---:|
| Pre-index renderer baseline, median | 403.81 | 357.16 |
| Pre-index app-process-sum baseline, median | 723.83 | 677.56 |
| Full-index renderer peak | 1,457.50 | 1,705.69 |
| Full-index app-process-sum peak | 1,773.45 | 2,024.62 |

Baselines are six samples per fresh app session. Peaks are sampled throughout
indexing, not worker-only memory or operating-system high-water marks. The
app-process-sum and renderer rows overlap and must not be added together.

Both fresh indexes contain **17,375 live chunks and 17,335 unique live vectors**;
the cached-vector count is also 17,335. Each stores **26,626,560 bytes** of logical
float32 vector payload. Canonical metadata JSON is **7,892,611 bytes for a8m** and
**7,892,613 bytes for a25m**. These component sizes are not total physical
IndexedDB allocation. Model/tokenizer/WASM assets are separate: **179,358,007
bytes for a8m** and **248,559,179 bytes for a25m**. The aggregate records the
separate instrumented JavaScript bundle sizes and hashes.


## Memory every 1,000 chunks

Memory has two progress axes because embedding work and committed graph contents
are different counts:

1. **Unique document embeddings:** an event fires after exactly each 1,000
   successful unique document embeddings. Duplicate chunk inputs reuse vectors.
2. **Committed chunks:** an event fires after a whole-file commit crosses each
   1,000 live-chunk threshold. A file can overshoot a threshold or cross several
   thresholds at once; the actual completed count is reported alongside the
   requested threshold. It is not an exact 1,000-chunk stop point.

A process-memory sample is requested after each event, without blocking worker
inference. The CSV records the delay between the event and the sampled RSS,
current renderer/app-process-sum RSS, peak since the previous milestone of that
kind, and cumulative sampled peak. A final partial interval captures the tail
past 17,000. Background RSS sampling requests a 250 ms interval; actual intervals
and index-boundary coverage are reported. Samples can miss a short-lived peak.
App-process sums can double-count shared pages, and renderer RSS is not isolated
worker allocation. No complete-reclamation or leak-free conclusion follows from
these traces.

- [a8m milestones](./a8m-memory-every-1000.csv)
- [a25m milestones](./a25m-memory-every-1000.csv)
- [Memory figure](./memory.svg) and [plotting source](./plot-memory.py)

Each model has **17 full milestones plus one final partial milestone for each
progress axis**: 36 rows per model. Unique-embedding events hit 1,000 through
17,000 exactly, then finish at 17,335; committed chunks finish at 17,375. Maximum
commit-threshold overshoot is **973 chunks** for both models. For example, the
12,000 threshold is observed after a commit reaches 12,973 chunks, so the CSV's
actual-count column is necessary when reading the curve.

Non-final event-to-RSS delays were **18–39 ms** for both models. The final partial
samples were taken **392 ms after completion for a8m** and **270 ms for a25m**.
They capture the final observation window and can include work immediately after
timed indexing. Both traces had a **252 ms median** observed interval; maximum
intervals were **280 ms for a8m** and **273 ms for a25m**. Additional milestone
samples explain intervals shorter than the 250 ms background request.

There are **4,418 a8m** and **12,517 a25m** RSS samples inside the timed index
windows. The first sample follows index start by 161 ms for each; the last sample
precedes completion by 164 ms for a8m and 24 ms for a25m. A25m's larger sampled
peak does not by itself establish a leak or memory growth per thousand chunks;
both initial load/preparation and later indexing contribute to the trace.


## Validation and limitations

The final checks passed: all 2,027 original source notes and all 2,028 files in
each test copy remained byte-identical to their respective manifests. The models
used identical chunk-input hash sets. Index and final query sessions recorded
zero unexpected runtime errors, and external TCP probes returned `EPERM` in
both model indexing sessions, both matched query restarts and the keyword trial.

The new a25m index matched the prior a25m live vector payload/input-hash identity
and live chunk metadata. All 40 source ranks and top-1 result paths were unchanged;
one query had a different top-10 path ordering. This is not a byte-identical
full-ranking claim. Generation/fingerprint values were excluded from those hash
domains because current main uses chunk schema version 2. Cached vectors are distinguished from vectors referenced by live
chunks. An earlier acceptance run contained one unused cached vector after a
synthetic typing update: 17,336 cached vectors versus 17,335 live vectors. That
historical cache count was mistakenly used in the a8m completion guard. The
completed timed index and memory data were retained, the guard was corrected to
the frozen live count, and the final query phase ran separately. This was a
post-index assertion error, not failed inference or missing indexed notes.
Historical archive files were not rewritten.

The public files contain aggregate counts, timings, model identities and numeric
memory traces only. Exact private-corpus reproduction requires the withheld
notes and frozen query file; no claim of complete public reproduction is made.
The published plotting source can reproduce the figure from the safe numeric
JSON aggregate: `python plot-memory.py comparison.json memory.svg` (requires Matplotlib). All values are observations on one live Mac, with one fresh index per
model. Different note order, runtime versions, background load or query mix can
change timings, memory and approximate-nearest-neighbor ordering.
