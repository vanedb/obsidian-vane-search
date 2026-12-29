/** Immutable data registry. Any model/tokenizer/pooling/chunk change changes embedding identity. */
export const LOCAL_BEKKO_REVISION = '44f0b8af0f487acd0ccf1a7cb7ae7a29a6dfc09c';
export const LOCAL_BEKKO_MODEL = `hotchpotch/bekko-embedding-v1-a25m@${LOCAL_BEKKO_REVISION}`;
export const LOCAL_BEKKO_DIMENSION = 384;
export const LOCAL_BEKKO_TARGET = 192;
export const LOCAL_BEKKO_OVERLAP = 32;
export const LOCAL_BEKKO_MAX_TOKENS = 8192;
export const LOCAL_BEKKO_ID = `local-bekko:${LOCAL_BEKKO_REVISION}:tokenizer-8bd47075711f75a143d1b78e01a41cc65c1c591b00d3cfeffc23db07adce1392:mean-l2:tokens192-overlap32-v1:ort1.31.1-transformers4.3.2`;
export type LocalAssetKey = 'model' | 'tokenizer' | 'tokenizerConfig' | 'wasm';
export interface LocalAsset { readonly key: LocalAssetKey; readonly name: string; readonly bytes: number; readonly sha256: string; readonly url: string }
export const LOCAL_ASSETS: readonly LocalAsset[] = [
  {
    "key": "model",
    "name": "model.onnx",
    "bytes": 199300251,
    "sha256": "d676a3d4f769e63de4bf6778068761eced1721f29b1b6909e94b3f9544e2edd3",
    "url": "https://huggingface.co/hotchpotch/bekko-embedding-v1-a25m/resolve/44f0b8af0f487acd0ccf1a7cb7ae7a29a6dfc09c/onnx/model.onnx"
  },
  {
    "key": "tokenizer",
    "name": "tokenizer.json",
    "bytes": 34363442,
    "sha256": "8bd47075711f75a143d1b78e01a41cc65c1c591b00d3cfeffc23db07adce1392",
    "url": "https://huggingface.co/hotchpotch/bekko-embedding-v1-a25m/resolve/44f0b8af0f487acd0ccf1a7cb7ae7a29a6dfc09c/tokenizer.json"
  },
  {
    "key": "tokenizerConfig",
    "name": "tokenizer_config.json",
    "bytes": 46634,
    "sha256": "2ee40d1066ac855e1ea38ac422dbe1f3ddf84c9d415e79272adce569668f3de4",
    "url": "https://huggingface.co/hotchpotch/bekko-embedding-v1-a25m/resolve/44f0b8af0f487acd0ccf1a7cb7ae7a29a6dfc09c/tokenizer_config.json"
  },
  {
    "key": "wasm",
    "name": "ort-wasm-simd-threaded.wasm",
    "bytes": 14848852,
    "sha256": "4b884c203b0fa48d057be3332c65513ff85aa3c5bddd6946acc0fab7ecda001d",
    "url": "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ort-wasm-simd-threaded.wasm"
  }
] as const;
export const LOCAL_ASSET_BYTES = LOCAL_ASSETS.reduce((n, asset) => n + asset.bytes, 0);
export const LOCAL_CACHE_NAME = `bekko-a25m-${LOCAL_BEKKO_REVISION}-ort1.31.1`;
