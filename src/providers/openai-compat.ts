import { l2Normalize, type EmbeddingProvider } from './embedding-provider';
import type { HttpPost } from './http';

export type { HttpPost } from './http';

export interface OpenAICompatConfig {
  id: string;
  model: string;
  dimension: number;
  baseUrl: string;
  apiKey?: string;
  queryPrefix?: string;
  docPrefix?: string;
  maxBatch?: number;
  /**
   * Cumulative-character budget per request (across all inputs in the batch),
   * in addition to the count-based `maxBatch`. Each embedded input is
   * bounded (see MAX_EMBED_TOKENS in the chunker), so a default of 96000
   * keeps a request well under OpenAI's ~300k-token/request
   * cap even for dense (CJK/Cyrillic) text.
   */
  maxBatchChars?: number;
}

export type EmbeddingFailure = {
  kind: 'auth' | 'rate-limit' | 'network' | 'bad-response' | 'http';
  status?: number;
  retryAfterMs?: number;
  /** One line the user can act on. Shown as is in notices, the status bar and the search window. */
  message: string;
};

/** OpenAI-compatible servers put the reason in `error.message`; anything else is shown as sent. */
function reasonIn(bodyText: string): string {
  try {
    const { error } = JSON.parse(bodyText) as { error?: string | { message?: string } };
    const reason = typeof error === 'string' ? error : error?.message;
    if (reason) return reason.slice(0, 200);
  } catch { /* not JSON */ }
  return bodyText.trim().slice(0, 200);
}

export function classifyEmbeddingFailure(status: number, headers: Record<string, string>, bodyText: string): EmbeddingFailure {
  if (status === 401 || status === 403) {
    return { kind: 'auth', status, message: `authentication failed (HTTP ${status}) — check the API key` };
  }
  if (status === 429) {
    const ra = headers['retry-after'] ?? headers['Retry-After'];
    const secs = ra ? Number(ra) : NaN;
    const retryAfterMs = Number.isFinite(secs) ? secs * 1000 : undefined;
    return { kind: 'rate-limit', status, retryAfterMs, message: 'rate limited (HTTP 429) — try again later' };
  }
  const hint = status === 404 ? ' — check the base URL and the model' : '';
  return { kind: 'http', status, message: `the provider answered HTTP ${status}: ${reasonIn(bodyText)}${hint}` };
}

export class EmbeddingError extends Error {
  constructor(public failure: EmbeddingFailure, options?: ErrorOptions) { super(failure.message, options); this.name = 'EmbeddingError'; }
}

export class OpenAICompatProvider implements EmbeddingProvider {
  readonly id: string;
  readonly model: string;
  private cfg: OpenAICompatConfig;
  private post: HttpPost;

  constructor(cfg: OpenAICompatConfig, post: HttpPost) {
    this.cfg = cfg;
    this.post = post;
    this.id = cfg.id;
    this.model = cfg.model;
  }

  dimension(): number { return this.cfg.dimension; }
  maxBatch(): number { return this.cfg.maxBatch ?? 32; }
  maxBatchChars(): number { return this.cfg.maxBatchChars ?? 96000; }

  async embed(texts: string[], kind: 'query' | 'doc'): Promise<Float32Array[]> {
    const prefix = kind === 'query' ? (this.cfg.queryPrefix ?? '') : (this.cfg.docPrefix ?? '');
    const prefixed = texts.map((t) => prefix + t);
    const out: Float32Array[] = [];
    for (const batch of this.splitIntoBatches(prefixed)) {
      out.push(...(await this.embedBatch(batch)));
    }
    return out;
  }

  /** Length of the vectors the endpoint really returns, whatever dimension is configured. */
  async probeDimension(): Promise<number> {
    const [v] = await this.embedBatch([`${this.cfg.queryPrefix ?? ''}vane search connection test`], null);
    return v.length;
  }

  /** Splits inputs into request-sized batches, bounded by count (maxBatch) AND
   * cumulative characters (maxBatchChars). A single input larger than the char
   * budget still gets its own request rather than being dropped or merged. */
  private splitIntoBatches(inputs: string[]): string[][] {
    const countLimit = this.maxBatch();
    const charLimit = this.maxBatchChars();
    const batches: string[][] = [];
    let current: string[] = [];
    let currentChars = 0;
    for (const input of inputs) {
      const wouldExceedCount = current.length >= countLimit;
      const wouldExceedChars = current.length > 0 && currentChars + input.length > charLimit;
      if (wouldExceedCount || wouldExceedChars) {
        batches.push(current);
        current = [];
        currentChars = 0;
      }
      current.push(input);
      currentChars += input.length;
    }
    if (current.length > 0) batches.push(current);
    return batches;
  }

  /** `dimension` null accepts any non-empty vector (see probeDimension). */
  private async embedBatch(input: string[], dimension: number | null = this.cfg.dimension): Promise<Float32Array[]> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.cfg.apiKey) headers.Authorization = `Bearer ${this.cfg.apiKey}`;
    const url = `${this.cfg.baseUrl.replace(/\/$/, '')}/embeddings`;

    let res: { status: number; json: unknown; headers: Record<string, string> };
    try {
      res = await this.post(url, { headers, body: JSON.stringify({ model: this.cfg.model, input }) });
    } catch (e) {
      throw new EmbeddingError(
        { kind: 'network', message: `cannot reach ${this.cfg.baseUrl} — check the address and that the server is running` },
        { cause: e },
      );
    }
    if (res.status < 200 || res.status >= 300) {
      throw new EmbeddingError(classifyEmbeddingFailure(res.status, res.headers, typeof res.json === 'string' ? res.json : JSON.stringify(res.json)));
    }

    const data = (res.json as { data?: { index?: number; embedding?: number[] }[] } | null)?.data;
    if (!Array.isArray(data)) {
      throw new EmbeddingError({ kind: 'bad-response', message: `the reply from ${this.cfg.baseUrl} has no embeddings — check the base URL` });
    }
    if (data.length !== input.length) {
      throw new EmbeddingError({ kind: 'bad-response', message: `wrong count: the provider returned ${data.length} embeddings for ${input.length} texts` });
    }
    const ordered = data.slice().sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    return ordered.map((row, i) => {
      const emb = row.embedding;
      if (!Array.isArray(emb) || emb.length === 0) {
        throw new EmbeddingError({ kind: 'bad-response', message: `the provider returned no embedding for text ${i}` });
      }
      if (dimension !== null && emb.length !== dimension) {
        throw new EmbeddingError({ kind: 'bad-response', message: `the model returns ${emb.length} dimensions but ${dimension} is set — click "Test connection" in the settings, then index again` });
      }
      const v = new Float32Array(emb.length);
      for (let j = 0; j < emb.length; j++) {
        if (!Number.isFinite(emb[j])) throw new EmbeddingError({ kind: 'bad-response', message: `row ${i}: non-finite value` });
        v[j] = emb[j];
      }
      try {
        return l2Normalize(v); // throws on the zero vector (no normal direction)
      } catch (e) {
        throw new EmbeddingError({ kind: 'bad-response', message: `row ${i}: ${(e as Error).message}` });
      }
    });
  }
}
