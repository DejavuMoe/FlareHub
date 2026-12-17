import { afterAll, describe, expect, test } from 'bun:test';
import { demoHarness } from './harness';

// The Workers AI model catalogue against the demo's fake Cloudflare: about forty public models; Northwind has a
// fine-tune; Kite's credential has no Workers AI permission.
const h = await demoHarness('workers-ai');
const { accountByKey } = await import('../demo/data');
const northwind = accountByKey('northwind');
const aurora = accountByKey('aurora');
const kite = accountByKey('kite');
const base = (accountId: string) => `/api/accounts/${accountId}/workers-ai`;

const owner = await h.owner('northwind', 'aurora', 'kite');
const viewer = await h.user('viewer', { account: northwind.id });

afterAll(() => h.cleanup());

describe('Workers AI model catalogue', () => {
  test('lists models with tasks, authors, capabilities and prices', async () => {
    expect((await h.anonymous().get(base(northwind.id))).status).toBe(401);
    const res = await viewer.get(base(northwind.id));
    expect(res.status).toBe(200);
    expect(res.body.available).toBe(true);
    expect(res.body.models.length).toBeGreaterThanOrEqual(40);
    const llama = res.body.models.find((model: any) => model.name === '@cf/meta/llama-3.1-8b-instruct');
    expect(llama).toMatchObject({ author: 'meta', task: { name: 'Text Generation' }, contextWindow: 7968, functionCalling: false, deprecated: false });
    expect(llama.pricing).toEqual([{ unit: 'per M input tokens', price: 0.282, currency: 'USD' }, { unit: 'per M output tokens', price: 0.827, currency: 'USD' }]);
    expect(res.body.models.find((model: any) => model.name === '@cf/meta/llama-3.3-70b-instruct-fp8-fast').functionCalling).toBe(true);
    expect(res.body.models.find((model: any) => model.name === '@cf/mistral/mistral-7b-instruct-v0.1').lora).toBe(true);
    // Planned deprecation in the future: listed, with its date; already deprecated: hidden by default.
    expect(res.body.models.find((model: any) => model.name.endsWith('deepseek-coder-6.7b-instruct-awq')).deprecationDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(res.body.models.some((model: any) => model.name === '@cf/microsoft/phi-2')).toBe(false);
    expect(res.body.tasks.map((task: any) => task.name)).toContain('Text Embeddings');
    expect(res.body.authors.map((author: any) => author.name)).toContain('black-forest-labs');
    expect(res.body.finetunes).toEqual([expect.objectContaining({ name: 'support-tone-lora', model: '@cf/mistral/mistral-7b-instruct-v0.1' })]);
    expect((await owner.get(base(aurora.id))).body.finetunes).toEqual([]);
    expect((await viewer.get(base(aurora.id))).status).toBeGreaterThanOrEqual(403);
  });

  test('filters pass through to Cloudflare; deprecated models on request', async () => {
    const withOld = await viewer.get(`${base(northwind.id)}?includeDeprecated=true`);
    const phi = withOld.body.models.find((model: any) => model.name === '@cf/microsoft/phi-2');
    expect(phi).toMatchObject({ deprecated: true, beta: true });
    expect(h.calls.find((call) => call.path.endsWith('/ai/models/search') && call.search.includes('include_deprecated=true'))).toBeTruthy();
    const embeddings = await viewer.get(`${base(northwind.id)}?task=${encodeURIComponent('Text Embeddings')}&author=baai`);
    expect(embeddings.body.models.length).toBeGreaterThan(1);
    expect(embeddings.body.models.every((model: any) => model.task.name === 'Text Embeddings' && model.author === 'baai')).toBe(true);
    expect((await viewer.get(`${base(northwind.id)}?includeDeprecated=maybe`)).status).toBe(400);
    expect((await viewer.get(`${base(northwind.id)}?surprise=1`)).status).toBe(400);
  });

  test('a model input and output schema', async () => {
    const res = await viewer.get(`${base(northwind.id)}/schema?model=${encodeURIComponent('@cf/meta/llama-3.3-70b-instruct-fp8-fast')}`);
    expect(res.status).toBe(200);
    expect(res.body.input.oneOf.map((option: any) => option.title)).toEqual(['Prompt', 'Messages']);
    expect(res.body.output.properties.tool_calls).toBeTruthy();
    expect((await viewer.get(`${base(northwind.id)}/schema?model=${encodeURIComponent('@cf/nobody/nothing')}`)).status).toBe(404);
    const before = h.calls.length;
    expect((await viewer.get(`${base(northwind.id)}/schema?model=not-a-model`)).status).toBe(400);
    expect((await viewer.get(`${base(northwind.id)}/schema`)).status).toBe(400);
    expect(h.calls.length).toBe(before);
  });

  test('a credential without Workers AI permission shows the catalogue as unavailable', async () => {
    const res = await owner.get(base(kite.id));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ available: false, reason: 'permission', message: '10000: Authentication error', models: [], tasks: [], authors: [], finetunes: [] });
    // A failure that is not a refusal stays an error.
    const restore = h.override('GET', /\/ai\/models\/search$/, () => h.cfError(500, 10000, 'Internal error'));
    expect((await owner.get(base(aurora.id))).status).toBe(502);
    restore();
  });
});
