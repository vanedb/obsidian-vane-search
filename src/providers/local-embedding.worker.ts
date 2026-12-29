import { tokenChunks } from '../chunker/token-aware';
import { LOCAL_BEKKO_DIMENSION, LOCAL_BEKKO_MAX_TOKENS, LOCAL_BEKKO_TARGET } from './local-registry';
import type { LocalAssetBytes } from './local-assets';
import type { EmbeddingChunk } from './embedding-provider';

// Electron exposes Node in workers. The browser runtimes must initialize only
// after hiding it; dynamic imports below compile into this same worker bundle.
const host = globalThis as unknown as { process?: unknown };
host.process = undefined;
type Command = { id: number; op: 'load' | 'embed' | 'chunk' | 'dispose'; kind?: 'doc' | 'query'; text?: string; path?: string; content?: string; assets?: LocalAssetBytes; iterator?: Generator<EmbeddingChunk>; chunks?: EmbeddingChunk[] };
const normal: Command[] = [], queries: Command[] = [], cancelled = new Set<number>(), pendingIds = new Set<number>();
let busy = false, disposed = false;
let ort: typeof import('onnxruntime-web/wasm');
let session: import('onnxruntime-web').InferenceSession | undefined;
let tokenizer: import('@huggingface/transformers').PreTrainedTokenizer | undefined;
let selectedOutput = '';
const sleep = () => new Promise<void>(resolve => setTimeout(resolve, 0));
const post = (command: Command, result: unknown, transfer: Transferable[] = []) => {
  pendingIds.delete(command.id);
  if (!cancelled.delete(command.id)) self.postMessage({ id: command.id, ok: true, result }, { transfer });
};
const fail = (command: Command, error: unknown) => {
  pendingIds.delete(command.id);
  cancelled.delete(command.id);
  self.postMessage({ id: command.id, ok: false, error: error instanceof Error ? error.message : String(error) });
};

async function load(assets: LocalAssetBytes) {
  const began = performance.now();
  const [transformers, runtime] = await Promise.all([import('@huggingface/transformers'), import('onnxruntime-web/wasm')]);
  ort = runtime;
  transformers.env.allowRemoteModels = false;
  transformers.env.allowLocalModels = false;
  transformers.env.useBrowserCache = false;
  transformers.env.useFSCache = false;
  const json = JSON.parse(new TextDecoder().decode(assets.tokenizer));
  const config = JSON.parse(new TextDecoder().decode(assets.tokenizerConfig));
  if (config.tokenizer_class?.replace(/Fast$/, '') !== 'PreTrainedTokenizer') throw new Error('Pinned tokenizer class mismatch');
  tokenizer = new transformers.PreTrainedTokenizer(json, config);
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.proxy = false;
  ort.env.wasm.wasmBinary = new Uint8Array(assets.wasm);
  ort.env.logLevel = 'warning';
  session = await ort.InferenceSession.create(new Uint8Array(assets.model), { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
  // The WASM module owns its initialized memory; do not retain the source buffer.
  ort.env.wasm.wasmBinary = undefined;
  selectedOutput = session.outputNames.includes('last_hidden_state') ? 'last_hidden_state' : session.outputNames[0];
  return { loadMs: performance.now() - began, transformers: transformers.env.version, ort: ort.env.versions, threads: 1, outputs: session.outputNames };
}

async function embed(text: string, kind: 'doc' | 'query') {
  if (!session || !tokenizer) throw new Error('Local model is not loaded');
  const encoded = tokenizer([text], { padding: true, truncation: false });
  const sequence = encoded.input_ids.dims[1];
  const limit = kind === 'doc' ? LOCAL_BEKKO_TARGET : LOCAL_BEKKO_MAX_TOKENS;
  if (sequence > limit) throw new Error(`Local ${kind} input is ${sequence} tokens; maximum ${limit}. Shorten the query or rebuild with token-aware chunking.`);
  const feeds: Record<string, import('onnxruntime-web').Tensor> = {};
  let outputs: import('onnxruntime-web').InferenceSession.OnnxValueMapType | undefined;
  try {
    for (const name of session.inputNames) {
      let value = (encoded as unknown as Record<string, { type: 'int64'; dims: number[]; data: BigInt64Array }>)[name];
      if (!value && name === 'token_type_ids') value = { type: 'int64', dims: [1, sequence], data: new BigInt64Array(sequence) } as typeof value;
      if (!value && name === 'position_ids') value = { type: 'int64', dims: [1, sequence], data: BigInt64Array.from({ length: sequence }, (_, i) => BigInt(i)) } as typeof value;
      if (!value) throw new Error(`Model input missing: ${name}`);
      feeds[name] = new ort.Tensor(value.type, value.data, value.dims);
    }
    outputs = await session.run(feeds, [selectedOutput]);
    const output = outputs[selectedOutput];
    if (output.dims.at(-1) !== LOCAL_BEKKO_DIMENSION) throw new Error('Local model dimension mismatch');
    const row = new Float32Array(LOCAL_BEKKO_DIMENSION), data = output.data as Float32Array;
    if (output.dims.length === 2) row.set(data);
    else if (output.dims.length === 3) {
      const mask = encoded.attention_mask.data;
      let weight = 0;
      for (let s = 0; s < sequence; s++) {
        if (!Number(mask[s])) continue;
        weight++;
        for (let d = 0; d < row.length; d++) row[d] += data[s * row.length + d];
      }
      if (!weight) throw new Error('Empty attention mask');
      for (let d = 0; d < row.length; d++) row[d] /= weight;
    } else throw new Error('Unexpected local output shape');
    let square = 0;
    for (const value of row) { if (!Number.isFinite(value)) throw new Error('Nonfinite local vector'); square += value * value; }
    if (!square) throw new Error('Zero local vector');
    const norm = Math.sqrt(square);
    for (let d = 0; d < row.length; d++) row[d] /= norm;
    return row;
  } finally {
    for (const tensor of Object.values(outputs ?? {})) tensor.dispose();
    for (const tensor of Object.values(feeds)) tensor.dispose();
  }
}

async function pump() {
  if (busy) return;
  busy = true;
  try {
    while (queries.length || normal.length) {
      const command = queries.shift() ?? normal.shift()!;
      if (cancelled.delete(command.id)) { pendingIds.delete(command.id); command.iterator?.return(undefined); continue; }
      try {
        if (command.op === 'dispose') {
          disposed = true;
          normal.length = queries.length = 0;
          await session?.release(); session = undefined; tokenizer = undefined;
          post(command, {});
        } else if (disposed) throw new Error('Local worker stopped');
        else if (command.op === 'load') { const result = await load(command.assets!); command.assets = undefined; post(command, result); }
        else if (command.op === 'embed') { const result = await embed(command.text!, command.kind!); post(command, result, [result.buffer]); }
        else {
          if (!tokenizer) throw new Error('Local tokenizer not loaded');
          command.iterator ??= tokenChunks(command.path!, command.content!, tokenizer);
          command.chunks ??= [];
          const item = command.iterator.next();
          if (item.done) post(command, command.chunks);
          else { command.chunks.push(item.value); normal.unshift(command); }
        }
      } catch (error) { fail(command, error); }
      // Admit cancellation and query messages between single-document batches and chunks.
      await sleep();
    }
  } finally { busy = false; }
}

self.onmessage = event => {
  if (event.data.op === 'cancel') { if (pendingIds.has(event.data.cancelId)) cancelled.add(event.data.cancelId); return; }
  const command = event.data as Command;
  pendingIds.add(command.id);
  (command.op === 'dispose' || command.kind === 'query' ? queries : normal).push(command);
  void pump();
};
