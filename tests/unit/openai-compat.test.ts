import { describe, it, expect, vi } from 'vitest';
import { OpenAICompatProvider, classifyEmbeddingFailure, type HttpPost } from '../../src/providers/openai-compat';
import { requestUrlPost } from '../../src/providers/http';

const dim = 3;
// a fake server: returns unit-ish vectors derived from input length, in OpenAI shape
const okPost = (): HttpPost => vi.fn(async (_url, init) => {
  const body = JSON.parse(init.body) as { input: string[] };
  return {
    status: 200,
    headers: {},
    json: {
      data: body.input.map((t, i) => ({ index: i, embedding: [t.length, 1, 0] })),
      model: 'm',
    },
  };
});

const cfg = { id: 'oai:localhost', model: 'nomic-embed-text', dimension: dim, baseUrl: 'http://localhost:11434/v1',
  queryPrefix: 'search_query: ', docPrefix: 'search_document: ', maxBatch: 2 };

describe('OpenAICompatProvider', () => {
  it.each([
    ['https://api.openai.com/v1', 'https://api.openai.com/v1/embeddings'],
    ['https://api.openai.com/v1/', 'https://api.openai.com/v1/embeddings'],
    ['http://localhost:11434/v1', 'http://localhost:11434/v1/embeddings'],
    ['http://localhost:11434/v1/', 'http://localhost:11434/v1/embeddings'],
    ['https://example.invalid/api/v2', 'https://example.invalid/api/v2/embeddings'],
    ['https://example.invalid', 'https://example.invalid/embeddings'],
    ['https://example.invalid/', 'https://example.invalid/embeddings'],
  ])('appends the embeddings route to API root %s', async (baseUrl, expected) => {
    const post = okPost();
    await new OpenAICompatProvider({ ...cfg, baseUrl }, post).embed(['test'], 'query');
    expect(post).toHaveBeenCalledOnce();
    expect(post).toHaveBeenCalledWith(expected, expect.any(Object));
  });

  it('posts to {baseUrl}/embeddings with model+input and returns L2-normalized vectors in order', async () => {
    const post = okPost();
    const p = new OpenAICompatProvider(cfg, post);
    const out = await p.embed(['aa', 'bbbb'], 'doc');
    expect((post as any).mock.calls[0][0]).toBe('http://localhost:11434/v1/embeddings');
    const sent = JSON.parse((post as any).mock.calls[0][1].body);
    expect(sent.model).toBe('nomic-embed-text');
    expect(sent.input).toEqual(['search_document: aa', 'search_document: bbbb']); // doc prefix applied
    expect(out).toHaveLength(2);
    out.forEach((v) => expect(Math.hypot(...v)).toBeCloseTo(1, 5));
    expect(out[0].length).toBe(3);
  });

  it('applies the query prefix for kind=query', async () => {
    const post = okPost();
    await new OpenAICompatProvider(cfg, post).embed(['hi'], 'query');
    expect(JSON.parse((post as any).mock.calls[0][1].body).input).toEqual(['search_query: hi']);
  });

  it('splits into batches of maxBatch and preserves overall order', async () => {
    const post = okPost();
    const out = await new OpenAICompatProvider(cfg, post).embed(['a', 'bb', 'ccc'], 'doc');
    expect((post as any).mock.calls.length).toBe(2); // maxBatch 2 → [a,bb],[ccc]
    expect(out).toHaveLength(3);
  });

  it('splits into more requests than maxBatch alone would when cumulative chars exceed maxBatchChars', async () => {
    const post = okPost();
    // maxBatch is generous (64) so count-based splitting alone would send everything
    // in one request; maxBatchChars forces multiple requests instead.
    const bigCfg = { ...cfg, maxBatch: 64, maxBatchChars: 25 };
    const inputs = ['aaaaaaaaaa', 'bbbbbbbbbb', 'cccccccccc', 'dddddddddd', 'eeeeeeeeee']; // 10 chars each
    const out = await new OpenAICompatProvider(bigCfg, post).embed(inputs, 'doc');
    // budget 25 chars/request, each (prefixed) input ~ 10 + docPrefix len; expect several requests
    expect((post as any).mock.calls.length).toBeGreaterThan(1);
    expect(out).toHaveLength(inputs.length);

    // order preserved: verify per-request input arrays concatenate back to the prefixed inputs in order
    const sentInputs = (post as any).mock.calls.flatMap((c: any[]) => JSON.parse(c[1].body).input);
    expect(sentInputs).toEqual(inputs.map((t) => cfg.docPrefix + t));

    // a single input larger than the budget still goes alone in its own request
    const soloCfg = { ...cfg, maxBatch: 64, maxBatchChars: 5 };
    const post2 = okPost();
    const out2 = await new OpenAICompatProvider(soloCfg, post2).embed(['short', 'this-one-is-long'], 'doc');
    expect((post2 as any).mock.calls.length).toBe(2);
    expect(out2).toHaveLength(2);
  });

  it('reorders by response index (out-of-order server response is corrected)', async () => {
    const post: HttpPost = async (_u, init) => {
      const body = JSON.parse(init.body) as { input: string[] };
      // return reversed order but tagged with correct index
      const data = body.input.map((t, i) => ({ index: i, embedding: [t.length, 1, 0] })).reverse();
      return { status: 200, headers: {}, json: { data } };
    };
    const out = await new OpenAICompatProvider(cfg, post).embed(['a', 'bbb'], 'doc');
    // first vector must correspond to 'a' (index 0) after normalization; the fake
    // server embeds prefixed-text length, and 'doc' kind prepends cfg.docPrefix.
    const raw0 = [(cfg.docPrefix + 'a').length, 1, 0]; const n0 = Math.hypot(...raw0);
    expect(out[0][0]).toBeCloseTo(raw0[0] / n0, 5);
  });

  it('sends Authorization when apiKey is set, omits it otherwise', async () => {
    const post = okPost();
    await new OpenAICompatProvider({ ...cfg, apiKey: 'sk-x' }, post).embed(['a'], 'doc');
    expect((post as any).mock.calls[0][1].headers.Authorization).toBe('Bearer sk-x');
    const post2 = okPost();
    await new OpenAICompatProvider(cfg, post2).embed(['a'], 'doc');
    expect((post2 as any).mock.calls[0][1].headers.Authorization).toBeUndefined();
  });

  it('throws a classified error on wrong dimension', async () => {
    const post: HttpPost = async () => ({ status: 200, headers: {}, json: { data: [{ index: 0, embedding: [1, 2] }] } });
    await expect(new OpenAICompatProvider(cfg, post).embed(['a'], 'doc')).rejects.toThrow(/dimension/i);
  });

  it('probeDimension reports the real length when the configured dimension is wrong', async () => {
    const post = okPost(); // returns 3 components
    await expect(new OpenAICompatProvider({ ...cfg, dimension: 512 }, post).probeDimension()).resolves.toBe(3);
    expect(JSON.parse((post as any).mock.calls[0][1].body).input).toEqual(['search_query: vane search connection test']);
  });

  it('probeDimension still rejects an empty vector and a failed request', async () => {
    const empty: HttpPost = async () => ({ status: 200, headers: {}, json: { data: [{ index: 0, embedding: [] }] } });
    await expect(new OpenAICompatProvider(cfg, empty).probeDimension()).rejects.toMatchObject({ failure: { kind: 'bad-response' } });
    const denied: HttpPost = async () => ({ status: 401, headers: {}, json: {} });
    await expect(new OpenAICompatProvider(cfg, denied).probeDimension()).rejects.toMatchObject({ failure: { kind: 'auth' } });
  });

  it('throws on count mismatch and on non-finite values', async () => {
    const short: HttpPost = async () => ({ status: 200, headers: {}, json: { data: [] } });
    await expect(new OpenAICompatProvider(cfg, short).embed(['a'], 'doc')).rejects.toThrow(/count|length/i);
    const nan: HttpPost = async () => ({ status: 200, headers: {}, json: { data: [{ index: 0, embedding: [NaN, 0, 0] }] } });
    await expect(new OpenAICompatProvider(cfg, nan).embed(['a'], 'doc')).rejects.toThrow(/finite|zero|normal/i);
  });

  it('maps HTTP status to a classified failure', async () => {
    const p401: HttpPost = async () => ({ status: 401, headers: {}, json: {}, });
    await expect(new OpenAICompatProvider(cfg, p401).embed(['a'], 'doc')).rejects.toThrow(/auth|key|401/i);
  });

  it('classifies a transport rejection as a network failure', async () => {
    const post: HttpPost = async () => { throw new Error('ECONNREFUSED'); };
    const p = new OpenAICompatProvider(cfg, post);
    await expect(p.embed(['a'], 'doc')).rejects.toMatchObject({ failure: { kind: 'network' } });
  });

  it('says what to do about a wrong dimension, a wrong address and a wrong model', async () => {
    const message = async (reply: { status: number; json: unknown }) =>
      (await new OpenAICompatProvider(cfg, async () => ({ headers: {}, ...reply })).embed(['x'], 'doc').catch((e) => e)).message;
    expect(await message({ status: 200, json: { data: [{ embedding: [1, 2, 3, 4] }] } }))
      .toBe('the model returns 4 dimensions but 3 is set — click "Test connection" in the settings, then index again');
    for (const json of ['<html>hello</html>', null, { ok: true }]) {
      expect(await message({ status: 200, json })).toMatch(/has no embeddings — check the base URL$/);
    }
    expect(await message({ status: 404, json: { error: { message: 'model "x" not found', type: 'not_found_error' } } }))
      .toBe('the provider answered HTTP 404: model "x" not found — check the base URL and the model');
    expect(await message({ status: 404, json: '404 page not found' }))
      .toBe('the provider answered HTTP 404: 404 page not found — check the base URL and the model');
    expect(await message({ status: 500, json: { error: 'out of memory' } })).toBe('the provider answered HTTP 500: out of memory');
  });

  it('reads a non-JSON reply as text: Obsidian throws from its json getter', async () => {
    const post = requestUrlPost(async () => ({
      status: 404, headers: {}, text: '404 page not found', get json(): unknown { throw new SyntaxError('Unexpected token'); },
    }));
    expect(await post('http://localhost/x', { headers: {}, body: '' })).toEqual({ status: 404, json: '404 page not found', headers: {} });
  });

  it('dimension() and maxBatch() reflect config', () => {
    const p = new OpenAICompatProvider(cfg, okPost());
    expect(p.dimension()).toBe(3);
    expect(p.maxBatch()).toBe(2);
    expect(p.id).toBe('oai:localhost');
    expect(p.model).toBe('nomic-embed-text');
  });
});

describe('classifyEmbeddingFailure', () => {
  it('401/403 → auth (no retry)', () => {
    expect(classifyEmbeddingFailure(401, {}, '').kind).toBe('auth');
    expect(classifyEmbeddingFailure(403, {}, '').kind).toBe('auth');
  });
  it('429 → rate-limit honoring Retry-After seconds', () => {
    const f = classifyEmbeddingFailure(429, { 'retry-after': '2' }, '');
    expect(f.kind).toBe('rate-limit');
    expect(f.retryAfterMs).toBe(2000);
  });
  it('5xx → http', () => { expect(classifyEmbeddingFailure(503, {}, 'x').kind).toBe('http'); });
});
